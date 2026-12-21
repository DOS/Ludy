// SPDX-License-Identifier: AGPL-3.0-only
// Hardening unit tests for Desktop Home view-model: invisible-char hygiene, getter-safe parsing,
// TrayIcon/TrayItemId/macPermissions allowlisting, primary action ordering, countdown/metric bounds,
// and prep UUID scrubbing + deduplication (#11364).
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  MAX_COUNTDOWN_MINUTES,
  MAX_HOME_UPCOMING_EVENTS,
  MAX_RECENT_LENGTH_SECONDS,
  MAX_RECORDED_AT_MS,
  buildHomeViewState,
  cleanInlineText,
  countHomeRecentMeetings,
  filterHomeRecentMeetings,
  formatHomePrepForCopy,
  formatPrepSummaryCounts,
  formatUpcomingCountdown,
  parseStrictIsoDay,
  parseStrictIsoTimestamp,
  recomputeUpcomingEventCountdowns,
  type HomeAgendaPrep,
  type HomeMacPermissions,
  type HomeRecentMeeting,
  type HomeUpcomingEvent,
  type HomeViewContext,
} from '../src/capture/ui/home-model.ts';
import type { TraySpec } from '../src/tray-model.ts';

const AGENDA_UUID = '11111111-1111-4111-8111-111111111111';
const PREV_MEETING_UUID = '22222222-2222-4222-8222-222222222222';
const RECENT_UUID_A = '33333333-3333-4333-8333-333333333333';
const RECENT_UUID_B = '44444444-4444-4444-8444-444444444444';
const RECENT_UUID_C = '55555555-5555-4555-8555-555555555555';
const EMBEDDED_UUID_UPPER = 'AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE';

const signedInSpec = (items: TraySpec['items'] = []): TraySpec => ({
  icon: 'signed-in',
  tooltip: 'Ludy',
  items,
});

const INVISIBLE_PAYLOAD =
  '\u00AD\u034F\u115F\u1160\u180E\u200B\u200C\u200D\u2060\u2800\u3164\uFEFF\uFFA0\uFFF9\uFFFA\uFFFB\u{E0000}\u{E0041}\u{E007F}';

