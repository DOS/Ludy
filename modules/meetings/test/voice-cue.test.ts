// SPDX-License-Identifier: AGPL-3.0-only
// Spoken cues to Vy (#4807), the pure finder: which lines are cues (Vietnamese with or without marks, English, "hey Vy"), which are not (a person called Vy, a mention, no verb), what each cue's title,
// owner and due date are (read by the same code as the summary's items), "việc này" taking the line before, a cue with nothing to write down, and the cap.
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  type QueryResult,
  type Transaction,
} from 'kysely';
import { describe, expect, it } from 'vitest';
import type { Database } from '@ludy/db';
import { ITEMS_PER_MEETING_MAX, ITEM_TEXT_MAX, VOICE_CUES_MAX } from '@ludy/kernel-contract';
import { DomainError, type CommandContext } from '@ludy/kernel-runtime';
import {
  VOICE_CUE_SEGMENTS_MAX,
  clockNow,
  findVoiceCues,
  resolveNow,
  voiceCueDraft,
  type CueLine,
} from '../src/voice-cue.ts';

// 2026-11-25 is a Wednesday.
const DAY = '2026-11-25';
const NAM = { userId: 'u-nam', name: 'Nguyễn Văn Nam' };
const LAN = { userId: 'u-lan', name: 'Trần Thị Lan' };
const HUNG = { userId: 'u-hung', name: 'Lê Hùng' };
const PEOPLE = [NAM, LAN, HUNG];
const lines = (...texts: string[]): CueLine[] => texts.map((text, i) => ({ seconds: 10 + i * 5 + 0.7, text }));
const one = (text: string, people = PEOPLE) => findVoiceCues(lines(text), people, DAY).cues[0];

describe('which lines are cues', () => {
  it('takes "Vy ơi" followed by a note or remind verb, with or without marks, in any case', () => {
    for (const [text, title] of [
      ['Vy ơi, ghi lại gửi báo giá', 'gửi báo giá'],
      ['vy oi ghi chu gui bao gia', 'gui bao gia'],
      ['VY ƠI, GHI NHỚ gửi báo giá', 'gửi báo giá'],
      ['Vy ơi lưu lại gửi báo giá', 'gửi báo giá'],
      ['Vy ơi, nhắc gửi báo giá', 'gửi báo giá'],
      ['Vy ơi làm ơn ghi lại gửi báo giá', 'gửi báo giá'],
      ['Vy ơi giúp anh ghi lại gửi báo giá', 'gửi báo giá'],
      ['Vy, ghi lại gửi báo giá', 'gửi báo giá'],
      ['Vy: note gửi báo giá', 'gửi báo giá'],
      ['Hey Vy, note gửi báo giá', 'gửi báo giá'],
      ['Vy, please remind us gửi báo giá', 'gửi báo giá'],
      ['Vy - remind me gửi báo giá', 'gửi báo giá'],
    ] as const) {
      expect(one(text)?.title, text).toBe(title);
    }
  });

  it('takes the cue in the middle of a line, and reads only to the end of its sentence', () => {
    const cue = one('Được rồi mọi người. Vy ơi, ghi lại gửi báo giá cho khách. Còn nữa thì tuần sau bàn tiếp.');
    expect(cue?.title).toBe('gửi báo giá cho khách');
  });

  it('extracts every spoken cue in a single transcript line, in order', () => {
    const separated = findVoiceCues(
      [{ seconds: 42.9, text: 'Vy ơi, ghi lại gọi khách cho anh Nam. Vy ơi, ghi lại gửi hợp đồng cho chị Lan, hạn thứ Sáu.' }],
      PEOPLE,
      DAY,
    );
    expect(separated).toEqual({
      cues: [
        { seconds: 42, title: 'gọi khách', who: 'anh Nam', whoUserId: 'u-nam', when: '', whenDate: null },
        { seconds: 42, title: 'gửi hợp đồng', who: 'chị Lan', whoUserId: 'u-lan', when: 'thứ Sáu', whenDate: '2026-11-27' },
      ],
      empty: 0,
    });

    const commaJoined = findVoiceCues(
      [{ seconds: 50, text: 'Vy, note call client A, Hey Vy, note send invoice for Hung by Friday' }],
      PEOPLE,
      DAY,
    );
    expect(commaJoined.cues).toEqual([
      { seconds: 50, title: 'call client A', who: '', whoUserId: null, when: '', whenDate: null },
      { seconds: 50, title: 'send invoice', who: 'Hung', whoUserId: 'u-hung', when: 'Friday', whenDate: '2026-11-27' },
    ]);
  });

  it('does not truncate on English honorific abbreviations, while keeping normal sentence endings', () => {
    expect(one('Vy, note call Mr. Nam by Friday')).toEqual({
      seconds: 10,
      title: 'call Mr. Nam',
      who: '',
      whoUserId: null,
      when: 'Friday',
      whenDate: '2026-11-27',
    });
    expect(one('Vy, note email Ms. Lan and Mrs. Hoa by tomorrow. Ignore this next sentence.')).toMatchObject({
      title: 'email Ms. Lan and Mrs. Hoa',
      when: 'tomorrow',
      whenDate: '2026-11-26',
    });
    expect(one('Vy, note call DR. Hung and mr. Nam. Follow up later.')).toMatchObject({
      title: 'call DR. Hung and mr. Nam',
      when: '',
      whenDate: null,
    });
    expect(one('Vy, note send contract for Dr. Tuấn by Friday')).toMatchObject({
      title: 'send contract',
      who: 'Dr. Tuấn',
      whoUserId: null,
      when: 'Friday',
      whenDate: '2026-11-27',
    });
    // Word-boundary check: words merely ending in "dr" or "mr" still end the sentence.
    expect(one('Vy, note check addr. Ignore this next sentence.')).toMatchObject({
      title: 'check addr',
    });
  });

  it('is not a cue when Vy is a person, is only mentioned, or no verb follows', () => {
    for (const text of [
      'Anh Vy ghi lại biên bản giúp tôi',
      'Vy ghi lại biên bản rồi',
      'Chị Vy nhắc anh Nam gửi báo giá',
      'Hôm qua Vy ơi là bạn nào nhỉ',
      'Vy ơi, hôm nay trời đẹp quá',
      'Vy, what do you think about the price',
      'Vyvy ơi ghi lại gửi báo giá',
      'Chúng ta cần ghi lại việc này',
      'Mọi người nhớ ghi chú lại nhé',
      'We should note the price and remind everyone',
      '',
    ]) {
      expect(findVoiceCues(lines(text), PEOPLE, DAY), text).toEqual({ cues: [], empty: 0 });
    }
  });

  it('cites the whole second of the cue\'s line and keeps the order they were said in', () => {
    const found = findVoiceCues(
      [
        { seconds: 3.9, text: 'Chào mọi người' },
        { seconds: 65.4, text: 'Vy ơi, ghi lại gọi khách' },
        { seconds: 120, text: 'Vy, remind us to send the invoice' },
      ],
      PEOPLE,
      DAY,
    );
    expect(found.cues.map((c) => [c.seconds, c.title])).toEqual([
      [65, 'gọi khách'],
      [120, 'send the invoice'],
    ]);
  });
});

