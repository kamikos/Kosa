import { z } from 'zod';
import { Store, makeId, nowIso } from '@kosa/core';
import { getDeployAdapter } from '@kosa/adapter-deploy';
import { resolve } from 'node:path';
import { McpServer, loadKosaContext, runStdio, textResult, errorResult } from './server-helpers.js';

export function createDeployServer(): McpServer {
  const ctx = loadKosaContext();
  const store = new Store(ctx.db);
  const server = new McpServer({ name: 'kosa-deploy', version: '0.1.0' });

  server.tool(
    'deploy.push',
    'Deploy a PatchAttempt via the configured strategy. Requires per-action approval (see config.llm.approval.deploy).',
    { patchId: z.string() },
    async ({ patchId }) => {
      try {
        const patch = store.getPatch(patchId);
        if (!patch) throw new Error(`patch ${patchId} not found`);
        const svc = ctx.config.services.find((s) => s.name === patch.service);
        if (!svc) throw new Error(`unknown service ${patch.service}`);
        const adapter = getDeployAdapter(ctx.config.deploy.strategy);
        const deployRecord = store.createDeploy({
          patchId,
          strategy: ctx.config.deploy.strategy,
          startedAt: nowIso(),
          status: 'running',
          provenance: { timestamp: nowIso(), sourceAdapter: 'deploy-mcp', confidence: 1 },
        });
        const patchWithProvenance = {
          id: patch.id,
          service: patch.service,
          branch: patch.branch,
          commitSha: patch.commitSha ?? undefined,
          diff: patch.diff,
          rationale: patch.rationale,
          smokeTest: patch.smokeTest as 'pending',
          checkerPreservation: patch.checkerPreservation as 'pending',
          exploitBlocked: patch.exploitBlocked as 'pending',
          status: patch.status as 'draft',
          provenance: { timestamp: patch.createdAt, sourceAdapter: 'store', confidence: 1 },
        };
        const result = await adapter.apply(ctx.config.deploy, patchWithProvenance, resolve(svc.repo));
        ctx.audit.record({
          actor: 'mcp',
          tool: 'deploy.push',
          action: 'push',
          rationale: patch.rationale,
          inputsJson: JSON.stringify({ patchId, branch: patch.branch }),
          outputSummary: `status=${result.status}`,
          result: result.status === 'failed' ? 'error' : 'ok',
        });
        return textResult({ deployId: deployRecord.id, ...result });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.tool(
    'deploy.rollback',
    'Revert a deployed patch. Requires approval (config.llm.approval.rollback).',
    { patchId: z.string() },
    async ({ patchId }) => {
      try {
        const patch = store.getPatch(patchId);
        if (!patch) throw new Error(`patch ${patchId} not found`);
        const svc = ctx.config.services.find((s) => s.name === patch.service);
        if (!svc) throw new Error(`unknown service ${patch.service}`);
        const adapter = getDeployAdapter(ctx.config.deploy.strategy);
        const patchWithProvenance = {
          id: patch.id,
          service: patch.service,
          branch: patch.branch,
          commitSha: patch.commitSha ?? undefined,
          diff: patch.diff,
          rationale: patch.rationale,
          smokeTest: patch.smokeTest as 'pending',
          checkerPreservation: patch.checkerPreservation as 'pending',
          exploitBlocked: patch.exploitBlocked as 'pending',
          status: patch.status as 'draft',
          provenance: { timestamp: patch.createdAt, sourceAdapter: 'store', confidence: 1 },
        };
        const result = await adapter.rollback(ctx.config.deploy, patchWithProvenance, resolve(svc.repo));
        ctx.audit.record({
          actor: 'mcp',
          tool: 'deploy.rollback',
          action: 'rollback',
          inputsJson: JSON.stringify({ patchId }),
          outputSummary: `status=${result.status}`,
          result: result.status === 'failed' ? 'error' : 'ok',
        });
        return textResult(result);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.tool(
    'deploy.status',
    'Poll CI for the status of a deploy run.',
    { ciRunId: z.string() },
    async ({ ciRunId }) => {
      try {
        const adapter = getDeployAdapter(ctx.config.deploy.strategy);
        const status = await adapter.status(ctx.config.deploy, ciRunId);
        return textResult({ ciRunId, status });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  return server;
}

export async function main(): Promise<void> {
  await runStdio(createDeployServer());
}