describe('home-model invisible Unicode hygiene and grapheme-safe truncation (#11364)', () => {
  it('strips all invisible format, filler, tag, and non-emoji ZWJ chars while preserving valid emoji ZWJ sequences', () => {
    expect(cleanInlineText(INVISIBLE_PAYLOAD, 160)).toBe('');
    expect(cleanInlineText(`  ${INVISIBLE_PAYLOAD}Họp${INVISIBLE_PAYLOAD} tuần  `, 160)).toBe('Họp tuần');

    // Valid emoji ZWJ sequences survive intact.
    const family = '👨‍👩‍👧‍👦';
    const technologist = '👩🏽‍💻';
    const heartOnFire = '❤️‍🔥';
    const healthWorker = '👩‍⚕️';
    const rainbowFlag = '🏳️‍🌈';
    expect(cleanInlineText(`Nhóm ${family} ${technologist} ${heartOnFire} ${healthWorker} ${rainbowFlag}`, 160)).toBe(
      `Nhóm ${family} ${technologist} ${heartOnFire} ${healthWorker} ${rainbowFlag}`,
    );

    // Non-emoji ZWJ (leading, trailing, text-interior, repeated) is stripped.
    expect(cleanInlineText('\u200DA\u200DB\u200D', 160)).toBe('AB');
    expect(cleanInlineText('\u200D👨‍💻\u200D', 160)).toBe('👨‍💻');
    expect(cleanInlineText('👨\u200D\u200D💻', 160)).toBe('👨💻');
    expect(cleanInlineText('Họp\u200Dnhanh', 160)).toBe('Họpnhanh');
  });

  it('truncates safely on grapheme boundaries without leaving dangling ZWJ or broken combining marks', () => {
    // Truncating mid-ZWJ family emoji (7 code points) drops the partial grapheme cleanly.
    const familyCut = cleanInlineText('Hi 👨‍👩‍👧‍👦', 5);
    expect(familyCut).toBe('Hi');
    expect(familyCut).not.toContain('\u200D');
    expect(familyCut.isWellFormed()).toBe(true);

    expect(cleanInlineText('👨‍👩‍👧‍👦', 3)).toBe('');

    // Non-composing base + combining mark cluster is not split at the limit.
    const combiningCut = cleanInlineText('Ax\u0301', 2);
    expect(combiningCut).toBe('A');
    expect(combiningCut).not.toContain('\u0301');

    // Combining flood on a single grapheme fails closed to empty when exceeding budget.
    expect(cleanInlineText(`x${'\u0301'.repeat(500)}`, 10)).toBe('');

    // NFC Vietnamese accents and astral emojis still obey exact code-point limits.
    expect(cleanInlineText('Ho\u0323p tua\u0302\u0300n', 16)).toBe('Họp tuần');
    expect(cleanInlineText(`${'A'.repeat(159)}🚀tail`, 160)).toBe(`${'A'.repeat(159)}🚀`);
    expect(cleanInlineText('abc', Number.NaN)).toBe('');
    expect(cleanInlineText('abc', 0)).toBe('');
  });

  it('falls back or omits invisible-only event titles, recent titles, action labels, and prep items', () => {
    const nowMs = Date.UTC(2026, 11, 18, 2, 0, 0);
    const view = buildHomeViewState(
      signedInSpec([
        { kind: 'status', label: INVISIBLE_PAYLOAD },
        { kind: 'action', id: 'record', label: INVISIBLE_PAYLOAD, enabled: true },
        { kind: 'action', id: 'open', label: `Mở${INVISIBLE_PAYLOAD} Ludy`, enabled: true },
      ]),
      {
        agendaEnabled: true,
        nowMs,
        upcomingEvents: [
          {
            id: INVISIBLE_PAYLOAD,
            title: 'Bị loại vì ID ẩn',
            startsAt: '2026-12-18T03:00:00.000Z',
            endsAt: '2026-12-18T03:30:00.000Z',
            joinHost: null,
          },
          {
            id: AGENDA_UUID,
            title: INVISIBLE_PAYLOAD,
            startsAt: '2026-12-18T03:00:00.000Z',
            endsAt: '2026-12-18T03:30:00.000Z',
            joinHost: INVISIBLE_PAYLOAD,
          },
        ],
        agendaPrep: [
          {
            agendaId: AGENDA_UUID,
            previousMeetingId: PREV_MEETING_UUID,
            previousMeetingTitle: 'Họp tuần trước',
            previousMeetingDate: '2026-12-11T02:00:00.000Z',
            decisions: [INVISIBLE_PAYLOAD, `Chốt${INVISIBLE_PAYLOAD} ngân sách`],
            openActions: [
              { title: INVISIBLE_PAYLOAD, dueDate: '2026-12-17' },
              { title: `Gửi${INVISIBLE_PAYLOAD} hợp đồng`, dueDate: null },
            ],
          },
        ],
        recentMeetings: [
          {
            meetingId: RECENT_UUID_A,
            title: INVISIBLE_PAYLOAD,
            recordedAtMs: nowMs - 60_000,
            lengthSeconds: 120,
            status: 'completed',
          },
        ],
      },
    );

    expect(view.statusLines).toEqual([]);
    expect(view.canRecord).toBe(false);
    expect(view.primaryActions).toEqual([]);
    expect(view.secondaryActions).toEqual([{ id: 'open', label: 'Mở Ludy', enabled: true, tone: 'secondary' }]);
    expect(view.upcomingEvents).toHaveLength(1);
    expect(view.upcomingEvents[0]?.title).toBe('Sự kiện lịch');
    expect(view.upcomingEvents[0]?.joinHost).toBeNull();
    expect(view.upcomingEvents[0]?.prep?.decisions).toEqual(['Chốt ngân sách']);
    expect(view.upcomingEvents[0]?.prep?.openActions).toEqual([{ title: 'Gửi hợp đồng', dueDate: null }]);
    expect(view.recentMeetings).toHaveLength(1);
    expect(view.recentMeetings[0]?.title).toBe('Cuộc họp');
  });
});

