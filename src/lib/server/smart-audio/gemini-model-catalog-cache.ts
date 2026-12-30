import { createHash } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { db } from '@/db';
import { adminSettings, userPreferences } from '@/db/schema';
import { getRuntimeConfig } from '@/lib/server/admin/settings';
import { serverLogger } from '@/lib/server/logger';
import { readSmartAudioProfilesDocument } from '@/lib/server/smart-audio-profiles';
import {
  deduplicateAndSortGeminiModels,
  GEMINI_MODEL_CATALOG_REFRESH_INTERVAL_MS,
  getBuiltinGeminiModelCatalog,
  isSafeCatalogGeminiModelId,
  type GeminiModelCatalogEntry,
  type GeminiModelCatalogSnapshot,
  type GeminiModelCatalogStatusNotice,
} from '@/lib/shared/gemini-model-catalog';
import {
  fetchGeminiModelCatalog,
  GeminiModelCatalogApiError,
  type GeminiModelCatalogFetchOptions,
  type GeminiModelCatalogFetchResult,
} from './gemini-model-catalog-client';

export const GEMINI_MODEL_CATALOG_SNAPSHOT_KEY = 'system:gemini-model-catalog:v1';
const SNAPSHOT_VERSION = 1 as const;
const FAILURE_COOLDOWN_MS = 15 * 60 * 1_000;
const MAX_CANDIDATE_KEYS = 5;
const MAX_PREFERENCES_SCAN_ROWS = 50;

type FetchModelCatalogFn = (
  options: GeminiModelCatalogFetchOptions,
) => Promise<GeminiModelCatalogFetchResult>;
type ReadSnapshotFn = () => Promise<GeminiModelCatalogSnapshot | null>;
type WriteSnapshotFn = (snapshot: GeminiModelCatalogSnapshot) => Promise<void>;
type ResolveApiKeysFn = (preferredUserId?: string | null) => Promise<string[]>;

export interface RefreshGeminiModelCatalogOptions {
  preferredUserId?: string | null;
  force?: boolean;
  signal?: AbortSignal;
  now?: () => number;
  fetchCatalog?: FetchModelCatalogFn;
  readSnapshot?: ReadSnapshotFn;
  writeSnapshot?: WriteSnapshotFn;
  resolveApiKeys?: ResolveApiKeysFn;
}

export interface RefreshGeminiModelCatalogResult {
  snapshot: GeminiModelCatalogSnapshot;
  refreshed: boolean;
  newlyDiscoveredCount: number;
  statusNotice?: GeminiModelCatalogStatusNotice;
}

export interface GetGeminiModelCatalogOptions {
  userId?: string | null;
  allowLazyMonthlyRefresh?: boolean;
  signal?: AbortSignal;
  now?: () => number;
  fetchCatalog?: FetchModelCatalogFn;
  readSnapshot?: ReadSnapshotFn;
  writeSnapshot?: WriteSnapshotFn;
  resolveApiKeys?: ResolveApiKeysFn;
}

export interface GetGeminiModelCatalogResult {
  snapshot: GeminiModelCatalogSnapshot;
  statusNotice?: GeminiModelCatalogStatusNotice;
}

let memorySnapshot: GeminiModelCatalogSnapshot | null = null;
let lastFailureAt: number | null = null;
let inFlightRefresh: Promise<RefreshGeminiModelCatalogResult> | null = null;

/** Test helper to reset module-level cache state between unit tests. */
export function resetGeminiModelCatalogCacheForTests(): void {
  memorySnapshot = null;
  lastFailureAt = null;
  inFlightRefresh = null;
}

export function computeGeminiModelCatalogVersion(
  models: readonly Pick<GeminiModelCatalogEntry, 'id'>[],
): string {
  const canonical = [...new Set(models.map((model) => model.id.trim()).filter(Boolean))]
    .sort()
    .join('\n');
  return createHash('sha256').update(canonical).digest('hex');
}

export function buildBuiltinGeminiModelCatalogSnapshot(): GeminiModelCatalogSnapshot {
  const models = getBuiltinGeminiModelCatalog();
  return {
    version: SNAPSHOT_VERSION,
    catalogVersion: computeGeminiModelCatalogVersion(models),
    fetchedAt: 0,
    nextRefreshAt: 0,
    source: 'builtin',
    models,
    newlyDiscoveredModelIds: [],
    previousCatalogVersion: null,
  };
}

