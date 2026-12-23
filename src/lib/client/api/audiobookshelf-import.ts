import type { BaseDocument } from '@/types/documents';

export interface AudiobookshelfImportLibrary {
  id: string;
  name: string;
  mediaType: string;
}

export interface AudiobookshelfImportPdfFile {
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
  pdfFiles: AudiobookshelfImportPdfFile[];
  addedAt: number | null;
}

export interface AudiobookshelfImportListResponse {
  configured: boolean;
  message?: string;
  url?: string;
  defaultLibraryId?: string;
  libraryId?: string;
  libraries: AudiobookshelfImportLibrary[];
  items: AudiobookshelfImportBook[];
  total: number;
}

export interface AudiobookshelfPdfImportResponse {
  success: true;
  document: BaseDocument;
  itemId: string;
  title: string;
  author: string;
  sourceFilename: string;
}

export async function listAudiobookshelfImportBooks(options?: {
  libraryId?: string;
  search?: string;
  limit?: number;
  signal?: AbortSignal;
}): Promise<AudiobookshelfImportListResponse> {
  const params = new URLSearchParams();
  if (options?.libraryId) params.set('libraryId', options.libraryId);
  if (options?.search?.trim()) params.set('search', options.search.trim());
  if (options?.limit) params.set('limit', String(options.limit));

  const query = params.toString();
  const res = await fetch(
    `/api/documents/import-audiobookshelf${query ? `?${query}` : ''}`,
    {
      method: 'GET',
      signal: options?.signal,
      cache: 'no-store',
    },
  );

  const data = (await res.json().catch(() => null)) as
    | (AudiobookshelfImportListResponse & { error?: string })
    | null;

  if (!res.ok) {
    throw new Error(data?.error || `Failed to load Audiobookshelf library (HTTP ${res.status})`);
  }

  return data as AudiobookshelfImportListResponse;
}

export async function importAudiobookshelfPdf(input: {
  itemId: string;
  fileIno?: string;
  signal?: AbortSignal;
}): Promise<AudiobookshelfPdfImportResponse> {
  const res = await fetch('/api/documents/import-audiobookshelf', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      itemId: input.itemId,
      ...(input.fileIno ? { fileIno: input.fileIno } : {}),
    }),
    signal: input.signal,
  });

  const data = (await res.json().catch(() => null)) as
    | (AudiobookshelfPdfImportResponse & { error?: string })
    | null;

  if (!res.ok) {
    throw new Error(data?.error || `Failed to import PDF from Audiobookshelf (HTTP ${res.status})`);
  }

  return data as AudiobookshelfPdfImportResponse;
}
