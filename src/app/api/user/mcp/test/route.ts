import { NextRequest, NextResponse } from 'next/server';
import { requireAuthContext } from '@/lib/server/auth/auth';
import { errorResponse } from '@/lib/server/errors/next-response';
import { serverLogger } from '@/lib/server/logger';
import { dispatchMcpTextTask } from '@/lib/server/mcp/queue';
import { McpTaskFallbackError } from '@/lib/server/mcp/types';

export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest) {
  try {
    const ctxOrRes = await requireAuthContext(request);
    if (ctxOrRes instanceof Response) return ctxOrRes;
    if (!ctxOrRes.userId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    try {
      const result = await dispatchMcpTextTask({
        userId: ctxOrRes.userId,
        taskType: 'mcp_ping_test',
        prompt: 'Reply with exactly: OK',
        responseMimeType: 'text/plain',
        claimTimeoutSec: 25,
        executionTimeoutSec: 45,
        hasApiFallback: false,
        signal: request.signal,
      });

      return NextResponse.json({
        ok: true,
        taskId: result.taskId,
        claimedBy: result.claimedBy,
        modelUsed: result.modelUsed,
        latencyMs: result.latencyMs,
        reply: result.text.trim().slice(0, 200),
      });
    } catch (error) {
      if (error instanceof McpTaskFallbackError) {
        return NextResponse.json(
          {
            ok: false,
            code: error.code,
            message: error.message,
          },
          { status: 200 },
        );
      }
      throw error;
    }
  } catch (error) {
    return errorResponse(error, {
      logger: serverLogger,
      event: 'mcp.test.post.failed',
      msg: 'Failed to run MCP connection test',
    });
  }
}
