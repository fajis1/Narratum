import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  resolveAudiobookshelfConfig: vi.fn(),
  fetchAudiobookshelfLibraries: vi.fn(),
  headDocumentBlob: vi.fn(),
  putDocumentBlob: vi.fn(),
  isMissingBlobError: vi.fn(),
  isPreconditionFailed: vi.fn(),
  withDocumentBlobLease: vi.fn(),
  registerUploadedDocument: vi.fn(),
}));

vi.mock('@/lib/server/audiobooks/audiobookshelf', () => ({
  resolveAudiobookshelfConfig: mocks.resolveAudiobookshelfConfig,
  fetchAudiobookshelfLibraries: mocks.fetchAudiobookshelfLibraries,
}));

vi.mock('@/lib/server/documents/blobstore', () => ({
  headDocumentBlob: mocks.headDocumentBlob,
  putDocumentBlob: mocks.putDocumentBlob,
  isMissingBlobError: mocks.isMissingBlobError,
  isPreconditionFailed: mocks.isPreconditionFailed,
}));

vi.mock('@/lib/server/documents/blob-lease', () => ({
  withDocumentBlobLease: mocks.withDocumentBlobLease,
}));

vi.mock('@/lib/server/documents/register-upload', () => ({
  registerUploadedDocument: mocks.registerUploadedDocument,
}));

import {
  AudiobookshelfImportError,
  extractPdfFilesFromItem,
  importAudiobookshelfPdfForUser,
  listAudiobookshelfImportBooks,
  validateAudiobookshelfItemId,
} from '@/lib/server/audiobooks/audiobookshelf-import';

