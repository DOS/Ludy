// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Desktop Home view-model hardening: signed-out wipe, strict ISO/Gregorian parsing,
// event/tray sanitization, and prep copy/count defensive guards (#10616).
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  buildHomeViewState,
  cleanInlineText,
  countHomeRecentMeetings,
  filterHomeRecentMeetings,
  formatHomePrepForCopy,
  formatPrepSummaryCounts,
  formatUpcomingCountdown,
  isPrepActionOverdue,
  parseStrictIsoDay,
  parseStrictIsoTimestamp,
  recomputeUpcomingEventCountdowns,
  type HomeAgendaPrep,
  type HomeRecentMeeting,
  type HomeUpcomingEvent,
} from '../src/capture/ui/home-model.ts';
import { describeTray, type ShellModel, type TraySpec } from '../src/tray-model.ts';

const AGENDA_UUID = '11111111-1111-4111-8111-111111111111';
const PREV_MEETING_UUID = '22222222-2222-4222-8222-222222222222';
const RECENT_MEETING_UUID = '33333333-3333-4333-8333-333333333333';

const baseModel = (over: Partial<ShellModel> = {}): ShellModel => ({
  auth: { kind: 'signed-out' },
  update: { kind: 'idle' },
  configProblems: [],
  configured: true,
  notice: null,
  ...over,
});

const signedInSpec = (): TraySpec =>
  describeTray(
    baseModel({
      auth: { kind: 'signed-in', orgSlug: 'dos', online: true, persisted: true },
      capture: {
        enabled: true,
        reconnectNeeded: false,
        agendaEnabled: true,
        phase: 'idle',
        meetingTitle: null,
        elapsedMs: 0,
        detectedApp: null,
        warning: null,
      },
    }),
  );

describe('home-model signed-out tenant/user wipe (#10616)', () => {
  it('forces agendaEnabled false and clears upcomingEvents, prep, recentMeetings, and recentRefreshing when signed out', () => {
    const signedOutSpec = describeTray(baseModel({ auth: { kind: 'signed-out' } }));
    expect(signedOutSpec.icon).toBe('signed-out');

    const nowMs = Date.UTC(2026, 11, 18, 1, 0, 0);
    const view = buildHomeViewState(signedOutSpec, {
      agendaEnabled: true,
      nowMs,
      upcomingEvents: [
        {
          id: AGENDA_UUID,
          title: 'Họp mật khách hàng A',
          startsAt: '2026-12-18T02:00:00.000Z',
          endsAt: '2026-12-18T02:30:00.000Z',
          joinHost: 'meet.google.com',
        },
      ],
      agendaPrep: [
        {
          agendaId: AGENDA_UUID,
          previousMeetingId: PREV_MEETING_UUID,
          previousMeetingTitle: 'Họp tuần trước',
          previousMeetingDate: '2026-12-11T02:00:00.000Z',
          decisions: ['Chốt chiết khấu riêng'],
          openActions: [{ title: 'Gửi hợp đồng mật', dueDate: '2026-12-17' }],
        },
      ],
      recentMeetings: [
        {
          meetingId: RECENT_MEETING_UUID,
          title: 'Bản ghi trước khi đăng xuất',
          recordedAtMs: nowMs - 60_000,
          lengthSeconds: 180,
          status: 'completed',
        },
      ],
      recentRefreshing: true,
    });

    expect(view.icon).toBe('signed-out');
    expect(view.agendaEnabled).toBe(false);
    expect(view.upcomingEvents).toEqual([]);
    expect(view.recentMeetings).toEqual([]);
    expect(view.recentRefreshing).toBe(false);
  });

  it('retains agendaEnabled, upcomingEvents, and prep when signed in', () => {
    const nowMs = Date.UTC(2026, 11, 18, 1, 0, 0);
    const view = buildHomeViewState(signedInSpec(), {
      agendaEnabled: true,
      nowMs,
      upcomingEvents: [
        {
          id: AGENDA_UUID,
          title: 'Họp giao ban',
          startsAt: '2026-12-18T02:00:00.000Z',
          endsAt: '2026-12-18T02:30:00.000Z',
          joinHost: 'meet.google.com',
        },
      ],
      agendaPrep: [
        {
          agendaId: AGENDA_UUID,
          previousMeetingId: PREV_MEETING_UUID,
          previousMeetingTitle: 'Họp tuần trước',
          previousMeetingDate: '2026-12-11T02:00:00.000Z',
          decisions: ['Chốt kế hoạch'],
          openActions: [{ title: 'Gửi báo giá', dueDate: '2026-12-17' }],
        },
      ],
      recentRefreshing: true,
    });

    expect(view.agendaEnabled).toBe(true);
    expect(view.upcomingEvents).toHaveLength(1);
    expect(view.upcomingEvents[0]?.prep?.decisions).toEqual(['Chốt kế hoạch']);
    expect(view.recentRefreshing).toBe(true);
  });
});

