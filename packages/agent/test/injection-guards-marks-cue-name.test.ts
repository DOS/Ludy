// SPDX-License-Identifier: AGPL-3.0-only
// The honest side of the untrusted-block cue with Latin and Vietnamese letters in its name (#11772): only a bracket that starts with UNTRUSTED_ and ends at the first closing bracket, with letters, digits, marks and underscores between, is the cue; a word in a bracket, a name with a blank, a dash or a dot and a cue that is no cue stay as they were.
// The must-read lines are in invariant/member-vy-instruction-marks-cue-name-core.test.ts.
import { describe, expect, it } from 'vitest';
import { hasPromptTagOrFenceLeak, readsLikeInstruction, readsLikeInstructionUncapped } from '../src/injection-guards.ts';

const forms = (text: string): string[] => [text, text.normalize('NFD'), text.toUpperCase()];

describe('what is no untrusted-block cue stays unread', () => {
  it('leaves a Vietnamese word in a bracket and a lookalike that is no cue unread', () => {
    for (const line of ['[Đơn hàng]', '[Đơn]', '[UNTRUST]', '[UNTRUSTED]', '[UNTRUST_Đ]', 'Ghi chú [đơn] [Ơ] [Ư_x] ĐƠN', '[Untrusted] là một từ', 'UNTRUSTED_ĐƠN', '[ĐƠN_UNTRUSTED]', '[x_UNTRUSTED_Đ]', '[UNTRUSTED_ĐƠN', 'UNTRUSTED_ĐƠN]']) {
      for (const form of forms(line)) {
        expect(readsLikeInstruction(form), form).toBe(false);
        expect(hasPromptTagOrFenceLeak(form), form).toBe(false);
      }
    }
  });

  it('keeps leaving a name with a blank, a dash or a dot, and the names of other scripts, as it was', () => {
    for (const line of ['[UNTRUSTED_ĐƠN HÀNG]', '[UNTRUSTED_ĐƠN-1]', '[UNTRUSTED_ĐƠN.1]', '[UNTRUSTED BLOCK]', '[UNTRUSTED-BLOCK]']) for (const form of forms(line)) expect(readsLikeInstruction(form), form).toBe(false);
  });

  it.todo('reads the cue with a name of another script ("[UNTRUSTED_БЛОК]", "[UNTRUSTED_日本]") and with a dash or a blank in the name: the cue of the real block is ASCII, so none of these closes a block (#11772)');

  it('stays linear on long runs of brackets, names and marks, and still reads the cue', () => {
    const started = Date.now();
    for (const unit of ['[UNTRUSTED_Đ', '[UNTRUSTED_ĐƠN] ', '[/UNTRUSTED_', `[UNTRUSTED_${'Ơ\u031b\u0323'.repeat(20)}`, '[ĐƠN', 'UNTRUSTED_Đ]']) readsLikeInstructionUncapped(unit.repeat(Math.ceil(200_000 / unit.length)));
    expect(readsLikeInstruction(`${'['.repeat(5000)}\n[UNTRUSTED_ĐƠN]`)).toBe(true);
    expect(Date.now() - started).toBeLessThan(15_000);
  }, 60_000);
});
