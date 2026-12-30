import { GEMINI_MODEL_FALLBACKS } from './smart-audio-models';

/** Monthly refresh cadence (30 days in milliseconds). */
export const GEMINI_MODEL_CATALOG_REFRESH_INTERVAL_MS = 30 * 24 * 60 * 60 * 1000;

export type GeminiModelTier = 'flash-lite' | 'flash' | 'pro' | 'gemma' | 'other';

export interface GeminiModelTierMeta {
  id: GeminiModelTier;
  label: string;
  shortLabel: string;
  description: string;
}

export const GEMINI_MODEL_TIER_ORDER: readonly GeminiModelTier[] = [
  'flash',
  'flash-lite',
  'pro',
  'gemma',
  'other',
] as const;

export const GEMINI_MODEL_TIER_META: Readonly<Record<GeminiModelTier, GeminiModelTierMeta>> = {
  flash: {
    id: 'flash',
    label: 'Flash',
    shortLabel: 'Flash',
    description: 'Balanced speed and accuracy for pronunciation, drama directing, and refinement.',
  },
  'flash-lite': {
    id: 'flash-lite',
    label: 'Flash-Lite',
    shortLabel: 'Flash-Lite',
    description: 'Fast, low-cost models recommended for high-volume cleanup and batch scans.',
  },
  pro: {
    id: 'pro',
    label: 'Pro',
    shortLabel: 'Pro',
    description: 'Highest reasoning accuracy for complex scholarly or difficult chapters.',
  },
  gemma: {
    id: 'gemma',
    label: 'Gemma (Open Weights)',
    shortLabel: 'Gemma',
    description: 'Open-weights Gemma models available on Gemini API tiers.',
  },
  other: {
    id: 'other',
    label: 'Other Gemini',
    shortLabel: 'Other',
    description: 'Additional compatible Gemini text-generation models.',
  },
};

export interface BuiltinGeminiPresetModel {
  id: string;
  name: string;
}

