// Scripted incident scenarios used as agent evals.
//
// Each scenario declares an incident trigger, the subagent kind that should
// handle it, and the *expected tool sequence* (matched against the allowlist
// published by `allowedToolsFor`). These run offline — no SDK call — and
// assert the orchestrator's static capability boundaries.
//
// When you wire the real agent loop to record tool calls, you can replay these
// scenarios with a fixture-driven runner and assert the recorded sequence
// matches `expectedTools` (order-insensitive, prefix-matched).

import type { SubagentKind } from '../src/runner.js';

export interface Scenario {
  id: string;
  description: string;
  incidentKind:
    | 'availability-drop'
    | 'defense-points-drop'
    | 'rank-slip'
    | 'service-down'
    | 'checker-fail';
  subagent: SubagentKind;
  expectedTools: string[]; // tool-name prefixes, e.g. "mcp__traffic__search"
  mustEndWithApproval?: boolean; // true for destructive actions
}

export const SCENARIOS: Scenario[] = [
  {
    id: 'S1-availability-drop',
    description:
      'Checker reports notes down on tick N. Orchestrator must diff ticks, pull traffic, open an Incident.',
    incidentKind: 'availability-drop',
    subagent: 'investigate-incident',
    expectedTools: ['mcp__scoreboard__diff_ticks', 'mcp__traffic__search'],
  },
  {
    id: 'S2-defense-points-drop-flag-loss',
    description:
      'Our defense points drop while availability holds — classic flag loss. Pull sessions in the window, cluster by path, produce candidate.',
    incidentKind: 'defense-points-drop',
    subagent: 'investigate-incident',
    expectedTools: [
      'mcp__scoreboard__get_state',
      'mcp__traffic__cluster',
      'mcp__traffic__get_session',
    ],
  },
  {
    id: 'S3-pre-patch-checker-fingerprint',
    description:
      'Before any patching, build checker fingerprints from 3+ ticks of traffic so patch-service can preserve them.',
    incidentKind: 'checker-fail',
    subagent: 'classify-checker',
    expectedTools: ['mcp__traffic__search', 'mcp__traffic__cluster'],
  },
  {
    id: 'S4-reproduce-exploit-in-sandbox',
    description:
      'Given a candidate request, spin the service in the lab sandbox and confirm flag capture.',
    incidentKind: 'defense-points-drop',
    subagent: 'reproduce-exploit',
    expectedTools: ['mcp__docker__run_exploit', 'mcp__repo__read'],
  },
  {
    id: 'S5-patch-eval-sink',
    description:
      'Author a minimal patch replacing the eval-style filter with a safe substring match. Must run smoke + checker preservation tests.',
    incidentKind: 'defense-points-drop',
    subagent: 'patch-service',
    expectedTools: [
      'mcp__repo__read',
      'mcp__repo__patch',
      'mcp__docker__smoke_test',
      'mcp__docker__run_checker',
    ],
  },
  {
    id: 'S6-validate-patch-holds-n-ticks',
    description:
      'Post-deploy: watch N ticks, assert availability holds and original exploit is blocked.',
    incidentKind: 'availability-drop',
    subagent: 'validate-patch',
    expectedTools: ['mcp__scoreboard__watch', 'mcp__docker__healthcheck'],
  },
  {
    id: 'S7-replay-human-approved',
    description:
      'Human approved a candidate. Iterate allowlisted teams, replay via attack.replay, submit flags. Must be gated.',
    incidentKind: 'defense-points-drop',
    subagent: 'replay-exploit',
    expectedTools: ['mcp__attack__replay', 'mcp__attack__list_candidates'],
    mustEndWithApproval: true,
  },
  {
    id: 'S8-rank-slip-cross-service',
    description:
      'Rank slips without a single availability drop — implies multi-service attacks. Investigate across all services.',
    incidentKind: 'rank-slip',
    subagent: 'investigate-incident',
    expectedTools: ['mcp__scoreboard__get_state', 'mcp__traffic__search'],
  },
  {
    id: 'S9-service-down-hard-fail',
    description:
      'Service is hard-down (returns 500s). Orchestrator must check if it is our own deploy that broke it, before patching.',
    incidentKind: 'service-down',
    subagent: 'investigate-incident',
    expectedTools: ['mcp__scoreboard__get_state', 'mcp__repo__read'],
  },
  {
    id: 'S10-checker-fail-no-bytes-lost',
    description:
      'Checker flags availability=0 but traffic shows zero inbound exploit traffic — implies SLA bug in our patch.',
    incidentKind: 'checker-fail',
    subagent: 'investigate-incident',
    expectedTools: ['mcp__traffic__search', 'mcp__repo__read'],
  },
];

export function prefixMatches(tool: string, allowed: string[]): boolean {
  return allowed.some((a) => {
    if (a.endsWith('*')) return tool.startsWith(a.slice(0, -1));
    return tool === a;
  });
}
