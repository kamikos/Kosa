import { describe, expect, it } from 'vitest';
import { gitCiAdapter } from './git-ci.js';
import type { DeployConfig, PatchAttempt } from '@kosa/core';

const mkPatch = (over: Partial<PatchAttempt> = {}): PatchAttempt => ({
  id: 'p1',
  service: 'notes',
  branch: 'fix/xyz',
  diff: 'diff --git a b',
  rationale: 'block eval',
  smokeTest: 'passed',
  checkerPreservation: 'passed',
  exploitBlocked: 'yes',
  status: 'tested',
  provenance: { timestamp: new Date().toISOString(), sourceAdapter: 'test', confidence: 1 },
  ...over,
});

const mkCfg = (over: Partial<DeployConfig> = {}): DeployConfig => ({
  strategy: 'git-ci',
  branch: 'main',
  ciProvider: 'github-actions',
  ...over,
});

describe('gitCiAdapter safety', () => {
  it('refuses to apply when deploy.remote is missing', async () => {
    // No remote → must fail cleanly without touching the filesystem.
    const result = await gitCiAdapter.apply(mkCfg({ remote: undefined }), mkPatch(), '/tmp/does-not-exist');
    expect(result.status).toBe('failed');
    expect(result.log).toMatch(/remote/i);
  });

  it('refuses to roll back without a recorded commitSha', async () => {
    const result = await gitCiAdapter.rollback(
      mkCfg({ remote: 'git@example.com:x/y.git' }),
      mkPatch({ commitSha: undefined }),
      '/tmp/does-not-exist',
    );
    expect(result.status).toBe('failed');
    expect(result.log).toMatch(/commitSha/);
  });

  it('declines to report CI status for non-GitHub providers', async () => {
    const s = await gitCiAdapter.status(mkCfg({ ciProvider: 'generic' }), 'run-123');
    expect(s).toBe('running');
  });
});