function isCatalogEntry(value: unknown): value is GeminiModelCatalogEntry {
  if (!value || typeof value !== 'object') return false;
  const entry = value as Partial<GeminiModelCatalogEntry>;
  return isSafeCatalogGeminiModelId(entry.id)
    && typeof entry.displayName === 'string'
    && ['flash-lite', 'flash', 'pro', 'gemma', 'other'].includes(entry.tier ?? '')
    && (entry.majorVersion === null || typeof entry.majorVersion === 'number')
    && (entry.minorVersion === null || typeof entry.minorVersion === 'number')
    && typeof entry.isPreview === 'boolean'
    && (entry.source === 'live' || entry.source === 'builtin');
}

function normalizeSnapshot(value: unknown): GeminiModelCatalogSnapshot | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Partial<GeminiModelCatalogSnapshot>;
  if (
    raw.version !== SNAPSHOT_VERSION
    || typeof raw.catalogVersion !== 'string'
    || typeof raw.fetchedAt !== 'number'
    || !Number.isFinite(raw.fetchedAt)
    || typeof raw.nextRefreshAt !== 'number'
    || !Number.isFinite(raw.nextRefreshAt)
    || (raw.source !== 'live' && raw.source !== 'builtin')
    || !Array.isArray(raw.models)
  ) {
    return null;
  }

  const models = deduplicateAndSortGeminiModels(raw.models.filter(isCatalogEntry));
  if (models.length === 0) return null;

  const newlyDiscoveredModelIds = Array.isArray(raw.newlyDiscoveredModelIds)
    ? raw.newlyDiscoveredModelIds.filter((id): id is string => isSafeCatalogGeminiModelId(id))
    : [];

  return {
    version: SNAPSHOT_VERSION,
    catalogVersion: raw.catalogVersion,
    fetchedAt: raw.fetchedAt,
    nextRefreshAt: raw.nextRefreshAt,
    source: raw.source,
    models,
    newlyDiscoveredModelIds,
    previousCatalogVersion: typeof raw.previousCatalogVersion === 'string'
      ? raw.previousCatalogVersion
      : null,
  };
}

export async function readPersistentGeminiModelCatalogSnapshot(): Promise<GeminiModelCatalogSnapshot | null> {
  try {
    const rows = await db
      .select({ valueJson: adminSettings.valueJson })
      .from(adminSettings)
      .where(eq(adminSettings.key, GEMINI_MODEL_CATALOG_SNAPSHOT_KEY))
      .limit(1);
    if (!rows.length) return null;
    const raw = rows[0].valueJson;
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return normalizeSnapshot(parsed);
  } catch (error) {
    serverLogger.warn(
      { event: 'gemini_model_catalog.read_snapshot_failed', error: String(error) },
      'Failed to read cached Gemini model catalog snapshot',
    );
    return null;
  }
}

export async function writePersistentGeminiModelCatalogSnapshot(
  snapshot: GeminiModelCatalogSnapshot,
): Promise<void> {
  const now = Date.now();
  await db
    .insert(adminSettings)
    .values({
      key: GEMINI_MODEL_CATALOG_SNAPSHOT_KEY,
      valueJson: JSON.stringify(snapshot) as never,
      source: 'system-cache',
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: adminSettings.key,
      set: {
        valueJson: JSON.stringify(snapshot) as never,
        source: 'system-cache',
        updatedAt: now,
      },
    });
}

function addCandidateKey(
  target: string[],
  seenFingerprints: Set<string>,
  rawKey: unknown,
): void {
  if (target.length >= MAX_CANDIDATE_KEYS) return;
  if (typeof rawKey !== 'string') return;
  const trimmed = rawKey.trim();
  if (!trimmed) return;
  const fingerprint = createHash('sha256').update(trimmed).digest('hex');
  if (seenFingerprints.has(fingerprint)) return;
  seenFingerprints.add(fingerprint);
  target.push(trimmed);
}

