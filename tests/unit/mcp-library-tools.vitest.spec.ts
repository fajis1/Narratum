import { describe, expect, it, vi, beforeEach } from 'vitest';

const testDb = vi.hoisted(() => ({ sqlite: null as unknown as import('better-sqlite3').Database }));
const mocks = vi.hoisted(() => ({
  putDocumentBlob: vi.fn().mockResolvedValue(undefined),
  registerUploadedDocument: vi.fn(),
  deleteOwnedDocument: vi.fn(),
  fetchAndParseUrl: vi.fn(),
  getAudiobookObjectBuffer: vi.fn(),
  wakeAudiobookQueue: vi.fn(),
  runTaskNow: vi.fn().mockResolvedValue(undefined),
  readSmartAudioProfilesDocument: vi.fn(),
}));

vi.mock('@/db', async () => {
  const { default: Database } = await import('better-sqlite3');
  const { drizzle } = await import('drizzle-orm/better-sqlite3');
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  sqlite.exec(`
    CREATE TABLE user (id text PRIMARY KEY NOT NULL, name text NOT NULL DEFAULT 'Test', email text NOT NULL UNIQUE);
    INSERT INTO user (id, name, email) VALUES ('user-a', 'Alice', 'a@example.com');
    INSERT INTO user (id, name, email) VALUES ('user-b', 'Bob', 'b@example.com');
    CREATE TABLE documents (
      id text NOT NULL,
      user_id text NOT NULL REFERENCES user(id) ON DELETE cascade,
      name text NOT NULL,
      type text NOT NULL,
      size integer NOT NULL,
      last_modified integer NOT NULL,
      file_path text NOT NULL,
      created_at integer DEFAULT 0,
      PRIMARY KEY (id, user_id)
    );
    CREATE TABLE audiobooks (
      id text NOT NULL,
      user_id text NOT NULL REFERENCES user(id) ON DELETE cascade,
      title text NOT NULL,
      author text,
      description text,
      cover_path text,
      duration real DEFAULT 0,
      has_smart_audio integer DEFAULT 0,
      total_bytes integer DEFAULT 0,
      created_at integer DEFAULT 0,
      PRIMARY KEY (id, user_id)
    );
    CREATE TABLE audiobook_chapters (
      id text PRIMARY KEY NOT NULL,
      book_id text NOT NULL,
      user_id text NOT NULL REFERENCES user(id) ON DELETE cascade,
      chapter_index integer NOT NULL,
      title text NOT NULL,
      duration real,
      file_path text NOT NULL,
      created_at integer DEFAULT 0
    );
    CREATE TABLE audiobook_jobs (
      id text PRIMARY KEY NOT NULL,
      document_id text NOT NULL,
      user_id text NOT NULL REFERENCES user(id) ON DELETE cascade,
      status text NOT NULL,
      progress integer NOT NULL DEFAULT 0,
      error text,
      settings_json text,
      started_at integer,
      completed_at integer,
      created_at integer DEFAULT 0,
      updated_at integer DEFAULT 0
    );
    CREATE TABLE document_settings (
      document_id text NOT NULL,
      user_id text NOT NULL REFERENCES user(id) ON DELETE cascade,
      data_json text NOT NULL DEFAULT '{}',
      client_updated_at_ms integer NOT NULL DEFAULT 0,
      created_at integer DEFAULT 0,
      updated_at integer DEFAULT 0,
      PRIMARY KEY (document_id, user_id)
    );
    CREATE TABLE user_document_progress (
      user_id text NOT NULL REFERENCES user(id) ON DELETE cascade,
      document_id text NOT NULL,
      reader_type text NOT NULL,
      location text NOT NULL,
      progress real,
      client_updated_at_ms integer NOT NULL DEFAULT 0,
      created_at integer DEFAULT 0,
      updated_at integer DEFAULT 0,
      PRIMARY KEY (user_id, document_id)
    );
    CREATE TABLE mcp_ai_tasks (
      id text PRIMARY KEY NOT NULL, user_id text NOT NULL, task_type text NOT NULL,
      status text NOT NULL DEFAULT 'pending', priority integer NOT NULL DEFAULT 0,
      system_instruction text, prompt text NOT NULL, response_mime_type text NOT NULL DEFAULT 'text/plain',
      response_schema_json text, attachments_json text, metadata_json text, claimed_by text,
      claimed_at integer, lease_expires_at integer, result_text text, model_used text, error text,
      expires_at integer NOT NULL, created_at integer NOT NULL DEFAULT 0, updated_at integer NOT NULL DEFAULT 0, completed_at integer
    );
    CREATE TABLE mcp_clients (
      id text PRIMARY KEY NOT NULL, user_id text NOT NULL, client_name text NOT NULL,
      agent_type text NOT NULL DEFAULT 'mcp', client_version text, model text,
      last_seen_at integer NOT NULL, created_at integer NOT NULL DEFAULT 0
    );
  `);
  testDb.sqlite = sqlite;
  return { db: drizzle(sqlite) };
});

