import { beforeEach, describe, expect, test, vi } from 'vitest';
import { NextRequest } from 'next/server';
import {
  applyBulkGeminiModelUpdatesToData,
  buildGeminiModelUpdateOfferFromData,
  PRONUNCIATION_MODEL_UPGRADE_ID,
} from '@/lib/server/smart-audio-profiles';
import {
  GEMINI_MODEL_CATALOG_REFRESH_INTERVAL_MS,
  getBuiltinGeminiModelCatalog,
  normalizeWireGeminiModel,
  shiftFallbackChainForNewPrimary,
  type GeminiModelCatalogSnapshot,
} from '@/lib/shared/gemini-model-catalog';

const mocks = vi.hoisted(() => ({
  requireAuthContext: vi.fn(),
  getGeminiModelCatalog: vi.fn(),
  refreshGeminiModelCatalog: vi.fn(),
  readSmartAudioProfilesDocument: vi.fn(),
  readGeminiModelUpdateOfferForUser: vi.fn(),
  saveBulkGeminiModelUpdatesForUser: vi.fn(),
}));

vi.mock('@/lib/server/auth/auth', () => ({
  requireAuthContext: mocks.requireAuthContext,
}));
vi.mock('@/lib/server/smart-audio/gemini-model-catalog-cache', () => ({
  getGeminiModelCatalog: mocks.getGeminiModelCatalog,
  refreshGeminiModelCatalog: mocks.refreshGeminiModelCatalog,
}));
vi.mock('@/lib/server/smart-audio-profiles', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/server/smart-audio-profiles')>();
  return {
    ...actual,
    readSmartAudioProfilesDocument: mocks.readSmartAudioProfilesDocument,
    readGeminiModelUpdateOfferForUser: mocks.readGeminiModelUpdateOfferForUser,
    saveBulkGeminiModelUpdatesForUser: mocks.saveBulkGeminiModelUpdatesForUser,
  };
});

function makeLiveSnapshot(
  catalogVersion: string,
  extraIds: string[] = [],
  newlyDiscoveredModelIds: string[] = [],
): GeminiModelCatalogSnapshot {
  const extras = extraIds
    .map((id) => normalizeWireGeminiModel({
      name: `models/${id}`,
      supportedGenerationMethods: ['generateContent'],
    }))
    .filter((item): item is NonNullable<typeof item> => item !== null);
  return {
    version: 1,
    catalogVersion,
    fetchedAt: 1_700_000_000_000,
    nextRefreshAt: 1_700_000_000_000 + GEMINI_MODEL_CATALOG_REFRESH_INTERVAL_MS,
    source: 'live',
    models: [
      ...getBuiltinGeminiModelCatalog().map((m) => ({ ...m, source: 'live' as const })),
      ...extras,
    ],
    newlyDiscoveredModelIds,
    previousCatalogVersion: null,
  };
}

function makeSampleData(): Record<string, unknown> {
  return {
    unrelatedKey: 'keep-me',
    smartAudioProfiles: {
      selectedProfileId: 'p1',
      profiles: [
        {
          id: 'p1',
          name: 'Biblical Scholar',
          aiModel: 'gemini-3.1-flash-lite',
          aiModelFallbacks: ['gemini-2.5-flash'],
          pronunciationAiModel: 'gemini-3.7-flash',
          pronunciationAiModelFallbacks: ['gemini-3.6-flash'],
          customTtsPrompt: 'keep-prompt',
          abbreviations: { 'Dr.': 'Doctor' },
          pronunciations: { Logos: '/loʊɡɒs/' },
          books: {},
          workerMode: 'scholar',
          geminiApiKey: 'secret-primary-key',
          backupGeminiApiKey: 'secret-backup-key',
          groqApiKey: 'secret-groq-key',
          googleCloudServiceAccountJson: '{"client_email":"svc@example.com"}',
          dramaCastLibrary: {
            narrator: { name: 'Narrator', voiceId: 'Kore', savedAt: 123 },
          },
          useMcpAgent: true,
          mcpPreferredAgent: 'codex',
        },
        {
          id: 'p2',
          name: 'Audio Drama',
          aiModel: 'gemini-3.7-flash',
          pronunciationAiModel: 'gemini-3.8-flash',
          customTtsPrompt: 'drama-prompt',
          abbreviations: {},
          pronunciations: {},
          books: {},
          workerMode: 'drama-gemini-tts',
        },
      ],
    },
  };
}

