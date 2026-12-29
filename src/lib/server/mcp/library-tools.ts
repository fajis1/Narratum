import crypto from 'node:crypto';
import path from 'node:path';
import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import { db } from '@/db';
import {
  audiobookChapters,
  audiobookJobs,
  audiobooks,
  documentSettings,
  documents,
  userDocumentProgress,
} from '@/db/schema';
import { getAudiobookObjectBuffer, isMissingBlobError } from '@/lib/server/audiobooks/blobstore';
import { wakeAudiobookQueue } from '@/lib/server/audiobooks/worker';
import { putDocumentBlob } from '@/lib/server/documents/blobstore';
import { deleteOwnedDocument } from '@/lib/server/documents/delete-owned';
import { registerUploadedDocument } from '@/lib/server/documents/register-upload';
import { safeDocumentName, toDocumentTypeFromName } from '@/lib/server/documents/utils';
import { fetchAndParseUrl } from '@/lib/server/documents/web-loader';
import {
  findSmartAudioProfileById,
  readSmartAudioProfilesDocument,
  redactSmartAudioProfilesDocument,
} from '@/lib/server/smart-audio-profiles';
import { isS3Configured } from '@/lib/server/storage/s3';
import { runTaskNow } from '@/lib/server/tasks/engine';
import { AUDIOBOOK_ADMIN_PAUSE_REQUESTED_STATUS } from '@/lib/shared/audiobook-job-status';
import { WAITING_FOR_VOICES_STATUS } from '@/lib/shared/multi-voice';

export interface McpToolContext {
  userId: string;
  keyName: string;
  defaultClientName?: string;
}

const MAX_TEXT_DOC_BYTES = 5 * 1024 * 1024;
const ACTIVE_JOB_STATUSES = [
  'queued',
  'running',
  'paused',
  AUDIOBOOK_ADMIN_PAUSE_REQUESTED_STATUS,
  'waiting_for_pdf',
  WAITING_FOR_VOICES_STATUS,
] as const;

