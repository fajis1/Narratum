import { runCharacterExtractViaMcp } from '@/lib/server/mcp/smart-audio-cleanup';
import { NextRequest, NextResponse } from 'next/server';
import { and, eq, or, sql } from 'drizzle-orm';

import { db } from '@/db';
import { audiobookJobs, documents, documentSettings } from '@/db/schema';
import { requireAuthContext } from '@/lib/server/auth/auth';
import {
  buildCharacterScanSource,
  loadCanonicalAudiobookSource,
  PdfCharacterSourcePendingError,
} from '@/lib/server/audiobooks/document-source';
import { errorResponse } from '@/lib/server/errors/next-response';
import { errorToLog, serverLogger } from '@/lib/server/logger';
import {
  findSmartAudioProfileById,
  readSmartAudioProfilesDocument,
  writeSmartAudioProfilesDocument,
} from '@/lib/server/smart-audio-profiles';
import { getOpenReaderTestNamespace } from '@/lib/server/testing/test-namespace';
import { runTaskNow } from '@/lib/server/tasks/engine';
import { mergeDocumentSettings } from '@/lib/shared/document-settings';
import {
  finalizeSmartAudioCharacterMap,
  getCharacterMapReadiness,
  mergeExtractedCharacters,
  MULTI_VOICE_WORKER_MODE,
  DRAMA_GEMINI_TTS_WORKER_MODE,
  WAITING_FOR_VOICES_STATUS,
} from '@/lib/shared/multi-voice';
import { resolveCleanupAiModel, resolveCleanupAiModels } from '@/lib/shared/smart-audio-models';
import { DEFAULT_DOCUMENT_SETTINGS, type ReusableDramaCastEntry, type SmartAudioCharacterMap } from '@/types/document-settings';
import { getGeminiTtsCharacterMapReadiness, normalizeGeminiTtsCharacterMap } from '@/lib/server/smart-audio/gemini-cast-helpers';
import { explainCharacterScanFailure } from '@/lib/server/audiobooks/character-scan-error';

export const dynamic = 'force-dynamic';

type OwnedDocument = {
  id: string;
  type: string;
};

function parseStoredSettings(value: unknown, isCloudDrama: boolean) {
  let raw = value;
  try {
    if (typeof raw === 'string') raw = JSON.parse(raw);
  } catch {
    raw = null;
  }
  const settings = mergeDocumentSettings(DEFAULT_DOCUMENT_SETTINGS, raw);
  if (isCloudDrama && raw && typeof raw === 'object' && !Array.isArray(raw)) {
    settings.smartAudioCharacters = normalizeGeminiTtsCharacterMap((raw as Record<string, unknown>).smartAudioCharacters) || undefined;
  }
  return settings;
}

async function loadScope(request: NextRequest, documentId: string, profileId: string) {
  const context = await requireAuthContext(request);
  if (context instanceof Response) return context;
  if (!context.userId) return NextResponse.json({ error: 'Unauthorized.' }, { status: 401 });
  const userId = context.userId;
  const documentRows = await db.select({
    id: documents.id,
    type: documents.type,
  }).from(documents).where(and(
    eq(documents.id, documentId),
    eq(documents.userId, userId),
  )).limit(1);
  const document = documentRows[0] as OwnedDocument | undefined;
  if (!document) return NextResponse.json({ error: 'Document not found.' }, { status: 404 });

  const profiles = await readSmartAudioProfilesDocument(userId);
  const profile = findSmartAudioProfileById(profiles, profileId);
  if (!profile) return NextResponse.json({ error: 'Smart Audio profile not found.' }, { status: 404 });
  if (profile.workerMode !== MULTI_VOICE_WORKER_MODE && profile.workerMode !== DRAMA_GEMINI_TTS_WORKER_MODE) {
    return NextResponse.json({ error: 'The selected profile is not an Audio Drama profile.' }, { status: 400 });
  }
  const settingRows = await db.select({ dataJson: documentSettings.dataJson })
    .from(documentSettings)
    .where(and(
      eq(documentSettings.documentId, documentId),
      eq(documentSettings.userId, userId),
    ))
    .limit(1);
  return {
    context,
    userId,
    document,
    profile,
    settings: parseStoredSettings(settingRows[0]?.dataJson, profile.workerMode === DRAMA_GEMINI_TTS_WORKER_MODE),
  };
}

