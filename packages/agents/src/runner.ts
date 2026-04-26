import type { KosaConfig } from '@kosa/core';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

function mcpToolsPkgRoot(): string {
  // Resolve the @kosa/mcp-tools package root.
  const pkgJson = require.resolve('@kosa/mcp-tools/package.json');
  return dirname(pkgJson);
}

function findTsxBin(startDir: string): string | null {
  let cursor = startDir;
  for (let i = 0; i < 8; i += 1) {
    const candidate = resolve(cursor, 'node_modules', '.bin', process.platform === 'win32' ? 'tsx.CMD' : 'tsx');
    if (existsSync(candidate)) return candidate;
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return null;
}

export type SubagentKind =
  | 'orchestrator'
  | 'investigate-incident'
  | 'classify-checker'
  | 'reproduce-exploit'
  | 'patch-service'
  | 'validate-patch'
  | 'replay-exploit';

export function loadPrompt(kind: SubagentKind): string {
  const file = resolve(__dirname, 'prompts', `${kind}.md`);
  return readFileSync(file, 'utf8');
}

export interface McpServerBinding {
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

export function defaultMcpServers(configPath: string): Record<string, McpServerBinding> {
  const env = { KOSA_CONFIG: configPath };
  const pkgRoot = mcpToolsPkgRoot();
  const tsxBin = findTsxBin(pkgRoot);
  if (!tsxBin) {
    throw new Error(
      `tsx binary not found near ${pkgRoot}. Install workspace deps with \`corepack pnpm install\`.`,
    );
  }
  const mk = (rel: string): McpServerBinding => {
    const path = resolve(pkgRoot, rel);
    if (!existsSync(path)) {
      throw new Error(`MCP server source missing: ${path}.`);
    }
    return { command: tsxBin, args: [path], env };
  };
  return {
    scoreboard: mk('src/bin/scoreboard.ts'),
    traffic: mk('src/bin/traffic.ts'),
    repo: mk('src/bin/repo.ts'),
    docker: mk('src/bin/docker.ts'),
    deploy: mk('src/bin/deploy.ts'),
    attack: mk('src/bin/attack.ts'),
  };
}

export function allowedToolsFor(kind: SubagentKind): string[] {
  // Tool namespaces follow the Claude Agent SDK MCP naming convention: mcp__<server>__<tool>
  const S = 'mcp__scoreboard__';
  const T = 'mcp__traffic__';
  const R = 'mcp__repo__';
  const D = 'mcp__docker__';
  const DP = 'mcp__deploy__';
  const A = 'mcp__attack__';
  switch (kind) {
    case 'orchestrator':
      return [`${S}*`, `${T}*`, `${R}read`, `${R}status`, `${DP}status`, `${A}list_candidates`];
    case 'investigate-incident':
      return [`${S}*`, `${T}*`, `${R}read`];
    case 'classify-checker':
      return [`${T}*`];
    case 'reproduce-exploit':
      return [`${D}*`, `${T}search`, `${R}read`];
    case 'patch-service':
      return [`${R}*`, `${D}*`, `${T}search`];
    case 'validate-patch':
      return [`${S}*`, `${D}healthcheck`, `${T}search`];
    case 'replay-exploit':
      return [`${A}*`];
  }
}

export interface AgentTaskSpec {
  kind: SubagentKind;
  userPrompt: string;
  configPath: string;
  config: KosaConfig;
}

export interface AgentRunResult {
  messages: unknown[];
  finalText: string;
  toolCalls: number;
}

// Thin wrapper over @anthropic-ai/claude-agent-sdk `query()`.
// Kept behind a dynamic import so tests that don't exercise the SDK don't load it.
export async function runAgent(
  spec: AgentTaskSpec,
  log: (line: string) => void = () => undefined,
): Promise<AgentRunResult> {
  const { query } = await import('@anthropic-ai/claude-agent-sdk');
  const systemPrompt = loadPrompt(spec.kind);
  const mcpServers = defaultMcpServers(spec.configPath);
  const allowedTools = allowedToolsFor(spec.kind);

  log(`[agent ${spec.kind}] starting (model=${spec.config.llm.model}, mcpServers=${Object.keys(mcpServers).length})`);

  const response = query({
    prompt: spec.userPrompt,
    options: {
      model: spec.config.llm.model,
      systemPrompt,
      tools: [],
      mcpServers,
      allowedTools,
      permissionMode: 'bypassPermissions',
      includePartialMessages: false,
      maxTurns: spec.config.llm.maxTurns,
      maxBudgetUsd: spec.config.llm.maxBudgetUsdPerCall,
    },
  });

  const messages: unknown[] = [];
  let finalText = '';
  let toolCalls = 0;
  for await (const msg of response as AsyncIterable<Record<string, unknown>>) {
    messages.push(msg);
    const type = msg.type as string | undefined;
    const subtype = msg.subtype as string | undefined;

    if (type === 'system' && subtype === 'init') {
      const tools = (msg.tools as string[] | undefined) ?? [];
      const servers = (msg.mcp_servers as Array<{ name: string; status: string }> | undefined) ?? [];
      log(
        `[agent ${spec.kind}] init: tools=${tools.length} mcp=${servers
          .map((s) => `${s.name}:${s.status}`)
          .join(',')}`,
      );
    }

    if (type === 'assistant') {
      const message = msg.message as { content?: unknown[] } | undefined;
      if (message?.content) {
        for (const block of message.content) {
          const b = block as { type?: string; name?: string; text?: string; input?: unknown };
          if (b.type === 'tool_use') {
            toolCalls++;
            const argPreview = summarizeToolInput(b.input);
            log(`[agent ${spec.kind}] tool_use: ${b.name}${argPreview ? ` ${argPreview}` : ''}`);
          }
          if (b.type === 'text' && typeof b.text === 'string') {
            finalText = b.text;
          }
        }
      }
    }

    if (type === 'result') {
      if (typeof msg.result === 'string') finalText = msg.result as string;
      log(
        `[agent ${spec.kind}] result: subtype=${subtype} num_turns=${msg.num_turns} duration_ms=${msg.duration_ms} tokens_in=${
          (msg.usage as { input_tokens?: number } | undefined)?.input_tokens
        } tokens_out=${(msg.usage as { output_tokens?: number } | undefined)?.output_tokens}`,
      );
      const preview = finalText.slice(0, 400).replace(/\n/g, ' ');
      log(`[agent ${spec.kind}] finalText[0..400]: ${preview}`);
    }
  }
  return { messages, finalText, toolCalls };
}

// Picks the most informative few keys out of a tool-use input object so the
// log line shows what the agent is doing (which file, which branch, which
// service) rather than just the tool name. Defensive: any input shape works.
function summarizeToolInput(input: unknown): string {
  if (!input || typeof input !== 'object') return '';
  const obj = input as Record<string, unknown>;
  const keys = ['service', 'path', 'branch', 'message', 'command', 'target', 'compose'];
  const parts: string[] = [];
  for (const key of keys) {
    const value = obj[key];
    if (value == null) continue;
    let str = typeof value === 'string' ? value : JSON.stringify(value);
    if (str.length > 60) str = str.slice(0, 57) + '…';
    parts.push(`${key}=${str}`);
    if (parts.length >= 3) break;
  }
  if (parts.length === 0) {
    const summary = JSON.stringify(obj);
    return summary.length > 80 ? summary.slice(0, 77) + '…)' : summary;
  }
  return `(${parts.join(', ')})`;
}