export const MCP_LIBRARY_TOOLS = [
  {
    name: 'narratum_list_documents',
    description: 'List documents in the authenticated user library with optional search/type filter, audiobook status, and reading progress.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Optional case-insensitive substring match against document name.' },
        type: { type: 'string', enum: ['pdf', 'epub', 'docx', 'html'], description: 'Optional document type filter.' },
        limit: { type: 'number', description: 'Maximum documents to return (1-100, default 30).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'narratum_get_document',
    description: 'Get details for a single owned document, including reading progress, audiobook record, chapters, and recent jobs.',
    inputSchema: {
      type: 'object',
      properties: {
        documentId: { type: 'string', description: 'Document ID (SHA-256 hex).' },
      },
      required: ['documentId'],
      additionalProperties: false,
    },
  },
  {
    name: 'narratum_get_reading_progress',
    description: 'Get the user most recently read documents and saved reading progress/locations.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Maximum entries to return (1-50, default 10).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'narratum_create_text_document',
    description: 'Create a new Markdown, plain text, or HTML document in the user library (max 5 MiB).',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Document title/filename (auto-appends .md if no .md/.txt/.html extension).' },
        content: { type: 'string', description: 'Document body text or markup.' },
      },
      required: ['name', 'content'],
      additionalProperties: false,
    },
  },
  {
    name: 'narratum_import_url',
    description: 'Fetch a public web article using Narratum AntiSSRF web loader, convert to Markdown, and save it to the user library.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Public HTTP or HTTPS article URL to import.' },
        title: { type: 'string', description: 'Optional title override.' },
      },
      required: ['url'],
      additionalProperties: false,
    },
  },
  {
    name: 'narratum_rename_document',
    description: 'Rename an owned document in the user library.',
    inputSchema: {
      type: 'object',
      properties: {
        documentId: { type: 'string', description: 'Document ID.' },
        name: { type: 'string', description: 'New document name (1-255 chars).' },
      },
      required: ['documentId', 'name'],
      additionalProperties: false,
    },
  },
  {
    name: 'narratum_delete_document',
    description: 'Delete an owned document from the user library. Requires confirm=true.',
    inputSchema: {
      type: 'object',
      properties: {
        documentId: { type: 'string', description: 'Document ID.' },
        confirm: { type: 'boolean', description: 'Must be true to confirm permanent deletion.' },
      },
      required: ['documentId', 'confirm'],
      additionalProperties: false,
    },
  },
  {
    name: 'narratum_list_audiobooks',
    description: 'List generated audiobooks and recent audiobook generation jobs for the authenticated user.',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', description: 'Optional job status filter (e.g. queued, running, paused, failed, completed).' },
        limit: { type: 'number', description: 'Maximum jobs/items to return (1-50, default 25).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'narratum_get_chapter_text',
    description: 'Read stored chapter text for an owned audiobook (cleaned, original, or rejected variant).',
    inputSchema: {
      type: 'object',
      properties: {
        bookId: { type: 'string', description: 'Audiobook/document ID.' },
        chapterIndex: { type: 'number', description: 'Zero-based chapter index.' },
        variant: { type: 'string', enum: ['cleaned', 'original', 'rejected'], description: 'Text variant (default: cleaned).' },
        maxChars: { type: 'number', description: 'Maximum characters to return (default 50000, max 200000).' },
      },
      required: ['bookId', 'chapterIndex'],
      additionalProperties: false,
    },
  },
  {
    name: 'narratum_manage_audiobook_job',
    description: 'Queue, resume, or cancel an audiobook generation job for an owned document.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['queue', 'cancel', 'resume'] },
        documentId: { type: 'string', description: 'Document ID.' },
        profileId: { type: 'string', description: 'Optional Smart Audio profile ID when queueing.' },
        useSmartAudio: { type: 'boolean', description: 'Enable Smart Audio cleanup when queueing (default: true).' },
      },
      required: ['action', 'documentId'],
      additionalProperties: false,
    },
  },
  {
    name: 'narratum_list_profiles',
    description: 'List the user Smart Audio profiles with redacted credential flags and MCP settings (never returns API keys or secrets).',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
] as const;

export const MCP_LIBRARY_TOOL_NAMES = new Set<string>(MCP_LIBRARY_TOOLS.map((tool) => tool.name));

function jsonText(value: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }] };
}

function toolError(message: string) {
  return { isError: true, content: [{ type: 'text' as const, text: message }] };
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function readerUrlFor(type: string, documentId: string): string {
  const base = (process.env.BASE_URL || '').trim().replace(/\/+$/u, '');
  const seg = type === 'pdf' ? 'pdf' : type === 'epub' ? 'epub' : 'html';
  const rel = `/${seg}/${encodeURIComponent(documentId)}`;
  return base ? `${base}${rel}` : rel;
}

function safeJsonParse(raw: unknown): Record<string, unknown> {
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? parsed as Record<string, unknown>
        : {};
    } catch {
      return {};
    }
  }
  return raw && typeof raw === 'object' && !Array.isArray(raw)
    ? raw as Record<string, unknown>
    : {};
}

function normalizeTextDocumentFileName(rawName: string): { name: string; contentType: string } {
  const cleaned = safeDocumentName(rawName, 'note.md');
  const ext = path.extname(cleaned).toLowerCase();
  if (ext === '.md' || ext === '.markdown') return { name: cleaned, contentType: 'text/markdown; charset=utf-8' };
  if (ext === '.txt') return { name: cleaned, contentType: 'text/plain; charset=utf-8' };
  if (ext === '.html' || ext === '.htm') return { name: cleaned, contentType: 'text/html; charset=utf-8' };
  return { name: `${cleaned}.md`, contentType: 'text/markdown; charset=utf-8' };
}

