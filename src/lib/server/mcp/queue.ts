import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { and, asc, desc, eq, inArray, lt } from 'drizzle-orm';
import { db } from '@/db';
import { mcpAiTasks, mcpClients } from '@/db/schema';
import {
  MCP_DEFAULT_LEASE_SECONDS,
  MCP_MAX_ATTACHMENTS_BYTES,
  MCP_MAX_WAIT_SECONDS,
  MCP_OFFLINE_FAST_FAILOVER_MS,
  MCP_ONLINE_WINDOW_MS,
  MCP_TASK_RETENTION_MS,
  McpTaskFallbackError,
  clampMcpClaimTimeoutSec,
  clampMcpExecutionTimeoutSec,
  normalizeMcpJsonResult,
  type McpClaimedTask,
  type McpClientSnapshot,
  type McpDispatchOptions,
  type McpDispatchResult,
  type McpTaskAttachment,
} from './types';

const globalKey = '__narratumMcpEmitter__';
type GlobalWithMcpEmitter = typeof globalThis & { [globalKey]?: EventEmitter };

function getEmitter(): EventEmitter {
  const g = globalThis as GlobalWithMcpEmitter;
  if (!g[globalKey]) {
    const emitter = new EventEmitter();
    emitter.setMaxListeners(200);
    g[globalKey] = emitter;
  }
  return g[globalKey]!;
}

function enqueueEventName(userId: string): string {
  return `enqueue:${userId}`;
}

function taskUpdateEventName(taskId: string): string {
  return `task:${taskId}`;
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function sanitizeClientName(name: string | undefined | null): string {
  const cleaned = (name || 'mcp-client').trim().slice(0, 120);
  return cleaned || 'mcp-client';
}

function sanitizeAgentType(agentType: string | undefined | null): string {
  const lower = (agentType || 'mcp').trim().toLowerCase();
  if (lower.includes('antigravity') || lower === 'agy') return 'antigravity';
  if (lower.includes('codex')) return 'codex';
  return lower.slice(0, 40) || 'mcp';
}

function sleepWithWake(
  eventName: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  if (timeoutMs <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const emitter = getEmitter();
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      emitter.off(eventName, finish);
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    emitter.on(eventName, finish);
    signal?.addEventListener('abort', finish, { once: true });
  });
}

export async function recordMcpClientHeartbeat(input: {
  userId: string;
  clientName?: string | null;
  agentType?: string | null;
  clientVersion?: string | null;
  model?: string | null;
}): Promise<McpClientSnapshot> {
  const clientName = sanitizeClientName(input.clientName);
  const agentType = sanitizeAgentType(input.agentType);
  const id = `${input.userId}:${clientName}`;
  const now = Date.now();
  const clientVersion = input.clientVersion ? String(input.clientVersion).trim().slice(0, 80) : null;
  const model = input.model ? String(input.model).trim().slice(0, 120) : null;

  const existing = await db
    .select({ id: mcpClients.id })
    .from(mcpClients)
    .where(and(eq(mcpClients.id, id), eq(mcpClients.userId, input.userId)))
    .limit(1);

  if (existing.length > 0) {
    await db
      .update(mcpClients)
      .set({
        agentType,
        ...(clientVersion !== null ? { clientVersion } : {}),
        ...(model !== null ? { model } : {}),
        lastSeenAt: now,
      })
      .where(and(eq(mcpClients.id, id), eq(mcpClients.userId, input.userId)));
  } else {
    await db.insert(mcpClients).values({
      id,
      userId: input.userId,
      clientName,
      agentType,
      clientVersion,
      model,
      lastSeenAt: now,
      createdAt: now,
    }).onConflictDoUpdate({
      target: mcpClients.id,
      set: {
        agentType,
        ...(clientVersion !== null ? { clientVersion } : {}),
        ...(model !== null ? { model } : {}),
        lastSeenAt: now,
      },
    });
  }

  return {
    id,
    clientName,
    agentType,
    clientVersion,
    model,
    lastSeenAt: now,
    online: true,
  };
}

