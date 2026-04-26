// Belt-and-suspenders gate for flag submission. The attack vector: someone
// (config tampering, LLM hallucination, a typo during the scramble) swaps
// `attack.submitterUrl` for an opponent-controlled endpoint. If we POST flags
// there, we lose every flag the LLM just captured plus the scoring for them.
//
// Two layers of defense:
//   1. `attack.submitterAllowlist` — an explicit list of hostnames (or
//      hostname:port pairs) the operator pre-authorizes at config time.
//   2. Fallback: if no explicit allowlist is given, the submitter host must
//      match the scoreboard host. This is not always accurate in real CTFs
//      (FAUST runs submit.faustctf.net ≠ scoreboard.faustctf.net), so the
//      operator is expected to set the explicit list for real games. The
//      fallback keeps the lab (scoreboard and submitter on the same host)
//      working without extra config.

import type { KosaConfig } from './config.js';

export interface SubmitterGateInput {
  submitterUrl: string;
  submitterAllowlist?: string[];
  scoreboardUrl?: string;
}

function hostFromEntry(entry: string): string {
  // Accept either a full URL ("tcp://submit.example.net:31337") or a bare host
  // ("submit.example.net" / "submit.example.net:31337"). Normalize to
  // lowercase hostname (port ignored for matching — attackers can't hijack
  // the same hostname on a different port without DNS control anyway).
  const trimmed = entry.trim();
  if (!trimmed) return '';
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    try {
      return new URL(trimmed).hostname.toLowerCase();
    } catch {
      return '';
    }
  }
  // Bare host (maybe with :port). Strip the port.
  const colon = trimmed.lastIndexOf(':');
  const host = colon > 0 && /^\d+$/.test(trimmed.slice(colon + 1))
    ? trimmed.slice(0, colon)
    : trimmed;
  return host.toLowerCase();
}

function hostFromUrl(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

export function isSubmitterAllowed(input: SubmitterGateInput): boolean {
  const submitHost = hostFromUrl(input.submitterUrl);
  if (!submitHost) return false;
  const allowlist = (input.submitterAllowlist ?? [])
    .map(hostFromEntry)
    .filter((h) => h.length > 0);
  if (allowlist.length > 0) {
    return allowlist.includes(submitHost);
  }
  // Fallback: scoreboard origin match.
  if (input.scoreboardUrl) {
    const sbHost = hostFromUrl(input.scoreboardUrl);
    if (sbHost && sbHost === submitHost) return true;
  }
  return false;
}

export function assertSubmitterAllowed(cfg: KosaConfig): void {
  const submitterUrl = cfg.attack.submitterUrl;
  if (!submitterUrl) {
    throw new Error('attack.submitterUrl not configured — refusing to submit flags');
  }
  const ok = isSubmitterAllowed({
    submitterUrl,
    submitterAllowlist: cfg.attack.submitterAllowlist,
    scoreboardUrl: cfg.scoreboard.url,
  });
  if (!ok) {
    const host = hostFromUrl(submitterUrl);
    throw new Error(
      `submitter host '${host}' is not in attack.submitterAllowlist and does not match scoreboard origin — ` +
        `add '${host}' to kosa.config.json attack.submitterAllowlist to authorize`,
    );
  }
}
