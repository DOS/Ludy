// SPDX-License-Identifier: AGPL-3.0-only
// Multi-pass keyword collection for meetings.decisions.ask_lines (#6257, #6370): secondary passes fetch ASK_LINES_MAX rows
// before ranking and are only skipped when pass 0 (all keywords) already fills ASK_LINES_MAX.
import { describe, expect, it } from 'vitest';
import { ASK_LINES_MAX, type DecisionRegisterRow } from '@ludy/kernel-contract';
import { collectKeywordDecisionLines } from '../src/decisions.ts';

const row = (meeting: number, position: number, text: string, daysAgo = 1): DecisionRegisterRow => {
  const heldAt = new Date(Date.UTC(2026, 11, 20 - daysAgo, 2, 0, 0)).toISOString();
  return {
    meetingId: `00000000-0000-4000-8000-${String(meeting).padStart(12, '0')}`,
    meetingTitle: `Họp ${meeting}`,
    heldAt,
    heldOn: heldAt.slice(0, 10),
    seriesId: null,
    position,
    text,
  };
};

describe('collectKeywordDecisionLines', () => {
  it('widens secondary passes to ASK_LINES_MAX so older higher-ranked decisions behind >15 newer partial matches surface first', async () => {
    const words = ['AlphaKeyword', 'BetaKeyword', 'GammaWord', 'DeltaWord'];
    const alphaRows = [
      ...Array.from({ length: 18 }, (_, i) => row(1, i + 1, `AlphaKeyword partial ${i + 1}`, 1)),
      row(2, 1, 'AlphaKeyword BetaKeyword DeltaWord older strong match', 20),
    ];
    const betaRows = [
      ...Array.from({ length: 18 }, (_, i) => row(3, i + 1, `BetaKeyword partial ${i + 1}`, 1)),
      row(2, 1, 'AlphaKeyword BetaKeyword DeltaWord older strong match', 20),
    ];

    const limitsSeen: Array<{ q: string; limit: number }> = [];
    const lines = await collectKeywordDecisionLines(words, async (q, limit) => {
      limitsSeen.push({ q, limit });
      if (q === 'AlphaKeyword') return alphaRows.slice(0, limit);
      if (q === 'BetaKeyword') return betaRows.slice(0, limit);
      return [];
    });

    expect(limitsSeen.every((entry) => entry.limit === ASK_LINES_MAX)).toBe(true);
    expect(lines[0]?.meetingId).toBe(row(2, 1, '').meetingId);
    expect(lines[0]?.text).toBe('AlphaKeyword BetaKeyword DeltaWord older strong match');
    expect(lines).toHaveLength(37);
  });

  it('continues past pass 1 when pass 0 had fewer than ASK_LINES_MAX matches so pass 2 higher-ranked decisions are not starved', async () => {
    const words = ['AlphaKeyword', 'BetaKeyword', 'GammaWord'];
    const alphaOnly = Array.from({ length: ASK_LINES_MAX }, (_, i) => row(1, i + 1, `AlphaKeyword only ${i + 1}`, 1));
    const betaGammaOlder = row(2, 1, 'BetaKeyword GammaWord older match', 15);

    const queriesRun: string[] = [];
    const lines = await collectKeywordDecisionLines(words, async (q, limit) => {
      queriesRun.push(q);
      if (q === 'AlphaKeyword') return alphaOnly.slice(0, limit);
      if (q === 'BetaKeyword') return [betaGammaOlder];
      return [];
    });

    expect(queriesRun).toEqual(['AlphaKeyword BetaKeyword GammaWord', 'AlphaKeyword', 'BetaKeyword', 'GammaWord']);
    expect(lines).toHaveLength(ASK_LINES_MAX);
    expect(lines[0]).toEqual(betaGammaOlder);
  });

  it('skips secondary passes when pass 0 already fills ASK_LINES_MAX', async () => {
    const words = ['AlphaKeyword', 'BetaKeyword'];
    const fullMatches = Array.from({ length: ASK_LINES_MAX }, (_, i) => row(1, i + 1, `AlphaKeyword BetaKeyword ${i + 1}`, 1));

    const queriesRun: string[] = [];
    const lines = await collectKeywordDecisionLines(words, async (q, limit) => {
      queriesRun.push(q);
      return fullMatches.slice(0, limit);
    });

    expect(queriesRun).toEqual(['AlphaKeyword BetaKeyword']);
    expect(lines).toHaveLength(ASK_LINES_MAX);
  });
});
