#!/usr/bin/env node
/**
 * Zero-dependency companion bridge for Narratum MCP Streamable HTTP.
 *
 * Lets any end user run their own signed-in Antigravity (`agy`) or Codex
 * (`codex`) CLI account in the background to automatically process Narratum
 * text-AI tasks (cleanup, scans, pronunciation repair, Drama Director JSON).
 *
 * Audio synthesis (gemini-3.8-flash-tts) remains server-side on the user's
 * Gemini API key.
 *
 * Usage:
 *   NARRATUM_MCP_URL=https://reader.example.com/api/v1/mcp \
 *   NARRATUM_API_KEY=or_live_... \
 *   node narratum-mcp-bridge.mjs --agent auto
 */

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function parseArgs(argv) {
  const out = {
    url: process.env.NARRATUM_MCP_URL || '',
    apiKey: process.env.NARRATUM_API_KEY || '',
    agent: process.env.NARRATUM_MCP_AGENT || 'auto',
    model: process.env.NARRATUM_MCP_MODEL || '',
    codexModel: process.env.NARRATUM_CODEX_MODEL || '',
    agyModel: process.env.NARRATUM_AGY_MODEL || '',
    effort: process.env.NARRATUM_MCP_EFFORT || '',
    clientName: process.env.NARRATUM_MCP_CLIENT_NAME || `${os.hostname()}-narratum-bridge`,
    waitSeconds: 20,
    once: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') out.help = true;
    else if (arg === '--once') out.once = true;
    else if (arg === '--url') out.url = argv[++i] || '';
    else if (arg === '--api-key') out.apiKey = argv[++i] || '';
    else if (arg === '--agent') out.agent = argv[++i] || 'auto';
    else if (arg === '--model') out.model = argv[++i] || '';
    else if (arg === '--codex-model') out.codexModel = argv[++i] || '';
    else if (arg === '--agy-model') out.agyModel = argv[++i] || '';
    else if (arg === '--effort') out.effort = argv[++i] || '';
    else if (arg === '--client-name') out.clientName = argv[++i] || out.clientName;
    else if (arg === '--wait-seconds') out.waitSeconds = Math.min(25, Math.max(0, Number(argv[++i]) || 20));
  }
  return out;
}

const config = parseArgs(process.argv.slice(2));
if (config.help) {
  console.log(`Narratum MCP Bridge
Options:
  --url <URL>            Narratum MCP endpoint (or NARRATUM_MCP_URL)
  --api-key <TOKEN>      Narratum Bearer API key (or NARRATUM_API_KEY)
  --agent <mode>         auto | antigravity | codex (default: auto)
  --model <model>        Default model override for either CLI
  --codex-model <model>  Model override for Codex
  --agy-model <model>    Model override for Antigravity
  --effort <level>       Reasoning effort for Antigravity (low|medium|high)
  --client-name <name>   Client identifier shown in Narratum UI
  --wait-seconds <n>     Long-poll seconds per claim (0-25, default 20)
  --once                 Process at most one task and exit
`);
  process.exit(0);
}

if (!config.url || !config.apiKey) {
  console.error('Error: --url (NARRATUM_MCP_URL) and --api-key (NARRATUM_API_KEY) are required.');
  process.exit(1);
}

function hasBinary(bin) {
  const res = spawnSync('which', [bin], { stdio: 'ignore' });
  return res.status === 0;
}

const availableAgents = {
  antigravity: hasBinary('agy'),
  codex: hasBinary('codex'),
};

if (!availableAgents.antigravity && !availableAgents.codex) {
  console.error('Error: Neither `agy` (Antigravity CLI) nor `codex` (Codex CLI) was found in PATH.');
  process.exit(1);
}

