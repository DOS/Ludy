// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic hardening tests for apps/app/src/lib/minutes.ts and apps/app/src/lib/minutes-copy.ts (#10970):
//   - Invalid ISO timestamp guards & null-prototype-safe formatting in vnMoment()/parseVnMoment()/buildMinutes()
//   - Real Gregorian calendar validation via Date.UTC round-trip in dueText() & formatMinutesPlainText()
//   - Case-insensitive attendee UUID deduplication, invisible-char scrubbing, and accurate otherAttendees flag
//   - Unicode NFC normalization, C0/bidi/lone-surrogate stripping, single-line collapsing, and BCP-47 'en*' matching
//   - Case-insensitive item:<id> lookup, blank/invisible segment skip, summary preservation, and Map safety in applyMinutesVersion()
import { describe, expect, it } from 'vitest';
import {
  sectionsToText,
  type ActionItemView,
  type MeetingResults,
  type MinutesTemplateCopy,
  type MinutesVersion,
} from '@ludy/kernel-contract';
import {
  applyMinutesVersion,
  buildMinutes,
  dueText,
  parseVnMoment,
  vnMoment,
  type MinutesMeeting,
  type MinutesModel,
} from '../src/lib/minutes.ts';
import { formatMinutesPlainText } from '../src/lib/minutes-copy.ts';

const REC_UUID = '01900000-0000-7000-8000-0000000000aa';
const LAN_UUID = '01900000-0000-7000-8000-0000000000bb';
const ITEM_UUID = '01900000-0000-7000-8000-0000000001cc';
const ITEM_UUID_2 = '01900000-0000-7000-8000-0000000002dd';

const BASE_MEETING: MinutesMeeting = {
  startedAt: '2026-11-14T07:00:00.000Z',
  createdAt: '2026-11-14T06:55:00.000Z',
  endedAt: '2026-11-14T08:30:00.000Z',
  recorderUserId: REC_UUID,
  readers: [LAN_UUID, REC_UUID],
  summaryTemplate: 'general',
  minutesTemplate: null,
};

function makeItem(over: Partial<ActionItemView> = {}): ActionItemView {
  return {
    id: ITEM_UUID,
    stage: 'published',
    status: 'suggested',
    title: 'Gửi báo giá',
    who: 'Chị Lan',
    whoUserId: LAN_UUID,
    when: 'Thứ sáu',
    whenDate: '2026-11-20',
    transcriptSeconds: 12,
    flags: [],
    tainted: false,
    taskId: null,
    positions: [],
    clean: false,
    suggestion: null,
    ...over,
  };
}

function makeResults(over: Partial<MeetingResults> = {}): MeetingResults {
  return {
    meetingId: 'm-10970',
    isRecorder: false,
    draft: null,
    published: {
      id: 'r-pub',
      feature: 'manual',
      stage: 'published',
      summary: 'Chốt kế hoạch triển khai Q1.',
      decisions: ['Giữ đơn giá cũ'],
      tainted: false,
    },
    items: [makeItem()],
    transcriptDraft: 0,
    transcriptUnread: 0,
    transcriptUnreadKey: '',
    ...over,
  };
}

const NAMES: Record<string, string> = {
  [REC_UUID]: 'Anh Nam',
  [LAN_UUID]: 'Chị Lan',
};
const nameOf = (id: string) => NAMES[id] ?? NAMES[id.toLowerCase()] ?? 'Thành viên đã rời';