describe('the owner', () => {
  it('matches the name after "cho" to exactly one attendee, honorific and all, and takes it out of the title', () => {
    const cue = one('Vy ơi, ghi lại việc gửi báo giá cho anh Nam, hạn thứ Sáu');
    expect(cue).toMatchObject({ title: 'việc gửi báo giá', who: 'anh Nam', whoUserId: 'u-nam' });
  });

  it('works without a comma and for "giao cho" and "for"', () => {
    expect(one('Vy ơi ghi lại soạn hợp đồng giao cho chị Lan hạn ngày mai')).toMatchObject({ title: 'soạn hợp đồng', who: 'chị Lan', whoUserId: 'u-lan', whenDate: '2026-11-26' });
    expect(one('Vy, note send the contract for Hung')).toMatchObject({ title: 'send the contract', who: 'Hung', whoUserId: 'u-hung' });
  });

  it('stops the name where the task starts', () => {
    expect(one('Vy ơi, ghi lại cho anh Nam gửi báo giá')).toMatchObject({ title: 'gửi báo giá', who: 'anh Nam', whoUserId: 'u-nam' });
  });

  it('matches the person a reminder names right after the verb', () => {
    expect(one('Vy ơi, nhắc anh Nam gửi báo giá')).toMatchObject({ title: 'gửi báo giá', who: 'anh Nam', whoUserId: 'u-nam' });
  });

  it('keeps a short name nobody answers to as said text, and matches nobody when two attendees answer to it', () => {
    expect(one('Vy ơi, ghi lại gửi báo giá cho anh Tuấn, hạn thứ sáu')).toMatchObject({ title: 'gửi báo giá', who: 'anh Tuấn', whoUserId: null });
    const twoNams = [NAM, { userId: 'u-nam2', name: 'Phạm Nam' }];
    expect(one('Vy ơi, ghi lại gửi báo giá cho anh Nam, hạn thứ sáu', twoNams)).toMatchObject({ who: 'anh Nam', whoUserId: null });
  });

  it('leaves a long "cho ..." phrase in the title: it is not a name', () => {
    expect(one('Vy ơi, ghi lại làm báo cáo cho buổi họp với khách hàng lớn vào cuối tuần này')).toMatchObject({ who: '', whoUserId: null });
  });

  it('scans past earlier non-owner "cho" phrases to find a later owner clause', () => {
    expect(one('Vy ơi, ghi lại gửi báo giá cho khách, giao cho anh Nam, hạn thứ Sáu')).toEqual({
      seconds: 10,
      title: 'gửi báo giá cho khách',
      who: 'anh Nam',
      whoUserId: 'u-nam',
      when: 'thứ Sáu',
      whenDate: '2026-11-27',
    });
    expect(one('Vy ơi, ghi lại gửi báo giá cho khách giao cho anh Nam hạn thứ Sáu')).toEqual({
      seconds: 10,
      title: 'gửi báo giá cho khách',
      who: 'anh Nam',
      whoUserId: 'u-nam',
      when: 'thứ Sáu',
      whenDate: '2026-11-27',
    });
    expect(one('Vy ơi, nhắc anh Nam gửi báo giá cho khách')).toMatchObject({
      title: 'gửi báo giá cho khách',
      who: 'anh Nam',
      whoUserId: 'u-nam',
    });
    expect(one('Vy ơi, ghi lại gửi hợp đồng cho anh Tuấn, giao cho chị Lan, hạn thứ Sáu')).toEqual({
      seconds: 10,
      title: 'gửi hợp đồng cho anh Tuấn',
      who: 'chị Lan',
      whoUserId: 'u-lan',
      when: 'thứ Sáu',
      whenDate: '2026-11-27',
    });
    expect(one('Vy ơi, nhắc anh Nam gửi báo giá cho anh Tuấn')).toMatchObject({
      title: 'gửi báo giá cho anh Tuấn',
      who: 'anh Nam',
      whoUserId: 'u-nam',
    });
    expect(one('Vy, note send proposal for Mr. Smith, for Lan by Friday')).toEqual({
      seconds: 10,
      title: 'send proposal for Mr. Smith',
      who: 'Lan',
      whoUserId: 'u-lan',
      when: 'Friday',
      whenDate: '2026-11-27',
    });
  });
});

