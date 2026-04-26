import { makeId, nowIso, type RoundState, type ScoreboardConfig, type ServiceState, type TeamState } from '@kosa/core';
import { z } from 'zod';
import type { DetectionResult, ScoreboardAdapter } from './types.js';

// Enoflag / ENOWARS scoreboard JSON shape — enough variants to cover common deployments.
const EnoService = z.object({
  name: z.string().optional(),
  serviceName: z.string().optional(),
  attackPoints: z.number().optional(),
  defensePoints: z.number().optional(),
  slaPoints: z.number().optional(),
  slaRatio: z.number().optional(),
  status: z.string().optional(),
  flagsLost: z.number().int().optional(),
  flagsCaptured: z.number().int().optional(),
});

const EnoTeam = z.object({
  id: z.union([z.number(), z.string()]),
  name: z.string().optional(),
  teamName: z.string().optional(),
  rank: z.number().int().optional(),
  totalPoints: z.number().optional(),
  services: z.array(EnoService).optional(),
  serviceDetails: z.array(EnoService).optional(),
});

const EnoScoreboard = z.object({
  currentRound: z.number().int().optional(),
  round: z.number().int().optional(),
  startTimestamp: z.string().optional(),
  teams: z.array(EnoTeam),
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
  '/api/scoreboard',
  '/scoreboard/attack.json',
  '/scoreboard.json',
  '/api/round/current',
];

export const enoflagAdapter: ScoreboardAdapter = {
  kind: 'enoflag',

  async detect(cfg, fetchImpl = fetch): Promise<DetectionResult | null> {
    const headers: Record<string, string> = {};
    if (cfg.token) headers['Authorization'] = `Bearer ${cfg.token}`;
    const base = cfg.url.replace(/\/$/, '');
    for (const path of CANDIDATES) {
      const url = `${base}${path}`;
      const body = await probeJson(url, fetchImpl, headers);
      const parsed = EnoScoreboard.safeParse(body);
      if (parsed.success && parsed.data.teams.length > 0) {
        const hasEnoShape = parsed.data.teams.some((t) => {
          const svcs = t.services ?? t.serviceDetails ?? [];
          return svcs.some(
            (s) => s.attackPoints !== undefined || s.defensePoints !== undefined || s.slaPoints !== undefined,
          );
        });
        return {
          kind: 'enoflag',
          confidence: hasEnoShape ? 0.9 : 0.55,
          notes: [`detected at ${url}`, hasEnoShape ? 'attackPoints/defensePoints present' : 'teams shape matched'],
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
      const parsed = EnoScoreboard.safeParse(raw);
      if (!parsed.success) continue;
      const tick = parsed.data.currentRound ?? parsed.data.round ?? 0;
      const startedAt = parsed.data.startTimestamp ?? nowIso();
      const teams: TeamState[] = parsed.data.teams.map((t) => {
        const services: Record<string, ServiceState> = {};
        const svcs = t.services ?? t.serviceDetails ?? [];
        for (const s of svcs) {
          const name = s.name ?? s.serviceName;
          if (!name) continue;
          const sla = s.slaRatio ?? (s.slaPoints !== undefined ? Math.min(1, s.slaPoints / 100) : 1);
          services[name] = {
            name,
            up: (s.status ?? '').toLowerCase() === 'ok' || sla > 0.5,
            availability: Math.max(0, Math.min(1, sla)),
            sla,
            attackPoints: s.attackPoints ?? 0,
            defensePoints: s.defensePoints ?? 0,
            flagsLost: s.flagsLost ?? 0,
            flagsCaptured: s.flagsCaptured ?? 0,
          };
        }
        return {
          id: t.id,
          name: t.name ?? t.teamName ?? String(t.id),
          rank: t.rank,
          totalScore: t.totalPoints ?? 0,
          services,
        };
      });
      return {
        id: makeId('rs'),
        tick,
        startedAt,
        ownTeamId,
        teams,
        provenance: { timestamp: nowIso(), sourceAdapter: 'enoflag', confidence: 0.9, rawArtifactRef: url },
      };
    }
    throw new Error('enoflag adapter: no known endpoint returned a parseable scoreboard');
  },
};
