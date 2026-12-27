// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for hardening the formal minutes / chat recap / follow-up email plain-text helpers (#11342):
// invisible-character contact-detail bypasses, NFC-safe truncation and counting, honest Copy availability,
// empty time headers, attendee dedupe, a throwing section-title lookup, and malformed runtime payloads.
import { describe, expect, it } from 'vitest';
import type { ActionItemView, MeetingResults } from '@ludy/kernel-contract';
import type { MinutesModel } from '../src/lib/minutes.ts';
import {
  canCopyFormalMinutes,
  countLinesAndChars,
  cutCodePoints,
  formatConciseChatRecapPlainText,
  formatFollowupEmailPlainText,
  formatFormalMinutesPlainText,
} from '../src/lib/meeting-minutes-workbench.ts';

const result = (
  stage: 'draft' | 'published',
  summary: string,
  decisions: string[] = [],
  tainted = false,
): NonNullable<MeetingResults['published']> => ({
  id: `00000000-0000-4000-8000-00000001134${stage === 'draft' ? '1' : '2'}`,
  feature: 'manual',
  stage,
  summary,
  decisions,
  tainted,
});

const item = (over: Partial<ActionItemView> = {}): ActionItemView => ({
  id: '00000000-0000-4000-8000-000000011343',
  stage: 'published',
  status: 'suggested',
  title: 'Gửi báo giá',
  who: 'Lan',
  whoUserId: null,
  when: '',
  whenDate: null,
  transcriptSeconds: null,
  flags: [],
  tainted: false,
  taskId: null,
  positions: [],
  clean: true,
  suggestion: null,
  ...over,
});

const model = (over: Partial<MinutesModel> = {}): MinutesModel => ({
  published: true,
  newerDraft: false,
  from: { time: '09:00', day: '18', month: '12', year: '2026' },
  to: null,
  recorder: 'Anh Nam',
  attendees: ['Anh Nam'],
  sections: [{ key: null, title: null, text: 'Nội dung hợp lệ.' }],
  conclusions: [],
  actions: [],
  ...over,
});