async function saveCharacterMap(input: {
  documentId: string;
  userId: string;
  characterMap: SmartAudioCharacterMap;
}): Promise<void> {
  const serialized = JSON.stringify(input.characterMap);
  const initialData = process.env.POSTGRES_URL
    ? { schemaVersion: 1, smartAudioCharacters: input.characterMap }
    : JSON.stringify({ schemaVersion: 1, smartAudioCharacters: input.characterMap });
  const mergedData = process.env.POSTGRES_URL
    ? sql`jsonb_set(coalesce(${documentSettings.dataJson}, '{}'::jsonb), '{smartAudioCharacters}', ${serialized}::jsonb, true)`
    : sql`json_set(coalesce(${documentSettings.dataJson}, '{}'), '$.smartAudioCharacters', json(${serialized}))`;
  await db.insert(documentSettings).values({
    documentId: input.documentId,
    userId: input.userId,
    dataJson: initialData as never,
    clientUpdatedAtMs: 0,
    updatedAt: Date.now(),
  }).onConflictDoUpdate({
    target: [documentSettings.documentId, documentSettings.userId],
    set: {
      dataJson: mergedData as never,
      updatedAt: Date.now(),
    },
  });
}

function reusableCastKey(name: string): string {
  return name.trim().toLocaleLowerCase();
}

async function rememberGeminiDramaCast(input: {
  userId: string;
  profileId: string;
  characterMap: SmartAudioCharacterMap;
}): Promise<Record<string, ReusableDramaCastEntry>> {
  const document = await readSmartAudioProfilesDocument(input.userId);
  const existingProfile = findSmartAudioProfileById(document, input.profileId);
  if (!existingProfile) return {};
  const library = { ...(existingProfile.dramaCastLibrary || {}) };
  for (const entry of Object.values(input.characterMap.entries)) {
    if (entry.aliasFor || !entry.voiceId) continue;
    library[reusableCastKey(entry.name)] = {
      name: entry.name,
      voiceId: entry.voiceId,
      savedAt: Date.now(),
      ...(entry.ttsModel ? { ttsModel: entry.ttsModel } : {}),
      ...(entry.cloudDirection ? { cloudDirection: entry.cloudDirection } : {}),
      ...(entry.castingTraits ? { castingTraits: entry.castingTraits } : {}),
      ...(entry.voiceAssignment ? { voiceAssignment: entry.voiceAssignment } : {}),
    };
  }
  await writeSmartAudioProfilesDocument(input.userId, {
    ...document,
    profiles: document.profiles.map((profile) => profile.id === input.profileId
      ? { ...profile, dramaCastLibrary: library }
      : profile),
  });
  return library;
}

function requestIds(request: NextRequest): { documentId: string; profileId: string } {
  const url = new URL(request.url);
  return {
    documentId: (url.searchParams.get('documentId') || '').trim().toLowerCase(),
    profileId: (url.searchParams.get('profileId') || '').trim(),
  };
}

export async function GET(request: NextRequest) {
  try {
    const { documentId, profileId } = requestIds(request);
    if (!documentId || !profileId) {
      return NextResponse.json({ error: 'Document ID and profile ID are required.' }, { status: 400 });
    }
    const scope = await loadScope(request, documentId, profileId);
    if (scope instanceof Response) return scope;
    const readiness = scope.profile.workerMode === DRAMA_GEMINI_TTS_WORKER_MODE
      ? await getGeminiTtsCharacterMapReadiness({ value: scope.settings.smartAudioCharacters, apiKey: (scope.profile.geminiApiKey || '').trim() })
      : getCharacterMapReadiness(scope.settings.smartAudioCharacters);
    return NextResponse.json({
      characterMap: readiness.map,
      ready: readiness.ready && readiness.map?.profileId === profileId,
      unassigned: readiness.unassigned,
      errors: readiness.errors,
      castLibrary: scope.profile.workerMode === DRAMA_GEMINI_TTS_WORKER_MODE
        ? scope.profile.dramaCastLibrary || {}
        : {},
    });
  } catch (error) {
    return errorResponse(error, {
      logger: serverLogger,
      event: 'audiobook.multivoice.cast.load_failed',
      apiErrorMessage: 'Failed to load the character cast.',
    });
  }
}