vi.mock('@/lib/server/storage/s3', () => ({ isS3Configured: () => true }));
vi.mock('@/lib/server/documents/blobstore', () => ({ putDocumentBlob: mocks.putDocumentBlob }));
vi.mock('@/lib/server/documents/register-upload', () => ({ registerUploadedDocument: mocks.registerUploadedDocument }));
vi.mock('@/lib/server/documents/delete-owned', () => ({ deleteOwnedDocument: mocks.deleteOwnedDocument }));
vi.mock('@/lib/server/documents/web-loader', () => ({ fetchAndParseUrl: mocks.fetchAndParseUrl }));
vi.mock('@/lib/server/audiobooks/blobstore', () => ({
  getAudiobookObjectBuffer: mocks.getAudiobookObjectBuffer,
  isMissingBlobError: (e: unknown) => Boolean((e as { code?: string })?.code === 'ENOENT'),
}));
vi.mock('@/lib/server/audiobooks/worker', () => ({ wakeAudiobookQueue: mocks.wakeAudiobookQueue }));
vi.mock('@/lib/server/tasks/engine', () => ({ runTaskNow: mocks.runTaskNow }));
vi.mock('@/lib/server/smart-audio-profiles', () => ({
  readSmartAudioProfilesDocument: mocks.readSmartAudioProfilesDocument,
  findSmartAudioProfileById: (doc: { profiles: Array<{ id: string }> }, id: string) =>
    doc.profiles.find((p) => p.id === id) || doc.profiles[0] || null,
  redactSmartAudioProfilesDocument: (doc: { selectedProfileId: string; profiles: Array<Record<string, unknown>> }) => ({
    selectedProfileId: doc.selectedProfileId,
    profiles: doc.profiles.map((p) => ({
      ...p,
      geminiApiKey: undefined,
      backupGeminiApiKey: undefined,
      groqApiKey: undefined,
      googleCloudServiceAccountJson: undefined,
      geminiApiKeyConfigured: Boolean(p.geminiApiKey),
      backupGeminiApiKeyConfigured: Boolean(p.backupGeminiApiKey),
      groqApiKeyConfigured: Boolean(p.groqApiKey),
    })),
  }),
}));

import { handleMcpJsonRpc } from '@/lib/server/mcp/protocol';
import { isAllowedMcpOrigin } from '@/lib/server/mcp/origin';

async function callTool(userId: string, name: string, args: Record<string, unknown> = {}) {
  const res = await handleMcpJsonRpc({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name, arguments: args },
  }, { userId, keyName: 'test-key' });
  const body = res.body as { result: { isError?: boolean; content: Array<{ text: string }> } };
  return {
    isError: Boolean(body.result.isError),
    text: body.result.content[0]?.text || '',
    json: () => JSON.parse(body.result.content[0]?.text || '{}'),
  };
}

