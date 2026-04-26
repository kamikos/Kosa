import { z } from 'zod';
import { Allowlist, Store, nowIso, assertSubmitterAllowed } from '@kosa/core';
import { getSubmitter, type SubmitKind } from '@kosa/adapter-submit';
import { McpServer, loadKosaContext, runStdio, textResult, errorResult } from './server-helpers.js';

export function createAttackServer(): McpServer {
  const ctx = loadKosaContext();
  const store = new Store(ctx.db);
  const allowlist = new Allowlist(ctx.config.attack.allowlist);
  const server = new McpServer({ name: 'kosa-attack', version: '0.1.0' });

  server.tool(
    'attack.list_candidates',
    'List known ExploitCandidates with status and confidence.',
    {},
    async () => textResult(store.listCandidates()),
  );

  server.tool(
    'attack.replay',
    'Replay an approved ExploitCandidate against an allowlisted target. Refuses if target IP is outside attack.allowlist. Requires approval.',
    {
      candidateId: z.string(),
      targetTeamId: z.union([z.string(), z.number()]),
      targetIp: z.string(),
      service: z.string(),
      tick: z.number().int(),
      substitutions: z.record(z.string(), z.string()).optional(),
    },
    async ({ candidateId, targetTeamId, targetIp, service, tick, substitutions }) => {
      try {
        if (allowlist.isEmpty()) throw new Error('attack.allowlist is empty — refusing to replay');
        allowlist.assert(targetIp, 'replay');
        const candidate = store.getCandidate(candidateId);
        if (!candidate) throw new Error(`candidate ${candidateId} not found`);
        if (candidate.status !== 'approved' && candidate.status !== 'reproduced' && candidate.status !== 'weaponized') {
          throw new Error(`candidate status is '${candidate.status}' — must be approved/reproduced/weaponized`);
        }
        const req = candidate.reproRequest;
        const started = Date.now();
        let success = false;
        let capturedFlags: string[] = [];
        let errorMsg: string | undefined;
        try {
          if (req.proto === 'http') {
            const headers = { ...(req.headers ?? {}) };
            let body = req.body ?? '';
            let path = req.path ?? '/';
            if (substitutions) {
              for (const [k, v] of Object.entries(substitutions)) {
                body = body.replaceAll(`{{${k}}}`, v);
                path = path.replaceAll(`{{${k}}}`, v);
              }
            }
            const port = headers['X-Target-Port'] ?? '80';
            const url = `http://${targetIp}:${port}${path}`;
            const res = await fetch(url, {
              method: req.method ?? 'POST',
              headers,
              body: req.method === 'GET' || !body ? undefined : body,
              signal: AbortSignal.timeout(10_000),
            });
            const text = await res.text();
            if (req.expectFlagRegex) {
              const re = new RegExp(req.expectFlagRegex, 'g');
              const hits = text.match(re);
              if (hits && hits.length > 0) {
                capturedFlags = [...new Set(hits)];
                success = true;
              }
            } else {
              success = res.ok;
            }
          } else {
            throw new Error(`replay for proto '${req.proto}' not implemented`);
          }
        } catch (err) {
          errorMsg = (err as Error).message;
        }
        const run = store.recordExploitRun({
          candidateId,
          targetTeamId,
          targetIp,
          service,
          tick,
          success,
          capturedFlags,
          durationMs: Date.now() - started,
          error: errorMsg,
          provenance: { timestamp: nowIso(), sourceAdapter: 'attack-mcp', confidence: 1 },
        });
        ctx.audit.record({
          actor: 'mcp',
          tool: 'attack.replay',
          action: 'replay',
          inputsJson: JSON.stringify({ candidateId, targetIp, service, tick }),
          outputSummary: success ? `captured ${capturedFlags.length} flags` : errorMsg ?? 'no flags',
          result: success ? 'ok' : 'error',
        });
        return textResult({ runId: run.id, success, capturedFlags, error: errorMsg });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.tool(
    'flags.submit',
    'Submit captured flags via the configured submitter. Requires approval.',
    {
      flags: z.array(z.string()).min(1),
      submitterKind: z.enum(['faust-tcp', 'enoflag-http', 'generic-http']).default('generic-http'),
    },
    async ({ flags, submitterKind }) => {
      try {
        // Gate BEFORE invoking the submitter. A misconfigured/tampered
        // submitterUrl would otherwise leak flags to an opponent endpoint.
        assertSubmitterAllowed(ctx.config);
        const submitter = getSubmitter(submitterKind as SubmitKind);
        const result = await submitter.submit(ctx.config.attack, flags);
        ctx.audit.record({
          actor: 'mcp',
          tool: 'flags.submit',
          action: 'submit',
          inputsJson: JSON.stringify({ count: flags.length, submitterKind }),
          outputSummary: `accepted=${result.accepted} rejected=${result.rejected}`,
        });
        return textResult(result);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.tool(
    'attack.approve_candidate',
    'Mark an ExploitCandidate as approved for replay.',
    { candidateId: z.string(), approvedBy: z.string() },
    async ({ candidateId, approvedBy }) => {
      store.approveCandidate(candidateId);
      ctx.audit.record({
        actor: 'mcp',
        tool: 'attack.approve_candidate',
        action: 'approve',
        inputsJson: JSON.stringify({ candidateId }),
        approvedBy,
      });
      return textResult({ candidateId, status: 'approved', approvedBy });
    },
  );

  return server;
}

export async function main(): Promise<void> {
  await runStdio(createAttackServer());
}
