// Locks in the dispatcher's working-tree fallback. When the patch-service
// agent edits the source but skips `mcp__repo__repo_commit`, the dispatcher
// must synthesize a PatchAttempt from `git diff` so the deploy + validate
// phases still run. This is the riskiest untested path — exercise it without
// hitting the real Anthropic SDK or the host's git.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { EventEmitter } from 'node:events';

import { AuditLog, Store, openDb, parseConfig, type KosaConfig } from '@kosa/core';
import { AutoApprovalSink } from './approval.js';

const FAKE_DIFF =
  '--- a/server.js\n' +
  '+++ b/server.js\n' +
  '@@ -1 +1 @@\n' +
  '-vulnerable\n' +
  '+patched\n';

vi.mock('./runner.js', () => ({
  runAgent: vi.fn(async () => ({
    messages: [],
    finalText: 'I edited the file but skipped repo_commit.',
    toolCalls: 3,
  })),
  loadPrompt: vi.fn(() => 'fake prompt'),
  defaultMcpServers: vi.fn(() => ({})),
  allowedToolsFor: vi.fn(() => []),
}));

vi.mock('node:child_process', async () => {
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  return {
    ...actual,
    execSync: vi.fn(() => FAKE_DIFF),
  };
});

vi.mock('@kosa/adapter-deploy', () => ({
  getDeployAdapter: vi.fn(() => ({
    apply: vi.fn(async () => ({ status: 'success', log: 'fake deploy' })),
  })),
}));

import { Dispatcher } from './dispatcher.js';

function makeConfig(serviceRepo: string): KosaConfig {
  return parseConfig({
    team: { id: 7, name: 'us', ownRanges: ['10.60.7.0/24'] },
    scoreboard: { url: 'http://lab', type: 'auto', pollIntervalMs: 10_000 },
    services: [{ name: 'notes', repo: serviceRepo, compose: 'notes-team7' }],
    trafficSources: [],
    deploy: { strategy: 'lab-docker', branch: 'main' },
    attack: { allowlist: ['10.60.0.0/16'], submitterAllowlist: [] },
    llm: { provider: 'anthropic', model: 'claude-opus-4-7' },
    stateDir: '.kosa',
  });
}

describe('dispatcher: synthesizePatchFromWorkingTree fallback', () => {
  let dir: string;
  let serviceRepo: string;
  let dbPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'kosa-disp-'));
    serviceRepo = join(dir, 'svc');
    mkdirSync(serviceRepo, { recursive: true });
    writeFileSync(join(serviceRepo, 'server.js'), 'patched\n');
    dbPath = join(dir, 'state.db');
  });

  afterEach(() => {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {/* ignore */}
    vi.clearAllMocks();
  });

  it('creates a PatchAttempt from the working-tree diff when the agent skipped repo_commit', async () => {
    const db = openDb(dbPath);
    const store = new Store(db);
    const audit = new AuditLog(db);
    const config = makeConfig(serviceRepo);
    const watcher = new EventEmitter();

    const candidate = store.createCandidate({
      service: 'notes',
      summary: 'GET /notes/search?filter=true',
      reproRequest: { proto: 'http', method: 'GET', path: '/notes/search?filter=true' },
      sourceSessionIds: [],
      status: 'candidate',
      confidence: 0.8,
      provenance: { timestamp: new Date().toISOString(), sourceAdapter: 'test', confidence: 1 },
    });

    const dispatcher = new Dispatcher({
      config,
      configPath: resolve(dir, 'kosa.config.json'),
      store,
      audit,
      watcher,
      approval: new AutoApprovalSink('auto'),
    });

    await dispatcher.processCandidate(candidate.id);

    const patches = store.listPatches();
    expect(patches).toHaveLength(1);
    const patch = patches[0]!;
    expect(patch.candidateId).toBe(candidate.id);
    expect(patch.service).toBe('notes');
    expect(patch.diff).toBe(FAKE_DIFF.trim());
    expect(patch.branch).toBe('dispatcher/auto');

    // Deploy proceeded after fallback (we mocked the adapter to return success),
    // so a DeployRun must exist and be linked to the synthesized patch.
    const deploys = store.listDeploys();
    expect(deploys).toHaveLength(1);
    expect(deploys[0]!.patchId).toBe(patch.id);
    expect(deploys[0]!.status).toBe('success');

    db.close();
  });

  it('skips deploy when the working-tree diff is empty', async () => {
    const cp = await import('node:child_process');
    (cp.execSync as ReturnType<typeof vi.fn>).mockReturnValueOnce('');

    const db = openDb(dbPath);
    const store = new Store(db);
    const audit = new AuditLog(db);
    const config = makeConfig(serviceRepo);
    const watcher = new EventEmitter();

    const candidate = store.createCandidate({
      service: 'notes',
      summary: 'noop',
      reproRequest: { proto: 'http', method: 'GET', path: '/' },
      sourceSessionIds: [],
      status: 'candidate',
      confidence: 0.5,
      provenance: { timestamp: new Date().toISOString(), sourceAdapter: 'test', confidence: 1 },
    });

    const dispatcher = new Dispatcher({
      config,
      configPath: resolve(dir, 'kosa.config.json'),
      store,
      audit,
      watcher,
      approval: new AutoApprovalSink('auto'),
    });

    await dispatcher.processCandidate(candidate.id);

    expect(store.listPatches()).toHaveLength(0);
    expect(store.listDeploys()).toHaveLength(0);

    db.close();
  });
});
