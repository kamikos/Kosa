import { parseConfig, openDb, AuditLog, createRedactor, type KosaConfig } from '@kosa/core';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';

export interface CliContext {
  config: KosaConfig;
  configPath: string;
  configDir: string;
  db: ReturnType<typeof openDb>;
  audit: AuditLog;
}

function cwdBases(): string[] {
  return [...new Set([process.cwd(), process.env.INIT_CWD].filter(Boolean) as string[])];
}

function resolveFromConfig(configDir: string, path: string): string {
  return isAbsolute(path) ? path : resolve(configDir, path);
}

export function resolveConfigPath(opts: { config?: string }): string {
  if (opts.config) {
    for (const base of cwdBases()) {
      const candidate = resolve(base, opts.config);
      if (existsSync(candidate)) return candidate;
    }
    return resolve(opts.config);
  }
  if (process.env.KOSA_CONFIG) return resolve(process.env.KOSA_CONFIG);
  for (const base of cwdBases()) {
    for (const name of ['kosa.config.json', 'kosa.config.ts', 'kosa.config.js']) {
      const candidate = resolve(base, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  return resolve('kosa.config.json');
}

export function loadConfig(path: string): KosaConfig {
  if (!existsSync(path)) {
    throw new Error(`config not found: ${path}. Run \`kosa init\` first.`);
  }
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  return parseConfig(raw);
}

export function loadContext(opts: { config?: string }): CliContext {
  const configPath = resolveConfigPath(opts);
  const configDir = dirname(configPath);
  const parsed = loadConfig(configPath);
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
  // Redact every config/env secret from audit rows before they hit SQLite —
  // `kosa audit` is routinely pasted into support threads / game postmortems.
  const audit = new AuditLog(db, { redact: createRedactor(config) });
  return { config, configPath, configDir, db, audit };
}
