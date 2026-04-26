import { z } from 'zod';
import { Store, makeId, nowIso } from '@kosa/core';
import { simpleGit } from 'simple-git';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { McpServer, loadKosaContext, runStdio, textResult, errorResult } from './server-helpers.js';

export function createRepoServer(): McpServer {
  const ctx = loadKosaContext();
  const store = new Store(ctx.db);
  const server = new McpServer({ name: 'kosa-repo', version: '0.1.0' });

  function serviceRepoPath(service: string): string {
    const svc = ctx.config.services.find((s) => s.name === service);
    if (!svc) throw new Error(`unknown service: ${service}`);
    return resolve(svc.repo);
  }

  server.tool(
    'repo.read',
    'Read a file inside a service repo (path is relative to the service repo root).',
    { service: z.string(), path: z.string() },
    async ({ service, path }) => {
      try {
        const full = join(serviceRepoPath(service), path);
        const content = readFileSync(full, 'utf8');
        return textResult({ service, path, content });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.tool(
    'repo.write',
    'Write a file inside a service repo. Does not commit — use repo.commit after.',
    { service: z.string(), path: z.string(), content: z.string() },
    async ({ service, path, content }) => {
      try {
        const full = join(serviceRepoPath(service), path);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, content, 'utf8');
        return textResult({ service, path, bytes: Buffer.byteLength(content) });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.tool(
    'repo.branch',
    'Create or switch to a branch in a service repo.',
    { service: z.string(), branch: z.string() },
    async ({ service, branch }) => {
      try {
        const g = simpleGit(serviceRepoPath(service));
        const branches = await g.branchLocal();
        if (branches.all.includes(branch)) await g.checkout(branch);
        else await g.checkoutLocalBranch(branch);
        return textResult({ service, branch });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.tool(
    'repo.commit',
    'Stage and commit all changes on the current branch. Creates a PatchAttempt record.',
    {
      service: z.string(),
      message: z.string(),
      rationale: z.string(),
      incidentId: z.string().optional(),
      candidateId: z.string().optional(),
    },
    async ({ service, message, rationale, incidentId, candidateId }) => {
      try {
        const repoPath = serviceRepoPath(service);
        const g = simpleGit(repoPath);
        // Scope diff to this service path. Service repos are nested inside the
        // outer Kosa workspace (no inner .git), so an unscoped `git diff HEAD`
        // would include unrelated working-tree changes from the parent repo.
        const preDiff = await g.diff(['HEAD', '--', '.']);
        if (!preDiff.trim()) return errorResult(new Error('nothing to commit'));
        await g.add('.');
        const res = await g.commit(message);
        const branch = (await g.branchLocal()).current;
        // Capture exactly what was committed — pathspec-scoped, so the patch
        // record reflects only the service files the agent actually changed.
        const diff = await g.diff([`${res.commit}^`, res.commit, '--', '.']);
        const patch = store.createPatch({
          service,
          incidentId,
          candidateId,
          branch,
          commitSha: res.commit,
          diff: diff.trim() ? diff : preDiff,
          rationale,
          smokeTest: 'pending',
          checkerPreservation: 'pending',
          exploitBlocked: 'pending',
          status: 'draft',
          provenance: { timestamp: nowIso(), sourceAdapter: 'repo-mcp', confidence: 1 },
        });
        ctx.audit.record({
          actor: 'mcp',
          tool: 'repo.commit',
          action: 'commit',
          rationale,
          inputsJson: JSON.stringify({ service, branch, message }),
          outputSummary: `commit ${res.commit} on ${branch}`,
        });
        return textResult({ patchId: patch.id, branch, commitSha: res.commit });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.tool(
    'repo.status',
    'Return git status and current branch for a service repo.',
    { service: z.string() },
    async ({ service }) => {
      try {
        const g = simpleGit(serviceRepoPath(service));
        const status = await g.status();
        return textResult({
          service,
          branch: status.current,
          modified: status.modified,
          created: status.created,
          deleted: status.deleted,
          notAdded: status.not_added,
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  return server;
}

export async function main(): Promise<void> {
  await runStdio(createRepoServer());
}
