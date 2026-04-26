import { Command } from 'commander';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pc from 'picocolors';
import { hint } from '../ui/hint.js';

function repoRoot(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return resolve(here, '../../../../');
}

function resolveConfigPath(path: string): string {
  const bases = [...new Set([process.cwd(), process.env.INIT_CWD].filter(Boolean) as string[])];
  for (const base of bases) {
    const candidate = resolve(base, path);
    if (existsSync(candidate)) return candidate;
  }
  return resolve(process.cwd(), path);
}

export function serverCommand(): Command {
  return new Command('server')
    .description('Start the Kosa control room and watcher daemon.')
    .option('-c, --config <path>', 'path to kosa.config.json')
    .option('--port <port>', 'HTTP port', '3737')
    .option('--autonomous', 'enable autonomous dispatcher (requires ANTHROPIC_API_KEY)', false)
    .option('--auto-approve', 'auto-approve dispatcher actions (deploy, etc.)', false)
    .action(async (opts: { config?: string; port: string; autonomous: boolean; autoApprove: boolean }) => {
      loadDotEnv(repoRoot());
      const env: NodeJS.ProcessEnv = { ...process.env, PORT: String(opts.port) };
      if (opts.config) env.KOSA_CONFIG = resolveConfigPath(opts.config);
      if (opts.autonomous) env.KOSA_AUTONOMOUS = '1';
      if (opts.autoApprove) env.KOSA_AUTO_APPROVE = '1';

      const hasApiKey = Boolean(env.ANTHROPIC_API_KEY);
      if (opts.autonomous && !hasApiKey) {
        console.log(pc.yellow('⚠ autonomous mode requested but ANTHROPIC_API_KEY is not set'));
        hint('add ANTHROPIC_API_KEY=sk-ant-... to .env at the repo root, then re-run');
      }

      const command = process.platform === 'win32' ? 'cmd.exe' : 'corepack';
      const args =
        process.platform === 'win32'
          ? ['/d', '/s', '/c', 'corepack pnpm --filter @kosa/server start']
          : ['pnpm', '--filter', '@kosa/server', 'start'];
      const child = spawn(command, args, {
        cwd: repoRoot(),
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      let bannerPrinted = false;
      const printBanner = () => {
        if (bannerPrinted) return;
        bannerPrinted = true;
        const url = `http://localhost:${opts.port}/`;
        console.log('');
        console.log(`${pc.green('✓')} ${pc.bold('Kosa server ready')} · ${pc.cyan(url)}`);
        console.log(
          pc.dim(
            `  autonomous=${opts.autonomous ? 'on' : 'off'} · auto-approve=${opts.autoApprove ? 'on' : 'off'} · api-key=${hasApiKey ? 'present' : 'missing'}`,
          ),
        );
        if (opts.config) console.log(pc.dim(`  config=${env.KOSA_CONFIG}`));
        console.log('');
      };

      const watchForReady = (chunk: Buffer) => {
        const text = chunk.toString();
        process.stdout.write(text);
        if (!bannerPrinted && /server (?:listening|on) [^\n]*?:?\d+/i.test(text)) {
          // Defer one tick so the Fastify line lands first.
          setImmediate(printBanner);
        }
      };

      child.stdout.on('data', watchForReady);
      child.stderr.on('data', (chunk) => process.stderr.write(chunk));
      child.on('close', (code) => process.exit(code ?? 0));
    });
}

function loadDotEnv(root: string): void {
  const file = resolve(root, '.env');
  if (!existsSync(file)) return;
  const text = readFileSync(file, 'utf8');
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = value;
  }
}