function parseDataJson(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

/**
 * Resolves deduplicated Gemini API key candidates without ever logging raw keys.
 * Order: requesting user's profiles -> runtime/env admin key -> bounded user scan.
 */
export async function collectCandidateGeminiApiKeys(
  preferredUserId?: string | null,
): Promise<string[]> {
  const candidates: string[] = [];
  const seen = new Set<string>();

  if (preferredUserId) {
    try {
      const doc = await readSmartAudioProfilesDocument(preferredUserId);
      for (const profile of doc.profiles) {
        addCandidateKey(candidates, seen, profile.geminiApiKey);
        addCandidateKey(candidates, seen, profile.backupGeminiApiKey);
        if (candidates.length >= MAX_CANDIDATE_KEYS) return candidates;
      }
    } catch {
      // Continue to fallback sources.
    }
  }

  try {
    const runtime = await getRuntimeConfig();
    addCandidateKey(candidates, seen, runtime.geminiApiKey);
  } catch {
    addCandidateKey(candidates, seen, process.env.GEMINI_API_KEY);
  }
  addCandidateKey(candidates, seen, process.env.BACKUP_GEMINI_API_KEY);

  if (candidates.length < MAX_CANDIDATE_KEYS) {
    try {
      const rows = await db
        .select({ dataJson: userPreferences.dataJson })
        .from(userPreferences)
        .limit(MAX_PREFERENCES_SCAN_ROWS);
      for (const row of rows) {
        const data = parseDataJson(row.dataJson);
        const smartAudio = data.smartAudioProfiles as { profiles?: unknown } | undefined;
        const profiles = Array.isArray(smartAudio?.profiles) ? smartAudio.profiles : [];
        for (const profile of profiles) {
          if (!profile || typeof profile !== 'object') continue;
          const record = profile as Record<string, unknown>;
          addCandidateKey(candidates, seen, record.geminiApiKey);
          addCandidateKey(candidates, seen, record.backupGeminiApiKey);
          if (candidates.length >= MAX_CANDIDATE_KEYS) return candidates;
        }
      }
    } catch {
      // Non-fatal; rely on whatever keys were already collected.
    }
  }

  return candidates;
}

function statusNoticeForError(error: unknown): GeminiModelCatalogStatusNotice {
  if (error instanceof GeminiModelCatalogApiError) {
    if (error.statusCode === 401) {
      return {
        code: 'authentication',
        message: 'Gemini authentication failed while refreshing the model list. Showing saved models.',
      };
    }
    if (error.statusCode === 403) {
      return {
        code: 'permission',
        message: 'Gemini denied access to list available models for the configured API key.',
      };
    }
    if (error.statusCode === 429) {
      return {
        code: 'rate-limit',
        message: 'Gemini rate-limited the model catalog refresh. Showing saved models.',
        ...(error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}),
      };
    }
  }
  return {
    code: 'unavailable',
    message: 'Gemini model catalog refresh is temporarily unavailable. Showing saved models.',
  };
}

async function performRefresh(
  options: RefreshGeminiModelCatalogOptions,
): Promise<RefreshGeminiModelCatalogResult> {
  const nowFn = options.now ?? Date.now;
  const now = nowFn();
  const readSnapshot = options.readSnapshot ?? readPersistentGeminiModelCatalogSnapshot;
  const writeSnapshot = options.writeSnapshot ?? writePersistentGeminiModelCatalogSnapshot;
  const fetchCatalog = options.fetchCatalog ?? fetchGeminiModelCatalog;
  const resolveApiKeys = options.resolveApiKeys ?? collectCandidateGeminiApiKeys;

  const persisted = await readSnapshot();
  const existing = persisted ?? memorySnapshot;
  const fallbackSnapshot = existing ?? buildBuiltinGeminiModelCatalogSnapshot();

  if (!options.force && lastFailureAt !== null && now - lastFailureAt < FAILURE_COOLDOWN_MS) {
    return {
      snapshot: fallbackSnapshot,
      refreshed: false,
      newlyDiscoveredCount: fallbackSnapshot.newlyDiscoveredModelIds.length,
      statusNotice: {
        code: 'unavailable',
        message: 'A recent Gemini model refresh failed. Waiting briefly before retrying automatically.',
      },
    };
  }

  const candidateKeys = await resolveApiKeys(options.preferredUserId);
  if (candidateKeys.length === 0) {
    return {
      snapshot: fallbackSnapshot,
      refreshed: false,
      newlyDiscoveredCount: 0,
      statusNotice: {
        code: 'no-api-key',
        message: 'No Gemini API key is configured yet. Add a key in Smart AI Profiles to auto-refresh live models.',
      },
    };
  }

  let lastError: unknown = null;
  for (const apiKey of candidateKeys) {
    try {
      const live = await fetchCatalog({
        apiKey,
        signal: options.signal,
      });
      const models = deduplicateAndSortGeminiModels(live.models);
      const nextCatalogVersion = computeGeminiModelCatalogVersion(models);
      const fetchedAt = nowFn();
      const nextRefreshAt = fetchedAt + GEMINI_MODEL_CATALOG_REFRESH_INTERVAL_MS;

      let snapshot: GeminiModelCatalogSnapshot;
      if (existing && existing.source === 'live' && existing.catalogVersion === nextCatalogVersion) {
        snapshot = {
          version: SNAPSHOT_VERSION,
          catalogVersion: nextCatalogVersion,
          fetchedAt,
          nextRefreshAt,
          source: 'live',
          models,
          newlyDiscoveredModelIds: existing.newlyDiscoveredModelIds,
          previousCatalogVersion: existing.previousCatalogVersion ?? null,
        };
      } else {
        const baselineIds = new Set(
          (existing?.source === 'live' ? existing.models : getBuiltinGeminiModelCatalog())
            .map((model) => model.id),
        );
        const newlyDiscoveredModelIds = models
          .filter((model) => !baselineIds.has(model.id))
          .map((model) => model.id);
        snapshot = {
          version: SNAPSHOT_VERSION,
          catalogVersion: nextCatalogVersion,
          fetchedAt,
          nextRefreshAt,
          source: 'live',
          models,
          newlyDiscoveredModelIds,
          previousCatalogVersion: existing?.catalogVersion ?? null,
        };
      }

      lastFailureAt = null;
      memorySnapshot = snapshot;
      try {
        await writeSnapshot(snapshot);
      } catch (writeError) {
        serverLogger.warn(
          { event: 'gemini_model_catalog.write_snapshot_failed', error: String(writeError) },
          'Refreshed Gemini model catalog in memory but failed to persist snapshot',
        );
      }

      serverLogger.info(
        {
          event: 'gemini_model_catalog.refreshed',
          modelCount: snapshot.models.length,
          newlyDiscoveredCount: snapshot.newlyDiscoveredModelIds.length,
          catalogVersion: snapshot.catalogVersion.slice(0, 12),
        },
        'Refreshed Gemini model catalog',
      );

      return {
        snapshot,
        refreshed: true,
        newlyDiscoveredCount: snapshot.newlyDiscoveredModelIds.length,
      };
    } catch (error) {
      lastError = error;
      if (
        error instanceof GeminiModelCatalogApiError
        && (error.statusCode === 401 || error.statusCode === 403 || error.statusCode === 429)
      ) {
        continue;
      }
      break;
    }
  }

  lastFailureAt = nowFn();
  const statusNotice = statusNoticeForError(lastError);
  serverLogger.warn(
    {
      event: 'gemini_model_catalog.refresh_failed',
      code: statusNotice.code,
      error: lastError instanceof Error ? lastError.message : String(lastError),
    },
    'Failed to refresh Gemini model catalog; retaining last-known-good snapshot',
  );

  return {
    snapshot: fallbackSnapshot,
    refreshed: false,
    newlyDiscoveredCount: 0,
    statusNotice,
  };
}