describe('meeting-minutes-workbench hardening (#11342)', () => {
  it('drops a summary whose phone or email is split by invisible characters', () => {
    const phone = '0​9‌0‍1⁠234﻿5­67';
    const email = 'lan⁣@᠎example͏.com';
    for (const summary of [`Gọi ${phone}`, `Gửi ${email}`, `Tag \u{E0030}${phone}`]) {
      expect(
        formatConciseChatRecapPlainText({ title: 'Họp', published: true, summary, decisions: [], items: [] }),
      ).toBe('');
    }
    // An invisible-only summary collapses to nothing.
    expect(
      formatConciseChatRecapPlainText({
        title: 'Họp',
        published: true,
        summary: '​ㅤ⠀ﾠᅟ',
        decisions: [],
        items: [],
      }),
    ).toBe('');
    // A clean summary still goes through, without the fillers.
    expect(
      formatConciseChatRecapPlainText({
        title: 'Họp',
        published: true,
        summary: 'Chốt​ phạm vi',
        decisions: [],
        items: [],
      }),
    ).toBe('Họp\n• Chốt phạm vi');
  });

  it('keeps a zero-width joiner inside an emoji sequence only', () => {
    // Test workbench stripUnsafeChars directly via formal minutes and chat-recap summary fallback
    // (chatRecapLines decisions/items now pass through contract hermesLine per #11687, which strips all ZWJs).
    const text = formatFormalMinutesPlainText({
      company: 'Ánh Dương',
      title: 'Họp',
      model: model({ conclusions: ['Đội 👨‍👩‍👧 a‍b'] }),
    });
    expect(text).toContain('👨‍👩‍👧');
    expect(text).toContain('ab');
    expect(text).not.toContain('a\u200db');

    const tails = formatConciseChatRecapPlainText({
      title: 'Họp',
      published: true,
      summary: '\u{1F469}\u{1F3FD}‍\u{1F4BB} và \u{1F469}‍❤️‍\u{1F468}',
      decisions: [],
      items: [],
    });
    expect(tails).toContain('\u{1F469}\u{1F3FD}‍\u{1F4BB}');
    expect(tails).toContain('\u{1F469}‍❤️‍\u{1F468}');
  });

  it('cuts and counts Vietnamese NFD text as NFC and tolerates non-strings', () => {
    const nfd = 'Thống nhất'.normalize('NFD');
    expect(cutCodePoints(nfd, 10)).toBe('Thống nhất');
    expect(cutCodePoints(nfd, 6)).toBe('Thống…');
    expect(cutCodePoints(nfd, 6).normalize('NFC')).toBe(cutCodePoints(nfd, 6));
    expect(cutCodePoints(null as unknown as string, 5)).toBe('');
    expect(cutCodePoints(42 as unknown as string, 5)).toBe('');
    expect(countLinesAndChars(nfd)).toEqual({ lines: 1, chars: 10 });
    expect(countLinesAndChars(undefined as unknown as string)).toEqual({ lines: 0, chars: 0 });
  });

  it('offers Copy only when the minutes text would not be empty', () => {
    // Published with a blank summary and no decisions or items: nothing to copy.
    expect(canCopyFormalMinutes({ isRecorder: false, published: result('published', '  ​ '), draft: null, items: [] })).toBe(false);
    expect(canCopyFormalMinutes({ isRecorder: true, published: result('published', '-'), draft: null, items: [] })).toBe(false);
    // Published decisions or a titled published item count.
    expect(canCopyFormalMinutes({ isRecorder: false, published: result('published', '', ['Chốt']), draft: null, items: [] })).toBe(true);
    expect(canCopyFormalMinutes({ isRecorder: false, published: null, draft: null, items: [item()] })).toBe(true);
    // A dismissed published item stays in the minutes (#9022), so it still counts.
    expect(
      canCopyFormalMinutes({ isRecorder: false, published: null, draft: null, items: [item({ status: 'dismissed' })] }),
    ).toBe(true);
    // A published item with no visible title is not minutes.
    expect(canCopyFormalMinutes({ isRecorder: false, published: null, draft: null, items: [item({ title: '​' })] })).toBe(false);
    // A recorder's blank draft is not copyable; a draft with a visible item is.
    expect(canCopyFormalMinutes({ isRecorder: true, published: null, draft: result('draft', ' '), items: [] })).toBe(false);
    expect(
      canCopyFormalMinutes({ isRecorder: true, published: null, draft: null, items: [item({ stage: 'draft', title: ' ' })] }),
    ).toBe(false);
    expect(canCopyFormalMinutes({ isRecorder: true, published: null, draft: null, items: [item({ stage: 'draft' })] })).toBe(true);
    // Malformed input fails closed.
    expect(canCopyFormalMinutes(null as never)).toBe(false);
    expect(canCopyFormalMinutes({ isRecorder: true, published: null, draft: null, items: null as never })).toBe(false);
  });

  it('omits an incomplete time line, dedupes attendees and survives a throwing section title lookup', () => {
    const noDate = formatFormalMinutesPlainText({
      company: 'Ánh Dương',
      title: 'Họp',
      model: model({ from: { time: '', day: '', month: '', year: '' } }),
    });
    expect(noDate).not.toContain('Thời gian');
    expect(noDate).not.toContain('ngày  tháng');
    expect(noDate).toContain('Nội dung hợp lệ.');

    const nfdNam = 'Anh Nam'.normalize('NFD');
    const lanNfd = 'Chị Lan'.normalize('NFD');
    const deduped = formatFormalMinutesPlainText({
      company: 'Ánh Dương',
      title: 'Họp',
      model: model({ attendees: ['Anh Nam', 'anh nam', 'Chị Lan', lanNfd, 'CHỊ LAN', nfdNam] }),
    });
    expect(deduped).toContain('Thành phần tham dự: Anh Nam (Người ghi biên bản), Chị Lan\n');

    const keyed = formatFormalMinutesPlainText({
      company: 'Ánh Dương',
      title: 'Họp',
      model: model({ sections: [{ key: 'agenda', title: null, text: 'Nội dung theo mục.' }] }),
      sectionTitleOf: () => {
        throw new Error('missing label');
      },
    });
    expect(keyed).toContain('Nội dung theo mục.');
  });

  it('returns an empty string instead of throwing on malformed payloads', () => {
    expect(formatFormalMinutesPlainText(null as never)).toBe('');
    expect(formatFormalMinutesPlainText({ company: 'A', title: 'B', model: null as never })).toBe('');
    expect(() =>
      formatFormalMinutesPlainText({
        company: 'A',
        title: 'B',
        model: model({
          from: null as never,
          attendees: null as never,
          sections: null as never,
          conclusions: 'x' as never,
          actions: [null as never, { title: 'Việc', owner: null, due: null }],
        }),
      }),
    ).not.toThrow();
    expect(formatConciseChatRecapPlainText(null as never)).toBe('');
    expect(
      formatConciseChatRecapPlainText({
        title: 'Họp',
        published: true,
        decisions: null as never,
        items: [null as never],
      }),
    ).toBe('');
    expect(formatFollowupEmailPlainText(undefined as never)).toBe('');
    expect(
      formatFollowupEmailPlainText({
        style: 'structured',
        lang: 'vi',
        subject: 'Tóm tắt',
        greeting: 'Chào anh',
        lead: 'Gửi anh tóm tắt.',
        closing: 'Trân trọng',
        facts: { summary: 'Chốt', decisions: null, items: [null] } as never,
        secondary: { lang: 'en', facts: null } as never,
      }),
    ).toBe('Tiêu đề: Tóm tắt\n\nChào anh\n\nGửi anh tóm tắt.\n\nChốt\n\nTrân trọng');
  });
});
