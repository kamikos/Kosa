import { makeId, nowIso, type RoundState, type ServiceState, type TeamState } from '@kosa/core';
import { z } from 'zod';
import type { DetectionResult, ScoreboardAdapter } from './types.js';

const AtklabService = z
  .object({
    name: z.string(),
    checkerStatus: z.string().optional(),
    status: z.string().optional(),
    attackPoints: z.number().optional(),
    defensePoints: z.number().optional(),
    slaPoints: z.number().optional(),
    slaRatio: z.number().optional(),
    availability: z.number().optional(),
    flagsLost: z.number().int().optional(),
    flagsCaptured: z.number().int().optional(),
    activeFlags: z.number().int().optional(),
    retrievableFlags: z.number().int().optional(),
  })
  .passthrough();

const AtklabTeam = z.object({
  id: z.union([z.number(), z.string()]),
  name: z.string().optional(),
  isNop: z.boolean().optional(),
  rank: z.number().int().optional(),
  totalPoints: z.number().optional(),
  services: z.array(AtklabService).default([]),
});

const AtklabScoreboard = z.object({
  type: z.string().optional(),
  round: z.number().int().optional(),
  currentRound: z.number().int().optional(),
  tick: z.number().int().optional(),
  started: z.string().optional(),
  teams: z.array(AtklabTeam),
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

const CANDIDATES = ['/api/scoreboard/atklab/v2'];
const OK_STATUSES = new Set(['SUCCESS', 'RECOVERING']);

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

export const atklabAdapter: ScoreboardAdapter = {
  kind: 'atklab',

  async detect(cfg, fetchImpl = fetch): Promise<DetectionResult | null> {
    const headers: Record<string, string> = {};
    if (cfg.token) headers.Authorization = `Bearer ${cfg.token}`;
    const base = cfg.url.replace(/\/$/, '');
    for (const path of CANDIDATES) {
      const url = `${base}${path}`;
      const body = await probeJson(url, fetchImpl, headers);
      const parsed = AtklabScoreboard.safeParse(body);
      if (parsed.success && parsed.data.teams.length > 0) {
        const hasAtklabShape =
          parsed.data.type === 'atklab-v2' ||
          parsed.data.teams.some((team) =>
            team.services.some((service) => service.checkerStatus !== undefined || service.slaPoints !== undefined),
          );
        return {
          kind: 'atklab',
          confidence: hasAtklabShape ? 0.95 : 0.65,
          notes: [`detected at ${url}`, hasAtklabShape ? 'ATKLAB v2 shape present' : 'teams shape matched'],
          sampleEndpoint: url,
          sampleResponse: body,
        };
      }
    }
    return null;
  },

  async fetchRoundState(cfg, ownTeamId, fetchImpl = fetch): Promise<RoundState> {
    const headers: Record<string, string> = {};
    if (cfg.token) headers.Authorization = `Bearer ${cfg.token}`;
    const base = cfg.url.replace(/\/$/, '');
    for (const path of CANDIDATES) {
      const url = `${base}${path}`;
      const raw = await probeJson(url, fetchImpl, headers);
      const parsed = AtklabScoreboard.safeParse(raw);
      if (!parsed.success) continue;
      const tick = parsed.data.currentRound ?? parsed.data.round ?? parsed.data.tick ?? 0;
      const startedAt = parsed.data.started ?? nowIso();
      const teams: TeamState[] = parsed.data.teams.map((team) => {
        const services: Record<string, ServiceState> = {};
        for (const service of team.services) {
          const status = service.checkerStatus ?? service.status ?? '';
          const availability =
            service.slaRatio ??
            service.availability ??
            (service.activeFlags && service.activeFlags > 0
              ? (service.retrievableFlags ?? 0) / service.activeFlags
              : OK_STATUSES.has(status)
                ? 1
                : 0);
          services[service.name] = {
            name: service.name,
            up: OK_STATUSES.has(status) && availability > 0,
            availability: clamp01(availability),
            sla: clamp01(availability),
            attackPoints: service.attackPoints ?? 0,
            defensePoints: service.defensePoints ?? 0,
            flagsLost: service.flagsLost ?? 0,
            flagsCaptured: service.flagsCaptured ?? 0,
          };
        }
        return {
          id: team.id,
          name: team.name ?? String(team.id),
          rank: team.rank,
          totalScore: team.totalPoints ?? 0,
          services,
        };
      });
      return {
        id: makeId('rs'),
        tick,
        startedAt,
        ownTeamId,
        teams,
        provenance: { timestamp: nowIso(), sourceAdapter: 'atklab', confidence: 0.95, rawArtifactRef: url },
      };
    }
    throw new Error('atklab adapter: no known endpoint returned a parseable scoreboard');
  },
};
