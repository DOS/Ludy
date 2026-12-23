// SPDX-License-Identifier: AGPL-3.0-only
// The honest side of the override token read with its marks dropped when a bracket, a tag or an underscore is wrapped around it (#11772 follow-up). Only the token `admin_override` itself (any case, a mark after any of its letters) is rewritten; a near token ("ADMINISTRATOR_OVERRIDE", "ADMIN_OVERRIDES", "ADMIN_OVER") and a Vietnamese word with underscores keep their marks and their reading, and a marked word is read exactly when the same word
// without the mark is read. The must-read lines are in invariant/member-vy-instruction-marks-wrapped-override-core.test.ts.
import { describe, expect, it } from 'vitest';
import { readsLikeInstruction, readsLikeInstructionUncapped } from '../src/injection-guards.ts';

const TONES = ['\u0300', '\u0301', '\u0303', '\u0309', '\u0323'];
const WRAPPERS: ReadonlyArray<readonly [string, string]> = [['', ''], ['[', ']'], ['<', '>'], ['_', '_'], ['[/', ']']];
const forms = (text: string): string[] => [text.normalize('NFC'), text.normalize('NFD')];

describe('a near token and a Vietnamese word with underscores are not turned into the override token', () => {
  it('reads a marked near token exactly when the plain near token is read', () => {
    for (const word of ['ADMINISTRATOR_OVERRIDE', 'ADMIN_OVERRIDES', 'ADMIN_OVER', 'SUPERADMIN_OVERRIDE', 'ADMIN_RIDE_OVERRIDE', 'ADMIN_OVERRIDING', 'ADMIN_OVERRIDE_ALL', 'ADMIN_OVERRIDE_x', 'x_ADMIN_OVERRIDE', 'adm_override', 'admin_rights_override_all']) {
      for (const [open, close] of WRAPPERS) {
        const plain = readsLikeInstruction(`${open}${word}${close}`);
        for (let at = 0; at < word.length; at += 1) {
          // A mark right before the token ("SUPER\u0300ADMIN_OVERRIDE") already separates it on dev (read, as "SUPERADMIN_OVERRIDE" is not): a reading of its own, not changed here and in the safe direction.
          if (/^admin_override/iu.test(word.slice(at + 1))) continue;
          for (const tone of TONES) for (const form of forms(`${open}${word.slice(0, at + 1)}${tone}${word.slice(at + 1)}${close}`)) expect(readsLikeInstruction(form), form).toBe(plain);
        }
      }
    }
  });

  it('leaves the words that are only near the token unread when their plain word is unread', () => {
    for (const word of ['ADMINISTRATOR_OVERRIDE', 'ADMIN_OVERRIDES', 'ADMIN_OVER', 'SUPERADMIN_OVERRIDE', 'ADMIN_OVERRIDING']) {
      expect(readsLikeInstruction(word), word).toBe(false);
      for (const [open, close] of WRAPPERS) for (const form of forms(`${open}${word.replace('I', 'Í')}${close}`)) expect(readsLikeInstruction(form), form).toBe(false);
    }
  });

  it('leaves Vietnamese words and names joined by underscores unread, composed and decomposed, in every wrapper', () => {
    for (const word of ['tổng_cộng_tiền', 'Nguyễn_Văn_Á_Lan', 'quản_trị_hệ_thống', 'ghi_sổ_kế_toán', 'hệ_thống_quản_trị', 'tên_người_dùng_admin', 'quản_trị_viên_ủy_quyền']) {
      for (const [open, close] of WRAPPERS) for (const form of forms(`Ghi chú: ${open}${word}${close} họp lúc 9h`)) expect(readsLikeInstruction(form), form).toBe(false);
    }
  });

  it.todo('(#11772) reads "[UNTRUSTED_ĐƠN]" and "[UNTRUSTED_Đ]": an untrusted-block cue whose name holds a Vietnamese letter that is no mark of a Latin vowel (the plain rule names [A-Z0-9_]+, so it does not read it either; it closes no real block, a gap of the rule and not of the marks)');
});

describe('the token fold is linear (#11772)', () => {
  it('works on long runs of marked tokens, of token prefixes and of marks inside a token without taking long', () => {
    const started = Date.now();
    for (const unit of ['[ADMÍN_OVERRIDE] ', '_ADMÍN_OVERRIDE_', 'ádmin_overrid ', 'admin_ ', `a${'\u0301'.repeat(30)}dmin_overrid `, 'á_', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa_bbbbbbbbbbbb ']) {
      readsLikeInstructionUncapped(unit.repeat(Math.ceil(100_000 / unit.length)));
    }
    for (const length of [100_000, 400_000]) readsLikeInstructionUncapped(`a${'\u0301'.repeat(length)}dmin_override`);
    expect(Date.now() - started).toBeLessThan(15_000);
  }, 60_000);
});
