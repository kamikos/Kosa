import { Command } from 'commander';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import pc from 'picocolors';

const TEMPLATE = {
  team: { id: 7, name: 'kosiarze', ownRanges: ['10.60.7.0/24'] },
  scoreboard: { url: 'http://localhost:8000', type: 'atklab', pollIntervalMs: 10000 },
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
  trafficSources: [{ type: 'json-logs', path: '.kosa/traffic.ndjson' }],
  deploy: { strategy: 'lab-docker', branch: 'main', ciProvider: 'generic' },
  attack: {
    allowlist: ['10.60.0.0/16'],
    autonomy: 'human-approved-per-exploit',
    submitterUrl: 'http://localhost:8001/submit',
  },
  llm: { provider: 'anthropic', model: 'claude-opus-4-7', maxTokensPerTask: 200000 },
  stateDir: '.kosa',
};

export function initCommand(): Command {
  return new Command('init')
    .description('Scaffold kosa.config.json and .kosa/ state dir.')
    .option('--force', 'overwrite existing config', false)
    .action((opts: { force: boolean }) => {
      const path = resolve('kosa.config.json');
      if (existsSync(path) && !opts.force) {
        console.error(pc.yellow(`kosa.config.json already exists. Use --force to overwrite.`));
        process.exit(1);
      }
      writeFileSync(path, JSON.stringify(TEMPLATE, null, 2) + '\n', 'utf8');
      mkdirSync(resolve('.kosa'), { recursive: true });
      console.log(pc.green(`wrote ${path}`));
      console.log(pc.dim('next: kosa setup'));
    });
}
