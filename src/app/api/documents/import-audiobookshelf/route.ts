import { NextRequest, NextResponse } from 'next/server';
import { requireAuthContext } from '@/lib/server/auth/auth';
import {
  AudiobookshelfImportError,
  importAudiobookshelfPdfForUser,
  listAudiobookshelfImportBooks,
} from '@/lib/server/audiobooks/audiobookshelf-import';
import { errorResponse } from '@/lib/server/errors/next-response';
import { serverLogger } from '@/lib/server/logger';
import { isS3Configured } from '@/lib/server/storage/s3';
import { getOpenReaderTestNamespace } from '@/lib/server/testing/test-namespace';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

export async function GET(req: NextRequest) {
  const ctxOrRes = await requireAuthContext(req);
  if (ctxOrRes instanceof Response) return ctxOrRes;
  if (!ctxOrRes.userId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const libraryId = req.nextUrl.searchParams.get('libraryId') ?? undefined;
    const search = req.nextUrl.searchParams.get('search') ?? undefined;
    const rawLimit = req.nextUrl.searchParams.get('limit');
    const limit = rawLimit ? Number(rawLimit) : undefined;

    const result = await listAudiobookshelfImportBooks({
      libraryId,
      search,
      limit: limit !== undefined && Number.isFinite(limit) ? limit : undefined,
    });
    return NextResponse.json(result);
  } catch (error) {
    if (error instanceof AudiobookshelfImportError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return errorResponse(error, {
      logger: serverLogger,
      event: 'documents.import_audiobookshelf.list_failed',
      msg: 'Failed to list Audiobookshelf books',
      apiErrorMessage: 'Failed to load Audiobookshelf library',
    });
  }
}

export async function POST(req: NextRequest) {
  if (!isS3Configured()) {
    return NextResponse.json(
      { error: 'Documents storage is not configured. Set S3_* environment variables.' },
      { status: 503 },
    );
  }

  const ctxOrRes = await requireAuthContext(req);
  if (ctxOrRes instanceof Response) return ctxOrRes;
  if (!ctxOrRes.userId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  let body: { itemId?: unknown; fileIno?: unknown };
  try {
    body = (await req.json()) as { itemId?: unknown; fileIno?: unknown };
  } catch {
    return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
  }

  const itemId = typeof body?.itemId === 'string' ? body.itemId.trim() : '';
  if (!itemId) {
    return NextResponse.json({ error: 'Missing required parameter: itemId' }, { status: 400 });
  }
  const fileIno = typeof body?.fileIno === 'string' ? body.fileIno.trim() : undefined;

  try {
    const result = await importAudiobookshelfPdfForUser({
      itemId,
      fileIno: fileIno || undefined,
      userId: ctxOrRes.userId,
      namespace: getOpenReaderTestNamespace(req.headers),
    });
    return NextResponse.json({ success: true, ...result });
  } catch (error) {
    if (error instanceof AudiobookshelfImportError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return errorResponse(error, {
      logger: serverLogger,
      event: 'documents.import_audiobookshelf.import_failed',
      msg: 'Failed to import PDF from Audiobookshelf',
      apiErrorMessage: 'Failed to import PDF from Audiobookshelf',
    });
  }
}