export async function listUserMcpClients(userId: string): Promise<McpClientSnapshot[]> {
  const now = Date.now();
  const rows = await db
    .select()
    .from(mcpClients)
    .where(eq(mcpClients.userId, userId))
    .orderBy(desc(mcpClients.lastSeenAt))
    .limit(20);

  return rows.map((row: typeof mcpClients.$inferSelect) => ({
    id: row.id,
    clientName: row.clientName,
    agentType: row.agentType,
    clientVersion: row.clientVersion ?? null,
    model: row.model ?? null,
    lastSeenAt: Number(row.lastSeenAt),
    online: now - Number(row.lastSeenAt) < MCP_ONLINE_WINDOW_MS,
  }));
}

export async function hasActiveMcpClient(userId: string): Promise<boolean> {
  const clients = await listUserMcpClients(userId);
  return clients.some((client) => client.online);
}

let lastPruneMs = 0;
export async function pruneOldMcpTasks(force = false): Promise<void> {
  const now = Date.now();
  if (!force && now - lastPruneMs < 15 * 60 * 1000) return;
  lastPruneMs = now;
  const cutoff = now - MCP_TASK_RETENTION_MS;
  await db
    .delete(mcpAiTasks)
    .where(
      and(
        inArray(mcpAiTasks.status, ['completed', 'failed', 'expired', 'cancelled']),
        lt(mcpAiTasks.updatedAt, cutoff),
      ),
    )
    .catch(() => {});
}

export async function expireStaleUserTasks(userId: string): Promise<void> {
  const now = Date.now();
  // Expire pending/claimed tasks past their absolute expiresAt.
  await db
    .update(mcpAiTasks)
    .set({
      status: 'expired',
      error: 'Task expired before completion.',
      updatedAt: now,
    })
    .where(
      and(
        eq(mcpAiTasks.userId, userId),
        inArray(mcpAiTasks.status, ['pending', 'claimed']),
        lt(mcpAiTasks.expiresAt, now),
      ),
    );

  // Release claimed tasks whose lease expired back to pending.
  await db
    .update(mcpAiTasks)
    .set({
      status: 'pending',
      claimedBy: null,
      claimedAt: null,
      leaseExpiresAt: null,
      updatedAt: now,
    })
    .where(
      and(
        eq(mcpAiTasks.userId, userId),
        eq(mcpAiTasks.status, 'claimed'),
        lt(mcpAiTasks.leaseExpiresAt, now),
      ),
    );
}

export async function getUserMcpTaskSummary(userId: string): Promise<{
  counts: Record<string, number>;
  recentTasks: Array<{
    id: string;
    taskType: string;
    status: string;
    claimedBy: string | null;
    modelUsed: string | null;
    error: string | null;
    createdAt: number;
    completedAt: number | null;
  }>;
}> {
  await expireStaleUserTasks(userId);
  const rows = await db
    .select({
      id: mcpAiTasks.id,
      taskType: mcpAiTasks.taskType,
      status: mcpAiTasks.status,
      claimedBy: mcpAiTasks.claimedBy,
      modelUsed: mcpAiTasks.modelUsed,
      error: mcpAiTasks.error,
      createdAt: mcpAiTasks.createdAt,
      completedAt: mcpAiTasks.completedAt,
    })
    .from(mcpAiTasks)
    .where(eq(mcpAiTasks.userId, userId))
    .orderBy(desc(mcpAiTasks.createdAt))
    .limit(200);

  const counts: Record<string, number> = {
    pending: 0,
    claimed: 0,
    completed: 0,
    failed: 0,
    expired: 0,
    cancelled: 0,
  };
  for (const row of rows) {
    counts[row.status] = (counts[row.status] || 0) + 1;
  }

  return {
    counts,
    recentTasks: rows.slice(0, 15).map((row: {
      id: string;
      taskType: string;
      status: string;
      claimedBy: string | null;
      modelUsed: string | null;
      error: string | null;
      createdAt: number;
      completedAt: number | null;
    }) => ({
      id: row.id,
      taskType: row.taskType,
      status: row.status,
      claimedBy: row.claimedBy ?? null,
      modelUsed: row.modelUsed ?? null,
      error: row.error ?? null,
      createdAt: Number(row.createdAt),
      completedAt: row.completedAt ? Number(row.completedAt) : null,
    })),
  };
}