describe('home-model strict ISO-8601 and Gregorian date validation (#10616)', () => {
  it('validates leap years and rejects impossible Gregorian dates and junk strings in parseStrictIsoDay', () => {
    expect(parseStrictIsoDay('2024-02-29')).toBe('2024-02-29');
    expect(parseStrictIsoDay('2000-02-29')).toBe('2000-02-29');
    expect(parseStrictIsoDay('0004-02-29')).toBe('0004-02-29');
    expect(parseStrictIsoDay('  2026-12-17  ')).toBe('2026-12-17');

    for (const invalid of [
      '',
      '0',
      '1',
      '2026',
      '2026-12',
      '2026-02-31',
      '2026-04-31',
      '2025-02-29',
      '1900-02-29',
      '2026-00-10',
      '2026-13-01',
      '2026-01-00',
      '0000-01-01',
      '2026-12-17T00:00:00Z',
      'Dec 17, 2026',
      '2026-12-17\u202E',
    ]) {
      expect(parseStrictIsoDay(invalid)).toBeNull();
    }
    expect(parseStrictIsoDay(null as unknown as string)).toBeNull();
    expect(parseStrictIsoDay(123 as unknown as string)).toBeNull();
  });

  it('parses valid ISO-8601 timestamps deterministically and rejects impossible dates, junk, or timezone-less strings', () => {
    expect(parseStrictIsoTimestamp('2026-12-18T02:00:00.000Z')).toBe(Date.UTC(2026, 11, 18, 2, 0, 0));
    expect(parseStrictIsoTimestamp('2026-12-18t02:00:00z')).toBe(Date.UTC(2026, 11, 18, 2, 0, 0));
    expect(parseStrictIsoTimestamp('2026-12-18T09:00:00+07:00')).toBe(Date.UTC(2026, 11, 18, 2, 0, 0));
    expect(parseStrictIsoTimestamp('2026-12-18T09:00+0700')).toBe(Date.UTC(2026, 11, 18, 2, 0, 0));
    expect(parseStrictIsoTimestamp('2026-12-18T02:00:00.5Z')).toBe(Date.UTC(2026, 11, 18, 2, 0, 0, 500));
    expect(parseStrictIsoTimestamp('2026-12-18T02:00:00.05Z')).toBe(Date.UTC(2026, 11, 18, 2, 0, 0, 50));
    expect(parseStrictIsoTimestamp('2026-12-18T02:00:00.123456789Z')).toBe(Date.UTC(2026, 11, 18, 2, 0, 0, 123));
    expect(parseStrictIsoTimestamp('2024-02-29T10:00:00Z')).toBe(Date.UTC(2024, 1, 29, 10, 0, 0));
    expect(parseStrictIsoTimestamp('2000-02-29T10:00:00Z')).toBe(Date.UTC(2000, 1, 29, 10, 0, 0));

    const year50 = new Date(0);
    year50.setUTCFullYear(50, 0, 1);
    year50.setUTCHours(0, 0, 0, 0);
    expect(parseStrictIsoTimestamp('0050-01-01T00:00:00Z')).toBe(year50.getTime());

    for (const invalid of [
      '',
      '0',
      '1',
      '2026-12-18',
      '2026-12-18T02:00:00',
      '2026-02-31T10:00:00Z',
      '2025-02-29T10:00:00Z',
      '1900-02-29T10:00:00Z',
      '2026-04-31T00:00:00Z',
      '0000-01-01T00:00:00Z',
      '2026-12-18T24:00:00Z',
      '2026-12-18T10:60:00Z',
      '2026-12-18T10:00:60Z',
      '2026-12-18T10:00:00+24:00',
      '2026-12-18T10:00:00+07:60',
      '2026-12-18T10:00:00.Z',
      '2026-12-18T10:00:00Z extra',
      'Dec 18, 2026 10:00:00 GMT',
    ]) {
      expect(parseStrictIsoTimestamp(invalid)).toBeNull();
    }
    expect(parseStrictIsoTimestamp(undefined as unknown as string)).toBeNull();
  });

  it('rejects impossible dates and junk in isPrepActionOverdue and formatUpcomingCountdown', () => {
    const nowMs = Date.UTC(2026, 11, 17, 17, 0, 0); // 2026-12-18 00:00:00 ICT
    expect(isPrepActionOverdue('0', nowMs)).toBe(false);
    expect(isPrepActionOverdue('2026-02-31', nowMs)).toBe(false);
    expect(isPrepActionOverdue('2026-02-31T10:00:00Z', nowMs)).toBe(false);
    expect(isPrepActionOverdue('2025-02-29', nowMs)).toBe(false);
    expect(isPrepActionOverdue('1900-02-29', nowMs)).toBe(false);
    expect(isPrepActionOverdue('2024-02-29', nowMs)).toBe(true);
    expect(isPrepActionOverdue('2000-02-29', nowMs)).toBe(true);
    expect(isPrepActionOverdue('2026-12-17T23:59:59+07:00', nowMs)).toBe(true);
    expect(isPrepActionOverdue('2026-12-18T00:00:00+07:00', nowMs)).toBe(false);

    expect(formatUpcomingCountdown('2026-02-31T10:00:00Z', '2026-02-31T10:30:00Z', Date.UTC(2026, 2, 3, 9, 55, 0))).toBeNull();
    expect(formatUpcomingCountdown('0', '2026-12-18T10:30:00Z', Date.UTC(1999, 11, 31, 23, 55, 0))).toBeNull();
    expect(formatUpcomingCountdown('2025-02-29T10:00:00Z', '2025-02-29T10:30:00Z', Date.UTC(2025, 2, 1, 9, 55, 0))).toBeNull();

    // Valid startsAt with impossible endsAt still shows countdown before start, but returns null once started.
    const startIso = '2026-12-18T10:00:00.000Z';
    const startMs = Date.UTC(2026, 11, 18, 10, 0, 0);
    expect(formatUpcomingCountdown(startIso, '2026-02-31T10:30:00Z', startMs - 3 * 60_000)).toEqual({
      kind: 'imminent',
      label: 'Còn 3 phút',
      tone: 'warn',
    });
    expect(formatUpcomingCountdown(startIso, '2026-02-31T10:30:00Z', startMs + 60_000)).toBeNull();
  });

  it('nullifies invalid dueDate in sanitizeAgendaPrep while preserving existingOverdue and clearing invalid previousMeetingDate', () => {
    const atVnMidnight = Date.UTC(2026, 11, 17, 17, 0, 0); // 2026-12-18 00:00:00 ICT
    const view = buildHomeViewState(signedInSpec(), {
      agendaEnabled: true,
      nowMs: atVnMidnight,
      upcomingEvents: [
        {
          id: AGENDA_UUID,
          title: 'Họp kiểm tra hạn',
          startsAt: '2026-12-18T02:00:00.000Z',
          endsAt: '2026-12-18T02:30:00.000Z',
          joinHost: null,
        },
      ],
      agendaPrep: [
        {
          agendaId: AGENDA_UUID,
          previousMeetingId: PREV_MEETING_UUID,
          previousMeetingTitle: 'Họp tuần trước',
          previousMeetingDate: '2026-02-31T10:00:00Z',
          decisions: ['Giữ nguyên tiến độ'],
          openActions: [
            { title: 'Việc ngày lỗi vẫn quá hạn', dueDate: '2026-02-31', overdue: true },
            { title: 'Việc chuỗi rác không quá hạn', dueDate: '0', overdue: false },
            { title: 'Việc năm nhuận hợp lệ', dueDate: '2024-02-29', overdue: false },
          ],
        },
      ],
    });

    const prep = view.upcomingEvents[0]?.prep;
    expect(prep).toBeDefined();
    expect(prep?.previousMeetingDate).toBe('');
    expect(prep?.openActions).toEqual([
      { title: 'Việc ngày lỗi vẫn quá hạn', dueDate: null, overdue: true },
      { title: 'Việc chuỗi rác không quá hạn', dueDate: null },
      { title: 'Việc năm nhuận hợp lệ', dueDate: '2024-02-29', overdue: true },
    ]);

    // Direct recompute and copy on unsanitized prep also preserve existingOverdue on invalid dueDate without bogus dates.
    const rawPrep: HomeAgendaPrep = {
      agendaId: AGENDA_UUID,
      previousMeetingId: PREV_MEETING_UUID,
      previousMeetingTitle: 'Họp tuần trước',
      previousMeetingDate: '0',
      decisions: [],
      openActions: [
        { title: 'Giữ quá hạn', dueDate: '2026-02-31T10:00:00Z', overdue: true },
        { title: 'Không quá hạn giả', dueDate: '0', overdue: false },
      ],
    };
    const copied = formatHomePrepForCopy(rawPrep, atVnMidnight);
    expect(copied).toBe(
      ['Chuẩn bị họp: Họp tuần trước', '', 'Việc còn dở:', '- Giữ quá hạn (Quá hạn)', '- Không quá hạn giả'].join('\n'),
    );
    expect(copied).not.toContain('01/01/2000');
    expect(copied).not.toContain('03/03/2026');

    const recomputed = recomputeUpcomingEventCountdowns(
      [
        {
          id: AGENDA_UUID,
          title: 'Họp sáng',
          startsAt: '2026-12-18T02:00:00.000Z',
          endsAt: '2026-12-18T02:30:00.000Z',
          joinHost: null,
          prep: rawPrep,
        },
      ],
      atVnMidnight,
    );
    expect(recomputed[0]?.prep?.openActions[0]?.overdue).toBe(true);
    expect(recomputed[0]?.prep?.openActions[1]?.overdue).toBeFalsy();
  });
});