describe('the due date', () => {
  it('reads the phrase after a keyword against the meeting day', () => {
    expect(one('Vy ơi, ghi lại gửi báo giá, hạn thứ Sáu')).toMatchObject({ title: 'gửi báo giá', when: 'thứ Sáu', whenDate: '2026-11-27' });
    expect(one('Vy ơi, ghi lại gửi báo giá trước ngày mai')).toMatchObject({ title: 'gửi báo giá', when: 'ngày mai', whenDate: '2026-11-26' });
    expect(one('Vy, remind us to pay the invoice by Friday')).toMatchObject({ title: 'pay the invoice', when: 'Friday', whenDate: '2026-11-27' });
    expect(one('Vy ơi ghi lại gửi báo giá hạn chót 30/11')).toMatchObject({ when: '30/11', whenDate: '2026-11-30' });
  });

  it('reads a date said without a keyword, and leaves a vague one for a person', () => {
    expect(one('Vy ơi, ghi lại gọi khách thứ Sáu')).toMatchObject({ title: 'gọi khách thứ Sáu', whenDate: '2026-11-27' });
    expect(one('Vy ơi, ghi lại gọi khách, hạn tuần sau')).toMatchObject({ when: 'tuần sau', whenDate: null });
    expect(one('Vy ơi, ghi lại gọi khách')).toMatchObject({ when: '', whenDate: null });
  });

  it('keeps the owner when the date comes first, and the date when the owner comes first', () => {
    expect(one('Vy ơi, ghi lại gửi báo giá hạn thứ Sáu cho anh Nam')).toMatchObject({ title: 'gửi báo giá', who: 'anh Nam', whoUserId: 'u-nam', when: 'thứ Sáu', whenDate: '2026-11-27' });
    expect(one('Vy ơi, ghi lại gửi báo giá cho anh Nam hạn thứ Sáu')).toMatchObject({ title: 'gửi báo giá', who: 'anh Nam', whoUserId: 'u-nam', when: 'thứ Sáu', whenDate: '2026-11-27' });
    expect(one('Vy, note the report for Lan by Friday')).toMatchObject({ title: 'the report', who: 'Lan', whoUserId: 'u-lan', when: 'Friday', whenDate: '2026-11-27' });
  });

  it('does not take a phrase that is no time for the due clause', () => {
    expect(one('Vy ơi, ghi lại gửi bản nháp trước cho chị Lan')).toMatchObject({ title: 'gửi bản nháp trước', who: 'chị Lan', whoUserId: 'u-lan', when: '' });
    expect(one('Vy, note the report by Lan')).toMatchObject({ title: 'the report by Lan', when: '' });
    expect(one('Vy, remind me to call the bank by phone')).toMatchObject({ title: 'call the bank by phone', when: '' });
  });

  it('keeps a vague time as said text for a person to read', () => {
    expect(one('Vy ơi, ghi lại gửi báo giá, hạn cuối tháng')).toMatchObject({ title: 'gửi báo giá', when: 'cuối tháng', whenDate: null });
    expect(one('Vy, note the report by next week')).toMatchObject({ title: 'the report', when: 'next week', whenDate: null });
  });

  it('means "hạn" and "cho", not words that fold to them', () => {
    expect(one('Vy ơi, ghi lại gửi hàng Hàn Quốc')).toMatchObject({ title: 'gửi hàng Hàn Quốc', when: '' });
    expect(one('Vy ơi, ghi lại chở anh Nam ra sân bay')).toMatchObject({ title: 'chở anh Nam ra sân bay', who: '', whoUserId: null });
    expect(one('Vy ơi, ghi lại mua chó cho anh Nam')).toMatchObject({ title: 'mua chó', who: 'anh Nam', whoUserId: 'u-nam' });
    expect(one('Vy ơi, ghi lại làm xong trúc bách thứ sáu')).toMatchObject({ when: '' });
  });

  it('does not read a long phrase after "trước" as a due clause', () => {
    expect(one('Vy ơi, ghi lại làm xong hợp đồng trước khi khách gửi lại bản chỉnh sửa cuối cùng')).toMatchObject({ when: '' });
  });

  it('scans past earlier non-date keywords to extract and strip a later due clause', () => {
    expect(one('Vy ơi, ghi lại kiểm tra hạn mức thẻ, hạn thứ Sáu')).toEqual({
      seconds: 10,
      title: 'kiểm tra hạn mức thẻ',
      who: '',
      whoUserId: null,
      when: 'thứ Sáu',
      whenDate: '2026-11-27',
    });
    expect(one('Vy ơi, ghi lại kiểm tra hạn mức thẻ hạn thứ Sáu')).toEqual({
      seconds: 10,
      title: 'kiểm tra hạn mức thẻ',
      who: '',
      whoUserId: null,
      when: 'thứ Sáu',
      whenDate: '2026-11-27',
    });
    expect(one('Vy ơi, ghi lại gửi bản nháp trước cho chị Lan hạn thứ Sáu')).toEqual({
      seconds: 10,
      title: 'gửi bản nháp trước',
      who: 'chị Lan',
      whoUserId: 'u-lan',
      when: 'thứ Sáu',
      whenDate: '2026-11-27',
    });
    expect(one('Vy, note send report by email for Lan by Friday')).toEqual({
      seconds: 10,
      title: 'send report by email',
      who: 'Lan',
      whoUserId: 'u-lan',
      when: 'Friday',
      whenDate: '2026-11-27',
    });
    expect(one('Vy ơi, ghi lại chuẩn bị sự kiện thứ Sáu, hạn tuần sau')).toMatchObject({
      title: 'chuẩn bị sự kiện thứ Sáu',
      when: 'tuần sau',
      whenDate: null,
    });
    expect(one('Vy ơi, ghi lại gia hạn gói 12 tháng, hạn thứ Sáu')).toEqual({
      seconds: 10,
      title: 'gia hạn gói 12 tháng',
      who: '',
      whoUserId: null,
      when: 'thứ Sáu',
      whenDate: '2026-11-27',
    });
    expect(one('Vy ơi, ghi lại trả trước 50%, hạn thứ Sáu')).toEqual({
      seconds: 10,
      title: 'trả trước 50%',
      who: '',
      whoUserId: null,
      when: 'thứ Sáu',
      whenDate: '2026-11-27',
    });
  });
});

