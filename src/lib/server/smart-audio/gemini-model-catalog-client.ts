import {
  deduplicateAndSortGeminiModels,
  normalizeWireGeminiModel,
  type GeminiModelCatalogEntry,
} from '@/lib/shared/gemini-model-catalog';

export const GEMINI_MODEL_CATALOG_ENDPOINT =
  'https://generativelanguage.googleapis.com/v1beta/models';
export const GEMINI_MODEL_CATALOG_PAGE_SIZE = 100;
export const GEMINI_MODEL_CATALOG_MAX_PAGES = 10;
const REQUEST_TIMEOUT_MS = 15_000;

export interface GeminiModelCatalogFetchOptions {
  apiKey: string;
  maxPages?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

export interface GeminiModelCatalogFetchResult {
  models: GeminiModelCatalogEntry[];
  fetchedAt: number;
  pageCount: number;
}

interface GeminiModelCatalogWireResponse {
  models?: unknown;
  nextPageToken?: unknown;
}

interface GeminiApiErrorPayload {
  error?: {
    message?: unknown;
    status?: unknown;
    code?: unknown;
  };
}

export class GeminiModelCatalogInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GeminiModelCatalogInputError';
  }
}

export class GeminiModelCatalogApiError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
    public readonly detail: string,
    public readonly providerStatus?: string,
    public readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'GeminiModelCatalogApiError';
  }
}

export class GeminiModelCatalogProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GeminiModelCatalogProtocolError';
  }
}

export class GeminiModelCatalogTransportError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : 'Failed to reach Gemini Models API.');
    this.name = 'GeminiModelCatalogTransportError';
  }
}

function parseRetryAfterMs(headerValue: string | null): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1_000);
  const targetMs = Date.parse(trimmed);
  if (Number.isFinite(targetMs)) return Math.max(0, targetMs - Date.now());
  return undefined;
}

function parseError(payload: unknown): { detail: string; providerStatus?: string } {
  const error = payload && typeof payload === 'object'
    ? (payload as GeminiApiErrorPayload).error
    : undefined;
  if (!error || typeof error !== 'object') {
    return { detail: 'Unspecified provider error.' };
  }
  return {
    detail: typeof error.message === 'string' && error.message.trim()
      ? error.message.trim()
      : 'Unspecified provider error.',
    providerStatus: typeof error.status === 'string' ? error.status : undefined,
  };
}

/** Builds a stable Google Models API list URL without ever placing an API key in the query string. */
export function buildGeminiModelCatalogUrl(pageToken?: string): string {
  const url = new URL(GEMINI_MODEL_CATALOG_ENDPOINT);
  url.searchParams.set('pageSize', String(GEMINI_MODEL_CATALOG_PAGE_SIZE));
  if (pageToken) url.searchParams.set('pageToken', pageToken);
  return url.toString();
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    throw new GeminiModelCatalogProtocolError('Gemini Models API returned malformed JSON.');
  }
}

/**
 * Fetches all compatible Gemini/Gemma text-generation models from Google's
 * `v1beta/models` endpoint using the `x-goog-api-key` header.
 */
export async function fetchGeminiModelCatalog(
  options: GeminiModelCatalogFetchOptions,
): Promise<GeminiModelCatalogFetchResult> {
  const apiKey = options.apiKey.trim();
  if (!apiKey) {
    throw new GeminiModelCatalogInputError('Gemini API key must not be empty.');
  }

  const maxPages = options.maxPages ?? GEMINI_MODEL_CATALOG_MAX_PAGES;
  if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > GEMINI_MODEL_CATALOG_MAX_PAGES) {
    throw new GeminiModelCatalogInputError(`maxPages must be between 1 and ${GEMINI_MODEL_CATALOG_MAX_PAGES}.`);
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const collected: GeminiModelCatalogEntry[] = [];
  const seenTokens = new Set<string>();
  let pageToken: string | undefined;
  let pageCount = 0;

  for (;;) {
    if (pageCount >= maxPages) {
      throw new GeminiModelCatalogProtocolError(`Gemini Models API exceeded the ${maxPages}-page safety limit.`);
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    const onAbort = () => controller.abort();
    options.signal?.addEventListener('abort', onAbort, { once: true });

    let response: Response;
    try {
      response = await fetchImpl(buildGeminiModelCatalogUrl(pageToken), {
        method: 'GET',
        headers: { 'x-goog-api-key': apiKey },
        signal: controller.signal,
      });
    } catch (error) {
      throw new GeminiModelCatalogTransportError(error);
    } finally {
      clearTimeout(timeout);
      options.signal?.removeEventListener('abort', onAbort);
    }

    const payload = await readJson(response);
    if (!response.ok) {
      const { detail, providerStatus } = parseError(payload);
      throw new GeminiModelCatalogApiError(
        `Gemini Models API returned HTTP ${response.status}: ${detail}`,
        response.status,
        detail,
        providerStatus,
        parseRetryAfterMs(response.headers?.get('retry-after') ?? null),
      );
    }

    if (!payload || typeof payload !== 'object' || !Array.isArray((payload as GeminiModelCatalogWireResponse).models)) {
      throw new GeminiModelCatalogProtocolError('Gemini Models API response did not contain a models array.');
    }

    for (const wireModel of (payload as GeminiModelCatalogWireResponse).models as unknown[]) {
      const normalized = normalizeWireGeminiModel(wireModel);
      if (normalized) collected.push(normalized);
    }

    pageCount += 1;
    const rawNextToken = (payload as GeminiModelCatalogWireResponse).nextPageToken;
    if (typeof rawNextToken !== 'string' || !rawNextToken.trim()) break;
    pageToken = rawNextToken.trim();
    if (seenTokens.has(pageToken)) {
      throw new GeminiModelCatalogProtocolError('Gemini Models API returned a repeated page token.');
    }
    seenTokens.add(pageToken);
  }

  const models = deduplicateAndSortGeminiModels(collected);
  if (models.length === 0) {
    throw new GeminiModelCatalogProtocolError('Gemini Models API returned no compatible Gemini models.');
  }

  return {
    models,
    fetchedAt: Date.now(),
    pageCount,
  };
}