describe('MCP library, reading, audiobook, profile tools & origin guard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    testDb.sqlite.exec(`
      DELETE FROM user_document_progress;
      DELETE FROM document_settings;
      DELETE FROM audiobook_jobs;
      DELETE FROM audiobook_chapters;
      DELETE FROM audiobooks;
      DELETE FROM documents;
      INSERT INTO documents (id, user_id, name, type, size, last_modified, file_path)
      VALUES ('doc-a', 'user-a', 'Gospel Study.pdf', 'pdf', 1024, 2000, 'doc-a'),
             ('doc-b', 'user-b', 'Private B.epub', 'epub', 2048, 3000, 'doc-b');
      INSERT INTO user_document_progress (user_id, document_id, reader_type, location, progress, updated_at)
      VALUES ('user-a', 'doc-a', 'pdf', 'page-5', 0.42, 5000);
      INSERT INTO audiobooks (id, user_id, title, author, has_smart_audio, total_bytes, duration)
      VALUES ('doc-a', 'user-a', 'Gospel Study', 'Seekins', 1, 99999, 120.5);
      INSERT INTO audiobook_chapters (id, book_id, user_id, chapter_index, title, duration, file_path)
      VALUES ('ch-0', 'doc-a', 'user-a', 0, 'Intro', 120.5, '0001__Intro.m4b');
    `);
    mocks.readSmartAudioProfilesDocument.mockResolvedValue({
      selectedProfileId: 'prof-1',
      profiles: [{
        id: 'prof-1',
        name: 'Scholar',
        workerMode: 'scholar',
        aiModel: 'gemini-3.1-flash-lite',
        pronunciationAiModel: 'gemini-3.8-flash',
        geminiApiKey: 'SUPER_SECRET_PRIMARY',
        backupGeminiApiKey: 'SUPER_SECRET_BACKUP',
        groqApiKey: 'SUPER_SECRET_GROQ',
        googleCloudServiceAccountJson: '{"private_key":"SECRET"}',
        useMcpAgent: true,
        mcpPreferredAgent: 'antigravity',
        mcpFallbackToApi: true,
        pronunciations: { logos: '/loʊɡɑs/' },
      }],
    });
  });

  it('exposes all library tools alongside AI-worker queue tools in tools/list', async () => {
    const res = await handleMcpJsonRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { userId: 'user-a', keyName: 'k' });
    const names = (res.body as { result: { tools: Array<{ name: string }> } }).result.tools.map((t) => t.name);
    expect(names).toContain('narratum_claim_next_task');
    expect(names).toContain('narratum_list_documents');
    expect(names).toContain('narratum_get_document');
    expect(names).toContain('narratum_get_reading_progress');
    expect(names).toContain('narratum_create_text_document');
    expect(names).toContain('narratum_import_url');
    expect(names).toContain('narratum_rename_document');
    expect(names).toContain('narratum_delete_document');
    expect(names).toContain('narratum_list_audiobooks');
    expect(names).toContain('narratum_get_chapter_text');
    expect(names).toContain('narratum_manage_audiobook_job');
    expect(names).toContain('narratum_list_profiles');
  });

  it('enforces user isolation for list, get, progress, and rename', async () => {
    const listA = (await callTool('user-a', 'narratum_list_documents', { query: 'gospel' })).json();
    expect(listA.count).toBe(1);
    expect(listA.documents[0].id).toBe('doc-a');
    expect(listA.documents[0].hasSmartAudio).toBe(true);
    expect(listA.documents[0].readingProgress).toBe(0.42);

    const crossGet = await callTool('user-b', 'narratum_get_document', { documentId: 'doc-a' });
    expect(crossGet.isError).toBe(true);

    const progA = (await callTool('user-a', 'narratum_get_reading_progress')).json();
    expect(progA.items[0].location).toBe('page-5');

    const renamed = (await callTool('user-a', 'narratum_rename_document', { documentId: 'doc-a', name: 'Renamed.pdf' })).json();
    expect(renamed.document.name).toBe('Renamed.pdf');
  });

  it('creates text docs, imports URLs, and gates deletion behind confirm=true', async () => {
    mocks.registerUploadedDocument.mockImplementation(async (input) => ({
      id: input.documentId,
      name: input.name,
      type: input.type,
      size: input.size,
      lastModified: input.lastModified,
      scope: 'user',
    }));
    const created = (await callTool('user-a', 'narratum_create_text_document', { name: 'Notes', content: '# Hello' })).json();
    expect(created.document.name).toBe('Notes.md');
    expect(mocks.putDocumentBlob).toHaveBeenCalledTimes(1);

    mocks.fetchAndParseUrl.mockResolvedValue({ title: 'Article', content: '# Body' });
    const imported = (await callTool('user-a', 'narratum_import_url', { url: 'https://example.com/post' })).json();
    expect(imported.ok).toBe(true);
    expect(imported.document.name).toBe('Article.md');

    const blockedDelete = await callTool('user-a', 'narratum_delete_document', { documentId: 'doc-a', confirm: false });
    expect(blockedDelete.isError).toBe(true);
    expect(mocks.deleteOwnedDocument).not.toHaveBeenCalled();

    mocks.deleteOwnedDocument.mockResolvedValue(true);
    const deleted = (await callTool('user-a', 'narratum_delete_document', { documentId: 'doc-a', confirm: true })).json();
    expect(deleted.deleted).toBe(true);
  });

  it('lists audiobooks, reads chapter text, manages jobs, and redacts profiles', async () => {
    mocks.getAudiobookObjectBuffer.mockResolvedValue(Buffer.from('Chapter one cleaned text', 'utf8'));
    const ch = (await callTool('user-a', 'narratum_get_chapter_text', { bookId: 'doc-a', chapterIndex: 0 })).json();
    expect(ch.text).toBe('Chapter one cleaned text');

    const queued = (await callTool('user-a', 'narratum_manage_audiobook_job', { action: 'queue', documentId: 'doc-a' })).json();
    expect(queued.status).toBe('queued');
    expect(mocks.wakeAudiobookQueue).toHaveBeenCalled();

    const listJobs = (await callTool('user-a', 'narratum_list_audiobooks')).json();
    expect(listJobs.jobs).toHaveLength(1);
    expect(listJobs.audiobooks).toHaveLength(1);

    const cancelled = (await callTool('user-a', 'narratum_manage_audiobook_job', { action: 'cancel', documentId: 'doc-a' })).json();
    expect(cancelled.cancelledJobIds).toContain(queued.jobId);

    const resumed = (await callTool('user-a', 'narratum_manage_audiobook_job', { action: 'resume', documentId: 'doc-a' })).json();
    expect(resumed.status).toBe('queued');

    const profilesText = (await callTool('user-a', 'narratum_list_profiles')).text;
    expect(profilesText).not.toContain('SUPER_SECRET');
    expect(profilesText).not.toContain('private_key');
    const profiles = JSON.parse(profilesText);
    expect(profiles.profiles[0].geminiApiKeyConfigured).toBe(true);
    expect(profiles.profiles[0].useMcpAgent).toBe(true);
  });

  it('validates Origin header to block cross-site browser requests while allowing CLI clients', () => {
    expect(isAllowedMcpOrigin({ headers: new Headers({ host: 'reader.example.com' }) })).toBe(true);
    expect(isAllowedMcpOrigin({ headers: new Headers({ host: 'reader.example.com', origin: 'https://reader.example.com', 'x-forwarded-proto': 'https' }) })).toBe(true);
    expect(isAllowedMcpOrigin({ headers: new Headers({ host: 'reader.example.com', origin: 'https://evil.attacker.test', 'x-forwarded-proto': 'https' }) })).toBe(false);
  });
});