export async function listPendingMcpTasks(userId: string, limit = 20): Promise<Array<{
  id: string;
  taskType: string;
  priority: number;
  responseMimeType: string;
  promptLength: number;
  hasSchema: boolean;
  hasAttachments: boolean;
  metadata: Record<string, unknown> | null;
  expiresAt: number;
  createdAt: number;
}>> {
  await expireStaleUserTasks(userId);
  const safeLimit = Math.min(50, Math.max(1, Math.round(limit)));
  const rows = await db
    .select()
    .from(mcpAiTasks)
    .where(and(eq(mcpAiTasks.userId, userId), eq(mcpAiTasks.status, 'pending')))
    .orderBy(desc(mcpAiTasks.priority), asc(mcpAiTasks.createdAt))
    .limit(safeLimit);

  return rows.map((row: typeof mcpAiTasks.$inferSelect) => ({
    id: row.id,
    taskType: row.taskType,
    priority: row.priority,
    responseMimeType: row.responseMimeType,
    promptLength: row.prompt.length,
    hasSchema: Boolean(row.responseSchemaJson),
    hasAttachments: Boolean(row.attachmentsJson),
    metadata: safeJsonParse<Record<string, unknown> | null>(row.metadataJson, null),
    expiresAt: Number(row.expiresAt),
    createdAt: Number(row.createdAt),
  }));
}

export async function cancelActiveUserMcpTasks(userId: string): Promise<number> {
  const now = Date.now();
  const rows = await db
    .select({ id: mcpAiTasks.id })
    .from(mcpAiTasks)
    .where(
      and(
        eq(mcpAiTasks.userId, userId),
        inArray(mcpAiTasks.status, ['pending', 'claimed']),
      ),
    );
  if (rows.length === 0) return 0;

  await db
    .update(mcpAiTasks)
    .set({
      status: 'cancelled',
      error: 'Cancelled by user.',
      updatedAt: now,
    })
    .where(
      and(
        eq(mcpAiTasks.userId, userId),
        inArray(mcpAiTasks.status, ['pending', 'claimed']),
      ),
    );

  const emitter = getEmitter();
  for (const row of rows) {
    emitter.emit(taskUpdateEventName(row.id));
  }
  return rows.length;
}

function validateAttachments(attachments?: McpTaskAttachment[]): McpTaskAttachment[] {
  if (!attachments || attachments.length === 0) return [];
  let totalBytes = 0;
  const accepted: McpTaskAttachment[] = [];
  for (const item of attachments) {
    if (!item || typeof item.data !== 'string' || !item.mimeType) continue;
    const approxBytes = Math.floor((item.data.length * 3) / 4);
    if (totalBytes + approxBytes > MCP_MAX_ATTACHMENTS_BYTES) {
      throw new McpTaskFallbackError(
        'mcp_task_failed',
        `Attachments exceed the ${MCP_MAX_ATTACHMENTS_BYTES} byte MCP limit.`,
      );
    }
    totalBytes += approxBytes;
    accepted.push({
      label: item.label || 'attachment',
      mimeType: item.mimeType,
      data: item.data,
    });
  }
  return accepted;
}

export async function enqueueMcpTask(opts: McpDispatchOptions & { expiresInMs: number }): Promise<string> {
  void pruneOldMcpTasks();
  const attachments = validateAttachments(opts.attachments);
  const now = Date.now();
  const taskId = `mcp_${randomUUID()}`;
  const metadata = {
    ...(opts.metadata || {}),
    ...(opts.preferredAgent ? { preferredAgent: opts.preferredAgent } : {}),
  };

  await db.insert(mcpAiTasks).values({
    id: taskId,
    userId: opts.userId,
    taskType: opts.taskType,
    status: 'pending',
    priority: opts.priority ?? 0,
    systemInstruction: opts.systemInstruction ?? null,
    prompt: opts.prompt,
    responseMimeType: opts.responseMimeType ?? 'text/plain',
    responseSchemaJson: opts.responseSchema !== undefined ? JSON.stringify(opts.responseSchema) : null,
    attachmentsJson: attachments.length > 0 ? JSON.stringify(attachments) : null,
    metadataJson: Object.keys(metadata).length > 0 ? JSON.stringify(metadata) : null,
    expiresAt: now + opts.expiresInMs,
    createdAt: now,
    updatedAt: now,
  });

  getEmitter().emit(enqueueEventName(opts.userId));
  return taskId;
}

