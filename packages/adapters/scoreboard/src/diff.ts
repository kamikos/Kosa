import type { Incident, RoundState, ServiceState } from '@kosa/core';
import { makeId, nowIso } from '@kosa/core';

export interface RoundDelta {
  service: string;
  teamId: string | number;
  availabilityBefore: number;
  availabilityAfter: number;
  defensePointsDelta: number;
  attackPointsDelta: number;
  flagsLostDelta: number;
}

export function diffRounds(prev: RoundState, next: RoundState): RoundDelta[] {
  const deltas: RoundDelta[] = [];
  for (const team of next.teams) {
    const prevTeam = prev.teams.find((t) => String(t.id) === String(team.id));
    if (!prevTeam) continue;
    for (const [svcName, after] of Object.entries(team.services)) {
      const before = prevTeam.services[svcName];
      if (!before) continue;
      const delta = computeDelta(svcName, team.id, before, after);
      if (delta) deltas.push(delta);
    }
  }
  return deltas;
}

function computeDelta(
  service: string,
  teamId: string | number,
  before: ServiceState,
  after: ServiceState,
): RoundDelta | null {
  const defDelta = after.defensePoints - before.defensePoints;
  const atkDelta = after.attackPoints - before.attackPoints;
  const avDelta = after.availability - before.availability;
  const flagsLost = after.flagsLost - before.flagsLost;
  if (defDelta === 0 && atkDelta === 0 && avDelta === 0 && flagsLost === 0) return null;
  return {
    service,
    teamId,
    availabilityBefore: before.availability,
    availabilityAfter: after.availability,
    defensePointsDelta: defDelta,
    attackPointsDelta: atkDelta,
    flagsLostDelta: flagsLost,
  };
}

export function deltasToIncidents(
  prev: RoundState,
  next: RoundState,
  ownTeamId: string | number,
): Omit<Incident, 'id'>[] {
  const incidents: Omit<Incident, 'id'>[] = [];
  for (const d of diffRounds(prev, next)) {
    if (String(d.teamId) !== String(ownTeamId)) continue;
    if (d.availabilityAfter < d.availabilityBefore - 0.1) {
      incidents.push({
        kind: d.availabilityAfter <= 0 ? 'service-down' : 'availability-drop',
        service: d.service,
        fromTick: prev.tick,
        toTick: next.tick,
        magnitude: d.availabilityBefore - d.availabilityAfter,
        summary: `${d.service}: availability ${d.availabilityBefore.toFixed(2)} → ${d.availabilityAfter.toFixed(2)}`,
        status: 'open',
        relatedCandidateIds: [],
        relatedPatchIds: [],
        provenance: { timestamp: nowIso(), sourceAdapter: 'watcher', confidence: 1 },
      });
    }
    if (d.flagsLostDelta > 0 || d.defensePointsDelta < -0.01) {
      incidents.push({
        kind: 'defense-points-drop',
        service: d.service,
        fromTick: prev.tick,
        toTick: next.tick,
        magnitude: Math.max(d.flagsLostDelta, Math.abs(d.defensePointsDelta)),
        summary: `${d.service}: ${d.flagsLostDelta} flags lost, defense Δ ${d.defensePointsDelta.toFixed(2)}`,
        status: 'open',
        relatedCandidateIds: [],
        relatedPatchIds: [],
        provenance: { timestamp: nowIso(), sourceAdapter: 'watcher', confidence: 1 },
      });
    }
  }
  return incidents;
}
