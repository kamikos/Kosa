import { Command } from 'commander';
import pc from 'picocolors';
import { Store } from '@kosa/core';
import {
  buildFingerprint,
  candidateFromExploitTraffic,
  candidateMatchesTraffic,
  classifyBatch,
  getTrafficAdapter,
  type CheckerFingerprint,
} from '@kosa/adapter-traffic';
import { loadContext } from '../context.js';
import { step } from '../ui/progress.js';
import { hint } from '../ui/hint.js';

export function analyzeTrafficCommand(): Command {
  return new Command('analyze-traffic')
    .description('Ingest traffic from configured sources, build checker fingerprints, and classify.')
    .option('-c, --config <path>', 'path to kosa.config.json')
    .option('--service <name>', 'limit to one service')
    .option('--since <iso>', 'ISO timestamp')
    .option('--limit <n>', 'max events to ingest per source', (v) => Number(v))
    .action(async (opts: { config?: string; service?: string; since?: string; limit?: number }) => {
      const ctx = loadContext(opts);
      const store = new Store(ctx.db);
      const fingerprints = new Map<string, CheckerFingerprint>();
      let totalIngested = 0;

      for (const src of ctx.config.trafficSources) {
        const s = step(`Ingesting from ${src.type}`);
        let n = 0;
        try {
          const adapter = getTrafficAdapter(src.type);
          for await (const ev of adapter.ingest(src, {
            service: opts.service,
            sinceIso: opts.since,
            limit: opts.limit,
          })) {
            store.insertTraffic(ev);
            n += 1;
            if (n % 100 === 0) s.update(`Ingesting from ${src.type} · ${n} events`);
          }
          totalIngested += n;
          s.ok(`ingested ${n} events from ${src.type}`);
        } catch (err) {
          s.warn(`${src.type}: ${(err as Error).message}`);
        }
      }
      console.log(pc.dim(`total ingested: ${totalIngested} events`));

      const services = opts.service ? [opts.service] : ctx.config.services.map((s) => s.name);
      const candidates = store.listCandidates();
      let candidatesCreated = 0;

      type Row = { svc: string; events: number; checker: number; exploit: number; unknown: number; uas: number; paths: number };
      const rows: Row[] = [];

      for (const svc of services) {
        const events = store.trafficForService(svc);
        const fp = buildFingerprint(svc, events, 0);
        fingerprints.set(svc, fp);
        const classified = classifyBatch(events, fingerprints);
        let checker = 0;
        let exploit = 0;
        let unknown = 0;
        for (const c of classified) {
          if (c.classification !== 'unknown') store.insertTraffic(c);
          if (c.classification === 'checker') checker++;
          else if (c.classification === 'exploit') {
            exploit++;
            const draft = candidateFromExploitTraffic(c);
            if (draft && !candidates.some((candidate) => candidateMatchesTraffic(candidate, c))) {
              const candidate = store.createCandidate(draft);
              store.linkCandidateToOpenIncident(candidate);
              candidates.push(candidate);
              candidatesCreated++;
              console.log(pc.yellow(`  ${pc.bold('candidate')} ${candidate.id}: ${candidate.summary}`));
            }
          } else unknown++;
        }
        rows.push({ svc, events: events.length, checker, exploit, unknown, uas: fp.userAgents.size, paths: fp.paths.size });
      }

      console.log('');
      console.log(pc.bold(['service', 'events', 'checker', 'exploit', 'unknown', 'UAs', 'paths'].map((h) => h.padEnd(10)).join('')));
      console.log(pc.dim('─'.repeat(70)));
      for (const r of rows) {
        const line = [
          r.svc.padEnd(10),
          String(r.events).padEnd(10),
          pc.green(String(r.checker).padEnd(10)),
          (r.exploit > 0 ? pc.red : pc.dim)(String(r.exploit).padEnd(10)),
          pc.dim(String(r.unknown).padEnd(10)),
          String(r.uas).padEnd(10),
          String(r.paths).padEnd(10),
        ].join('');
        console.log(line);
      }

      if (candidatesCreated > 0) console.log(pc.green(`\n✓ created ${candidatesCreated} candidate(s)`));
      else if (rows.every((r) => r.exploit === 0)) hint('no exploit traffic classified yet — run an attack first or relax minSamples');
    });
}
