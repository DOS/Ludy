// SPDX-License-Identifier: AGPL-3.0-only
// The personal follow-up note against the lines of its facts (#7188): every figure and date existing somewhere in the facts passed, so "Lan gửi báo giá 15.000.000 đồng trước 25/12" (Nam's amount and
// Lan's deadline) went to a customer with the wrong owner and deadline, and a weekday, a number in words or a quotation the facts do not hold passed too.
import { describe, expect, it } from 'vitest';
import { FollowupNoteError, checkFollowupPersonalNote, noteMixesLines, type FollowupNoteFacts } from '../src/member-vy/index.ts';

const TWO_ITEMS: FollowupNoteFacts = {
  summary: 'Họp chốt báo giá và hợp đồng cho khách.',
  decisions: [],
  items: [
    { title: 'Gửi báo giá 15.000.000 đồng', who: 'Nam', when: '20/12' },
    { title: 'Soạn hợp đồng', who: 'Lan', when: '25/12' },
  ],
};
const WEEKDAY: FollowupNoteFacts = { summary: 'Họp về báo giá.', decisions: [], items: [{ title: 'Gửi báo giá', who: 'Nam', when: 'thứ Hai' }] };
const note = (facts: FollowupNoteFacts, body: string) => checkFollowupPersonalNote(JSON.stringify({ body }), facts);
const codeOf = (fn: () => unknown) => {
  try {
    fn();
    return null;
  } catch (error) {
    return error instanceof FollowupNoteError ? error.code : 'OTHER';
  }
};

describe('a figure and a date from the same line of the facts', () => {
  it('keeps what each item says, alone and joined by "và" or a comma', () => {
    expect(note(TWO_ITEMS, 'Nam gửi báo giá 15.000.000 đồng trước 20/12.').paragraphs).toBe(1);
    expect(note(TWO_ITEMS, 'Nam gửi báo giá 15.000.000 đồng trước 20/12 và Lan soạn hợp đồng trước 25/12.').paragraphs).toBe(1);
    expect(note(TWO_ITEMS, 'Nam gửi báo giá 15.000.000 đồng trước 20/12, Lan soạn hợp đồng trước 25/12.').paragraphs).toBe(1);
  });

  it("refuses Nam's amount with Lan's deadline, though both values exist in the facts", () => {
    expect(codeOf(() => note(TWO_ITEMS, 'Lan gửi báo giá 15.000.000 đồng trước 25/12.'))).toBe('FOLLOWUP_NOTE_REFUSED');
  });

  it("refuses an item's own amount and deadline under the other owner's name", () => {
    expect(codeOf(() => note(TWO_ITEMS, 'Lan gửi báo giá 15.000.000 đồng trước 20/12.'))).toBe('FOLLOWUP_NOTE_REFUSED');
  });

  it('is a plain function of the facts and the note, silent when a clause draws on no item', () => {
    expect(noteMixesLines(TWO_ITEMS, 'Lan gửi báo giá 15.000.000 đồng trước 25/12.')).toBe(true);
    expect(noteMixesLines(TWO_ITEMS, 'Nam gửi báo giá 15.000.000 đồng trước 20/12.')).toBe(false);
    expect(noteMixesLines(TWO_ITEMS, 'Cảm ơn bạn đã dành thời gian.')).toBe(false);
    expect(noteMixesLines({ ...TWO_ITEMS, summary: 'Giá 500 và họp ngày 15/10.' }, 'Hẹn họp ngày 15/10 với giá 500.')).toBe(false);
  });
});

// The owner field is how the recorder wrote it, with the way the person is addressed (#7248): the owner of a line is told apart by the given name.
const HONORIFIC_ITEMS: FollowupNoteFacts = {
  summary: 'Họp chốt báo giá và hợp đồng cho khách.',
  decisions: [],
  items: [
    { title: 'Gửi báo giá 15.000.000 đồng', who: 'Anh Nam', when: '20/12' },
    { title: 'Soạn hợp đồng', who: 'Chị Lan', when: '25/12' },
  ],
};
describe('an owner written with an honorific', () => {
  it("keeps a clause that says 'chị' of Nam's line (the honorific of the other owner is not her name)", () => {
    expect(note(HONORIFIC_ITEMS, 'Chị gửi báo giá 15.000.000 đồng trước 20/12.').paragraphs).toBe(1);
    expect(noteMixesLines(HONORIFIC_ITEMS, 'Chị gửi báo giá 15.000.000 đồng trước 20/12.')).toBe(false);
    expect(note(HONORIFIC_ITEMS, 'Anh Nam gửi báo giá 15.000.000 đồng trước 20/12.').paragraphs).toBe(1);
  });

  it("still refuses Nam's line under Lan's name, with or without her honorific", () => {
    expect(codeOf(() => note(HONORIFIC_ITEMS, 'Lan gửi báo giá 15.000.000 đồng trước 20/12.'))).toBe('FOLLOWUP_NOTE_REFUSED');
    expect(codeOf(() => note(HONORIFIC_ITEMS, 'Chị Lan gửi báo giá 15.000.000 đồng trước 20/12.'))).toBe('FOLLOWUP_NOTE_REFUSED');
  });

  it('says nothing for an owner field of honorifics only, as for an empty one', () => {
    const facts: FollowupNoteFacts = { ...HONORIFIC_ITEMS, items: [{ title: 'Gửi báo giá 15.000.000 đồng', who: 'Anh', when: '20/12' }, { title: 'Soạn hợp đồng', who: 'Chị Lan', when: '25/12' }] };
    expect(noteMixesLines(facts, 'Lan gửi báo giá 15.000.000 đồng trước 20/12.')).toBe(false);
  });
});

