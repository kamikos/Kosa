import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from './db/index.js';
import type { KosaDb } from './db/index.js';
import { Store } from './store.js';
import { AuditLog } from './audit.js';
import { Allowlist } from './allowlist.js';
import { nowIso } from './ids.js';

let dir: string;
let db: KosaDb | null;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'kosa-test-'));
  db = null;
});

afterEach(() => {
  db?.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('Store', () => {
  it('round-trips a RoundState', () => {
    db = openDb(join(dir, 'test.db'));
    const store = new Store(db);
    store.insertRoundState({
      id: 'rs1',
      tick: 12,
      startedAt: nowIso(),
      ownTeamId: 7,
      teams: [
        {
          id: 7,
          name: 'us',
          totalScore: 100,
          services: {
            notes: {
              name: 'notes',
              up: true,
              availability: 1,
              attackPoints: 0,
              defensePoints: 0,
              flagsLost: 0,
              flagsCaptured: 0,
            },
          },
        },
      ],
      provenance: { timestamp: nowIso(), sourceAdapter: 'faust', confidence: 1 },
    });
    const latest = store.latestRound();
    expect(latest?.tick).toBe(12);
    expect(latest?.teams[0]?.name).toBe('us');
  });

  it('creates and lists incidents', () => {
    db = openDb(join(dir, 'test.db'));
    const store = new Store(db);
    const inc = store.createIncident({
      kind: 'availability-drop',
      service: 'notes',
      fromTick: 5,
      toTick: 6,
      magnitude: 0.5,
      summary: 'availability dropped',
      status: 'open',
      relatedCandidateIds: [],
      relatedPatchIds: [],
      provenance: { timestamp: nowIso(), sourceAdapter: 'watcher', confidence: 1 },
    });
    expect(inc.id).toMatch(/^inc_/);
    expect(store.openIncidents()).toHaveLength(1);
  });

  it('deduplicates open incidents by kind and service', () => {
    db = openDb(join(dir, 'test.db'));
    const store = new Store(db);

    const first = store.upsertOpenIncident({
      kind: 'defense-points-drop',
      service: 'notes',
      fromTick: 1,
      toTick: 2,
      magnitude: 1,
      summary: 'notes: 1 flags lost',
      status: 'open',
      relatedCandidateIds: [],
      relatedPatchIds: [],
      provenance: { timestamp: nowIso(), sourceAdapter: 'watcher', confidence: 1 },
    });
    const second = store.upsertOpenIncident({
      kind: 'defense-points-drop',
      service: 'notes',
      fromTick: 2,
      toTick: 3,
      magnitude: 2,
      summary: 'notes: 2 flags lost',
      status: 'open',
      relatedCandidateIds: [],
      relatedPatchIds: [],
      provenance: { timestamp: nowIso(), sourceAdapter: 'watcher', confidence: 1 },
    });

    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.incident.id).toBe(first.incident.id);
    expect(second.incident.fromTick).toBe(1);
    expect(second.incident.toTick).toBe(3);
    expect(second.incident.magnitude).toBe(3);
    expect(store.openIncidents()).toHaveLength(1);
  });

  it('links candidates to open service incidents', () => {
    db = openDb(join(dir, 'test.db'));
    const store = new Store(db);
    const incident = store.createIncident({
      kind: 'defense-points-drop',
      service: 'notes',
      fromTick: 1,
      toTick: 2,
      magnitude: 1,
      summary: 'notes exploited',
      status: 'open',
      relatedCandidateIds: [],
      relatedPatchIds: [],
      provenance: { timestamp: nowIso(), sourceAdapter: 'watcher', confidence: 1 },
    });
    const candidate = store.createCandidate({
      service: 'notes',
      summary: 'GET /notes/search?filter=true',
      reproRequest: { proto: 'http', method: 'GET', path: '/notes/search?filter=true' },
      sourceSessionIds: ['tr_1'],
      status: 'candidate',
      confidence: 0.8,
      provenance: { timestamp: nowIso(), sourceAdapter: 'test', confidence: 1 },
    });

    const linked = store.linkCandidateToOpenIncident(candidate);

    expect(linked?.id).toBe(incident.id);
    expect(linked?.relatedCandidateIds).toEqual([candidate.id]);
  });

  it('links patches to incidents and updates patch validation result', () => {
    db = openDb(join(dir, 'test.db'));
    const store = new Store(db);
    const incident = store.createIncident({
      kind: 'defense-points-drop',
      service: 'notes',
      fromTick: 1,
      toTick: 2,
      magnitude: 1,
      summary: 'notes exploited',
      status: 'open',
      relatedCandidateIds: [],
      relatedPatchIds: [],
      provenance: { timestamp: nowIso(), sourceAdapter: 'watcher', confidence: 1 },
    });
    const patch = store.createPatch({
      service: 'notes',
      incidentId: incident.id,
      branch: 'lab/local-notes-safe-search',
      diff: 'diff --git a/server.js b/server.js',
      rationale: 'replace eval search',
      smokeTest: 'pending',
      checkerPreservation: 'pending',
      exploitBlocked: 'pending',
      status: 'draft',
      provenance: { timestamp: nowIso(), sourceAdapter: 'test', confidence: 1 },
    });

    const linked = store.linkPatchToIncident(patch);
    const updated = store.updatePatchResult(patch.id, {
      smokeTest: 'passed',
      checkerPreservation: 'passed',
      exploitBlocked: 'yes',
      status: 'deployed',
    });

    expect(linked?.relatedPatchIds).toEqual([patch.id]);
    expect(updated?.smokeTest).toBe('passed');
    expect(updated?.checkerPreservation).toBe('passed');
    expect(updated?.exploitBlocked).toBe('yes');
    expect(updated?.status).toBe('deployed');
  });

  it('clears runtime state', () => {
    db = openDb(join(dir, 'test.db'));
    const store = new Store(db);
    store.createIncident({
      kind: 'availability-drop',
      service: 'notes',
      fromTick: 1,
      toTick: 2,
      magnitude: 0.5,
      summary: 'availability dropped',
      status: 'open',
      relatedCandidateIds: [],
      relatedPatchIds: [],
      provenance: { timestamp: nowIso(), sourceAdapter: 'watcher', confidence: 1 },
    });

    store.clearRuntimeState();

    expect(store.openIncidents()).toHaveLength(0);
    expect(store.listCandidates()).toHaveLength(0);
    expect(store.latestRound()).toBeNull();
  });
});

describe('AuditLog', () => {
  it('records and lists entries', () => {
    db = openDb(join(dir, 'audit.db'));
    const audit = new AuditLog(db);
    audit.record({
      actor: 'orchestrator',
      tool: 'deploy.push',
      action: 'push',
      inputsJson: '{"branch":"fix/xyz"}',
      result: 'ok',
    });
    expect(audit.recent()).toHaveLength(1);
  });
});

describe('Allowlist', () => {
  it('accepts IPs inside the configured CIDR', () => {
    const al = new Allowlist(['10.60.0.0/16']);
    expect(al.contains('10.60.7.42')).toBe(true);
    expect(al.contains('10.61.7.42')).toBe(false);
  });

  it('rejects targets outside the allowlist', () => {
    const al = new Allowlist(['10.60.0.0/16']);
    expect(() => al.assert('192.168.1.1', 'replay')).toThrow(/allowlist violation/);
  });

  it('treats empty allowlist as deny-all', () => {
    const al = new Allowlist([]);
    expect(al.isEmpty()).toBe(true);
    expect(al.contains('10.60.7.42')).toBe(false);
  });
});