let rpcSeq = 1;
async function mcpCall(method, params = {}) {
  const res = await fetch(config.url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${config.apiKey}`,
      'x-narratum-client-name': config.clientName,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: rpcSeq++,
      method,
      params,
    }),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`MCP HTTP ${res.status}: ${errText.slice(0, 300)}`);
  }
  const payload = await res.json();
  if (payload.error) {
    throw new Error(`MCP RPC error ${payload.error.code}: ${payload.error.message}`);
  }
  return payload.result;
}

async function callTool(name, args = {}) {
  const result = await mcpCall('tools/call', { name, arguments: args });
  if (result?.isError) {
    const text = (result.content || []).map((c) => c.text || '').join('\n');
    throw new Error(text || `Tool ${name} failed`);
  }
  return result;
}

function stripCodeFences(text) {
  const trimmed = String(text || '').trim();
  const match = /^```(?:json|JSON)?\s*\r?\n([\s\S]*?)\r?\n```$/u.exec(trimmed);
  return match ? match[1].trim() : trimmed;
}

function buildCombinedPrompt(task) {
  const parts = [];
  if (task.systemInstruction) {
    parts.push(`SYSTEM INSTRUCTIONS:\n${task.systemInstruction}`);
  }
  if (task.responseMimeType === 'application/json') {
    parts.push('OUTPUT FORMAT REQUIREMENT: Respond with valid raw JSON ONLY. Do not wrap in markdown code fences and do not add commentary.');
    if (task.responseSchema) {
      parts.push(`JSON SCHEMA:\n${JSON.stringify(task.responseSchema)}`);
    }
  }
  parts.push(task.prompt);
  return parts.join('\n\n');
}

function spawnWithInput(cmd, args, stdinText, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error(`${cmd} timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`${cmd} exited with code ${code}: ${stderr.trim().slice(0, 400)}`));
        return;
      }
      resolve({ stdout, stderr });
    });
    child.stdin.write(stdinText);
    child.stdin.end();
  });
}

