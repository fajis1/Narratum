import { refreshGeminiModelCatalog } from '@/lib/server/smart-audio/gemini-model-catalog-cache';
import type { TaskContext, TaskResult } from '../types';

/**
 * Scheduled monthly task to refresh the shared Gemini model catalog snapshot
 * so users can review and bulk-update their AI generator profiles.
 */
export async function refreshGeminiModelsTask(context: TaskContext): Promise<TaskResult> {
  const result = await refreshGeminiModelCatalog({
    force: true,
    signal: context.signal,
  });

  if (result.refreshed) {
    const count = result.snapshot.models.length;
    const newSummary = result.newlyDiscoveredCount > 0
      ? `${result.newlyDiscoveredCount} new`
      : 'no new models';
    return {
      summary: `Refreshed ${count} Gemini models (${newSummary})`,
      modelCount: count,
      newlyDiscoveredCount: result.newlyDiscoveredCount,
      catalogVersion: result.snapshot.catalogVersion,
    };
  }

  if (result.statusNotice?.code === 'no-api-key') {
    return {
      summary: 'Skipped Gemini model refresh: no Gemini API key configured',
      skipped: true,
    };
  }

  throw new Error(
    result.statusNotice?.message || 'Failed to refresh Gemini model catalog.',
  );
}
