import { Command } from 'commander';
import pc from 'picocolors';
import { Allowlist, Store, isDryRun, nowIso } from '@kosa/core';
import { getSubmitter, type SubmitKind } from '@kosa/adapter-submit';
import { loadContext } from '../context.js';
import { step } from '../ui/progress.js';
import { hint } from '../ui/hint.js';

export function attackCommand(): Command {
  const cmd = new Command('attack').description('Manage ExploitCandidates and replays.');

  cmd
    .command('list')
    .description('List known ExploitCandidates.')
    .option('-c, --config <path>', 'path to kosa.config.json')
    .action(async (opts: { config?: string }) => {
      const ctx = loadContext(opts);
      const store = new Store(ctx.db);
      const candidates = store.listCandidates();
      if (candidates.length === 0) {
        console.log(pc.dim('no candidates yet'));
        return;
      }
      for (const c of candidates) {
        console.log(
          `${pc.bold(c.id)}  ${c.service.padEnd(12)}  ${c.status.padEnd(12)}  conf=${c.confidence.toFixed(2)}  ${c.summary}`,
        );
      }
    });

  cmd
    .command('approve')
    .description('Approve a candidate for replay.')
    .argument('<candidateId>', 'candidate id')
    .option('-c, --config <path>', 'path to kosa.config.json')
    .action(async (candidateId: string, opts: { config?: string }) => {
      const ctx = loadContext(opts);
      const store = new Store(ctx.db);
      store.approveCandidate(candidateId);
      ctx.audit.record({
        actor: 'cli',
        tool: 'attack.approve',
        action: 'approve',
        inputsJson: JSON.stringify({ candidateId }),
        approvedBy: process.env.USER ?? 'user',
      });
      console.log(pc.green(`approved ${candidateId}`));
    });

  cmd
    .command('replay')
    .description('Replay a candidate against a single target (enforces allowlist).')
    .argument('<candidateId>', 'candidate id')
    .requiredOption('--target-ip <ip>', 'target IP')
    .requiredOption('--target-team <id>', 'target team id')
    .option('--target-port <port>', 'target TCP port for local labs')
    .requiredOption('--tick <n>', 'current tick', (v) => Number(v))
    .option('-c, --config <path>', 'path to kosa.config.json')
    .action(
      async (
        candidateId: string,
        opts: { config?: string; targetIp: string; targetTeam: string; targetPort?: string; tick: number },
      ) => {
        const ctx = loadContext(opts);
        const store = new Store(ctx.db);
        const allowlist = new Allowlist(ctx.config.attack.allowlist);
        if (allowlist.isEmpty()) {
          console.error(pc.red('attack.allowlist is empty — refusing to replay'));
          process.exit(2);
        }
        try {
          allowlist.assert(opts.targetIp, 'replay');
        } catch (err) {
          console.error(pc.red((err as Error).message));
          process.exit(2);
        }
        const candidate = store.getCandidate(candidateId);
        if (!candidate) {
          console.error(pc.red(`candidate ${candidateId} not found`));
          process.exit(1);
        }
        if (candidate.status !== 'approved') {
          console.error(pc.red(`candidate status is '${candidate.status}' — must be 'approved' to replay`));
          process.exit(2);
        }
        const dryRun = isDryRun(ctx.config);
        const started = Date.now();
        const req = candidate.reproRequest;
        let success = false;
        let flags: string[] = [];
        let errorMsg: string | undefined;
        const headers = { ...(req.headers ?? {}) };
        const headerPort = headers['X-Target-Port'] ?? headers['x-target-port'];
        delete headers['X-Target-Port'];
        delete headers['x-target-port'];
        const port = opts.targetPort ?? headerPort ?? '80';
        const url = `http://${opts.targetIp}:${port}${req.path ?? '/'}`;
        if (dryRun) {
          console.log(pc.yellow(`⚠ DRY RUN: would replay ${req.method ?? 'POST'} ${url} (no fetch performed)`));
          errorMsg = 'DRY RUN: skipped real fetch';
        }
        const s = dryRun ? null : step(`Replaying ${req.method ?? 'POST'} ${url}`);
        try {
          if (dryRun) throw new Error(errorMsg!);
          if (req.proto !== 'http') throw new Error(`replay for proto '${req.proto}' not implemented`);
          const res = await fetch(url, {
            method: req.method ?? 'POST',
            headers,
            body: req.method === 'GET' || !req.body ? undefined : req.body,
            signal: AbortSignal.timeout(10_000),
          });
          const text = await res.text();
          if (req.expectFlagRegex) {
            const hits = text.match(new RegExp(req.expectFlagRegex, 'g'));
            if (hits) {
              flags = [...new Set(hits)];
              success = flags.length > 0;
            }
          } else {
            success = res.ok;
          }
          if (s) {
            if (success) s.ok(`captured ${flags.length} flag(s) in ${Date.now() - started}ms`);
            else s.warn(`HTTP ${res.status}, no flags matched`);
          }
        } catch (err) {
          errorMsg = (err as Error).message;
          if (s) s.fail(errorMsg);
          if (!dryRun) {
            if (/abort|timeout/i.test(errorMsg)) {
              hint('target unreachable (10s timeout) — is the lab up? try: corepack pnpm kosa lab doctor');
            } else if (/ECONNREFUSED/i.test(errorMsg)) {
              hint(`nothing listening at ${url} — check the target port and lab health`);
            }
          }
        }
        const run = store.recordExploitRun({
          candidateId,
          targetTeamId: opts.targetTeam,
          targetIp: opts.targetIp,
          service: candidate.service,
          tick: opts.tick,
          success,
          capturedFlags: flags,
          durationMs: Date.now() - started,
          error: errorMsg,
          provenance: { timestamp: nowIso(), sourceAdapter: 'cli', confidence: 1 },
        });
        console.log(
          success
            ? pc.green(`run ${run.id}: captured ${flags.length} flag(s)`)
            : pc.red(`run ${run.id}: failed — ${errorMsg ?? 'no flags'}`),
        );
      },
    );

  cmd
    .command('submit')
    .description('Submit flags via the configured submitter.')
    .requiredOption('--flags <list>', 'comma-separated flags')
    .option('--kind <kind>', 'submitter kind', 'generic-http')
    .option('-c, --config <path>', 'path to kosa.config.json')
    .action(async (opts: { config?: string; flags: string; kind: string }) => {
      const ctx = loadContext(opts);
      const submitter = getSubmitter(opts.kind as SubmitKind);
      const flags = opts.flags.split(',').map((s) => s.trim()).filter(Boolean);
      const result = await submitter.submit(ctx.config.attack, flags);
      console.log(`accepted=${result.accepted} rejected=${result.rejected}`);
      for (const d of result.details.slice(0, 10)) console.log(pc.dim(`  ${d}`));
    });

  return cmd;
}
