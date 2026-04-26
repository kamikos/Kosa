// Secrets MUST NOT hit disk via the audit log. A leaked audit file is a
// realistic support-thread / game-postmortem scenario, and it routinely
// contains `inputsJson` with the tokens that subagents passed to tools.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from './db/index.js';
import { AuditLog } from './audit.js';
import { createRedactor, collectSecrets, identityRedactor } from './secrets.js';
import type { KosaConfig } from './config.js';

// Windows locks the .db file while better-sqlite3 holds it; the suite must
// close every DB it opens in afterEach or rmSync throws EPERM.
type DbHandle = ReturnType<typeof openDb>;
const openDbs: DbHandle[] = [];
function trackedOpen(path: string): DbHandle {
  const db = openDb(path);
  openDbs.push(db);
  return db;
}

function mkConfig(over: Partial<KosaConfig> = {}): KosaConfig {
  // Minimum-viable KosaConfig with a populated token surface.
  return {
    team: { id: 7, name: 'us', ownRanges: ['10.60.7.0/24'] },
    scoreboard: {
      url: 'http://sb.test',
      type: 'auto',
      token: 'SB_TOKEN_abcdef',
      pollIntervalMs: 10_000,
    },
    services: [{ name: 'notes', repo: './s/notes', compose: 'notes', ports: [] }],
    trafficSources: [{ type: 'tulip', url: 'http://tulip.test', token: 'TULIP_TOKEN_123456' }],
    deploy: {
      strategy: 'git-ci',
      branch: 'main',
      ciProvider: 'github-actions',
      ciToken: 'GH_TOKEN_qwerty',
    },
    attack: {
      allowlist: ['10.60.0.0/16'],
      autonomy: 'human-approved-per-exploit',
      submitterToken: 'SUBMIT_TOKEN_xyzxyz',
    },
    llm: {
      provider: 'anthropic',
      model: 'claude-opus-4-7',
      maxTokensPerTask: 200_000,
      approval: { deploy: true, rollback: true, replay: true, submit: true, patch: false },
    },
    stateDir: '.kosa',
    ...over,
  } as KosaConfig;
}

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'kosa-audit-'));
});

afterEach(() => {
  while (openDbs.length > 0) {
    const db = openDbs.pop()!;
    try {
      (db as unknown as { close?: () => void }).close?.();
    } catch {
      // ignore — already closed
    }
  }
  rmSync(dir, { recursive: true, force: true });
});

describe('collectSecrets', () => {
  it('gathers every token from the config surface', () => {
    const cfg = mkConfig();
    const secrets = collectSecrets(cfg);
    expect(secrets).toContain('SB_TOKEN_abcdef');
    expect(secrets).toContain('TULIP_TOKEN_123456');
    expect(secrets).toContain('GH_TOKEN_qwerty');
    expect(secrets).toContain('SUBMIT_TOKEN_xyzxyz');
  });

  it('respects the minLen guard (short tokens ignored)', () => {
    const cfg = mkConfig({
      scoreboard: {
        url: 'http://sb.test',
        type: 'auto',
        token: 'a',
        pollIntervalMs: 10_000,
      },
    } as Partial<KosaConfig>);
    const secrets = collectSecrets(cfg);
    expect(secrets).not.toContain('a');
  });

  it('picks up env vars from the default allowlist', () => {
    const prev = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = 'sk-ant-test-ENV-VALUE';
    try {
      const secrets = collectSecrets(mkConfig());
      expect(secrets).toContain('sk-ant-test-ENV-VALUE');
    } finally {
      if (prev == null) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = prev;
    }
  });

  it('accepts extra ad-hoc secrets', () => {
    const secrets = collectSecrets(mkConfig(), { extra: ['CUSTOM_SECRET_value'] });
    expect(secrets).toContain('CUSTOM_SECRET_value');
  });
});

describe('createRedactor', () => {
  it('replaces every secret occurrence with ***', () => {
    const redact = createRedactor(mkConfig());
    expect(redact('Authorization: Bearer SB_TOKEN_abcdef')).toBe(
      'Authorization: Bearer ***',
    );
    expect(redact('sb=SB_TOKEN_abcdef tulip=TULIP_TOKEN_123456')).toBe('sb=*** tulip=***');
  });

  it('is safe on null/undefined', () => {
    const redact = createRedactor(mkConfig());
    expect(redact(null)).toBe('');
    expect(redact(undefined)).toBe('');
  });

  it('redacts longest secret first so overlapping substrings survive', () => {
    // Unusual but: token = 'abc', longer token = 'xabcx'. Longer must win.
    const cfg = mkConfig({
      scoreboard: {
        url: 'http://sb.test',
        type: 'auto',
        token: 'token_abcxyz',
        pollIntervalMs: 10_000,
      },
      attack: {
        allowlist: ['10.60.0.0/16'],
        autonomy: 'human-approved-per-exploit',
        submitterToken: 'prefix_token_abcxyz_suffix',
      },
    } as Partial<KosaConfig>);
    const redact = createRedactor(cfg);
    expect(redact('prefix_token_abcxyz_suffix')).toBe('***');
  });
});

describe('AuditLog with redactor', () => {
  it('scrubs inputsJson before write', () => {
    const cfg = mkConfig();
    const db = trackedOpen(join(dir, 'state.db'));
    const audit = new AuditLog(db, { redact: createRedactor(cfg) });
    audit.record({
      actor: 'mcp',
      tool: 'scoreboard.get_state',
      action: 'read',
      inputsJson: JSON.stringify({
        url: 'http://sb.test',
        headers: { Authorization: 'Bearer SB_TOKEN_abcdef' },
      }),
      outputSummary: 'ok with token=SB_TOKEN_abcdef',
      rationale: 'using TULIP_TOKEN_123456 for traffic query',
    });
    const rows = audit.recent();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.inputsJson).not.toContain('SB_TOKEN_abcdef');
    expect(rows[0]!.inputsJson).toContain('***');
    expect(rows[0]!.outputSummary).toBe('ok with token=***');
    expect(rows[0]!.rationale).toBe('using *** for traffic query');
  });

  it('identity redactor (default) leaves strings untouched', () => {
    const db = trackedOpen(join(dir, 'state.db'));
    const audit = new AuditLog(db); // no redactor
    audit.record({
      actor: 'test',
      tool: 'x',
      action: 'y',
      inputsJson: 'plain-json',
    });
    const rows = audit.recent();
    expect(rows[0]!.inputsJson).toBe('plain-json');
  });

  it('explicit identityRedactor behaves the same', () => {
    const db = trackedOpen(join(dir, 'state.db'));
    const audit = new AuditLog(db, { redact: identityRedactor });
    audit.record({
      actor: 'test',
      tool: 'x',
      action: 'y',
      inputsJson: 'SB_TOKEN_abcdef',
    });
    expect(audit.recent()[0]!.inputsJson).toBe('SB_TOKEN_abcdef');
  });
});