async function storeTextDocument(input: {
  userId: string;
  name: string;
  content: string;
}) {
  if (!isS3Configured()) {
    throw new Error('Document storage (S3/SeaweedFS) is not configured on this server.');
  }
  const { name, contentType } = normalizeTextDocumentFileName(input.name);
  const buffer = Buffer.from(input.content, 'utf8');
  if (buffer.byteLength === 0) {
    throw new Error('Document content cannot be empty.');
  }
  if (buffer.byteLength > MAX_TEXT_DOC_BYTES) {
    throw new Error(`Document content exceeds maximum size of ${MAX_TEXT_DOC_BYTES} bytes.`);
  }
  const documentId = crypto.createHash('sha256').update(buffer).digest('hex');
  await putDocumentBlob(documentId, buffer, contentType, null);
  const type = toDocumentTypeFromName(name);
  const doc = await registerUploadedDocument({
    documentId,
    userId: input.userId,
    namespace: null,
    name,
    type,
    size: buffer.byteLength,
    lastModified: Date.now(),
  });
  return {
    document: doc,
    readerUrl: readerUrlFor(doc.type, doc.id),
  };
}

export async function handleMcpLibraryToolCall(
  name: string,
  args: Record<string, unknown>,
  ctx: McpToolContext,
) {
  if (name === 'narratum_list_documents') {
    const query = asString(args.query)?.toLowerCase() || '';
    const typeFilter = asString(args.type)?.toLowerCase();
    const limit = Math.min(100, Math.max(1, Math.round(Number(args.limit ?? 30) || 30)));

    const [docRows, bookRows, progressRows] = await Promise.all([
      db.select().from(documents).where(eq(documents.userId, ctx.userId)).orderBy(desc(documents.lastModified)).limit(500),
      db.select({
        id: audiobooks.id,
        hasSmartAudio: audiobooks.hasSmartAudio,
        totalBytes: audiobooks.totalBytes,
      }).from(audiobooks).where(eq(audiobooks.userId, ctx.userId)),
      db.select({
        documentId: userDocumentProgress.documentId,
        progress: userDocumentProgress.progress,
        updatedAt: userDocumentProgress.updatedAt,
      }).from(userDocumentProgress).where(eq(userDocumentProgress.userId, ctx.userId)),
    ]);

    const booksById = new Map<string, { hasSmartAudio: boolean; totalBytes: number | null }>();
    for (const row of bookRows as Array<{ id: string; hasSmartAudio: boolean | null; totalBytes: number | null }>) {
      booksById.set(row.id, { hasSmartAudio: Boolean(row.hasSmartAudio), totalBytes: row.totalBytes ?? null });
    }
    const progressById = new Map<string, { progress: number | null; updatedAt: number | null }>();
    for (const row of progressRows as Array<{ documentId: string; progress: number | null; updatedAt: number | null }>) {
      progressById.set(row.documentId, {
        progress: row.progress ?? null,
        updatedAt: row.updatedAt ? Number(row.updatedAt) : null,
      });
    }

    const filtered = (docRows as Array<typeof documents.$inferSelect>)
      .filter((doc) => {
        if (typeFilter && doc.type !== typeFilter) return false;
        if (query && !doc.name.toLowerCase().includes(query)) return false;
        return true;
      })
      .slice(0, limit)
      .map((doc) => {
        const book = booksById.get(doc.id);
        const prog = progressById.get(doc.id);
        return {
          id: doc.id,
          name: doc.name,
          type: doc.type,
          size: Number(doc.size),
          lastModified: Number(doc.lastModified),
          hasAudiobook: Boolean(book),
          hasSmartAudio: Boolean(book?.hasSmartAudio),
          audiobookBytes: book?.totalBytes ?? null,
          readingProgress: prog?.progress ?? null,
          lastReadAt: prog?.updatedAt ?? null,
          readerUrl: readerUrlFor(doc.type, doc.id),
        };
      });

    return jsonText({ ok: true, count: filtered.length, documents: filtered });
  }

  if (name === 'narratum_get_document') {
    const documentId = asString(args.documentId);
    if (!documentId) return toolError('documentId is required.');

    const [doc] = await db
      .select()
      .from(documents)
      .where(and(eq(documents.id, documentId), eq(documents.userId, ctx.userId)))
      .limit(1);
    if (!doc) return toolError(`Document ${documentId} not found for this user.`);

    const [progressRows, bookRows, chapterRows, jobRows, settingsRows] = await Promise.all([
      db.select().from(userDocumentProgress).where(and(
        eq(userDocumentProgress.userId, ctx.userId),
        eq(userDocumentProgress.documentId, documentId),
      )).limit(1),
      db.select().from(audiobooks).where(and(
        eq(audiobooks.id, documentId),
        eq(audiobooks.userId, ctx.userId),
      )).limit(1),
      db.select({
        chapterIndex: audiobookChapters.chapterIndex,
        title: audiobookChapters.title,
        duration: audiobookChapters.duration,
        filePath: audiobookChapters.filePath,
      }).from(audiobookChapters).where(and(
        eq(audiobookChapters.bookId, documentId),
        eq(audiobookChapters.userId, ctx.userId),
      )).orderBy(asc(audiobookChapters.chapterIndex)),
      db.select({
        id: audiobookJobs.id,
        status: audiobookJobs.status,
        progress: audiobookJobs.progress,
        error: audiobookJobs.error,
        createdAt: audiobookJobs.createdAt,
        updatedAt: audiobookJobs.updatedAt,
      }).from(audiobookJobs).where(and(
        eq(audiobookJobs.documentId, documentId),
        eq(audiobookJobs.userId, ctx.userId),
      )).orderBy(desc(audiobookJobs.updatedAt)).limit(5),
      db.select({ dataJson: documentSettings.dataJson }).from(documentSettings).where(and(
        eq(documentSettings.documentId, documentId),
        eq(documentSettings.userId, ctx.userId),
      )).limit(1),
    ]);

    const rawSettings = safeJsonParse(settingsRows[0]?.dataJson);
    const safeSettings = {
      smartAudioEnabled: Boolean(rawSettings.smartAudioEnabled),
      smartAudioProfileId: typeof rawSettings.smartAudioProfileId === 'string' ? rawSettings.smartAudioProfileId : null,
      ttsVoice: typeof rawSettings.ttsVoice === 'string' ? rawSettings.ttsVoice : null,
      hasCharacterMap: Boolean(rawSettings.smartAudioCharacters),
    };

    const prog = progressRows[0];
    const book = bookRows[0];
    return jsonText({
      ok: true,
      document: {
        id: doc.id,
        name: doc.name,
        type: doc.type,
        size: Number(doc.size),
        lastModified: Number(doc.lastModified),
        readerUrl: readerUrlFor(doc.type, doc.id),
      },
      readingProgress: prog
        ? {
            readerType: prog.readerType,
            location: prog.location,
            progress: prog.progress,
            updatedAt: prog.updatedAt ? Number(prog.updatedAt) : null,
          }
        : null,
      audiobook: book
        ? {
            id: book.id,
            title: book.title,
            author: book.author,
            hasSmartAudio: Boolean(book.hasSmartAudio),
            totalBytes: book.totalBytes,
            duration: book.duration,
          }
        : null,
      chapters: chapterRows,
      recentJobs: jobRows,
      settings: safeSettings,
    });
  }

  if (name === 'narratum_get_reading_progress') {
    const limit = Math.min(50, Math.max(1, Math.round(Number(args.limit ?? 10) || 10)));
    const [progressRows, docRows] = await Promise.all([
      db.select().from(userDocumentProgress)
        .where(eq(userDocumentProgress.userId, ctx.userId))
        .orderBy(desc(userDocumentProgress.updatedAt))
        .limit(limit),
      db.select({ id: documents.id, name: documents.name, type: documents.type })
        .from(documents)
        .where(eq(documents.userId, ctx.userId)),
    ]);
    const docsById = new Map<string, { name: string; type: string }>();
    for (const d of docRows as Array<{ id: string; name: string; type: string }>) {
      docsById.set(d.id, { name: d.name, type: d.type });
    }
    const items = (progressRows as Array<typeof userDocumentProgress.$inferSelect>).map((row) => {
      const doc = docsById.get(row.documentId);
      const docType = doc?.type || row.readerType;
      return {
        documentId: row.documentId,
        name: doc?.name ?? row.documentId,
        type: docType,
        readerType: row.readerType,
        location: row.location,
        progress: row.progress,
        updatedAt: row.updatedAt ? Number(row.updatedAt) : null,
        readerUrl: readerUrlFor(docType, row.documentId),
      };
    });
    return jsonText({ ok: true, count: items.length, items });
  }

  if (name === 'narratum_create_text_document') {
    const rawName = asString(args.name);
    const content = typeof args.content === 'string' ? args.content : '';
    if (!rawName || !content.trim()) {
      return toolError('Both name and non-empty content are required.');
    }
    try {
      const created = await storeTextDocument({ userId: ctx.userId, name: rawName, content });
      return jsonText({ ok: true, ...created });
    } catch (error) {
      return toolError(error instanceof Error ? error.message : 'Failed to create document.');
    }
  }

  if (name === 'narratum_import_url') {
    const url = asString(args.url);
    if (!url) return toolError('url is required.');
    try {
      const parsed = await fetchAndParseUrl(url);
      const title = asString(args.title) || parsed.title || 'Web Import';
      const created = await storeTextDocument({
        userId: ctx.userId,
        name: `${title.replace(/[\\/:*?"<>|]+/g, ' ').trim()}.md`,
        content: parsed.content,
      });
      return jsonText({ ok: true, sourceUrl: url, title, ...created });
    } catch (error) {
      return toolError(error instanceof Error ? error.message : 'Failed to import URL.');
    }
  }

  if (name === 'narratum_rename_document') {
    const documentId = asString(args.documentId);
    const rawName = asString(args.name);
    if (!documentId || !rawName) return toolError('Both documentId and name are required.');
    const nextName = safeDocumentName(rawName, '').slice(0, 255);
    if (!nextName) return toolError('Invalid document name.');

    const updated = await db
      .update(documents)
      .set({ name: nextName, lastModified: Date.now() })
      .where(and(eq(documents.id, documentId), eq(documents.userId, ctx.userId)))
      .returning();
    if (updated.length === 0) return toolError(`Document ${documentId} not found for this user.`);
    const doc = updated[0];
    return jsonText({
      ok: true,
      document: {
        id: doc.id,
        name: doc.name,
        type: doc.type,
        size: Number(doc.size),
        lastModified: Number(doc.lastModified),
        readerUrl: readerUrlFor(doc.type, doc.id),
      },
    });
  }

  if (name === 'narratum_delete_document') {
    const documentId = asString(args.documentId);
    if (!documentId) return toolError('documentId is required.');
    if (args.confirm !== true) {
      return toolError('Deletion aborted: confirm must be true to permanently delete a document.');
    }
    const deleted = await deleteOwnedDocument({
      userId: ctx.userId,
      documentId,
      namespace: null,
    });
    if (!deleted) return toolError(`Document ${documentId} not found for this user.`);
    return jsonText({ ok: true, deleted: true, documentId });
  }

  if (name === 'narratum_list_audiobooks') {
    const statusFilter = asString(args.status)?.toLowerCase();
    const limit = Math.min(50, Math.max(1, Math.round(Number(args.limit ?? 25) || 25)));
    const [bookRows, jobRows, docRows] = await Promise.all([
      db.select().from(audiobooks).where(eq(audiobooks.userId, ctx.userId)).limit(200),
      db.select().from(audiobookJobs).where(eq(audiobookJobs.userId, ctx.userId)).orderBy(desc(audiobookJobs.updatedAt)).limit(100),
      db.select({ id: documents.id, name: documents.name }).from(documents).where(eq(documents.userId, ctx.userId)),
    ]);
    const names = new Map<string, string>();
    for (const d of docRows as Array<{ id: string; name: string }>) names.set(d.id, d.name);

    const jobs = (jobRows as Array<typeof audiobookJobs.$inferSelect>)
      .filter((job) => !statusFilter || job.status.toLowerCase() === statusFilter)
      .slice(0, limit)
      .map((job) => ({
        jobId: job.id,
        documentId: job.documentId,
        documentName: names.get(job.documentId) ?? job.documentId,
        status: job.status,
        progress: job.progress,
        error: job.error,
        createdAt: job.createdAt ? Number(job.createdAt) : null,
        updatedAt: job.updatedAt ? Number(job.updatedAt) : null,
      }));

    const books = (bookRows as Array<typeof audiobooks.$inferSelect>)
      .slice(0, limit)
      .map((book) => ({
        id: book.id,
        title: book.title || names.get(book.id) || book.id,
        author: book.author,
        hasSmartAudio: Boolean(book.hasSmartAudio),
        totalBytes: book.totalBytes,
        duration: book.duration,
      }));

    return jsonText({ ok: true, audiobooks: books, jobs });
  }

  if (name === 'narratum_get_chapter_text') {
    const bookId = asString(args.bookId);
    const chapterIndex = Number(args.chapterIndex);
    const variant = asString(args.variant) || 'cleaned';
    const maxChars = Math.min(200_000, Math.max(100, Math.round(Number(args.maxChars ?? 50_000) || 50_000)));
    if (!bookId || !Number.isInteger(chapterIndex) || chapterIndex < 0) {
      return toolError('Valid bookId and non-negative integer chapterIndex are required.');
    }
    if (variant !== 'cleaned' && variant !== 'original' && variant !== 'rejected') {
      return toolError('variant must be one of: cleaned, original, rejected.');
    }

    const [docRows, bookRows] = await Promise.all([
      db.select({ id: documents.id }).from(documents).where(and(eq(documents.id, bookId), eq(documents.userId, ctx.userId))).limit(1),
      db.select({ id: audiobooks.id }).from(audiobooks).where(and(eq(audiobooks.id, bookId), eq(audiobooks.userId, ctx.userId))).limit(1),
    ]);
    if (docRows.length === 0 && bookRows.length === 0) {
      return toolError(`Book ${bookId} not found for this user.`);
    }

    const prefix = String(chapterIndex + 1).padStart(4, '0');
    const fileName = variant === 'original'
      ? `${prefix}__original.txt`
      : variant === 'rejected'
        ? `${prefix}__rejected.txt`
        : `${prefix}__text.txt`;
    try {
      const buf = await getAudiobookObjectBuffer(bookId, ctx.userId, fileName, null);
      const fullText = buf.toString('utf8');
      const truncated = fullText.length > maxChars;
      return jsonText({
        ok: true,
        bookId,
        chapterIndex,
        variant,
        totalChars: fullText.length,
        truncated,
        text: truncated ? fullText.slice(0, maxChars) : fullText,
      });
    } catch (error) {
      if (isMissingBlobError(error)) {
        return toolError(`Chapter ${chapterIndex} (${variant}) text was not found.`);
      }
      throw error;
    }
  }

  if (name === 'narratum_manage_audiobook_job') {
    const action = asString(args.action);
    const documentId = asString(args.documentId);
    if (!documentId || (action !== 'queue' && action !== 'cancel' && action !== 'resume')) {
      return toolError('Valid documentId and action (queue|cancel|resume) are required.');
    }

    const [doc] = await db
      .select({ id: documents.id, name: documents.name })
      .from(documents)
      .where(and(eq(documents.id, documentId), eq(documents.userId, ctx.userId)))
      .limit(1);
    if (!doc) return toolError(`Document ${documentId} not found for this user.`);

    if (action === 'cancel') {
      const updated = await db
        .update(audiobookJobs)
        .set({ status: 'cancelled', error: 'Cancelled via MCP tool.', updatedAt: Date.now() })
        .where(and(
          eq(audiobookJobs.userId, ctx.userId),
          eq(audiobookJobs.documentId, documentId),
          inArray(audiobookJobs.status, [...ACTIVE_JOB_STATUSES]),
        ))
        .returning({ id: audiobookJobs.id });
      return jsonText({ ok: true, action, documentId, cancelledJobIds: updated.map((r: { id: string }) => r.id) });
    }

    if (action === 'resume') {
      const jobs = await db
        .select()
        .from(audiobookJobs)
        .where(and(eq(audiobookJobs.userId, ctx.userId), eq(audiobookJobs.documentId, documentId)))
        .orderBy(desc(audiobookJobs.updatedAt))
        .limit(1);
      if (jobs.length === 0) return toolError('No existing audiobook job found to resume for this document.');
      const target = jobs[0];
      await db
        .update(audiobookJobs)
        .set({ status: 'queued', error: null, updatedAt: Date.now() })
        .where(and(eq(audiobookJobs.id, target.id), eq(audiobookJobs.userId, ctx.userId)));
      wakeAudiobookQueue();
      void runTaskNow('process-audiobook-queue').catch(() => {});
      return jsonText({ ok: true, action, documentId, jobId: target.id, status: 'queued' });
    }

    // queue
    const existingActive = await db
      .select({ id: audiobookJobs.id, status: audiobookJobs.status })
      .from(audiobookJobs)
      .where(and(
        eq(audiobookJobs.userId, ctx.userId),
        eq(audiobookJobs.documentId, documentId),
        inArray(audiobookJobs.status, [...ACTIVE_JOB_STATUSES]),
      ))
      .limit(1);
    if (existingActive.length > 0) {
      return jsonText({
        ok: true,
        action,
        documentId,
        alreadyActive: true,
        jobId: existingActive[0].id,
        status: existingActive[0].status,
      });
    }

    const profilesDoc = await readSmartAudioProfilesDocument(ctx.userId);
    const requestedProfileId = asString(args.profileId) || profilesDoc.selectedProfileId;
    const profile = findSmartAudioProfileById(profilesDoc, requestedProfileId);
    const now = Date.now();
    const jobId = crypto.randomUUID();
    const settings = {
      smartAudio: args.useSmartAudio !== false,
      smartAudioProfileId: profile?.id || null,
      format: 'm4b',
    };
    await db.insert(audiobookJobs).values({
      id: jobId,
      userId: ctx.userId,
      documentId,
      status: 'queued',
      progress: 0,
      settingsJson: JSON.stringify(settings),
      createdAt: now,
      updatedAt: now,
    });
    wakeAudiobookQueue();
    void runTaskNow('process-audiobook-queue').catch(() => {});
    return jsonText({ ok: true, action, documentId, jobId, status: 'queued', profileId: profile?.id || null });
  }

  if (name === 'narratum_list_profiles') {
    const doc = redactSmartAudioProfilesDocument(await readSmartAudioProfilesDocument(ctx.userId));
    return jsonText({
      ok: true,
      selectedProfileId: doc.selectedProfileId,
      profiles: doc.profiles.map((profile) => ({
        id: profile.id,
        name: profile.name,
        selected: profile.id === doc.selectedProfileId,
        workerMode: profile.workerMode ?? 'standard',
        aiModel: profile.aiModel,
        pronunciationAiModel: profile.pronunciationAiModel ?? profile.aiModel,
        useMcpAgent: profile.useMcpAgent === true,
        mcpPreferredAgent: profile.mcpPreferredAgent ?? 'auto',
        mcpFallbackToApi: profile.mcpFallbackToApi !== false,
        geminiApiKeyConfigured: Boolean(profile.geminiApiKeyConfigured),
        backupGeminiApiKeyConfigured: Boolean(profile.backupGeminiApiKeyConfigured),
        groqApiKeyConfigured: Boolean(profile.groqApiKeyConfigured),
        pronunciationCount: Object.keys(profile.pronunciations || {}).length,
      })),
    });
  }

  return toolError(`Unknown tool: ${name}`);
}
