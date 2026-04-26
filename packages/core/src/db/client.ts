import Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import * as schema from './schema.js';

export type KosaDb = BetterSQLite3Database<typeof schema> & { close: () => void };

const MIGRATIONS_SQL = `
CREATE TABLE IF NOT EXISTS round_states (
  id TEXT PRIMARY KEY,
  tick INTEGER NOT NULL,
  started_at TEXT NOT NULL,
  ends_at TEXT,
  own_team_id TEXT NOT NULL,
  teams_json TEXT NOT NULL,
  source_adapter TEXT NOT NULL,
  confidence REAL NOT NULL DEFAULT 1,
  raw_artifact_ref TEXT,
  captured_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_round_tick ON round_states(tick);

CREATE TABLE IF NOT EXISTS incidents (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  service TEXT,
  from_tick INTEGER NOT NULL,
  to_tick INTEGER NOT NULL,
  magnitude REAL NOT NULL,
  summary TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  related_candidate_ids_json TEXT NOT NULL DEFAULT '[]',
  related_patch_ids_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_incidents_status ON incidents(status);

CREATE TABLE IF NOT EXISTS traffic_events (
  id TEXT PRIMARY KEY,
  service TEXT NOT NULL,
  proto TEXT NOT NULL,
  direction TEXT NOT NULL,
  src_ip TEXT NOT NULL,
  dst_ip TEXT NOT NULL,
  src_port INTEGER,
  dst_port INTEGER,
  method TEXT,
  path TEXT,
  user_agent TEXT,
  headers_json TEXT,
  body_hash TEXT,
  body_preview TEXT,
  response_status INTEGER,
  response_body_hash TEXT,
  session_id TEXT,
  tick INTEGER,
  classification TEXT NOT NULL DEFAULT 'unknown',
  classifier_reasons_json TEXT NOT NULL DEFAULT '[]',
  source_adapter TEXT NOT NULL,
  confidence REAL NOT NULL DEFAULT 1,
  raw_artifact_ref TEXT,
  captured_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_traffic_service_tick ON traffic_events(service, tick);
CREATE INDEX IF NOT EXISTS idx_traffic_class ON traffic_events(classification);

CREATE TABLE IF NOT EXISTS exploit_candidates (
  id TEXT PRIMARY KEY,
  service TEXT NOT NULL,
  summary TEXT NOT NULL,
  repro_request_json TEXT NOT NULL,
  source_session_ids_json TEXT NOT NULL DEFAULT '[]',
  reproduced_at TEXT,
  reproduced_proof TEXT,
  status TEXT NOT NULL DEFAULT 'candidate',
  confidence REAL NOT NULL DEFAULT 0.5,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS patch_attempts (
  id TEXT PRIMARY KEY,
  service TEXT NOT NULL,
  incident_id TEXT,
  candidate_id TEXT,
  branch TEXT NOT NULL,
  commit_sha TEXT,
  diff TEXT NOT NULL,
  rationale TEXT NOT NULL,
  smoke_test TEXT NOT NULL DEFAULT 'pending',
  checker_preservation TEXT NOT NULL DEFAULT 'pending',
  exploit_blocked TEXT NOT NULL DEFAULT 'pending',
  status TEXT NOT NULL DEFAULT 'draft',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS deploy_runs (
  id TEXT PRIMARY KEY,
  patch_id TEXT NOT NULL,
  strategy TEXT NOT NULL,
  ci_run_id TEXT,
  ci_url TEXT,
  started_at TEXT NOT NULL,
  completed_at TEXT,
  status TEXT NOT NULL DEFAULT 'queued',
  log TEXT
);

CREATE TABLE IF NOT EXISTS validation_runs (
  id TEXT PRIMARY KEY,
  patch_id TEXT NOT NULL,
  deploy_id TEXT NOT NULL,
  ticks_observed INTEGER NOT NULL DEFAULT 0,
  availability_held INTEGER,
  exploit_still_lands INTEGER,
  verdict TEXT NOT NULL DEFAULT 'pending',
  notes TEXT,
  started_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS exploit_runs (
  id TEXT PRIMARY KEY,
  candidate_id TEXT NOT NULL,
  target_team_id TEXT NOT NULL,
  target_ip TEXT NOT NULL,
  service TEXT NOT NULL,
  tick INTEGER NOT NULL,
  success INTEGER NOT NULL,
  captured_flags_json TEXT NOT NULL DEFAULT '[]',
  submit_result_json TEXT,
  duration_ms INTEGER,
  error TEXT,
  executed_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_entries (
  id TEXT PRIMARY KEY,
  at TEXT NOT NULL,
  actor TEXT NOT NULL,
  tool TEXT NOT NULL,
  action TEXT NOT NULL,
  rationale TEXT,
  inputs_json TEXT NOT NULL,
  output_summary TEXT,
  approved_by TEXT,
  result TEXT NOT NULL DEFAULT 'ok'
);
CREATE INDEX IF NOT EXISTS idx_audit_at ON audit_entries(at);
`;

export function openDb(path: string): KosaDb {
  mkdirSync(dirname(path), { recursive: true });
  const sqlite = new Database(path);
  sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('foreign_keys = ON');
  sqlite.exec(MIGRATIONS_SQL);
  const db = drizzle(sqlite, { schema }) as KosaDb;
  db.close = () => sqlite.close();
  return db;
}

export { schema };
