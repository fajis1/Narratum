import { beforeEach, describe, expect, test, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  requireAuthContext: vi.fn(),
  isS3Configured: vi.fn(),
  listAudiobookshelfImportBooks: vi.fn(),
  importAudiobookshelfPdfForUser: vi.fn(),
  fetchAudiobookshelfItemCover: vi.fn(),
}));

vi.mock('@/lib/server/auth/auth', () => ({
  requireAuthContext: mocks.requireAuthContext,
}));

vi.mock('@/lib/server/storage/s3', () => ({
  isS3Configured: mocks.isS3Configured,
}));

vi.mock('@/lib/server/audiobooks/audiobookshelf-import', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/server/audiobooks/audiobookshelf-import')>();
  return {
    ...actual,
    listAudiobookshelfImportBooks: mocks.listAudiobookshelfImportBooks,
    importAudiobookshelfPdfForUser: mocks.importAudiobookshelfPdfForUser,
    fetchAudiobookshelfItemCover: mocks.fetchAudiobookshelfItemCover,
  };
});

import { AudiobookshelfImportError } from '@/lib/server/audiobooks/audiobookshelf-import';
import { GET as listBooks, POST as importPdf } from '@/app/api/documents/import-audiobookshelf/route';
import { GET as getCover } from '@/app/api/documents/import-audiobookshelf/cover/[itemId]/route';

describe('audiobookshelf import API routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireAuthContext.mockResolvedValue({
      userId: 'user-1',
      user: { id: 'user-1', isAdmin: false },
    });
    mocks.isS3Configured.mockReturnValue(true);
  });

  test('GET /api/documents/import-audiobookshelf requires auth and returns list', async () => {
    mocks.requireAuthContext.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 }),
    );
    const unauth = await listBooks(new NextRequest('http://localhost/api/documents/import-audiobookshelf'));
    expect(unauth.status).toBe(401);

    mocks.listAudiobookshelfImportBooks.mockResolvedValueOnce({
      configured: true,
      libraryId: 'lib-1',
      libraries: [{ id: 'lib-1', name: 'Books', mediaType: 'book', folders: [] }],
      items: [],
      total: 0,
    });
    const ok = await listBooks(
      new NextRequest('http://localhost/api/documents/import-audiobookshelf?search=hebrews&limit=50&libraryId=lib-1'),
    );
    expect(ok.status).toBe(200);
    expect(mocks.listAudiobookshelfImportBooks).toHaveBeenCalledWith({
      libraryId: 'lib-1',
      search: 'hebrews',
      limit: 50,
    });
  });

  test('POST /api/documents/import-audiobookshelf scopes import to authenticated user', async () => {
    mocks.importAudiobookshelfPdfForUser.mockResolvedValueOnce({
      document: { id: 'doc-hash', name: 'Book.pdf', type: 'pdf', size: 123, lastModified: 1, scope: 'user' },
      itemId: 'item-1',
      title: 'Book',
      author: 'Author',
      sourceFilename: 'Book.pdf',
    });

    const res = await importPdf(new NextRequest('http://localhost/api/documents/import-audiobookshelf', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ itemId: 'item-1', fileIno: '2' }),
    }));
    expect(res.status).toBe(200);
    expect(mocks.importAudiobookshelfPdfForUser).toHaveBeenCalledWith({
      itemId: 'item-1',
      fileIno: '2',
      userId: 'user-1',
      namespace: null,
    });
  });

  test('POST /api/documents/import-audiobookshelf maps missing itemId, S3 off, and typed errors', async () => {
    const missing = await importPdf(new NextRequest('http://localhost/api/documents/import-audiobookshelf', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    }));
    expect(missing.status).toBe(400);

    mocks.isS3Configured.mockReturnValueOnce(false);
    const noS3 = await importPdf(new NextRequest('http://localhost/api/documents/import-audiobookshelf', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ itemId: 'item-1' }),
    }));
    expect(noS3.status).toBe(503);

    mocks.importAudiobookshelfPdfForUser.mockRejectedValueOnce(new AudiobookshelfImportError('Forbidden', 403));
    const denied = await importPdf(new NextRequest('http://localhost/api/documents/import-audiobookshelf', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ itemId: 'item-1' }),
    }));
    expect(denied.status).toBe(403);
  });

  test('GET /api/documents/import-audiobookshelf/cover/[itemId] proxies cover bytes and handles 404', async () => {
    mocks.fetchAudiobookshelfItemCover.mockResolvedValueOnce(null);
    const missing = await getCover(
      new NextRequest('http://localhost/api/documents/import-audiobookshelf/cover/item-1'),
      { params: Promise.resolve({ itemId: 'item-1' }) },
    );
    expect(missing.status).toBe(404);

    mocks.fetchAudiobookshelfItemCover.mockResolvedValueOnce({
      body: Buffer.from('jpeg-bytes'),
      contentType: 'image/jpeg',
    });
    const ok = await getCover(
      new NextRequest('http://localhost/api/documents/import-audiobookshelf/cover/item-1'),
      { params: Promise.resolve({ itemId: 'item-1' }) },
    );
    expect(ok.status).toBe(200);
    expect(ok.headers.get('content-type')).toBe('image/jpeg');
  });
});