export async function POST(request: NextRequest) {
  try {
    const body = await request.json().catch(() => ({})) as Record<string, unknown>;
    const documentId = typeof body.documentId === 'string' ? body.documentId.trim().toLowerCase() : '';
    const profileId = typeof body.profileId === 'string' ? body.profileId.trim() : '';
    if (!documentId || !profileId) {
      return NextResponse.json({ error: 'Document ID and profile ID are required.' }, { status: 400 });
    }
    const scope = await loadScope(request, documentId, profileId);
    if (scope instanceof Response) return scope;
    const geminiApiKey = (scope.profile.geminiApiKey || '').trim();
    const hasApiFallback = Boolean(geminiApiKey || scope.profile.backupGeminiApiKey?.trim());
    if (!hasApiFallback && !scope.profile.useMcpAgent) {
      return NextResponse.json({ error: 'The selected profile needs a Gemini API key or an enabled MCP agent.' }, { status: 400 });
    }

    let source;
    try {
      const chapters = await loadCanonicalAudiobookSource({
        document: scope.document,
        namespace: getOpenReaderTestNamespace(request.headers),
        settings: scope.settings,
      });
      source = buildCharacterScanSource(chapters);
    } catch (error) {
      if (error instanceof PdfCharacterSourcePendingError) {
        return NextResponse.json({
          code: 'PDF_PARSE_PENDING',
          message: error.message,
          operationId: error.operationId,
          retryAfterMs: 2_000,
        }, { status: 202 });
      }
      throw error;
    }

    let workerResult: Record<string, unknown> | null = null;
    if (scope.profile.useMcpAgent === true) {
      try {
        workerResult = await runCharacterExtractViaMcp({
          userId: scope.userId,
          profile: scope.profile,
          hasApiFallback: scope.profile.mcpFallbackToApi !== false && hasApiFallback,
          rawText: source.text,
          metadata: { documentId, profileId },
        });
      } catch (mcpErr) {
        serverLogger.warn({
          event: 'audiobook.multivoice.cast.mcp_failed',
          documentId,
          error: mcpErr instanceof Error ? mcpErr.message : String(mcpErr),
          willFallback: scope.profile.mcpFallbackToApi !== false && hasApiFallback,
        }, 'MCP character extraction failed');
        if (scope.profile.mcpFallbackToApi === false || !hasApiFallback) {
          return NextResponse.json({
            code: 'MCP_AGENT_FAILED',
            error: mcpErr instanceof Error ? mcpErr.message : 'MCP character scan failed.',
          }, { status: 502 });
        }
      }
    }

    let connection: import('nats').NatsConnection | null = null;
    try {
      if (!workerResult) {
        const { connect, StringCodec } = await import('nats');
        connection = await connect({
          servers: process.env.NATS_URL || 'nats://127.0.0.1:4222',
          maxReconnectAttempts: 1,
          timeout: 2_000,
        });
        const codec = StringCodec();
        const response = await connection.request(
          'audiobooks.multivoice.extract',
          codec.encode(JSON.stringify({
            user_id: scope.userId,
            api_key: geminiApiKey,
            backup_api_key: (scope.profile.backupGeminiApiKey || '').trim(),
            raw_text: source.text,
            ai_model: resolveCleanupAiModel(scope.profile),
            ai_model_fallbacks: resolveCleanupAiModels(scope.profile).slice(1),
          })),
          { timeout: 300_000 },
        );
        workerResult = JSON.parse(codec.decode(response.data)) as Record<string, unknown>;
      }
      const failure = explainCharacterScanFailure(workerResult.message);
      if (workerResult.status === 'rate_limit') {
        return NextResponse.json({
          code: failure.code === 'CHARACTER_SCAN_FAILED' ? 'GEMINI_RATE_LIMITED' : failure.code,
          error: failure.code === 'CHARACTER_SCAN_FAILED'
            ? 'Gemini temporarily rate-limited this character scan. Wait a few minutes and retry; your document has not been changed.'
            : failure.error,
        }, { status: failure.code === 'CHARACTER_SCAN_FAILED' ? 429 : failure.status });
      }
      if (workerResult.status !== 'success') {
        return NextResponse.json(failure, { status: failure.status });
      }
      const characterMap = mergeExtractedCharacters({
        previous: scope.settings.smartAudioCharacters,
        characters: workerResult.characters,
        profileId,
        sourceFingerprint: source.sourceFingerprint,
        ...(scope.profile.workerMode === DRAMA_GEMINI_TTS_WORKER_MODE
          ? { preserveSafeVoiceIds: true }
          : {}),
      });
      await saveCharacterMap({
        documentId,
        userId: scope.userId,
        characterMap,
      });
      serverLogger.info({
        event: 'audiobook.multivoice.cast.scanned',
        documentId,
        characters: Object.keys(characterMap.entries).length,
        sourceCharacters: source.sourceCharacters,
        sampledCharacters: source.text.length,
      }, 'Extracted an Audio Drama character cast from canonical audiobook text.');
      return NextResponse.json({
        success: true,
        characterMap,
        castLibrary: scope.profile.workerMode === DRAMA_GEMINI_TTS_WORKER_MODE
          ? scope.profile.dramaCastLibrary || {}
          : {},
      });
    } finally {
      if (connection) await connection.close();
    }
  } catch (error) {
    serverLogger.error({
      event: 'audiobook.multivoice.cast.scan_failed',
      error: errorToLog(error),
    }, 'Failed to scan Audio Drama characters.');
    return errorResponse(error, { apiErrorMessage: 'Failed to scan audiobook characters.' });
  }
}

