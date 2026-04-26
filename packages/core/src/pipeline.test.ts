// Integration-ish test walking the full incident → candidate → patch → deploy
// → validation → replay-run pipeline through the Store primitives. Asserts
// the foreign-key-style links stay coherent across all steps.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from './db/index.js';
import type { KosaDb } from './db/index.js';
import { Store } from './store.js';
import { AuditLog } from './audit.js';
import { nowIso } from './ids.js';

let dir: string;
let db: KosaDb;
let store: Store;
let audit: AuditLog;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'kosa-pipeline-'));
  db = openDb(join(dir, 'state.db'));
  store = new Store(db);
  audit = new AuditLog(db);
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('incident pipeline', () => {
  it('links incident → candidate → patch → deploy → validation → run', () => {
    const ts = nowIso();
    const prov = { timestamp: ts, sourceAdapter: 'test', confidence: 1 };

    // 1. Watcher emits an incident for a defense-points drop.
    const incident = store.createIncident({
      kind: 'defense-points-drop',
      service: 'notes',
      fromTick: 4,
      toTick: 5,
      magnitude: 3,
      summary: 'lost 3 flags this tick',
      status: 'open',
      relatedCandidateIds: [],
      relatedPatchIds: [],
      provenance: prov,
    });

    // 2. InvestigateIncident produces a candidate exploit.
    const candidate = store.createCandidate({
      service: 'notes',
      summary: 'eval-based /notes/search dumps all flags',
      reproRequest: {
        proto: 'http',
        method: 'GET',
        path: '/notes/search?filter=true',
        headers: { 'user-agent': 'curl/7.88.0', 'X-Target-Port': '8080' },
        expectFlagRegex: 'FLAG\\{[^}]+\\}',
      },
      sourceSessionIds: ['sess-1', 'sess-2'],
      status: 'reproduced',
      confidence: 0.95,
      provenance: prov,
    });

    // 3. PatchService writes a patch.
    const patch = store.createPatch({
      service: 'notes',
      incidentId: incident.id,
      candidateId: candidate.id,
      branch: 'fix/notes-eval-filter',
      commitSha: 'abcd1234',
      diff: 'diff --git a/services/notes/server.js b/...',
      rationale: 'replace Function(...)() eval with substring match',
      smokeTest: 'passed',
      checkerPreservation: 'passed',
      exploitBlocked: 'yes',
      status: 'tested',
      provenance: prov,
    });

    // 4. Deploy runs and succeeds.
    const deploy = store.createDeploy({
      patchId: patch.id,
      strategy: 'git-ci',
      startedAt: ts,
      completedAt: ts,
      status: 'success',
      provenance: prov,
    });

    // 5. Validation confirms availability held + exploit blocked.
    const validation = store.createValidation({
      patchId: patch.id,
      deployId: deploy.id,
      ticksObserved: 3,
      availabilityHeld: true,
      exploitStillLands: false,
      verdict: 'pass',
      provenance: prov,
    });

    // 6. Human-approved replay against another team captures a flag.
    const run = store.recordExploitRun({
      candidateId: candidate.id,
      targetTeamId: 8,
      targetIp: '10.60.8.2',
      service: 'notes',
      tick: 6,
      success: true,
      capturedFlags: ['FLAG{pwned}'],
      durationMs: 120,
      provenance: prov,
    });

    // Audit should have entries for any human-approved actions.
    audit.record({
      actor: 'cli',
      tool: 'attack.replay',
      action: 'replay',
      inputsJson: JSON.stringify({ candidateId: candidate.id, targetIp: '10.60.8.2' }),
      approvedBy: 'kamikos',
      result: 'ok',
    });

    // Assertions: every link resolves.
    expect(incident.id).toMatch(/^inc_/);
    expect(candidate.id).toMatch(/^cand_/);
    expect(patch.candidateId).toBe(candidate.id);
    expect(patch.incidentId).toBe(incident.id);
    expect(deploy.patchId).toBe(patch.id);
    expect(validation.deployId).toBe(deploy.id);
    expect(validation.verdict).toBe('pass');
    expect(run.candidateId).toBe(candidate.id);
    expect(run.success).toBe(true);

    // Store-level roundtrip: fetched candidate still has the approved repro request.
    const fetched = store.getCandidate(candidate.id);
    expect(fetched?.reproRequest.path).toBe('/notes/search?filter=true');

    // Audit log has the replay entry.
    const recent = audit.recent();
    expect(recent.some((e) => e.tool === 'attack.replay')).toBe(true);
  });
});