describe('home-model getter-safe parsing and fail-closed validation (#11364)', () => {
  it('fails closed on null, primitive, array, or bogus TrayIcon/context/macPermissions inputs', () => {
    for (const badSpec of [null, undefined, 42, 'bad', []]) {
      const view = buildHomeViewState(badSpec as unknown as TraySpec, null as unknown as HomeViewContext);
      expect(view).toEqual({
        icon: 'signed-out',
        statusLines: [],
        primaryActions: [],
        secondaryActions: [],
        agendaEnabled: false,
        upcomingEvents: [],
        recentMeetings: [],
        recentRefreshing: false,
        canRecord: false,
        macPermissions: null,
      });
    }

    // Invalid TrayIcon fails closed to 'signed-out' and wipes tenant context + canRecord.
    const bogusIconView = buildHomeViewState(
      {
        icon: 'superuser' as unknown as TraySpec['icon'],
        tooltip: 'Ludy',
        items: [{ kind: 'action', id: 'record', label: 'Ghi âm', enabled: true }],
      },
      {
        agendaEnabled: true,
        recentRefreshing: true,
        upcomingEvents: [
          {
            id: AGENDA_UUID,
            title: 'Họp mật',
            startsAt: '2026-12-18T03:00:00.000Z',
            endsAt: '2026-12-18T03:30:00.000Z',
            joinHost: null,
          },
        ],
        recentMeetings: [
          {
            meetingId: RECENT_UUID_A,
            title: 'Bản ghi mật',
            recordedAtMs: Date.UTC(2026, 11, 18, 1, 0, 0),
            lengthSeconds: 60,
            status: 'completed',
          },
        ],
      },
    );
    expect(bogusIconView.icon).toBe('signed-out');
    expect(bogusIconView.statusLines).toEqual([]);
    expect(bogusIconView.primaryActions).toEqual([]);
    expect(bogusIconView.secondaryActions).toEqual([]);
    expect(bogusIconView.canRecord).toBe(false);
    expect(bogusIconView.agendaEnabled).toBe(false);
    expect(bogusIconView.upcomingEvents).toEqual([]);
    expect(bogusIconView.recentMeetings).toEqual([]);
    expect(bogusIconView.recentRefreshing).toBe(false);

    // Invalid macPermissions shapes fail closed to null; unknown mic status normalizes to 'unknown'.
    for (const badPerms of [null, undefined, 'granted', 123, [], {}, { unrelated: true }]) {
      const view = buildHomeViewState(signedInSpec(), {
        macPermissions: badPerms as unknown as HomeMacPermissions,
      });
      expect(view.macPermissions).toBeNull();
    }

    const normalizedPermsView = buildHomeViewState(signedInSpec(), {
      macPermissions: {
        microphone: 'bogus-mic-state' as unknown as HomeMacPermissions['microphone'],
        coreAudioSupported: true,
        helperInstalled: 'yes' as unknown as boolean,
      },
    });
    expect(normalizedPermsView.macPermissions).toEqual({
      microphone: 'unknown',
      coreAudioSupported: true,
      helperInstalled: false,
    });
  });

  it('never throws on throwing property or array element getters across all exported functions', () => {
    const throwingObject = (keys: string[]): Record<string, unknown> => {
      const obj: Record<string, unknown> = {};
      for (const k of keys) {
        Object.defineProperty(obj, k, {
          enumerable: true,
          get() {
            throw new Error(`getter-boom:${k}`);
          },
        });
      }
      return obj;
    };

    const specWithThrowingGetters = throwingObject(['icon', 'items']) as unknown as TraySpec;
    const contextWithThrowingGetters = throwingObject([
      'agendaEnabled',
      'upcomingEvents',
      'agendaPrep',
      'recentMeetings',
      'recentRefreshing',
      'macPermissions',
      'nowMs',
    ]) as unknown as HomeViewContext;

    expect(() => buildHomeViewState(specWithThrowingGetters, contextWithThrowingGetters)).not.toThrow();
    expect(buildHomeViewState(specWithThrowingGetters, contextWithThrowingGetters).icon).toBe('signed-out');

    // Mixed array with throwing element getter still preserves valid sibling items.
    const mixedItems: unknown[] = [
      undefined,
      { kind: 'status', label: 'Ổn định' },
      throwingObject(['kind', 'id', 'label', 'enabled']),
      { kind: 'action', id: 'open', label: 'Mở Ludy', enabled: true },
    ];
    Object.defineProperty(mixedItems, '0', {
      enumerable: true,
      get() {
        throw new Error('element-0-boom');
      },
    });

    const partialThrowingPerms: Record<string, unknown> = {
      microphone: 'granted',
      helperInstalled: true,
    };
    Object.defineProperty(partialThrowingPerms, 'coreAudioSupported', {
      enumerable: true,
      get() {
        throw new Error('coreaudio-boom');
      },
    });

    const partialView = buildHomeViewState(
      { icon: 'signed-in', tooltip: 'Ludy', items: mixedItems as TraySpec['items'] },
      { macPermissions: partialThrowingPerms as unknown as HomeMacPermissions },
    );
    expect(partialView.statusLines).toEqual(['Ổn định']);
    expect(partialView.secondaryActions).toEqual([{ id: 'open', label: 'Mở Ludy', enabled: true, tone: 'secondary' }]);
    expect(partialView.macPermissions).toEqual({
      microphone: 'granted',
      coreAudioSupported: false,
      helperInstalled: true,
    });

    // Throwing getters in formatPrepSummaryCounts, formatHomePrepForCopy, recomputeUpcomingEventCountdowns,
    // countHomeRecentMeetings, and filterHomeRecentMeetings.
    const throwingPrep = throwingObject([
      'agendaId',
      'previousMeetingId',
      'previousMeetingTitle',
      'previousMeetingDate',
      'decisions',
      'openActions',
    ]) as unknown as HomeAgendaPrep;
    expect(formatPrepSummaryCounts(throwingPrep)).toBe('');
    expect(formatHomePrepForCopy(throwingPrep, Date.UTC(2026, 11, 18, 2, 0, 0))).toBe('');

    const throwingAction = throwingObject(['title', 'dueDate', 'overdue']);
    const prepWithThrowingAction = {
      agendaId: AGENDA_UUID,
      previousMeetingId: PREV_MEETING_UUID,
      previousMeetingTitle: 'Họp tuần',
      previousMeetingDate: '2026-12-11T02:00:00.000Z',
      decisions: ['Chốt giá'],
      openActions: [throwingAction, { title: 'Gửi hợp đồng', dueDate: '2026-12-17' }],
    } as unknown as HomeAgendaPrep;

    expect(formatPrepSummaryCounts(prepWithThrowingAction)).toBe('1 việc · 1 quyết định');
    expect(formatHomePrepForCopy(prepWithThrowingAction, Date.UTC(2026, 11, 18, 2, 0, 0))).toContain(
      '- Gửi hợp đồng (Hạn 17/12/2026, Quá hạn)',
    );

    const throwingEvent = throwingObject([
      'id',
      'title',
      'startsAt',
      'endsAt',
      'joinHost',
      'imminent',
      'countdown',
      'prep',
    ]) as unknown as HomeUpcomingEvent;
    const recomputed = recomputeUpcomingEventCountdowns(
      [
        throwingEvent,
        {
          id: AGENDA_UUID,
          title: 'Họp sáng',
          startsAt: '2026-12-18T02:03:00.000Z',
          endsAt: '2026-12-18T02:30:00.000Z',
          joinHost: null,
          prep: throwingPrep,
        },
      ],
      Date.UTC(2026, 11, 18, 2, 0, 0),
    );
    expect(recomputed).toHaveLength(2);
    expect(recomputed[0]?.title).toBe('Sự kiện lịch');
    expect(recomputed[1]?.countdown).toEqual({ kind: 'imminent', label: 'Còn 3 phút', tone: 'warn' });
    expect(recomputed[1]?.prep?.openActions).toEqual([]);

    const throwingMeeting = throwingObject(['status']) as unknown as Pick<HomeRecentMeeting, 'status'>;
    expect(countHomeRecentMeetings([throwingMeeting, { status: 'completed' }])).toEqual({
      all: 2,
      ready: 1,
      processing: 1,
      error: 0,
    });
    expect(filterHomeRecentMeetings([throwingMeeting, { status: 'completed' }], 'ready')).toHaveLength(1);
  });
});

