// Redactor for strings that will be written to durable logs (audit, ndjson,
// stdout transcripts). Collects every secret string the process knows about
// and replaces each occurrence with `***`.
//
// Sources of secrets:
//   - `cfg.scoreboard.token`
//   - `cfg.attack.submitterToken`
//   - `cfg.deploy.ciToken`
//   - `cfg.trafficSources[].token` (where applicable)
//   - Environment variables matching a default allowlist (see `DEFAULT_ENV_VARS`)
//   - Arbitrary `opts.extra` strings
//
// The redactor is intentionally case-sensitive and exact-string-match only — we
// do NOT try to reason about "looks like a token" via regex because that path
// leads to either over-redaction (mangling legitimate output) or missed tokens.
// If a secret is in the set, we strip it; otherwise we don't.
//
// Minimum length guard: any secret shorter than `MIN_SECRET_LEN` is ignored, so
// a misconfigured single-character token doesn't redact every occurrence of
// that letter in the audit log.

import type { KosaConfig } from './config.js';

export type RedactFn = (input: string | null | undefined) => string;

export interface RedactOptions {
  /** Extra literal strings to redact beyond config tokens + env. */
  extra?: string[];
  /** Env var names whose values should be redacted. Replaces defaults if given. */
  envVars?: string[];
  /** Minimum secret length to consider. Default 6. */
  minLen?: number;
}

const DEFAULT_ENV_VARS = [
  'ANTHROPIC_API_KEY',
  'SB_TOKEN',
  'TULIP_TOKEN',
  'DEPLOY_TOKEN',
  'CI_TOKEN',
  'GITHUB_TOKEN',
  'GITLAB_TOKEN',
  'KOSA_SUBMIT_TOKEN',
];

const MIN_SECRET_LEN = 6;

export function collectSecrets(cfg: KosaConfig, opts: RedactOptions = {}): string[] {
  const minLen = opts.minLen ?? MIN_SECRET_LEN;
  const s = new Set<string>();
  const add = (v: string | undefined | null) => {
    if (v && v.length >= minLen) s.add(v);
  };
  add(cfg.scoreboard.token);
  add(cfg.attack.submitterToken);
  add(cfg.deploy.ciToken);
  for (const src of cfg.trafficSources) {
    if ('token' in src) add(src.token);
  }
  for (const name of opts.envVars ?? DEFAULT_ENV_VARS) {
    add(process.env[name]);
  }
  for (const extra of opts.extra ?? []) add(extra);
  return [...s];
}

/**
 * Build a redactor closed over the given config + environment snapshot.
 * Secrets are captured at construction time; later env/config mutations are
 * not reflected (intentional — we want stable audit output per process).
 */
export function createRedactor(cfg: KosaConfig, opts: RedactOptions = {}): RedactFn {
  // Longest first so a secret that is a suffix of another secret still gets
  // fully replaced (e.g. if by coincidence one token ends with another).
  const secrets = collectSecrets(cfg, opts).sort((a, b) => b.length - a.length);
  return (input) => {
    if (input == null) return '';
    let out = String(input);
    for (const secret of secrets) {
      if (out.includes(secret)) {
        // String#replaceAll takes a string literal, so no regex-escape needed.
        out = out.replaceAll(secret, '***');
      }
    }
    return out;
  };
}

/** Identity redactor for tests / code paths where redaction is not desired. */
export const identityRedactor: RedactFn = (input) => (input == null ? '' : String(input));
