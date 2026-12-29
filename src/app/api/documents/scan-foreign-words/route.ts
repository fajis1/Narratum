import { clampMcpClaimTimeoutSec, clampMcpExecutionTimeoutSec, normalizeMcpPreferredAgent } from '@/lib/server/mcp/types';
import { dispatchMcpTextTask } from '@/lib/server/mcp/queue';
import { recoverScanRows, sourceRecoverySnapshot } from '@/lib/shared/source-recovery';
import { registerSourceRecovery, requireOwnedPdf } from '@/lib/server/smart-audio/source-recovery-store';
import { classifyForeignWordSourceIntegrity, getSupportedSourceScripts, requiresForeignWordSourceRepair, canPromoteForeignWordScanRow } from '@/lib/shared/foreign-word-source-integrity';
import { getGeminiManualReviewState } from '@/lib/shared/foreign-word-scan-results';
import { findReviewedForeignWordDefault } from '@/lib/shared/reviewed-foreign-word-defaults';
import { FOREIGN_WORD_LANGUAGE_INSTRUCTIONS, isContextualDefinitionLanguage, needsForeignWordLanguageReview, readForeignWordLanguageMetadata, type ForeignWordLanguageMetadata } from '@/lib/shared/foreign-word-language';
import { getForeignWordReviewReasons } from '@/lib/shared/foreign-word-review-reasons';
import { after, NextRequest, NextResponse } from 'next/server';
import { randomUUID } from 'node:crypto';
import { requireAuthContext } from '@/lib/server/auth/auth';
import { serverLogger } from '@/lib/server/logger';
import { getDocumentBlob } from '@/lib/server/documents/blobstore';
import { getOpenReaderTestNamespace } from '@/lib/server/testing/test-namespace';
import { readSmartAudioProfilesDocument, findSmartAudioProfileById } from '@/lib/server/smart-audio-profiles';

import {
  buildKokoroPronunciationInstructions,
  normalizeKokoroPronunciationCandidate,
} from '@/lib/shared/kokoro-pronunciation-policy';
import { resolvePronunciationAiModel, resolvePronunciationAiModels } from '@/lib/shared/smart-audio-models';


import {
  isCompleteScholarScanScope,
  readBookLexicon,
  writeBookLexicon,
} from '@/lib/server/smart-audio/book-lexicon';
import type {
  SmartAudioBookLexicon,
  SmartAudioBookLexiconEntry,
} from '@/types/document-settings';
import type { ScanProvider } from '@/types/client';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { execFile } from 'child_process';
import util from 'util';
import { db } from '@/db';
import { adminSettings } from '@/db/schema';
import { eq } from 'drizzle-orm';
import { generateTTSBuffer } from '@/lib/server/tts/generate';
import { resolveTtsCredentials } from '@/lib/server/admin/resolve-credentials';
import { getResolvedRuntimeConfig } from '@/lib/server/runtime-config';
import { normalizeGeminiTokenUsage } from '@/lib/server/smart-audio/gemini-usage';
import { fetchGeminiWithRateLimitFallback } from '@/lib/server/smart-audio/gemini-failover';
import { mergeGeneratedGlobalPronunciations } from '@/lib/server/smart-audio/global-pronunciation-merge';
import { mergeGlobalDefinitions, readGlobalDefinitions } from '@/lib/server/smart-audio/global-definition-library';
import {
  createGeminiHttpError,
  collectGeminiPronunciationRepairRequests,
  foreignWordCandidateCacheKey,
  FOREIGN_WORD_CANDIDATE_CACHE_VERSION,
  GEMINI_FOREIGN_WORD_RESPONSE_JSON_SCHEMA,
  GeminiHttpError,
  type GeminiForeignWordResult,
  mergeGeminiPronunciationRepairResults,
  isRejectedLatinTransliteration,
  isUnresolvedForeignWordOutcome,
  isUsableForeignWordCandidate,
  parseForeignWordCandidateCache,
  parseGeminiForeignWordResults,
  validateForeignWordResultBatch,
  normalizeGeminiOcrResults,
  selectGeminiEligibleScanRows,
} from '@/lib/server/smart-audio/gemini-foreign-word-scan';
import {
  normalizeDictionaryDefinition,
  shouldOmitDictionaryDefinition,
} from '@/lib/shared/dictionary-definition-policy';
import { findTransliterationLibraryMatch } from '@/lib/server/smart-audio/transliteration-library-match';
import { fetchGroqForeignWordBatch } from '@/lib/server/smart-audio/groq-foreign-word-scan';
import { fetchLexiconEntries } from '@/lib/server/smart-audio/sefaria-lexicon';
import { DEFAULT_PROVIDER_ORDER } from '@/types/client';

const execFileAsync = util.promisify(execFile);
const GREEK = /[\u0370-\u03ff\u1f00-\u1fff]/u;
const HEBREW = /[\u0590-\u05ff]/u;

class ScanCancelledError extends Error {
  constructor() {
    super('Scan cancelled by user.');
    this.name = 'ScanCancelledError';
  }
}

function languageForTerm(term: string): SmartAudioBookLexiconEntry['language'] {
  if (HEBREW.test(term)) return 'biblical_hebrew';
  if (GREEK.test(term)) return 'koine_greek';
  return 'other';
}

