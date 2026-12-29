import type { NextRequest } from 'next/server';
import { tryGetOrigin } from '@/lib/shared/urls';

/**
 * Reject cross-origin browser requests (prevents DNS rebinding / CSRF against
 * local or LAN deployments). Non-browser CLI/MCP clients omit Origin and pass.
 */
export function isAllowedMcpOrigin(request: Pick<NextRequest, 'headers'>): boolean {
  const originHeader = request.headers.get('origin');
  if (!originHeader) return true;
  const requestOrigin = tryGetOrigin(originHeader);
  if (!requestOrigin) return false;

  const allowed = new Set<string>();
  const baseOrigin = tryGetOrigin(process.env.BASE_URL);
  if (baseOrigin) allowed.add(baseOrigin);

  for (const entry of (process.env.AUTH_TRUSTED_ORIGINS || '').split(',')) {
    const parsed = tryGetOrigin(entry.trim());
    if (parsed) allowed.add(parsed);
  }

  const host = (request.headers.get('x-forwarded-host') || request.headers.get('host') || '').trim();
  const proto = (request.headers.get('x-forwarded-proto') || '').trim().split(',')[0].trim();
  if (host) {
    const httpsOrigin = tryGetOrigin(`https://${host}`);
    const httpOrigin = tryGetOrigin(`http://${host}`);
    if (proto === 'https' && httpsOrigin) allowed.add(httpsOrigin);
    else if (proto === 'http' && httpOrigin) allowed.add(httpOrigin);
    else {
      if (httpsOrigin) allowed.add(httpsOrigin);
      if (httpOrigin) allowed.add(httpOrigin);
    }
  }

  return allowed.has(requestOrigin);
}
