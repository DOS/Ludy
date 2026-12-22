// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for #11481: Unicode/NFC hygiene, strict Gregorian dates, finite max/late bounds,
// defensive runtime/callback guards, non-aliased empty reminder drafts, and boundedLine invisible-only rejection.
import { describe, expect, it } from 'vitest';
import {
  MEETING_REMINDER_DRAFT_MAX,
  MEETING_ZALO_DRAFT_MAX,
  REMINDER_CLOSING_MAX,
  REMINDER_GREETING_MAX,
  buildMeetingReminderDraft,
  buildMeetingZaloDraft,
  hasNamePlaceholder,
  reminderLateOf,
  zReminderOverdueItem,
  zReminderOverdueItems,
  zReminderWording,
  type MeetingReminderInput,
  type MeetingZaloInput,
} from '../src/index.ts';

const zaloLabels = {
  heading: (title: string) => `Biên bản cuộc họp "${title}"`,
  summary: 'Tóm tắt:',
  decisions: 'Quyết định:',
  items: 'Việc cần làm:',
  due: (date: string) => `(hạn ${date})`,
};

const zaloBase: MeetingZaloInput = {
  title: 'Họp với anh Nam',
  summary: 'Hai bên thống nhất giá.',
  includeSummary: false,
  decisions: ['Chốt giá 10 triệu'],
  tickedDecisions: [0],
  items: [{ title: 'Gửi báo giá', whenDate: '2026-12-31' }],
  tickedItems: [0],
  labels: zaloLabels,
};

const reminderLabels = {
  greeting: 'Chào anh/chị,',
  line: (title: string, due: string) => `Bên em xin nhắc việc "${title}", hạn ${due}, vẫn chưa xong.`,
  closing: 'Anh/chị cho bên em biết khi nào xong nhé.',
};

const reminderBase: MeetingReminderInput = {
  title: 'Gửi báo giá đợt hai',
  dueOn: '2026-12-01',
  labels: reminderLabels,
};

const VALID_ID = '0197a3c0-1111-7000-8000-000000000001';