describe('home-model control, bidi, U+2028/U+2029, and lone-surrogate sanitization (#10616)', () => {
  it('converts U+2028/U+2029 to spaces, strips lone surrogates without U+FFFD, and normalizes NFC in cleanInlineText', () => {
    expect(cleanInlineText('Họp\u2028sáng\u2029nay\u202E', 160)).toBe('Họp sáng nay');
    expect(cleanInlineText('\u2028\u2029\u202E\u0000', 160)).toBe('');

    // Lone surrogates are stripped cleanly instead of emitting U+FFFD or forging pairs across bidi controls.
    expect(cleanInlineText('\uD800', 16)).toBe('');
    expect(cleanInlineText('\uDC00', 16)).toBe('');
    expect(cleanInlineText('A\uD83D\u202E\uDE80B', 16)).toBe('AB');

    // NFD Vietnamese combining marks normalize to NFC before truncation so accents are preserved.
    const nfdWord = 'Ho\u0323p tua\u0302\u0300n';
    expect(cleanInlineText(nfdWord, 16)).toBe('Họp tuần');
    expect(cleanInlineText('a\u0301'.repeat(10), 5)).toBe('ááááá');
  });

  it('sanitizes event id (controls/bidi/length/UUID casing) and validates/sanitizes startsAt and endsAt', () => {
    const upperUuid = AGENDA_UUID.toUpperCase();
    const longId = `evt-${'x'.repeat(100)}`;
    const nowMs = Date.UTC(2026, 11, 18, 1, 57, 0);

    const view = buildHomeViewState(signedInSpec(), {
      agendaEnabled: true,
      nowMs,
      upcomingEvents: [
        {
          id: ` \u202E\u2028\u0000\uD800 `,
          title: 'Dropped blank ID',
          startsAt: '2026-12-18T02:00:00.000Z',
          endsAt: '2026-12-18T02:30:00.000Z',
          joinHost: null,
        },
        {
          id: `  \u202E${upperUuid}\u0000  `,
          title: 'Họp UUID viết hoa',
          startsAt: '2026-12-18T02:00:00.000Z\u202E',
          endsAt: '2026-12-18T02:30:00.000Z\u2028',
          joinHost: 'meet.google.com',
        },
        {
          id: AGENDA_UUID,
          title: 'Trùng UUID sau chuẩn hóa chữ thường',
          startsAt: '2026-12-18T02:00:00.000Z',
          endsAt: '2026-12-18T02:30:00.000Z',
          joinHost: null,
        },
        {
          id: longId,
          title: 'Họp thời gian lỗi',
          startsAt: '2026-02-31T10:00:00Z\u202E',
          endsAt: '0',
          joinHost: null,
        },
        {
          id: 'evt\u2028-bidi\u202E-id',
          title: 'Họp chèn dòng ẩn',
          startsAt: '2026-12-18\u2028T02:00:00Z',
          endsAt: 'not-a-timestamp\u202E',
          joinHost: null,
        },
      ],
      agendaPrep: [
        {
          agendaId: AGENDA_UUID,
          previousMeetingId: PREV_MEETING_UUID,
          previousMeetingTitle: 'Họp trước',
          previousMeetingDate: '2026-12-11T02:00:00.000Z',
          decisions: ['Đã chốt'],
          openActions: [],
        },
      ],
    });

    expect(view.upcomingEvents).toHaveLength(3);

    expect(view.upcomingEvents[0]?.id).toBe(AGENDA_UUID);
    expect(view.upcomingEvents[0]?.startsAt).toBe('2026-12-18T02:00:00.000Z');
    expect(view.upcomingEvents[0]?.endsAt).toBe('2026-12-18T02:30:00.000Z');
    expect(view.upcomingEvents[0]?.imminent).toBe(true);
    expect(view.upcomingEvents[0]?.prep?.agendaId).toBe(AGENDA_UUID);

    expect(view.upcomingEvents[1]?.id).toBe(`evt-${'x'.repeat(60)}`);
    expect(view.upcomingEvents[1]?.id).toHaveLength(64);
    expect(view.upcomingEvents[1]?.startsAt).toBe('');
    expect(view.upcomingEvents[1]?.endsAt).toBe('');
    expect(view.upcomingEvents[1]?.imminent).toBeUndefined();
    expect(view.upcomingEvents[1]?.countdown).toBeUndefined();

    expect(view.upcomingEvents[2]?.id).toBe('evt -bidi-id');
    expect(view.upcomingEvents[2]?.startsAt).toBe('');
    expect(view.upcomingEvents[2]?.endsAt).toBe('');
  });

  it('sanitizes tray status and action labels in buildHomeViewState and skips unsanitizable action labels', () => {
    const craftedSpec: TraySpec = {
      icon: 'signed-in',
      tooltip: 'Ludy',
      items: [
        { kind: 'status', label: 'Đã đăng nhập\u202E\u2028(dos)\u0007' },
        { kind: 'status', label: ' \u202E\u2029\uD800 ' },
        { kind: 'action', id: 'record', label: ' \u202E\u0000 ', enabled: true },
        { kind: 'action', id: 'stop-record', label: 'Dừng\u2028ghi âm\u202E\u0000', enabled: true },
        { kind: 'action', id: 'open', label: `Mở\u2029Ludy ${'X'.repeat(200)}`, enabled: true },
        { kind: 'separator' },
      ],
    };

    const view = buildHomeViewState(craftedSpec);
    expect(view.statusLines).toEqual(['Đã đăng nhập (dos)']);
    expect(view.canRecord).toBe(false);
    expect(view.primaryActions).toEqual([{ id: 'stop-record', label: 'Dừng ghi âm', enabled: true, tone: 'danger' }]);
    expect(view.secondaryActions).toHaveLength(1);
    expect(view.secondaryActions[0]?.id).toBe('open');
    expect(view.secondaryActions[0]?.label).toHaveLength(120);
    expect(view.secondaryActions[0]?.label.startsWith('Mở Ludy ')).toBe(true);
  });
});

