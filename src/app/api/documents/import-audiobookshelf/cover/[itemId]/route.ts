import { NextRequest, NextResponse } from 'next/server';
import { requireAuthContext } from '@/lib/server/auth/auth';
import {
  AudiobookshelfImportError,
  fetchAudiobookshelfItemCover,
} from '@/lib/server/audiobooks/audiobookshelf-import';
import { errorResponse } from '@/lib/server/errors/next-response';
import { serverLogger } from '@/lib/server/logger';

export const dynamic = 'force-dynamic';

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ itemId: string }> },
) {
  const ctxOrRes = await requireAuthContext(req);
  if (ctxOrRes instanceof Response) return ctxOrRes;
  if (!ctxOrRes.userId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { itemId } = await context.params;

  try {
    const cover = await fetchAudiobookshelfItemCover(itemId);
    if (!cover) {
      return NextResponse.json({ error: 'Cover not found' }, { status: 404 });
    }

    return new NextResponse(new Uint8Array(cover.body), {
      status: 200,
      headers: {
        'Content-Type': cover.contentType,
        'Cache-Control': 'private, max-age=300',
      },
    });
  } catch (error) {
    if (error instanceof AudiobookshelfImportError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return errorResponse(error, {
      logger: serverLogger,
      event: 'documents.import_audiobookshelf.cover_failed',
      msg: 'Failed to fetch Audiobookshelf cover',
      apiErrorMessage: 'Failed to load book cover',
    });
  }
}
