import type { RoundState, ScoreboardConfig } from '@kosa/core';

export type ScoreboardKind = 'faust' | 'enoflag' | 'generic' | 'atklab';

export interface DetectionResult {
  kind: ScoreboardKind;
  confidence: number;
  notes: string[];
  sampleEndpoint?: string;
  sampleResponse?: unknown;
}

export interface ScoreboardAdapter {
  readonly kind: ScoreboardKind;
  detect(cfg: ScoreboardConfig, fetchImpl?: typeof fetch): Promise<DetectionResult | null>;
  fetchRoundState(cfg: ScoreboardConfig, ownTeamId: string | number, fetchImpl?: typeof fetch): Promise<RoundState>;
}

export interface ScoreboardRegistry {
  adapters: ScoreboardAdapter[];
}