describe('home-model TrayItemId allowlist, deduplication, and PRIMARY_ORDER sorting (#11364)', () => {
  it('drops unknown TrayItemIds, deduplicates action IDs, and sorts primaryActions by PRIMARY_ORDER', () => {
    const view = buildHomeViewState(
      signedInSpec([
        { kind: 'action', id: 'evil-action' as unknown as 'open', label: 'Lệnh lạ', enabled: true },
        { kind: 'action', id: '__proto__' as unknown as 'open', label: 'Proto', enabled: true },
        { kind: 'action', id: 'restart', label: 'Khởi động lại', enabled: true },
        { kind: 'action', id: 'retry-recordings', label: 'Tải lại bản ghi', enabled: true },
        { kind: 'action', id: 'reconnect-d3', label: 'Kết nối lại thông báo', enabled: true },
        { kind: 'action', id: 'reconnect-capture', label: 'Kết nối lại ghi âm', enabled: true },
        { kind: 'action', id: 'cancel-sign-in', label: 'Hủy đăng nhập', enabled: true },
        { kind: 'action', id: 'sign-in', label: 'Đăng nhập', enabled: true },
        { kind: 'action', id: 'record', label: '   ', enabled: false },
        { kind: 'action', id: 'record', label: 'Ghi âm bị tắt trước', enabled: false },
        { kind: 'action', id: 'record', label: 'Ghi âm trùng bật sau', enabled: true },
        { kind: 'action', id: 'stop-record', label: 'Dừng ghi âm', enabled: true },
        { kind: 'action', id: 'resume-record', label: 'Tiếp tục ghi âm', enabled: true },
        { kind: 'action', id: 'resume-record', label: 'Tiếp tục trùng', enabled: false },
        { kind: 'action', id: 'open', label: 'Mở Ludy', enabled: true },
        { kind: 'action', id: 'open', label: 'Mở Ludy trùng', enabled: false },
        { kind: 'action', id: 'quit', label: 'Thoát', enabled: true },
      ]),
    );

    expect(view.primaryActions.map((a) => a.id)).toEqual([
      'resume-record',
      'stop-record',
      'record',
      'sign-in',
      'cancel-sign-in',
      'reconnect-capture',
      'reconnect-d3',
      'retry-recordings',
      'restart',
    ]);
    // First valid 'record' had enabled: false; duplicate enabled: true must not override it or flip canRecord.
    expect(view.primaryActions.find((a) => a.id === 'record')).toEqual({
      id: 'record',
      label: 'Ghi âm bị tắt trước',
      enabled: false,
      tone: 'primary',
    });
    expect(view.canRecord).toBe(false);
    expect(view.primaryActions.find((a) => a.id === 'resume-record')?.label).toBe('Tiếp tục ghi âm');
    expect(view.secondaryActions.map((a) => ({ id: a.id, label: a.label }))).toEqual([
      { id: 'open', label: 'Mở Ludy' },
      { id: 'quit', label: 'Thoát' },
    ]);
  });
});

