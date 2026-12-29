import { describe, expect, it, vi, beforeEach } from 'vitest';
import { McpTaskFallbackError } from '@/lib/server/mcp/types';

const dispatchMock = vi.hoisted(() => vi.fn());

vi.mock('@/lib/server/mcp/queue', () => ({
  dispatchMcpTextTask: dispatchMock,
}));

vi.mock('@/lib/server/logger', () => ({
  serverLogger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

import { runTextAiWithMcpFallback } from '@/lib/server/mcp/text-ai-router';
import { mergeStoredSmartAudioProfileSecrets, redactSmartAudioProfileSecrets } from '@/lib/server/smart-audio-profiles';
import type { SmartAudioProfile } from '@/types/client';

const baseProfile: SmartAudioProfile = {
  id: 'p1',
  name: 'Test',
  aiModel: 'gemini-3.1-flash-lite',
  customTtsPrompt: '',
  abbreviations: {},
  pronunciations: {},
  books: {},
  useMcpAgent: true,
  mcpPreferredAgent: 'codex',
  mcpFallbackToApi: true,
  mcpClaimTimeoutSec: 15,
  mcpExecutionTimeoutSec: 120,
};

describe('MCP text-AI router and profile settings', () => {
  beforeEach(() => {
    dispatchMock.mockReset();
  });

  it('completes via MCP without calling API fallback or needing a Gemini key', async () => {
    dispatchMock.mockResolvedValue({
      taskId: 'mcp_1',
      text: '{"ok":true}',
      modelUsed: 'codex:gpt-6.2-sol',
      claimedBy: 'laptop',
      latencyMs: 120,
    });
    const runApiFallback = vi.fn();

    const result = await runTextAiWithMcpFallback({
      userId: 'user-1',
      profile: baseProfile,
      taskType: 'metadata_inference',
      prompt: 'Infer title',
      responseMimeType: 'application/json',
      hasApiFallback: false,
      runApiFallback,
    });

    expect(result.provider).toBe('mcp');
    expect(result.usedModel).toBe('codex:gpt-6.2-sol');
    expect(runApiFallback).not.toHaveBeenCalled();
    const json = await result.response.json();
    expect(json.candidates[0].content.parts[0].text).toBe('{"ok":true}');
  });

  it('falls back to Gemini API when MCP fails or is offline', async () => {
    dispatchMock.mockRejectedValue(new McpTaskFallbackError('mcp_offline', 'No MCP client online'));
    const onFallback = vi.fn();
    const runApiFallback = vi.fn().mockResolvedValue({
      response: new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'from-api' }] } }] }), { status: 200 }),
      usedModel: 'gemini-3.8-flash',
      usedBackup: false,
    });

    const result = await runTextAiWithMcpFallback({
      userId: 'user-1',
      profile: baseProfile,
      taskType: 'batch_refine',
      prompt: 'Refine',
      hasApiFallback: true,
      onFallback,
      runApiFallback,
    });

    expect(result.provider).toBe('gemini_api');
    expect(result.usedModel).toBe('gemini-3.8-flash');
    expect(onFallback).toHaveBeenCalledTimes(1);
    expect(runApiFallback).toHaveBeenCalledTimes(1);
  });

  it('throws clearly when MCP fails and fallback is disabled or no API key exists', async () => {
    dispatchMock.mockRejectedValue(new McpTaskFallbackError('mcp_claim_timeout', 'Timed out waiting for claim'));
    await expect(runTextAiWithMcpFallback({
      userId: 'user-1',
      profile: { ...baseProfile, mcpFallbackToApi: false },
      taskType: 'batch_refine',
      prompt: 'Refine',
      hasApiFallback: true,
      runApiFallback: vi.fn(),
    })).rejects.toThrow(/mcp_claim_timeout/);
  });

  it('preserves and redacts MCP settings on SmartAudioProfile', () => {
    const redacted = redactSmartAudioProfileSecrets({ ...baseProfile, geminiApiKey: 'secret-1234' });
    expect(redacted.geminiApiKey).toBeUndefined();
    expect(redacted.useMcpAgent).toBe(true);
    expect(redacted.mcpPreferredAgent).toBe('codex');
    expect(redacted.mcpFallbackToApi).toBe(true);
    expect(redacted.mcpClaimTimeoutSec).toBe(15);
    expect(redacted.mcpExecutionTimeoutSec).toBe(120);

    const merged = mergeStoredSmartAudioProfileSecrets(
      [{ ...baseProfile, id: 'p1', mcpClaimTimeoutSec: 5 }],
      [{ ...baseProfile, id: 'p1', geminiApiKey: 'stored-key', mcpClaimTimeoutSec: 25 }],
    );
    expect(merged[0].geminiApiKey).toBe('stored-key');
    expect(merged[0].mcpClaimTimeoutSec).toBe(5);
  });
});
