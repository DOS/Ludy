// SPDX-License-Identifier: AGPL-3.0-only
// What the look-alike agent copies from the contract must not drift (#7570, #7567): the agent cannot import `@ludy/kernel-contract`, so it carries its own list of the redaction marks and its own byte limit, and this is the
// one place that sees both. A mark added or reworded in the contract that the agent does not skip would be taken as a token by the agent and dropped later by `word_matches_batch`, which makes the `dropped` count wrong.
import { WORD_LOOKALIKES_LIMITS, hasWholeWordToken } from '@ludy/agent/member-vy';
import { REDACTION_MARK_BY_KIND, WORD_LOOKALIKES_TRANSCRIPT_BYTES_MAX, hasDisallowedTranscriptWordChars } from '@ludy/kernel-contract';
import { wordOccurrences } from '@ludy/mod-meetings';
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
});