describe('bulk Gemini model offer and updates', () => {
  test('auto-prompts on new catalog version or upgrades, suppresses after review, re-prompts on next version', () => {
    const data = makeSampleData();
    const v1 = makeLiveSnapshot('ver-1', ['gemini-4.0-flash'], ['gemini-4.0-flash']);
    const initialOffer = buildGeminiModelUpdateOfferFromData(data, v1);

    expect(initialOffer.autoPromptAvailable).toBe(true);
    expect(initialOffer.upgradableProfileCount).toBe(2);
    expect(initialOffer.newlyDiscoveredModelIds).toEqual(['gemini-4.0-flash']);

    applyBulkGeminiModelUpdatesToData(data, { dismissOnly: true, catalogVersion: 'ver-1', now: 100 });
    const afterDismiss = buildGeminiModelUpdateOfferFromData(data, v1);
    expect(afterDismiss.autoPromptAvailable).toBe(false);
    expect(afterDismiss.lastReviewedCatalogVersion).toBe('ver-1');

    // Next monthly refresh with new catalogVersion re-prompts!
    const v2 = makeLiveSnapshot('ver-2', ['gemini-4.0-flash', 'gemini-4.1-flash-lite'], ['gemini-4.1-flash-lite']);
    const nextMonthOffer = buildGeminiModelUpdateOfferFromData(data, v2);
    expect(nextMonthOffer.autoPromptAvailable).toBe(true);
    expect(nextMonthOffer.newlyDiscoveredModelIds).toEqual(['gemini-4.1-flash-lite']);
  });

  test('bulk updates modify only model fields and preserve secrets, prompts, cast library, and MCP settings', () => {
    const data = makeSampleData();
    const result = applyBulkGeminiModelUpdatesToData(data, {
      catalogVersion: 'ver-bulk',
      now: 999,
      updates: [
        {
          profileId: 'p1',
          aiModel: 'gemini-3.5-flash-lite',
          aiModelFallbacks: ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-2.5-flash', 'extra-ignored'],
          pronunciationAiModel: 'gemini-4.0-flash',
          pronunciationAiModelFallbacks: ['gemini-3.8-flash', 'gemini-3.7-flash'],
        },
        {
          profileId: 'p2',
          aiModel: 'gemini-4.0-flash',
        },
      ],
    });

    expect(result.updatedProfileCount).toBe(2);
    const p1 = result.document.profiles[0];
    const p2 = result.document.profiles[1];

    expect(p1.aiModel).toBe('gemini-3.5-flash-lite');
    expect(p1.aiModelFallbacks).toEqual(['gemini-3.1-flash-lite', 'gemini-2.5-flash']);
    expect(p1.pronunciationAiModel).toBe('gemini-4.0-flash');
    expect(p1.pronunciationAiModelFallbacks).toEqual(['gemini-3.8-flash', 'gemini-3.7-flash']);
    // Strictly preserve everything else
    expect(p1.geminiApiKey).toBe('secret-primary-key');
    expect(p1.backupGeminiApiKey).toBe('secret-backup-key');
    expect(p1.groqApiKey).toBe('secret-groq-key');
    expect(p1.googleCloudServiceAccountJson).toBe('{"client_email":"svc@example.com"}');
    expect(p1.customTtsPrompt).toBe('keep-prompt');
    expect(p1.abbreviations).toEqual({ 'Dr.': 'Doctor' });
    expect(p1.pronunciations).toEqual({ Logos: '/loʊɡɒs/' });
    expect(p1.dramaCastLibrary).toEqual({
      narrator: { name: 'Narrator', voiceId: 'Kore', savedAt: 123 },
    });
    expect(p1.useMcpAgent).toBe(true);
    expect(p1.mcpPreferredAgent).toBe('codex');

    // Cleanup-only update on p2 leaves pronunciationAiModel untouched
    expect(p2.aiModel).toBe('gemini-4.0-flash');
    expect(p2.pronunciationAiModel).toBe('gemini-3.8-flash');

    expect(data.unrelatedKey).toBe('keep-me');
    expect((data.smartAudioModelUpgradeDecisions as Record<string, string>)[PRONUNCIATION_MODEL_UPGRADE_ID]).toBe('upgrade');
  });

  test('applies shifted fallback chains while preserving secrets, prompts, and MCP settings', () => {
    const data = makeSampleData();
    const doc = data.smartAudioProfiles as {
      profiles: Array<{
        id: string;
        aiModel: string;
        aiModelFallbacks?: string[];
        pronunciationAiModel: string;
        pronunciationAiModelFallbacks?: string[];
      }>;
    };
    doc.profiles[0].aiModelFallbacks = ['gemini-2.5-flash-lite', 'gemini-2.0-flash-lite'];
    doc.profiles[0].pronunciationAiModelFallbacks = ['gemini-3.6-flash', 'gemini-3.5-flash'];

    const result = applyBulkGeminiModelUpdatesToData(data, {
      catalogVersion: 'ver-shift',
      now: 1234,
      updates: [
        {
          profileId: 'p1',
          aiModel: 'gemini-3.5-flash-lite',
          aiModelFallbacks: shiftFallbackChainForNewPrimary(
            doc.profiles[0].aiModel,
            doc.profiles[0].aiModelFallbacks,
            'gemini-3.5-flash-lite',
          ),
          pronunciationAiModel: 'gemini-4.0-flash',
          pronunciationAiModelFallbacks: shiftFallbackChainForNewPrimary(
            doc.profiles[0].pronunciationAiModel,
            doc.profiles[0].pronunciationAiModelFallbacks,
            'gemini-4.0-flash',
          ),
        },
      ],
    });

    const p1 = result.document.profiles[0];
    expect(p1.aiModel).toBe('gemini-3.5-flash-lite');
    expect(p1.aiModelFallbacks).toEqual(['gemini-3.1-flash-lite', 'gemini-2.5-flash-lite']);
    expect(p1.pronunciationAiModel).toBe('gemini-4.0-flash');
    expect(p1.pronunciationAiModelFallbacks).toEqual(['gemini-3.7-flash', 'gemini-3.6-flash']);
    expect(p1.geminiApiKey).toBe('secret-primary-key');
    expect(p1.customTtsPrompt).toBe('keep-prompt');
    expect(p1.pronunciations).toEqual({ Logos: '/loʊɡɒs/' });
    expect(p1.dramaCastLibrary).toEqual({
      narrator: { name: 'Narrator', voiceId: 'Kore', savedAt: 123 },
    });
    expect(p1.useMcpAgent).toBe(true);
    expect(p1.mcpPreferredAgent).toBe('codex');
  });

  test('rejects invalid model IDs without mutating stored profiles', () => {
    const data = makeSampleData();
    expect(() => applyBulkGeminiModelUpdatesToData(data, {
      updates: [{ profileId: 'p1', aiModel: 'bad model with spaces!' }],
    })).toThrow();
    const doc = data.smartAudioProfiles as { profiles: Array<{ aiModel: string }> };
    expect(doc.profiles[0].aiModel).toBe('gemini-3.1-flash-lite');
  });
});

