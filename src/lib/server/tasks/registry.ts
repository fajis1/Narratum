import type { TaskRegistry } from './types';
import { reapOrphanedBlobs } from './handlers/reap-orphaned-blobs';
import { cleanupTempUploads } from './handlers/cleanup-temp-uploads';
import { pruneJobEvents } from './handlers/prune-job-events';
import { pruneTtsUsage } from './handlers/prune-tts-usage';
import { processAudiobookQueue } from '../audiobooks/worker';
import { processBatchRefineRecordingQueue } from '../audiobooks/batch-refine-recordings';
import { refreshGeminiModelsTask } from './handlers/refresh-gemini-models';
import { GEMINI_MODEL_CATALOG_REFRESH_INTERVAL_MS } from '@/lib/shared/gemini-model-catalog';

/**
 * The catalog of scheduled tasks. Each key is the stable task id stored in the
 * `scheduled_tasks` table; renaming a key orphans its row (the engine ignores
 * rows with no matching definition).
 */
export const TASK_REGISTRY: TaskRegistry = {
  'reap-orphaned-blobs': {
    name: 'Reap orphaned document blobs',
    description: 'Delete content-addressed document blobs that no longer have any owner.',
    defaultIntervalMs: 6 * 60 * 60 * 1000,
    run: reapOrphanedBlobs,
  },
  'cleanup-temp-uploads': {
    name: 'Clean up expired uploads',
    description: 'Remove temporary upload objects past their TTL.',
    defaultIntervalMs: 60 * 60 * 1000,
    run: cleanupTempUploads,
  },
  'prune-job-events': {
    name: 'Prune job event ledger',
    description: 'Delete rate-limit job events older than the retention window.',
    defaultIntervalMs: 24 * 60 * 60 * 1000,
    run: pruneJobEvents,
  },
  'prune-tts-usage': {
    name: 'Prune TTS usage counters',
    description: 'Delete TTS usage rows (user_tts_chars) older than 30 days.',
    defaultIntervalMs: 24 * 60 * 60 * 1000,
    run: pruneTtsUsage,
  },
  'process-audiobook-queue': {
    name: 'Process Audiobook Queue',
    description: 'Check system resources and process background audiobook generation jobs.',
    defaultIntervalMs: 60 * 1000, // 1 minute checks
    maxRunMs: 12 * 60 * 60 * 1000, // 12 hours max run time
    run: processAudiobookQueue,
  },
  'process-batch-refine-recordings': {
    name: 'Process approved Batch Refine recordings',
    description: 'Record approved per-chapter Batch Refine proposals without waiting for the text refinement run to finish.',
    defaultIntervalMs: 15 * 1000,
    maxRunMs: 12 * 60 * 60 * 1000,
    run: processBatchRefineRecordingQueue,
  },
  'refresh-gemini-models': {
    name: 'Refresh Gemini model catalog',
    description: 'Fetch available Gemini models once a month so users can update their AI generator profiles.',
    defaultIntervalMs: GEMINI_MODEL_CATALOG_REFRESH_INTERVAL_MS,
    maxRunMs: 2 * 60 * 1000,
    run: refreshGeminiModelsTask,
  },
};