describe('meeting-zalo-draft hardening (#11481)', () => {
  it('strips zero-width, BiDi, lone surrogates, Unicode Tags, fillers, and U+FFFD before NFC without splitting Vietnamese words', () => {
    const nfdWithZeroWidth = 'ba\u200B\u0309n';
    const tagPayload = String.fromCodePoint(0xe0001, 0xe0041, 0xe007f);
    const dirtySummary = [
      `Đoạn 1: ${nfdWithZeroWidth} hợp\u202Eđồng\u034F\u115F\u1160\u180E\u2800\u3164\uFFA0\uFFF9\uFFFA\uFFFB\uFFFD${tagPayload}`,
      '',
      '',
      '',
      `Đoạn 2: ba\uD800\u0309n\uDC00 tin\u0007 {tên} 100\u200B000`,
    ].join('\r\n');

    const draft = buildMeetingZaloDraft({
      ...zaloBase,
      title: `Họp ${nfdWithZeroWidth}\u200D\u2066khách\uD800${tagPayload}\u2800`,
      summary: dirtySummary,
      includeSummary: true,
      decisions: [`Chốt ${nfdWithZeroWidth} giá\u200B10\u00AD000\uFEFF\uFFFD`],
      tickedDecisions: [0],
      tickedItems: [],
    });

    expect(draft.hasLines).toBe(true);
    expect(draft.text).toContain('Biên bản cuộc họp "Họp bảnkhách"');
    expect(draft.text).toContain('Đoạn 1: bản hợpđồng\n\nĐoạn 2: bản tin tên 100000');
    expect(draft.text).toContain('- Chốt bản giá10000');
    expect(draft.text).toBe(draft.text.normalize('NFC'));
    expect(draft.length).toBe(draft.text.length);
    expect(hasNamePlaceholder(draft.text)).toBe(false);
    for (const forbidden of ['\u200B', '\u200D', '\u202E', '\u2066', '\u034F', '\u2800', '\u3164', '\uFFA0', '\uFFFD', '\uD800', '\uDC00', '\u0007', '{', '}']) {
      expect(draft.text.includes(forbidden), JSON.stringify(forbidden)).toBe(false);
    }
  });

  it('omits invisible-only summaries, decisions, and item titles', () => {
    const invisible = '\u200B\u2800\u3164\uFEFF\uD800\uFFFD\r\n\u0007{}';
    const draft = buildMeetingZaloDraft({
      ...zaloBase,
      summary: invisible,
      includeSummary: true,
      decisions: [invisible],
      tickedDecisions: [0],
      items: [{ title: invisible, whenDate: '2026-12-31' }],
      tickedItems: [0],
    });
    expect(draft).toEqual({ text: '', hasLines: false, length: 0, fits: true });
  });

  it('validates real Gregorian calendar dates and omits impossible or pre-100 dates', () => {
    const draft = buildMeetingZaloDraft({
      ...zaloBase,
      tickedDecisions: [],
      items: [
        { title: 'Leap ok', whenDate: '2024-02-29' },
        { title: 'Century leap ok', whenDate: '2000-02-29' },
        { title: 'Feb 31', whenDate: '2026-02-31' },
        { title: 'Non-leap Feb 29', whenDate: '2026-02-29' },
        { title: 'Century non-leap', whenDate: '2100-02-29' },
        { title: 'Month 13', whenDate: '2026-13-99' },
        { title: 'Pre-100', whenDate: '0050-01-01' },
      ],
      tickedItems: [0, 1, 2, 3, 4, 5, 6],
    });
    expect(draft.text).toContain('- Leap ok (hạn 29/02/2024)');
    expect(draft.text).toContain('- Century leap ok (hạn 29/02/2000)');
    expect(draft.text).toContain('- Feb 31\n');
    expect(draft.text).toContain('- Non-leap Feb 29\n');
    expect(draft.text).toContain('- Century non-leap\n');
    expect(draft.text).toContain('- Month 13\n');
    expect(draft.text).toMatch(/- Pre-100$/u);
  });

  it('falls back to MEETING_ZALO_DRAFT_MAX for non-finite or non-positive max and floors finite positives', () => {
    const overDefault = 'a'.repeat(MEETING_ZALO_DRAFT_MAX + 50);
    for (const badMax of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0, -10, 0.5]) {
      expect(buildMeetingZaloDraft({ ...zaloBase, max: badMax }).fits, String(badMax)).toBe(true);
      expect(
        buildMeetingZaloDraft({ ...zaloBase, decisions: [overDefault], tickedDecisions: [0], tickedItems: [], max: badMax }).fits,
        `over ${String(badMax)}`,
      ).toBe(false);
    }

    const shortDraft = buildMeetingZaloDraft({ ...zaloBase, tickedItems: [] });
    expect(buildMeetingZaloDraft({ ...zaloBase, tickedItems: [], max: shortDraft.length + 0.9 }).fits).toBe(true);
    expect(buildMeetingZaloDraft({ ...zaloBase, tickedItems: [], max: shortDraft.length - 0.1 }).fits).toBe(false);
  });

  it('fails closed cleanly on malformed inputs, non-array lists, non-string entries, and throwing or non-string callbacks', () => {
    for (const bad of [null, undefined, 'bad', 42, { ...zaloBase, labels: null }, { ...zaloBase, labels: 'bad' }]) {
      expect(buildMeetingZaloDraft(bad as unknown as MeetingZaloInput)).toEqual({ text: '', hasLines: false, length: 0, fits: true });
    }

    const nonArrayDraft = buildMeetingZaloDraft({
      ...zaloBase,
      title: 123 as unknown as string,
      summary: 456 as unknown as string,
      includeSummary: true,
      decisions: 'not-array' as unknown as string[],
      tickedDecisions: 'not-array' as unknown as number[],
      items: 'not-array' as unknown as MeetingZaloInput['items'],
      tickedItems: 'not-array' as unknown as number[],
    });
    expect(nonArrayDraft).toEqual({ text: '', hasLines: false, length: 0, fits: true });

    const mixedEntries = buildMeetingZaloDraft({
      ...zaloBase,
      decisions: [null as unknown as string, 99 as unknown as string, 'Hợp lệ'],
      tickedDecisions: [0, 1, 2],
      items: [null as unknown as MeetingZaloInput['items'][number], { title: 123 as unknown as string, whenDate: '2026-12-31' }, { title: 'Việc thật', whenDate: 99 as unknown as string }],
      tickedItems: [0, 1, 2],
    });
    expect(mixedEntries.hasLines).toBe(true);
    expect(mixedEntries.text).toContain('- Hợp lệ');
    expect(mixedEntries.text).toContain('- Việc thật');

    expect(
      buildMeetingZaloDraft({
        ...zaloBase,
        labels: {
          ...zaloLabels,
          heading: () => {
            throw new Error('heading boom');
          },
        },
      }),
    ).toEqual({ text: '', hasLines: false, length: 0, fits: true });

    expect(
      buildMeetingZaloDraft({
        ...zaloBase,
        labels: {
          ...zaloLabels,
          heading: (() => 123) as unknown as MeetingZaloInput['labels']['heading'],
        },
      }),
    ).toEqual({ text: '', hasLines: false, length: 0, fits: true });

    expect(
      buildMeetingZaloDraft({
        ...zaloBase,
        labels: {
          ...zaloLabels,
          due: () => {
            throw new Error('due boom');
          },
        },
      }),
    ).toEqual({ text: '', hasLines: false, length: 0, fits: true });

    expect(
      buildMeetingZaloDraft({
        ...zaloBase,
        labels: {
          ...zaloLabels,
          due: (() => null) as unknown as MeetingZaloInput['labels']['due'],
        },
      }),
    ).toEqual({ text: '', hasLines: false, length: 0, fits: true });
  });
});

