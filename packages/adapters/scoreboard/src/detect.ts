import type { ScoreboardConfig } from '@kosa/core';
import { atklabAdapter } from './atklab.js';
import { faustAdapter } from './faust.js';
import { enoflagAdapter } from './enoflag.js';
import { genericAdapter } from './generic.js';
import type { DetectionResult, ScoreboardAdapter } from './types.js';

export const ADAPTERS: ScoreboardAdapter[] = [atklabAdapter, faustAdapter, enoflagAdapter, genericAdapter];

export function getAdapter(kind: ScoreboardAdapter['kind']): ScoreboardAdapter {
  const a = ADAPTERS.find((x) => x.kind === kind);
  if (!a) throw new Error(`unknown scoreboard adapter: ${kind}`);
  return a;
}

export async function detectScoreboard(
  cfg: ScoreboardConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<{ adapter: ScoreboardAdapter; detection: DetectionResult }> {
  if (cfg.type !== 'auto') {
    const adapter = getAdapter(cfg.type);
    const det = (await adapter.detect(cfg, fetchImpl)) ?? {
      kind: adapter.kind,
      confidence: 0.5,
      notes: ['forced by config'],
    };
    return { adapter, detection: det };
  }
  for (const adapter of [atklabAdapter, faustAdapter, enoflagAdapter]) {
    const det = await adapter.detect(cfg, fetchImpl);
    if (det && det.confidence >= 0.6) {
      return { adapter, detection: det };
    }
  }
  const det = (await genericAdapter.detect(cfg, fetchImpl)) ?? {
    kind: 'generic' as const,
    confidence: 0,
    notes: ['all probes failed'],
  };
  return { adapter: genericAdapter, detection: det };
}
