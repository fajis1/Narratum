import { beforeEach, describe, expect, test, vi } from 'vitest';
import { NextRequest } from 'next/server';
import {
  applyMcpSetupPromptDismissToData,
  MCP_SETUP_PROMPT_VERSION,
  readMcpSetupPromptState,
} from '@/lib/server/smart-audio-profiles';

const mocks = vi.hoisted(() => ({
  requireAuthContext: vi.fn(),
  listUserMcpClients: vi.fn(),
  getUserMcpTaskSummary: vi.fn(),
  readMcpSetupPromptStateForUser: vi.fn(),
  saveMcpSetupPromptDismissedForUser: vi.fn(),
  dbSelect: vi.fn(),
}));

vi.mock('@/lib/server/auth/auth', () => ({
  requireAuthContext: mocks.requireAuthContext,
}));
vi.mock('@/lib/server/mcp/queue', () => ({
  listUserMcpClients: mocks.listUserMcpClients,
  getUserMcpTaskSummary: mocks.getUserMcpTaskSummary,
  cancelActiveUserMcpTasks: vi.fn(),
}));
vi.mock('@/lib/server/smart-audio-profiles', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/server/smart-audio-profiles')>();
  return {
    ...actual,
    readMcpSetupPromptStateForUser: mocks.readMcpSetupPromptStateForUser,
    saveMcpSetupPromptDismissedForUser: mocks.saveMcpSetupPromptDismissedForUser,
  };
});
vi.mock('@/db', () => ({
  db: {
    select: mocks.dbSelect,
  },
}));

describe('MCP setup prompt preference helpers', () => {
  test('defaults to null state when unset and persists dismiss without touching other data', () => {
    const data: Record<string, unknown> = {
      unrelated: 'keep-me',
      smartAudioProfiles: {
        selectedProfileId: 'p1',
        profiles: [
          {
            id: 'p1',
            name: 'Scholar',
            geminiApiKey: 'secret-key',
            customTtsPrompt: 'keep-prompt',
          },
        ],
      },
    };

    expect(readMcpSetupPromptState(data)).toEqual({ dismissedAt: null, version: null });

    const state = applyMcpSetupPromptDismissToData(data, 1_750_000_000_000);
    expect(state).toEqual({
      dismissedAt: 1_750_000_000_000,
      version: MCP_SETUP_PROMPT_VERSION,
    });
    expect(readMcpSetupPromptState(data)).toEqual(state);
    expect(data.unrelated).toBe('keep-me');
    const profiles = (data.smartAudioProfiles as { profiles: Array<Record<string, unknown>> }).profiles;
    expect(profiles[0].geminiApiKey).toBe('secret-key');
    expect(profiles[0].customTtsPrompt).toBe('keep-prompt');
  });
});

describe('/api/user/mcp/status setup prompt endpoints', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireAuthContext.mockResolvedValue({ userId: 'user-1' });
    mocks.listUserMcpClients.mockResolvedValue([]);
    mocks.getUserMcpTaskSummary.mockResolvedValue({
      counts: { pending: 0, claimed: 0, completed: 0, failed: 0 },
      recentTasks: [],
    });
    mocks.readMcpSetupPromptStateForUser.mockResolvedValue({ dismissedAt: null, version: null });
    mocks.saveMcpSetupPromptDismissedForUser.mockResolvedValue({
      dismissedAt: 1_750_000_000_000,
      version: MCP_SETUP_PROMPT_VERSION,
    });
    mocks.dbSelect.mockReturnValue({
      from: () => ({
        where: () => ({
          limit: async () => [],
        }),
      }),
    });
  });

  test('GET reports setupPromptAvailable accurately based on dismiss state and connected clients', async () => {
    const { GET } = await import('@/app/api/user/mcp/status/route');

    const availableRes = await GET(new NextRequest('http://localhost/api/user/mcp/status'));
    expect(availableRes.status).toBe(200);
    const availableBody = await availableRes.json();
    expect(availableBody.setupPromptAvailable).toBe(true);
    expect(availableBody.setupPromptDismissedAt).toBeNull();

    mocks.readMcpSetupPromptStateForUser.mockResolvedValue({
      dismissedAt: 1_750_000_000_000,
      version: MCP_SETUP_PROMPT_VERSION,
    });
    const dismissedRes = await GET(new NextRequest('http://localhost/api/user/mcp/status'));
    const dismissedBody = await dismissedRes.json();
    expect(dismissedBody.setupPromptAvailable).toBe(false);
    expect(dismissedBody.setupPromptDismissedAt).toBe(1_750_000_000_000);

    mocks.readMcpSetupPromptStateForUser.mockResolvedValue({ dismissedAt: null, version: null });
    mocks.listUserMcpClients.mockResolvedValue([{ clientName: 'codex-1', agentType: 'codex', online: true }]);
    const connectedRes = await GET(new NextRequest('http://localhost/api/user/mcp/status'));
    const connectedBody = await connectedRes.json();
    expect(connectedBody.setupPromptAvailable).toBe(false);
  });

  test('GET and POST enforce auth, POST dismisses and rejects invalid actions', async () => {
    const denied = new Response('Unauthorized', { status: 401 });
    mocks.requireAuthContext.mockResolvedValue(denied);
    const { GET, POST } = await import('@/app/api/user/mcp/status/route');

    expect(await GET(new NextRequest('http://localhost/api/user/mcp/status'))).toBe(denied);
    expect(await POST(new NextRequest('http://localhost/api/user/mcp/status', {
      method: 'POST',
      body: JSON.stringify({ action: 'dismiss' }),
    }))).toBe(denied);

    mocks.requireAuthContext.mockResolvedValue({ userId: 'user-1' });
    const badRes = await POST(new NextRequest('http://localhost/api/user/mcp/status', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'unknown' }),
    }));
    expect(badRes.status).toBe(400);

    const okRes = await POST(new NextRequest('http://localhost/api/user/mcp/status', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'dismiss' }),
    }));
    expect(okRes.status).toBe(200);
    const okBody = await okRes.json();
    expect(okBody).toEqual({
      ok: true,
      setupPromptDismissedAt: 1_750_000_000_000,
      setupPromptAvailable: false,
    });
    expect(mocks.saveMcpSetupPromptDismissedForUser).toHaveBeenCalledWith('user-1');
  });
});