describe('/api/gemini-models route', () => {
  const sampleSnap = makeLiveSnapshot('ver-api', ['gemini-4.0-flash'], ['gemini-4.0-flash']);

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireAuthContext.mockResolvedValue({ userId: 'user-1' });
    mocks.getGeminiModelCatalog.mockResolvedValue({ snapshot: sampleSnap });
    mocks.refreshGeminiModelCatalog.mockResolvedValue({
      snapshot: sampleSnap,
      refreshed: true,
      newlyDiscoveredCount: 1,
    });
    mocks.readSmartAudioProfilesDocument.mockResolvedValue({
      selectedProfileId: 'p1',
      profiles: (makeSampleData().smartAudioProfiles as { profiles: unknown[] }).profiles,
    });
    mocks.readGeminiModelUpdateOfferForUser.mockResolvedValue({
      autoPromptAvailable: true,
      catalogVersion: 'ver-api',
      source: 'live',
      upgradableProfileCount: 1,
      newlyDiscoveredModelIds: ['gemini-4.0-flash'],
      lastReviewedCatalogVersion: null,
      lastReviewedAt: null,
      legacyUpgradePending: false,
      profileRecommendations: [],
    });
  });

  test('enforces authentication on GET and POST', async () => {
    const denied = new Response('Unauthorized', { status: 401 });
    mocks.requireAuthContext.mockResolvedValue(denied);
    const { GET, POST } = await import('@/app/api/gemini-models/route');
    expect(await GET(new NextRequest('http://localhost/api/gemini-models'))).toBe(denied);
    expect(await POST(new NextRequest('http://localhost/api/gemini-models', {
      method: 'POST',
      body: JSON.stringify({ action: 'refresh' }),
    }))).toBe(denied);
  });

  test('GET returns catalog, offer, and redacted profiles (never raw API keys)', async () => {
    const { GET } = await import('@/app/api/gemini-models/route');
    const res = await GET(new NextRequest('http://localhost/api/gemini-models'));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.catalog.catalogVersion).toBe('ver-api');
    expect(body.profiles[0].geminiApiKey).toBeUndefined();
    expect(body.profiles[0].geminiApiKeyConfigured).toBe(true);
    expect(mocks.getGeminiModelCatalog).toHaveBeenCalledWith({
      userId: 'user-1',
      allowLazyMonthlyRefresh: true,
    });
  });

  test('POST supports refresh, apply, dismiss, and rejects invalid actions/payloads', async () => {
    const { POST } = await import('@/app/api/gemini-models/route');

    const refreshRes = await POST(new NextRequest('http://localhost/api/gemini-models', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'refresh' }),
    }));
    expect(refreshRes.status).toBe(200);
    expect((await refreshRes.json()).refreshed).toBe(true);

    mocks.saveBulkGeminiModelUpdatesForUser.mockResolvedValue({
      updatedProfileCount: 1,
      document: {
        selectedProfileId: 'p1',
        profiles: (makeSampleData().smartAudioProfiles as { profiles: unknown[] }).profiles,
      },
    });
    const applyRes = await POST(new NextRequest('http://localhost/api/gemini-models', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        action: 'apply',
        catalogVersion: 'ver-api',
        updates: [{ profileId: 'p1', aiModel: 'gemini-4.0-flash' }],
      }),
    }));
    expect(applyRes.status).toBe(200);
    const applyBody = await applyRes.json();
    expect(applyBody.updatedProfileCount).toBe(1);
    expect(applyBody.smartAudioProfiles[0].geminiApiKey).toBeUndefined();

    const badApply = await POST(new NextRequest('http://localhost/api/gemini-models', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'apply', updates: [] }),
    }));
    expect(badApply.status).toBe(400);

    const dismissRes = await POST(new NextRequest('http://localhost/api/gemini-models', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'dismiss', catalogVersion: 'ver-api' }),
    }));
    expect(dismissRes.status).toBe(200);

    const unknownAction = await POST(new NextRequest('http://localhost/api/gemini-models', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'nope' }),
    }));
    expect(unknownAction.status).toBe(400);
  });
});