describe('vnMoment, parseVnMoment, and buildMinutes timestamp guards (#10970)', () => {
  it('formats valid Vietnam wall-clock timestamps and handles midnight and leap-day rollovers', () => {
    expect(parseVnMoment('2026-11-14T07:00:00.000Z')).toEqual({ day: '14', month: '11', year: '2026', time: '14:00' });
    expect(parseVnMoment('  \u200B2026-11-14T18:30:00.000Z\u202E  ')).toEqual({
      day: '15',
      month: '11',
      year: '2026',
      time: '01:30',
    });
    expect(parseVnMoment('2024-02-29T17:00:00.000Z')).toEqual({ day: '01', month: '03', year: '2024', time: '00:00' });
    expect(vnMoment('2026-11-14T07:00:00.000Z')).toEqual({ day: '14', month: '11', year: '2026', time: '14:00' });
  });

  it('guards against empty, malformed, out-of-range, and impossible Gregorian ISO timestamps without throwing RangeError', () => {
    const invalidInputs = [
      '',
      '   ',
      '\u200B\u202E',
      'not-a-date',
      '2026-2-31',
      '1',
      '2026-02-31T07:00:00.000Z',
      '2026-02-29T07:00:00.000Z',
      '2026-13-45T00:00:00.000Z',
      '2026-11-14T25:99:00.000Z',
      '999999-01-01T00:00:00.000Z',
    ];
    for (const bad of invalidInputs) {
      expect(parseVnMoment(bad)).toBeNull();
      expect(() => vnMoment(bad)).not.toThrow();
      expect(vnMoment(bad)).toEqual({ day: '--', month: '--', year: '----', time: '--:--' });
    }
    expect(parseVnMoment(null)).toBeNull();
    expect(parseVnMoment(undefined)).toBeNull();

    // Mutating a fallback object must not corrupt subsequent fallback calls.
    const first = vnMoment('bad-ts');
    first.year = 'mutated';
    expect(vnMoment('bad-ts')).toEqual({ day: '--', month: '--', year: '----', time: '--:--' });
  });

  it('falls back from invalid startedAt to valid createdAt (or safe placeholder) and degrades invalid endedAt to null', () => {
    const fallbackToCreated = buildMinutes(
      {
        ...BASE_MEETING,
        startedAt: '2026-02-31T07:00:00.000Z',
        createdAt: '2026-11-14T06:55:00.000Z',
        endedAt: 'corrupt-end',
      },
      makeResults(),
      nameOf,
    );
    expect(fallbackToCreated.from).toEqual({ day: '14', month: '11', year: '2026', time: '13:55' });
    expect(fallbackToCreated.to).toBeNull();

    const bothInvalid = buildMinutes(
      {
        ...BASE_MEETING,
        startedAt: '',
        createdAt: 'not-a-date',
        endedAt: '2026-13-45T00:00:00.000Z',
      },
      makeResults(),
      nameOf,
    );
    expect(bothInvalid.from).toEqual({ day: '--', month: '--', year: '----', time: '--:--' });
    expect(bothInvalid.to).toBeNull();
  });
});

describe('real Gregorian date validation in dueText and formatMinutesPlainText (#10970)', () => {
  it('trims whitespace/invisible chars and validates Gregorian dates via Date.UTC round-trip in dueText', () => {
    expect(dueText('2026-11-20')).toBe('20/11/2026');
    expect(dueText('  2026-11-20  ')).toBe('20/11/2026');
    expect(dueText('\u200B2028-02-29\u202E')).toBe('29/02/2028');
    expect(dueText('2000-02-29')).toBe('29/02/2000');
    expect(dueText('0004-02-29')).toBe('29/02/0004');

    expect(dueText(null)).toBeNull();
    expect(dueText('')).toBeNull();
    expect(dueText('2026-02-31')).toBeNull();
    expect(dueText('2026-02-29')).toBeNull();
    expect(dueText('2100-02-29')).toBeNull();
    expect(dueText('2026-04-31')).toBeNull();
    expect(dueText('2026-13-45')).toBeNull();
    expect(dueText('0000-01-01')).toBeNull();
    expect(dueText('0050-02-29')).toBeNull();
    expect(dueText('2026-11-20T00:00:00Z')).toBeNull();
  });

  it('validates whenDate and sanitizes item.when fallback text in formatMinutesPlainText', () => {
    const viText = formatMinutesPlainText({
      title: 'Họp lịch biểu',
      language: 'vi',
      published: true,
      summary: 'Rà soát hạn chót.',
      decisions: [],
      items: [
        { title: 'Hạn hợp lệ có khoảng trắng', who: 'Lan', whenDate: '  2028-02-29  ' },
        {
          title: 'Ngày 31 tháng 2 rơi về fallback',
          who: 'Minh',
          whenDate: '2026-02-31',
          when: 'Cuo\u0302\u0301i tha\u0301ng 2\n\u202E\u0007(gấp)\uD800',
        },
        {
          title: 'Tháng 13 không có fallback hợp lệ',
          who: 'Hùng',
          whenDate: '2026-13-45',
          when: '  \u200B\u202E\u0000  ',
        },
      ],
    });
    expect(viText).toContain('1. Hạn hợp lệ có khoảng trắng (Lan · Hạn: 29/02/2028)');
    expect(viText).toContain('2. Ngày 31 tháng 2 rơi về fallback (Minh · Hạn: Cuối tháng 2 (gấp))');
    expect(viText).toContain('3. Tháng 13 không có fallback hợp lệ (Hùng)');
    expect(viText).not.toContain('31/02/2026');
    expect(viText).not.toContain('45/13/2026');
    expect(viText).not.toMatch(/(?!\n)\p{Cc}|[\p{Cf}\p{Cs}]/u);
    expect(viText.isWellFormed()).toBe(true);
  });
});

