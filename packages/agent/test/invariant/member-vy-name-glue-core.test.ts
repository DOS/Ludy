// SPDX-License-Identifier: AGPL-3.0-only
// The core security cases of the boundary that starts a name inside a word (`NAME_GLUE`, #9114, #9103), kept where the invariant suite runs them from the base branch, so that a pull request cannot loosen it and
// its tests together: a name behind a letter with no case (a modifier apostrophe, a tatweel, a Chinese character) or a digit is a word of its own, and the name guards of the chat recap and of the CRM follow-up
// refuse it unless the facts hold it. The block for each guard is copied from its ordinary test, which stays as it is. Self-contained: it imports only the code under test.
import { describe, expect, it } from 'vitest';
import { inventsName as crmInventsName } from '../../src/crm-followup.ts';
import { NAME_GLUE } from '../../src/name-glue.ts';
import { namesGrounded } from '../../src/member-vy/meeting-chat-recap.ts';

const caseless = [0x2bc, 0x2bb, 0x640, 0x4e2d].map((code) => String.fromCodePoint(code));

describe('NAME_GLUE', () => {
  it('starts a word at an upper-case letter behind a lower-case letter, a letter with no case or a digit, and nowhere else', () => {
    expect('chịHùng'.split(NAME_GLUE)).toEqual(['chị', 'Hùng']);
    expect('2Hùng'.split(NAME_GLUE)).toEqual(['2', 'Hùng']);
    for (const prefix of caseless) expect(`${prefix}Hùng`.split(NAME_GLUE), prefix).toEqual([prefix, 'Hùng']);
    expect('VAT'.split(NAME_GLUE)).toEqual(['VAT']);
    expect('Hùng'.split(NAME_GLUE)).toEqual(['Hùng']);
  });
});

describe('namesGrounded: a name behind a caseless letter (#9114)', () => {
  const cited = 'Gửi báo giá cho khách A An thứ Sáu';

  it('looks at a name behind a letter that has no case, or a digit (#9114)', () => {
    // A modifier apostrophe, a modifier turned comma, a tatweel, a Chinese character and a digit in front of the name.
    for (const prefix of [0x2bc, 0x2bb, 0x640, 0x4e2d].map((code) => String.fromCodePoint(code))) {
      expect(namesGrounded(`Gửi báo giá như ${prefix}Hùng.`, cited), prefix).toBe(false);
      // A name the cited text holds is still held, whatever stands in front of it.
      expect(namesGrounded(`Gửi báo giá như ${prefix}An.`, cited), prefix).toBe(true);
    }
    expect(namesGrounded('Gửi báo giá như 2Hùng.', cited)).toBe(false);
    expect(namesGrounded('Gửi báo giá như 2An.', 'Gửi báo giá cho khách A An 2')).toBe(true);
    expect(namesGrounded('Gửi báo giá cho khách A, chịAn phụ trách.', cited)).toBe(true);
  });
});

describe('the CRM follow-up name check: a name behind a caseless letter (#9114)', () => {
  it('refuses a name written behind a letter with no case or a digit (#9114)', () => {
    for (const prefix of [0x2bc, 0x2bb, 0x640, 0x4e2d].map((code) => String.fromCodePoint(code))) {
      expect(crmInventsName(`Chào chị ${prefix}Lan, bên mình nhắn.`), prefix).toBe(true);
      expect(crmInventsName(`Chào chị ${prefix}Anh/chị, bên mình nhắn.`), prefix).toBe(false);
    }
    expect(crmInventsName('Chào chị 2Lan, bên mình nhắn.')).toBe(true);
    expect(crmInventsName('Chào chịLan, bên mình nhắn.')).toBe(true);
    expect(crmInventsName('Bên mình nhắn để hỏi. Anh/chị cứ trả lời nhé. Cảm ơn anh/chị.')).toBe(false);
  });
});
