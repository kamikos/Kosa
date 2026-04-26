import type { TrafficSourceConfig } from '@kosa/core';
import { tulipAdapter } from './tulip.js';
import { jsonLogsAdapter } from './json-logs.js';
import { pcapAdapter } from './pcap.js';
import type { TrafficAdapter } from './types.js';

export * from './types.js';
export * from './classify.js';
export * from './candidate.js';
export * from './sanitize.js';
export { tulipAdapter, jsonLogsAdapter, pcapAdapter };

const ADAPTERS: Record<TrafficSourceConfig['type'], TrafficAdapter> = {
  tulip: tulipAdapter,
  'pcap-dir': pcapAdapter,
  'json-logs': jsonLogsAdapter,
  'http-logs': jsonLogsAdapter, // reuse with expected JSON-per-line input
};

export function getTrafficAdapter(kind: TrafficSourceConfig['type']): TrafficAdapter {
  return ADAPTERS[kind];
}
