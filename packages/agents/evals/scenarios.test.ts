// Deterministic (no-LLM) agent evals. Asserts that each scripted scenario's
// expected tool calls are actually allowed for the subagent that should
// handle it — a static check on the capability surface, run on every CI.

import { describe, expect, it } from 'vitest';
import { SCENARIOS, prefixMatches } from './scenarios.js';
import { allowedToolsFor, loadPrompt } from '../src/runner.js';

describe('agent evals: capability surface', () => {
  it.each(SCENARIOS)(
    '[$id] $subagent can call every tool needed for: $description',
    ({ subagent, expectedTools }) => {
      const allowed = allowedToolsFor(subagent);
      for (const tool of expectedTools) {
        const ok = prefixMatches(tool, allowed);
        expect(ok, `${subagent} is missing allow for ${tool}. Allowed: ${allowed.join(', ')}`).toBe(
          true,
        );
      }
    },
  );

  it('replay-exploit is the only subagent allowed to touch attack.*', () => {
    for (const scenario of SCENARIOS) {
      const allowed = allowedToolsFor(scenario.subagent);
      const touchesAttack = allowed.some((t) => t.startsWith('mcp__attack__'));
      if (scenario.subagent !== 'replay-exploit') {
        expect(touchesAttack, `${scenario.subagent} must NOT have attack.* access`).toBe(false);
      }
    }
  });

  it('every scripted subagent has a prompt loaded from disk', () => {
    const kinds = new Set(SCENARIOS.map((s) => s.subagent));
    for (const k of kinds) {
      const prompt = loadPrompt(k);
      expect(prompt.length).toBeGreaterThan(50);
    }
  });

  it('orchestrator cannot author patches or deploy on its own', () => {
    const allowed = allowedToolsFor('orchestrator');
    // Orchestrator dispatches; destructive tools belong to the focused subagents.
    const destructivePrefixes = ['mcp__repo__patch', 'mcp__deploy__push', 'mcp__attack__replay'];
    for (const tool of destructivePrefixes) {
      expect(prefixMatches(tool, allowed), `orchestrator must NOT include ${tool}`).toBe(false);
    }
  });
});
