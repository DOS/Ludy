// SPDX-License-Identifier: AGPL-3.0-only
// What the look-alike agent copies from the contract must not drift (#7570, #7567): the agent cannot import `@ludy/kernel-contract`, so it carries its own list of the redaction marks and its own byte limit, and this is the
// one place that sees both. A mark added or reworded in the contract that the agent does not skip would be taken as a token by the agent and dropped later by `word_matches_batch`, which makes the `dropped` count wrong.
import { WORD_LOOKALIKES_LIMITS, checkWordLookalikes, hasWholeWordToken, transcriptLines } from '@ludy/agent/member-vy';
import {
  REDACTION_BRACKET_LOOKALIKES_CLOSE,
  REDACTION_BRACKET_LOOKALIKES_OPEN,
  REDACTION_MARK_BY_KIND,
  WORD_LOOKALIKES_TRANSCRIPT_BYTES_MAX,
  hasDisallowedTranscriptWordChars,
} from '@ludy/kernel-contract';
import { lookalikesBodyBytes, wordOccurrences } from '@ludy/mod-meetings';
import { describe, expect, it } from 'vitest';

describe('the look-alike agent and the contract agree', () => {
  it('skips the words inside every redaction mark of the contract, as the word fix of the module does', () => {
    for (const [kind, mark] of Object.entries(REDACTION_MARK_BY_KIND)) {
      // Each word of the mark's text ("đã", "ẩn", "số", "điện", "thoại") is inside the mark and nowhere else in the line.
      const inside = mark.slice(1, -1).split(/[\s:]+/u).filter((w) => w !== '');
      expect(inside.length, kind).toBeGreaterThan(0);
      for (const word of inside) {
        const line = `Gọi ${mark} nhé`;
        expect(hasWholeWordToken(line, word), `${kind}: ${word}`).toBe(false);
        expect(wordOccurrences(line, word), `${kind}: ${word}`).toEqual([]);
      }
      // The same word outside the mark is found by both.
      const word = inside[inside.length - 1] as string;
      expect(hasWholeWordToken(`Gọi ${mark} ${word} nhé`, word), kind).toBe(true);
      expect(wordOccurrences(`Gọi ${mark} ${word} nhé`, word).length, kind).toBe(1);
    }
  });

  it('refuses a replacement word that holds a mark, in the contract as in the agent', () => {
    for (const mark of Object.values(REDACTION_MARK_BY_KIND)) expect(hasDisallowedTranscriptWordChars(mark), mark).toBe(true);
  });

  it('reads as many bytes of draft transcript as the status says a run may', () => {
    expect(WORD_LOOKALIKES_LIMITS.transcriptBytes).toBe(WORD_LOOKALIKES_TRANSCRIPT_BYTES_MAX);
  });

  it('refuses the same characters in a word, the look-alikes of the square brackets included (#7630)', () => {
    const marks = ['[', ']', ...REDACTION_BRACKET_LOOKALIKES_OPEN, ...REDACTION_BRACKET_LOOKALIKES_CLOSE, '<', '>', '\u200b', '\u034f', '\ufe0f'];
    for (const mark of marks) {
      const token = `Cro${mark}ve`;
      expect(hasDisallowedTranscriptWordChars(token), JSON.stringify(token)).toBe(true);
      // The agent drops the same token from the model's answer, as a dropped one.
      expect(checkWordLookalikes(JSON.stringify({ tokens: [token] }), [{ text: `Gọi ${token} nhé` }], 'Crôp', 'Crove'), JSON.stringify(token)).toEqual({ tokens: [], dropped: 1 });
    }
    expect(hasDisallowedTranscriptWordChars('Crove')).toBe(false);
  });

  it('counts the bytes of the draft as the agent writes them for the model (#7630)', () => {
    const rows = [
      { start_seconds: 0, speaker_label: 'Lan', text: 'Xin chào' },
      { start_seconds: 59.9, speaker_label: '  Người   nói\n1 ', text: ' hai   dòng\n\tgộp ' },
      { start_seconds: 3_725.4, speaker_label: 'Q'.repeat(200), text: 'ộ'.repeat(5_000) },
      { start_seconds: 86_399, speaker_label: '', text: '' },
    ];
    const agent = transcriptLines(rows.map((r) => ({ startSeconds: r.start_seconds, endSeconds: r.start_seconds + 1, speakerLabel: r.speaker_label, text: r.text })));
    expect(lookalikesBodyBytes(rows)).toBe(new TextEncoder().encode(agent).length);
  });
});
