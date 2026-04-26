// Safety tests for the invariants the `attack.replay` entry points enforce.
// Kept at the core-library level — CLI and MCP entry points both wrap the same
// Allowlist + Store primitives tested here.

import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, schema } from './db/index.js';
import type { KosaDb } from './db/index.js';
import { Store } from './store.js';
import { Allowlist } from './allowlist.js';
import { nowIso } from './ids.js';
import type { ExploitCandidate } from './models.js';

function makeCandidate(over: Partial<ExploitCandidate> = {}): Omit<ExploitCandidate, 'id'> {
  return {
    service: 'notes',
    summary: 'eval filter dumps all notes',
    reproRequest: {
      proto: 'http',
      method: 'GET',
      path: '/notes/search?filter=true',
      headers: { 'user-agent': 'curl/7.88.0', 'X-Target-Port': '8080' },
      expectFlagRegex: 'FLAG\\{[^}]+\\}',
    },
    sourceSessionIds: ['s1'],
    status: 'candidate',
    confidence: 0.9,
    provenance: { timestamp: nowIso(), sourceAdapter: 'test', confidence: 0.9 },
    ...over,
  };
}

// Pure version of the gate both the CLI `attack replay` and MCP `attack.replay`
// run before any network I/O. Throws on violation; returns silently otherwise.
function gateReplay(
  allowlist: Allowlist,
  store: Store,
  input: { candidateId: string; targetIp: string },
): void {
  if (allowlist.isEmpty()) throw new Error('attack.allowlist is empty — refusing to replay');
  allowlist.assert(input.targetIp, 'replay');
  const c = store.getCandidate(input.candidateId);
  if (!c) throw new Error(`candidate ${input.candidateId} not found`);
  const allowed = new Set(['approved', 'reproduced', 'weaponized']);
  if (!allowed.has(c.status)) {
    throw new Error(`candidate status is '${c.status}' — must be approved/reproduced/weaponized`);
  }
}

let dir: string;
let db: KosaDb;
let store: Store;
let candidateId: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'kosa-replay-gate-'));
  db = openDb(join(dir, 'state.db'));
  store = new Store(db);
  const c = store.createCandidate(makeCandidate({ status: 'candidate' }));
  candidateId = c.id;
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('replay gate (defense-in-depth)', () => {
  it('refuses when allowlist is empty', () => {
    const al = new Allowlist([]);
    expect(() => gateReplay(al, store, { candidateId, targetIp: '10.60.8.2' })).toThrow(
      /allowlist is empty/,
    );
  });

  it('refuses when target IP is outside the allowlist', () => {
    const al = new Allowlist(['10.60.0.0/16']);
    // Approve so we isolate the allowlist check from the status check.
    store.db
      .update(schema.exploitCandidates)
      .set({ status: 'approved', updatedAt: nowIso() })
      .run();
    expect(() => gateReplay(al, store, { candidateId, targetIp: '192.0.2.1' })).toThrow(
      /allowlist violation/,
    );
  });

  it('refuses replay for an unapproved candidate even when allowlist matches', () => {
    const al = new Allowlist(['10.60.0.0/16']);
    // Fresh candidate is in 'candidate' status — not approved.
    expect(() => gateReplay(al, store, { candidateId, targetIp: '10.60.8.2' })).toThrow(
      /must be approved/,
    );
  });

  it('accepts once the candidate is approved and target is inside allowlist', () => {
    const al = new Allowlist(['10.60.0.0/16']);
    store.db
      .update(schema.exploitCandidates)
      .set({ status: 'approved', updatedAt: nowIso() })
      .run();
    expect(() => gateReplay(al, store, { candidateId, targetIp: '10.60.8.2' })).not.toThrow();
  });

  it('refuses on unknown candidate id', () => {
    const al = new Allowlist(['10.60.0.0/16']);
    expect(() => gateReplay(al, store, { candidateId: 'cand_missing', targetIp: '10.60.8.2' })).toThrow(
      /not found/,
    );
  });
});
