import { describe, expect, it } from 'vitest';
import { detectScoreboard } from './detect.js';
import { diffRounds, deltasToIncidents } from './diff.js';
import type { RoundState } from '@kosa/core';

function mockFetch(routes: Record<string, { status: number; body: unknown; contentType?: string }>): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0]) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const entry = routes[url];
    if (!entry) return new Response('', { status: 404 });
    const body = typeof entry.body === 'string' ? entry.body : JSON.stringify(entry.body);
    return new Response(body, {
      status: entry.status,
      headers: { 'content-type': entry.contentType ?? 'application/json' },
    });
  }) as typeof fetch;
}

describe('detectScoreboard', () => {
  it('detects ATKLAB v2 by its dedicated endpoint', async () => {
    const base = 'http://atklab.test';
    const fetchImpl = mockFetch({
      [`${base}/api/scoreboard/atklab/v2`]: {
        status: 200,
        body: {
          type: 'atklab-v2',
          currentRound: 4,
          teams: [
            {
              id: 7,
              name: 'us',
              totalPoints: 3,
              services: [
                {
                  name: 'notes',
                  checkerStatus: 'SUCCESS',
                  attackPoints: 1,
                  defensePoints: 0,
                  slaRatio: 1,
                  flagsLost: 0,
                  flagsCaptured: 1,
                },
              ],
            },
          ],
        },
      },
    });
    const { adapter, detection } = await detectScoreboard(
      { url: base, type: 'auto', pollIntervalMs: 10_000 },
      fetchImpl,
    );
    expect(adapter.kind).toBe('atklab');
    expect(detection.confidence).toBeGreaterThanOrEqual(0.9);
  });

  it('detects FAUST by o/d/s shape', async () => {
    const base = 'http://scoreboard.test';
    const fetchImpl = mockFetch({
      [`${base}/api/scoreboard/current`]: {
        status: 200,
        body: {
          tick: 42,
          teams: [{ id: 7, name: 'us', services: { notes: { o: 10, d: 5, s: 0.9 } } }],
        },
      },
    });
    const { adapter, detection } = await detectScoreboard(
      { url: base, type: 'auto', pollIntervalMs: 10_000 },
      fetchImpl,
    );
    expect(adapter.kind).toBe('faust');
    expect(detection.confidence).toBeGreaterThanOrEqual(0.6);
  });

  it('detects Enoflag by attackPoints/defensePoints', async () => {
    const base = 'http://eno.test';
    const fetchImpl = mockFetch({
      [`${base}/api/scoreboard`]: {
        status: 200,
        body: {
          currentRound: 10,
          teams: [
            {
              id: 7,
              name: 'us',
              services: [{ name: 'notes', attackPoints: 5, defensePoints: 3, slaRatio: 1 }],
            },
          ],
        },
      },
    });
    const { adapter } = await detectScoreboard(
      { url: base, type: 'auto', pollIntervalMs: 10_000 },
      fetchImpl,
    );
    expect(adapter.kind).toBe('enoflag');
  });

  it('falls back to generic when nothing matches', async () => {
    const base = 'http://unknown.test';
    const fetchImpl = mockFetch({
      [base]: { status: 200, body: 'hello world', contentType: 'text/plain' },
    });
    const { adapter } = await detectScoreboard(
      { url: base, type: 'auto', pollIntervalMs: 10_000 },
      fetchImpl,
    );
    expect(adapter.kind).toBe('generic');
  });
});

describe('diffRounds / deltasToIncidents', () => {
  const prev: RoundState = {
    id: 'r1',
    tick: 1,
    startedAt: new Date().toISOString(),
    ownTeamId: 7,
    teams: [
      {
        id: 7,
        name: 'us',
        totalScore: 100,
        services: {
          notes: {
            name: 'notes',
            up: true,
            availability: 1,
            attackPoints: 0,
            defensePoints: 10,
            flagsLost: 0,
            flagsCaptured: 0,
          },
        },
      },
    ],
    provenance: { timestamp: new Date().toISOString(), sourceAdapter: 'faust', confidence: 1 },
  };

  it('emits availability-drop incident when availability drops', () => {
    const next: RoundState = {
      ...prev,
      tick: 2,
      teams: [
        {
          ...prev.teams[0]!,
          services: { notes: { ...prev.teams[0]!.services.notes!, availability: 0.5, up: true } },
        },
      ],
    };
    const incidents = deltasToIncidents(prev, next, 7);
    expect(incidents.map((i) => i.kind)).toContain('availability-drop');
  });

  it('emits defense-points-drop when flags are lost', () => {
    const next: RoundState = {
      ...prev,
      tick: 2,
      teams: [
        {
          ...prev.teams[0]!,
          services: {
            notes: { ...prev.teams[0]!.services.notes!, defensePoints: 7, flagsLost: 3 },
          },
        },
      ],
    };
    const incidents = deltasToIncidents(prev, next, 7);
    expect(incidents.map((i) => i.kind)).toContain('defense-points-drop');
  });

  it('ignores deltas for other teams', () => {
    const prevWithOther: RoundState = {
      ...prev,
      teams: [
        ...prev.teams,
        {
          id: 8,
          name: 'them',
          totalScore: 100,
          services: { notes: { ...prev.teams[0]!.services.notes! } },
        },
      ],
    };
    const next: RoundState = {
      ...prevWithOther,
      tick: 2,
      teams: [
        prevWithOther.teams[0]!,
        {
          ...prevWithOther.teams[1]!,
          services: {
            notes: { ...prevWithOther.teams[1]!.services.notes!, availability: 0 },
          },
        },
      ],
    };
    const incidents = deltasToIncidents(prevWithOther, next, 7);
    expect(incidents).toHaveLength(0);
  });
});
