import { z } from 'zod';
import { Store } from '@kosa/core';
import { detectScoreboard, diffRounds, getAdapter } from '@kosa/adapter-scoreboard';
import { McpServer, loadKosaContext, runStdio, textResult, errorResult } from './server-helpers.js';

export function createScoreboardServer(): McpServer {
  const ctx = loadKosaContext();
  const store = new Store(ctx.db);
  const server = new McpServer({ name: 'kosa-scoreboard', version: '0.1.0' });

  server.tool(
    'scoreboard.detect',
    'Detect scoreboard format (atklab/faust/enoflag/generic) and return a detection summary.',
    {},
    async () => {
      try {
        const { adapter, detection } = await detectScoreboard(ctx.config.scoreboard);
        ctx.audit.record({
          actor: 'mcp',
          tool: 'scoreboard.detect',
          action: 'detect',
          inputsJson: '{}',
          outputSummary: `${adapter.kind} (confidence ${detection.confidence})`,
        });
        return textResult({ adapter: adapter.kind, detection });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.tool(
    'scoreboard.get_state',
    'Fetch the current scoreboard round state and store it.',
    { tick: z.number().int().optional() },
    async () => {
      try {
        const kind =
          ctx.config.scoreboard.type === 'auto'
            ? (await detectScoreboard(ctx.config.scoreboard)).adapter.kind
            : ctx.config.scoreboard.type;
        const adapter = getAdapter(kind);
        const round = await adapter.fetchRoundState(ctx.config.scoreboard, ctx.config.team.id);
        store.insertRoundState(round);
        const ownTeam = round.teams.find((t) => String(t.id) === String(ctx.config.team.id));
        return textResult({
          tick: round.tick,
          ownTeamId: round.ownTeamId,
          ownTeam,
          teamCount: round.teams.length,
          roundId: round.id,
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.tool(
    'scoreboard.diff_ticks',
    'Diff two stored ticks and return per-service deltas.',
    { fromTick: z.number().int(), toTick: z.number().int() },
    async ({ fromTick, toTick }) => {
      const a = store.roundByTick(fromTick);
      const b = store.roundByTick(toTick);
      if (!a || !b) return errorResult(new Error('one or both ticks not present in store'));
      return textResult(diffRounds(a, b));
    },
  );

  server.tool(
    'scoreboard.latest',
    'Return the most recent stored round state.',
    {},
    async () => {
      const r = store.latestRound();
      return textResult(r ?? null);
    },
  );

  return server;
}

export async function main(): Promise<void> {
  await runStdio(createScoreboardServer());
}
