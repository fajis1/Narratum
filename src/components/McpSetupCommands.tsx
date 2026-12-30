'use client';

import { useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import { Button } from '@/components/ui';

export function McpSetupCommands({
  apiKey,
  endpointUrl,
  bridgeUrl,
  defaultOpen = false,
  alwaysExpanded = false,
}: {
  apiKey?: string | null;
  endpointUrl?: string;
  bridgeUrl?: string;
  defaultOpen?: boolean;
  alwaysExpanded?: boolean;
}) {
  const [origin, setOrigin] = useState('https://your-narratum-domain.com');
  const [open, setOpen] = useState(defaultOpen || alwaysExpanded);

  useEffect(() => {
    if (typeof window !== 'undefined' && window.location?.origin) {
      setOrigin(window.location.origin);
    }
  }, []);

  useEffect(() => {
    if (defaultOpen || alwaysExpanded) {
      setOpen(true);
    }
  }, [defaultOpen, alwaysExpanded]);

  const resolvedEndpoint = endpointUrl || `${origin}/api/v1/mcp`;
  const resolvedBridge = bridgeUrl || `${origin}/api/v1/mcp/bridge.mjs`;
  const token = apiKey?.trim() || '<YOUR_NARRATUM_API_KEY>';

  const codexCmd = `export NARRATUM_API_KEY="${token}" && codex mcp add narratum --url ${resolvedEndpoint} --bearer-token-env-var NARRATUM_API_KEY`;
  const agyCmd = `agy mcp add --header "Authorization: Bearer ${token}" narratum ${resolvedEndpoint}`;
  const bridgeCmd = `curl -fsSL ${resolvedBridge} -o narratum-mcp-bridge.mjs && NARRATUM_MCP_URL=${resolvedEndpoint} NARRATUM_API_KEY="${token}" node narratum-mcp-bridge.mjs --agent auto`;

  const copy = (label: string, value: string) => {
    navigator.clipboard?.writeText(value)
      .then(() => toast.success(`Copied ${label}`))
      .catch(() => toast.error(`Could not copy ${label}`));
  };

  return (
    <div className="rounded border border-line bg-surface-sunken p-3 space-y-2 text-xs">
      {!alwaysExpanded && (
        <button
          type="button"
          onClick={() => setOpen((prev) => !prev)}
          className="flex w-full items-center justify-between font-semibold text-left"
        >
          <span>Connect Codex or Antigravity via MCP</span>
          <span className="text-soft">{open ? 'Hide' : 'Show commands'}</span>
        </button>
      )}
      {(alwaysExpanded || open) && (
        <div className="space-y-3 pt-1">
          <div className="space-y-1">
            <div className="flex items-center justify-between">
              <span className="font-medium">Codex CLI (Direct MCP)</span>
              <Button type="button" size="xs" variant="secondary" onClick={() => copy('Codex command', codexCmd)}>Copy</Button>
            </div>
            <code className="block overflow-x-auto rounded bg-surface border border-line text-foreground p-2 font-mono text-[11px] select-all whitespace-pre-wrap break-all">
              {codexCmd}
            </code>
          </div>
          <div className="space-y-1">
            <div className="flex items-center justify-between">
              <span className="font-medium">Antigravity CLI (Direct MCP)</span>
              <Button type="button" size="xs" variant="secondary" onClick={() => copy('Antigravity command', agyCmd)}>Copy</Button>
            </div>
            <code className="block overflow-x-auto rounded bg-surface border border-line text-foreground p-2 font-mono text-[11px] select-all whitespace-pre-wrap break-all">
              {agyCmd}
            </code>
          </div>
          <div className="space-y-1">
            <div className="flex items-center justify-between">
              <span className="font-medium">Hands-Off Background Bridge (Auto-runs Codex/Antigravity)</span>
              <Button type="button" size="xs" variant="secondary" onClick={() => copy('bridge command', bridgeCmd)}>Copy</Button>
            </div>
            <code className="block overflow-x-auto rounded bg-surface border border-line text-foreground p-2 font-mono text-[11px] select-all whitespace-pre-wrap break-all">
              {bridgeCmd}
            </code>
            <p className="text-[11px] text-soft">
              Runs locally with your own signed-in Codex or Antigravity account (Node 20+, zero extra packages). Use <code>--agent codex</code> or <code>--agent antigravity</code> to pin one CLI.
            </p>
          </div>
        </div>
      )}
    </div>
  );
}