async function runAntigravity(task, images, timeoutMs) {
  if (images.length > 0) {
    throw new Error('Antigravity CLI bridge does not attach inline images; trying fallback agent.');
  }
  const prompt = buildCombinedPrompt(task);
  const model = config.agyModel || config.model;
  const baseArgs = ['--disable-slash-commands', '--output-format', 'text'];
  if (model) baseArgs.push('--model', model);
  if (config.effort) baseArgs.push('--effort', config.effort);

  const inlineLimit = 60_000;
  let tmpDir = null;
  try {
    let args;
    if (Buffer.byteLength(prompt, 'utf8') <= inlineLimit) {
      args = [...baseArgs, '-p', prompt];
    } else {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'narratum-agy-'));
      const promptPath = path.join(tmpDir, 'prompt.txt');
      fs.writeFileSync(promptPath, prompt, 'utf8');
      args = [
        ...baseArgs,
        '--add-dir', tmpDir,
        '-p', `Read the entire file at ${promptPath} and follow its instructions exactly. Output ONLY the requested final answer with no extra commentary.`,
      ];
    }
    const { stdout } = await spawnWithInput('agy', args, '', timeoutMs);
    return {
      text: stdout.trim(),
      modelUsed: model ? `antigravity:${model}` : 'antigravity',
    };
  } finally {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function runCodex(task, images, timeoutMs) {
  const prompt = buildCombinedPrompt(task);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'narratum-mcp-'));
  const outputPath = path.join(tmpDir, 'out.txt');
  try {
    const args = ['exec', '--ephemeral', '--skip-git-repo-check', '--sandbox', 'read-only', '-o', outputPath];
    const model = config.codexModel || config.model;
    if (model) args.push('-m', model);

    for (let i = 0; i < images.length; i += 1) {
      const imgPath = path.join(tmpDir, `image-${i}.png`);
      fs.writeFileSync(imgPath, Buffer.from(images[i].data, 'base64'));
      args.push('-i', imgPath);
    }

    args.push('-');
    await spawnWithInput('codex', args, prompt, timeoutMs);
    const text = fs.existsSync(outputPath) ? fs.readFileSync(outputPath, 'utf8').trim() : '';
    if (!text) throw new Error('Codex returned an empty response.');
    return {
      text,
      modelUsed: model ? `codex:${model}` : 'codex',
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function chooseAgentOrder(task) {
  const hint = task?.metadata?.preferredAgent;
  const preferred = config.agent === 'auto' ? (hint || 'antigravity') : config.agent;
  const order = preferred === 'codex'
    ? ['codex', 'antigravity']
    : ['antigravity', 'codex'];
  if (config.agent === 'codex') return availableAgents.codex ? ['codex'] : [];
  if (config.agent === 'antigravity') return availableAgents.antigravity ? ['antigravity'] : [];
  return order.filter((name) => availableAgents[name]);
}

async function executeTask(task, images) {
  const agents = chooseAgentOrder(task);
  if (agents.length === 0) {
    throw new Error(`No requested CLI agent (${config.agent}) is installed in PATH.`);
  }
  const timeoutMs = Math.max(30_000, (task.expiresAt ? task.expiresAt - Date.now() - 5_000 : 240_000));
  const errors = [];
  for (const agent of agents) {
    try {
      const result = agent === 'codex'
        ? await runCodex(task, images, timeoutMs)
        : await runAntigravity(task, images, timeoutMs);
      let text = result.text;
      if (task.responseMimeType === 'application/json') {
        text = stripCodeFences(text);
        JSON.parse(text);
      }
      return { text, modelUsed: result.modelUsed, agentType: agent };
    } catch (err) {
      errors.push(`${agent}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  throw new Error(errors.join(' | '));
}

async function main() {
  console.log(`[narratum-mcp-bridge] Starting client="${config.clientName}" mode="${config.agent}"`);
  console.log(`[narratum-mcp-bridge] Installed CLIs: antigravity=${availableAgents.antigravity}, codex=${availableAgents.codex}`);
  await mcpCall('initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: config.clientName, version: '1.0.0' },
  });

  let stopping = false;
  process.on('SIGINT', () => { stopping = true; });
  process.on('SIGTERM', () => { stopping = true; });

  const defaultAgentType = config.agent === 'codex'
    ? 'codex'
    : config.agent === 'antigravity'
      ? 'antigravity'
      : (availableAgents.antigravity ? 'antigravity' : 'codex');

  while (!stopping) {
    try {
      const claimResult = await callTool('narratum_claim_next_task', {
        clientName: config.clientName,
        agentType: defaultAgentType,
        waitSeconds: config.waitSeconds,
      });
      const content = Array.isArray(claimResult?.content) ? claimResult.content : [];
      const textBlock = content.find((c) => c.type === 'text');
      const images = content.filter((c) => c.type === 'image' && c.data);
      const parsed = textBlock ? JSON.parse(textBlock.text) : { task: null };
      const task = parsed?.task;

      if (!task) {
        if (config.once) return;
        continue;
      }

      console.log(`[narratum-mcp-bridge] Claimed ${task.id} (${task.taskType}, ${task.prompt.length} chars)`);
      try {
        const output = await executeTask(task, images);
        await callTool('narratum_submit_task_result', {
          taskId: task.id,
          resultText: output.text,
          modelUsed: output.modelUsed,
          clientName: config.clientName,
          agentType: output.agentType,
        });
        console.log(`[narratum-mcp-bridge] Completed ${task.id} via ${output.modelUsed}`);
      } catch (execErr) {
        const reason = execErr instanceof Error ? execErr.message : String(execErr);
        console.error(`[narratum-mcp-bridge] Failed ${task.id}: ${reason}`);
        await callTool('narratum_fail_task', {
          taskId: task.id,
          reason,
          clientName: config.clientName,
          agentType: defaultAgentType,
        }).catch(() => {});
      }

      if (config.once) return;
    } catch (loopErr) {
      console.error(`[narratum-mcp-bridge] Poll error: ${loopErr instanceof Error ? loopErr.message : String(loopErr)}`);
      if (config.once) process.exit(1);
      await new Promise((resolve) => setTimeout(resolve, 3000));
    }
  }
}

main().catch((err) => {
  console.error(`[narratum-mcp-bridge] Fatal: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
