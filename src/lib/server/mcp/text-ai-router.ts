import { serverLogger } from '@/lib/server/logger';
import type { SmartAudioProfile } from '@/types/client';
import { dispatchMcpTextTask } from './queue';
import {
  McpTaskFallbackError,
  clampMcpClaimTimeoutSec,
  clampMcpExecutionTimeoutSec,
  normalizeMcpPreferredAgent,
  type McpTaskAttachment,
  type McpTaskType,
} from './types';

export interface TextAiFallbackResult {
  response: Response;
  usedModel: string;
  usedBackup: boolean;
  provider: 'mcp' | 'gemini_api';
}

export interface RunTextAiWithMcpFallbackInput {
  userId?: string | null;
  profile?: SmartAudioProfile | null;
  taskType: McpTaskType;
  prompt: string;
  systemInstruction?: string;
  responseMimeType?: 'text/plain' | 'application/json';
  responseSchema?: unknown;
  attachments?: McpTaskAttachment[];
  metadata?: Record<string, unknown>;
  signal?: AbortSignal;
  hasApiFallback: boolean;
  onFallback?: (reason: string, error: McpTaskFallbackError) => void | Promise<void>;
  runApiFallback: () => Promise<{ response: Response; usedModel?: string; usedBackup?: boolean }>;
}

export function buildGeminiCompatibleResponse(text: string, modelUsed: string): Response {
  const payload = {
    candidates: [
      {
        content: {
          role: 'model',
          parts: [{ text }],
        },
        finishReason: 'STOP',
      },
    ],
    modelVersion: modelUsed,
  };
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: {
      'Content-Type': 'application/json',
      'x-narratum-ai-provider': 'mcp',
      'x-narratum-ai-model': modelUsed,
    },
  });
}

export function canFallbackFromMcp(
  profile: SmartAudioProfile | null | undefined,
  hasApiFallback: boolean,
): boolean {
  return profile?.mcpFallbackToApi !== false && hasApiFallback;
}

export async function runTextAiWithMcpFallback(
  input: RunTextAiWithMcpFallbackInput,
): Promise<TextAiFallbackResult> {
  const useMcp = Boolean(input.userId && input.profile?.useMcpAgent === true);

  if (!useMcp) {
    const apiResult = await input.runApiFallback();
    return {
      response: apiResult.response,
      usedModel: apiResult.usedModel || 'gemini',
      usedBackup: Boolean(apiResult.usedBackup),
      provider: 'gemini_api',
    };
  }

  try {
    const mcpResult = await dispatchMcpTextTask({
      userId: input.userId!,
      taskType: input.taskType,
      prompt: input.prompt,
      systemInstruction: input.systemInstruction,
      responseMimeType: input.responseMimeType,
      responseSchema: input.responseSchema,
      attachments: input.attachments,
      metadata: input.metadata,
      preferredAgent: normalizeMcpPreferredAgent(input.profile?.mcpPreferredAgent),
      claimTimeoutSec: clampMcpClaimTimeoutSec(input.profile?.mcpClaimTimeoutSec),
      executionTimeoutSec: clampMcpExecutionTimeoutSec(input.profile?.mcpExecutionTimeoutSec),
      hasApiFallback: canFallbackFromMcp(input.profile, input.hasApiFallback),
      signal: input.signal,
    });

    serverLogger.info({
      event: 'mcp.text_ai.completed',
      taskType: input.taskType,
      taskId: mcpResult.taskId,
      claimedBy: mcpResult.claimedBy,
      modelUsed: mcpResult.modelUsed,
      latencyMs: mcpResult.latencyMs,
    }, 'Completed text-AI task via connected MCP agent');

    return {
      response: buildGeminiCompatibleResponse(mcpResult.text, mcpResult.modelUsed),
      usedModel: mcpResult.modelUsed,
      usedBackup: false,
      provider: 'mcp',
    };
  } catch (error) {
    const fallbackError = error instanceof McpTaskFallbackError
      ? error
      : new McpTaskFallbackError(
          'mcp_task_failed',
          error instanceof Error ? error.message : String(error),
        );

    if (fallbackError.code === 'mcp_aborted' || input.signal?.aborted) {
      throw fallbackError;
    }

    if (!canFallbackFromMcp(input.profile, input.hasApiFallback)) {
      throw new Error(
        `MCP agent failed (${fallbackError.code}): ${fallbackError.message} No API fallback key is enabled for this profile.`,
        { cause: fallbackError },
      );
    }

    serverLogger.warn({
      event: 'mcp.text_ai.fallback_to_api',
      taskType: input.taskType,
      code: fallbackError.code,
      taskId: fallbackError.taskId,
      reason: fallbackError.message,
    }, 'MCP agent unavailable or failed; falling back to configured API provider');

    await input.onFallback?.(fallbackError.message, fallbackError);
    const apiResult = await input.runApiFallback();
    return {
      response: apiResult.response,
      usedModel: apiResult.usedModel || 'gemini',
      usedBackup: Boolean(apiResult.usedBackup),
      provider: 'gemini_api',
    };
  }
}
