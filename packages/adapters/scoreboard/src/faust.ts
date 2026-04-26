import { makeId, nowIso, type RoundState, type ScoreboardConfig, type ServiceState, type TeamState } from '@kosa/core';
import { z } from 'zod';
import type { DetectionResult, ScoreboardAdapter } from './types.js';

// FAUST CTF scoreboard JSON shape (common variants across years).
const FaustServiceScores = z
  .object({
    o: z.number().optional(),
    d: z.number().optional(),
    s: z.number().optional(),
    c: z.number().optional(),
    off: z.number().optional(),
    def: z.number().optional(),
    sla: z.number().optional(),
  })
  .passthrough();

const FaustTeam = z.object({
  id: z.union([z.number(), z.string()]),
  name: z.string().optional(),
  services: z.record(z.string(), FaustServiceScores).default({}),
  rank: z.number().optional(),
  score: z.number().optional(),
  total: z.number().optional(),
});

const FaustScoreboard = z.object({
  tick: z.number().int().optional(),
  current_tick: z.number().int().optional(),
  start: z.number().optional(),
  started: z.string().optional(),
  teams: z.array(FaustTeam),
});

async function probeJson(
  url: string,
  fetchImpl: typeof fetch,
  headers: Record<string, string> = {},
): Promise<unknown | null> {
  try {
    const res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(5000) });
    if (!res.ok) return null;
    const ct = res.headers.get('content-type') ?? '';
    if (!ct.includes('json')) return null;
    return await res.json();
  } catch {
    return null;
  }
}

const CANDIDATES = [
  '/api/scoreboard/current',
  '/api/scoreboard',
  '/scoreboard.json',
  '/api/current',
];

export const faustAdapter: ScoreboardAdapter = {
  kind: 'faust',

  async detect(cfg, fetchImpl = fetch): Promise<DetectionResult | null> {
    const headers: Record<string, string> = {};
    if (cfg.token) headers['Authorization'] = `Bearer ${cfg.token}`;
    const base = cfg.url.replace(/\/$/, '');
    for (const path of CANDIDATES) {
      const url = `${base}${path}`;
      const body = await probeJson(url, fetchImpl, headers);
      const parsed = FaustScoreboard.safeParse(body);
      if (parsed.success && parsed.data.teams.length > 0) {
        const hasFaustShape = parsed.data.teams.some((t) =>
          Object.values(t.services).some((s) => s.o !== undefined || s.d !== undefined || s.s !== undefined),
        );
        return {
          kind: 'faust',
          confidence: hasFaustShape ? 0.9 : 0.6,
          notes: [`detected at ${url}`, hasFaustShape ? 'o/d/s shape present' : 'teams shape matched'],
          sampleEndpoint: url,
          sampleResponse: body,
        };
      }
    }
    return null;
  },

  async fetchRoundState(cfg, ownTeamId, fetchImpl = fetch): Promise<RoundState> {
    const headers: Record<string, string> = {};
    if (cfg.token) headers['Authorization'] = `Bearer ${cfg.token}`;
    const base = cfg.url.replace(/\/$/, '');
    for (const path of CANDIDATES) {
      const url = `${base}${path}`;
      const raw = await probeJson(url, fetchImpl, headers);
      const parsed = FaustScoreboard.safeParse(raw);
      if (!parsed.success) continue;
      const tick = parsed.data.tick ?? parsed.data.current_tick ?? 0;
      const startedAt = parsed.data.started ?? (parsed.data.start ? new Date(parsed.data.start * 1000).toISOString() : nowIso());
      const teams: TeamState[] = parsed.data.teams.map((t) => {
        const services: Record<string, ServiceState> = {};
        for (const [svcName, scores] of Object.entries(t.services)) {
          const sla = scores.s ?? scores.sla ?? 1;
          services[svcName] = {
            name: svcName,
            up: sla > 0.5,
            availability: Math.max(0, Math.min(1, sla)),
            sla,
            attackPoints: scores.o ?? scores.off ?? 0,
            defensePoints: scores.d ?? scores.def ?? 0,
            flagsLost: 0,
            flagsCaptured: 0,
          };
        }
        return {
          id: t.id,
          name: t.name ?? String(t.id),
          rank: t.rank,
          totalScore: t.score ?? t.total ?? 0,
          services,
        };
      });
      return {
        id: makeId('rs'),
        tick,
        startedAt,
        ownTeamId,
        teams,
        provenance: { timestamp: nowIso(), sourceAdapter: 'faust', confidence: 0.9, rawArtifactRef: url },
      };
    }
    throw new Error('faust adapter: no known endpoint returned a parseable scoreboard');
  },
};
