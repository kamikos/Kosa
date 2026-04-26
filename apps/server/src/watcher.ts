import { Store, type KosaConfig, type TrafficEvent } from '@kosa/core';
import { deltasToIncidents, detectScoreboard, getAdapter, type ScoreboardAdapter } from '@kosa/adapter-scoreboard';
import {
  buildFingerprint,
  candidateFromExploitTraffic,
  candidateMatchesTraffic,
  classifyBatch,
  getTrafficAdapter,
  type CheckerFingerprint,
} from '@kosa/adapter-traffic';
import { EventEmitter } from 'node:events';

export type WatcherEvent =
  | { type: 'tick'; tick: number; ownRank?: number; totalScore?: number }
  | { type: 'traffic'; events: number }
  | { type: 'incident'; id: string; summary: string }
  | { type: 'candidate'; id: string; summary: string }
  | { type: 'error'; message: string };

export class Watcher extends EventEmitter {
  private timer?: NodeJS.Timeout;
  private adapter?: ScoreboardAdapter;
  private running = false;

  constructor(private readonly config: KosaConfig, private readonly store: Store) {
    super();
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.adapter =
      this.config.scoreboard.type === 'auto'
        ? (await detectScoreboard(this.config.scoreboard)).adapter
        : getAdapter(this.config.scoreboard.type);
    const tick = () => void this.tickOnce();
    tick();
    this.timer = setInterval(tick, this.config.scoreboard.pollIntervalMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.running = false;
  }

  async tickOnce(): Promise<void> {
    if (!this.adapter) return;
    try {
      const prev = this.store.latestRound();
      const next = await this.adapter.fetchRoundState(this.config.scoreboard, this.config.team.id);
      this.store.insertRoundState(next);
      const own = next.teams.find((t) => String(t.id) === String(next.ownTeamId));
      this.emit('event', {
        type: 'tick',
        tick: next.tick,
        ownRank: own?.rank,
        totalScore: own?.totalScore,
      } satisfies WatcherEvent);
      if (prev) {
        for (const payload of deltasToIncidents(prev, next, this.config.team.id)) {
          const { incident: inc } = this.store.upsertOpenIncident(payload);
          this.emit('event', { type: 'incident', id: inc.id, summary: inc.summary } satisfies WatcherEvent);
        }
      }
      await this.ingestTraffic();
    } catch (err) {
      this.emit('event', { type: 'error', message: (err as Error).message } satisfies WatcherEvent);
    }
  }

  private async ingestTraffic(): Promise<void> {
    let eventsRead = 0;
    for (const source of this.config.trafficSources) {
      try {
        const adapter = getTrafficAdapter(source.type);
        for await (const event of adapter.ingest(source, { limit: 2000 })) {
          this.store.insertTraffic(event);
          eventsRead += 1;
        }
      } catch (err) {
        // Traffic capture is optional; scoreboard monitoring keeps running, but
        // surface the failure so operators can see why events stopped flowing.
        this.emit('event', {
          type: 'error',
          message: `traffic source ${source.type}: ${(err as Error).message}`,
        } satisfies WatcherEvent);
      }
    }

    const fingerprints = new Map<string, CheckerFingerprint>();
    for (const service of this.config.services) {
      const events = this.store.trafficForService(service.name);
      fingerprints.set(service.name, buildFingerprint(service.name, events, 0));
    }
    const classifiedEvents: TrafficEvent[] = [];
    for (const service of this.config.services) {
      const events = this.store.trafficForService(service.name);
      for (const event of classifyBatch(events, fingerprints, { minSamples: 3 })) {
        if (event.classification !== 'unknown') {
          this.store.insertTraffic(event);
          classifiedEvents.push(event);
        }
      }
    }

    this.createCandidates(classifiedEvents);

    if (eventsRead > 0) this.emit('event', { type: 'traffic', events: eventsRead } satisfies WatcherEvent);
  }

  private createCandidates(events: TrafficEvent[]): void {
    const candidates = this.store.listCandidates();
    for (const event of events) {
      const draft = candidateFromExploitTraffic(event);
      if (!draft) continue;
      if (candidates.some((candidate) => candidateMatchesTraffic(candidate, event))) continue;
      const candidate = this.store.createCandidate(draft);
      this.store.linkCandidateToOpenIncident(candidate);
      candidates.push(candidate);
      this.emit('event', { type: 'candidate', id: candidate.id, summary: candidate.summary } satisfies WatcherEvent);
    }
  }
}
