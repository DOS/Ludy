// SPDX-License-Identifier: AGPL-3.0-only
// The personal follow-up note and the minutes it rests on (#7187): the note goes to every recipient and the model is given none, so a greeting that names someone the facts do not name, and a clause that
// says the opposite of the minutes, have no figure, date or link for the older checks to see. Names of the facts (with or without tone marks) and of the organization pass.
import { describe, expect, it } from 'vitest';
import { FollowupNoteError, checkFollowupPersonalNote, type FollowupNoteFacts } from '../src/member-vy/index.ts';
import { followupNoteAddsName, followupNoteFlipsNegation } from '../src/member-vy/meeting-followup-note-checks.ts';

const FACTS: FollowupNoteFacts = {
  summary: 'Họp với khách về thiết kế trang chủ. Lan phụ trách làm việc với khách.',
  decisions: ['Khách chưa duyệt thiết kế trang chủ'],
  items: [{ title: 'Gửi bản thiết kế mới', who: 'Hằng', when: '' }],
};
const note = (body: string, names: readonly string[] = []) => checkFollowupPersonalNote(JSON.stringify({ body }), FACTS, names);
const codeOf = (fn: () => unknown) => {
  try {
    fn();
    return null;
  } catch (error) {
    return error instanceof FollowupNoteError ? error.code : 'OTHER';
  }
};

describe('a name the facts do not give', () => {
  it('refuses a greeting that names a person nobody mentioned, in the middle of a sentence and at the start of one', () => {
    expect(codeOf(() => note('Chào anh Hùng,\n\nCảm ơn anh đã trao đổi về thiết kế trang chủ.'))).toBe('FOLLOWUP_NOTE_REFUSED');
    expect(codeOf(() => note('Hùng ơi, cảm ơn bạn đã trao đổi về thiết kế trang chủ.'))).toBe('FOLLOWUP_NOTE_REFUSED');
    expect(codeOf(() => note('Cảm ơn bạn đã trao đổi về thiết kế trang chủ cùng Sarah hôm nay.'))).toBe('FOLLOWUP_NOTE_REFUSED');
  });

  it('keeps the names the facts hold, with or without their tone marks, and a greeting that names nobody', () => {
    expect(note('Chào Lan,\n\nCảm ơn bạn đã trao đổi về thiết kế trang chủ.').paragraphs).toBe(2);
    expect(note('Chào bạn,\n\nCảm ơn bạn đã trao đổi về thiết kế trang chủ. Hằng sẽ gửi bản thiết kế mới.').paragraphs).toBe(2);
    expect(note('Chào bạn,\n\nCảm ơn bạn đã trao đổi về thiết kế trang chủ. Hang sẽ gửi bản thiết kế mới.').paragraphs).toBe(2);
    // Two spellings that both carry marks must match: Hưng is not Hằng.
    expect(codeOf(() => note('Chào bạn,\n\nCảm ơn bạn. Hưng sẽ gửi bản thiết kế mới.'))).toBe('FOLLOWUP_NOTE_REFUSED');
  });

  it('keeps the name of the organization the model is given, and only when it is given', () => {
    const body = 'Cảm ơn bạn đã trao đổi với Công ty Tiên Phong về thiết kế trang chủ.';
    expect(codeOf(() => note(body))).toBe('FOLLOWUP_NOTE_REFUSED');
    expect(note(body, ['Công ty Tiên Phong']).paragraphs).toBe(1);
  });

  it('is a plain function of the facts, the note and the names', () => {
    expect(followupNoteAddsName('Lan phụ trách', 'Cảm ơn bạn Lan.')).toBe(false);
    expect(followupNoteAddsName('Lan phụ trách', 'Cảm ơn bạn Hùng.')).toBe(true);
    expect(followupNoteAddsName('Lan phụ trách', 'Cảm ơn bạn Hùng.', ['Hùng Phát'])).toBe(false);
  });
});

describe('a negation turned around', () => {
  it('refuses "đã duyệt" for the minutes\' "chưa duyệt", and keeps the faithful clause', () => {
    expect(codeOf(() => note('Cảm ơn bạn. Khách đã duyệt thiết kế trang chủ.'))).toBe('FOLLOWUP_NOTE_REFUSED');
    expect(note('Cảm ơn bạn. Khách chưa duyệt thiết kế trang chủ.').paragraphs).toBe(1);
  });

  it('is a plain function of the minutes and the note, silent when it cannot tell', () => {
    expect(followupNoteFlipsNegation('Khách chưa duyệt thiết kế trang chủ', 'Khách đã duyệt thiết kế trang chủ.')).toBe(true);
    expect(followupNoteFlipsNegation('Khách chưa duyệt thiết kế trang chủ', 'Khách chưa duyệt thiết kế trang chủ.')).toBe(false);
    expect(followupNoteFlipsNegation('Khách chưa duyệt thiết kế trang chủ', 'Cảm ơn bạn đã dành thời gian.')).toBe(false);
  });
});