export async function PUT(request: NextRequest) {
  try {
    const body = await request.json().catch(() => ({})) as Record<string, unknown>;
    const documentId = typeof body.documentId === 'string' ? body.documentId.trim().toLowerCase() : '';
    const profileId = typeof body.profileId === 'string' ? body.profileId.trim() : '';
    const jobId = typeof body.jobId === 'string' ? body.jobId.trim() : '';
    if (!documentId || !profileId) {
      return NextResponse.json({ error: 'Document ID and profile ID are required.' }, { status: 400 });
    }
    const scope = await loadScope(request, documentId, profileId);
    if (scope instanceof Response) return scope;
    const characterMap = scope.profile.workerMode === DRAMA_GEMINI_TTS_WORKER_MODE
      ? normalizeGeminiTtsCharacterMap(body.characterMap)
      : finalizeSmartAudioCharacterMap(body.characterMap);
    if (!characterMap) return NextResponse.json({ error: 'Invalid character cast.' }, { status: 400 });
    if (scope.profile.workerMode === DRAMA_GEMINI_TTS_WORKER_MODE) {
      characterMap.status = 'complete';
      const readiness = await getGeminiTtsCharacterMapReadiness({ value: characterMap, apiKey: (scope.profile.geminiApiKey || '').trim() });
      if (!readiness.ready) return NextResponse.json({
        error: 'Assign a valid Gemini voice to every primary character before saving.',
        unassigned: readiness.unassigned,
      }, { status: 400 });
    }
    characterMap.profileId = profileId;
    characterMap.sourceFingerprint = characterMap.sourceFingerprint
      || scope.settings.smartAudioCharacters?.sourceFingerprint;
    await saveCharacterMap({ documentId, userId: scope.userId, characterMap });
    const castLibrary = scope.profile.workerMode === DRAMA_GEMINI_TTS_WORKER_MODE
      ? await rememberGeminiDramaCast({ userId: scope.userId, profileId, characterMap })
      : {};

    if (jobId) {
      await db.update(audiobookJobs).set({
        status: 'queued',
        error: null,
        updatedAt: Date.now(),
      }).where(and(
        eq(audiobookJobs.id, jobId),
        eq(audiobookJobs.userId, scope.userId),
        eq(audiobookJobs.documentId, documentId),
        or(
          eq(audiobookJobs.status, WAITING_FOR_VOICES_STATUS),
          and(
            eq(audiobookJobs.status, 'queued'),
            eq(audiobookJobs.error, 'waiting_for_voices'),
          ),
        ),
      ));
      runTaskNow('process-audiobook-queue').catch((error) => serverLogger.error({
        event: 'audiobook.multivoice.cast.resume_failed',
        error: errorToLog(error),
      }, 'Failed to wake the audiobook queue after casting.'));
    }
    return NextResponse.json({ success: true, characterMap, castLibrary });
  } catch (error) {
    return errorResponse(error, {
      logger: serverLogger,
      event: 'audiobook.multivoice.cast.save_failed',
      apiErrorMessage: 'Failed to save the character cast.',
    });
  }
}