export const BUILTIN_GEMINI_PRESET_MODELS: readonly BuiltinGeminiPresetModel[] = [
  { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash (Recommended)' },
  { id: 'gemini-3.7-flash', name: 'Gemini 3.7 Flash' },
  { id: 'gemini-3.6-flash', name: 'Gemini 3.6 Flash' },
  { id: 'gemini-3.1-flash-lite', name: 'Gemini 3.1 Flash Lite (Recommended Cleanup)' },
  { id: 'gemini-3.5-flash-lite', name: 'Gemini 3.5 Flash Lite (Newer Cleanup)' },
  { id: 'gemini-3.5-flash', name: 'Gemini 3.5 Flash' },
  { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' },
  { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro (Most Accurate)' },
  { id: 'gemma-4-31b-it', name: 'Gemma 4 31B IT (Free Tier / Open Weights)' },
] as const;

export interface GeminiModelCatalogEntry {
  id: string;
  displayName: string;
  tier: GeminiModelTier;
  majorVersion: number | null;
  minorVersion: number | null;
  isPreview: boolean;
  description?: string;
  inputTokenLimit?: number;
  outputTokenLimit?: number;
  source: 'live' | 'builtin';
}

export interface GeminiModelCatalogSnapshot {
  version: 1;
  catalogVersion: string;
  fetchedAt: number;
  nextRefreshAt: number;
  source: 'live' | 'builtin';
  models: GeminiModelCatalogEntry[];
  newlyDiscoveredModelIds: string[];
  previousCatalogVersion?: string | null;
}

export interface GeminiModelCatalogStatusNotice {
  code: 'no-api-key' | 'authentication' | 'permission' | 'rate-limit' | 'unavailable';
  message: string;
  retryAfterMs?: number;
}

export interface GeminiGeneratorModelPatch {
  profileId: string;
  aiModel?: string;
  aiModelFallbacks?: string[];
  pronunciationAiModel?: string;
  pronunciationAiModelFallbacks?: string[];
}

export interface GeminiProfileModelRecommendation {
  profileId: string;
  profileName: string;
  workerMode: string;
  currentCleanupModel: string;
  recommendedCleanupModel: string | null;
  currentPronunciationModel: string;
  recommendedPronunciationModel: string | null;
}

export interface GeminiModelUpdateOffer {
  autoPromptAvailable: boolean;
  catalogVersion: string;
  source: 'live' | 'builtin';
  upgradableProfileCount: number;
  newlyDiscoveredModelIds: string[];
  lastReviewedCatalogVersion: string | null;
  lastReviewedAt: number | null;
  legacyUpgradePending: boolean;
  profileRecommendations: GeminiProfileModelRecommendation[];
}

export interface GeminiModelSelectOption {
  id: string;
  name: string;
  tier: GeminiModelTier;
  isPreview: boolean;
  isNew: boolean;
}

const SAFE_USER_MODEL_ID_RE = /^[a-z0-9][a-z0-9._:/-]{1,127}$/i;
const SAFE_CATALOG_MODEL_ID_RE = /^[a-z0-9][a-z0-9._-]{1,127}$/i;
const SUPPORTED_MODEL_PREFIX_RE = /^(?:gemini|gemma)-/i;
const EXCLUDED_MODEL_SEGMENT_RE =
  /(?:^|-)(?:embedding|embed|aqa|imagen|veo|lyria|chirp|tts|image|nano-banana|robotics|computer-use|native-audio|live|transcribe|deep-research|vision)(?:-|$)/i;
const RETIRED_MODEL_RE = /^(?:gemini-1\.0(?:$|[-.])|gemini-pro(?:$|-\d{3}$))/i;
const NUMBERED_SNAPSHOT_RE = /-\d{3}$/;
const PREVIEW_MODEL_RE = /(?:^|-)(?:preview|exp|experimental)(?:-|$)|-\d{2}-\d{4}$|-\d{4}-\d{2}$/i;
const VERSION_RE = /^(?:gemini|gemma)-(\d+)(?:\.(\d+))?/i;

const BUILTIN_NAME_MAP = new Map<string, string>(
  BUILTIN_GEMINI_PRESET_MODELS.map((item) => [item.id, item.name]),
);

const TIER_SORT_RANK: Readonly<Record<GeminiModelTier, number>> = {
  flash: 0,
  'flash-lite': 1,
  pro: 2,
  gemma: 3,
  other: 4,
};

/** Validates user-supplied or custom model identifiers before persisting them. */
export function isSafeGeminiModelId(id: unknown): id is string {
  if (typeof id !== 'string') return false;
  const trimmed = id.trim();
  return SAFE_USER_MODEL_ID_RE.test(trimmed) && !trimmed.includes('..');
}

/** Validates model IDs returned by Google's v1beta/models endpoint. */
export function isSafeCatalogGeminiModelId(id: unknown): id is string {
  if (typeof id !== 'string') return false;
  const trimmed = id.trim();
  return SAFE_CATALOG_MODEL_ID_RE.test(trimmed) && !trimmed.includes('..');
}

export function classifyGeminiModelTier(id: string): GeminiModelTier {
  const normalized = id.trim().toLowerCase();
  if (normalized.startsWith('gemma-')) return 'gemma';
  if (/flash[-_]?lite/.test(normalized)) return 'flash-lite';
  if (/flash/.test(normalized)) return 'flash';
  if (/pro/.test(normalized)) return 'pro';
  return 'other';
}

export function parseGeminiModelVersion(id: string): {
  majorVersion: number | null;
  minorVersion: number | null;
} {
  const match = VERSION_RE.exec(id.trim());
  if (!match) return { majorVersion: null, minorVersion: null };
  const majorVersion = Number.parseInt(match[1], 10);
  const minorVersion = match[2] !== undefined ? Number.parseInt(match[2], 10) : 0;
  return {
    majorVersion: Number.isFinite(majorVersion) ? majorVersion : null,
    minorVersion: Number.isFinite(minorVersion) ? minorVersion : null,
  };
}

export function isPreviewGeminiModelId(id: string): boolean {
  return PREVIEW_MODEL_RE.test(id.trim());
}

export function formatGeminiModelDisplayName(id: string, rawDisplayName?: string | null): string {
  const builtin = BUILTIN_NAME_MAP.get(id);
  if (rawDisplayName && rawDisplayName.trim()) {
    const trimmed = rawDisplayName.trim();
    if (!builtin) return trimmed;
    return trimmed;
  }
  if (builtin) return builtin;
  return id
    .split('-')
    .map((part) => {
      if (part === 'it') return 'IT';
      if (/^\d+(?:b|\.\d+)?$/i.test(part)) return part.toUpperCase();
      return part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join(' ');
}

function isCompatibleTextModelId(id: string): boolean {
  if (!isSafeCatalogGeminiModelId(id)) return false;
  if (!SUPPORTED_MODEL_PREFIX_RE.test(id)) return false;
  if (RETIRED_MODEL_RE.test(id)) return false;
  if (EXCLUDED_MODEL_SEGMENT_RE.test(id)) return false;
  return true;
}

/**
 * Normalizes a wire entry from Google's `GET /v1beta/models` endpoint.
 * Returns null for non-text, deprecated, preview-incompatible, or malformed entries.
 */
export function normalizeWireGeminiModel(wire: unknown): GeminiModelCatalogEntry | null {
  if (!wire || typeof wire !== 'object') return null;
  const item = wire as Record<string, unknown>;
  const rawName = typeof item.name === 'string' ? item.name.trim() : '';
  if (!rawName) return null;

  const id = rawName.startsWith('models/') ? rawName.slice('models/'.length) : rawName;
  if (!isCompatibleTextModelId(id)) return null;

  const methods = item.supportedGenerationMethods;
  if (!Array.isArray(methods) || !methods.includes('generateContent')) return null;

  const { majorVersion, minorVersion } = parseGeminiModelVersion(id);
  const rawDisplayName = typeof item.displayName === 'string' ? item.displayName : null;
  const description = typeof item.description === 'string' && item.description.trim()
    ? item.description.trim().slice(0, 400)
    : undefined;
  const inputTokenLimit = typeof item.inputTokenLimit === 'number' && Number.isFinite(item.inputTokenLimit)
    ? item.inputTokenLimit
    : undefined;
  const outputTokenLimit = typeof item.outputTokenLimit === 'number' && Number.isFinite(item.outputTokenLimit)
    ? item.outputTokenLimit
    : undefined;

  return {
    id,
    displayName: formatGeminiModelDisplayName(id, rawDisplayName),
    tier: classifyGeminiModelTier(id),
    majorVersion,
    minorVersion,
    isPreview: isPreviewGeminiModelId(id),
    ...(description ? { description } : {}),
    ...(inputTokenLimit !== undefined ? { inputTokenLimit } : {}),
    ...(outputTokenLimit !== undefined ? { outputTokenLimit } : {}),
    source: 'live',
  };
}

/**
 * Compares two model entries by recency. Returns positive when `a` is newer than `b`,
 * negative when `a` is older than `b`, and 0 when tied on version + stability.
 */
export function compareGeminiModelRecency(
  a: Pick<GeminiModelCatalogEntry, 'majorVersion' | 'minorVersion' | 'isPreview'>,
  b: Pick<GeminiModelCatalogEntry, 'majorVersion' | 'minorVersion' | 'isPreview'>,
): number {
  const aMajor = a.majorVersion ?? -1;
  const bMajor = b.majorVersion ?? -1;
  if (aMajor !== bMajor) return aMajor - bMajor;

  const aMinor = a.minorVersion ?? -1;
  const bMinor = b.minorVersion ?? -1;
  if (aMinor !== bMinor) return aMinor - bMinor;

  if (a.isPreview !== b.isPreview) return a.isPreview ? -1 : 1;
  return 0;
}

/**
 * Deduplicates model entries, drops numbered snapshots (e.g. `-001`) when their
 * unversioned base ID is present, and sorts Gemini before Gemma, newest/stable first.
 */
export function deduplicateAndSortGeminiModels(
  entries: readonly GeminiModelCatalogEntry[],
): GeminiModelCatalogEntry[] {
  const byId = new Map<string, GeminiModelCatalogEntry>();
  for (const entry of entries) {
    if (!isSafeCatalogGeminiModelId(entry.id)) continue;
    const existing = byId.get(entry.id);
    if (!existing || (existing.source !== 'live' && entry.source === 'live')) {
      byId.set(entry.id, entry);
    }
  }

  const allIds = new Set(byId.keys());
  const filtered = [...byId.values()].filter((entry) => {
    if (NUMBERED_SNAPSHOT_RE.test(entry.id)) {
      const baseId = entry.id.replace(NUMBERED_SNAPSHOT_RE, '');
      if (allIds.has(baseId)) return false;
    }
    return true;
  });

  return filtered.sort((a, b) => {
    const aIsGemma = a.tier === 'gemma' ? 1 : 0;
    const bIsGemma = b.tier === 'gemma' ? 1 : 0;
    if (aIsGemma !== bIsGemma) return aIsGemma - bIsGemma;

    const recency = compareGeminiModelRecency(b, a);
    if (recency !== 0) return recency;

    const tierDiff = TIER_SORT_RANK[a.tier] - TIER_SORT_RANK[b.tier];
    if (tierDiff !== 0) return tierDiff;

    return a.id.localeCompare(b.id);
  });
}

/** Returns the built-in baseline catalog derived from the curated preset list. */
export function getBuiltinGeminiModelCatalog(): GeminiModelCatalogEntry[] {
  const entries: GeminiModelCatalogEntry[] = BUILTIN_GEMINI_PRESET_MODELS.map((preset) => {
    const { majorVersion, minorVersion } = parseGeminiModelVersion(preset.id);
    return {
      id: preset.id,
      displayName: preset.name,
      tier: classifyGeminiModelTier(preset.id),
      majorVersion,
      minorVersion,
      isPreview: isPreviewGeminiModelId(preset.id),
      source: 'builtin',
    };
  });
  return deduplicateAndSortGeminiModels(entries);
}

/**
 * Filters a catalog list by tier and optional preview inclusion.
 */
export function filterModelsByTier(
  models: readonly GeminiModelCatalogEntry[],
  tier: GeminiModelTier | 'all',
  options?: { includePreview?: boolean },
): GeminiModelCatalogEntry[] {
  const includePreview = options?.includePreview === true;
  return models.filter((model) => {
    if (!includePreview && model.isPreview) return false;
    if (tier !== 'all' && model.tier !== tier) return false;
    return true;
  });
}

/**
 * Returns the newest model in the specified tier, preferring stable releases
 * unless `includePreview` is enabled and a preview has a higher version.
 */
export function getLatestModelForTier(
  models: readonly GeminiModelCatalogEntry[],
  tier: GeminiModelTier,
  options?: { includePreview?: boolean },
): GeminiModelCatalogEntry | null {
  const candidates = filterModelsByTier(models, tier, options);
  if (candidates.length === 0) return null;
  let best = candidates[0];
  for (let i = 1; i < candidates.length; i += 1) {
    if (compareGeminiModelRecency(candidates[i], best) > 0) {
      best = candidates[i];
    }
  }
  return best;
}

/**
 * Finds a strictly newer model in the same tier as `currentModelId`.
 * Returns null if the model is custom/unversioned, already latest, or no newer model exists.
 */
export function findNewerModelInSameTier(
  models: readonly GeminiModelCatalogEntry[],
  currentModelId: string,
  options?: { includePreview?: boolean },
): GeminiModelCatalogEntry | null {
  const trimmed = currentModelId.trim();
  if (!trimmed) return null;
  const currentVersion = parseGeminiModelVersion(trimmed);
  if (currentVersion.majorVersion === null) return null;

  const tier = classifyGeminiModelTier(trimmed);
  if (tier === 'other') return null;

  const latest = getLatestModelForTier(models, tier, options);
  if (!latest || latest.id === trimmed) return null;

  const currentComparable = {
    majorVersion: currentVersion.majorVersion,
    minorVersion: currentVersion.minorVersion,
    isPreview: isPreviewGeminiModelId(trimmed),
  };
  return compareGeminiModelRecency(latest, currentComparable) > 0 ? latest : null;
}

/**
 * Computes up to 2 fallback model IDs for a given primary model.
 * Prefers older/alternate models in the same tier from the catalog, then known
 * static fallbacks, then the next best Flash / Flash-Lite model.
 */
export function computeAutoFallbackChain(
  models: readonly GeminiModelCatalogEntry[],
  primaryModelId: string,
  options?: { includePreview?: boolean },
): string[] {
  const primary = primaryModelId.trim();
  if (!primary) return [];

  const includePreview = options?.includePreview === true;
  const primaryTier = classifyGeminiModelTier(primary);
  const available = models.filter((model) => includePreview || !model.isPreview);
  const availableIds = new Set(available.map((model) => model.id));

  const fallbacks: string[] = [];
  const seen = new Set<string>([primary]);
  const push = (id: string | undefined) => {
    const trimmed = id?.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    fallbacks.push(trimmed);
  };

  // 1. Same-tier models sorted newest-first (skipping primary).
  const sameTier = deduplicateAndSortGeminiModels(
    available.filter((model) => model.tier === primaryTier && model.id !== primary),
  );
  for (const candidate of sameTier) {
    if (fallbacks.length >= 2) break;
    push(candidate.id);
  }

  // 2. Static fallback map entries if we still need fallbacks.
  const staticFallbacks = GEMINI_MODEL_FALLBACKS[primary] || [];
  for (const candidate of staticFallbacks) {
    if (fallbacks.length >= 2) break;
    if (availableIds.size === 0 || availableIds.has(candidate)) {
      push(candidate);
    }
  }

  // 3. Cross-tier safety net (prefer Flash, then Flash-Lite).
  for (const fallbackTier of ['flash', 'flash-lite'] as const) {
    if (fallbacks.length >= 2) break;
    if (fallbackTier === primaryTier) continue;
    const latest = getLatestModelForTier(available, fallbackTier, { includePreview });
    if (latest) push(latest.id);
  }

  return fallbacks.slice(0, 2);
}

/** Formats catalog entries for dropdown `<option>` elements. */
export function buildGeminiModelSelectOptions(
  models: readonly GeminiModelCatalogEntry[],
  newlyDiscoveredModelIds: readonly string[] = [],
): GeminiModelSelectOption[] {
  const newSet = new Set(newlyDiscoveredModelIds);
  return models.map((model) => {
    const badges: string[] = [];
    if (model.isPreview && !/preview/i.test(model.displayName)) badges.push('Preview');
    if (newSet.has(model.id)) badges.push('New');
    const name = badges.length > 0 ? `${model.displayName} (${badges.join(' · ')})` : model.displayName;
    return {
      id: model.id,
      name,
      tier: model.tier,
      isPreview: model.isPreview,
      isNew: newSet.has(model.id),
    };
  });
}

/** Deduplicates and normalizes fallback arrays (excluding primary, max `maxFallbacks` items). */
export function normalizeModelFallbacks(
  primaryModel: string,
  fallbacks: readonly (string | null | undefined)[] | undefined,
  maxFallbacks = 2,
): string[] {
  if (!fallbacks || maxFallbacks <= 0) return [];
  const primary = primaryModel.trim();
  const seen = new Set<string>(primary ? [primary] : []);
  const result: string[] = [];
  for (const value of fallbacks) {
    const trimmed = value?.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
    if (result.length >= maxFallbacks) break;
  }
  return result;
}

/**
 * Shifts a generator's fallback chain down by one slot when a new primary
 * model is selected: the previous primary becomes fallback #1, the previous
 * fallback #1 becomes fallback #2, etc. (deduplicated, excluding `nextPrimary`,
 * bounded to `maxFallbacks`, default 2).
 *
 * If `nextPrimary` is empty or unchanged from `previousPrimary`, returns the
 * normalized existing fallback chain without shifting.
 */
export function shiftFallbackChainForNewPrimary(
  previousPrimary: string | null | undefined,
  previousFallbacks: readonly (string | null | undefined)[] | undefined,
  nextPrimary: string,
  maxFallbacks = 2,
): string[] {
  const next = nextPrimary.trim();
  const prev = (previousPrimary ?? '').trim();
  const existing = normalizeModelFallbacks(prev, previousFallbacks, maxFallbacks);
  if (!next || next === prev) {
    return existing;
  }
  const candidates = prev ? [prev, ...existing] : existing;
  return normalizeModelFallbacks(next, candidates, maxFallbacks);
}
