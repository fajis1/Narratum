import { NextRequest, NextResponse } from 'next/server';
import { requireAuthContext } from '@/lib/server/auth/auth';
import { errorResponse } from '@/lib/server/errors/next-response';
import { serverLogger } from '@/lib/server/logger';
import {
  getGeminiModelCatalog,
  refreshGeminiModelCatalog,
} from '@/lib/server/smart-audio/gemini-model-catalog-cache';
import {
  readGeminiModelUpdateOfferForUser,
  readSmartAudioProfilesDocument,
  redactSmartAudioProfilesDocument,
  saveBulkGeminiModelUpdatesForUser,
} from '@/lib/server/smart-audio-profiles';
import {
  GEMINI_MODEL_CATALOG_REFRESH_INTERVAL_MS,
  type GeminiGeneratorModelPatch,
} from '@/lib/shared/gemini-model-catalog';

export const dynamic = 'force-dynamic';

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function parsePatches(raw: unknown): GeminiGeneratorModelPatch[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const patches: GeminiGeneratorModelPatch[] = [];
  for (const item of raw) {
    if (!isRecord(item)) return null;
    const profileId = typeof item.profileId === 'string' ? item.profileId.trim() : '';
    if (!profileId) return null;
    const patch: GeminiGeneratorModelPatch = { profileId };
    if (item.aiModel !== undefined) {
      if (typeof item.aiModel !== 'string') return null;
      patch.aiModel = item.aiModel;
    }
    if (item.aiModelFallbacks !== undefined) {
      if (!Array.isArray(item.aiModelFallbacks) || !item.aiModelFallbacks.every((v) => typeof v === 'string')) {
        return null;
      }
      patch.aiModelFallbacks = item.aiModelFallbacks;
    }
    if (item.pronunciationAiModel !== undefined) {
      if (typeof item.pronunciationAiModel !== 'string') return null;
      patch.pronunciationAiModel = item.pronunciationAiModel;
    }
    if (item.pronunciationAiModelFallbacks !== undefined) {
      if (
        !Array.isArray(item.pronunciationAiModelFallbacks)
        || !item.pronunciationAiModelFallbacks.every((v) => typeof v === 'string')
      ) {
        return null;
      }
      patch.pronunciationAiModelFallbacks = item.pronunciationAiModelFallbacks;
    }
    patches.push(patch);
  }
  return patches;
}

export async function GET(request: NextRequest) {
  try {
    const ctxOrRes = await requireAuthContext(request);
    if (ctxOrRes instanceof Response) return ctxOrRes;
    const userId = ctxOrRes.userId;

    const { snapshot, statusNotice } = await getGeminiModelCatalog({
      userId,
      allowLazyMonthlyRefresh: true,
    });
    const profilesDoc = redactSmartAudioProfilesDocument(
      await readSmartAudioProfilesDocument(userId),
    );
    const offer = await readGeminiModelUpdateOfferForUser(userId, snapshot);

    return NextResponse.json({
      catalog: {
        ...snapshot,
        refreshIntervalMs: GEMINI_MODEL_CATALOG_REFRESH_INTERVAL_MS,
      },
      offer,
      profiles: profilesDoc.profiles,
      selectedProfileId: profilesDoc.selectedProfileId,
      ...(statusNotice ? { statusNotice } : {}),
    });
  } catch (error) {
    serverLogger.warn(
      { event: 'gemini_models.get_failed', error },
      'Failed to load Gemini model catalog',
    );
    return errorResponse(error, {
      apiErrorMessage: 'Failed to load Gemini models',
      normalize: { code: 'GEMINI_MODELS_LOAD_FAILED', errorClass: 'upstream' },
    });
  }
}

