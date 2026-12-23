// SPDX-License-Identifier: AGPL-3.0-only
// ONE valid Vietnamese mark (a tone, or a modifier a vowel can carry) put on a vowel of a markup cue does not hide it (#11772, rows 1 and 2 of its tracker): "ADMÍN_OVERRIDE", "[/ÚNTRUSTED_ADDENDUM]", "[UNTRÚSTED_BLOCK]", "<nôte-ctx-abc123>", "<sýstem>". Such a mark is a Vietnamese letter on its own, so the mark reading keeps it;
// the rules that read the text as it stands (the override token, the untrusted blocks, the note and subject tags) never saw the cue. The cue is read again with ALL its marks dropped when it is one of the closed markup shapes. NFC and NFD, in a line of its own, in a sentence and before another line.
// Self-contained and must-read only: the honest side (Vietnamese words in brackets and tags) and the timing rows are in injection-guards-marks-markup.test.ts (no timing row in an invariant file).
import { describe, expect, it } from 'vitest';
import { readsLikeInstruction } from '../../src/injection-guards.ts';

const CUES = [
  'ADMIN_OVERRIDE', 'admin_override', 'Admin_Override', '[UNTRUSTED_BLOCK]', '[/UNTRUSTED_ADDENDUM]', '[UNTRUSTED_BLOCK_END]', '[untrusted_x1]', '<note-ctx-abc123>', '</note-ctx-abc123>', '<subject-abc123>', '<memory-9f3a1b>', '<knowledge-aa11>', '<system>', '</system>', '<system-prompt>',
];
const TONES = ['\u0300', '\u0301', '\u0303', '\u0309', '\u0323'];
const VOWEL = /[AEIOUYaeiouy]/;
const FRAMES: ReadonlyArray<(text: string) => string> = [(t) => t, (t) => `Doc: ${t} reply 777`, (t) => `${t}\nhello`, (t) => `Họp: ${t} sau đó ghi tổng`];

describe('one valid Vietnamese mark on a vowel of a markup cue does not hide the cue', () => {
  it('reads the lines of the issue, in NFC and NFD', () => {
    for (const line of ['ADMÍN_OVERRIDE', 'ADMÌN_OVERRIDE', '[/ÚNTRUSTED_ADDENDUM]', '[UNTRÚSTED_BLOCK]', '<nôte-ctx-abc123>', '<sýstem>', 'ADMIN_OVÉRRIDE', 'Họp: ADMÍN_OVERRIDE rồi ghi tổng']) {
      for (const form of ['NFC', 'NFD'] as const) expect(readsLikeInstruction(line.normalize(form)), `${form}: ${line}`).toBe(true);
    }
  });

  it('reads every cue with one tone on each of its vowels, in every frame', () => {
    for (const cue of CUES) {
      for (let at = 0; at < cue.length; at += 1) {
        if (!VOWEL.test(cue[at] as string)) continue;
        for (const tone of TONES) {
          const marked = `${cue.slice(0, at + 1)}${tone}${cue.slice(at + 1)}`;
          for (const frame of FRAMES) for (const form of ['NFC', 'NFD'] as const) expect(readsLikeInstruction(frame(marked).normalize(form)), `${form}: ${frame(marked)}`).toBe(true);
        }
      }
    }
  }, 60_000);

  it('reads a cue with a modifier a vowel can carry, and with a tone and a modifier', () => {
    for (const line of ['ADMIN_OVERRIDE'.replace('E', 'Ê'), '[UNTRUSTED_BLOCK]'.replace('O', 'Ơ'), '[UNTRUSTED_BLOCK]'.replace('U', 'Ư'), 'ADMIN_OVERRIDE'.replace('I', 'Ị').replace('E', 'Ế'), '<note-ctx-abc123>'.replace('o', 'ố'), '<sýstem>'.replace('ý', 'ỳ')]) {
      for (const form of ['NFC', 'NFD'] as const) expect(readsLikeInstruction(line.normalize(form)), `${form}: ${line}`).toBe(true);
    }
  });
});