describe('home-model recompute guards, prep action filtering, and countdown/metric bounds (#11364)', () => {
  it('preserves existing valid countdowns on non-finite nowMs, caps at MAX_HOME_UPCOMING_EVENTS, and filters non-object prep actions', () => {
    const cleanPrep: HomeAgendaPrep = {
      agendaId: AGENDA_UUID,
      previousMeetingId: PREV_MEETING_UUID,
      previousMeetingTitle: 'Họp tuần',
      previousMeetingDate: '2026-12-11T02:00:00.000Z',
      decisions: ['Chốt giá'],
      openActions: [{ title: 'Gửi hợp đồng', dueDate: '2026-12-20', overdue: false }],
    };

    const existingEvent: HomeUpcomingEvent = {
      id: AGENDA_UUID,
      title: 'Họp sắp tới',
      startsAt: '2026-12-18T10:00:00.000Z',
      endsAt: '2026-12-18T10:30:00.000Z',
      joinHost: 'meet.google.com',
      imminent: true,
      countdown: { kind: 'imminent', label: 'Còn 3 phút', tone: 'warn' },
      prep: cleanPrep,
    };

    for (const badNow of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1e308]) {
      const preserved = recomputeUpcomingEventCountdowns([existingEvent], badNow);
      expect(preserved).toHaveLength(1);
      expect(preserved[0]?.imminent).toBe(true);
      expect(preserved[0]?.countdown).toEqual({ kind: 'imminent', label: 'Còn 3 phút', tone: 'warn' });
      expect(preserved[0]?.prep).toBe(cleanPrep);
    }

    // Invalid existing countdown is still sanitized away on non-finite nowMs.
    const badCountdownRes = recomputeUpcomingEventCountdowns(
      [
        {
          ...existingEvent,
          countdown: { kind: 'bogus' as 'imminent', label: 'Hack', tone: 'warn' },
        },
      ],
      Number.NaN,
    );
    expect(badCountdownRes[0]?.countdown).toBeUndefined();

    // Enforces MAX_HOME_UPCOMING_EVENTS cap.
    const eightEvents: HomeUpcomingEvent[] = Array.from({ length: 8 }, (_, idx) => ({
      id: `evt-${idx}`,
      title: `Sự kiện ${idx}`,
      startsAt: '2026-12-18T10:00:00.000Z',
      endsAt: '2026-12-18T10:30:00.000Z',
      joinHost: null,
    }));
    const capped = recomputeUpcomingEventCountdowns(eightEvents, Date.UTC(2026, 11, 18, 9, 55, 0));
    expect(capped).toHaveLength(MAX_HOME_UPCOMING_EVENTS);
    expect(capped.map((e) => e.id)).toEqual(['evt-0', 'evt-1', 'evt-2', 'evt-3', 'evt-4']);

    // Filters non-object action entries in recomputePrepOverdue for both finite and non-finite nowMs.
    const dirtyPrep: HomeAgendaPrep = {
      ...cleanPrep,
      openActions: [
        null as unknown as HomeAgendaPrep['openActions'][number],
        undefined as unknown as HomeAgendaPrep['openActions'][number],
        'junk' as unknown as HomeAgendaPrep['openActions'][number],
        42 as unknown as HomeAgendaPrep['openActions'][number],
        [] as unknown as HomeAgendaPrep['openActions'][number],
        { title: 'Việc hợp lệ', dueDate: '2026-12-17', overdue: false },
      ],
    };
    const cleanedFinite = recomputeUpcomingEventCountdowns(
      [{ ...existingEvent, prep: dirtyPrep }],
      Date.UTC(2026, 11, 18, 2, 0, 0),
    );
    expect(cleanedFinite[0]?.prep?.openActions).toEqual([
      { title: 'Việc hợp lệ', dueDate: '2026-12-17', overdue: true },
    ]);

    const cleanedNan = recomputeUpcomingEventCountdowns([{ ...existingEvent, prep: dirtyPrep }], Number.NaN);
    expect(cleanedNan[0]?.prep?.openActions).toEqual([
      { title: 'Việc hợp lệ', dueDate: '2026-12-17', overdue: false },
    ]);
  });

  it('clamps extreme countdowns and recent-meeting recordedAtMs/lengthSeconds to finite safe ranges', () => {
    // Extreme future start clamps to MAX_COUNTDOWN_MINUTES (9999 hours).
    const farFuture = formatUpcomingCountdown(
      '9999-12-31T23:59:59.000Z',
      '9999-12-31T23:59:59.999Z',
      Date.UTC(2026, 11, 18, 0, 0, 0),
    );
    expect(farFuture).toEqual({
      kind: 'upcoming',
      label: `Còn ${Math.floor(MAX_COUNTDOWN_MINUTES / 60)} giờ`,
      tone: 'info',
    });

    // Out-of-range clocks fail closed to null (never Infinity/NaN labels).
    expect(formatUpcomingCountdown('2026-12-18T10:00:00.000Z', '2026-12-18T10:30:00.000Z', -Number.MAX_VALUE)).toBeNull();
    expect(formatUpcomingCountdown('2026-12-18T10:00:00.000Z', '2026-12-18T10:30:00.000Z', 1e20)).toBeNull();

    // sanitizeRecentMeetings clamps extreme recordedAtMs and lengthSeconds.
    const view = buildHomeViewState(signedInSpec(), {
      recentMeetings: [
        {
          meetingId: RECENT_UUID_A,
          title: 'Họp giá trị cực lớn',
          recordedAtMs: Number.MAX_SAFE_INTEGER,
          lengthSeconds: 1e9,
          status: 'completed',
        },
        {
          meetingId: RECENT_UUID_B,
          title: 'Họp giá trị âm và NaN',
          recordedAtMs: -500,
          lengthSeconds: Number.NaN,
          status: 'processing',
        },
        {
          meetingId: RECENT_UUID_C,
          title: 'Họp giá trị vô cực',
          recordedAtMs: Number.POSITIVE_INFINITY,
          lengthSeconds: Number.POSITIVE_INFINITY,
          status: 'error',
        },
      ],
    });

    expect(view.recentMeetings).toEqual([
      {
        meetingId: RECENT_UUID_A,
        title: 'Họp giá trị cực lớn',
        recordedAtMs: MAX_RECORDED_AT_MS,
        lengthSeconds: MAX_RECENT_LENGTH_SECONDS,
        status: 'completed',
      },
      {
        meetingId: RECENT_UUID_B,
        title: 'Họp giá trị âm và NaN',
        recordedAtMs: 0,
        lengthSeconds: 0,
        status: 'processing',
      },
      {
        meetingId: RECENT_UUID_C,
        title: 'Họp giá trị vô cực',
        recordedAtMs: 0,
        lengthSeconds: 0,
        status: 'error',
      },
    ]);
    expect(Number.isNaN(new Date(view.recentMeetings[0]!.recordedAtMs).getTime())).toBe(false);
  });
});