function rowToClaimedTask(row: typeof mcpAiTasks.$inferSelect): McpClaimedTask {
  return {
    id: row.id,
    taskType: row.taskType,
    status: row.status as McpClaimedTask['status'],
    priority: row.priority,
    systemInstruction: row.systemInstruction ?? null,
    prompt: row.prompt,
    responseMimeType: row.responseMimeType,
    responseSchema: safeJsonParse<unknown | null>(row.responseSchemaJson, null),
    attachments: safeJsonParse<McpTaskAttachment[]>(row.attachmentsJson, []),
    metadata: safeJsonParse<Record<string, unknown> | null>(row.metadataJson, null),
    leaseExpiresAt: Number(row.leaseExpiresAt ?? 0),
    expiresAt: Number(row.expiresAt),
    createdAt: Number(row.createdAt),
  };
}

async function tryClaimOnce(input: {
  userId: string;
  clientName: string;
  taskId?: string;
  leaseMs: number;
}): Promise<McpClaimedTask | null> {
  await expireStaleUserTasks(input.userId);
  const candidates = input.taskId
    ? await db
        .select()
        .from(mcpAiTasks)
        .where(
          and(
            eq(mcpAiTasks.id, input.taskId),
            eq(mcpAiTasks.userId, input.userId),
            eq(mcpAiTasks.status, 'pending'),
          ),
        )
        .limit(1)
    : await db
        .select()
        .from(mcpAiTasks)
        .where(and(eq(mcpAiTasks.userId, input.userId), eq(mcpAiTasks.status, 'pending')))
        .orderBy(desc(mcpAiTasks.priority), asc(mcpAiTasks.createdAt))
        .limit(5);

  for (const candidate of candidates) {
    const now = Date.now();
    const leaseExpiresAt = Math.min(Number(candidate.expiresAt) + 15_000, now + input.leaseMs);
    const updated = await db
      .update(mcpAiTasks)
      .set({
        status: 'claimed',
        claimedBy: input.clientName,
        claimedAt: now,
        leaseExpiresAt,
        updatedAt: now,
      })
      .where(
        and(
          eq(mcpAiTasks.id, candidate.id),
          eq(mcpAiTasks.userId, input.userId),
          eq(mcpAiTasks.status, 'pending'),
        ),
      )
      .returning();

    if (updated.length > 0) {
      getEmitter().emit(taskUpdateEventName(candidate.id));
      return rowToClaimedTask(updated[0]);
    }
  }

  return null;
}

export async function claimNextMcpTask(input: {
  userId: string;
  clientName?: string | null;
  agentType?: string | null;
  clientVersion?: string | null;
  model?: string | null;
  taskId?: string;
  waitSeconds?: number;
  leaseSeconds?: number;
  signal?: AbortSignal;
}): Promise<McpClaimedTask | null> {
  const clientName = sanitizeClientName(input.clientName);
  await recordMcpClientHeartbeat({
    userId: input.userId,
    clientName,
    agentType: input.agentType,
    clientVersion: input.clientVersion,
    model: input.model,
  });

  const waitSec = Math.min(MCP_MAX_WAIT_SECONDS, Math.max(0, Number(input.waitSeconds ?? 0) || 0));
  const leaseSec = Math.min(900, Math.max(30, Number(input.leaseSeconds ?? MCP_DEFAULT_LEASE_SECONDS) || MCP_DEFAULT_LEASE_SECONDS));
  const deadline = Date.now() + waitSec * 1000;

  while (true) {
    const claimed = await tryClaimOnce({
      userId: input.userId,
      clientName,
      taskId: input.taskId,
      leaseMs: leaseSec * 1000,
    });
    if (claimed) return claimed;

    const remaining = deadline - Date.now();
    if (remaining <= 0 || input.signal?.aborted) return null;
    await sleepWithWake(enqueueEventName(input.userId), Math.min(remaining, 500), input.signal);
  }
}