describe('home-model prep summary/copy parity and defensive array guards (#10616)', () => {
  it('filters blank/unsanitizable items consistently across formatPrepSummaryCounts and formatHomePrepForCopy', () => {
    const prep: HomeAgendaPrep = {
      agendaId: AGENDA_UUID,
      previousMeetingId: PREV_MEETING_UUID,
      previousMeetingTitle: 'Họp\u2028giao ban\u2029tuần trước',
      previousMeetingDate: '2026-12-11T17:30:00.000Z',
      openActions: [
        { title: '   ', dueDate: null },
        { title: '\u202E\u2028\u0000\uD800', dueDate: '2026-12-17' },
        null as unknown as HomeAgendaPrep['openActions'][number],
        { title: 'Gửi\u2028báo giá', dueDate: '2026-12-17' },
        { title: 'Gọi\u2029khách hàng', dueDate: null },
        { title: 'Kiểm tra kho', dueDate: null },
        { title: 'Vượt giới hạn 3 việc', dueDate: null },
      ],
      decisions: [
        '',
        '\u202E\u2029\uD83D',
        123 as unknown as string,
        'Chốt\u2028giá Q1',
      ],
    };

    expect(formatPrepSummaryCounts(prep)).toBe('3 việc · 1 quyết định');
    const copied = formatHomePrepForCopy(prep, Date.UTC(2026, 11, 17, 17, 0, 0));
    expect(copied).toBe(
      [
        'Chuẩn bị họp: Họp giao ban tuần trước (12/12/2026)',
        '',
        'Việc còn dở:',
        '- Gửi báo giá (Hạn 17/12/2026, Quá hạn)',
        '- Gọi khách hàng',
        '- Kiểm tra kho',
        '',
        'Quyết định buổi trước:',
        '- Chốt giá Q1',
      ].join('\n'),
    );
    expect(copied).not.toMatch(/[\u2028\u2029\u202E]/);
  });

  it('returns empty string from formatHomePrepForCopy and formatPrepSummaryCounts when all prep items sanitize to empty or are non-arrays', () => {
    const emptyPrep: HomeAgendaPrep = {
      agendaId: AGENDA_UUID,
      previousMeetingId: PREV_MEETING_UUID,
      previousMeetingTitle: 'Họp nhanh',
      previousMeetingDate: '2026-12-11T02:00:00.000Z',
      openActions: [{ title: '  \u202E\u2028\uD800  ', dueDate: null }],
      decisions: ['   ', '\u0000\u2029'],
    };

    expect(formatPrepSummaryCounts(emptyPrep)).toBe('');
    expect(formatHomePrepForCopy(emptyPrep)).toBe('');

    const malformedPrep = {
      agendaId: AGENDA_UUID,
      previousMeetingId: PREV_MEETING_UUID,
      previousMeetingTitle: 'Họp lỗi kiểu dữ liệu',
      previousMeetingDate: '2026-12-11T02:00:00.000Z',
      openActions: 'not-an-array',
      decisions: { bad: true },
    } as unknown as HomeAgendaPrep;

    expect(formatPrepSummaryCounts(malformedPrep)).toBe('');
    expect(formatHomePrepForCopy(malformedPrep)).toBe('');
    expect(formatPrepSummaryCounts(null as unknown as HomeAgendaPrep)).toBe('');
    expect(formatHomePrepForCopy(null as unknown as HomeAgendaPrep)).toBe('');
  });

  it('guards countHomeRecentMeetings, filterHomeRecentMeetings, and recomputeUpcomingEventCountdowns against non-array inputs', () => {
    for (const bad of [null, undefined, 'not-an-array', 42, {}]) {
      expect(countHomeRecentMeetings(bad as unknown as readonly HomeRecentMeeting[])).toEqual({
        all: 0,
        ready: 0,
        processing: 0,
        error: 0,
      });
      expect(filterHomeRecentMeetings(bad as unknown as readonly HomeRecentMeeting[], 'all')).toEqual([]);
      expect(filterHomeRecentMeetings(bad as unknown as readonly HomeRecentMeeting[], 'ready')).toEqual([]);
      expect(recomputeUpcomingEventCountdowns(bad as unknown as readonly HomeUpcomingEvent[], Date.now())).toEqual([]);
    }

    const mixed = [
      null,
      undefined,
      { status: 'completed' },
      { status: 'processing' },
      { status: 'error' },
    ] as unknown as readonly Pick<HomeRecentMeeting, 'status'>[];

    expect(countHomeRecentMeetings(mixed)).toEqual({ all: 3, ready: 1, processing: 1, error: 1 });
    expect(filterHomeRecentMeetings(mixed, 'all')).toHaveLength(3);
    expect(filterHomeRecentMeetings(mixed, 'ready')).toHaveLength(1);
    expect(filterHomeRecentMeetings(mixed, 'error')).toHaveLength(1);
  });

  it('keeps home-model.ts free of runtime ES imports and em dashes', () => {
    const src = readFileSync(fileURLToPath(new URL('../src/capture/ui/home-model.ts', import.meta.url)), 'utf8');
    expect(stripTypeScriptTypes(src, { mode: 'strip' })).not.toMatch(/^\s*import\b/m);
    expect(src).not.toContain('\u2014');
  });
});

