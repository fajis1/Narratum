import {
  claimNextMcpTask,
  failMcpTask,
  getUserMcpTaskSummary,
  listPendingMcpTasks,
  listUserMcpClients,
  recordMcpClientHeartbeat,
  submitMcpTaskResult,
} from './queue';
import { MCP_LIBRARY_TOOLS, MCP_LIBRARY_TOOL_NAMES, handleMcpLibraryToolCall } from './library-tools';

export const SUPPORTED_MCP_PROTOCOL_VERSIONS = ['2025-03-26', '2024-11-05'] as const;

export interface McpAuthContext {
  userId: string;
  keyName: string;
  defaultClientName?: string;
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export const MCP_QUEUE_TOOLS = [
  {
    name: 'narratum_status',
    description: 'Check connected MCP agents, pending task counts, and recent tasks for this Narratum user account.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'narratum_heartbeat',
    description: 'Register or refresh this Codex/Antigravity client as online so Narratum routes text-AI tasks here instead of immediately falling back to Gemini API.',
    inputSchema: {
      type: 'object',
      properties: {
        clientName: { type: 'string', description: 'Unique name for this agent session/device (e.g. laptop-codex).' },
        agentType: { type: 'string', enum: ['codex', 'antigravity', 'mcp'], description: 'Agent runtime type.' },
        clientVersion: { type: 'string', description: 'Optional client version string.' },
        model: { type: 'string', description: 'Optional model currently used by this client.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'narratum_list_pending_tasks',
    description: 'List pending Narratum text-AI tasks queued for this user account.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Maximum tasks to return (1-50, default 20).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'narratum_claim_next_task',
    description: 'Claim the next pending Narratum text-AI task (optionally long-polling up to 25 seconds). Returns full systemInstruction, prompt, expected responseMimeType/responseSchema, and any image attachments.',
    inputSchema: {
      type: 'object',
      properties: {
        clientName: { type: 'string', description: 'Client identifier claiming the task.' },
        agentType: { type: 'string', enum: ['codex', 'antigravity', 'mcp'] },
        clientVersion: { type: 'string' },
        model: { type: 'string' },
        taskId: { type: 'string', description: 'Optional specific pending task ID to claim.' },
        waitSeconds: { type: 'number', description: 'Long-poll duration in seconds (0-25).' },
        leaseSeconds: { type: 'number', description: 'Claim lease duration in seconds (30-900, default 180).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'narratum_submit_task_result',
    description: 'Submit the completed output for a claimed Narratum text-AI task. For JSON tasks, submit valid JSON only.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: 'ID of the claimed task.' },
        resultText: { type: 'string', description: 'Exact model output text (or JSON string for application/json tasks).' },
        modelUsed: { type: 'string', description: 'Model identifier that generated the result.' },
        clientName: { type: 'string' },
        agentType: { type: 'string', enum: ['codex', 'antigravity', 'mcp'] },
      },
      required: ['taskId', 'resultText'],
      additionalProperties: false,
    },
  },
  {
    name: 'narratum_fail_task',
    description: 'Report that this agent cannot complete a claimed task so Narratum immediately falls back to the user API key (if enabled).',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: 'ID of the claimed task.' },
        reason: { type: 'string', description: 'Brief failure reason.' },
        clientName: { type: 'string' },
        agentType: { type: 'string', enum: ['codex', 'antigravity', 'mcp'] },
      },
      required: ['taskId', 'reason'],
      additionalProperties: false,
    },
  },
] as const;

export const MCP_TOOLS = [...MCP_QUEUE_TOOLS, ...MCP_LIBRARY_TOOLS] as const;

export const MCP_PROMPTS = [
  {
    name: 'process_narratum_queue',
    description: 'Claim and process pending Narratum text cleanup, scanning, pronunciation, and Drama Director tasks in a loop.',
    arguments: [
      {
        name: 'clientName',
        description: 'Name to report when claiming tasks (e.g. my-codex or my-antigravity).',
        required: false,
      },
      {
        name: 'agentType',
        description: 'codex or antigravity',
        required: false,
      },
    ],
  },
] as const;

function textContent(text: string) {
  return { type: 'text' as const, text };
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

async function handleToolCall(
  name: string,
  args: Record<string, unknown>,
  ctx: McpAuthContext,
) {
  const defaultClient = ctx.defaultClientName || ctx.keyName || 'mcp-client';

  if (name === 'narratum_status') {
    const [clients, summary] = await Promise.all([
      listUserMcpClients(ctx.userId),
      getUserMcpTaskSummary(ctx.userId),
    ]);
    return {
      content: [textContent(JSON.stringify({ ok: true, clients, ...summary }, null, 2))],
    };
  }

  if (name === 'narratum_heartbeat') {
    const client = await recordMcpClientHeartbeat({
      userId: ctx.userId,
      clientName: asString(args.clientName) || defaultClient,
      agentType: asString(args.agentType) || 'mcp',
      clientVersion: asString(args.clientVersion),
      model: asString(args.model),
    });
    return {
      content: [textContent(JSON.stringify({ ok: true, client }, null, 2))],
    };
  }

  if (name === 'narratum_list_pending_tasks') {
    const tasks = await listPendingMcpTasks(ctx.userId, Number(args.limit ?? 20));
    return {
      content: [textContent(JSON.stringify({ ok: true, tasks }, null, 2))],
    };
  }

  if (name === 'narratum_claim_next_task') {
    const task = await claimNextMcpTask({
      userId: ctx.userId,
      clientName: asString(args.clientName) || defaultClient,
      agentType: asString(args.agentType) || 'mcp',
      clientVersion: asString(args.clientVersion),
      model: asString(args.model),
      taskId: asString(args.taskId),
      waitSeconds: args.waitSeconds !== undefined ? Number(args.waitSeconds) : 0,
      leaseSeconds: args.leaseSeconds !== undefined ? Number(args.leaseSeconds) : undefined,
    });
    if (!task) {
      return {
        content: [textContent(JSON.stringify({ ok: true, task: null }))],
      };
    }

    const payload = {
      ok: true,
      task: {
        id: task.id,
        taskType: task.taskType,
        priority: task.priority,
        systemInstruction: task.systemInstruction,
        prompt: task.prompt,
        responseMimeType: task.responseMimeType,
        responseSchema: task.responseSchema,
        attachmentLabels: task.attachments.map((item) => item.label),
        metadata: task.metadata,
        leaseExpiresAt: task.leaseExpiresAt,
        expiresAt: task.expiresAt,
      },
    };

    const content: Array<
      | { type: 'text'; text: string }
      | { type: 'image'; data: string; mimeType: string }
    > = [textContent(JSON.stringify(payload))];

    for (const attachment of task.attachments) {
      if (attachment.mimeType.startsWith('image/')) {
        content.push({
          type: 'image',
          data: attachment.data,
          mimeType: attachment.mimeType,
        });
      }
    }

    return { content };
  }

  if (name === 'narratum_submit_task_result') {
    const taskId = asString(args.taskId);
    if (!taskId || typeof args.resultText !== 'string') {
      return {
        isError: true,
        content: [textContent('Both taskId and resultText (string) are required.')],
      };
    }
    const res = await submitMcpTaskResult({
      userId: ctx.userId,
      taskId,
      resultText: args.resultText,
      modelUsed: asString(args.modelUsed),
      clientName: asString(args.clientName) || defaultClient,
      agentType: asString(args.agentType) || 'mcp',
    });
    if (!res.ok) {
      return {
        isError: true,
        content: [textContent(res.error)],
      };
    }
    return {
      content: [textContent(JSON.stringify(res))],
    };
  }

  if (name === 'narratum_fail_task') {
    const taskId = asString(args.taskId);
    const reason = asString(args.reason) || 'Agent reported failure.';
    if (!taskId) {
      return {
        isError: true,
        content: [textContent('taskId is required.')],
      };
    }
    const res = await failMcpTask({
      userId: ctx.userId,
      taskId,
      reason,
      clientName: asString(args.clientName) || defaultClient,
      agentType: asString(args.agentType) || 'mcp',
    });
    if (!res.ok) {
      return {
        isError: true,
        content: [textContent(res.error)],
      };
    }
    return {
      content: [textContent(JSON.stringify(res))],
    };
  }

  if (MCP_LIBRARY_TOOL_NAMES.has(name)) {
    return await handleMcpLibraryToolCall(name, args, ctx);
  }

  return {
    isError: true,
    content: [textContent(`Unknown tool: ${name}`)],
  };
}

async function handleSingleMessage(
  msg: JsonRpcRequest,
  ctx: McpAuthContext,
): Promise<JsonRpcResponse | null> {
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return {
      jsonrpc: '2.0',
      id: msg?.id ?? null,
      error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request.' },
    };
  }

  const isNotification = msg.id === undefined || msg.id === null;
  const params = (msg.params && typeof msg.params === 'object') ? msg.params : {};

  if (msg.method === 'notifications/initialized' || msg.method === 'notifications/cancelled') {
    return null;
  }

  if (msg.method === 'initialize') {
    const requestedVersion = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
    const protocolVersion = SUPPORTED_MCP_PROTOCOL_VERSIONS.includes(
      requestedVersion as (typeof SUPPORTED_MCP_PROTOCOL_VERSIONS)[number],
    )
      ? requestedVersion
      : SUPPORTED_MCP_PROTOCOL_VERSIONS[0];

    const clientInfo = (params.clientInfo && typeof params.clientInfo === 'object')
      ? params.clientInfo as Record<string, unknown>
      : {};
    await recordMcpClientHeartbeat({
      userId: ctx.userId,
      clientName: asString(clientInfo.name) || ctx.defaultClientName || ctx.keyName,
      agentType: asString(clientInfo.name) || 'mcp',
      clientVersion: asString(clientInfo.version),
    }).catch(() => {});

    return {
      jsonrpc: '2.0',
      id: msg.id ?? null,
      result: {
        protocolVersion,
        capabilities: {
          tools: { listChanged: false },
          prompts: { listChanged: false },
        },
        serverInfo: {
          name: 'narratum-mcp',
          version: '1.0.0',
        },
        instructions:
          'This MCP server provides two capabilities for the authenticated Narratum user: (1) text-AI worker queue tools (narratum_claim_next_task, narratum_submit_task_result, narratum_fail_task) for audiobook cleanup, scanning, pronunciation repair, and Drama Director planning; and (2) library/reading/audiobook tools (list/get/create/import-url/rename/delete documents, reading progress, audiobooks, chapter text, job control, redacted profiles). Audio synthesis (gemini-3.8-flash-tts) remains server-side on the user Gemini API key.',
      },
    };
  }

  if (msg.method === 'ping') {
    return { jsonrpc: '2.0', id: msg.id ?? null, result: {} };
  }

  if (msg.method === 'tools/list') {
    return { jsonrpc: '2.0', id: msg.id ?? null, result: { tools: MCP_TOOLS } };
  }

  if (msg.method === 'tools/call') {
    const toolName = typeof params.name === 'string' ? params.name : '';
    const toolArgs = (params.arguments && typeof params.arguments === 'object')
      ? params.arguments as Record<string, unknown>
      : {};
    const result = await handleToolCall(toolName, toolArgs, ctx);
    if (isNotification) return null;
    return { jsonrpc: '2.0', id: msg.id ?? null, result };
  }

  if (msg.method === 'prompts/list') {
    return { jsonrpc: '2.0', id: msg.id ?? null, result: { prompts: MCP_PROMPTS } };
  }

  if (msg.method === 'prompts/get') {
    const promptName = typeof params.name === 'string' ? params.name : '';
    const promptArgs = (params.arguments && typeof params.arguments === 'object')
      ? params.arguments as Record<string, unknown>
      : {};
    if (promptName !== 'process_narratum_queue') {
      return {
        jsonrpc: '2.0',
        id: msg.id ?? null,
        error: { code: -32602, message: `Unknown prompt: ${promptName}` },
      };
    }
    const clientName = asString(promptArgs.clientName) || ctx.keyName || 'chat-agent';
    const agentType = asString(promptArgs.agentType) || 'mcp';
    return {
      jsonrpc: '2.0',
      id: msg.id ?? null,
      result: {
        description: 'Process pending Narratum text-AI tasks.',
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: [
                `Act as the text-AI worker for this Narratum account using clientName="${clientName}" and agentType="${agentType}".`,
                '1. Call narratum_claim_next_task with waitSeconds=20.',
                '2. If task is null, keep checking briefly or report that the queue is idle.',
                '3. When you receive a task, strictly follow its systemInstruction and prompt. If responseMimeType is "application/json", produce ONLY valid raw JSON matching responseSchema (no markdown fences or commentary).',
                '4. Call narratum_submit_task_result with the exact taskId and resultText. If you cannot complete it, call narratum_fail_task with a short reason.',
                '5. Loop to claim the next task until told to stop.',
              ].join('\n'),
            },
          },
        ],
      },
    };
  }

  if (isNotification) return null;
  return {
    jsonrpc: '2.0',
    id: msg.id ?? null,
    error: { code: -32601, message: `Method not found: ${msg.method}` },
  };
}

export async function handleMcpJsonRpc(
  body: unknown,
  ctx: McpAuthContext,
): Promise<{ status: 200 | 202; body: JsonRpcResponse | JsonRpcResponse[] | null }> {
  if (Array.isArray(body)) {
    const responses: JsonRpcResponse[] = [];
    for (const item of body) {
      const res = await handleSingleMessage(item as JsonRpcRequest, ctx);
      if (res) responses.push(res);
    }
    if (responses.length === 0) return { status: 202, body: null };
    return { status: 200, body: responses };
  }

  const res = await handleSingleMessage(body as JsonRpcRequest, ctx);
  if (!res) return { status: 202, body: null };
  return { status: 200, body: res };
}