describe('meeting-reminder hardening (#11481)', () => {
  it('strips zero-width, BiDi, lone surrogates, Unicode Tags, fillers, and U+FFFD before NFC in title and labels', () => {
    const nfdWithZeroWidth = 'ba\u200B\u0309n';
    const tagPayload = String.fromCodePoint(0xe0001, 0xe0050, 0xe007f);
    const draft = buildMeetingReminderDraft({
      title: `Gửi ${nfdWithZeroWidth}\u202E\u034F\u2800\u3164\uFFA0\uFFFD\uD800${tagPayload} báo\u200Bgiá`,
      dueOn: '2024-02-29',
      labels: {
        greeting: `Chào\u200B ${nfdWithZeroWidth}\uFFFD`,
        line: (title, due) => `Nhắc "${title}" hạn ${due}`,
        closing: `Cảm ơn\u2800\uFEFF\uDC00`,
      },
    });
    expect(draft.ok).toBe(true);
    expect(draft.text).toBe('Chào bản\n\nNhắc "Gửi bản báogiá" hạn 29/02/2024\n\nCảm ơn');
    expect(draft.text).toBe(draft.text.normalize('NFC'));
    expect(draft.length).toBe(draft.text.length);
  });

  it('rejects impossible calendar dates in both buildMeetingReminderDraft and zReminderOverdueItem, and rejects pre-100 dates in drafts', () => {
    for (const badDate of ['2026-02-31', '2026-02-29', '2100-02-29', '2026-04-31', '2026-13-99', '2026-00-10', '0000-01-01']) {
      expect(buildMeetingReminderDraft({ ...reminderBase, dueOn: badDate }), badDate).toEqual({ text: '', ok: false, length: 0, fits: true });
      expect(zReminderOverdueItem.safeParse({ itemId: VALID_ID, title: 'Gửi báo giá', dueOn: badDate }).success, badDate).toBe(false);
      expect(zReminderOverdueItems.safeParse({ meetingId: VALID_ID, items: [{ itemId: VALID_ID, title: 'Gửi báo giá', dueOn: badDate }] }).success, badDate).toBe(false);
    }

    // Pre-100 dates (0001..0099) are rejected by the customer-facing draft builder while zReminderOverdueItem accepts
    // valid isCalendarDate strings so modules/meetings reminder reads never fail an entire meeting on a stored z.iso.date() typo.
    for (const pre100Date of ['0001-01-01', '0050-01-01', '0099-12-31']) {
      expect(buildMeetingReminderDraft({ ...reminderBase, dueOn: pre100Date }), pre100Date).toEqual({ text: '', ok: false, length: 0, fits: true });
      expect(zReminderOverdueItem.safeParse({ itemId: VALID_ID, title: 'Gửi báo giá', dueOn: pre100Date }).success, pre100Date).toBe(true);
    }

    for (const goodDate of ['2024-02-29', '2000-02-29', '0100-01-01', '2026-12-31']) {
      expect(buildMeetingReminderDraft({ ...reminderBase, dueOn: goodDate }).ok, goodDate).toBe(true);
      expect(zReminderOverdueItem.safeParse({ itemId: VALID_ID, title: 'Gửi báo giá', dueOn: goodDate }).success, goodDate).toBe(true);
    }
  });

  it('falls back to MEETING_REMINDER_DRAFT_MAX for non-finite or non-positive max and floors finite positives', () => {
    const overDefault = 'x'.repeat(MEETING_REMINDER_DRAFT_MAX + 50);
    for (const badMax of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0, -10, 0.5]) {
      expect(buildMeetingReminderDraft({ ...reminderBase, max: badMax }).fits, String(badMax)).toBe(true);
      expect(buildMeetingReminderDraft({ ...reminderBase, title: overDefault, max: badMax }).fits, `over ${String(badMax)}`).toBe(false);
    }

    const baseDraft = buildMeetingReminderDraft(reminderBase);
    expect(buildMeetingReminderDraft({ ...reminderBase, max: baseDraft.length + 0.9 }).fits).toBe(true);
    expect(buildMeetingReminderDraft({ ...reminderBase, max: baseDraft.length - 0.1 }).fits).toBe(false);
  });

  it('guards reminderLateOf against NaN, Infinity, negative, and non-number inputs', () => {
    expect(reminderLateOf(Number.NaN)).toBe('days');
    expect(reminderLateOf(Number.POSITIVE_INFINITY)).toBe('days');
    expect(reminderLateOf(Number.NEGATIVE_INFINITY)).toBe('days');
    expect(reminderLateOf(-5)).toBe('days');
    expect(reminderLateOf(undefined as unknown as number)).toBe('days');
    expect(reminderLateOf(3)).toBe('days');
    expect(reminderLateOf(4)).toBe('week');
    expect(reminderLateOf(10)).toBe('week');
    expect(reminderLateOf(11)).toBe('weeks');
  });

  it('fails closed cleanly on malformed input or throwing callbacks and returns fresh non-aliased empty objects', () => {
    for (const bad of [null, undefined, 'bad', 42, { ...reminderBase, labels: null }, { ...reminderBase, title: 123 }, { ...reminderBase, dueOn: 123 }]) {
      expect(buildMeetingReminderDraft(bad as unknown as MeetingReminderInput)).toEqual({ text: '', ok: false, length: 0, fits: true });
    }

    expect(
      buildMeetingReminderDraft({
        ...reminderBase,
        labels: {
          ...reminderLabels,
          line: () => {
            throw new Error('line boom');
          },
        },
      }),
    ).toEqual({ text: '', ok: false, length: 0, fits: true });

    expect(
      buildMeetingReminderDraft({
        ...reminderBase,
        labels: {
          ...reminderLabels,
          line: (() => 123) as unknown as MeetingReminderInput['labels']['line'],
        },
      }),
    ).toEqual({ text: '', ok: false, length: 0, fits: true });

    const firstEmpty = buildMeetingReminderDraft({ ...reminderBase, title: '' });
    const secondEmpty = buildMeetingReminderDraft({ ...reminderBase, title: '' });
    expect(firstEmpty).not.toBe(secondEmpty);
    firstEmpty.text = 'mutated';
    firstEmpty.ok = true;
    expect(buildMeetingReminderDraft({ ...reminderBase, title: '' })).toEqual({ text: '', ok: false, length: 0, fits: true });
  });

  it('rejects invisible-only greetings/closings in zReminderWording while keeping astral code-point bounds intact', () => {
    for (const blank of [' ', '\t\r\n', '\u200B', '\u2800', '\u3164', '\u034F\uFEFF', '\uD800', String.fromCodePoint(0xe0041), '\uFFFD', '{}']) {
      expect(zReminderWording.safeParse({ ai: 'used', words: { greeting: blank, closing: 'Cảm ơn anh/chị.' } }).success, `greeting ${JSON.stringify(blank)}`).toBe(false);
      expect(zReminderWording.safeParse({ ai: 'used', words: { greeting: 'Chào anh/chị.', closing: blank } }).success, `closing ${JSON.stringify(blank)}`).toBe(false);
    }

    expect(zReminderWording.safeParse({ ai: 'used', words: { greeting: '𠀀'.repeat(REMINDER_GREETING_MAX), closing: '𠀀'.repeat(REMINDER_CLOSING_MAX) } }).success).toBe(true);
    expect(zReminderWording.safeParse({ ai: 'used', words: { greeting: '𠀀'.repeat(REMINDER_GREETING_MAX + 1), closing: 'ok' } }).success).toBe(false);
    expect(zReminderWording.safeParse({ ai: 'used', words: { greeting: 'ok', closing: '𠀀'.repeat(REMINDER_CLOSING_MAX + 1) } }).success).toBe(false);
  });
});
