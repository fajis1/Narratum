import { beforeEach, describe, expect, test, vi } from 'vitest';
import {
  computeAutoFallbackChain,
  deduplicateAndSortGeminiModels,
  filterModelsByTier,
  findNewerModelInSameTier,
  GEMINI_MODEL_CATALOG_REFRESH_INTERVAL_MS,
  getBuiltinGeminiModelCatalog,
  getLatestModelForTier,
  normalizeWireGeminiModel,
  shiftFallbackChainForNewPrimary,
} from '@/lib/shared/gemini-model-catalog';
import {
  buildGeminiModelCatalogUrl,
  fetchGeminiModelCatalog,
  GeminiModelCatalogApiError,
  GeminiModelCatalogProtocolError,
} from '@/lib/server/smart-audio/gemini-model-catalog-client';
import {
  computeGeminiModelCatalogVersion,
  getGeminiModelCatalog,
  refreshGeminiModelCatalog,
  resetGeminiModelCatalogCacheForTests,
} from '@/lib/server/smart-audio/gemini-model-catalog-cache';
import { TASK_REGISTRY } from '@/lib/server/tasks/registry';
import { refreshGeminiModelsTask } from '@/lib/server/tasks/handlers/refresh-gemini-models';
import type { GeminiModelCatalogSnapshot } from '@/lib/shared/gemini-model-catalog';

vi.mock('@/db', () => ({
  db: {
    select: vi.fn(),
    insert: vi.fn(),
  },
}));

