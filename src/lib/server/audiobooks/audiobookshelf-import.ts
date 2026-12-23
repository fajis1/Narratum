import { createHash } from 'node:crypto';
import {
  fetchAudiobookshelfLibraries,
  resolveAudiobookshelfConfig,
  type AudiobookshelfLibrary,
} from './audiobookshelf';
import {
  headDocumentBlob,
  isMissingBlobError,
  isPreconditionFailed,
  putDocumentBlob,
} from '@/lib/server/documents/blobstore';
import { withDocumentBlobLease } from '@/lib/server/documents/blob-lease';
import { registerUploadedDocument } from '@/lib/server/documents/register-upload';
import { safeDocumentName } from '@/lib/server/documents/utils';
import { errorToLog, serverLogger } from '@/lib/server/logger';
import type { BaseDocument } from '@/types/documents';

const MAX_IMPORT_PDF_BYTES = 500 * 1024 * 1024;
const BATCH_GET_CHUNK_SIZE = 150;
const BATCH_GET_CONCURRENCY = 4;
const FALLBACK_ITEM_HYDRATE_MAX = 30;
const FALLBACK_ITEM_HYDRATE_CONCURRENCY = 6;
const DEFAULT_BOOK_LIMIT = 1500;
const MAX_BOOK_LIMIT = 2000;

export class AudiobookshelfImportError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'AudiobookshelfImportError';
    this.status = status;
  }
}

export interface AudiobookshelfPdfFile {
  ino: string;
  filename: string;
  size: number;
  isPrimary: boolean;
}

export interface AudiobookshelfImportBook {
  id: string;
  title: string;
  author: string;
  hasCover: boolean;
  coverUrl: string | null;
  hasAudio: boolean;
  numAudioFiles: number;
  hasEpub: boolean;
  hasPdf: boolean;
  pdfFiles: AudiobookshelfPdfFile[];
  addedAt: number | null;
}

export interface ListAudiobookshelfBooksResult {
  configured: boolean;
  message?: string;
  url?: string;
  defaultLibraryId?: string;
  libraryId?: string;
  libraries: AudiobookshelfLibrary[];
  items: AudiobookshelfImportBook[];
  total: number;
}

export interface ImportAudiobookshelfPdfResult {
  document: BaseDocument;
  itemId: string;
  title: string;
  author: string;
  sourceFilename: string;
}

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonRecord)
    : null;
}

export function validateAudiobookshelfItemId(itemId: string): string {
  const trimmed = itemId.trim();
  if (
    !trimmed ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('..') ||
    /[\s\x00-\x1f\x7f]/.test(trimmed)
  ) {
    throw new AudiobookshelfImportError('Invalid Audiobookshelf item ID.', 400);
  }
  return trimmed;
}

function getFileExtension(entry: JsonRecord): string {
  const meta = asRecord(entry.metadata);
  const rawExt = typeof meta?.ext === 'string'
    ? meta.ext
    : typeof entry.ext === 'string'
      ? entry.ext
      : '';
  const normalizedExt = rawExt.trim().toLowerCase();
  if (normalizedExt) {
    return normalizedExt.startsWith('.') ? normalizedExt : `.${normalizedExt}`;
  }
  const filename = typeof meta?.filename === 'string'
    ? meta.filename
    : typeof entry.filename === 'string'
      ? entry.filename
      : '';
  const dotIndex = filename.lastIndexOf('.');
  return dotIndex >= 0 ? filename.slice(dotIndex).trim().toLowerCase() : '';
}

function getFileMetadata(entry: JsonRecord): { ino: string; filename: string; size: number } {
  const meta = asRecord(entry.metadata);
  const ino = entry.ino !== undefined && entry.ino !== null ? String(entry.ino).trim() : '';
  const filename = typeof meta?.filename === 'string' && meta.filename.trim()
    ? meta.filename.trim()
    : typeof entry.filename === 'string' && entry.filename.trim()
      ? entry.filename.trim()
      : '';
  const sizeRaw = meta?.size ?? entry.size ?? 0;
  const size = typeof sizeRaw === 'number' && Number.isFinite(sizeRaw) && sizeRaw >= 0 ? sizeRaw : 0;
  return { ino, filename, size };
}

