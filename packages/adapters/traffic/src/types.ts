import type { TrafficEvent, TrafficSourceConfig } from '@kosa/core';

export interface TrafficSearchQuery {
  service?: string;
  sinceIso?: string;
  untilIso?: string;
  textMatch?: string;
  limit?: number;
}

export interface TrafficAdapter {
  readonly kind: TrafficSourceConfig['type'];
  ingest(cfg: TrafficSourceConfig, query: TrafficSearchQuery): AsyncIterable<TrafficEvent>;
}
