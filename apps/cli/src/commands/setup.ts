import { Command } from 'commander';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import pc from 'picocolors';
import { Store } from '@kosa/core';
import { detectScoreboard, renderAdapterStub } from '@kosa/adapter-scoreboard';
import { loadContext } from '../context.js';

export function setupCommand(): Command {
  return new Command('setup')
    .description('Probe scoreboard, snapshot baseline, report service list.')
    .option('-c, --config <path>', 'path to kosa.config.json')
    .action(async (opts: { config?: string }) => {
      const ctx = loadContext(opts);
      const store = new Store(ctx.db);
      console.log(pc.cyan('probing scoreboard...'));
      const { adapter, detection } = await detectScoreboard(ctx.config.scoreboard);
      console.log(`  detected: ${pc.bold(adapter.kind)} (confidence ${detection.confidence.toFixed(2)})`);
      for (const n of detection.notes) console.log(pc.dim(`  - ${n}`));
      if (adapter.kind === 'generic') {
        const stubPath = resolve('scoreboard-adapter.todo.md');
        writeFileSync(stubPath, renderAdapterStub(detection), 'utf8');
        console.log(pc.yellow(`  wrote ${stubPath} — author a custom adapter before running monitor`));
      }
      try {
        const round = await adapter.fetchRoundState(ctx.config.scoreboard, ctx.config.team.id);
        store.insertRoundState(round);
        console.log(pc.green(`  baseline: tick ${round.tick}, ${round.teams.length} teams`));
        const ownTeam = round.teams.find((t) => String(t.id) === String(round.ownTeamId));
        if (ownTeam) {
          console.log(`  own rank: ${ownTeam.rank ?? '?'} | score: ${ownTeam.totalScore}`);
          for (const [name, state] of Object.entries(ownTeam.services)) {
            console.log(
              `    ${pc.bold(name)}: availability=${state.availability.toFixed(2)} att=${state.attackPoints} def=${state.defensePoints}`,
            );
          }
        }
      } catch (err) {
        console.log(pc.red(`  baseline fetch failed: ${(err as Error).message}`));
      }
      console.log(pc.dim(`state stored in ${ctx.config.stateDir}/state.db`));
    });
}