export async function submitMcpTaskResult(input: {
  userId: string;
  taskId: string;
  resultText: string;
  modelUsed?: string | null;
  clientName?: string | null;
  agentType?: string | null;
}): Promise<{ ok: true; taskId: string; status: 'completed' } | { ok: false; error: string }> {
  const clientName = sanitizeClientName(input.clientName);
  await recordMcpClientHeartbeat({
    userId: input.userId,
    clientName,
    agentType: input.agentType,
    model: input.modelUsed,
  });

  const [task] = await db
    .select()
    .from(mcpAiTasks)
    .where(and(eq(mcpAiTasks.id, input.taskId), eq(mcpAiTasks.userId, input.userId)))
    .limit(1);

  if (!task) {
    return { ok: false, error: `Task ${input.taskId} was not found for this user.` };
  }
  if (task.status !== 'claimed' && task.status !== 'pending') {
    return { ok: false, error: `Task ${input.taskId} is already ${task.status}.` };
  }

  let finalText = typeof input.resultText === 'string' ? input.resultText : String(input.resultText ?? '');
  if (task.responseMimeType === 'application/json') {
    const validated = normalizeMcpJsonResult(finalText);
    if (!validated.ok) {
      return { ok: false, error: validated.error };
    }
    finalText = validated.text;
  }

  const now = Date.now();
  await db
    .update(mcpAiTasks)
    .set({
      status: 'completed',
      resultText: finalText,
      modelUsed: input.modelUsed ? String(input.modelUsed).trim().slice(0, 120) : (task.claimedBy || clientName),
      claimedBy: task.claimedBy || clientName,
      updatedAt: now,
      completedAt: now,
    })
    .where(and(eq(mcpAiTasks.id, task.id), eq(mcpAiTasks.userId, input.userId)));

  getEmitter().emit(taskUpdateEventName(task.id));
  return { ok: true, taskId: task.id, status: 'completed' };
}

export async function failMcpTask(input: {
  userId: string;
  taskId: string;
  reason: string;
  clientName?: string | null;
  agentType?: string | null;
}): Promise<{ ok: true; taskId: string; status: 'failed' } | { ok: false; error: string }> {
  const clientName = sanitizeClientName(input.clientName);
  await recordMcpClientHeartbeat({
    userId: input.userId,
    clientName,
    agentType: input.agentType,
  });

  const [task] = await db
    .select({ id: mcpAiTasks.id, status: mcpAiTasks.status })
    .from(mcpAiTasks)
    .where(and(eq(mcpAiTasks.id, input.taskId), eq(mcpAiTasks.userId, input.userId)))
    .limit(1);

  if (!task) {
    return { ok: false, error: `Task ${input.taskId} was not found for this user.` };
  }
  if (task.status !== 'claimed' && task.status !== 'pending') {
    return { ok: false, error: `Task ${input.taskId} is already ${task.status}.` };
  }

  const now = Date.now();
  await db
    .update(mcpAiTasks)
    .set({
      status: 'failed',
      error: String(input.reason || 'Agent reported task failure.').slice(0, 1000),
      claimedBy: clientName,
      updatedAt: now,
    })
    .where(and(eq(mcpAiTasks.id, task.id), eq(mcpAiTasks.userId, input.userId)));

  getEmitter().emit(taskUpdateEventName(task.id));
  return { ok: true, taskId: task.id, status: 'failed' };
}

