// Example Kosa config. Copy to `kosa.config.ts` in your CTF repo and edit.
// This config is pre-wired against the live lab in `packages/lab`.
// Run `pnpm kosa lab up --auto --tick-ms 15000` and then start Kosa normally.

import { env, type KosaConfig } from '@kosa/core';

const config: KosaConfig = {
  team: {
    id: 7,
    name: 'kosiarze',
    ownRanges: ['10.60.7.0/24'],
  },

  scoreboard: {
    url: 'http://localhost:8000',
    type: 'atklab',
    pollIntervalMs: 10_000,
  },

  services: [
    {
      name: 'notes',
      repo: './packages/lab/services/notes',
      compose: 'notes-team7',
      ports: [8087],
      healthcheck: 'http://localhost:8087/health',
    },
    {
      name: 'vault',
      repo: './packages/lab/services/vault',
      compose: 'vault-team7',
      ports: [8187],
      healthcheck: 'http://localhost:8187/health',
    },
  ],

  trafficSources: [
    // In the lab, services emit NDJSON per request to stdout.
    // Run `pnpm kosa lab capture-traffic` while Kosa monitors this file.
    { type: 'json-logs', path: '.kosa/traffic.ndjson' },
    // In a live game, swap in Tulip instead:
    // { type: 'tulip', url: 'http://tulip.internal/api', token: env('TULIP_TOKEN') },
  ],

  deploy: {
    strategy: 'lab-docker',
    remote: env('DEPLOY_REMOTE'),
    branch: 'main',
    ciProvider: 'generic',
    ciToken: env('GITHUB_TOKEN'),
  },

  attack: {
    // Lab subnet. Tighten this to the real game range before going live.
    allowlist: ['10.60.0.0/16', '127.0.0.1/32', '::1/128'],
    autonomy: 'human-approved-per-exploit',
    submitterUrl: 'http://localhost:8001/submit',
  },

  llm: {
    provider: 'anthropic',
    model: 'claude-opus-4-7',
    maxTokensPerTask: 200_000,
    approval: {
      deploy: true,
      rollback: true,
      replay: true,
      submit: true,
      patch: false,
    },
  },

  stateDir: '.kosa',
};

export default config;