describe('a cue with no title of its own', () => {
  it('takes the line before for "việc này", "cái này" or "this", and keeps the owner and the date', () => {
    const found = findVoiceCues(lines('Cần gửi báo giá bản cuối cho khách Á Châu', 'Vy ơi, ghi lại việc này cho anh Nam, hạn thứ Sáu'), PEOPLE, DAY);
    expect(found.cues).toEqual([{ seconds: 15, title: 'Cần gửi báo giá bản cuối cho khách Á Châu', who: 'anh Nam', whoUserId: 'u-nam', when: 'thứ Sáu', whenDate: '2026-11-27' }]);
    expect(findVoiceCues(lines('Update the pricing page', 'Vy, note this'), PEOPLE, DAY).cues[0]?.title).toBe('Update the pricing page');
    expect(findVoiceCues(lines('Gọi lại khách', 'Vy ơi, nhắc cái này nhé'), PEOPLE, DAY).cues[0]?.title).toBe('Gọi lại khách');
  });

  it('skips a cue with nothing to write down and nothing before it, and counts it', () => {
    expect(findVoiceCues(lines('Vy ơi, ghi lại việc này'), PEOPLE, DAY)).toEqual({ cues: [], empty: 1 });
    expect(findVoiceCues(lines('Vy ơi, ghi lại', 'Vy ơi, ghi lại việc này cho anh Nam'), PEOPLE, DAY)).toEqual({ cues: [], empty: 2 });
    expect(findVoiceCues(lines('Chào mọi người', 'Vy ơi, ghi lại gọi khách. Vy ơi, ghi lại việc này'), PEOPLE, DAY)).toEqual({
      cues: [{ seconds: 15, title: 'gọi khách', who: '', whoUserId: null, when: '', whenDate: null }],
      empty: 1,
    });
  });
});

describe('what the title may hold', () => {
  it('has no control or invisible character and no line break, and is cut to the title limit', () => {
    const cue = one('Vy ơi, ghi lại gửi‮ báo​ giá\u0000');
    expect(cue?.title).toBe('gửi báo giá');
    const long = one(`Vy ơi, ghi lại ${'rất dài '.repeat(100)}`);
    expect(Array.from(long?.title ?? '').length).toBeLessThanOrEqual(300);
  });

  it('works for a transcript with emoji and combining marks without losing its place', () => {
    const cue = one('😀 Vy ơi, ghi lại gửi báo giá 😀 cho anh Nam, hạn thứ Sáu.');
    expect(cue).toMatchObject({ title: 'gửi báo giá 😀', who: 'anh Nam', whoUserId: 'u-nam', when: 'thứ Sáu' });
    const decomposed = one('Vy ơi, ghi lại gửi báo giá cho anh Nam'.normalize('NFD'));
    expect(decomposed?.whoUserId).toBe('u-nam');
  });
});

describe('the cap', () => {
  it('reads at most as many cues as one click may draft', () => {
    const many = Array.from({ length: VOICE_CUES_MAX + 20 }, (_, i) => ({ seconds: i, text: `Vy ơi, ghi lại việc số ${i}` }));
    expect(findVoiceCues(many, PEOPLE, DAY).cues).toHaveLength(VOICE_CUES_MAX);

    const packedLine = Array.from({ length: VOICE_CUES_MAX + 5 }, (_, i) => `Vy ơi, ghi lại việc ${i}.`).join(' ');
    expect(findVoiceCues([{ seconds: 5, text: packedLine }], PEOPLE, DAY).cues).toHaveLength(VOICE_CUES_MAX);
  });
});