/**
 * Refreshes the shared Gemini model catalog snapshot from Google's API.
 * Concurrent calls share a single in-flight request when using default dependencies.
 */
export async function refreshGeminiModelCatalog(
  options: RefreshGeminiModelCatalogOptions = {},
): Promise<RefreshGeminiModelCatalogResult> {
  const hasInjectedDeps = Boolean(
    options.fetchCatalog || options.readSnapshot || options.writeSnapshot || options.resolveApiKeys,
  );
  if (hasInjectedDeps) {
    return performRefresh(options);
  }
  if (!inFlightRefresh) {
    inFlightRefresh = performRefresh(options).finally(() => {
      inFlightRefresh = null;
    });
  }
  return inFlightRefresh;
}

/**
 * Returns the current Gemini model catalog snapshot, optionally triggering a
 * lazy monthly refresh if no live snapshot exists or `nextRefreshAt` has passed.
 */
export async function getGeminiModelCatalog(
  options: GetGeminiModelCatalogOptions = {},
): Promise<GetGeminiModelCatalogResult> {
  const nowFn = options.now ?? Date.now;
  const now = nowFn();
  const readSnapshot = options.readSnapshot ?? readPersistentGeminiModelCatalogSnapshot;

  let snapshot: GeminiModelCatalogSnapshot | null = null;
  if (!options.readSnapshot && memorySnapshot) {
    snapshot = memorySnapshot;
  } else {
    snapshot = await readSnapshot();
    if (!options.readSnapshot && snapshot) {
      memorySnapshot = snapshot;
    }
  }

  const isStaleOrMissing = !snapshot
    || snapshot.source !== 'live'
    || now >= snapshot.nextRefreshAt;

  if (options.allowLazyMonthlyRefresh && isStaleOrMissing) {
    const refreshResult = await refreshGeminiModelCatalog({
      preferredUserId: options.userId,
      signal: options.signal,
      now: options.now,
      fetchCatalog: options.fetchCatalog,
      readSnapshot: options.readSnapshot,
      writeSnapshot: options.writeSnapshot,
      resolveApiKeys: options.resolveApiKeys,
    });
    return {
      snapshot: refreshResult.snapshot,
      ...(refreshResult.statusNotice ? { statusNotice: refreshResult.statusNotice } : {}),
    };
  }

  return {
    snapshot: snapshot ?? buildBuiltinGeminiModelCatalogSnapshot(),
  };
}
