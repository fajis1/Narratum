import { NextRequest, NextResponse } from 'next/server';
import { eq } from 'drizzle-orm';
import { db } from '@/db';
import { userApiKeys } from '@/db/schema';
import { requireAuthContext } from '@/lib/server/auth/auth';
import { errorResponse } from '@/lib/server/errors/next-response';
import { serverLogger } from '@/lib/server/logger';
import {
  cancelActiveUserMcpTasks,
  getUserMcpTaskSummary,
  listUserMcpClients,
} from '@/lib/server/mcp/queue';
import {
  readMcpSetupPromptStateForUser,
  saveMcpSetupPromptDismissedForUser,
} from '@/lib/server/smart-audio-profiles';

export const dynamic = 'force-dynamic';

function buildOrigin(request: NextRequest): string {
  const configured = process.env.BASE_URL?.trim();
  if (configured) return configured.replace(/\/+$/u, '');
  const proto = request.headers.get('x-forwarded-proto') || 'http';
  const host = request.headers.get('x-forwarded-host') || request.headers.get('host') || 'localhost:3003';
  return `${proto}://${host}`;
}

export async function GET(request: NextRequest) {
  try {
    const ctxOrRes = await requireAuthContext(request);
    if (ctxOrRes instanceof Response) return ctxOrRes;
    if (!ctxOrRes.userId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const userId = ctxOrRes.userId;

    const [clients, summary, keys, promptState] = await Promise.all([
      listUserMcpClients(userId),
      getUserMcpTaskSummary(userId),
      db.select({ id: userApiKeys.id }).from(userApiKeys).where(eq(userApiKeys.userId, userId)).limit(1),
      readMcpSetupPromptStateForUser(userId),
    ]);

    const origin = buildOrigin(request);
    return NextResponse.json({
      endpointUrl: `${origin}/api/v1/mcp`,
      bridgeUrl: `${origin}/api/v1/mcp/bridge.mjs`,
      hasApiKey: keys.length > 0,
      online: clients.some((client) => client.online),
      setupPromptDismissedAt: promptState.dismissedAt,
      setupPromptAvailable: promptState.dismissedAt === null && clients.length === 0,
      clients,
      taskCounts: summary.counts,
      recentTasks: summary.recentTasks,
    });
  } catch (error) {
    return errorResponse(error, {
      logger: serverLogger,
      event: 'mcp.status.get.failed',
      msg: 'Failed to load MCP connection status',
    });
  }
}

export async function POST(request: NextRequest) {
  try {
    const ctxOrRes = await requireAuthContext(request);
    if (ctxOrRes instanceof Response) return ctxOrRes;
    if (!ctxOrRes.userId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const body = await request.json().catch(() => null) as { action?: unknown } | null;
    if (!body || body.action !== 'dismiss') {
      return NextResponse.json({ error: 'Invalid action' }, { status: 400 });
    }

    const state = await saveMcpSetupPromptDismissedForUser(ctxOrRes.userId);
    return NextResponse.json({
      ok: true,
      setupPromptDismissedAt: state.dismissedAt,
      setupPromptAvailable: false,
    });
  } catch (error) {
    return errorResponse(error, {
      logger: serverLogger,
      event: 'mcp.status.post.failed',
      msg: 'Failed to update MCP setup prompt state',
    });
  }
}

export async function DELETE(request: NextRequest) {
  try {
    const ctxOrRes = await requireAuthContext(request);
    if (ctxOrRes instanceof Response) return ctxOrRes;
    if (!ctxOrRes.userId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const cancelled = await cancelActiveUserMcpTasks(ctxOrRes.userId);
    return NextResponse.json({ ok: true, cancelled });
  } catch (error) {
    return errorResponse(error, {
      logger: serverLogger,
      event: 'mcp.status.cancel.failed',
      msg: 'Failed to cancel active MCP tasks',
    });
  }
}