export async function POST(req: NextRequest) {
  try {
    const ctxOrRes = await requireAuthContext(req);
    if (ctxOrRes instanceof Response) return ctxOrRes;
    const userId = ctxOrRes.userId;
    if (!userId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    
    const body = await req.json();
    const documentId = typeof body.documentId === 'string' ? body.documentId : '';
    if (!documentId) return NextResponse.json({ error: 'Missing documentId' }, { status: 400 });

    await requireOwnedPdf(userId, documentId);
    const mode = body.mode || 'all_foreign';
    // A partial scan cannot certify a Scholar audiobook as ready. Keep this
    // server-side as well as in the UI so callers cannot accidentally create
    // another 80% scan that later fails the audiobook preflight.
    const target = 100;
    const query = body.query || null;
    const generateOnlyForNewWords = body.generateOnlyForNewWords !== false;
    const useReviewedDefaults = body.useReviewedDefaults !== false;
    const forceUseBackupKey = body.forceUseBackupKey === true;
    const requestedPronunciationModel = typeof body.pronunciationModel === 'string' && body.pronunciationModel.trim()
      ? body.pronunciationModel.trim()
      : undefined;
    const requestedPronunciationFallbacks = Array.isArray(body.pronunciationModelFallbacks)
      ? body.pronunciationModelFallbacks.map((item: unknown) => typeof item === 'string' ? item.trim() : '').filter(Boolean)
      : undefined;

    const jobId = randomUUID();
    const jobKey = `foreign_word_scan:${jobId}`;

    const initialJobState = {
      id: jobId,
      userId,
      documentId,
      status: 'queued',
      stage: 'extracting',
      words: [],
      total: 0,
      completed: 0,
      resolved: 0,
      manualReviewTerms: [],
      manualReviewCount: 0,
      librarySkipped: 0,
      reviewedDefaultMatches: 0,
      formattingNormalizedTerms: 0,
      transliterationRejected: 0,
      errors: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    await db.insert(adminSettings).values({
      key: jobKey,
      valueJson: JSON.stringify(initialJobState),
    }).onConflictDoUpdate({
      target: adminSettings.key,
      set: { valueJson: JSON.stringify(initialJobState) },
    });

    after(async () => {
      const jobState: Record<string, unknown> = { ...initialJobState };
      const ensureScanNotCancelled = async () => {
        const rows = await db.select({ valueJson: adminSettings.valueJson })
          .from(adminSettings)
          .where(eq(adminSettings.key, jobKey))
          .limit(1);
        const current = rows[0]?.valueJson;
        const parsed = typeof current === 'string' ? JSON.parse(current) : current;
        if (parsed && typeof parsed === 'object' && (parsed as { status?: unknown }).status === 'cancelled') {
          throw new ScanCancelledError();
        }
      };
      const saveJob = async (patch: Record<string, unknown>) => {
        if (patch.status !== 'cancelled') await ensureScanNotCancelled();
        Object.assign(jobState, patch, { updatedAt: Date.now() });
        await db.insert(adminSettings).values({
          key: jobKey,
          valueJson: JSON.stringify(jobState),
        }).onConflictDoUpdate({
          target: adminSettings.key,
          set: { valueJson: JSON.stringify(jobState) },
        });
      };

      try {
        await saveJob({ status: 'running', stage: 'extracting' });
        const testNamespace = getOpenReaderTestNamespace(req.headers);
        const candidateCacheKey = foreignWordCandidateCacheKey({
          userId,
          documentId,
          mode,
          target,
          query,
        });
        const cachedRows = await db.select({ valueJson: adminSettings.valueJson })
          .from(adminSettings)
          .where(eq(adminSettings.key, candidateCacheKey))
          .limit(1);
        let words = parseForeignWordCandidateCache(cachedRows[0]?.valueJson) as any[] | null;
        if (words) {
          serverLogger.info(
            { event: 'pdf.scan.candidates.cache_hit', documentId, mode, target },
            'Reusing cached PDF foreign-word candidates',
          );
        } else {
          const pdfBlob = await getDocumentBlob(documentId, testNamespace);

          // write to temp file
          const tempFilePath = path.join(os.tmpdir(), `scan-${documentId}-${Date.now()}.pdf`);
          await fs.writeFile(tempFilePath, pdfBlob);

          // Call python script
          let stdout: string;
          try {
            serverLogger.info({ event: 'pdf.scan.started', documentId, mode, target }, 'Starting PDF foreign words pre-scan Python process...');
            const pythonBin = path.join(process.cwd(), '.venv', 'bin', 'python3');

            const args = [
              'scan_pdf_foreign_words.py',
              tempFilePath,
              '--mode', mode,
              '--target', target.toString(),
              '--json'
            ];
            if (query) {
              args.push('--query', query);
            }

            const result = await execFileAsync(pythonBin, args, {
              cwd: process.cwd(),
              maxBuffer: 64 * 1024 * 1024
            });
            stdout = result.stdout;
            serverLogger.info({ event: 'pdf.scan.completed', documentId }, 'PDF foreign words pre-scan Python process completed');
          } finally {
            await fs.unlink(tempFilePath).catch(() => {});
          }

          words = JSON.parse(stdout);
          if (!Array.isArray(words)) {
            throw new Error('PDF foreign-word scanner returned an invalid candidate list.');
          }
          const cachedCandidates = JSON.stringify({ version: FOREIGN_WORD_CANDIDATE_CACHE_VERSION, words });
          await db.insert(adminSettings).values({
            key: candidateCacheKey,
            valueJson: cachedCandidates,
            source: 'runtime',
          }).onConflictDoUpdate({
            target: adminSettings.key,
            set: {
              valueJson: cachedCandidates,
              source: 'runtime',
              updatedAt: Date.now(),
            },
          });
        }

        if (mode !== 'custom') {
          const originalCount = words.length;
          words = words.filter(isUsableForeignWordCandidate);
          const skippedPhraseCandidates = originalCount - words.length;
          if (skippedPhraseCandidates > 0) {
            serverLogger.info(
              { event: 'pdf.scan.candidates.filtered', documentId, skippedPhraseCandidates },
              'Excluded non-lexical multi-word or IPA-key foreign-word candidates',
            );
          }
        }

        words = words.map(classifyForeignWordSourceIntegrity);
        let rawWords = words;
        const registeredAnalysis = await registerSourceRecovery(userId, documentId, rawWords, {
          complete: mode === 'all_foreign' && target === 100 && !query,
        });
        const knownDamagedAnchors = new Set(registeredAnalysis.occurrences.filter((item) => item.requiresSourceRepair)
          .map((item) => JSON.stringify([item.pdfPage, item.pageSourceStart, item.surface])));
        rawWords = rawWords.map((row) => row.occurrences?.some((item: { pdfPage: number; pageSourceStart: number; surfaceTerm: string }) =>
          knownDamagedAnchors.has(JSON.stringify([item.pdfPage, item.pageSourceStart, item.surfaceTerm])))
          ? { ...row, sourceStatus: 'needs_source_repair', sourceOutcome: 'needs_source_repair' } : row);
        const localRecoveryTerms = new Set(registeredAnalysis.occurrences.filter((item) => item.status === 'approved')
          .map((item) => item.proposal?.correctedSurface).filter(Boolean));
        words = recoverScanRows(rawWords, sourceRecoverySnapshot(registeredAnalysis));
        const sourceRepairRows = words.filter(requiresForeignWordSourceRepair);
        if (sourceRepairRows.length > 0) serverLogger.warn({
          event: 'pdf.scan.source_integrity', jobId, documentId,
          sourceRepairCount: sourceRepairRows.length,
          terms: sourceRepairRows.slice(0, 20).map((row) => ({ term: row.word,
            sourceRepairReason: row.sourceRepairReasons, script: getSupportedSourceScripts(row.word) })),
        }, 'Classified deterministic source damage before Gemini processing');

        // Fetch global pronunciations
        const globalRows = await db.select().from(adminSettings).where(eq(adminSettings.key, 'global_pronunciations')).limit(1);
        let globalDict: Record<string, any[]> = {};
        if (globalRows.length > 0 && globalRows[0].valueJson) {
          try {
            const parsed = typeof globalRows[0].valueJson === 'string' ? JSON.parse(globalRows[0].valueJson) : globalRows[0].valueJson;
            for (const [k, v] of Object.entries(parsed)) {
              if (Array.isArray(v)) {
                globalDict[k] = v.map((item: any) => typeof item === 'string' ? { phonetic: item, usageCount: 0 } : item);
              } else if (typeof v === 'string') {
                globalDict[k] = [{ phonetic: v, usageCount: 0 }];
              }
            }
          } catch (e) {}
        }

        const profilesDoc = await readSmartAudioProfilesDocument(userId);
        const activeProfile = findSmartAudioProfileById(profilesDoc, profilesDoc.selectedProfileId);
        const globalDefinitions = await readGlobalDefinitions();
        
        const overrides = activeProfile?.pronunciations || {};
        const compatibleOverrides = Object.fromEntries(
          Object.entries(overrides).flatMap(([word, pronunciation]) => {
            const normalized = normalizeKokoroPronunciationCandidate(word, pronunciation);
            return normalized ? [[word, normalized]] : [];
          }),
        );
        const preExistingGlobalWords = new Set(Object.keys(globalDict));
        const preExistingCompatibleGlobalPhonetics = new Map(
          Object.entries(globalDict).map(([word, choices]) => [
            word,
            new Set(
              choices
                .map((choice) => normalizeKokoroPronunciationCandidate(word, choice?.phonetic))
                .filter((pronunciation): pronunciation is string => Boolean(pronunciation)),
            ),
          ]),
        );

        const preExistingCompatibleGlobalWords = new Set(
          [...preExistingCompatibleGlobalPhonetics.entries()]
            .filter(([, pronunciations]) => pronunciations.size > 0)
            .map(([word]) => word),
        );
        const geminiRecommendations: Record<string, string> = {};
        const existingLexicon = await readBookLexicon(userId, documentId);
        const scannedTerms = new Set(words.map((row) => row.word));
        const lexiconEntries: Record<string, SmartAudioBookLexiconEntry> = {
          ...Object.fromEntries(Object.entries(activeProfile && existingLexicon && existingLexicon.profileId === activeProfile.id
            ? existingLexicon.entries : {}).filter(([term, entry]) => !entry.reviewedDefaultVersion || entry.approvedRepair === true
              // Recompute derived defaults against current source evidence and stronger libraries.
              || (useReviewedDefaults && activeProfile?.pronunciationPromptMode !== 'custom' && !scannedTerms.has(term)))
            .map(([term, entry]) => [term, entry.reviewedDefinitionDefaultVersion && entry.approvedRepair !== true
              && (scannedTerms.has(term) || !useReviewedDefaults || activeProfile?.pronunciationPromptMode === 'custom')
              ? { ...entry, definitionOmitted: false, reviewedDefinitionDefaultVersion: undefined } : entry])),
        };
        const bookPronunciations = Object.fromEntries(Object.entries(lexiconEntries).flatMap(([term, entry]) => {
          const pronunciation = normalizeKokoroPronunciationCandidate(term, entry.pronunciation, entry.detectedLanguage);
          return pronunciation ? [[term, pronunciation]] : [];
        }));

        for (const [term, entry] of Object.entries(lexiconEntries)) {
          const normalizedDefinition = normalizeDictionaryDefinition(entry.definition);
          if (entry.definition && normalizedDefinition !== entry.definition) {
            lexiconEntries[term] = {
              ...entry,
              definition: normalizedDefinition,
              definitionOmitted: normalizedDefinition === null,
              needsReview: normalizedDefinition === null ? false : entry.needsReview,
            };
          }
          if (!entry.definition && entry.definitionOmitted !== true && globalDefinitions[term]) {
            lexiconEntries[term] = {
              ...lexiconEntries[term],
              definition: globalDefinitions[term],
              definitionOmitted: false,
            };
          }
        }
        for (const row of words) {
          if (requiresForeignWordSourceRepair(row)) delete lexiconEntries[row.word];
        }
        const aliasLibraryTerms = new Set([
          ...Object.keys(globalDict),
          ...Object.keys(globalDefinitions),
          ...Object.keys(compatibleOverrides),
          ...Object.keys(lexiconEntries),
        ]);
        const aliasLibraryRecords = Object.fromEntries([...aliasLibraryTerms].map((term) => {
          const globalPronunciation = (globalDict[term] || [])
            .map((choice) => normalizeKokoroPronunciationCandidate(term, choice?.phonetic))
            .find((pronunciation): pronunciation is string => Boolean(pronunciation));
          return [term, {
            pronunciation: compatibleOverrides[term]
              || (lexiconEntries[term]?.pronunciation && normalizeKokoroPronunciationCandidate(term, lexiconEntries[term].pronunciation))
              || globalPronunciation
              || null,
            definition: lexiconEntries[term]?.definition || globalDefinitions[term] || null,
          }];
        }));
        const transliterationMatches = new Map<string, ReturnType<typeof findTransliterationLibraryMatch>>();
        for (const w of words) {
          if (typeof w.word !== 'string') continue;
          const match = findTransliterationLibraryMatch(w.word, aliasLibraryRecords);
          if (match) transliterationMatches.set(w.word, match);
        }
        for (const w of words) {
          const term = w.word;
          if (!term || typeof term !== 'string') continue;
          if (requiresForeignWordSourceRepair(w)) continue;
          const transliterationMatch = transliterationMatches.get(term);
          const userPron = compatibleOverrides[term] || null;
          const globalPron = preExistingCompatibleGlobalWords.has(term)
            ? (globalDict[term] || [])
              .map((choice) => normalizeKokoroPronunciationCandidate(term, choice?.phonetic))
              .find((pronunciation): pronunciation is string => Boolean(pronunciation)) || null
            : null;
          const aliasPronunciation = (transliterationMatch?.pronunciation
            && normalizeKokoroPronunciationCandidate(term, transliterationMatch.pronunciation))
            || null;
          const reviewedPronunciation = w.sourceStatus === 'verified_document_reading'
            ? w.occurrences?.find((item: { sourceRecoveryPronunciation?: string }) => item.sourceRecoveryPronunciation)?.sourceRecoveryPronunciation
            : null;
          const libraryPron = (reviewedPronunciation && normalizeKokoroPronunciationCandidate(term, reviewedPronunciation))
            || userPron || bookPronunciations[term] || globalPron || aliasPronunciation;

          const libraryDefinition = globalDefinitions[term]
            || transliterationMatch?.definition
            || null;
          if (libraryPron) {
            lexiconEntries[term] = {
              ...lexiconEntries[term],
              term,
              pronunciation: libraryPron,
              definition: lexiconEntries[term]?.definitionOmitted === true
                ? null : lexiconEntries[term]?.definition || libraryDefinition,
              definitionOmitted: lexiconEntries[term]?.definitionOmitted === true
                ? true
                : libraryDefinition ? false : undefined,
              language: languageForTerm(term) === 'other' && transliterationMatch
                ? languageForTerm(transliterationMatch.sourceTerm)
                : languageForTerm(term),
              context: Array.isArray(w.contexts) ? w.contexts[0] : undefined,
            };
          }
        }
        const reviewedDefaults = new Map<string, NonNullable<ReturnType<typeof findReviewedForeignWordDefault>>>();
        const reviewedDefaultTerms = new Set<string>();
        if (useReviewedDefaults && activeProfile) {
          for (const row of words) {
            const entry = lexiconEntries[row.word];
            const fallback = findReviewedForeignWordDefault(row, activeProfile);
            if (!fallback) continue;
            if (entry) {
              if (!entry.definition && entry.definitionOmitted !== true && entry.approvedRepair !== true && entry.needsReview !== true
                  && normalizeKokoroPronunciationCandidate(row.word, entry.pronunciation)) {
                lexiconEntries[row.word] = { ...entry, definitionOmitted: true, reviewedDefinitionDefaultVersion: fallback.reviewedDefaultVersion };
                reviewedDefaultTerms.add(row.word);
              }
              continue;
            }
            reviewedDefaults.set(row.word, fallback);
            reviewedDefaultTerms.add(row.word);
            lexiconEntries[row.word] = { ...fallback, context: Array.isArray(row.contexts) ? row.contexts[0] : undefined };
          }
        }
        const needsScholarDefinition = activeProfile?.workerMode === 'scholar';
        const automaticOcrFragments = new Set<string>(
          words
            .filter((word: any) => word?.ocrFragment === true)
            .map((word: any) => word.word),
        );
        const rejectedLatinTransliterations = new Set<string>();

        const wordsMissingOptions = selectGeminiEligibleScanRows(words)
          .filter((w: any) => {
            const transliterationPronunciation = transliterationMatches.get(w.word)?.pronunciation;
            const normalizedTransliteration = transliterationPronunciation
              ? normalizeKokoroPronunciationCandidate(w.word, transliterationPronunciation)
              : null;
            const compatibleGlobalChoices = (globalDict[w.word] || [])
              .map((choice) => normalizeKokoroPronunciationCandidate(w.word, choice?.phonetic))
              .filter((phonetic): phonetic is string => Boolean(phonetic));
            const localPronunciation = normalizeKokoroPronunciationCandidate(w.word, lexiconEntries[w.word]?.pronunciation, lexiconEntries[w.word]?.detectedLanguage);
            const needsPronunciations = !localPronunciation && !compatibleOverrides[w.word]
              && !normalizedTransliteration
              && compatibleGlobalChoices.length === 0;
            const language = languageForTerm(w.word);
            const lexiconEntry = lexiconEntries[w.word];
            const needsDefinition = needsScholarDefinition
              && (language !== 'other' || isContextualDefinitionLanguage(lexiconEntry?.detectedLanguage)
                || w.foreignLanguageCandidate === true || getSupportedSourceScripts(w.word).some((script) => script !== 'Latin'))
              && (!lexiconEntry || (
                !lexiconEntry.definition
                && !globalDefinitions[w.word]
                && lexiconEntry.definitionOmitted !== true
              ));
            return needsPronunciations || needsDefinition;
          })
          .map((w: any) => w.word);
        // Pre-fetch Sefaria (and Perseus for Greek) lexicon data for biblical-language words.
        // Best-effort: failures are non-fatal and return null for that word.
        // Locally resolved terms need neither Gemini nor dictionary enrichment.
        const wordsNeedingGeneration = new Set(wordsMissingOptions);
        const biblicalWordLanguages = words
          .filter((w: any) => typeof w.word === 'string' && wordsNeedingGeneration.has(w.word) && !requiresForeignWordSourceRepair(w))
          .map((w: any) => ({ word: w.word as string, language: languageForTerm(w.word) }));
        const lexiconEnrichments = await fetchLexiconEntries(biblicalWordLanguages);
        const librarySkipped = Math.max(
          0,
          selectGeminiEligibleScanRows(words).length - wordsMissingOptions.length,
        );
        const updatedGlobalWords = new Set<string>();
        const languageMetadata = new Map<string, ForeignWordLanguageMetadata>();
        const documentOnlyTerms = new Set(Object.entries(lexiconEntries).flatMap(([term, entry]) =>
          needsForeignWordLanguageReview(entry) || (entry.detectedLanguage && !['koine_greek', 'biblical_hebrew'].includes(entry.detectedLanguage)) ? [term] : []));
        const localGeneratedPronunciations = new Map<string, string>();
        const confirmedOcrFragments = new Set<string>(automaticOcrFragments);
        const sourceOutcomes = new Map<string, string>(
          words.filter((word: { word: string; sourceStatus?: string }) => requiresForeignWordSourceRepair(word))
            .map((word: { word: string }) => [word.word, 'needs_source_repair']),
        );
        const canPromoteTerm = (term: string) => {
          const row = words.find((item: { word: string }) => item.word === term);
          return Boolean(row && !localRecoveryTerms.has(term) && !documentOnlyTerms.has(term)
            && canPromoteForeignWordScanRow({ ...row, sourceOutcome: sourceOutcomes.get(term) || row.sourceOutcome }));
        };
        const resolvedGeminiWords = new Set<string>();
        const normalizeOcr = (results: Parameters<typeof normalizeGeminiOcrResults>[0], batch: number) =>
          normalizeGeminiOcrResults(results, (result) => serverLogger.warn({
            event: 'pdf.scan.gemini.ocr_normalized', jobId, documentId, batch,
            term: result.term, originalSourceOutcome: result.sourceOutcome,
            normalizedSourceOutcome: 'needs_source_repair',
          }, 'Canonicalized confirmed Gemini OCR fragment'));

        let acceptedChoices = 0;
        let updatedLexicon = false;
        let terminalGeminiError: string | null = null;
        const formattingNormalizedTerms = new Set<string>();

        const enrichWords = () => words.map((w: any) => {
          const transliterationMatch = transliterationMatches.get(w.word);
          const userPronunciation = requiresForeignWordSourceRepair(w) ? null : compatibleOverrides[w.word] || null;
          const sourceBlocked = (requiresForeignWordSourceRepair(w)
            || sourceOutcomes.get(w.word) === 'needs_source_repair'
            || sourceOutcomes.get(w.word) === 'insufficient_context');
          const globalPronunciation = !sourceBlocked && preExistingCompatibleGlobalWords.has(w.word)
            ? (globalDict[w.word] || [])
              .map((choice) => normalizeKokoroPronunciationCandidate(w.word, choice?.phonetic))
              .find((pronunciation): pronunciation is string => Boolean(pronunciation)) || null
            : null;
          const transliterationPronunciation = !sourceBlocked && transliterationMatch?.pronunciation
            ? normalizeKokoroPronunciationCandidate(w.word, transliterationMatch.pronunciation)
            : null;
          const documentPronunciation = !sourceBlocked
            ? w.sourceStatus === 'verified_document_reading'
              ? normalizeKokoroPronunciationCandidate(w.word, lexiconEntries[w.word]?.pronunciation)
              : bookPronunciations[w.word] || null
            : null;
          const reviewedDefaultPronunciation = !sourceBlocked ? reviewedDefaults.get(w.word)?.pronunciation || null : null;
          const localGeneratedPronunciation = !sourceBlocked ? localGeneratedPronunciations.get(w.word) || null : null;
          const libraryPronunciation = w.sourceStatus === 'verified_document_reading'
            ? documentPronunciation || userPronunciation || globalPronunciation || transliterationPronunciation
            : userPronunciation || documentPronunciation || localGeneratedPronunciation || globalPronunciation || transliterationPronunciation || reviewedDefaultPronunciation;

          const globalChoices: Array<{ phonetic?: string; isInGlobalLibrary: boolean; isTransliterationMatch?: boolean }> =
            (sourceBlocked ? [] : globalDict[w.word] || []).map((item: { phonetic?: string } | string) => ({
            ...(typeof item === 'string' ? { phonetic: item } : item),
            isInGlobalLibrary: preExistingCompatibleGlobalPhonetics
              .get(w.word)
              ?.has(typeof item === 'string' ? item : item.phonetic || '') === true,
          }));
          if (documentPronunciation && !globalChoices.some((choice) => choice.phonetic === documentPronunciation)) {
            globalChoices.unshift({ phonetic: documentPronunciation, isInGlobalLibrary: false });
          }
          if (reviewedDefaultPronunciation && !globalChoices.some((choice) => choice.phonetic === reviewedDefaultPronunciation)) {
            globalChoices.unshift({ phonetic: reviewedDefaultPronunciation, isInGlobalLibrary: false });
          }
          if (localGeneratedPronunciation && !globalChoices.some((choice) => choice.phonetic === localGeneratedPronunciation)) {
            globalChoices.unshift({ phonetic: localGeneratedPronunciation, isInGlobalLibrary: false });
          }
          if (
            transliterationPronunciation
            && !globalChoices.some((choice: any) => choice.phonetic === transliterationPronunciation)
          ) {
            globalChoices.unshift({
              phonetic: transliterationPronunciation,
              isInGlobalLibrary: true,
              isTransliterationMatch: true,
            });
          }

          const enriched = {
            ...w,
            sourceScripts: getSupportedSourceScripts(w.word),
            ...readForeignWordLanguageMetadata(lexiconEntries[w.word] || {}),
            ...languageMetadata.get(w.word),
            pronunciations: generateOnlyForNewWords && preExistingGlobalWords.has(w.word)
              ? globalChoices.slice(0, 1)
              : globalChoices,
            userOverride: userPronunciation,
            libraryPronunciation,
            pronunciationSource: reviewedDefaultPronunciation && libraryPronunciation === reviewedDefaultPronunciation ? 'reviewed_default' : w.sourceStatus === 'verified_document_reading' && documentPronunciation ? 'document' : userPronunciation ? 'personal' : documentPronunciation ? 'document' : localGeneratedPronunciation ? 'gemini' : globalPronunciation ? 'global' : transliterationPronunciation ? 'transliteration' : geminiRecommendations[w.word] ? 'gemini' : 'none',
            transliterationSourceTerm: transliterationMatch?.sourceTerm || null,
            geminiRecommendedPronunciation: sourceBlocked ? null : geminiRecommendations[w.word] || null,
            definition: sourceBlocked ? null : lexiconEntries[w.word]?.definition || null,
            definitionOmitted: lexiconEntries[w.word]?.definitionOmitted === true,
            definitionNeedsReview: lexiconEntries[w.word]?.needsReview === true,
            ocrSuspect: w.ocrSuspect === true,
            ocrFragment: confirmedOcrFragments.has(w.word),
            sourceOutcome: sourceOutcomes.get(w.word) || w.sourceOutcome || null,
            automaticIgnore: w.automaticIgnore === true || rejectedLatinTransliterations.has(w.word),
            automaticIgnoreReason: rejectedLatinTransliterations.has(w.word)
              ? 'Gemini did not recognize this rare Latin term as Koine Greek or Biblical Hebrew transliteration'
              : w.automaticIgnoreReason,
          };
          return { ...enriched, reviewReasons: getForeignWordReviewReasons(enriched) };
        });

        const globalDictAtScanStart = JSON.parse(JSON.stringify(globalDict)) as Record<string, any[]>;
        await saveJob({
          stage: 'generating',
          words: enrichWords(),
          total: wordsMissingOptions.length,
          completed: 0,
          librarySkipped,
          reviewedDefaultMatches: reviewedDefaultTerms.size,
          ...getGeminiManualReviewState(wordsMissingOptions, resolvedGeminiWords),
        });



        if (wordsMissingOptions.length > 0) {
          if (!activeProfile?.geminiApiKey && !activeProfile?.backupGeminiApiKey && !activeProfile?.groqApiKey) {
            throw new Error('No API key is configured for the selected Smart Audio profile. Add a Gemini key or a free Groq API key in Smart Audio Settings.');
          }
          const model = requestedPronunciationModel || resolvePronunciationAiModel(activeProfile);
          const fallbackModels = requestedPronunciationFallbacks !== undefined
            ? requestedPronunciationFallbacks
            : resolvePronunciationAiModels(activeProfile).slice(1);
          let effectiveModel = model;
      
      const chunkSize = 15;
          for (let i = 0; i < wordsMissingOptions.length; i += chunkSize) {
        await ensureScanNotCancelled();
        if (i > 0) {
          await new Promise((resolve) => setTimeout(resolve, 500));
        }
        const chunk = wordsMissingOptions.slice(i, i + chunkSize);
        const recordFormattingNormalization = (results: GeminiForeignWordResult[]) => {
          for (const result of results) {
            if (!chunk.includes(result.term) || result.ocrFragment === true || isUnresolvedForeignWordOutcome(result)) continue;
            if (Array.isArray(result.pronunciations) && result.pronunciations.some((raw) => {
              const normalized = normalizeKokoroPronunciationCandidate(result.term, raw, readForeignWordLanguageMetadata(result).detectedLanguage);
              return normalized !== null && normalized !== raw;
            })) formattingNormalizedTerms.add(result.term);
          }
        };
        const libraryAtBatchStart = JSON.parse(JSON.stringify(globalDict)) as Record<string, any[]>;
        const batchUpdatedWords = new Set<string>();
        const terms = chunk.map((word: string) => {
          const scanned = words.find((item: any) => item.word === word);
          const transliterationPronunciation = transliterationMatches.get(word)?.pronunciation;
          const existingSuggestion = (globalDict[word] || [])
              .map((choice) => normalizeKokoroPronunciationCandidate(word, choice?.phonetic))
              .find((choice): choice is string => Boolean(choice))
            || bookPronunciations[word]
            || (transliterationPronunciation
              ? normalizeKokoroPronunciationCandidate(word, transliterationPronunciation)
              : null);

          const wordLexicon = lexiconEnrichments.get(word) ?? null;
          return {
            term: word,
            sourceScripts: getSupportedSourceScripts(word),
            foreignLanguageCandidate: scanned?.foreignLanguageCandidate === true,
            contexts: Array.isArray(scanned?.contexts) ? scanned.contexts.slice(0, 2) : [],
            currentPronunciation: compatibleOverrides[word] || null,
            existingSuggestion: existingSuggestion || null,
            sourceStatus: scanned?.sourceStatus || 'unverified',
            qualityFlags: Array.isArray(scanned?.qualityFlags) ? scanned.qualityFlags : [],
            sourcePages: Array.isArray(scanned?.occurrences)
              ? scanned.occurrences.slice(0, 2).map((occurrence: { pdfPage?: number }) => occurrence.pdfPage)
              : [],
            ocrSuspect: scanned?.ocrSuspect === true,
            ocrEvidence: Array.isArray(scanned?.ocrEvidence) ? scanned.ocrEvidence.slice(0, 2) : [],
            editorialSpellings: Array.isArray(scanned?.editorialSpellings) ? scanned.editorialSpellings.slice(0, 2) : [],
            latinTransliterationCandidate: scanned?.latinTransliterationCandidate === true,
            // Sefaria / Perseus lexicon enrichment (null when not available)
            ...(wordLexicon ? { lexiconEntry: wordLexicon } : {}),
          };
        });
        const prompt = `${buildKokoroPronunciationInstructions(activeProfile)}

${FOREIGN_WORD_LANGUAGE_INSTRUCTIONS}

Create pronunciation choices and short audiobook definitions for these terms.
Where a "lexiconEntry" field is present, treat it as a dictionary match candidate. Verify that its spelling, morphology, and meaning fit the actual term and passage before using it. A reliable dictionary can still have been matched to the wrong extracted token.
Internal Greek/Hebrew editorial parentheses have been expanded for lookup: θε(οῦ) requests θεοῦ as one word. editorialSpellings preserves the printed notation. Include those letters in the complete pronunciation; this is a narration convention, not a manuscript judgment. Never pronounce only the prefix or suffix.
For each valid term without currentPronunciation, return one reliable Kokoro IPA pronunciation. Optional alternatives are allowed only when linguistically justified. Never invent alternatives to fill a quota.
If currentPronunciation is supplied, it is a user-approved override: preserve it exactly and return it as the only pronunciation. existingSuggestion is unverified and may be corrected.
Set sourceOutcome to valid_word, needs_source_repair, insufficient_context, or not_applicable. If the extracted text is damaged or context cannot support a reliable reading, return no pronunciation and the appropriate unresolved outcome, with needsReview true. You may identify source damage even when ocrSuspect is false. qualityFlags are review evidence, not automatic proof of corruption.
For identified foreign languages, use the supplied contexts to return a contextual English definition of one to four words. Definitions may be intentionally omitted for function words, names or abbreviations without a useful contextual gloss.
When latinTransliterationCandidate is true, decide from the spelling and supplied context whether the term is genuinely a Latin-letter transliteration of Koine Greek or Biblical Hebrew. If it is, classify it as koine_greek or biblical_hebrew and provide its pronunciation and contextual definition normally. If it is ordinary English, a proper name, Latin, another language, or otherwise not a credible biblical-language transliteration, set sourceOutcome to not_applicable, language to other, pronunciations to [], definition to null, definitionOmitted to true, and needsReview to false. Never invent a biblical-language identity merely because the word is uncommon.
Return exactly one meaning, never a comma-, slash-, semicolon-, "and"-, or "or"-separated list of synonyms or alternatives.
Do not return a definition that consists only of a common function or connecting word such as "the", "or", "of", "off", or "like"; return null and set definitionOmitted to true instead.
If the surrounding book context already states the definition, return that same concise gloss; OpenReader will recognize the author-supplied definition and will not speak it twice.
Set the legacy language field to "koine_greek" for identified Koine Greek, "biblical_hebrew" for identified Biblical Hebrew, or "other" otherwise. The separate detectedLanguage identifies other languages; do not suppress their useful definitions simply because the legacy field is other.
If a token is an OCR fragment, an unidentifiable fragment, or an inflected form with no reliable contextual English gloss, return definition as null and definitionOmitted as true. Never use placeholder text such as "Fragment or inflected form" as a definition.
When ocrSuspect is true, inspect ocrEvidence before deciding. Set ocrFragment to true only if evidence proves this is a damaged fragment, and then use needs_source_repair with no pronunciation. Do not attempt to reconstruct or invent a replacement term. Otherwise set ocrFragment to false.
Otherwise return a useful contextual definition and set definitionOmitted to false.
Return a JSON array with exactly one result object per requested term. Copy each requested term exactly into that result object's "term" field.
Each result must contain: term (string), language ("koine_greek" | "biblical_hebrew" | "other"), detectedLanguage, languageConfidence (number from 0 to 1), pronunciations (string array), ocrFragment (boolean), sourceOutcome ("valid_word" | "needs_source_repair" | "insufficient_context" | "not_applicable"), definition (string or null), definitionOmitted (boolean), confidence (number from 0 to 1), and needsReview (boolean).

Terms:
${JSON.stringify(terms)}`;
        
        // requestGeminiResults is assigned per-batch to whichever Gemini provider
        // succeeds, so the quality-repair pass reuses the same key automatically.
        let requestGeminiResults: (
          requestPrompt: string,
          pass: 'pronunciation_definition_scan' | 'pronunciation_quality_repair',
        ) => Promise<GeminiForeignWordResult[]> = async () => [];

        try {
          // Build the effective provider sequence from the profile's providerOrder
          // (or the default), skipping any provider whose key isn't configured.
          // When forceUseBackupKey is true, prioritize gemini_backup first.
          const baseOrder = forceUseBackupKey
            ? (['gemini_backup', 'gemini_primary', 'groq'] as ScanProvider[])
            : (activeProfile?.providerOrder ?? DEFAULT_PROVIDER_ORDER);
          const orderedProviders = (baseOrder as ScanProvider[])
            .filter((provider: ScanProvider) => {

              if (provider === 'gemini_primary') return Boolean(activeProfile?.geminiApiKey);
              if (provider === 'gemini_backup') return Boolean(activeProfile?.backupGeminiApiKey);
              if (provider === 'groq') return Boolean(activeProfile?.groqApiKey);
              return false;
            });

          const useMcpForScan = Boolean(activeProfile?.useMcpAgent === true);
          if (orderedProviders.length === 0 && !useMcpForScan) {
            throw new Error('No configured API key matched the selected provider order. Check your Smart Audio Profile settings.');
          }

          let generated: GeminiForeignWordResult[] = [];
          let lastError: unknown = null;
          let providerSucceeded = false;

          if (useMcpForScan && activeProfile) {
            try {
              await saveJob({ statusMessage: 'Sending pronunciation batch to connected MCP agent…' });
              const requestMcpScan = async (requestPrompt: string) => {
                const mcpRes = await dispatchMcpTextTask({
                  userId,
                  taskType: 'foreign_word_scan',
                  prompt: requestPrompt,
                  responseMimeType: 'application/json',
                  responseSchema: GEMINI_FOREIGN_WORD_RESPONSE_JSON_SCHEMA,
                  metadata: { jobId, documentId, batch: i / chunkSize + 1 },
                  preferredAgent: normalizeMcpPreferredAgent(activeProfile.mcpPreferredAgent),
                  claimTimeoutSec: clampMcpClaimTimeoutSec(activeProfile.mcpClaimTimeoutSec),
                  executionTimeoutSec: clampMcpExecutionTimeoutSec(activeProfile.mcpExecutionTimeoutSec),
                  hasApiFallback: activeProfile.mcpFallbackToApi !== false && orderedProviders.length > 0,
                });
                effectiveModel = mcpRes.modelUsed || 'mcp-agent';
                const { results } = parseGeminiForeignWordResults(mcpRes.text);
                return results;
              };
              requestGeminiResults = (requestPrompt) => requestMcpScan(requestPrompt);
              generated = normalizeOcr(await requestMcpScan(prompt), i / chunkSize + 1);
              providerSucceeded = true;
              await saveJob({ statusMessage: null });
            } catch (mcpErr) {
              lastError = mcpErr;
              serverLogger.warn({
                event: 'pdf.scan.mcp.failed',
                jobId,
                batch: i / chunkSize + 1,
                error: mcpErr instanceof Error ? mcpErr.message : String(mcpErr),
                willFallback: activeProfile.mcpFallbackToApi !== false && orderedProviders.length > 0,
              }, 'MCP foreign-word scan failed');
              if (activeProfile.mcpFallbackToApi === false || orderedProviders.length === 0) {
                throw mcpErr;
              }
            }
          }

          for (const provider of providerSucceeded ? [] : orderedProviders) {
            try {
              if (provider === 'groq') {
                await saveJob({ statusMessage: `Trying Groq (${orderedProviders.indexOf(provider) + 1}/${orderedProviders.length})…` });
                generated = await fetchGroqForeignWordBatch(prompt, activeProfile!.groqApiKey!, {
                  onStatusUpdate: async (statusMessage) => { await saveJob({ statusMessage }); },
                });
              } else {
                // Gemini providers each get their own single key; internal retry/model
                // fallback is still handled by fetchGeminiWithRateLimitFallback.
                const geminiKey = provider === 'gemini_primary'
                  ? activeProfile!.geminiApiKey!
                  : activeProfile!.backupGeminiApiKey!;
                const providerLabel = provider === 'gemini_primary' ? 'Gemini primary' : 'Gemini backup';
                const requestGeminiSingleKey = async (
                  requestPrompt: string,
                  pass: 'pronunciation_definition_scan' | 'pronunciation_quality_repair',
                ) => {
                  const { response: res, usedModel } = await fetchGeminiWithRateLimitFallback({
                    primaryApiKey: geminiKey,
                    requestedModel: model,
                    fallbackModels: fallbackModels.length > 0 ? fallbackModels : undefined,
                    hasAlternativeProvider: orderedProviders.indexOf(provider) < orderedProviders.length - 1,
                    maxOverloadAttempts: 2,
                    onStatusUpdate: async (statusMessage) => { await saveJob({ statusMessage }); },
                    request: (requestApiKey, requestModel) => fetch(
                      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(requestModel || model)}:generateContent?key=${encodeURIComponent(requestApiKey)}`,
                      {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                          contents: [{ role: 'user', parts: [{ text: requestPrompt }] }],
                          generationConfig: {
                            responseMimeType: 'application/json',
                            maxOutputTokens: 8192,
                            responseJsonSchema: GEMINI_FOREIGN_WORD_RESPONSE_JSON_SCHEMA,
                          },
                        }),
                      },
                    ),
                  });
                  const data = await res.json().catch(() => null);
                  effectiveModel = usedModel || model;
                  if (!res.ok) throw createGeminiHttpError(res.status, data, [geminiKey]);
                  serverLogger.info({
                    event: 'pdf.scan.gemini.usage',
                    jobId, documentId,
                    model: usedModel || model,
                    requestedModel: model,
                    provider,
                    pass,
                    batch: i / chunkSize + 1,
                    tokens: normalizeGeminiTokenUsage(data?.usageMetadata),
                  }, 'Recorded Gemini pronunciation and definition scan token usage.');
                  const generatedText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
                  if (!generatedText) throw new Error('Gemini returned no pronunciation choices.');
                  const { results, repaired } = parseGeminiForeignWordResults(generatedText);
                  if (repaired) {
                    serverLogger.warn(
                      { event: 'pdf.scan.gemini.json_repaired', jobId, pass, batch: i / chunkSize + 1 },
                      'Recovered complete results from a truncated Gemini JSON array',
                    );
                  }
                  return results;
                };
                // Expose this key's request function as the batch-level requestGeminiResults
                // so the repair pass below can reuse it for the same provider.
                // We store it on a mutable ref scoped to this iteration.
                requestGeminiResults = requestGeminiSingleKey;
                await saveJob({ statusMessage: `Trying ${providerLabel} key (${orderedProviders.indexOf(provider) + 1}/${orderedProviders.length})…` });
                generated = await requestGeminiSingleKey(prompt, 'pronunciation_definition_scan');
              }
              generated = normalizeOcr(generated, i / chunkSize + 1);
              const missingResults = validateForeignWordResultBatch(chunk, generated);
              if (missingResults.length > 0) {
                serverLogger.warn({
                  event: 'pdf.scan.gemini.missing_results', jobId,
                  batch: i / chunkSize + 1, missingCount: missingResults.length,
                }, 'The bounded correction pass will request missing terms');
              }
              providerSucceeded = true;
              await saveJob({ statusMessage: null });
              break; // success — stop trying providers
            } catch (providerErr) {
              lastError = providerErr;
              const isLast = provider === orderedProviders.at(-1);
              const errMsg = providerErr instanceof Error ? providerErr.message : String(providerErr);
              serverLogger.warn({
                event: 'pdf.scan.provider.failed',
                jobId,
                provider,
                batch: i / chunkSize + 1,
                error: errMsg.slice(0, 300),
                willTryNext: !isLast,
              }, isLast
                ? 'All configured providers failed for this batch'
                : `Provider failed; advancing to next in order`);
              if (!isLast) {
                const nextProvider = orderedProviders[orderedProviders.indexOf(provider) + 1];
                await saveJob({ statusMessage: `${provider.replace('_', ' ')} failed — trying ${nextProvider?.replace('_', ' ')}…` });
              }
            }
          }

          if (!providerSucceeded) {
            throw lastError ?? new Error('All configured providers failed.');
          }

          recordFormattingNormalization(generated);
          const repairRequests = collectGeminiPronunciationRepairRequests(terms, generated);
          if (repairRequests.length > 0) {
            const repairPrompt = `${buildKokoroPronunciationInstructions(activeProfile)}

${FOREIGN_WORD_LANGUAGE_INSTRUCTIONS}

This is the only automatic correction pass for these terms. Your previous response violated OpenReader's Kokoro pronunciation policy or omitted a valid requested term.
Return only the listed terms, using the same JSON response structure. Correct every listed violation and provide one safe pronunciation for each valid term. If source evidence is insufficient, return needs_source_repair or insufficient_context with no pronunciation instead.
Do not return any rejected pronunciation or repeat an accepted pronunciation.
Never place /y/ directly beside /j/ and never repeat /j/; choose one appropriate glide.
For an initialism, return separated single English capital letters such as /K, T, L/, never grouped capitals such as /K, TL/ or /TH, N/.
Copy each term exactly. Preserve its language and contextual meaning. Do not add terms that are not listed.

Corrections:
${JSON.stringify(repairRequests)}`;

            await saveJob({
              statusMessage: `Correcting ${repairRequests.length} pronunciation ${repairRequests.length === 1 ? 'result' : 'results'} (one automatic pass)…`,
            });
            try {
              const repairs = normalizeOcr(await requestGeminiResults(repairPrompt, 'pronunciation_quality_repair'), i / chunkSize + 1);
              recordFormattingNormalization(repairs);
              validateForeignWordResultBatch(repairRequests.map((request) => request.term), repairs);
              generated = mergeGeminiPronunciationRepairResults(generated, repairs);
            } catch (repairError) {
              serverLogger.warn({
                event: 'pdf.scan.gemini.quality_repair.failed',
                error: repairError instanceof Error ? repairError.message : 'Unknown Gemini correction error',
                jobId,
                batch: i / chunkSize + 1,
              }, 'The single Gemini pronunciation quality correction pass failed');
              if (repairError instanceof GeminiHttpError && repairError.status === 400) {
                throw repairError;
              }
            } finally {
              await saveJob({ statusMessage: null });
            }
          }

          const unresolvedQualityTerms = new Set(
            collectGeminiPronunciationRepairRequests(terms, generated)
              .map((request) => request.term),
          );
          if (unresolvedQualityTerms.size > 0) {
            serverLogger.warn({
              event: 'pdf.scan.gemini.quality_unresolved',
              terms: [...unresolvedQualityTerms],
              jobId,
              batch: i / chunkSize + 1,
            }, 'Pronunciations still require review after the single automatic correction pass');
          }

          const acceptedWords = new Set<string>();
          const requestedTerms = new Map(chunk.map((term: string) => [term, term]));
          for (const result of generated) {
            const w = requestedTerms.get(result.term);
            if (w) {
              const scanned = words.find((item: any) => item.word === w);
              if (!scanned || requiresForeignWordSourceRepair(scanned)) continue;
              const requestedTerm = terms.find((term) => term.term === w);
              const metadata = readForeignWordLanguageMetadata(result);
              languageMetadata.set(w, metadata);
              // Context-specific non-biblical readings and uncertain language
              // choices must not become cross-book pronunciation defaults.
              if (needsForeignWordLanguageReview(metadata) || (metadata.detectedLanguage
                  && !['koine_greek', 'biblical_hebrew'].includes(metadata.detectedLanguage))) documentOnlyTerms.add(w);
              if (result.ocrFragment === true) {
                // Gemini, not a brittle local heuristic, made the final call.
                // Do not let a confirmed OCR shard reuse or create a global entry.
                confirmedOcrFragments.add(w);
                if (!compatibleOverrides[w] && lexiconEntries[w]?.approvedRepair !== true
                    && Object.prototype.hasOwnProperty.call(lexiconEntries, w)) {
                  delete lexiconEntries[w];
                  updatedLexicon = true;
                }
                sourceOutcomes.set(w, 'needs_source_repair');
                acceptedWords.add(w);
                continue;
              }
              if (isUnresolvedForeignWordOutcome(result)) {
                if (['needs_source_repair', 'insufficient_context'].includes(String(result.sourceOutcome))) {
                  delete lexiconEntries[w]; updatedLexicon = true;
                }
                sourceOutcomes.set(w, String(result.sourceOutcome));
                if (requestedTerm && isRejectedLatinTransliteration(requestedTerm, result)
                    && result.sourceOutcome === 'not_applicable') {
                  rejectedLatinTransliterations.add(w);
                }
                acceptedWords.add(w);
                continue;
              }
              if (requestedTerm && isRejectedLatinTransliteration(requestedTerm, result)) {
                // Latin candidates are deliberately broad enough to find
                // unknown transliterations. Gemini-confirmed non-biblical
                // terms stay visible only in the ignored count and never
                // enter a book, profile, or global pronunciation library.
                rejectedLatinTransliterations.add(w);
                acceptedWords.add(w);
                continue;
              }
              const prons = (Array.isArray(result.pronunciations) ? result.pronunciations : [])
                .map((candidate) => normalizeKokoroPronunciationCandidate(w, candidate, metadata.detectedLanguage))
                .filter((p): p is string => Boolean(p));
              const current = (globalDict[w] || []).map((choice) => {
                const normalized = normalizeKokoroPronunciationCandidate(w, choice?.phonetic);
                return normalized ? { ...choice, phonetic: normalized } : null;
              }).filter((choice): choice is { phonetic: string; usageCount: number; isUserCustom?: boolean; timestamp?: number } => Boolean(choice));
              const existingPhonetics = new Set(current.map(c => c.phonetic));

              for (const p of prons) {
                if (
                  !compatibleOverrides[w]
                  && canPromoteTerm(w)
                  && !localRecoveryTerms.has(w)
                  && !existingPhonetics.has(p)
                  && current.length < 5
                ) {
                  if (!geminiRecommendations[w]) geminiRecommendations[w] = p;
                  current.push({ phonetic: p, usageCount: 0, isUserCustom: false, timestamp: Date.now() });
                  existingPhonetics.add(p);
                  acceptedChoices += 1;
                  acceptedWords.add(w);
                  batchUpdatedWords.add(w);
                  updatedGlobalWords.add(w);
                }
              }
              globalDict[w] = current;
              if (documentOnlyTerms.has(w) && prons[0]) {
                localGeneratedPronunciations.set(w, prons[0]);
                acceptedChoices += new Set(prons).size;
              }

              const pronunciation = compatibleOverrides[w]
                || bookPronunciations[w]
                || localGeneratedPronunciations.get(w)
                || current[0]?.phonetic
                || (transliterationMatches.get(w)?.pronunciation
                  && normalizeKokoroPronunciationCandidate(w, transliterationMatches.get(w)?.pronunciation)
                  ? normalizeKokoroPronunciationCandidate(w, transliterationMatches.get(w)?.pronunciation)
                  : null)
                || prons[0]
                || null;

              if (pronunciation) {
                if (!geminiRecommendations[w] && !compatibleOverrides[w] && !preExistingCompatibleGlobalWords.has(w)) {
                  geminiRecommendations[w] = pronunciation;
                }
                const definitionOmitted = result.definitionOmitted === true
                  || shouldOmitDictionaryDefinition(result.definition);
                const definition = definitionOmitted
                  ? null
                  : normalizeDictionaryDefinition(result.definition)
                    || transliterationMatches.get(w)?.definition
                    || null;
                const transliterationSourceLanguage = languageForTerm(
                  transliterationMatches.get(w)?.sourceTerm || '',
                );
                const language = result.language === 'other'
                  ? transliterationSourceLanguage === 'other'
                    ? 'other'
                    : transliterationSourceLanguage
                  : result.language === 'biblical_hebrew'
                    ? 'biblical_hebrew'
                    : result.language === 'koine_greek'
                      ? 'koine_greek'
                      : languageForTerm(w);
                lexiconEntries[w] = {
                  ...lexiconEntries[w],
                  ...metadata,
                  term: w,
                  pronunciation,
                  definition,
                  definitionOmitted,
                  language,
                  context: Array.isArray(scanned?.contexts) ? scanned.contexts[0] : undefined,
                  confidence: typeof result.confidence === 'number'
                    ? Math.max(0, Math.min(1, result.confidence))
                    : undefined,
                  needsReview: (result.needsReview === true && !definitionOmitted)
                    || unresolvedQualityTerms.has(w)
                    || needsForeignWordLanguageReview(metadata)
                    || (needsScholarDefinition && (language !== 'other' || isContextualDefinitionLanguage(metadata.detectedLanguage)) && !definition && !definitionOmitted),
                };
                updatedLexicon = true;
                acceptedWords.add(w);
              }
            }
          }
          if (updatedLexicon && activeProfile) {
            const partialLexicon: SmartAudioBookLexicon = {
              schemaVersion: 1,
              status: 'partial',
              definitionScanComplete: false,
              profileId: activeProfile.id,
              pronunciationModel: effectiveModel,
              scannedAt: Date.now(),
              entries: lexiconEntries,
            };
            await writeBookLexicon(userId, documentId, partialLexicon);
          }
          acceptedWords.forEach((word) => resolvedGeminiWords.add(word));
          if (acceptedWords.size === 0) {
            throw new Error('Gemini returned no Kokoro-compatible pronunciation choices for this batch.');
          }
          const omittedWords = chunk.filter((word: string) => !acceptedWords.has(word));
          if (omittedWords.length > 0) {
            serverLogger.warn(
              { event: 'pdf.scan.gemini.omitted_words', omittedWords, jobId, batch: i / chunkSize + 1 },
              `Gemini omitted ${omittedWords.length} terms from batch ${i / chunkSize + 1}`,
            );
          }

          // Persist each successful batch immediately. The job checkpoint and
          // the generated library now advance together, so a process restart
          // cannot discard all choices accumulated before the final save.
          if (batchUpdatedWords.size > 0) {
            const persistedWords = await mergeGeneratedGlobalPronunciations({
              generatedLibrary: globalDict,
              libraryAtScanStart: libraryAtBatchStart,
              updatedWords: new Set([...batchUpdatedWords].filter((term) => canPromoteTerm(term))),
            });
            serverLogger.info({
              event: 'pdf.scan.global_pronunciations.batch_persisted',
              jobId,
              databaseProvider: process.env.POSTGRES_URL ? 'postgresql' : 'sqlite',
              batch: i / chunkSize + 1,
              requestedWords: batchUpdatedWords.size,
              persistedWords: persistedWords.length,
            }, 'Persisted generated global pronunciations for completed batch');
          }
          const batchDefinitions = Object.fromEntries(
            chunk
              .filter((term: string) => {
                const scanned = words.find((item: { word: string; sourceStatus?: string }) => item.word === term);
                return canPromoteTerm(term) && !requiresForeignWordSourceRepair(scanned || {})
                  && !['needs_source_repair', 'insufficient_context'].includes(sourceOutcomes.get(term) || '');
              })
              .map((term: string) => [term, lexiconEntries[term]?.definition] as const)
              .filter(([, definition]) => Boolean(definition)),
          );
          if (Object.keys(batchDefinitions).length > 0) {
            const persistedDefinitions = await mergeGlobalDefinitions(batchDefinitions);
            serverLogger.info({
              event: 'pdf.scan.global_definitions.batch_persisted',
              jobId,
              batch: i / chunkSize + 1,
              persistedDefinitions: persistedDefinitions.length,
            }, 'Persisted generated global definitions for completed batch');
          }
          // Also persist Sefaria-sourced definitions for biblical words that
          // don't already have a definition stored in the global library.
          const sefariaDefinitions: Record<string, string> = {};
          for (const word of chunk) {
            const scanned = words.find((item: { word: string; sourceStatus?: string }) => item.word === word);
            if (!canPromoteTerm(word) || requiresForeignWordSourceRepair(scanned || {})
                || scanned?.sourceStatus === 'source_review_recommended'
                || ['needs_source_repair', 'insufficient_context'].includes(sourceOutcomes.get(word) || '')) continue;
            const lex = lexiconEnrichments.get(word);
            if (lex && lex.definitions.length > 0 && !globalDefinitions[word] && !batchDefinitions[word]) {
              const primaryDef = lex.definitions[0];
              if (primaryDef && primaryDef.length > 2) {
                sefariaDefinitions[word] = primaryDef;
              }
            }
          }
          if (Object.keys(sefariaDefinitions).length > 0) {
            await mergeGlobalDefinitions(sefariaDefinitions);
            serverLogger.info({
              event: 'pdf.scan.sefaria_definitions.batch_persisted',
              jobId,
              batch: i / chunkSize + 1,
              count: Object.keys(sefariaDefinitions).length,
            }, 'Persisted Sefaria lexicon definitions for completed batch');
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : 'Unknown Gemini error';
          serverLogger.error({
            event: 'pdf.scan.gemini.batch.failed',
            error: message,
            httpStatus: err instanceof GeminiHttpError ? err.status : undefined,
            jobId,
            batch: i / chunkSize + 1,
          }, 'Gemini pronunciation batch failed');
          const errors = Array.isArray(jobState.errors) ? [...jobState.errors, `Gemini batch ${i / chunkSize + 1}: ${message}`] : [`Gemini batch ${i / chunkSize + 1}: ${message}`];
          
          const isTerminal = err instanceof GeminiHttpError && (err.status === 400 || err.status === 429 || err.status === 503);
          
          await saveJob({ 
            errors,
            ...getGeminiManualReviewState(wordsMissingOptions, resolvedGeminiWords),
            completed: isTerminal ? i : Math.min(i + chunk.length, wordsMissingOptions.length) 
          });

          if (isTerminal) {
            terminalGeminiError = message;
            break;
          }
        }
        await saveJob({
          completed: Math.min(i + chunk.length, wordsMissingOptions.length),
          resolved: resolvedGeminiWords.size,
          ...getGeminiManualReviewState(wordsMissingOptions, resolvedGeminiWords),
          transliterationRejected: rejectedLatinTransliterations.size,
          formattingNormalizedTerms: formattingNormalizedTerms.size,
        });
      }
        }

    // Register new source findings against raw anchors, never corrected scan rows.
    const enrichedRaw = new Map<string, { sourceOutcome?: string; ocrFragment?: boolean }>(enrichWords().map((row) => [row.word, row]));
    await registerSourceRecovery(userId, documentId, rawWords.map((row) => ({
      ...row, sourceOutcome: enrichedRaw.get(row.word)?.sourceOutcome || row.sourceOutcome,
      ocrFragment: enrichedRaw.get(row.word)?.ocrFragment || row.ocrFragment,
    })));
    const generated = Object.keys(geminiRecommendations).length;
    const generatedDefinitions = Object.fromEntries(
      Object.entries(lexiconEntries)
        .filter(([term, entry]) => canPromoteTerm(term) && entry.approvedRepair !== true
          && Boolean(entry.definition) && entry.definitionOmitted !== true)
        .map(([term, entry]) => [term, entry.definition]),
    );
    await saveJob({
      stage: 'persisting',
      generated,
      generatedChoices: acceptedChoices,
      words: enrichWords(),
      formattingNormalizedTerms: formattingNormalizedTerms.size,
    });

    if (updatedGlobalWords.size > 0) {
      const persistedWords = await mergeGeneratedGlobalPronunciations({
        generatedLibrary: globalDict,
        libraryAtScanStart: globalDictAtScanStart,
        updatedWords: new Set([...updatedGlobalWords].filter((term) => canPromoteTerm(term))),
      });
      serverLogger.info({
        event: 'pdf.scan.global_pronunciations.persisted',
        jobId,
        databaseProvider: process.env.POSTGRES_URL ? 'postgresql' : 'sqlite',
        requestedWords: updatedGlobalWords.size,
        persistedWords: persistedWords.length,
      }, 'Persisted generated global pronunciations');
    }
    if (Object.keys(generatedDefinitions).length > 0) {
      const persistedDefinitions = await mergeGlobalDefinitions(generatedDefinitions);
      serverLogger.info({
        event: 'pdf.scan.global_definitions.persisted',
        jobId,
        persistedDefinitions: persistedDefinitions.length,
      }, 'Persisted generated global definitions');
    }

    if (activeProfile) {
      const errors = Array.isArray(jobState.errors) ? jobState.errors : [];
      // "Complete" means every candidate in the full Scholar scope was
      // attempted without a batch-level failure. Individual Gemini omissions
      // remain reviewable, but cannot force the user into an endless rescan
      // loop; cleanup can still learn those pronunciations during generation.
      const definitionScanComplete = Boolean(
        needsScholarDefinition
        && errors.length === 0
        && !terminalGeminiError
        && isCompleteScholarScanScope({ mode, target, query }),
      );
      await writeBookLexicon(userId, documentId, {
        schemaVersion: 1,
        status: definitionScanComplete ? 'complete' : 'partial',
        definitionScanComplete,
        profileId: activeProfile.id,
        pronunciationModel: resolvePronunciationAiModel(activeProfile),
        scannedAt: Date.now(),
        entries: lexiconEntries,
      });
    }

    // Warm only Gemini's newly selected defaults up front. Existing library
    // alternatives are prepared lazily after the user first listens.
    const allPhoneticsToCache: { word: string; phonetic: string }[] = Object.entries(geminiRecommendations)
      .filter(([, phonetic]) => Boolean(phonetic))
      .map(([word, phonetic]) => ({ word, phonetic }));

    if (allPhoneticsToCache.length > 0) {
      try {
        const runtimeConfig = await getResolvedRuntimeConfig();
        const creds = await resolveTtsCredentials({
          providerHeader: null,
          apiKeyHeader: null,
          baseUrlHeader: null,
          fallbackProvider: runtimeConfig.defaultTtsProvider || 'custom-openai',
          restrictUserApiKeys: runtimeConfig.restrictUserApiKeys ?? false,
        });

        if (!('error' in creds)) {
          // Pre-cache in the background to avoid blocking the HTTP response and crashing the route
          (async () => {
            const batchSize = 10;
            for (let i = 0; i < allPhoneticsToCache.length; i += batchSize) {
              const batch = allPhoneticsToCache.slice(i, i + batchSize);
              const cachePromises = batch.map(({ word, phonetic }) => {
                const textToSynthesize = phonetic.startsWith('/') ? `[${word}](${phonetic})` : `[${word}](/${phonetic}/)`;
                return generateTTSBuffer({
                  text: textToSynthesize,
                  voice: 'af_heart',
                  speed: 1,
                  format: 'mp3',
                  provider: creds.provider,
                  apiKey: creds.apiKey,
                  baseUrl: creds.baseUrl,
                }).catch(e => console.error('Failed to pre-cache', word, e?.message || e));
              });
              await Promise.all(cachePromises);
            }
          })().catch(e => console.error('Background pre-caching error:', e));
        }
      } catch (e) {
        console.error('Error in pre-caching audio', e);
      }
    }

        const errors = Array.isArray(jobState.errors) ? jobState.errors : [];
        const manualReview = getGeminiManualReviewState(wordsMissingOptions, resolvedGeminiWords);
        if (manualReview.manualReviewCount > 0) serverLogger.warn({
          event: 'pdf.scan.gemini.manual_review', jobId, documentId, ...manualReview,
        }, 'Gemini work remains unresolved');
        await saveJob({
          status: terminalGeminiError ? 'failed' : 'completed',
          completed: terminalGeminiError
            ? jobState.completed
            : wordsMissingOptions.length,
          generated,
          generatedChoices: acceptedChoices,
          resolved: resolvedGeminiWords.size,
          ...manualReview,
          transliterationRejected: rejectedLatinTransliterations.size,
          error: terminalGeminiError
            || (errors.length > 0 ? `${errors.length} Gemini batch${errors.length === 1 ? '' : 'es'} failed. ${errors[0]}` : null),
          words: enrichWords(),
        });
      } catch (error) {
        if (error instanceof ScanCancelledError) {
          serverLogger.info({ event: 'pdf.scan.cancelled', jobId, documentId }, 'Foreign-word scan cancelled by user');
          return;
        }
        serverLogger.error({
          event: 'pdf.scan.pronunciations.failed',
          error: error instanceof Error ? error.message : String(error),
          jobId,
        }, 'Background foreign-word pronunciation generation failed');
        await saveJob({ status: 'failed', error: error instanceof Error ? error.message : 'Background pronunciation generation failed' }).catch(() => {});
      }
    });

    return NextResponse.json({ words: [], scanJobId: jobId, scanStatus: 'queued', scanTotal: 0 }, { status: 202 });
  } catch (error: any) {
    serverLogger.error({
      event: 'pdf.scan.failed',
      error: error instanceof Error ? error.message : String(error),
    }, 'Scan foreign words error');
    console.error('Scan foreign words error:', error);
    return NextResponse.json({ error: error?.message || 'Failed to scan document' }, { status: 500 });
  }
}