export function extractPdfFilesFromItem(item: JsonRecord): { hasEpub: boolean; pdfFiles: AudiobookshelfPdfFile[] } {
  const media = asRecord(item.media);
  const ebookFile = asRecord(media?.ebookFile);
  const ebookFormat = typeof media?.ebookFormat === 'string' ? media.ebookFormat.trim().toLowerCase() : '';

  let hasEpub = ebookFormat === 'epub';
  const pdfFiles: AudiobookshelfPdfFile[] = [];
  const seenKeys = new Set<string>();

  const registerPdf = (entry: JsonRecord, isPrimary: boolean) => {
    const { ino, filename, size } = getFileMetadata(entry);
    const dedupeKey = ino ? `ino:${ino}` : filename ? `name:${filename.toLowerCase()}` : '';
    if (dedupeKey && seenKeys.has(dedupeKey)) {
      if (isPrimary) {
        const existing = pdfFiles.find((file) =>
          (ino && file.ino === ino) || (!ino && filename && file.filename.toLowerCase() === filename.toLowerCase()),
        );
        if (existing) existing.isPrimary = true;
      }
      return;
    }
    if (dedupeKey) seenKeys.add(dedupeKey);
    pdfFiles.push({
      ino,
      filename: filename || 'document.pdf',
      size,
      isPrimary,
    });
  };

  if (ebookFile) {
    const ext = getFileExtension(ebookFile);
    if (ext === '.epub') hasEpub = true;
    if (ext === '.pdf' || ebookFormat === 'pdf') {
      registerPdf(ebookFile, true);
    }
  }

  const libraryFiles = Array.isArray(item.libraryFiles) ? item.libraryFiles : [];
  for (const rawFile of libraryFiles) {
    const file = asRecord(rawFile);
    if (!file) continue;
    const fileType = typeof file.fileType === 'string' ? file.fileType.trim().toLowerCase() : '';
    if (fileType === 'audio' || fileType === 'image') continue;
    const ext = getFileExtension(file);
    if (ext === '.epub') hasEpub = true;
    if (ext === '.pdf') registerPdf(file, false);
  }

  const extraFiles = Array.isArray(media?.extraFiles) ? media.extraFiles : [];
  for (const rawFile of extraFiles) {
    const file = asRecord(rawFile);
    if (!file) continue;
    const ext = getFileExtension(file);
    if (ext === '.epub') hasEpub = true;
    if (ext === '.pdf') registerPdf(file, false);
  }

  pdfFiles.sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary));
  return { hasEpub, pdfFiles };
}

function getItemTitleAndAuthor(item: JsonRecord): { title: string; author: string } {
  const media = asRecord(item.media);
  const meta = asRecord(media?.metadata);
  const rawTitle = typeof meta?.title === 'string' && meta.title.trim()
    ? meta.title.trim()
    : typeof item.name === 'string' && item.name.trim()
      ? item.name.trim()
      : 'Untitled';

  let author = 'Unknown Author';
  if (typeof meta?.authorName === 'string' && meta.authorName.trim()) {
    author = meta.authorName.trim();
  } else if (Array.isArray(meta?.authors) && meta.authors.length > 0) {
    const names = meta.authors
      .map((entry) => {
        const rec = asRecord(entry);
        return typeof rec?.name === 'string' ? rec.name.trim() : '';
      })
      .filter(Boolean);
    if (names.length > 0) author = names.join(', ');
  }

  return { title: rawTitle, author };
}

function mapRawItemToImportBook(item: JsonRecord): AudiobookshelfImportBook | null {
  const id = typeof item.id === 'string' ? item.id.trim() : '';
  if (!id) return null;

  const media = asRecord(item.media);
  const { title, author } = getItemTitleAndAuthor(item);
  const { hasEpub, pdfFiles } = extractPdfFilesFromItem(item);

  const numTracksRaw = media?.numTracks ?? media?.numAudioFiles ?? 0;
  const audioFilesLen = Array.isArray(media?.audioFiles) ? media.audioFiles.length : 0;
  const numAudioFiles = Math.max(
    typeof numTracksRaw === 'number' && Number.isFinite(numTracksRaw) ? numTracksRaw : 0,
    audioFilesLen,
  );
  const hasCover = Boolean(media?.coverPath);
  const addedAtRaw = item.addedAt;
  const addedAt = typeof addedAtRaw === 'number' && Number.isFinite(addedAtRaw) ? addedAtRaw : null;

  return {
    id,
    title,
    author,
    hasCover,
    coverUrl: hasCover ? `/api/documents/import-audiobookshelf/cover/${encodeURIComponent(id)}` : null,
    hasAudio: numAudioFiles > 0,
    numAudioFiles,
    hasEpub,
    hasPdf: pdfFiles.length > 0,
    pdfFiles,
    addedAt,
  };
}

