import { Command } from 'commander';
import pc from 'picocolors';
import { Store, type TrafficEvent } from '@kosa/core';
import { detectScoreboard, deltasToIncidents, getAdapter } from '@kosa/adapter-scoreboard';
import { hint } from '../ui/hint.js';
import {
  buildFingerprint,
  candidateFromExploitTraffic,
  candidateMatchesTraffic,
  classifyBatch,
  getTrafficAdapter,
  type CheckerFingerprint,
} from '@kosa/adapter-traffic';
import { loadContext } from '../context.js';

async function ingestTraffic(
  ctx: ReturnType<typeof loadContext>,
  store: Store,
): Promise<{ ingested: number; candidates: number }> {
  let ingested = 0;
  for (const source of ctx.config.trafficSources) {
    const adapter = getTrafficAdapter(source.type);
    try {
      for await (const event of adapter.ingest(source, { limit: 2000 })) {
        store.insertTraffic(event);
        ingested++;
      }
    } catch (err) {
      const isTty = Boolean(process.stdout.isTTY);
      if (isTty) process.stdout.write(`\r\u001b[2K`);
      console.log(pc.yellow(`  traffic ${source.type}: ${(err as Error).message}`));
    }
  }

  const fingerprints = new Map<string, CheckerFingerprint>();
  for (const service of ctx.config.services) {
    const events = store.trafficForService(service.name);
    fingerprints.set(service.name, buildFingerprint(service.name, events, 0));
  }

  const classifiedEvents: TrafficEvent[] = [];
  for (const service of ctx.config.services) {
    const events = store.trafficForService(service.name);
    for (const event of classifyBatch(events, fingerprints, { minSamples: 3 })) {
      if (event.classification !== 'unknown') {
        store.insertTraffic(event);
        classifiedEvents.push(event);
      }
    }
  }

  const candidates = store.listCandidates();
  let created = 0;
  for (const event of classifiedEvents) {
    const draft = candidateFromExploitTraffic(event);
    if (!draft) continue;
    if (candidates.some((candidate) => candidateMatchesTraffic(candidate, event))) continue;
    const candidate = store.createCandidate(draft);
    store.linkCandidateToOpenIncident(candidate);
    candidates.push(candidate);
    created++;
    const isTty = Boolean(process.stdout.isTTY);
    if (isTty) process.stdout.write(`\r\u001b[2K`);
    console.log(pc.yellow(`  ${pc.bold('candidate')} ${candidate.id}: ${candidate.summary}`));
  }

  return { ingested, candidates: created };
}

export function monitorCommand(): Command {
  return new Command('monitor')
    .description('Watcher loop: poll scoreboard every tick, emit incidents.')
    .option('-c, --config <path>', 'path to kosa.config.json')
    .option('--once', 'run a single tick and exit', false)
    .action(async (opts: { config?: string; once: boolean }) => {
      const ctx = loadContext(opts);
      const store = new Store(ctx.db);
      const kind =
        ctx.config.scoreboard.type === 'auto'
          ? (await detectScoreboard(ctx.config.scoreboard)).adapter.kind
          : ctx.config.scoreboard.type;
      const adapter = getAdapter(kind);

      const isTty = Boolean(process.stdout.isTTY);
      console.log(pc.cyan(`watcher: adapter=${kind} interval=${ctx.config.scoreboard.pollIntervalMs}ms`));
      hint('press Ctrl+C to stop · incident/candidate lines break the status redraw');

      let totalEvents = 0;
      let totalIncidents = 0;
      let totalCandidates = 0;

      const writeStatus = (line: string) => {
        if (isTty) process.stdout.write(`\r\u001b[2K${line}`);
        else process.stdout.write(`${line}\n`);
      };
      const breakLine = (msg: string) => {
        if (isTty) process.stdout.write(`\r\u001b[2K`);
        process.stdout.write(`${msg}\n`);
      };

      const tickOnce = async () => {
        try {
          const prev = store.latestRound();
          const next = await adapter.fetchRoundState(ctx.config.scoreboard, ctx.config.team.id);
          store.insertRoundState(next);
          const own = next.teams.find((t) => String(t.id) === String(next.ownTeamId));
          if (prev) {
            const incidents = deltasToIncidents(prev, next, ctx.config.team.id);
            for (const incPayload of incidents) {
              const { incident: inc, created } = store.upsertOpenIncident(incPayload);
              totalIncidents += created ? 1 : 0;
              breakLine(pc.red(`  ${pc.bold('incident')} ${created ? 'new' : 'updated'} ${inc.id}: ${inc.summary}`));
            }
          }
          const traffic = await ingestTraffic(ctx, store);
          totalEvents += traffic.ingested;
          totalCandidates += traffic.candidates;
          writeStatus(
            [
              `tick ${pc.bold(String(next.tick))}`,
              `rank ${own?.rank ?? '?'}`,
              `score ${pc.bold(String(own?.totalScore ?? '?'))}`,
              `events ${totalEvents}`,
              `incidents ${totalIncidents}`,
              `candidates ${totalCandidates}`,
            ].join(' · '),
          );
        } catch (err) {
          breakLine(pc.red(`tick failed: ${(err as Error).message}`));
        }
      };

      if (opts.once) {
        await tickOnce();
        return;
      }
      await tickOnce();
      const timer = setInterval(tickOnce, ctx.config.scoreboard.pollIntervalMs);
      process.on('SIGINT', () => {
        clearInterval(timer);
        if (process.stdout.isTTY) process.stdout.write(`\r\u001b[2K`);
        console.log(pc.yellow('stopping watcher'));
        process.exit(0);
      });
    });
}
