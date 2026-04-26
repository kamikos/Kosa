import { makeId, nowIso, type RoundState, type ScoreboardConfig } from '@kosa/core';
import type { DetectionResult, ScoreboardAdapter } from './types.js';

// Generic fallback: hit the configured URL, return the raw payload wrapped in a minimal RoundState
// and emit a stub so the user can author a custom adapter.
export const genericAdapter: ScoreboardAdapter = {
  kind: 'generic',

  async detect(cfg, fetchImpl = fetch): Promise<DetectionResult | null> {
    try {
      const res = await fetchImpl(cfg.url, { signal: AbortSignal.timeout(5000) });
      const ct = res.headers.get('content-type') ?? '';
      const text = await res.text();
      const isJson = ct.includes('json') || text.trimStart().startsWith('{') || text.trimStart().startsWith('[');
      let body: unknown = text;
      if (isJson) {
        try {
          body = JSON.parse(text);
        } catch {
          /* keep raw */
        }
      }
      return {
        kind: 'generic',
        confidence: 0.2,
        notes: [
          'no known scoreboard shape matched',
          'generating scoreboard-adapter.todo.md for manual adapter authoring',
        ],
        sampleEndpoint: cfg.url,
        sampleResponse: body,
      };
    } catch (err) {
      return {
        kind: 'generic',
        confidence: 0,
        notes: [`probe failed: ${(err as Error).message}`],
      };
    }
  },

  async fetchRoundState(cfg, ownTeamId, fetchImpl = fetch): Promise<RoundState> {
    const res = await fetchImpl(cfg.url);
    const raw = await res.text();
    return {
      id: makeId('rs'),
      tick: 0,
      startedAt: nowIso(),
      ownTeamId,
      teams: [],
      provenance: {
        timestamp: nowIso(),
        sourceAdapter: 'generic',
        confidence: 0.1,
        rawArtifactRef: cfg.url,
      },
    };
  },
};

export function renderAdapterStub(detection: DetectionResult): string {
  return `# scoreboard-adapter.todo.md

The configured scoreboard did not match any known format. Author a custom adapter:

- Endpoint probed: \`${detection.sampleEndpoint ?? '(unknown)'}\`
- Notes:
${detection.notes.map((n) => `  - ${n}`).join('\n')}

## Sample response

\`\`\`json
${JSON.stringify(detection.sampleResponse, null, 2)}
\`\`\`

## Steps

1. Add a new adapter file under \`packages/adapters/scoreboard/src/<name>.ts\` that implements \`ScoreboardAdapter\`.
2. Register it in \`packages/adapters/scoreboard/src/detect.ts\`.
3. Set \`scoreboard.type\` in \`kosa.config.ts\` to your adapter's kind, or leave as \`auto\` to detect.
`;
}