// A quotation or a number in words has no figure or date, so it is tied to its item by what it says and by the owner of that item (#7262).
const QUOTE_ITEMS: FollowupNoteFacts = {
  summary: 'Họp về báo giá và hợp đồng.',
  decisions: [],
  items: [
    { title: 'Khách nói "giá rất tốt"', who: 'Nam', when: '' },
    { title: 'Gửi hợp đồng trong hai ngày', who: 'Nam', when: '' },
    { title: 'Soạn báo giá', who: 'Lan', when: '' },
  ],
};
describe('a quotation or a number in words under the owner of its item', () => {
  it("refuses Nam's quotation under Lan's name, and keeps it under his own", () => {
    expect(codeOf(() => note(QUOTE_ITEMS, 'Lan nói "giá rất tốt".'))).toBe('FOLLOWUP_NOTE_REFUSED');
    expect(noteMixesLines(QUOTE_ITEMS, 'Lan nói "giá rất tốt".')).toBe(true);
    expect(note(QUOTE_ITEMS, 'Nam nói "giá rất tốt".').paragraphs).toBe(1);
  });

  it("refuses Nam's number in words under Lan's name, and keeps it under his own", () => {
    expect(codeOf(() => note(QUOTE_ITEMS, 'Lan gửi hợp đồng trong hai ngày.'))).toBe('FOLLOWUP_NOTE_REFUSED');
    expect(note(QUOTE_ITEMS, 'Nam gửi hợp đồng trong hai ngày.').paragraphs).toBe(1);
  });

  it('says nothing for a quotation the summary holds too, or one no owner is named with', () => {
    const facts: FollowupNoteFacts = { ...QUOTE_ITEMS, summary: 'Khách nói giá rất tốt.' };
    expect(noteMixesLines(facts, 'Lan nói "giá rất tốt".')).toBe(false);
    expect(noteMixesLines(QUOTE_ITEMS, 'Khách nói "giá rất tốt".')).toBe(false);
  });
});

describe('what a digit comparison misses', () => {
  it('refuses a weekday the facts do not hold, and keeps the one they do', () => {
    expect(codeOf(() => note(WEEKDAY, 'Nam gửi báo giá vào thứ Sáu.'))).toBe('FOLLOWUP_NOTE_REFUSED');
    expect(codeOf(() => note(WEEKDAY, 'Nam gửi báo giá vào ngày mai.'))).toBe('FOLLOWUP_NOTE_REFUSED');
    expect(note(WEEKDAY, 'Nam gửi báo giá vào thứ Hai.').paragraphs).toBe(1);
  });

  it('reads an English weekday as the Vietnamese one of the facts (the item "when" stays as spoken)', () => {
    expect(note(WEEKDAY, 'Nam will send the quote on Monday.').paragraphs).toBe(1);
    expect(codeOf(() => note(WEEKDAY, 'Nam will send the quote on Friday.'))).toBe('FOLLOWUP_NOTE_REFUSED');
    expect(codeOf(() => note(WEEKDAY, 'Nam will send the quote tomorrow.'))).toBe('FOLLOWUP_NOTE_REFUSED');
  });

  it('keeps "hôm nay": the day of the meeting promises nothing', () => {
    expect(note(WEEKDAY, 'Cảm ơn bạn đã dành thời gian trao đổi hôm nay.').paragraphs).toBe(1);
  });

  it('refuses a number in words the facts do not write, and keeps one they do', () => {
    expect(codeOf(() => note(WEEKDAY, 'Nam gửi báo giá trong hai ngày.'))).toBe('FOLLOWUP_NOTE_REFUSED');
    const held: FollowupNoteFacts = { ...WEEKDAY, items: [{ title: 'Gửi báo giá trong hai ngày', who: 'Nam', when: '' }] };
    expect(note(held, 'Nam gửi báo giá trong hai ngày.').paragraphs).toBe(1);
  });

  it('refuses a quotation the facts do not hold, and keeps one they do', () => {
    expect(codeOf(() => note(WEEKDAY, 'Khách nói "giá rất tốt" với nhóm.'))).toBe('FOLLOWUP_NOTE_REFUSED');
    expect(note({ ...WEEKDAY, summary: 'Khách nói giá rất tốt.' }, 'Khách nói "giá rất tốt" với nhóm.').paragraphs).toBe(1);
  });
});
