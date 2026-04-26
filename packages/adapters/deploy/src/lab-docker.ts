import { basename, dirname, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import type { DeployConfig, DeployRun, PatchAttempt } from '@kosa/core';
import type { DeployAdapter, DeployResult } from './types.js';

function run(
  command: string,
  args: string[],
  cwd: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((res) => {
    const child = spawn(command, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.on('error', (err) => res({ code: -1, stdout, stderr: err.message }));
    child.on('close', (code) => res({ code: code ?? -1, stdout, stderr }));
  });
}

function labDirFromRepo(repoPath: string): string {
  let cursor = resolve(repoPath);
  for (let i = 0; i < 8; i += 1) {
    if (basename(cursor) === 'lab') return cursor;
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return resolve(repoPath, '../..');
}

function composeService(patch: PatchAttempt, repoPath: string): string {
  const service = patch.service || basename(resolve(repoPath));
  return `${service}-team7`;
}

function localHealthUrl(patch: PatchAttempt): string | null {
  if (patch.service === 'notes') return 'http://localhost:8087/health';
  if (patch.service === 'vault') return 'http://localhost:8187/health';
  return null;
}

async function waitForServiceHealth(patch: PatchAttempt, timeoutMs = 45_000): Promise<{ ok: boolean; log: string }> {
  const url = localHealthUrl(patch);
  if (!url) return { ok: true, log: 'health wait skipped: no local health URL for service' };
  const deadline = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
      if (res.ok) return { ok: true, log: `health ok: ${url} HTTP ${res.status}` };
      last = `HTTP ${res.status}`;
    } catch (err) {
      last = (err as Error).message;
    }
    await new Promise((res) => setTimeout(res, 1000));
  }
  return { ok: false, log: `health timeout: ${url} ${last}` };
}

async function checkerSmoke(patch: PatchAttempt): Promise<{ ok: boolean; log: string }> {
  const base = process.env.KOSA_LAB_URL ?? 'http://localhost:8000';
  try {
    const root = base.replace(/\/$/, '');
    const res = await fetch(`${root}/api/lab/run-checker`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ service: patch.service, target: 7 }),
      signal: AbortSignal.timeout(20_000),
    });
    const text = await res.text();
    if (!res.ok) return { ok: false, log: `checker smoke HTTP ${res.status}: ${text}` };
    const body = text ? JSON.parse(text) : {};
    if (Number(body.failed ?? 0) === 0) return { ok: true, log: `checker smoke ok: ${text}` };

    const recovery = await fetch(`${root}/api/lab/next-round`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ checks: true }),
      signal: AbortSignal.timeout(20_000),
    });
    const recoveryText = await recovery.text();
    if (!recovery.ok) {
      return {
        ok: false,
        log: `checker smoke failed: ${text}\nrecovery next-round HTTP ${recovery.status}: ${recoveryText}`,
      };
    }
    const recoveryBody = recoveryText ? JSON.parse(recoveryText) : {};
    const recoveryFailed = Number(recoveryBody.checker?.failed ?? 0);
    if (recoveryFailed > 0) {
      return { ok: false, log: `checker smoke failed: ${text}\nrecovery next-round failed: ${recoveryText}` };
    }
    return { ok: true, log: `checker smoke recovered after next round: ${text}\n${recoveryText}` };
  } catch (err) {
    return { ok: false, log: `checker smoke error: ${(err as Error).message}` };
  }
}

export const labDockerAdapter: DeployAdapter = {
  kind: 'lab-docker',

  async apply(_cfg: DeployConfig, patch: PatchAttempt, repoPath: string): Promise<DeployResult> {
    const labDir = labDirFromRepo(repoPath);
    const target = composeService(patch, repoPath);
    const deploy = await run('docker', ['compose', 'up', '-d', '--build', target], labDir);
    const deployLog = `$ docker compose up -d --build ${target}\n${deploy.stdout}${deploy.stderr}`;
    if (deploy.code !== 0) return { status: 'failed', log: deployLog };

    const health = await waitForServiceHealth(patch);
    if (!health.ok) return { status: 'failed', log: `${deployLog}\n\n${health.log}` };

    const smoke = await checkerSmoke(patch);
    const log = `${deployLog}\n\n${health.log}\n${smoke.log}`;
    return { status: smoke.ok ? 'success' : 'failed', log };
  },

  async rollback(_cfg: DeployConfig, patch: PatchAttempt, repoPath: string): Promise<DeployResult> {
    const labDir = labDirFromRepo(repoPath);
    const target = composeService(patch, repoPath);
    const restart = await run('docker', ['compose', 'up', '-d', '--build', target], labDir);
    const log = `$ docker compose up -d --build ${target}\n${restart.stdout}${restart.stderr}`;
    return { status: restart.code === 0 ? 'rolled-back' : 'failed', log };
  },

  async status(_cfg: DeployConfig, ciRunId: string): Promise<DeployRun['status']> {
    if (!ciRunId || ciRunId.startsWith('lab-docker')) return 'success';
    return 'running';
  },
};
