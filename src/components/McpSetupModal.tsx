'use client';

import { useCallback, useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import { Button, Input, ModalFrame } from '@/components/ui';
import { McpSetupCommands } from '@/components/McpSetupCommands';

interface McpStatusResponse {
  endpointUrl?: string;
  bridgeUrl?: string;
  hasApiKey?: boolean;
  online?: boolean;
  setupPromptDismissedAt?: number | null;
  setupPromptAvailable?: boolean;
  clients?: Array<{
    clientName: string;
    agentType: string;
    online: boolean;
  }>;
}

export interface McpSetupModalProps {
  mode: 'auto' | 'manual';
  open?: boolean;
  initialApiKey?: string | null;
  endpointUrl?: string;
  bridgeUrl?: string;
  onClose?: () => void;
  onResolved?: () => void;
}

export function McpSetupModal({
  mode,
  open = true,
  initialApiKey = null,
  endpointUrl,
  bridgeUrl,
  onClose,
  onResolved,
}: McpSetupModalProps) {
  const shouldBeActive = mode === 'auto' || Boolean(open);
  const [status, setStatus] = useState<McpStatusResponse | null>(null);
  const [hasFetched, setHasFetched] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [activeApiKey, setActiveApiKey] = useState<string | null>(initialApiKey);
  const [newKeyName, setNewKeyName] = useState('Codex / Antigravity MCP');
  const [isCreatingKey, setIsCreatingKey] = useState(false);
  const [isTesting, setIsTesting] = useState(false);
  const [testResult, setTestResult] = useState<string | null>(null);
  const [isDismissing, setIsDismissing] = useState(false);

  const closeModal = useCallback(() => {
    if (mode === 'auto') onResolved?.();
    else onClose?.();
  }, [mode, onClose, onResolved]);

  useEffect(() => {
    if (shouldBeActive) {
      setActiveApiKey(initialApiKey ?? null);
      setTestResult(null);
    }
  }, [shouldBeActive, initialApiKey]);

  const loadStatus = useCallback(async (isManualRefresh = false) => {
    try {
      if (isManualRefresh) setIsRefreshing(true);
      const res = await fetch('/api/user/mcp/status', { cache: 'no-store' });
      if (!res.ok) {
        if (mode === 'auto' && !isManualRefresh) {
          onResolved?.();
        }
        return;
      }
      const data = await res.json() as McpStatusResponse;
      setStatus(data);
      if (mode === 'auto' && !isManualRefresh && !data.setupPromptAvailable) {
        onResolved?.();
      }
    } catch {
      if (mode === 'auto' && !isManualRefresh) {
        onResolved?.();
      }
    } finally {
      setHasFetched(true);
      if (isManualRefresh) setIsRefreshing(false);
    }
  }, [mode, onResolved]);

  useEffect(() => {
    if (!shouldBeActive) {
      setHasFetched(false);
      return;
    }
    void loadStatus(false);
  }, [shouldBeActive, loadStatus]);

  const handleGenerateKey = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = newKeyName.trim() || 'Codex / Antigravity MCP';
    try {
      setIsCreatingKey(true);
      const res = await fetch('/api/user/api-keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: trimmed, expirationDays: null }),
      });
      const data = await res.json().catch(() => ({})) as {
        error?: string;
        apiKey?: { rawKey?: string };
      };
      if (!res.ok || !data.apiKey?.rawKey) {
        toast.error(data.error || 'Failed to generate API key.');
        return;
      }
      setActiveApiKey(data.apiKey.rawKey);
      toast.success('API key generated and inserted into the commands below.');
      void loadStatus(true);
    } catch {
      toast.error('Failed to generate API key.');
    } finally {
      setIsCreatingKey(false);
    }
  };

  const handleTestConnection = async () => {
    try {
      setIsTesting(true);
      setTestResult(null);
      const res = await fetch('/api/user/mcp/test', { method: 'POST' });
      const data = await res.json().catch(() => ({})) as {
        ok?: boolean;
        claimedBy?: string;
        modelUsed?: string;
        latencyMs?: number;
        reply?: string;
        code?: string;
        message?: string;
        error?: string;
      };
      if (data.ok) {
        setTestResult(
          `Connected via ${data.claimedBy ?? 'agent'} (${data.modelUsed ?? 'default'}) in ${data.latencyMs ?? 0}ms: ${data.reply ?? 'OK'}`,
        );
      } else {
        setTestResult(
          `Not connected yet (${data.code || 'error'}): ${data.message || data.error || 'No agent responded.'}`,
        );
      }
      void loadStatus(true);
    } catch (error) {
      setTestResult(`Test failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setIsTesting(false);
    }
  };

  const handleDismiss = async () => {
    if (isDismissing) return;
    try {
      setIsDismissing(true);
      const res = await fetch('/api/user/mcp/status', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'dismiss' }),
      });
      if (!res.ok) {
        toast.error('Could not save your preference.');
        return;
      }
      onResolved?.();
    } catch {
      toast.error('Could not save your preference.');
    } finally {
      setIsDismissing(false);
    }
  };

  if (!shouldBeActive) return null;
  if (mode === 'auto' && (!hasFetched || !status?.setupPromptAvailable)) return null;

  const resolvedEndpoint = endpointUrl || status?.endpointUrl;
  const resolvedBridge = bridgeUrl || status?.bridgeUrl;

  return (
    <ModalFrame open onClose={mode === 'auto' ? () => undefined : closeModal} size="lg">
      <div className="flex max-h-[88vh] flex-col bg-surface text-foreground">
        {/* Header */}
        <div className="flex flex-col gap-3 border-b border-line px-6 py-4 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-lg font-semibold text-foreground">
                Connect Codex or Antigravity via MCP
              </h2>
              <span
                className={`rounded-full border px-2 py-0.5 text-[11px] font-medium ${
                  status?.online
                    ? 'border-accent-line bg-accent-wash text-success'
                    : 'border-line bg-surface-sunken text-soft'
                }`}
              >
                {status?.online ? 'Connected' : 'Not connected yet'}
              </span>
            </div>
            <p className="mt-1 text-xs text-soft">
              Connect your local Codex or Antigravity CLI to Narratum for library tools and Smart Audio processing.
            </p>
          </div>
          <Button
            type="button"
            size="xs"
            variant="secondary"
            disabled={isRefreshing}
            onClick={() => void loadStatus(true)}
            className="shrink-0"
          >
            {isRefreshing ? 'Refreshing…' : 'Refresh Status'}
          </Button>
        </div>

        {/* Body */}
        <div className="flex-1 space-y-5 overflow-y-auto px-6 py-4 text-xs">
          {/* Step 1: API Key */}
          <section className="space-y-3 rounded-lg border border-line bg-surface-sunken p-4">
            <div>
              <h3 className="text-sm font-semibold text-foreground">1. Personal API Key</h3>
              <p className="mt-0.5 text-soft">
                {activeApiKey
                  ? 'Save this key somewhere safe — it will not be shown again. The commands below are pre-filled with it.'
                  : status?.hasApiKey
                    ? 'You already have an API key. Paste it into the command placeholders below, or generate a new key just for MCP.'
                    : 'Generate a personal API key to authenticate Codex or Antigravity with Narratum.'}
              </p>
            </div>
            {activeApiKey ? (
              <div className="flex items-center gap-2 rounded-lg border border-accent-line bg-accent-wash p-2.5">
                <code className="flex-1 break-all font-mono text-[11px] text-foreground select-all">
                  {activeApiKey}
                </code>
                <Button
                  type="button"
                  size="xs"
                  variant="secondary"
                  onClick={() => {
                    navigator.clipboard?.writeText(activeApiKey)
                      .then(() => toast.success('API key copied to clipboard'))
                      .catch(() => toast.error('Could not copy API key'));
                  }}
                >
                  Copy Key
                </Button>
              </div>
            ) : (
              <form onSubmit={(event) => void handleGenerateKey(event)} className="flex flex-col gap-2 sm:flex-row sm:items-center">
                <Input
                  type="text"
                  aria-label="MCP API key name"
                  value={newKeyName}
                  onChange={(event) => setNewKeyName(event.target.value)}
                  placeholder="Codex / Antigravity MCP"
                  className="flex-1"
                />
                <Button type="submit" size="sm" variant="primary" disabled={isCreatingKey}>
                  {isCreatingKey ? 'Generating…' : 'Generate MCP API Key'}
                </Button>
              </form>
            )}
          </section>

          {/* Step 2: Setup Commands */}
          <section className="space-y-2">
            <h3 className="text-sm font-semibold text-foreground">2. Run a Setup Command</h3>
            <p className="text-soft">
              Run one of the commands below on your computer (direct MCP for interactive tools, or the background bridge for hands-off Smart Audio tasks).
            </p>
            <McpSetupCommands
              apiKey={activeApiKey}
              endpointUrl={resolvedEndpoint}
              bridgeUrl={resolvedBridge}
              alwaysExpanded
            />
          </section>

          {/* Step 3: Verify */}
          <section className="space-y-2 rounded-lg border border-line bg-surface-sunken p-4">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <h3 className="text-sm font-semibold text-foreground">3. Verify Connection</h3>
                <p className="mt-0.5 text-soft">
                  Reopen this guide anytime from <strong>Settings → Smart AI Profiles → MCP Agent</strong> or <strong>Settings → API Keys</strong>.
                </p>
              </div>
              <Button
                type="button"
                size="xs"
                variant="secondary"
                disabled={isTesting}
                onClick={() => void handleTestConnection()}
                className="shrink-0"
              >
                {isTesting ? 'Testing…' : 'Test MCP Connection'}
              </Button>
            </div>
            {testResult && (
              <div className="rounded border border-line bg-surface p-2 font-mono text-[11px] text-foreground">
                {testResult}
              </div>
            )}
          </section>
        </div>

        {/* Footer */}
        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-line px-6 py-4">
          {mode === 'auto' ? (
            <>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={isDismissing}
                onClick={closeModal}
              >
                Remind Me Later
              </Button>
              <Button
                type="button"
                size="sm"
                variant="primary"
                disabled={isDismissing}
                onClick={() => void handleDismiss()}
              >
                {isDismissing ? 'Saving…' : "Don't Show Again"}
              </Button>
            </>
          ) : (
            <Button type="button" size="sm" variant="primary" onClick={closeModal}>
              Done
            </Button>
          )}
        </div>
      </div>
    </ModalFrame>
  );
}
