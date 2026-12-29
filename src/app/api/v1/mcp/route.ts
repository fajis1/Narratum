import { NextRequest, NextResponse } from 'next/server';
import { authenticateUserApiKey } from '@/lib/server/auth/api-key';
import { handleMcpJsonRpc } from '@/lib/server/mcp/protocol';
import { errorResponse } from '@/lib/server/errors/next-response';
import { serverLogger } from '@/lib/server/logger';
import { isAllowedMcpOrigin } from '@/lib/server/mcp/origin';

export const dynamic = 'force-dynamic';

function forbiddenOriginResponse() {
  return NextResponse.json(
    {
      jsonrpc: '2.0',
      id: null,
      error: { code: -32003, message: 'Forbidden cross-origin MCP request.' },
    },
    { status: 403, headers: { 'Cache-Control': 'no-store' } },
  );
}

export async function POST(request: NextRequest) {
  try {
    if (!isAllowedMcpOrigin(request)) {
      return forbiddenOriginResponse();
    }

    const auth = await authenticateUserApiKey(request);
    if (!auth.ok) {
      return NextResponse.json(
        {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32001, message: auth.error },
        },
        {
          status: auth.status,
          headers: { 'Cache-Control': 'no-store' },
        },
      );
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json(
        {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error: expected valid JSON body.' },
        },
        { status: 400, headers: { 'Cache-Control': 'no-store' } },
      );
    }

    const clientHeader = request.headers.get('x-narratum-client-name')?.trim() || undefined;
    const outcome = await handleMcpJsonRpc(body, {
      userId: auth.userId,
      keyName: auth.keyName,
      defaultClientName: clientHeader,
    });

    if (outcome.status === 202) {
      return new NextResponse(null, {
        status: 202,
        headers: { 'Cache-Control': 'no-store' },
      });
    }

    return NextResponse.json(outcome.body, {
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (error) {
    return errorResponse(error, {
      logger: serverLogger,
      event: 'mcp.http.post.failed',
      msg: 'Failed to handle MCP Streamable HTTP request',
    });
  }
}

export async function GET() {
  return new NextResponse('Method Not Allowed. Use POST for MCP Streamable HTTP requests.', {
    status: 405,
    headers: {
      Allow: 'POST, DELETE',
      'Cache-Control': 'no-store',
    },
  });
}

export async function DELETE(request: NextRequest) {
  if (!isAllowedMcpOrigin(request)) {
    return forbiddenOriginResponse();
  }
  return new NextResponse(null, {
    status: 204,
    headers: { 'Cache-Control': 'no-store' },
  });
}