describe('gemini-model-catalog shared helpers', () => {
  test('filters out non-text, retired, and incompatible models', () => {
    expect(normalizeWireGeminiModel({
      name: 'models/gemini-4.0-flash',
      displayName: 'Gemini 4.0 Flash',
      supportedGenerationMethods: ['generateContent', 'countTokens'],
    })).toMatchObject({
      id: 'gemini-4.0-flash',
      tier: 'flash',
      majorVersion: 4,
      minorVersion: 0,
      isPreview: false,
      source: 'live',
    });

    expect(normalizeWireGeminiModel({
      name: 'models/gemini-3.8-flash-tts',
      supportedGenerationMethods: ['generateContent'],
    })).toBeNull();
    expect(normalizeWireGeminiModel({
      name: 'models/text-embedding-004',
      supportedGenerationMethods: ['embedContent'],
    })).toBeNull();
    expect(normalizeWireGeminiModel({
      name: 'models/gemini-embedding-001',
      supportedGenerationMethods: ['embedContent', 'generateContent'],
    })).toBeNull();
    expect(normalizeWireGeminiModel({
      name: 'models/imagen-3.0-generate-002',
      supportedGenerationMethods: ['generateContent'],
    })).toBeNull();
    expect(normalizeWireGeminiModel({
      name: 'models/gemini-1.0-pro',
      supportedGenerationMethods: ['generateContent'],
    })).toBeNull();
    expect(normalizeWireGeminiModel({
      name: 'models/gemini-2.5-flash-image-preview',
      supportedGenerationMethods: ['generateContent'],
    })).toBeNull();
    expect(normalizeWireGeminiModel({
      name: 'models/gemini-2.5-flash-native-audio-dialog',
      supportedGenerationMethods: ['generateContent'],
    })).toBeNull();
    expect(normalizeWireGeminiModel({
      name: 'models/gemma-4-31b-it',
      supportedGenerationMethods: ['generateContent'],
    })).toMatchObject({
      id: 'gemma-4-31b-it',
      tier: 'gemma',
      majorVersion: 4,
    });
  });

  test('deduplicates numbered snapshots and sorts Gemini newest/stable first before Gemma', () => {
    const raw = [
      { name: 'models/gemma-4-31b-it', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-2.5-flash-001', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-4.0-flash-preview', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-3.8-flash', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-3.5-flash-lite', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-3.0-pro', supportedGenerationMethods: ['generateContent'] },
    ]
      .map(normalizeWireGeminiModel)
      .filter((entry): entry is NonNullable<typeof entry> => entry !== null);

    const sorted = deduplicateAndSortGeminiModels(raw);
    expect(sorted.map((item) => item.id)).toEqual([
      'gemini-4.0-flash-preview',
      'gemini-3.8-flash',
      'gemini-3.5-flash-lite',
      'gemini-3.0-pro',
      'gemini-2.5-flash',
      'gemma-4-31b-it',
    ]);
  });

  test('recommends newer models in same tier and respects preview opt-in', () => {
    const models = deduplicateAndSortGeminiModels([
      ...getBuiltinGeminiModelCatalog(),
      normalizeWireGeminiModel({
        name: 'models/gemini-4.0-flash-preview',
        supportedGenerationMethods: ['generateContent'],
      })!,
      normalizeWireGeminiModel({
        name: 'models/gemini-3.9-flash-lite',
        supportedGenerationMethods: ['generateContent'],
      })!,
    ]);

    expect(getLatestModelForTier(models, 'flash')?.id).toBe('gemini-3.8-flash');
    expect(getLatestModelForTier(models, 'flash', { includePreview: true })?.id).toBe('gemini-4.0-flash-preview');
    expect(findNewerModelInSameTier(models, 'gemini-3.7-flash')?.id).toBe('gemini-3.8-flash');
    expect(findNewerModelInSameTier(models, 'gemini-3.1-flash-lite')?.id).toBe('gemini-3.9-flash-lite');
    expect(findNewerModelInSameTier(models, 'gemini-3.8-flash')?.id).toBeUndefined();
    expect(findNewerModelInSameTier(models, 'gemini-3.8-flash', { includePreview: true })?.id).toBe('gemini-4.0-flash-preview');
    expect(findNewerModelInSameTier(models, 'custom-finetune-v1')).toBeNull();
    expect(filterModelsByTier(models, 'flash-lite').every((m) => m.tier === 'flash-lite')).toBe(true);
  });

  test('computes bounded, deduplicated fallback chains', () => {
    const models = getBuiltinGeminiModelCatalog();
    const fallbacks = computeAutoFallbackChain(models, 'gemini-3.8-flash');
    expect(fallbacks).toHaveLength(2);
    expect(fallbacks).not.toContain('gemini-3.8-flash');
    expect(fallbacks).toEqual(['gemini-3.7-flash', 'gemini-3.6-flash']);
  });

  test('shifts previous primary into fallback slots when selecting a new primary model', () => {
    // 2 existing fallbacks: old primary becomes #1, old #1 becomes #2, old #2 drops off.
    expect(shiftFallbackChainForNewPrimary('A', ['B', 'D'], 'C')).toEqual(['A', 'B']);
    // 1 existing fallback: old primary becomes #1, old #1 shifts to #2.
    expect(shiftFallbackChainForNewPrimary('A', ['B'], 'C')).toEqual(['A', 'B']);
    // 0 existing fallbacks: only old primary is added (never invents extra catalog models).
    expect(shiftFallbackChainForNewPrimary('A', [], 'C')).toEqual(['A']);
    // Same primary selected: existing fallbacks stay untouched.
    expect(shiftFallbackChainForNewPrimary('A', ['B', 'D'], 'A')).toEqual(['B', 'D']);
    // Promoting fallback #1 to primary: deduplicates and preserves old #2.
    expect(shiftFallbackChainForNewPrimary('A', ['B', 'D'], 'B')).toEqual(['A', 'D']);
    // Promoting fallback #2 to primary: deduplicates and preserves old #1.
    expect(shiftFallbackChainForNewPrimary('A', ['B', 'D'], 'D')).toEqual(['A', 'B']);
    // Empty/unset previous primary: preserves existing fallbacks minus nextPrimary.
    expect(shiftFallbackChainForNewPrimary('', ['B', 'D'], 'B')).toEqual(['D']);
    expect(shiftFallbackChainForNewPrimary(undefined, ['B', 'D'], 'C')).toEqual(['B', 'D']);
  });
});

describe('gemini-model-catalog client', () => {
  test('never puts API key in URL and paginates with x-goog-api-key header', async () => {
    const url = buildGeminiModelCatalogUrl('tok-1');
    expect(url).toContain('pageToken=tok-1');
    expect(url).not.toContain('key=');

    const seenHeaders: string[] = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const target = String(input);
      expect(target).not.toContain('secret-key');
      const headers = init?.headers as Record<string, string>;
      seenHeaders.push(headers['x-goog-api-key']);
      if (!target.includes('pageToken=')) {
        return new Response(JSON.stringify({
          models: [{ name: 'models/gemini-3.8-flash', supportedGenerationMethods: ['generateContent'] }],
          nextPageToken: 'page-2',
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        models: [{ name: 'models/gemini-3.5-flash-lite', supportedGenerationMethods: ['generateContent'] }],
      }), { status: 200 });
    }) as unknown as typeof fetch;

    const result = await fetchGeminiModelCatalog({ apiKey: 'secret-key', fetchImpl });
    expect(result.pageCount).toBe(2);
    expect(seenHeaders).toEqual(['secret-key', 'secret-key']);
    expect(result.models.map((m) => m.id)).toEqual(['gemini-3.8-flash', 'gemini-3.5-flash-lite']);
  });

  test('guards against repeated page tokens and maps HTTP errors', async () => {
    const loopFetch = vi.fn(async () => new Response(JSON.stringify({
      models: [{ name: 'models/gemini-3.8-flash', supportedGenerationMethods: ['generateContent'] }],
      nextPageToken: 'repeat',
    }), { status: 200 })) as unknown as typeof fetch;

    await expect(fetchGeminiModelCatalog({ apiKey: 'k', fetchImpl: loopFetch }))
      .rejects.toBeInstanceOf(GeminiModelCatalogProtocolError);

    const errFetch = vi.fn(async () => new Response(JSON.stringify({
      error: { message: 'API key invalid', status: 'INVALID_ARGUMENT' },
    }), { status: 401 })) as unknown as typeof fetch;

    await expect(fetchGeminiModelCatalog({ apiKey: 'bad', fetchImpl: errFetch }))
      .rejects.toMatchObject({ name: GeminiModelCatalogApiError.name, statusCode: 401 });
  });
});