async function fetchRawItem(url: string, token: string, itemId: string): Promise<JsonRecord | null> {
  const response = await fetch(`${url}/api/items/${encodeURIComponent(itemId)}`, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(15_000),
  });

  if (response.status === 404) return null;
  if (!response.ok) {
    throw new AudiobookshelfImportError(
      `Audiobookshelf API returned ${response.status} while fetching item details.`,
      response.status === 403 ? 403 : 502,
    );
  }
  return asRecord(await response.json());
}

async function hydrateItemsWithLibraryFiles(
  url: string,
  token: string,
  rawItems: JsonRecord[],
): Promise<JsonRecord[]> {
  const hydrated = [...rawItems];
  const indexById = new Map<string, number[]>();
  const idsToFetch: string[] = [];

  for (let i = 0; i < rawItems.length; i += 1) {
    const item = rawItems[i];
    if (Array.isArray(item.libraryFiles)) continue;
    const itemId = typeof item.id === 'string' ? item.id.trim() : '';
    if (!itemId) continue;
    const existing = indexById.get(itemId);
    if (existing) {
      existing.push(i);
    } else {
      indexById.set(itemId, [i]);
      idsToFetch.push(itemId);
    }
  }

  if (idsToFetch.length === 0) {
    return hydrated;
  }

  const chunks: string[][] = [];
  for (let offset = 0; offset < idsToFetch.length; offset += BATCH_GET_CHUNK_SIZE) {
    chunks.push(idsToFetch.slice(offset, offset + BATCH_GET_CHUNK_SIZE));
  }

  for (let offset = 0; offset < chunks.length; offset += BATCH_GET_CONCURRENCY) {
    const batch = chunks.slice(offset, offset + BATCH_GET_CONCURRENCY);
    await Promise.all(
      batch.map(async (chunkIds) => {
        try {
          const response = await fetch(`${url}/api/items/batch/get`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${token}`,
              'Content-Type': 'application/json',
              Accept: 'application/json',
            },
            body: JSON.stringify({ libraryItemIds: chunkIds }),
            signal: AbortSignal.timeout(20_000),
          });
          if (!response.ok) {
            serverLogger.warn(
              {
                event: 'audiobookshelf.import.batch_get_failed',
                status: response.status,
                count: chunkIds.length,
              },
              'Audiobookshelf batch/get returned non-OK status',
            );
            return;
          }
          const payload = await response.json();
          const data = asRecord(payload);
          const batchItems = Array.isArray(data?.libraryItems)
            ? data.libraryItems
            : Array.isArray(payload)
              ? payload
              : [];
          for (const rawItem of batchItems) {
            const fullItem = asRecord(rawItem);
            const itemId = typeof fullItem?.id === 'string' ? fullItem.id.trim() : '';
            if (!fullItem || !itemId) continue;
            const indices = indexById.get(itemId);
            if (!indices) continue;
            for (const index of indices) {
              hydrated[index] = fullItem;
            }
          }
        } catch (error) {
          serverLogger.warn(
            {
              event: 'audiobookshelf.import.batch_get_error',
              count: chunkIds.length,
              error: errorToLog(error),
            },
            'Failed to batch-hydrate Audiobookshelf library items',
          );
        }
      }),
    );
  }

  const remainingIndices: number[] = [];
  for (let i = 0; i < hydrated.length && remainingIndices.length < FALLBACK_ITEM_HYDRATE_MAX; i += 1) {
    const item = hydrated[i];
    if (!Array.isArray(item.libraryFiles) && typeof item.id === 'string' && item.id.trim()) {
      remainingIndices.push(i);
    }
  }

  for (let offset = 0; offset < remainingIndices.length; offset += FALLBACK_ITEM_HYDRATE_CONCURRENCY) {
    const batch = remainingIndices.slice(offset, offset + FALLBACK_ITEM_HYDRATE_CONCURRENCY);
    await Promise.all(
      batch.map(async (index) => {
        const itemId = String(hydrated[index].id).trim();
        try {
          const fullItem = await fetchRawItem(url, token, itemId);
          if (fullItem) hydrated[index] = fullItem;
        } catch (error) {
          serverLogger.warn(
            {
              event: 'audiobookshelf.import.hydrate_fallback_failed',
              itemId,
              error: errorToLog(error),
            },
            'Failed to hydrate Audiobookshelf item fallback',
          );
        }
      }),
    );
  }

  return hydrated;
}

export async function listAudiobookshelfImportBooks(options?: {
  libraryId?: string;
  search?: string;
  limit?: number;
}): Promise<ListAudiobookshelfBooksResult> {
  const config = await resolveAudiobookshelfConfig();
  if (!config.isConfigured) {
    return {
      configured: false,
      message: 'Audiobookshelf is not configured. Please enter your server URL and API token in Admin Settings.',
      libraries: [],
      items: [],
      total: 0,
    };
  }

  const libraries = await fetchAudiobookshelfLibraries();
  const requestedLibraryId = options?.libraryId?.trim() || '';
  const defaultBookLib = libraries.find((lib) => lib.mediaType === 'book');
  const selectedLibraryId =
    requestedLibraryId ||
    config.libraryId ||
    defaultBookLib?.id ||
    libraries[0]?.id ||
    '';

  if (!selectedLibraryId) {
    return {
      configured: true,
      url: config.url,
      defaultLibraryId: config.libraryId,
      libraries,
      items: [],
      total: 0,
    };
  }

  const rawLimit = options?.limit ?? DEFAULT_BOOK_LIMIT;
  const limit = Math.max(1, Math.min(MAX_BOOK_LIMIT, Number.isFinite(rawLimit) ? Math.floor(rawLimit) : DEFAULT_BOOK_LIMIT));
  const search = options?.search?.trim() || '';

  let rawItems: JsonRecord[] = [];
  let total = 0;

  if (search) {
    const endpoint = `${config.url}/api/libraries/${encodeURIComponent(selectedLibraryId)}/search?q=${encodeURIComponent(search)}&limit=${limit}`;
    const response = await fetch(endpoint, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${config.token}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) {
      throw new AudiobookshelfImportError(
        `Audiobookshelf search returned HTTP ${response.status}.`,
        response.status === 403 ? 403 : 502,
      );
    }
    const data = asRecord(await response.json());
    const bookHits = Array.isArray(data?.book) ? data.book : [];
    const extracted: JsonRecord[] = [];
    for (const hit of bookHits) {
      const hitRec = asRecord(hit);
      if (!hitRec) continue;
      const item = asRecord(hitRec.libraryItem) ?? hitRec;
      extracted.push(item);
    }
    rawItems = await hydrateItemsWithLibraryFiles(config.url, config.token, extracted);
    total = rawItems.length;
  } else {
    const endpoint = `${config.url}/api/libraries/${encodeURIComponent(selectedLibraryId)}/items?limit=${limit}&sort=addedAt&desc=1&minified=0`;
    const response = await fetch(endpoint, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${config.token}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) {
      throw new AudiobookshelfImportError(
        `Audiobookshelf library request returned HTTP ${response.status}.`,
        response.status === 403 ? 403 : 502,
      );
    }
    const payload = await response.json();
    const data = asRecord(payload);
    const results = Array.isArray(data?.results)
      ? data.results
      : Array.isArray(payload)
        ? payload
        : [];
    const browseItems = results.map(asRecord).filter((entry): entry is JsonRecord => entry !== null);
    rawItems = await hydrateItemsWithLibraryFiles(config.url, config.token, browseItems);
    total = typeof data?.total === 'number' && Number.isFinite(data.total) ? data.total : rawItems.length;
  }

  const items = rawItems
    .map(mapRawItemToImportBook)
    .filter((entry): entry is AudiobookshelfImportBook => entry !== null);

  return {
    configured: true,
    url: config.url,
    defaultLibraryId: config.libraryId,
    libraryId: selectedLibraryId,
    libraries,
    items,
    total,
  };
}

export async function fetchAudiobookshelfItemCover(
  itemId: string,
): Promise<{ body: Buffer; contentType: string } | null> {
  const safeId = validateAudiobookshelfItemId(itemId);
  const config = await resolveAudiobookshelfConfig();
  if (!config.isConfigured) {
    throw new AudiobookshelfImportError('Audiobookshelf is not configured.', 503);
  }

  const response = await fetch(`${config.url}/api/items/${encodeURIComponent(safeId)}/cover`, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${config.token}`,
    },
    signal: AbortSignal.timeout(15_000),
  });

  if (response.status === 404) return null;
  if (!response.ok) {
    throw new AudiobookshelfImportError(
      `Failed to fetch Audiobookshelf cover (HTTP ${response.status}).`,
      response.status === 403 ? 403 : 502,
    );
  }

  const body = Buffer.from(await response.arrayBuffer());
  const contentType = response.headers.get('content-type') || 'image/jpeg';
  return { body, contentType };
}

export async function importAudiobookshelfPdfForUser(input: {
  itemId: string;
  fileIno?: string;
  userId: string;
  namespace: string | null;
}): Promise<ImportAudiobookshelfPdfResult> {
  const safeId = validateAudiobookshelfItemId(input.itemId);
  const config = await resolveAudiobookshelfConfig();
  if (!config.isConfigured) {
    throw new AudiobookshelfImportError(
      'Audiobookshelf is not configured. Please enter your server URL and API token in Admin Settings.',
      503,
    );
  }

  const item = await fetchRawItem(config.url, config.token, safeId);
  if (!item) {
    throw new AudiobookshelfImportError('Audiobookshelf item not found.', 404);
  }

  const { title, author } = getItemTitleAndAuthor(item);
  const { pdfFiles } = extractPdfFilesFromItem(item);
  if (pdfFiles.length === 0) {
    throw new AudiobookshelfImportError('This Audiobookshelf item does not have a PDF file to import.', 400);
  }

  const requestedIno = input.fileIno?.trim() || '';
  const selectedPdf = requestedIno
    ? pdfFiles.find((file) => file.ino === requestedIno)
    : pdfFiles[0];

  if (!selectedPdf) {
    throw new AudiobookshelfImportError('Requested PDF file was not found on this Audiobookshelf item.', 404);
  }

  const downloadUrl = selectedPdf.ino
    ? `${config.url}/api/items/${encodeURIComponent(safeId)}/file/${encodeURIComponent(selectedPdf.ino)}/download`
    : `${config.url}/api/items/${encodeURIComponent(safeId)}/download`;

  const response = await fetch(downloadUrl, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${config.token}`,
    },
    signal: AbortSignal.timeout(180_000),
  });

  if (response.status === 403) {
    throw new AudiobookshelfImportError(
      'Audiobookshelf denied PDF download (HTTP 403). Enable Download permission for the configured Audiobookshelf API user.',
      403,
    );
  }
  if (!response.ok) {
    throw new AudiobookshelfImportError(
      `Failed to download PDF from Audiobookshelf (HTTP ${response.status}).`,
      502,
    );
  }

  const contentLengthHeader = response.headers.get('content-length');
  if (contentLengthHeader) {
    const declaredLength = Number(contentLengthHeader);
    if (Number.isFinite(declaredLength) && declaredLength > MAX_IMPORT_PDF_BYTES) {
      throw new AudiobookshelfImportError('PDF exceeds the 500 MB import limit.', 413);
    }
  }

  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.byteLength === 0) {
    throw new AudiobookshelfImportError('Downloaded PDF from Audiobookshelf is empty.', 400);
  }
  if (buffer.byteLength > MAX_IMPORT_PDF_BYTES) {
    throw new AudiobookshelfImportError('PDF exceeds the 500 MB import limit.', 413);
  }
  if (buffer.subarray(0, 5).toString('latin1') !== '%PDF-') {
    throw new AudiobookshelfImportError('Downloaded file is not a valid PDF document.', 400);
  }

  const documentId = createHash('sha256').update(buffer).digest('hex');
  const preferredName = title && pdfFiles.length === 1
    ? `${title}.pdf`
    : selectedPdf.filename || `${title}.pdf`;
  let finalName = safeDocumentName(preferredName, 'audiobookshelf-import.pdf');
  if (!finalName.toLowerCase().endsWith('.pdf')) {
    finalName = safeDocumentName(`${finalName}.pdf`, 'audiobookshelf-import.pdf');
  }

  const document = await withDocumentBlobLease(documentId, async () => {
    try {
      await headDocumentBlob(documentId, input.namespace);
    } catch (error) {
      if (!isMissingBlobError(error)) throw error;
      try {
        await putDocumentBlob(
          documentId,
          buffer,
          'application/pdf',
          input.namespace,
          { ifNoneMatch: true },
        );
      } catch (putError) {
        if (!isPreconditionFailed(putError)) throw putError;
      }
    }

    let size = buffer.byteLength;
    try {
      const head = await headDocumentBlob(documentId, input.namespace);
      if (head.contentLength > 0) size = head.contentLength;
    } catch {
      // Fallback to downloaded byte length when HEAD is unavailable
    }

    return registerUploadedDocument({
      documentId,
      userId: input.userId,
      namespace: input.namespace,
      name: finalName,
      type: 'pdf',
      size,
      lastModified: Date.now(),
    });
  });

  return {
    document,
    itemId: safeId,
    title,
    author,
    sourceFilename: selectedPdf.filename,
  };
}