describe('case-insensitive attendee deduplication and UUID scrubbing in buildMinutes (#10970)', () => {
  it('excludes recorderUserId and deduplicates readers across case and invisible-char variants while keeping otherAttendees accurate', () => {
    const orgOnlyRecorder = buildMinutes(
      {
        ...BASE_MEETING,
        visibility: 'org',
        recorderUserId: ` \u200B${REC_UUID}\u202E `,
        readers: [REC_UUID.toUpperCase(), `\uFEFF${REC_UUID}`, '   ', '\u200B'],
      },
      makeResults(),
      nameOf,
    );
    expect(orgOnlyRecorder.recorder).toBe('Anh Nam');
    expect(orgOnlyRecorder.attendees).toEqual(['Anh Nam']);
    expect(orgOnlyRecorder.otherAttendees).toBe(true);

    const orgWithDedupedReader = buildMinutes(
      {
        ...BASE_MEETING,
        visibility: 'org',
        recorderUserId: REC_UUID,
        readers: [
          REC_UUID.toUpperCase(),
          `\u200B${LAN_UUID}\u202E`,
          LAN_UUID.toUpperCase(),
          `  ${LAN_UUID}  `,
        ],
      },
      makeResults({
        items: [makeItem({ whoUserId: `\u200B${LAN_UUID}\u202E` })],
      }),
      nameOf,
    );
    expect(orgWithDedupedReader.attendees).toEqual(['Anh Nam', 'Chị Lan']);
    expect(orgWithDedupedReader.otherAttendees).toBeUndefined();
    expect(orgWithDedupedReader.actions[0]?.owner).toBe('Chị Lan');

    // If the recorder's display name is invisible-only, preserve recorder at attendees[0] via fallback so readers are never mislabeled as recorder.
    const invisibleRecorder = buildMinutes(
      {
        ...BASE_MEETING,
        recorderUserId: REC_UUID,
        readers: [LAN_UUID],
      },
      makeResults(),
      (id) => (id === REC_UUID ? '  \u200B\u202E  ' : id === LAN_UUID ? 'Chị Lan' : 'Thành viên đã rời'),
    );
    expect(invisibleRecorder.recorder).toBe('Thành viên đã rời');
    expect(invisibleRecorder.attendees).toEqual(['Thành viên đã rời', 'Chị Lan']);
  });
});

