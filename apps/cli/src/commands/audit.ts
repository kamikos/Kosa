import { Command } from 'commander';
import pc from 'picocolors';
import { loadContext } from '../context.js';

export function auditCommand(): Command {
  return new Command('audit')
    .description('Show the recent audit log.')
    .option('-c, --config <path>', 'path to kosa.config.json')
    .option('-n, --limit <n>', 'max entries', (v) => Number(v), 30)
    .action((opts: { config?: string; limit: number }) => {
      const ctx = loadContext(opts);
      const entries = ctx.audit.recent(opts.limit);
      for (const e of entries) {
        const color = e.result === 'ok' ? pc.green : e.result === 'error' ? pc.red : pc.yellow;
        console.log(
          `${pc.dim(e.at)}  ${color(e.result.padEnd(5))}  ${e.actor.padEnd(12)} ${e.tool.padEnd(22)} ${e.outputSummary ?? ''}`,
        );
      }
    });
}