export async function dispatchMcpTextTask(opts: McpDispatchOptions): Promise<McpDispatchResult> {
  const startedAt = Date.now();
  if (opts.signal?.aborted) {
    throw new McpTaskFallbackError('mcp_aborted', 'MCP task was cancelled before enqueue.');
  }

  const requestedClaimMs = clampMcpClaimTimeoutSec(opts.claimTimeoutSec) * 1000;
  const executionTimeoutMs = clampMcpExecutionTimeoutSec(opts.executionTimeoutSec) * 1000;
  const online = await hasActiveMcpClient(opts.userId);

  const effectiveClaimMs = opts.hasApiFallback && !online
    ? Math.min(requestedClaimMs, MCP_OFFLINE_FAST_FAILOVER_MS)
    : requestedClaimMs;

  const expiresInMs = effectiveClaimMs + executionTimeoutMs;
  const taskId = await enqueueMcpTask({ ...opts, expiresInMs });

  const claimDeadline = startedAt + effectiveClaimMs;
  let claimed = false;

  try {
    while (true) {
      if (opts.signal?.aborted) {
        await db
          .update(mcpAiTasks)
          .set({ status: 'cancelled', error: 'Caller aborted request.', updatedAt: Date.now() })
          .where(and(eq(mcpAiTasks.id, taskId), eq(mcpAiTasks.userId, opts.userId)));
        throw new McpTaskFallbackError('mcp_aborted', 'MCP task aborted.', taskId);
      }

      const [row] = await db
        .select({
          status: mcpAiTasks.status,
          resultText: mcpAiTasks.resultText,
          modelUsed: mcpAiTasks.modelUsed,
          claimedBy: mcpAiTasks.claimedBy,
          error: mcpAiTasks.error,
        })
        .from(mcpAiTasks)
        .where(and(eq(mcpAiTasks.id, taskId), eq(mcpAiTasks.userId, opts.userId)))
        .limit(1);

      if (!row) {
        throw new McpTaskFallbackError('mcp_task_failed', 'MCP task record disappeared.', taskId);
      }

      if (row.status === 'completed') {
        return {
          taskId,
          text: row.resultText ?? '',
          modelUsed: row.modelUsed || row.claimedBy || 'mcp-agent',
          claimedBy: row.claimedBy || 'mcp-agent',
          latencyMs: Date.now() - startedAt,
        };
      }

      if (row.status === 'failed') {
        throw new McpTaskFallbackError(
          'mcp_task_failed',
          row.error || 'Connected MCP agent reported a failure.',
          taskId,
        );
      }

      if (row.status === 'cancelled') {
        throw new McpTaskFallbackError('mcp_aborted', row.error || 'MCP task cancelled.', taskId);
      }

      if (row.status === 'expired') {
        throw new McpTaskFallbackError('mcp_execution_timeout', row.error || 'MCP task expired.', taskId);
      }

      const now = Date.now();
      if (row.status === 'claimed') {
        claimed = true;
      }

      if (!claimed && now >= claimDeadline) {
        await db
          .update(mcpAiTasks)
          .set({
            status: 'expired',
            error: online
              ? 'No connected MCP agent claimed the task before the claim timeout.'
              : 'No MCP agent is currently online.',
            updatedAt: now,
          })
          .where(and(eq(mcpAiTasks.id, taskId), eq(mcpAiTasks.userId, opts.userId)));
        throw new McpTaskFallbackError(
          online ? 'mcp_claim_timeout' : 'mcp_offline',
          online
            ? `No MCP agent claimed task ${taskId} within ${Math.round(effectiveClaimMs / 1000)}s.`
            : 'No Codex/Antigravity MCP client is currently online for this account.',
          taskId,
        );
      }

      const executionDeadline = startedAt + expiresInMs;
      if (now >= executionDeadline) {
        await db
          .update(mcpAiTasks)
          .set({
            status: 'expired',
            error: 'Connected MCP agent did not finish before the execution timeout.',
            updatedAt: now,
          })
          .where(and(eq(mcpAiTasks.id, taskId), eq(mcpAiTasks.userId, opts.userId)));
        throw new McpTaskFallbackError(
          'mcp_execution_timeout',
          `MCP task ${taskId} timed out waiting for completion.`,
          taskId,
        );
      }

      const targetDeadline = claimed ? executionDeadline : claimDeadline;
      await sleepWithWake(
        taskUpdateEventName(taskId),
        Math.min(Math.max(50, targetDeadline - now), 500),
        opts.signal,
      );
    }
  } catch (error) {
    if (error instanceof McpTaskFallbackError) throw error;
    throw new McpTaskFallbackError(
      'mcp_task_failed',
      error instanceof Error ? error.message : String(error),
      taskId,
    );
  }
}
