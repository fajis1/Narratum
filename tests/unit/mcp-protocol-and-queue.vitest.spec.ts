import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import {
  normalizeMcpJsonResult,
  stripMarkdownCodeFences,
  clampMcpClaimTimeoutSec,
  clampMcpExecutionTimeoutSec,
  normalizeMcpPreferredAgent,
} from '@/lib/server/mcp/types';
import {
  academicPreClean,
  parseSmartAudioCleanupResponse,
} from '@/lib/server/mcp/smart-audio-cleanup';
import { extractBearerToken, hashApiKey } from '@/lib/server/auth/api-key';

const testDb = vi.hoisted(() => ({ sqlite: null as unknown as import('better-sqlite3').Database }));

vi.mock('@/db', async () => {
  const { default: Database } = await import('better-sqlite3');
  const { drizzle } = await import('drizzle-orm/better-sqlite3');
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  sqlite.exec(`
    CREATE TABLE user (
      id text PRIMARY KEY NOT NULL,
      name text NOT NULL DEFAULT 'Test',
      email text NOT NULL UNIQUE
    );
    INSERT INTO user (id, name, email) VALUES ('user-a', 'Alice', 'a@example.com');
    INSERT INTO user (id, name, email) VALUES ('user-b', 'Bob', 'b@example.com');
  `);
  const migrationPath = path.join(process.cwd(), 'drizzle', 'sqlite', '0020_add_mcp_ai_tables.sql');
  const migrationSql = fs.readFileSync(migrationPath, 'utf8').replaceAll('--> statement-breakpoint', ';');
  sqlite.exec(migrationSql);
  testDb.sqlite = sqlite;
  return { db: drizzle(sqlite) };
});

import { handleMcpJsonRpc } from '@/lib/server/mcp/protocol';
import {
  claimNextMcpTask,
  enqueueMcpTask,
  listUserMcpClients,
  submitMcpTaskResult,
} from '@/lib/server/mcp/queue';

