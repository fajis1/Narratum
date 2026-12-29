import crypto from 'node:crypto';
import type { NextRequest } from 'next/server';
import { eq } from 'drizzle-orm';
import { db } from '@/db';
import { userApiKeys } from '@/db/schema';

export type ApiKeyAuthSuccess = {
  ok: true;
  userId: string;
  apiKeyRecordId: string | null;
  keyName: string;
  keyLast4: string | null;
};

export type ApiKeyAuthFailure = {
  ok: false;
  status: 401;
  error: string;
};

export type ApiKeyAuthResult = ApiKeyAuthSuccess | ApiKeyAuthFailure;

export function extractBearerToken(authorizationHeader: string | null): string | null {
  if (!authorizationHeader) return null;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(authorizationHeader);
  return match ? match[1] : null;
}

export function hashApiKey(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

export async function authenticateUserApiKey(
  req: NextRequest | Request,
): Promise<ApiKeyAuthResult> {
  const token = extractBearerToken(req.headers.get('authorization'));
  if (!token) {
    return {
      ok: false,
      status: 401,
      error: 'Missing or invalid Authorization header. Expected Bearer token.',
    };
  }

  const tokenHash = hashApiKey(token);
  const [keyRecord] = await db
    .select({
      id: userApiKeys.id,
      userId: userApiKeys.userId,
      name: userApiKeys.name,
      keyLast4: userApiKeys.keyLast4,
      expiresAt: userApiKeys.expiresAt,
    })
    .from(userApiKeys)
    .where(eq(userApiKeys.keyHash, tokenHash))
    .limit(1);

  if (keyRecord) {
    if (keyRecord.expiresAt && Number(keyRecord.expiresAt) < Date.now()) {
      return {
        ok: false,
        status: 401,
        error: 'API key has expired.',
      };
    }

    const now = Date.now();
    // Non-blocking touch so hot MCP polling never delays responses.
    void db
      .update(userApiKeys)
      .set({ lastUsedAt: now })
      .where(eq(userApiKeys.id, keyRecord.id))
      .catch(() => {});

    return {
      ok: true,
      userId: keyRecord.userId,
      apiKeyRecordId: keyRecord.id,
      keyName: keyRecord.name,
      keyLast4: keyRecord.keyLast4,
    };
  }

  if (process.env.OPENREADER_API_KEY && token === process.env.OPENREADER_API_KEY) {
    return {
      ok: true,
      userId: 'system_admin',
      apiKeyRecordId: null,
      keyName: 'OPENREADER_API_KEY',
      keyLast4: null,
    };
  }

  return {
    ok: false,
    status: 401,
    error: 'Invalid API key.',
  };
}