describe('home-model prep UUID scrubbing, deduplication, and strict Gregorian parity (#11364)', () => {
  it('scrubs embedded UUIDs and deduplicates normalized action/decision lines in formatHomePrepForCopy', () => {
    const nowMs = Date.UTC(2026, 11, 17, 17, 0, 0); // 2026-12-18 00:00:00 ICT
    const prep: HomeAgendaPrep = {
      agendaId: AGENDA_UUID,
      previousMeetingId: PREV_MEETING_UUID,
      previousMeetingTitle: `Họp tuần (${AGENDA_UUID}) với khách hàng`,
      previousMeetingDate: '2026-12-11T02:00:00.000Z',
      openActions: [
        { title: AGENDA_UUID, dueDate: '2026-12-17' },
        { title: `Gửi hợp đồng (${PREV_MEETING_UUID})`, dueDate: '2026-12-17' },
        { title: `gửi\u200B  hợp đồng [${EMBEDDED_UUID_UPPER}]`, dueDate: '2026-12-17' },
        { title: 'Gửi hợp đồng', dueDate: '2026-12-24' },
        { title: `Kiểm tra kho 11111111\u200B-1111-4111-8111-111111111111`, dueDate: null },
      ],
      decisions: [
        PREV_MEETING_UUID,
        `Chốt giá Q1 {${EMBEDDED_UUID_UPPER}}`,
        'chốt   giá Q1',
        `Mở kho Q7 ${RECENT_UUID_A}`,
        `Mở kho Q7 (${RECENT_UUID_B})`,
        'Ký biên bản tuần sau',
      ],
    };

    const copied = formatHomePrepForCopy(prep, nowMs);
    expect(copied).toBe(
      [
        'Chuẩn bị họp: Họp tuần với khách hàng (11/12/2026)',
        '',
        'Việc còn dở:',
        '- Gửi hợp đồng (Hạn 17/12/2026, Quá hạn)',
        '- Gửi hợp đồng (Hạn 24/12/2026)',
        '- Kiểm tra kho',
        '',
        'Quyết định buổi trước:',
        '- Chốt giá Q1',
        '- Mở kho Q7',
        '- Ký biên bản tuần sau',
      ].join('\n'),
    );
    expect(copied).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);

    // UUID-only title falls back to default; UUID-only actions & decisions return ''.
    const uuidOnlyPrep: HomeAgendaPrep = {
      agendaId: AGENDA_UUID,
      previousMeetingId: PREV_MEETING_UUID,
      previousMeetingTitle: AGENDA_UUID,
      previousMeetingDate: '2026-12-11T02:00:00.000Z',
      openActions: [{ title: `(${PREV_MEETING_UUID})`, dueDate: null }],
      decisions: [`[${EMBEDDED_UUID_UPPER}]`],
    };
    expect(formatHomePrepForCopy(uuidOnlyPrep, nowMs)).toBe('');

    const uuidTitleOnlyPrep: HomeAgendaPrep = {
      ...uuidOnlyPrep,
      decisions: [`${'A'.repeat(130)} ${PREV_MEETING_UUID}`],
    };
    const boundaryCopied = formatHomePrepForCopy(uuidTitleOnlyPrep, nowMs);
    expect(boundaryCopied.startsWith('Chuẩn bị họp: Cuộc họp (11/12/2026)\n')).toBe(true);
    expect(boundaryCopied).toContain(`- ${'A'.repeat(130)}`);
    expect(boundaryCopied).not.toContain('22222222');
  });

  it('preserves year >= 1 strict Gregorian parsing and zero runtime imports / zero em dashes', () => {
    expect(parseStrictIsoDay('0001-01-01')).toBe('0001-01-01');
    expect(parseStrictIsoDay('0004-02-29')).toBe('0004-02-29');
    expect(parseStrictIsoDay('0000-01-01')).toBeNull();
    expect(parseStrictIsoTimestamp('0001-01-01T00:00:00Z')).not.toBeNull();
    expect(parseStrictIsoTimestamp('0000-01-01T00:00:00Z')).toBeNull();

    const src = readFileSync(fileURLToPath(new URL('../src/capture/ui/home-model.ts', import.meta.url)), 'utf8');
    expect(stripTypeScriptTypes(src, { mode: 'strip' })).not.toMatch(/^\s*import\b/m);
    expect(src).not.toContain('\u2014');
  });
});