describe('Vietnamese NFD/NFC, invisible/surrogate hygiene, and length bounds (#10740)', () => {
  it('recognizes NFD and invisible-polluted prior cue lines so they are never copied as titles', () => {
    const nfdPriorCue = 'Vy ơi, ghi lại'.normalize('NFD');
    expect(findVoiceCues(lines(nfdPriorCue, 'Vy ơi, ghi lại việc này cho anh Nam'), PEOPLE, DAY)).toEqual({
      cues: [],
      empty: 2,
    });

    const dirtyPriorCue = 'V\u200by \u202eơi, ghi\u200d lại\ud800'.normalize('NFD');
    expect(findVoiceCues(lines(dirtyPriorCue, 'Vy ơi, ghi lại việc này'), PEOPLE, DAY)).toEqual({
      cues: [],
      empty: 2,
    });

    // A non-cue NFD prior line with invisible/bidi/surrogate chars is cleaned and composed to NFC.
    const dirtyNormalPrior = 'Gửi báo giá cho khách\u202e\u200b\ud800'.normalize('NFD');
    expect(findVoiceCues(lines(dirtyNormalPrior, 'Vy ơi, ghi lại việc này cho anh Nam'), PEOPLE, DAY)).toEqual({
      cues: [{ seconds: 15, title: 'Gửi báo giá cho khách', who: 'anh Nam', whoUserId: 'u-nam', when: '', whenDate: null }],
      empty: 0,
    });
  });

  it('strips lone surrogates, bidi, and zero-width chars before folding/matching while preserving UTF-16 index alignment', () => {
    const mixed =
      '😀\ud800 Vy\u200b o\u031bi, ghi la\u0323i gu\u031b\u0309i ba\u0301o gia\u0301 \u202e😀 cho anh\u200b Nam, ha\u0323n thu\u031b\u0301 Sa\u0301u.';
    expect(one(mixed)).toEqual({
      seconds: 10,
      title: 'gửi báo giá 😀',
      who: 'anh Nam',
      whoUserId: 'u-nam',
      when: 'thứ Sáu',
      whenDate: '2026-11-27',
    });

    const withControls = one('Vy ơi, ghi lại kiểm tra hợp đồng cho anh\t  \u2066Tuấn\udc00, hạn\n  \ufefftuần\u200b   sau');
    expect(withControls).toEqual({
      seconds: 10,
      title: 'kiểm tra hợp đồng',
      who: 'anh Tuấn',
      whoUserId: null,
      when: 'tuần sau',
      whenDate: null,
    });
  });

  it('bounds matched who (after cho and after nhắc) and fallback who/when to ITEM_TEXT_MAX without splitting surrogates', () => {
    const longGiven = 'N'.repeat(ITEM_TEXT_MAX + 50);
    const longPerson = { userId: 'u-long', name: `Nguyễn ${longGiven}` };

    const viaCho = one(`Vy ơi, ghi lại gửi báo giá cho anh ${longGiven}`, [longPerson]);
    expect(viaCho?.whoUserId).toBe('u-long');
    expect(viaCho?.who.length).toBeLessThanOrEqual(ITEM_TEXT_MAX);
    expect(viaCho?.who).toBe(`anh ${longGiven}`.slice(0, ITEM_TEXT_MAX));

    const viaRemind = one(`Vy ơi, nhắc anh ${longGiven} gửi báo giá`, [longPerson]);
    expect(viaRemind?.whoUserId).toBe('u-long');
    expect(viaRemind?.who.length).toBeLessThanOrEqual(ITEM_TEXT_MAX);
    expect(viaRemind?.who).toBe(`anh ${longGiven}`.slice(0, ITEM_TEXT_MAX));

    // Emoji-heavy fallback who never produces a trailing lone surrogate or exceeds ITEM_TEXT_MAX UTF-16 units.
    const emojiName = '😀'.repeat(ITEM_TEXT_MAX);
    const emojiCue = one(`Vy ơi, ghi lại gửi báo giá cho anh ${emojiName}`, []);
    expect(emojiCue?.who.length).toBeLessThanOrEqual(ITEM_TEXT_MAX);
    expect(emojiCue?.who.isWellFormed()).toBe(true);
  });
});

describe('finite int32 timestamp clamping (#10740)', () => {
  it('clamps NaN, Infinity, negative values, and values above int4 max safely to [0, 2_147_483_647]', () => {
    const input: CueLine[] = [
      { seconds: Number.NaN, text: 'Vy ơi, ghi lại việc NaN' },
      { seconds: Number.POSITIVE_INFINITY, text: 'Vy ơi, ghi lại việc PosInf' },
      { seconds: Number.NEGATIVE_INFINITY, text: 'Vy ơi, ghi lại việc NegInf' },
      { seconds: -42.5, text: 'Vy ơi, ghi lại việc âm' },
      { seconds: -0, text: 'Vy ơi, ghi lại việc âm không' },
      { seconds: 2_147_483_647, text: 'Vy ơi, ghi lại việc int4 max' },
      { seconds: 2_147_483_647.9, text: 'Vy ơi, ghi lại việc int4 max frac' },
      { seconds: 2_147_483_648, text: 'Vy ơi, ghi lại việc vượt int4' },
      { seconds: 1e15, text: 'Vy ơi, ghi lại việc quá lớn' },
    ];
    const found = findVoiceCues(input, PEOPLE, DAY);
    expect(found.cues.map((c) => c.seconds)).toEqual([
      0,
      0,
      0,
      0,
      0,
      2_147_483_647,
      2_147_483_647,
      2_147_483_647,
      2_147_483_647,
    ]);
    for (const cue of found.cues) {
      expect(Number.isSafeInteger(cue.seconds)).toBe(true);
      expect(Object.is(cue.seconds, -0)).toBe(false);
    }
  });
});