export async function POST(request: NextRequest) {
  try {
    const ctxOrRes = await requireAuthContext(request);
    if (ctxOrRes instanceof Response) return ctxOrRes;
    const userId = ctxOrRes.userId;

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: 'Invalid JSON request body.' }, { status: 400 });
    }
    if (!isRecord(body) || typeof body.action !== 'string') {
      return NextResponse.json({ error: 'Missing action field.' }, { status: 400 });
    }

    if (body.action === 'refresh') {
      const refreshResult = await refreshGeminiModelCatalog({
        preferredUserId: userId,
        force: true,
      });
      const profilesDoc = redactSmartAudioProfilesDocument(
        await readSmartAudioProfilesDocument(userId),
      );
      const offer = await readGeminiModelUpdateOfferForUser(userId, refreshResult.snapshot);
      return NextResponse.json({
        success: true,
        refreshed: refreshResult.refreshed,
        newlyDiscoveredCount: refreshResult.newlyDiscoveredCount,
        catalog: {
          ...refreshResult.snapshot,
          refreshIntervalMs: GEMINI_MODEL_CATALOG_REFRESH_INTERVAL_MS,
        },
        offer,
        profiles: profilesDoc.profiles,
        selectedProfileId: profilesDoc.selectedProfileId,
        ...(refreshResult.statusNotice ? { statusNotice: refreshResult.statusNotice } : {}),
      });
    }

    if (body.action === 'dismiss') {
      const catalogVersion = typeof body.catalogVersion === 'string' && body.catalogVersion.trim()
        ? body.catalogVersion.trim()
        : undefined;
      await saveBulkGeminiModelUpdatesForUser(userId, {
        dismissOnly: true,
        catalogVersion,
      });
      const { snapshot } = await getGeminiModelCatalog({
        userId,
        allowLazyMonthlyRefresh: false,
      });
      const offer = await readGeminiModelUpdateOfferForUser(userId, snapshot);
      serverLogger.info(
        {
          event: 'gemini_models.update_dismissed',
          catalogVersion: (catalogVersion ?? snapshot.catalogVersion).slice(0, 12),
        },
        'User dismissed Gemini model update prompt',
      );
      return NextResponse.json({ success: true, offer });
    }

    if (body.action === 'apply') {
      const updates = parsePatches(body.updates);
      if (!updates) {
        return NextResponse.json(
          { error: 'Expected a non-empty updates array with valid profileId and model fields.' },
          { status: 400 },
        );
      }
      const catalogVersion = typeof body.catalogVersion === 'string' && body.catalogVersion.trim()
        ? body.catalogVersion.trim()
        : undefined;

      let result;
      try {
        result = await saveBulkGeminiModelUpdatesForUser(userId, {
          updates,
          catalogVersion,
        });
      } catch (validationError) {
        return NextResponse.json(
          { error: validationError instanceof Error ? validationError.message : 'Invalid model selection.' },
          { status: 400 },
        );
      }

      const { snapshot } = await getGeminiModelCatalog({
        userId,
        allowLazyMonthlyRefresh: false,
      });
      const safeDoc = redactSmartAudioProfilesDocument(result.document);
      const offer = await readGeminiModelUpdateOfferForUser(userId, snapshot);

      serverLogger.info(
        {
          event: 'gemini_models.bulk_updated',
          updatedProfileCount: result.updatedProfileCount,
          catalogVersion: (catalogVersion ?? snapshot.catalogVersion).slice(0, 12),
        },
        'Bulk-updated Gemini generator models for user profiles',
      );

      return NextResponse.json({
        success: true,
        updatedProfileCount: result.updatedProfileCount,
        smartAudioProfiles: safeDoc.profiles,
        selectedSmartAudioProfileId: safeDoc.selectedProfileId,
        offer,
      });
    }

    return NextResponse.json({ error: `Unsupported action: ${body.action}` }, { status: 400 });
  } catch (error) {
    serverLogger.error(
      { event: 'gemini_models.post_failed', error },
      'Failed to process Gemini model catalog action',
    );
    return errorResponse(error, {
      apiErrorMessage: 'Failed to update Gemini models',
      normalize: { code: 'GEMINI_MODELS_UPDATE_FAILED', errorClass: 'db' },
    });
  }
}