describe('MCP protocol, queue, and helpers (real SQLite)', () => {
  beforeEach(() => {
    testDb.sqlite.exec('DELETE FROM mcp_ai_tasks; DELETE FROM mcp_clients;');
  });

  it('extracts and hashes bearer tokens safely', () => {
    expect(extractBearerToken('Bearer or_live_abc123')).toBe('or_live_abc123');
    expect(extractBearerToken('Basic abc')).toBeNull();
    expect(extractBearerToken(null)).toBeNull();
    expect(hashApiKey('or_live_abc123')).toMatch(/^[0-9a-f]{64}$/);
  });

  it('normalizes JSON results and strips code fences', () => {
    expect(stripMarkdownCodeFences('```json\n{"ok":true}\n```')).toBe('{"ok":true}');
    expect(normalizeMcpJsonResult('```json\n{"ok":true}\n```')).toEqual({ ok: true, text: '{"ok":true}' });
    expect(normalizeMcpJsonResult('not json').ok).toBe(false);
  });

  it('clamps timeouts and normalizes agent preference', () => {
    expect(clampMcpClaimTimeoutSec(1)).toBe(5);
    expect(clampMcpClaimTimeoutSec(999)).toBe(300);
    expect(clampMcpExecutionTimeoutSec(5)).toBe(30);
    expect(clampMcpExecutionTimeoutSec(9999)).toBe(900);
    expect(normalizeMcpPreferredAgent('codex')).toBe('codex');
    expect(normalizeMcpPreferredAgent('antigravity')).toBe('antigravity');
    expect(normalizeMcpPreferredAgent('unknown')).toBe('auto');
  });

  it('handles initialize, ping, tools/list, and prompts/get', async () => {
    const ctx = { userId: 'user-a', keyName: 'laptop' };
    const initRes = await handleMcpJsonRpc({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', clientInfo: { name: 'codex-cli', version: '0.1' } },
    }, ctx);
    expect(initRes.status).toBe(200);
    expect((initRes.body as { result: { protocolVersion: string } }).result.protocolVersion).toBe('2025-03-26');

    const clients = await listUserMcpClients('user-a');
    expect(clients).toHaveLength(1);
    expect(clients[0].online).toBe(true);
    expect(clients[0].agentType).toBe('codex');

    const toolsRes = await handleMcpJsonRpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, ctx);
    const tools = (toolsRes.body as { result: { tools: Array<{ name: string }> } }).result.tools.map((t) => t.name);
    expect(tools).toContain('narratum_claim_next_task');
    expect(tools).toContain('narratum_submit_task_result');
    expect(tools).toContain('narratum_fail_task');

    const promptRes = await handleMcpJsonRpc({
      jsonrpc: '2.0',
      id: 3,
      method: 'prompts/get',
      params: { name: 'process_narratum_queue', arguments: { agentType: 'codex' } },
    }, ctx);
    expect((promptRes.body as { result: { messages: unknown[] } }).result.messages).toHaveLength(1);
  });

  it('enforces per-user task isolation, validates JSON submission, and prevents double-claim', async () => {
    const taskId = await enqueueMcpTask({
      userId: 'user-a',
      taskType: 'batch_refine',
      prompt: 'Refine this',
      responseMimeType: 'application/json',
      expiresInMs: 60_000,
    });

    expect(await claimNextMcpTask({ userId: 'user-b', clientName: 'other' })).toBeNull();

    const claimed = await claimNextMcpTask({ userId: 'user-a', clientName: 'owner', agentType: 'codex' });
    expect(claimed?.id).toBe(taskId);
    expect(await claimNextMcpTask({ userId: 'user-a', clientName: 'owner-2', agentType: 'codex' })).toBeNull();

    const wrongUserSubmit = await submitMcpTaskResult({
      userId: 'user-b',
      taskId,
      resultText: '{"ok":true}',
    });
    expect(wrongUserSubmit.ok).toBe(false);

    const invalid = await submitMcpTaskResult({
      userId: 'user-a',
      taskId,
      resultText: 'not-valid-json',
    });
    expect(invalid.ok).toBe(false);

    const valid = await submitMcpTaskResult({
      userId: 'user-a',
      taskId,
      resultText: '```json\n{"refinedText":"hi","reviewPriority":"low","reviewFlags":[],"reviewNote":"ok"}\n```',
      modelUsed: 'codex',
    });
    expect(valid).toEqual({ ok: true, taskId, status: 'completed' });
    const row = testDb.sqlite.prepare('SELECT status, result_text FROM mcp_ai_tasks WHERE id = ?').get(taskId) as {
      status: string;
      result_text: string;
    };
    expect(row.status).toBe('completed');
    expect(row.result_text).toBe('{"refinedText":"hi","reviewPriority":"low","reviewFlags":[],"reviewNote":"ok"}');
  });

  it('releases expired leases back to pending and allows reclaim', async () => {
    const taskId = await enqueueMcpTask({
      userId: 'user-a',
      taskType: 'smart_audio_cleanup',
      prompt: 'Clean me',
      expiresInMs: 120_000,
    });
    await claimNextMcpTask({ userId: 'user-a', clientName: 'worker-1' });
    testDb.sqlite.prepare('UPDATE mcp_ai_tasks SET lease_expires_at = ? WHERE id = ?').run(Date.now() - 1000, taskId);

    const reclaimed = await claimNextMcpTask({ userId: 'user-a', clientName: 'worker-2' });
    expect(reclaimed?.id).toBe(taskId);
  });

  it('ports academicPreClean and smart audio cleanup parsing faithfully', () => {
    const pre = academicPreClean('See Gen 1:1-3 and v. 4, cf. e.g. text.', { 'e.g.': 'for example' }, { Gen: 'Genesis' });
    expect(pre).toBe('See Genesis chapter 1 verse 1 through 3 and verse 4, cf. for example text.');

    const parsed = parseSmartAudioCleanupResponse(
      'Hello world.',
      'Hello [read](/rɛd/) world.\n\n[CHAPTER_TITLE: Opening Greeting]',
    );
    expect(parsed.outcome).toBe('cleaned');
    expect(parsed.chapter_title).toBe('Opening Greeting');
    expect(parsed.cleaned_text).toBe('Hello [read](/rɛd/) world.');

    const heteronym = parseSmartAudioCleanupResponse('x', 'The [wind](!/wɪnd/) blew.');
    expect(heteronym.cleaned_text).toBe('The [wind](/wɪnd/) blew.');

    const omitted = parseSmartAudioCleanupResponse('Index', '[OMIT]');
    expect(omitted.outcome).toBe('omitted');
    expect(omitted.cleaned_text).toBe('');
  });
});