describe('audiobookshelf-import server module', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.resolveAudiobookshelfConfig.mockResolvedValue({
      isConfigured: true,
      url: 'http://abs.test:13378',
      token: 'secret-token',
      libraryId: 'lib-books',
      folderId: 'folder-1',
      autoDetectMetadata: true,
    });
    mocks.fetchAudiobookshelfLibraries.mockResolvedValue([
      { id: 'lib-books', name: 'Books', mediaType: 'book', folders: [] },
    ]);
    mocks.withDocumentBlobLease.mockImplementation(async (_id, fn) => fn());
    mocks.isMissingBlobError.mockImplementation((err: unknown) => (err as { code?: string })?.code === 'NOT_FOUND');
    mocks.isPreconditionFailed.mockReturnValue(false);
    mocks.registerUploadedDocument.mockImplementation(async (input) => ({
      id: input.documentId,
      name: input.name,
      type: input.type,
      size: input.size,
      lastModified: input.lastModified,
      scope: 'user',
    }));
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  test('validateAudiobookshelfItemId rejects traversal and whitespace', () => {
    expect(validateAudiobookshelfItemId('abc-123')).toBe('abc-123');
    expect(() => validateAudiobookshelfItemId('')).toThrow(AudiobookshelfImportError);
    expect(() => validateAudiobookshelfItemId('../secret')).toThrow(AudiobookshelfImportError);
    expect(() => validateAudiobookshelfItemId('a/b')).toThrow(AudiobookshelfImportError);
    expect(() => validateAudiobookshelfItemId('a b')).toThrow(AudiobookshelfImportError);
  });

  test('extractPdfFilesFromItem discovers companion PDFs on EPUB-primary items and deduplicates', () => {
    const result = extractPdfFilesFromItem({
      media: {
        ebookFormat: 'epub',
        ebookFile: { ino: '10', metadata: { filename: 'book.epub', ext: '.epub', size: 1000 } },
        extraFiles: [
          { ino: '20', metadata: { filename: 'book.pdf', ext: '.pdf', size: 5000 } },
        ],
      },
      libraryFiles: [
        { ino: '20', fileType: 'ebook', metadata: { filename: 'book.pdf', ext: '.pdf', size: 5000 } },
        { ino: '30', fileType: 'ebook', metadata: { filename: 'appendix.pdf', ext: '.pdf', size: 2000 } },
        { ino: '40', fileType: 'audio', metadata: { filename: 'chapter1.mp3', ext: '.mp3', size: 9000 } },
      ],
    });

    expect(result.hasEpub).toBe(true);
    expect(result.pdfFiles).toEqual([
      { ino: '20', filename: 'book.pdf', size: 5000, isPrimary: false },
      { ino: '30', filename: 'appendix.pdf', size: 2000, isPrimary: false },
    ]);
  });

  test('listAudiobookshelfImportBooks hydrates minified search hits via batch/get to discover companion PDFs', async () => {
    const fetchMock = vi.fn(async (url: string | URL) => {
      const target = String(url);
      if (target.includes('/search?q=hebrews')) {
        return new Response(JSON.stringify({
          book: [
            {
              libraryItem: {
                id: 'item-1',
                media: {
                  metadata: { title: 'Hebrews', authorName: 'Author A' },
                  ebookFormat: 'epub',
                  ebookFile: { ino: '1', metadata: { filename: 'hebrews.epub', ext: '.epub', size: 100 } },
                  numTracks: 0,
                  coverPath: '/cover.jpg',
                },
              },
            },
          ],
        }), { status: 200 });
      }
      if (target.endsWith('/api/items/batch/get')) {
        return new Response(JSON.stringify({
          libraryItems: [
            {
              id: 'item-1',
              media: {
                metadata: { title: 'Hebrews', authorName: 'Author A' },
                ebookFormat: 'epub',
                ebookFile: { ino: '1', metadata: { filename: 'hebrews.epub', ext: '.epub', size: 100 } },
                numTracks: 0,
                coverPath: '/cover.jpg',
              },
              libraryFiles: [
                { ino: '2', fileType: 'ebook', metadata: { filename: 'hebrews.pdf', ext: '.pdf', size: 4096 } },
              ],
            },
          ],
        }), { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${target}`);
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const result = await listAudiobookshelfImportBooks({ search: 'hebrews' });
    expect(result.configured).toBe(true);
    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({
      id: 'item-1',
      title: 'Hebrews',
      author: 'Author A',
      hasPdf: true,
      hasEpub: true,
      hasAudio: false,
      coverUrl: '/api/documents/import-audiobookshelf/cover/item-1',
    });
    expect(result.items[0].pdfFiles).toEqual([
      { ino: '2', filename: 'hebrews.pdf', size: 4096, isPrimary: false },
    ]);
  });

  test('listAudiobookshelfImportBooks hydrates browse results via batch/get to discover supplementary PDFs', async () => {
    global.fetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const target = String(url);
      if (target.includes('/items?limit=1500')) {
        return new Response(JSON.stringify({
          total: 2,
          results: [
            {
              id: 'item-epub-pdf',
              media: {
                metadata: { title: 'St. Ephrem', authorName: 'Ephrem' },
                ebookFormat: 'epub',
                ebookFile: { ino: '10', metadata: { filename: 'ephrem.epub', ext: '.epub', size: 500 } },
                numTracks: 0,
              },
            },
            {
              id: 'item-audio',
              media: {
                metadata: { title: 'Audio Only', authorName: 'Speaker' },
                numTracks: 3,
              },
            },
          ],
        }), { status: 200 });
      }
      if (target.endsWith('/api/items/batch/get')) {
        expect(init?.method).toBe('POST');
        const body = JSON.parse(String(init?.body)) as { libraryItemIds: string[] };
        expect(body.libraryItemIds).toEqual(['item-epub-pdf', 'item-audio']);
        return new Response(JSON.stringify({
          libraryItems: [
            {
              id: 'item-epub-pdf',
              media: {
                metadata: { title: 'St. Ephrem', authorName: 'Ephrem' },
                ebookFormat: 'epub',
                ebookFile: { ino: '10', metadata: { filename: 'ephrem.epub', ext: '.epub', size: 500 } },
                numTracks: 0,
              },
              libraryFiles: [
                { ino: '10', fileType: 'ebook', isSupplementary: false, metadata: { filename: 'ephrem.epub', ext: '.epub', size: 500 } },
                { ino: '11', fileType: 'ebook', isSupplementary: true, metadata: { filename: 'ephrem.pdf', ext: '.pdf', size: 8192 } },
              ],
            },
            {
              id: 'item-audio',
              media: {
                metadata: { title: 'Audio Only', authorName: 'Speaker' },
                numTracks: 3,
              },
              libraryFiles: [
                { ino: '20', fileType: 'audio', metadata: { filename: 'part1.m4b', ext: '.m4b', size: 9999 } },
              ],
            },
          ],
        }), { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${target}`);
    }) as unknown as typeof fetch;

    const result = await listAudiobookshelfImportBooks();
    expect(result.items).toHaveLength(2);
    expect(result.items[0]).toMatchObject({
      id: 'item-epub-pdf',
      hasPdf: true,
      hasEpub: true,
      hasAudio: false,
      pdfFiles: [{ ino: '11', filename: 'ephrem.pdf', size: 8192, isPrimary: false }],
    });
    expect(result.items[1]).toMatchObject({
      id: 'item-audio',
      hasPdf: false,
      hasAudio: true,
    });
  });

  test('listAudiobookshelfImportBooks falls back to per-item GET when batch/get fails', async () => {
    global.fetch = vi.fn(async (url: string | URL) => {
      const target = String(url);
      if (target.includes('/items?limit=1500')) {
        return new Response(JSON.stringify({
          total: 1,
          results: [
            {
              id: 'item-fallback',
              media: {
                metadata: { title: 'Fallback Book' },
                ebookFormat: 'epub',
                numTracks: 0,
              },
            },
          ],
        }), { status: 200 });
      }
      if (target.endsWith('/api/items/batch/get')) {
        return new Response('Not Found', { status: 404 });
      }
      if (target.endsWith('/api/items/item-fallback')) {
        return new Response(JSON.stringify({
          id: 'item-fallback',
          media: {
            metadata: { title: 'Fallback Book' },
            ebookFormat: 'epub',
            numTracks: 0,
          },
          libraryFiles: [
            { ino: '99', fileType: 'ebook', isSupplementary: true, metadata: { filename: 'fb.pdf', ext: '.pdf', size: 2048 } },
          ],
        }), { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${target}`);
    }) as unknown as typeof fetch;

    const result = await listAudiobookshelfImportBooks();
    expect(result.items).toHaveLength(1);
    expect(result.items[0].hasPdf).toBe(true);
    expect(result.items[0].pdfFiles).toEqual([
      { ino: '99', filename: 'fb.pdf', size: 2048, isPrimary: false },
    ]);
  });

  test('listAudiobookshelfImportBooks returns unconfigured state without calling fetch', async () => {
    mocks.resolveAudiobookshelfConfig.mockResolvedValue({
      isConfigured: false,
      url: '',
      token: '',
      libraryId: '',
      folderId: '',
      autoDetectMetadata: true,
    });
    const fetchMock = vi.fn();
    global.fetch = fetchMock as unknown as typeof fetch;

    const result = await listAudiobookshelfImportBooks();
    expect(result.configured).toBe(false);
    expect(result.items).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('importAudiobookshelfPdfForUser downloads PDF, dedups by SHA-256, and registers for user', async () => {
    const pdfBytes = Buffer.from('%PDF-1.7 sample pdf payload');
    const expectedId = createHash('sha256').update(pdfBytes).digest('hex');

    let headCalls = 0;
    mocks.headDocumentBlob.mockImplementation(async () => {
      headCalls += 1;
      if (headCalls === 1) {
        const err = new Error('missing') as Error & { code: string };
        err.code = 'NOT_FOUND';
        throw err;
      }
      return { contentLength: pdfBytes.byteLength };
    });

    global.fetch = vi.fn(async (url: string | URL) => {
      const target = String(url);
      if (target.endsWith('/api/items/item-42')) {
        return new Response(JSON.stringify({
          id: 'item-42',
          media: {
            metadata: { title: 'Systematic Theology', authorName: 'Scholar' },
            ebookFormat: 'pdf',
            ebookFile: { ino: '77', metadata: { filename: 'scan.pdf', ext: '.pdf', size: pdfBytes.byteLength } },
          },
        }), { status: 200 });
      }
      if (target.endsWith('/api/items/item-42/file/77/download')) {
        return new Response(pdfBytes, {
          status: 200,
          headers: { 'content-type': 'application/pdf', 'content-length': String(pdfBytes.byteLength) },
        });
      }
      throw new Error(`Unexpected fetch: ${target}`);
    }) as unknown as typeof fetch;

    const result = await importAudiobookshelfPdfForUser({
      itemId: 'item-42',
      userId: 'user-abc',
      namespace: null,
    });

    expect(result.document.id).toBe(expectedId);
    expect(result.document.name).toBe('Systematic Theology.pdf');
    expect(mocks.putDocumentBlob).toHaveBeenCalledWith(
      expectedId,
      pdfBytes,
      'application/pdf',
      null,
      { ifNoneMatch: true },
    );
    expect(mocks.registerUploadedDocument).toHaveBeenCalledWith(
      expect.objectContaining({
        documentId: expectedId,
        userId: 'user-abc',
        type: 'pdf',
        size: pdfBytes.byteLength,
      }),
    );
  });

  test('importAudiobookshelfPdfForUser rejects 403 and non-PDF downloads', async () => {
    global.fetch = vi.fn(async (url: string | URL) => {
      const target = String(url);
      if (target.endsWith('/api/items/item-43')) {
        return new Response(JSON.stringify({
          id: 'item-43',
          media: {
            metadata: { title: 'Locked' },
            ebookFormat: 'pdf',
            ebookFile: { ino: '9', metadata: { filename: 'locked.pdf', ext: '.pdf', size: 100 } },
          },
        }), { status: 200 });
      }
      return new Response('Forbidden', { status: 403 });
    }) as unknown as typeof fetch;

    await expect(
      importAudiobookshelfPdfForUser({ itemId: 'item-43', userId: 'u1', namespace: null }),
    ).rejects.toMatchObject({ status: 403 });

    global.fetch = vi.fn(async (url: string | URL) => {
      const target = String(url);
      if (target.endsWith('/api/items/item-44')) {
        return new Response(JSON.stringify({
          id: 'item-44',
          media: {
            metadata: { title: 'Bad' },
            ebookFormat: 'pdf',
            ebookFile: { ino: '9', metadata: { filename: 'bad.pdf', ext: '.pdf', size: 100 } },
          },
        }), { status: 200 });
      }
      return new Response('<html>not a pdf</html>', { status: 200 });
    }) as unknown as typeof fetch;

    await expect(
      importAudiobookshelfPdfForUser({ itemId: 'item-44', userId: 'u1', namespace: null }),
    ).rejects.toMatchObject({ status: 400 });
  });
});