describe('Unicode NFC, bidi/control/surrogate hygiene, single-line collapsing, and BCP-47 matching (#10970)', () => {
  it('sanitizes buildMinutes text fields, NFC-normalizes Vietnamese, and skips invisible-only sections/decisions/items', () => {
    const customCopy: MinutesTemplateCopy = {
      name: 'Mẫu thử',
      hash: 'b'.repeat(32),
      sections: [
        { key: 's1', title: 'Tie\u0302\u0301n đo\u0302\u0323\u202E', hint: '' },
        { key: 's2', title: 'Mục ẩn', hint: '' },
        { key: 's3', title: '\u200B  ', hint: '' },
        { key: 's4', title: 'Kết quả  kỳ trước', hint: '' },
      ],
    };
    const rawSummary = sectionsToText(
      'custom',
      [
        { key: 's1', text: 'Đa\u0303 hoa\u0300n tha\u0300nh\u202E\u0007.\r\nBước 2 sẵn sàng.' },
        { key: 's2', text: '  \u200B\u202E\uD800  ' },
        { key: 's4', text: 'Đạt 100% KPI.' },
      ],
      customCopy.sections,
    );
    const model = buildMinutes(
      {
        ...BASE_MEETING,
        summaryTemplate: 'custom',
        minutesTemplate: customCopy,
      },
      makeResults({
        published: {
          id: 'r-clean',
          feature: 'manual',
          stage: 'published',
          summary: rawSummary,
          decisions: ['  \u200B\u202E ', 'Cho\u0302\u0301t gia\u0301\n\u202Ego\u0301i chua\u0302\u0309n\uD800'],
          tainted: false,
        },
        items: [
          makeItem({ id: 'empty-1', title: ' \u200B\u200F\u0000 ' }),
          makeItem({ id: 'empty-2', title: '\uD800' }),
          makeItem({
            id: `\u200B${ITEM_UUID}`,
            title: 'Gu\u031B\u0309i ho\u031B\u0323p đo\u0302\u0300ng\r\ncho kha\u0301ch\u202E\u0007\uDC00',
            whenDate: '  2026-12-18 ',
          }),
        ],
      }),
      (id) => (id === REC_UUID ? 'Anh\nNam\u202E' : 'Chi\u0323\u0007 Lan\uD800'),
    );

    expect(model.recorder).toBe('Anh Nam');
    expect(model.attendees).toEqual(['Anh Nam', 'Chị Lan']);
    expect(model.sections).toEqual([
      { key: 's1', title: 'Tiến độ', text: 'Đã hoàn thành.\nBước 2 sẵn sàng.' },
      { key: 's4', title: 'Kết quả kỳ trước', text: 'Đạt 100% KPI.' },
    ]);
    expect(model.conclusions).toEqual(['Chốt giá gói chuẩn']);
    expect(model.actions).toEqual([
      { id: ITEM_UUID, title: 'Gửi hợp đồng cho khách', owner: 'Chị Lan', due: '18/12/2026' },
    ]);
    expect(JSON.stringify(model).isWellFormed()).toBe(true);
    expect(JSON.stringify(model)).not.toMatch(/[\p{Cf}\p{Cs}]/u);
  });

  it('drops invisible-only published summary so buildMinutes produces empty sections', () => {
    const model = buildMinutes(
      BASE_MEETING,
      makeResults({
        published: {
          id: 'r-inv',
          feature: 'manual',
          stage: 'published',
          summary: '\u200B\u202E\uD800  ',
          decisions: ['\u200B'],
          tainted: false,
        },
        items: [],
      }),
      nameOf,
    );
    expect(model.sections).toEqual([]);
    expect(model.conclusions).toEqual([]);
  });

  it('sanitizes formatMinutesPlainText, skips invisible-only entries, and matches BCP-47 English prefixes case-insensitively', () => {
    for (const tag of ['en', 'EN', 'en-US', 'en-GB', 'en_US', '  \u200Ben-US  ']) {
      const enOut = formatMinutesPlainText({
        title: 'Weekly\nSync\u202E\u0007\uD800',
        language: tag,
        published: false,
        summary: 'Line 1\u202E\r\n\r\nLine 2\uD800',
        decisions: ['\u200B', 'Approve\nscope\u202E'],
        items: [
          { title: '  \u200B\u202E  ', who: 'Lan' },
          { title: 'Ship\tnotes\r\ntoday\u200F', who: 'Minh\nTran\u202E', whenDate: ' 2026-12-20 ' },
        ],
      });
      expect(enOut).toContain('Weekly Sync (Draft)');
      expect(enOut).toContain('Summary:\nLine 1\n\nLine 2');
      expect(enOut).toContain('Decisions:\n1. Approve scope');
      expect(enOut).toContain('Action items:\n1. Ship notes today (Minh Tran · Due: 2026-12-20)');
      expect(enOut).not.toMatch(/1\.\s*$/m);
      expect(enOut).not.toMatch(/(?!\n)\p{Cc}|[\p{Cf}\p{Cs}]/u);
      expect(enOut.isWellFormed()).toBe(true);
    }

    // Non-BCP-47 English strings and Vietnamese variants remain Vietnamese with NFC normalization.
    for (const tag of ['vi', 'vi-VN', 'english', '', undefined]) {
      const viOut = formatMinutesPlainText({
        title: 'Ho\u0323p tua\u0302\u0300n\nQ1\u202E',
        language: tag,
        published: false,
        summary: '\u200B\u202E  ',
        decisions: ['\u200B', 'Cho\u0302\u0301t li\u0323ch\u202E'],
        items: [{ title: 'Gu\u031B\u0309i ba\u0301o gia\u0301', who: 'Chi\u0323 Lan', whenDate: '2026-12-20' }],
      });
      expect(viOut).toContain('Họp tuần Q1 (Bản nháp)');
      expect(viOut).not.toContain('Tóm tắt:');
      expect(viOut).toContain('Quyết định:\n1. Chốt lịch');
      expect(viOut).toContain('Việc cần làm:\n1. Gửi báo giá (Chị Lan · Hạn: 20/12/2026)');
    }
  });
});