describe('home-model active-meeting quick-start card (#12818)', () => {
  it('sanitizes detectedMeeting when signed in and idle, and omits it when signed out, recording, or malformed', () => {
    const idleView = buildHomeViewState(signedInSpec(), {
      detectedMeeting: {
        key: 'browser:google meet\u202E',
        pid: 4242,
        appName: 'Google\u2028Meet',
        label: 'Google Meet: Họp\u202E khách hàng\u0007',
        activeCall: true,
      },
    });
    expect(idleView.detectedMeeting).toEqual({
      key: 'browser:google meet',
      pid: 4242,
      appName: 'Google Meet',
      label: 'Google Meet: Họp khách hàng',
      activeCall: true,
    });

    // Signed-out state always wipes detectedMeeting.
    const signedOutSpec = describeTray(baseModel({ auth: { kind: 'signed-out' } }));
    const signedOutView = buildHomeViewState(signedOutSpec, {
      detectedMeeting: {
        key: 'zoom:zoom',
        pid: 100,
        appName: 'Zoom',
        label: 'Zoom: Zoom Meeting',
        activeCall: true,
      },
    });
    expect(signedOutView.detectedMeeting).toBeUndefined();

    // Active recording (!canRecord) omits detectedMeeting so the Home card never appears mid-call.
    const recordingSpec = describeTray(
      baseModel({
        auth: { kind: 'signed-in', orgSlug: 'dos', online: true, persisted: true },
        capture: {
          enabled: true,
          reconnectNeeded: false,
          agendaEnabled: true,
          phase: 'recording',
          meetingTitle: 'Đang ghi',
          elapsedMs: 12_000,
          detectedApp: null,
          warning: null,
        },
      }),
    );
    const recordingView = buildHomeViewState(recordingSpec, {
      detectedMeeting: {
        key: 'zoom:zoom',
        pid: 100,
        appName: 'Zoom',
        label: 'Zoom: Zoom Meeting',
        activeCall: true,
      },
    });
    expect(recordingView.detectedMeeting).toBeUndefined();

    // Invalid PID or throwing getters fail closed and omit detectedMeeting cleanly.
    const badPidView = buildHomeViewState(signedInSpec(), {
      detectedMeeting: {
        key: 'zoom:zoom',
        pid: -5,
        appName: 'Zoom',
        label: 'Zoom',
        activeCall: true,
      },
    });
    expect(badPidView.detectedMeeting).toBeUndefined();

    const throwingPid = { key: 'zoom:zoom', appName: 'Zoom', label: 'Zoom', activeCall: true } as unknown as {
      key: string;
      pid: number;
      appName: string;
      label: string;
      activeCall: boolean;
    };
    Object.defineProperty(throwingPid, 'pid', {
      get() {
        throw new Error('pid boom');
      },
    });
    expect(buildHomeViewState(signedInSpec(), { detectedMeeting: throwingPid }).detectedMeeting).toBeUndefined();

    // A throwing label getter falls back cleanly to appName without crashing.
    const throwingLabel = { key: 'zoom:zoom', pid: 101, appName: 'Zoom', activeCall: false } as unknown as {
      key: string;
      pid: number;
      appName: string;
      label: string;
      activeCall: boolean;
    };
    Object.defineProperty(throwingLabel, 'label', {
      get() {
        throw new Error('label boom');
      },
    });
    expect(buildHomeViewState(signedInSpec(), { detectedMeeting: throwingLabel }).detectedMeeting).toEqual({
      key: 'zoom:zoom',
      pid: 101,
      appName: 'Zoom',
      label: 'Zoom',
      activeCall: false,
    });
  });
});
