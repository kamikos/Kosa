import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { AuditLog, openDb, parseConfig, createRedactor, type KosaConfig } from '@kosa/core';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';

export interface KosaMcpContext {
  config: KosaConfig;
  configPath: string;
  stateDir: string;
  db: ReturnType<typeof openDb>;
  audit: AuditLog;
}

function cwdBases(): string[] {
  return [...new Set([process.cwd(), process.env.INIT_CWD].filter(Boolean) as string[])];
}

function resolveConfigPath(): string {
  if (process.env.KOSA_CONFIG) return resolve(process.env.KOSA_CONFIG);
  for (const base of cwdBases()) {
    const candidate = resolve(base, 'kosa.config.json');
    if (existsSync(candidate)) return candidate;
  }
  return resolve('kosa.config.json');
}

function resolveFromConfig(configDir: string, path: string): string {
  return isAbsolute(path) ? path : resolve(configDir, path);
}

export function loadKosaContext(): KosaMcpContext {
  const configPath = resolveConfigPath();
  const configDir = dirname(configPath);
  const raw = JSON.parse(readFileSync(configPath, 'utf8'));
  const parsed = parseConfig(raw);
  const config: KosaConfig = {
    ...parsed,
    stateDir: resolveFromConfig(configDir, parsed.stateDir),
    services: parsed.services.map((service) => ({
      ...service,
      repo: resolveFromConfig(configDir, service.repo),
    })),
    trafficSources: parsed.trafficSources.map((source) => {
      if (source.type === 'json-logs' || source.type === 'http-logs' || source.type === 'pcap-dir') {
        return { ...source, path: resolveFromConfig(configDir, source.path) };
      }
      return source;
    }),
  };
  const stateDir = config.stateDir;
  const db = openDb(resolve(stateDir, 'state.db'));
  // Redact scoreboard / Tulip / Anthropic tokens from audit rows. Every MCP
  // server runs this — the LLM routes `inputsJson` back through tool outputs,
  // so we cannot rely on the CLI's redactor alone.
  const audit = new AuditLog(db, { redact: createRedactor(config) });
  return { config, configPath, stateDir, db, audit };
}

export function textResult(obj: unknown): { content: Array<{ type: 'text'; text: string }> } {
  return { content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2) }] };
}

export function errorResult(err: unknown): { isError: true; content: Array<{ type: 'text'; text: string }> } {
  return { isError: true, content: [{ type: 'text', text: (err as Error).message ?? String(err) }] };
}

export async function runStdio(server: McpServer): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

export { McpServer };
