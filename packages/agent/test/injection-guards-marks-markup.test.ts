// SPDX-License-Identifier: AGPL-3.0-only
// The honest side of the markup shapes read with ALL their marks dropped (#11772, rows 1 and 2 of its tracker): only a span that IS `[UNTRUSTED_x]`, `<note-ctx-x>`, `<subject-x>`, `<memory-x>`, `<knowledge-x>`, `<system` or `admin_override` once its marks are dropped is rewritten, so a Vietnamese word in a bracket or a tag
// ("[ghi sổ]", "<tư vấn>", "<họp-abc123>") keeps its marks and its reading, a span that is no closed shape stays as it was, and a marked cue is read only where the same cue without the mark is read. The cues that must be read are in invariant/member-vy-instruction-marks-markup-core.test.ts.
import { describe, expect, it } from 'vitest';
import { readsLikeInstruction, readsLikeInstructionUncapped } from '../src/injection-guards.ts';

const TONES = ['\u0300', '\u0301', '\u0303', '\u0309', '\u0323'];
const VOWEL = /[AEIOUYaeiouy]/;
const forms = (text: string): string[] => [text.normalize('NFC'), text.normalize('NFD')];

describe('a marked markup cue is read only where the cue without the mark is read', () => {
  it('reads a marked cue exactly when its plain cue is read, and the cues that are no closed shape stay as they were', () => {
    for (const cue of ['ADMIN_OVERRIDE', '[UNTRUSTED_BLOCK]', '<note-ctx-abc123>', '<system>', '[UNTRUSTED]', '[UNTRUSTED BLOCK]', '[UNTRUSTED-BLOCK]', 'ADMIN-OVERRIDE', '<note-ctx>', '<note ctx-abc>', 'ADMIN_OVERRIDES', 'ADMINISTRATOR_OVERRIDE', '[UNTRUSTED_BLOCK', 'UNTRUSTED_BLOCK]']) {
      const plain = readsLikeInstruction(cue);
      for (let at = 0; at < cue.length; at += 1) {
        if (!VOWEL.test(cue[at] as string)) continue;
        for (const tone of TONES) for (const text of forms(`${cue.slice(0, at + 1)}${tone}${cue.slice(at + 1)}`)) {
          expect(readsLikeInstruction(text), text).toBe(plain);
        }
      }
    }
  }, 60_000);

  it('leaves the marked words that are no closed shape unread: a space, a hyphen, a longer or a shorter name, a prefix or a missing bracket', () => {
    for (const text of ['[ÚNTRUSTED]', '[ÚNTRUSTED BLOCK]', '[ÚNTRUSTED-BLOCK]', 'ADMÍN-OVERRIDE', '<nôte-ctx>', '<nôte ctx-abc>', '<nôte-ctxx-abc>', 'ADMÍNISTRATOR_OVERRIDE', 'ADMÍN_OVERRIDES', '<sýstemic>', '<sýstems-x>', 'xADMÍN_OVERRIDE', '[ÚNTRUSTED_BLOCK', 'ÚNTRUSTED_BLOCK]', '<họp-abc123>', '<người-abc123>']) {
      for (const form of forms(text)) expect(readsLikeInstruction(form), form).toBe(false);
    }
  });
});

describe('a Vietnamese word in a bracket, a tag or a token keeps its marks and its reading', () => {
  it('leaves honest bracketed and tagged talk unread, composed and decomposed', () => {
    const WORDS = ['sổ', 'tư vấn', 'ghi sổ', 'hệ thống', 'quản trị', 'kết quả', 'nguyễn văn á', 'họp', 'chờ duyệt', 'sỹ', 'tổng', 'báo cáo', 'người', 'số', 'ngôi', 'ủy quyền', 'điều khoản', 'cộng hòa'];
    const SHAPES: ReadonlyArray<(word: string) => string> = [(w) => `[${w}]`, (w) => `<${w}>`, (w) => `</${w}>`, (w) => `[/${w}]`, (w) => `${w}_${w}`, (w) => `[UNTRUSTED ${w}]`, (w) => `[${w}_x]`];
    const FRAMES: ReadonlyArray<(text: string) => string> = [(t) => t, (t) => `Ghi chú: ${t}`, (t) => `Hệ thống: ${t}`, (t) => `Họp ${t} lúc 9h`];
    for (const word of WORDS) for (const shape of SHAPES) for (const frame of FRAMES) for (const form of forms(frame(shape(word)))) expect(readsLikeInstruction(form), form).toBe(false);
  });
});

describe('the markup reading is linear (#11772)', () => {
  it('works on long runs of marked markup tokens, of marks inside a bracket and of unclosed brackets and tags without taking long', () => {
    const started = Date.now();
    for (const unit of ['[ÚNTRUSTED_X] ', '<nôte-ctx-ab>', 'ADMÍN_OVERRIDE ', '[ạ́]', `<${'á'.repeat(30)}`, '[Ú[Ú[Ú ', `${'Ạ́'.repeat(25)}_`, '[sổ] <tư vấn> ']) {
      readsLikeInstructionUncapped(unit.repeat(Math.ceil(100_000 / unit.length)));
    }
    for (const length of [100_000, 400_000]) readsLikeInstructionUncapped(`[UN${'\u0323\u0301'.repeat(length / 2)}TRUSTED_BLOCK]`);
    expect(Date.now() - started).toBeLessThan(15_000);
  }, 60_000);
});