describe('voiceCueDraft command hardening (#10740)', () => {
  const ORG_ID = '00000000-0000-7000-8000-000000000001';
  const MEETING_ID = '00000000-0000-7000-8000-000000000002';
  const RECORDER_ID = '00000000-0000-7000-8000-000000000003';
  const READER_ID = '00000000-0000-7000-8000-000000000004';
  const NAM_ID = '00000000-0000-7000-8000-000000000005';

  interface MockMeetingRow {
    id: string;
    recorder_user_id: string;
    started_at: Date | string | null;
    text_day: string | null;
  }

  interface MockSegmentRow {
    id: string;
    start_text: string;
    text: string;
    stage: 'draft' | 'published';
  }

  interface MockState {
    meeting: MockMeetingRow | null;
    lockVisible?: boolean;
    segments: MockSegmentRow[];
    existingSeconds?: number[];
    keptCount?: number;
    attendees?: Array<{ user_id: string; display_name: string }>;
  }

  function createHarness(
    state: MockState,
    opts: {
      actorUserId?: string;
      actorType?: 'user' | 'system';
      now?: Date;
      onAfterLock?: () => void;
      onAfterDraftProbe?: () => void;
    } = {},
  ) {
    const queries: CompiledQuery[] = [];
    const audits: Array<Record<string, unknown>> = [];
    const segments = state.segments.map((s) => ({ ...s }));
    const meetingRef: { current: MockMeetingRow | null } = { current: state.meeting ? { ...state.meeting } : null };
    const actorUserId = opts.actorUserId ?? RECORDER_ID;

    const conn: DatabaseConnection = {
      executeQuery: async <R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> => {
        queries.push(compiledQuery);
        const lowered = compiledQuery.sql.toLowerCase();

        if (lowered.includes('from "ludy_meetings"."meeting"')) {
          const isLock = lowered.includes('for no key update');
          if (isLock) {
            const visible = state.lockVisible ?? (meetingRef.current !== null && meetingRef.current.recorder_user_id === actorUserId);
            if (!visible || !meetingRef.current) return { rows: [] as R[] };
            const lockedRow = { id: meetingRef.current.id };
            if (opts.onAfterLock) opts.onAfterLock();
            return { rows: [lockedRow] as R[] };
          }
          return { rows: (meetingRef.current ? [meetingRef.current] : []) as R[] };
        }

        if (lowered.includes('from "ludy_meetings"."transcript_segment"')) {
          const stageParam = compiledQuery.parameters.find((p): p is 'draft' | 'published' => p === 'draft' || p === 'published');
          const limitParam = compiledQuery.parameters.find((p): p is number => typeof p === 'number');
          let rows = stageParam ? segments.filter((s) => s.stage === stageParam) : segments;
          if (limitParam !== undefined) rows = rows.slice(0, limitParam);
          if (stageParam === 'draft' && limitParam === 1 && rows.length > 0 && opts.onAfterDraftProbe) {
            opts.onAfterDraftProbe();
          }
          return { rows: rows as R[] };
        }

        if (lowered.includes('from "ludy_meetings"."meeting_reader"')) {
          const attendees = state.attendees ?? [{ user_id: NAM_ID, display_name: 'Nguyễn Văn Nam' }];
          return { rows: attendees.map((a) => ({ user_id: a.user_id })) as R[] };
        }

        if (lowered.includes('ludy_kernel.member_profiles')) {
          const attendees = state.attendees ?? [{ user_id: NAM_ID, display_name: 'Nguyễn Văn Nam' }];
          return { rows: attendees as R[] };
        }

        if (lowered.includes('from "ludy_meetings"."action_item"')) {
          if (lowered.includes('count(*)')) {
            return { rows: [{ n: state.keptCount ?? state.existingSeconds?.length ?? 0 }] as R[] };
          }
          const existing = (state.existingSeconds ?? []).map((s) => ({ transcript_seconds: s }));
          const limitParam = compiledQuery.parameters.find((p): p is number => typeof p === 'number');
          return { rows: (limitParam !== undefined ? existing.slice(0, limitParam) : existing) as R[] };
        }

        if (lowered.includes('insert into "ludy_meetings"."action_item"')) {
          return { rows: [] as R[] };
        }

        return { rows: [] as R[] };
      },
      streamQuery: (() => {
        throw new Error('streamQuery not implemented');
      }) as DatabaseConnection['streamQuery'],
    };

    const baseDriver = new DummyDriver();
    const driver: Driver = {
      ...baseDriver,
      init: async () => undefined,
      acquireConnection: async () => conn,
      beginTransaction: async () => undefined,
      commitTransaction: async () => undefined,
      rollbackTransaction: async () => undefined,
      releaseConnection: async () => undefined,
      destroy: async () => undefined,
    };

    const db = new Kysely<Database>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createIntrospector: (k) => new PostgresIntrospector(k),
        createQueryCompiler: () => new PostgresQueryCompiler(),
        createDriver: () => driver,
      },
    });

    const actor =
      opts.actorType === 'system'
        ? { type: 'system' as const }
        : { type: 'user' as const, userId: actorUserId, aal: 'aal1' as const };

    const baseCtx: Record<string, unknown> = {
      orgId: ORG_ID,
      actor,
      trx: db as unknown as Transaction<Database>,
      audit: (detail: Record<string, unknown>) => audits.push(detail),
    };
    if ('now' in opts) baseCtx.now = opts.now;
    else baseCtx.now = new Date('2026-11-25T03:00:00.000Z');

    return {
      queries,
      audits,
      segments,
      meetingRef,
      trx: db as unknown as Transaction<Database>,
      cmdCtx: baseCtx as unknown as CommandContext,
    };
  }

  it('resolveNow and clockNow honor valid ctx.now and fall back for undefined, invalid, or out-of-range dates', () => {
    const fixed = new Date('2026-11-25T03:00:00.000Z');
    const h = createHarness({ meeting: null, segments: [] }, { now: fixed });
    expect(resolveNow(fixed)).toBe(fixed);
    expect(clockNow({ trx: h.trx, orgId: ORG_ID, now: fixed })).toBe(fixed);

    const before = Date.now();
    const fallbacks = [
      resolveNow(undefined),
      resolveNow(new Date('invalid')),
      resolveNow(new Date('0000-12-31T23:59:59.999Z')),
      resolveNow(new Date('9999-12-31T17:00:00.000Z')),
      clockNow({ trx: h.trx, orgId: ORG_ID, now: new Date('invalid') }),
    ];
    const after = Date.now();
    for (const d of fallbacks) {
      expect(d.getTime()).toBeGreaterThanOrEqual(before);
      expect(d.getTime()).toBeLessThanOrEqual(after);
    }
  });

  it('checks retention against ctx.now after FOR NO KEY UPDATE and distinguishes 403 vs 404 when lock returns 0 rows', async () => {
    const segs: MockSegmentRow[] = [
      { id: '00000000-0000-7000-8000-000000001001', start_text: '10', text: 'Vy ơi, ghi lại gọi khách', stage: 'draft' },
    ];

    // 1 ms before Vietnam midnight of text_retention_date (2026-12-25): allowed.
    const beforeMidnight = createHarness(
      { meeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, started_at: new Date('2026-11-25T03:00:00Z'), text_day: '2026-12-25' }, segments: segs },
      { now: new Date('2026-12-24T16:59:59.999Z') },
    );
    expect(await voiceCueDraft.handler(beforeMidnight.cmdCtx, { meetingId: MEETING_ID })).toMatchObject({ found: 1, created: 1 });
    expect(beforeMidnight.queries[0]?.sql.toLowerCase()).toContain('for no key update');
    for (const q of beforeMidnight.queries) expect(q.sql.toLowerCase()).not.toContain('for share');

    // Exactly Vietnam midnight of text_retention_date: 404 MEETING_NOT_FOUND.
    const atMidnight = createHarness(
      { meeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, started_at: new Date('2026-11-25T03:00:00Z'), text_day: '2026-12-25' }, segments: segs },
      { now: new Date('2026-12-24T17:00:00.000Z') },
    );
    await expect(voiceCueDraft.handler(atMidnight.cmdCtx, { meetingId: MEETING_ID })).rejects.toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });

    // Post-lock retention expiry (retention date expires after lock acquired): 404 MEETING_NOT_FOUND.
    let expiredRef: { current: MockMeetingRow | null } | null = null;
    const postLockExpired = createHarness(
      { meeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, started_at: new Date('2026-11-25T03:00:00Z'), text_day: '2026-12-30' }, segments: segs },
      {
        now: new Date('2026-12-24T17:00:00.000Z'),
        onAfterLock: () => {
          if (expiredRef?.current) expiredRef.current.text_day = '2026-12-25';
        },
      },
    );
    expiredRef = postLockExpired.meetingRef;
    await expect(voiceCueDraft.handler(postLockExpired.cmdCtx, { meetingId: MEETING_ID })).rejects.toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });

    // Recorder-only lock returns 0 rows under meeting_update RLS -> unlocked re-read distinguishes 403 (readable unexpired non-recorder) from 404 (expired or missing).
    const nonRecorderReadable = createHarness(
      { meeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, started_at: null, text_day: '2026-12-30' }, lockVisible: false, segments: segs },
      { actorUserId: READER_ID, now: new Date('2026-11-25T03:00:00Z') },
    );
    await expect(voiceCueDraft.handler(nonRecorderReadable.cmdCtx, { meetingId: MEETING_ID })).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    const nonRecorderExpired = createHarness(
      { meeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, started_at: null, text_day: '2026-11-25' }, lockVisible: false, segments: segs },
      { actorUserId: READER_ID, now: new Date('2026-11-25T03:00:00Z') },
    );
    await expect(voiceCueDraft.handler(nonRecorderExpired.cmdCtx, { meetingId: MEETING_ID })).rejects.toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });
  });

  it('uses ctx.now when started_at is null or invalid, reads one bounded stage with fallback, bounds have query, and batch-inserts all cues in one query', async () => {
    const segs: MockSegmentRow[] = [
      { id: '00000000-0000-7000-8000-000000001001', start_text: '10', text: 'Vy ơi, ghi lại việc một cho anh Nam, hạn thứ Sáu', stage: 'draft' },
      { id: '00000000-0000-7000-8000-000000001002', start_text: '20', text: 'Vy ơi, ghi lại việc hai, hạn ngày mai', stage: 'draft' },
      { id: '00000000-0000-7000-8000-000000001003', start_text: '9999999999', text: 'Vy ơi, ghi lại việc ba quá giờ', stage: 'draft' },
      { id: '00000000-0000-7000-8000-000000001004', start_text: '30', text: 'Vy ơi, ghi lại việc cũ đã công bố', stage: 'published' },
    ];
    // ctx.now is Wednesday 2026-11-25 Vietnam time while started_at is null -> "thứ Sáu" = 2026-11-27, "ngày mai" = 2026-11-26.
    const h = createHarness(
      { meeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, started_at: null, text_day: '2027-01-01' }, segments: segs },
      { now: new Date('2026-11-25T03:00:00.000Z') },
    );
    const res = await voiceCueDraft.handler(h.cmdCtx, { meetingId: MEETING_ID });
    expect(res).toEqual({ meetingId: MEETING_ID, found: 3, created: 3, duplicate: 0, empty: 0, full: 0 });

    // Single-stage readingStage probe (LIMIT 1) + single bounded draft read (LIMIT 10_000) ordered by numeric table column.
    const segQueries = h.queries.filter((q) => q.sql.toLowerCase().includes('from "ludy_meetings"."transcript_segment"'));
    expect(segQueries).toHaveLength(2);
    expect(segQueries[0]?.parameters).toContain('draft');
    expect(segQueries[0]?.parameters).toContain(1);
    expect(segQueries[1]?.sql.toLowerCase()).toContain('as "start_text"');
    expect(segQueries[1]?.sql.toLowerCase()).toContain('order by "s"."start_seconds", "s"."id"');
    expect(segQueries[1]?.parameters).toContain('draft');
    expect(segQueries[1]?.parameters).toContain(VOICE_CUE_SEGMENTS_MAX);

    // Existing asked_aloud query is bounded to ITEMS_PER_MEETING_MAX.
    const haveQuery = h.queries.find((q) => q.sql.toLowerCase().includes('select "transcript_seconds" from "ludy_meetings"."action_item"'));
    expect(haveQuery?.sql.toLowerCase()).toContain('limit $');
    expect(haveQuery?.parameters).toContain(ITEMS_PER_MEETING_MAX);

    // All 3 cues inserted in ONE single multi-row SQL INSERT statement, with ctx.now dates and clamped seconds.
    const insertQueries = h.queries.filter((q) => q.sql.toLowerCase().includes('insert into "ludy_meetings"."action_item"'));
    expect(insertQueries).toHaveLength(1);
    expect(insertQueries[0]?.parameters).toContain('2026-11-27');
    expect(insertQueries[0]?.parameters).toContain('2026-11-26');
    expect(insertQueries[0]?.parameters).toContain(86_400);
    expect(insertQueries[0]?.parameters).not.toContain('việc cũ đã công bố');

    // Draft-to-published fallback when draft disappears between readingStage() and segment read.
    const fallbackSegs: MockSegmentRow[] = [
      { id: '00000000-0000-7000-8000-000000002001', start_text: '15', text: 'Vy ơi, ghi lại việc đã chuyển sang công bố', stage: 'draft' },
    ];
    let fbRef: { segments: MockSegmentRow[] } | null = null;
    const fb = createHarness(
      { meeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, started_at: new Date('invalid'), text_day: '2027-01-01' }, segments: fallbackSegs },
      {
        now: new Date('2026-11-25T03:00:00.000Z'),
        onAfterDraftProbe: () => {
          if (fbRef) {
            for (const row of fbRef.segments) row.stage = 'published';
          }
        },
      },
    );
    fbRef = fb;
    expect(await voiceCueDraft.handler(fb.cmdCtx, { meetingId: MEETING_ID })).toMatchObject({ found: 1, created: 1 });
    const fbSegQueries = fb.queries.filter((q) => q.sql.toLowerCase().includes('from "ludy_meetings"."transcript_segment"'));
    expect(fbSegQueries).toHaveLength(3);
    expect(fbSegQueries[1]?.parameters).toContain('draft');
    expect(fbSegQueries[2]?.parameters).toContain('published');
  });

  it('rejects non-user actors with 403 FORBIDDEN without hitting the database', async () => {
    const h = createHarness({ meeting: null, segments: [] }, { actorType: 'system' });
    await expect(voiceCueDraft.handler(h.cmdCtx, { meetingId: MEETING_ID })).rejects.toBeInstanceOf(DomainError);
    await expect(voiceCueDraft.handler(h.cmdCtx, { meetingId: MEETING_ID })).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    expect(h.queries).toHaveLength(0);
  });
});
