import type { DeployConfig, PatchAttempt, DeployRun } from '@kosa/core';
import { simpleGit, type SimpleGit } from 'simple-git';
import type { DeployAdapter, DeployResult } from './types.js';

function git(repoPath: string): SimpleGit {
  return simpleGit(repoPath);
}

async function ensureBranch(g: SimpleGit, branch: string): Promise<void> {
  const branches = await g.branchLocal();
  if (branches.all.includes(branch)) {
    await g.checkout(branch);
  } else {
    await g.checkoutLocalBranch(branch);
  }
}

export const gitCiAdapter: DeployAdapter = {
  kind: 'git-ci',

  async apply(cfg: DeployConfig, patch: PatchAttempt, repoPath: string): Promise<DeployResult> {
    if (!cfg.remote) {
      return { status: 'failed', log: 'deploy.remote is not configured' };
    }
    const g = git(repoPath);
    await ensureBranch(g, patch.branch);
    const remotes = await g.getRemotes(true);
    if (!remotes.find((r) => r.name === 'origin')) {
      await g.addRemote('origin', cfg.remote);
    }
    try {
      const push = await g.push('origin', patch.branch, ['--set-upstream']);
      const log = JSON.stringify(push, null, 2);
      return { status: 'running', log };
    } catch (err) {
      return { status: 'failed', log: (err as Error).message };
    }
  },

  async rollback(_cfg: DeployConfig, patch: PatchAttempt, repoPath: string): Promise<DeployResult> {
    if (!patch.commitSha) {
      return { status: 'failed', log: 'cannot roll back: no commitSha recorded' };
    }
    const g = git(repoPath);
    try {
      const revert = await g.raw(['revert', '--no-edit', patch.commitSha]);
      const push = await g.push('origin', patch.branch);
      return { status: 'rolled-back', log: `${revert}\n${JSON.stringify(push)}` };
    } catch (err) {
      return { status: 'failed', log: (err as Error).message };
    }
  },

  async status(cfg: DeployConfig, ciRunId: string): Promise<DeployRun['status']> {
    if (cfg.ciProvider !== 'github-actions' || !cfg.ciStatusUrl) return 'running';
    const headers: Record<string, string> = { accept: 'application/vnd.github+json' };
    if (cfg.ciToken) headers['Authorization'] = `Bearer ${cfg.ciToken}`;
    const url = `${cfg.ciStatusUrl.replace(/\/$/, '')}/actions/runs/${ciRunId}`;
    const res = await fetch(url, { headers });
    if (!res.ok) return 'running';
    const body = (await res.json()) as { status?: string; conclusion?: string };
    if (body.status !== 'completed') return 'running';
    if (body.conclusion === 'success') return 'success';
    return 'failed';
  },
};
