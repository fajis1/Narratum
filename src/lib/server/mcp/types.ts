export type McpAgentPreference = 'auto' | 'antigravity' | 'codex';

export type McpTaskType =
  | 'smart_audio_cleanup'
  | 'multivoice_assign'
  | 'character_extract'
  | 'batch_refine'
  | 'pronunciation_repair'
  | 'foreign_word_scan'
  | 'book_lexicon'
  | 'global_pronunciation_rescan'
  | 'pronunciation_refine'
  | 'drama_director'
  | 'metadata_inference'
  | 'audiobookshelf_match'
  | 'source_recovery'
  | 'mcp_ping_test';

export type McpTaskStatus = 'pending' | 'claimed' | 'completed' | 'failed' | 'expired' | 'cancelled';

export interface McpTaskAttachment {
  label: string;
  mimeType: string;
  data: string; // base64
}

export interface McpDispatchOptions {
  userId: string;
  taskType: McpTaskType;
  prompt: string;
  systemInstruction?: string;
  responseMimeType?: 'text/plain' | 'application/json';
  responseSchema?: unknown;
  attachments?: McpTaskAttachment[];
  metadata?: Record<string, unknown>;
  priority?: number;
  preferredAgent?: McpAgentPreference;
  claimTimeoutSec?: number;
  executionTimeoutSec?: number;
  hasApiFallback?: boolean;
  signal?: AbortSignal;
}

export interface McpDispatchResult {
  taskId: string;
  text: string;
  modelUsed: string;
  claimedBy: string;
  latencyMs: number;
}

export interface McpClaimedTask {
  id: string;
  taskType: string;
  status: McpTaskStatus;
  priority: number;
  systemInstruction: string | null;
  prompt: string;
  responseMimeType: string;
  responseSchema: unknown | null;
  attachments: McpTaskAttachment[];
  metadata: Record<string, unknown> | null;
  leaseExpiresAt: number;
  expiresAt: number;
  createdAt: number;
}

export interface McpClientSnapshot {
  id: string;
  clientName: string;
  agentType: string;
  clientVersion: string | null;
  model: string | null;
  lastSeenAt: number;
  online: boolean;
}

export const DEFAULT_MCP_CLAIM_TIMEOUT_SEC = 30;
export const DEFAULT_MCP_EXECUTION_TIMEOUT_SEC = 300;
export const MIN_MCP_CLAIM_TIMEOUT_SEC = 5;
export const MAX_MCP_CLAIM_TIMEOUT_SEC = 300;
export const MIN_MCP_EXECUTION_TIMEOUT_SEC = 30;
export const MAX_MCP_EXECUTION_TIMEOUT_SEC = 900;
export const MCP_ONLINE_WINDOW_MS = 90_000;
export const MCP_OFFLINE_FAST_FAILOVER_MS = 5_000;
export const MCP_MAX_WAIT_SECONDS = 25;
export const MCP_DEFAULT_LEASE_SECONDS = 180;
export const MCP_MAX_ATTACHMENTS_BYTES = 12 * 1024 * 1024;
export const MCP_TASK_RETENTION_MS = 24 * 60 * 60 * 1000;

export type McpFallbackErrorCode =
  | 'mcp_offline'
  | 'mcp_claim_timeout'
  | 'mcp_execution_timeout'
  | 'mcp_task_failed'
  | 'mcp_aborted';

export class McpTaskFallbackError extends Error {
  public readonly code: McpFallbackErrorCode;
  public readonly taskId?: string;

  constructor(code: McpFallbackErrorCode, message: string, taskId?: string) {
    super(message);
    this.name = 'McpTaskFallbackError';
    this.code = code;
    this.taskId = taskId;
  }
}

export function clampMcpClaimTimeoutSec(value: unknown): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return DEFAULT_MCP_CLAIM_TIMEOUT_SEC;
  return Math.min(MAX_MCP_CLAIM_TIMEOUT_SEC, Math.max(MIN_MCP_CLAIM_TIMEOUT_SEC, Math.round(num)));
}

export function clampMcpExecutionTimeoutSec(value: unknown): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return DEFAULT_MCP_EXECUTION_TIMEOUT_SEC;
  return Math.min(MAX_MCP_EXECUTION_TIMEOUT_SEC, Math.max(MIN_MCP_EXECUTION_TIMEOUT_SEC, Math.round(num)));
}

export function normalizeMcpPreferredAgent(value: unknown): McpAgentPreference {
  if (value === 'antigravity' || value === 'codex' || value === 'auto') return value;
  return 'auto';
}

export function stripMarkdownCodeFences(text: string): string {
  const trimmed = text.trim();
  const match = /^```(?:json|JSON)?\s*\r?\n([\s\S]*?)\r?\n```$/u.exec(trimmed);
  if (match) return match[1].trim();
  return trimmed;
}

export function normalizeMcpJsonResult(text: string): { ok: true; text: string } | { ok: false; error: string } {
  const candidate = stripMarkdownCodeFences(text);
  try {
    JSON.parse(candidate);
    return { ok: true, text: candidate };
  } catch (err) {
    return {
      ok: false,
      error: `Invalid JSON output: ${err instanceof Error ? err.message : String(err)}. Submit valid raw JSON only.`,
    };
  }
}
