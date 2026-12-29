import fs from 'node:fs/promises';
import path from 'node:path';
import { NextResponse } from 'next/server';
import { errorResponse } from '@/lib/server/errors/next-response';
import { serverLogger } from '@/lib/server/logger';

export const dynamic = 'force-dynamic';

export async function GET() {
  try {
    const bridgePath = path.join(process.cwd(), 'scripts', 'narratum-mcp-bridge.mjs');
    const source = await fs.readFile(bridgePath, 'utf8');
    return new NextResponse(source, {
      status: 200,
      headers: {
        'Content-Type': 'text/javascript; charset=utf-8',
        'Content-Disposition': 'inline; filename="narratum-mcp-bridge.mjs"',
        'Cache-Control': 'no-store',
      },
    });
  } catch (error) {
    return errorResponse(error, {
      logger: serverLogger,
      event: 'mcp.bridge.download.failed',
      msg: 'Failed to serve narratum-mcp-bridge.mjs',
    });
  }
}
