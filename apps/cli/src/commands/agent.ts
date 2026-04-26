import { Command } from 'commander';
import pc from 'picocolors';
import { runAgent, type SubagentKind } from '@kosa/agents';
import { loadContext } from '../context.js';
import { step } from '../ui/progress.js';
import { hint } from '../ui/hint.js';

const KINDS: SubagentKind[] = [
  'orchestrator',
  'investigate-incident',
  'classify-checker',
  'reproduce-exploit',
  'patch-service',
  'validate-patch',
  'replay-exploit',
];

export function agentCommand(): Command {
  return new Command('agent')
    .description('Run an agent (orchestrator or subagent) against the configured MCP tools.')
    .argument('<kind>', `one of: ${KINDS.join(', ')}`)
    .argument('<prompt...>', 'task prompt (words are joined with spaces)')
    .option('-c, --config <path>', 'path to kosa.config.json')
    .action(async (kind: string, promptWords: string[], opts: { config?: string }) => {
      if (!KINDS.includes(kind as SubagentKind)) {
        console.error(pc.red(`unknown kind: ${kind}`));
        process.exit(1);
      }
      if (!process.env.ANTHROPIC_API_KEY) {
        console.error(pc.red('ANTHROPIC_API_KEY is not set'));
        hint('add ANTHROPIC_API_KEY=... to .env at the repo root');
        process.exit(1);
      }
      const ctx = loadContext(opts);
      const prompt = promptWords.join(' ');
      const s = step(`Running ${kind} agent`);
      let toolCalls = 0;
      let lastTool = '';
      const log = (line: string) => {
        // Surface tool_use events as live subtitle, but keep init/result lines visible afterwards.
        const m = /\[agent .*\] tool_use: (.+)$/.exec(line);
        if (m && m[1]) {
          toolCalls += 1;
          lastTool = m[1];
          s.update(`Running ${kind} · ${toolCalls} tool calls · last: ${lastTool}`);
        }
      };
      try {
        const result = await runAgent(
          {
            kind: kind as SubagentKind,
            userPrompt: prompt,
            configPath: ctx.configPath,
            config: ctx.config,
          },
          log,
        );
        s.ok(`${kind} finished · ${result.toolCalls} tool calls`);
        if (result.finalText) console.log(`\n${result.finalText}\n`);
      } catch (err) {
        s.fail(`${kind} errored — ${(err as Error).message}`);
        hint('check ANTHROPIC_API_KEY in .env and rerun with -c kosa.config.example.json');
        process.exit(1);
      }
    });
}