describe('gemini-model-catalog cache and monthly scheduled task', () => {
  beforeEach(() => {
    resetGeminiModelCatalogCacheForTests();
  });

  test('registers monthly refresh task in TASK_REGISTRY with 30-day cadence', () => {
    const def = TASK_REGISTRY['refresh-gemini-models'];
    expect(def).toBeDefined();
    expect(def.defaultIntervalMs).toBe(GEMINI_MODEL_CATALOG_REFRESH_INTERVAL_MS);
    expect(def.defaultIntervalMs).toBe(30 * 24 * 60 * 60 * 1000);
  });

  test('tracks newly discovered models across monthly refreshes and fails over keys', async () => {
    let persisted: GeminiModelCatalogSnapshot | null = null;
    let nowMs = 1_700_000_000_000;

    const firstResult = await refreshGeminiModelCatalog({
      now: () => nowMs,
      readSnapshot: async () => persisted,
      writeSnapshot: async (snap) => { persisted = snap; },
      resolveApiKeys: async () => ['bad-key', 'good-key'],
      fetchCatalog: async ({ apiKey }) => {
        if (apiKey === 'bad-key') {
          throw new GeminiModelCatalogApiError('Unauthorized', 401, 'bad key');
        }
        return {
          fetchedAt: nowMs,
          pageCount: 1,
          models: [
            ...getBuiltinGeminiModelCatalog().map((m) => ({ ...m, source: 'live' as const })),
            normalizeWireGeminiModel({
              name: 'models/gemini-4.0-flash',
              supportedGenerationMethods: ['generateContent'],
            })!,
          ],
        };
      },
    });

    expect(firstResult.refreshed).toBe(true);
    expect(firstResult.snapshot.newlyDiscoveredModelIds).toEqual(['gemini-4.0-flash']);
    expect(firstResult.snapshot.nextRefreshAt).toBe(nowMs + GEMINI_MODEL_CATALOG_REFRESH_INTERVAL_MS);

    // Calling getGeminiModelCatalog before 30 days should NOT re-fetch.
    const fetchSpy = vi.fn();
    nowMs += 10 * 24 * 60 * 60 * 1000;
    const cached = await getGeminiModelCatalog({
      now: () => nowMs,
      allowLazyMonthlyRefresh: true,
      readSnapshot: async () => persisted,
      fetchCatalog: fetchSpy,
      resolveApiKeys: async () => ['good-key'],
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(cached.snapshot.catalogVersion).toBe(firstResult.snapshot.catalogVersion);

    // Calling getGeminiModelCatalog after 30 days triggers lazy monthly refresh.
    nowMs += 25 * 24 * 60 * 60 * 1000;
    const secondModels = [
      ...firstResult.snapshot.models,
      normalizeWireGeminiModel({
        name: 'models/gemini-4.1-flash-lite',
        supportedGenerationMethods: ['generateContent'],
      })!,
    ];
    const refreshed = await getGeminiModelCatalog({
      now: () => nowMs,
      allowLazyMonthlyRefresh: true,
      readSnapshot: async () => persisted,
      writeSnapshot: async (snap) => { persisted = snap; },
      resolveApiKeys: async () => ['good-key'],
      fetchCatalog: async () => ({ fetchedAt: nowMs, pageCount: 1, models: secondModels }),
    });
    expect(refreshed.snapshot.newlyDiscoveredModelIds).toEqual(['gemini-4.1-flash-lite']);
    expect(refreshed.snapshot.catalogVersion).toBe(computeGeminiModelCatalogVersion(secondModels));
  });

  test('returns graceful no-api-key notice without throwing', async () => {
    const result = await refreshGeminiModelCatalog({
      readSnapshot: async () => null,
      writeSnapshot: async () => undefined,
      resolveApiKeys: async () => [],
    });
    expect(result.refreshed).toBe(false);
    expect(result.statusNotice?.code).toBe('no-api-key');
    expect(result.snapshot.source).toBe('builtin');
  });

  test('scheduled task handler summarizes refresh outcome and skips when no key exists', async () => {
    const { db } = await import('@/db');
    const mockSelect = db.select as unknown as ReturnType<typeof vi.fn>;
    mockSelect.mockImplementation(() => ({
      from: () => ({
        where: () => ({
          limit: async () => [],
        }),
        limit: async () => [],
      }),
    }));

    const outcome = await refreshGeminiModelsTask({
      signal: new AbortController().signal,
      deadlineAt: Date.now() + 60_000,
    });
    expect(outcome?.summary).toContain('Skipped Gemini model refresh');
  });
});