describe('applyMinutesVersion hardening (#10970)', () => {
  const baseModel: MinutesModel = buildMinutes(
    BASE_MEETING,
    makeResults({
      published: {
        id: 'r-v',
        feature: 'manual',
        stage: 'published',
        summary: 'Tóm tắt gốc tiếng Việt.',
        decisions: ['Quyết định một', 'Quyết định hai'],
        tainted: false,
      },
      items: [
        makeItem({ id: ITEM_UUID, title: 'Việc gốc một' }),
        makeItem({ id: ITEM_UUID_2, title: 'Việc gốc hai' }),
      ],
    }),
    nameOf,
  );

  it('matches item:<UUID> case-insensitively with invisible-char scrubbing and sanitizes translated text', () => {
    const version: MinutesVersion = {
      language: 'en',
      publishedAt: '2026-12-20T00:00:00.000Z',
      segments: [
        { key: '  SUMMARY\u200B ', text: 'Translated\u202E summary.\r\nSecond line.' },
        { key: 'DECISION:0', text: 'First\ndecision\u202E\u0007' },
        { key: `ITEM:\u200B${ITEM_UUID.toUpperCase()}\u202E`, text: 'Send\tquote\nnow\u202E\uD800' },
        { key: '__proto__', text: 'polluted' },
        { key: 'constructor', text: 'polluted' },
        { key: 'toString', text: 'polluted' },
      ],
    };

    const projected = applyMinutesVersion(baseModel, version);
    expect(projected.sections).toEqual([{ key: null, title: null, text: 'Translated summary.\nSecond line.' }]);
    expect(projected.conclusions).toEqual(['First decision', 'Quyết định hai']);
    expect(projected.actions[0]?.title).toBe('Send quote now');
    expect(projected.actions[1]?.title).toBe('Việc gốc hai');
    expect(projected.actions[0]?.owner).toBe('Chị Lan');
    expect(projected.actions[0]?.due).toBe('20/11/2026');
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.prototype.toString.call({})).toBe('[object Object]');
  });

  it('preserves model.sections when summary segment is missing or invisible-only and never overwrites with blank segments or pollutes positionalItems', () => {
    const blankSummaryVersion: MinutesVersion = {
      language: 'en',
      publishedAt: '2026-12-20T00:00:00.000Z',
      segments: [
        { key: 'summary', text: '   \u200B\u202E\uD800   ' },
        { key: 'decision:0', text: '\u200B' },
        { key: `item:${ITEM_UUID}`, text: '  \u200F  ' },
      ],
    };
    const preserved = applyMinutesVersion(baseModel, blankSummaryVersion);
    expect(preserved.sections).toEqual(baseModel.sections);
    expect(preserved.conclusions).toEqual(['Quyết định một', 'Quyết định hai']);
    expect(preserved.actions.map((a) => a.title)).toEqual(['Việc gốc một', 'Việc gốc hai']);

    const missingSummaryVersion: MinutesVersion = {
      language: 'en',
      publishedAt: '2026-12-20T00:00:00.000Z',
      segments: [{ key: 'decision:1', text: 'Second decision' }],
    };
    const keptSections = applyMinutesVersion(baseModel, missingSummaryVersion);
    expect(keptSections.sections).toEqual(baseModel.sections);
    expect(keptSections.conclusions).toEqual(['Quyết định một', 'Second decision']);

    // For ID-less actions, blank/invisible-only item segments must not pollute positionalItems.
    const idlessModel: MinutesModel = {
      ...baseModel,
      actions: [
        { title: 'Việc không ID 1', owner: 'Chị Lan', due: '20/11/2026' },
        { title: 'Việc không ID 2', owner: null, due: null },
      ],
    };
    const positionalVersion: MinutesVersion = {
      language: 'en',
      publishedAt: '2026-12-20T00:00:00.000Z',
      segments: [
        { key: 'item:blank-1', text: '  \u200B\u202E  ' },
        { key: 'ITEM:real-1', text: 'Translated task 1' },
        { key: 'item:blank-2', text: '\u0000\uD800' },
        { key: 'item:real-2', text: 'Translated task 2' },
      ],
    };
    const projectedPositional = applyMinutesVersion(idlessModel, positionalVersion);
    expect(projectedPositional.actions.map((a) => a.title)).toEqual(['Translated task 1', 'Translated task 2']);

    // Skipping a leading blank/invisible decision in buildMinutes preserves decision:<origIndex> alignment in applyMinutesVersion.
    const modelWithSkippedDecision = buildMinutes(
      BASE_MEETING,
      makeResults({
        published: {
          id: 'r-skip-dec',
          feature: 'manual',
          stage: 'published',
          summary: 'Tóm tắt.',
          decisions: ['  \u200B  ', 'Quyết định gốc số 2'],
          tainted: false,
        },
        items: [],
      }),
      nameOf,
    );
    expect(modelWithSkippedDecision.conclusions).toEqual(['Quyết định gốc số 2']);
    const aligned = applyMinutesVersion(modelWithSkippedDecision, {
      language: 'en',
      publishedAt: '2026-12-20T00:00:00.000Z',
      segments: [{ key: 'decision:1', text: 'Original second decision translated' }],
    });
    expect(aligned.conclusions).toEqual(['Original second decision translated']);
  });
});
