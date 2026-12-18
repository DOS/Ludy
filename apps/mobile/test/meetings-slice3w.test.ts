// SPDX-License-Identifier: AGPL-3.0-only
// Comprehensive unit and hygiene tests for Mobile Meetings Slice 3w (#9769, Refs #4889):
// (1) Today Hub helpers, duration formatting, safe join URLs, and Today Facts sanitization,
// (2) Personal Morning Briefing & Monday Weekly Digest schedule builders/clamping/vyLines refine,
// (3) Calendar Connections & Read-Events toggle gating and sanitization,
// (4) Strict viewer/offline/revocation/401/403/domain-error handling across all 7 RPC wrappers,
// (5) React Query prefix eviction (`today`, `morning-notice`, `weekly-notice`, `calendar-connections`),
//     source hygiene (zero em dashes, zero contract-package mentions in src/**, independent action seq refs),
//     and VI/EN i18n parity.

import type { LudyClient } from '@ludy/client';
import { QueryClient } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { MESSAGES } from '../src/i18n.ts';
import {
  loadCalendarConnections,
  loadMeetingsTodayFacts,
  loadMorningNotice,
  loadWeeklyNotice,
  setCalendarReadEvents,
  setMorningNotice,
  setWeeklyNotice,
} from '../src/screens/meetings/actions.ts';
import {
  agendaJoinUrlPlatformLabel,
  buildAgendaSetReadEventsPayload,
  buildCalendarSettingsWebPath,
  buildMorningSetPayload,
  buildWeeklySetPayload,
  canToggleCalendarReadEvents,
  canUsePersonalMeetingSettings,
  clearRevokedMeetingsQueries,
  DEFAULT_NOTICE_TIME_ZONE,
  DIGEST_MINUTE_MAX,
  DIGEST_MINUTE_MIN,
  DIGEST_MINUTE_STEP,
  DIGEST_TIME_PRESETS,
  evictNotFoundMeetingQueries,
  formatMinuteOfDay,
  formatTodayDuration,
  formatTodayEventTimeRange,
  MORNING_DEFAULT_MINUTE,
  resolveDeviceTimeZone,
  safeAgendaJoinUrl,
  safeMeetingErrorKey,
  sanitizeAgendaReadEventsSet,
  sanitizeCalendarConnections,
  sanitizeMeetingsTodayFacts,
  sanitizeMorningNoticeState,
  sanitizeWeeklyNoticeState,
  stepDigestMinute,
  WEEKLY_DEFAULT_MINUTE,
} from '../src/screens/meetings/model.ts';
import { SERVER } from './helpers.ts';

const MOBILE_ROOT = join(import.meta.dirname, '..');

const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const OTHER_SERVER = 'https://other.example.test';
const USER_1 = '00000000-0000-4000-8000-000000000101';
const MEETING_1 = '00000000-0000-4000-8000-000000000201';
const EVENT_1 = '00000000-0000-4000-8000-000000000301';
const EVENT_2 = '00000000-0000-4000-8000-000000000302';
const CONN_1 = '00000000-0000-4000-8000-000000000401';
const CONN_2 = '00000000-0000-4000-8000-000000000402';

function makeDomainError(code: string, status = 422): Error {
  return Object.assign(new Error(code), { code, status });
}

describe('Slice 3w: Today Hub helpers, safe join URLs & sanitization (#9769)', () => {
  it('formats Today Hub durations concisely in VI and EN and handles non-positive/NaN inputs safely', () => {
    expect(formatTodayDuration(0, 'vi')).toBe('0p');
    expect(formatTodayDuration(45, 'vi')).toBe('45p');
    expect(formatTodayDuration(120, 'vi')).toBe('2g');
    expect(formatTodayDuration(95, 'vi')).toBe('1g 35p');
    expect(formatTodayDuration(-10, 'vi')).toBe('0p');
    expect(formatTodayDuration(Number.NaN, 'vi')).toBe('0p');

    expect(formatTodayDuration(0, 'en')).toBe('0m');
    expect(formatTodayDuration(45, 'en')).toBe('45m');
    expect(formatTodayDuration(120, 'en')).toBe('2h');
    expect(formatTodayDuration(95, 'en')).toBe('1h 35m');
  });

  it('formats event start-end time ranges without em dashes and returns empty string on invalid timestamps', () => {
    const formatted = formatTodayEventTimeRange(
      '2026-12-18T02:00:00.000Z',
      '2026-12-18T03:30:00.000Z',
    );
    expect(formatted).toMatch(/^\d{2}:\d{2} - \d{2}:\d{2}$/);
    expect(formatted).not.toContain('\u2014');
    expect(formatTodayEventTimeRange('not-a-date', '2026-12-18T03:30:00.000Z')).toBe('');
  });

  it('validates safe https Meet/Zoom/Teams join URLs and rejects unsafe schemes, ports, credentials, or unknown hosts', () => {
    expect(safeAgendaJoinUrl('https://meet.google.com/abc-defg-hij')).toBe(
      'https://meet.google.com/abc-defg-hij',
    );
    expect(agendaJoinUrlPlatformLabel('https://meet.google.com/abc-defg-hij')).toBe('Google Meet');

    expect(safeAgendaJoinUrl('https://us05web.zoom.us/j/123456789')).toBe(
      'https://us05web.zoom.us/j/123456789',
    );
    expect(agendaJoinUrlPlatformLabel('https://us05web.zoom.us/j/123456789')).toBe('Zoom');

    expect(safeAgendaJoinUrl('https://teams.microsoft.com/l/meetup-join/xyz')).toBe(
      'https://teams.microsoft.com/l/meetup-join/xyz',
    );
    expect(agendaJoinUrlPlatformLabel('https://teams.live.com/meet/123')).toBe('Microsoft Teams');

    // Rejected unsafe URLs
    expect(safeAgendaJoinUrl('http://meet.google.com/abc')).toBeNull();
    expect(safeAgendaJoinUrl('javascript:alert(1)')).toBeNull();
    expect(safeAgendaJoinUrl('https://user:pass@meet.google.com/abc')).toBeNull();
    expect(safeAgendaJoinUrl('https://meet.google.com:8443/abc')).toBeNull();
    expect(safeAgendaJoinUrl('https://meet.google.com./abc')).toBeNull();
    expect(safeAgendaJoinUrl('https://evil.example.com/meet.google.com')).toBeNull();
    expect(agendaJoinUrlPlatformLabel('https://evil.example.com/zoom.us')).toBeNull();
  });

  it('sanitizes meetings.today.facts payloads with deduplication, chronological ordering, and truncation flags', () => {
    expect(sanitizeMeetingsTodayFacts(null)).toBeNull();
    expect(sanitizeMeetingsTodayFacts({ enabled: 'yes', items: [] })).toBeNull();

    expect(
      sanitizeMeetingsTodayFacts({
        enabled: false,
        totalMinutes: 30,
        items: [],
      }),
    ).toEqual({
      enabled: false,
      totalMinutes: 0,
      items: [],
      moreEvents: false,
      briefsFor: null,
    });

    const sanitized = sanitizeMeetingsTodayFacts({
      enabled: true,
      totalMinutes: 105,
      moreEvents: true,
      briefsFor: 20,
      items: [
        {
          event: {
            id: EVENT_2.toUpperCase(),
            title: 'Hop chieu\u0007',
            startsAt: '2026-12-18T07:00:00.000Z',
            endsAt: '2026-12-18T08:00:00.000Z',
            timeZone: 'Asia/Ho_Chi_Minh',
            joinUrl: 'https://zoom.us/j/987654321',
            invitees: 3,
            meetingId: MEETING_1.toUpperCase(),
          },
          brief: { empty: true },
        },
        {
          event: {
            id: EVENT_1,
            title: 'Hop sang',
            startsAt: '2026-12-18T02:00:00.000Z',
            endsAt: '2026-12-18T02:45:00.000Z',
            timeZone: 'Asia/Ho_Chi_Minh',
            joinUrl: 'https://meet.google.com/aaa-bbbb-ccc',
            invitees: 5,
            meetingId: null,
          },
          brief: {
            previous: {
              meetingId: MEETING_1,
              title: 'Hop tuan truoc',
              startedAt: '2026-12-11T02:00:00.000Z',
            },
            decisions: ['Chot bao gia'],
            items: [],
            customer: null,
            deals: [],
            supplier: null,
            receivable: null,
            sign: null,
            empty: false,
          },
        },
        // Duplicate of EVENT_1 should be dropped
        {
          event: {
            id: EVENT_1.toUpperCase(),
            title: 'Duplicate',
            startsAt: '2026-12-18T02:00:00.000Z',
            endsAt: '2026-12-18T02:45:00.000Z',
            timeZone: 'Asia/Ho_Chi_Minh',
            joinUrl: null,
            invitees: 0,
            meetingId: null,
          },
          brief: { empty: true },
        },
        // Invalid event (endsAt before startsAt) should be dropped
        {
          event: {
            id: '00000000-0000-4000-8000-000000000399',
            title: 'Broken',
            startsAt: '2026-12-18T09:00:00.000Z',
            endsAt: '2026-12-18T08:00:00.000Z',
            timeZone: 'Asia/Ho_Chi_Minh',
            joinUrl: null,
            invitees: 0,
            meetingId: null,
          },
          brief: { empty: true },
        },
      ],
    });

    expect(sanitized).not.toBeNull();
    expect(sanitized?.enabled).toBe(true);
    expect(sanitized?.totalMinutes).toBe(105);
    expect(sanitized?.moreEvents).toBe(true);
    expect(sanitized?.briefsFor).toBe(20);
    expect(sanitized?.items.map((entry) => entry.event.id)).toEqual([EVENT_1, EVENT_2]);
    expect(sanitized?.items[0]?.brief.empty).toBe(false);
    expect(sanitized?.items[0]?.brief.previous?.meetingId).toBe(MEETING_1);
    expect(sanitized?.items[1]?.event.title).toBe('Hop chieu');
    expect(sanitized?.items[1]?.event.meetingId).toBe(MEETING_1);
  });
});

describe('Slice 3w: Morning/Weekly Digest schedule builders, clamping & vyLines refine (#9769)', () => {
  it('formats and steps minute-of-day values strictly within 0..1439', () => {
    expect(DIGEST_TIME_PRESETS).toEqual([390, 420, 450, 480, 510, 540]);
    expect(formatMinuteOfDay(0)).toBe('00:00');
    expect(formatMinuteOfDay(MORNING_DEFAULT_MINUTE)).toBe('07:00');
    expect(formatMinuteOfDay(WEEKLY_DEFAULT_MINUTE)).toBe('08:00');
    expect(formatMinuteOfDay(1439)).toBe('23:59');

    expect(stepDigestMinute(DIGEST_MINUTE_MIN, -DIGEST_MINUTE_STEP)).toBe(0);
    expect(stepDigestMinute(DIGEST_MINUTE_MAX, DIGEST_MINUTE_STEP)).toBe(1439);
    expect(stepDigestMinute(420, 15)).toBe(435);
    expect(stepDigestMinute(420, -15)).toBe(405);
    expect(stepDigestMinute(1430, 15)).toBe(1439);
    expect(stepDigestMinute(10, -15)).toBe(0);
  });

  it('enforces vyLines=false whenever disabled or content=count and clamps minutes/timezone cleanly', () => {
    expect(
      buildMorningSetPayload({
        enabled: false,
        minute: 420,
        timeZone: 'Asia/Ho_Chi_Minh',
        language: 'vi',
        content: 'full',
        vyLines: true,
      }),
    ).toEqual({
      enabled: false,
      minute: 420,
      timeZone: 'Asia/Ho_Chi_Minh',
      language: 'vi',
      content: 'full',
      vyLines: false,
    });

    expect(
      buildMorningSetPayload({
        enabled: true,
        minute: -50,
        timeZone: 'Not/A_Zone',
        language: 'en',
        content: 'count',
        vyLines: true,
      }),
    ).toEqual({
      enabled: true,
      minute: 0,
      timeZone: DEFAULT_NOTICE_TIME_ZONE,
      language: 'en',
      content: 'count',
      vyLines: false,
    });

    expect(
      buildMorningSetPayload({
        enabled: true,
        minute: 2000,
        timeZone: 'Asia/Singapore',
        language: 'vi',
        content: 'full',
        vyLines: true,
      }),
    ).toEqual({
      enabled: true,
      minute: 1439,
      timeZone: 'Asia/Singapore',
      language: 'vi',
      content: 'full',
      vyLines: true,
    });

    expect(
      buildWeeklySetPayload({
        enabled: true,
        minute: 1500,
        timeZone: 'Invalid/Zone',
        language: 'en',
      }),
    ).toEqual({
      enabled: true,
      minute: 1439,
      timeZone: DEFAULT_NOTICE_TIME_ZONE,
      language: 'en',
    });

    expect(resolveDeviceTimeZone('Not/A_Zone').length).toBeGreaterThan(0);
  });

  it('sanitizes morning and weekly states safely including malformed server responses', () => {
    expect(sanitizeMorningNoticeState(null)).toEqual({
      enabled: false,
      minute: MORNING_DEFAULT_MINUTE,
      timeZone: DEFAULT_NOTICE_TIME_ZONE,
      language: 'vi',
      content: 'count',
      vyLines: false,
    });

    expect(
      sanitizeMorningNoticeState({
        enabled: true,
        minute: 450,
        timeZone: 'Asia/Ho_Chi_Minh',
        language: 'en',
        content: 'count',
        vyLines: true,
      }).vyLines,
    ).toBe(false);

    expect(sanitizeWeeklyNoticeState(undefined)).toEqual({
      enabled: false,
      minute: WEEKLY_DEFAULT_MINUTE,
      timeZone: DEFAULT_NOTICE_TIME_ZONE,
      language: 'vi',
    });
  });

  it('gates calendar read-events toggles strictly to active Google/Microsoft connections with canReadEvents=true', () => {
    expect(canUsePersonalMeetingSettings({ role: 'owner' })).toBe(true);
    expect(canUsePersonalMeetingSettings({ role: 'admin' })).toBe(true);
    expect(canUsePersonalMeetingSettings({ role: 'member' })).toBe(true);
    expect(canUsePersonalMeetingSettings({ role: 'viewer' })).toBe(false);
    expect(buildCalendarSettingsWebPath()).toBe('/settings/sales#booking-settings');

    expect(
      canToggleCalendarReadEvents({ provider: 'google', status: 'active', canReadEvents: true }),
    ).toBe(true);
    expect(
      canToggleCalendarReadEvents({
        provider: 'microsoft',
        status: 'active',
        canReadEvents: true,
      }),
    ).toBe(true);
    expect(
      canToggleCalendarReadEvents({ provider: 'google', status: 'active', canReadEvents: false }),
    ).toBe(false);
    expect(
      canToggleCalendarReadEvents({ provider: 'google', status: 'expired', canReadEvents: true }),
    ).toBe(false);
    expect(
      canToggleCalendarReadEvents({ provider: 'caldav', status: 'active', canReadEvents: true }),
    ).toBe(false);

    const sanitized = sanitizeCalendarConnections([
      {
        id: CONN_1.toUpperCase(),
        provider: 'google',
        displayName: 'owner@example.com\u0007',
        status: 'active',
        statusReason: null,
        lastSyncedAt: '2026-12-18T01:00:00.000Z',
        writeBack: false,
        canWriteBack: true,
        writeBackTodos: false,
        todoWriteBackTitles: false,
        readEvents: true,
        canReadEvents: true,
        connectedAt: '2026-12-01T00:00:00.000Z',
      },
      // Duplicate ID dropped
      {
        id: CONN_1,
        provider: 'google',
        displayName: 'dup@example.com',
        status: 'active',
        statusReason: null,
        lastSyncedAt: null,
        writeBack: false,
        canWriteBack: false,
        writeBackTodos: false,
        todoWriteBackTitles: false,
        readEvents: false,
        canReadEvents: false,
        connectedAt: '2026-12-01T00:00:00.000Z',
      },
      // Unknown provider dropped
      {
        id: CONN_2,
        provider: 'apple',
        displayName: 'bad@example.org',
        status: 'active',
        statusReason: null,
        lastSyncedAt: null,
        writeBack: false,
        canWriteBack: false,
        writeBackTodos: false,
        todoWriteBackTitles: false,
        readEvents: false,
        canReadEvents: false,
        connectedAt: '2026-12-01T00:00:00.000Z',
      },
    ]);
    expect(sanitized).toHaveLength(1);
    expect(sanitized[0]?.id).toBe(CONN_1);
    expect(sanitized[0]?.displayName).toBe('owner@example.com');

    expect(buildAgendaSetReadEventsPayload({ connectionId: 'bad-id', enabled: true })).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    expect(sanitizeAgendaReadEventsSet({ connectionId: CONN_1.toUpperCase(), readEvents: true })).toEqual({
      connectionId: CONN_1,
      readEvents: true,
    });
    expect(sanitizeAgendaReadEventsSet({ connectionId: 'not-uuid', readEvents: true })).toBeNull();
  });
});

describe('Slice 3w: Strict viewer/offline/auth/error guards across all 7 RPC wrappers (#9769)', () => {
  it('fires zero RPCs for viewer role, offline mode, and revoked access across all 7 wrappers', async () => {
    const spy = vi.fn(async () => {
      throw new Error('RPC must never be called');
    });
    const client = {
      meetings: {
        today: { facts: spy },
        morning: { get: spy, set: spy },
        weekly: { get: spy, set: spy },
        agenda: { setReadEvents: spy },
      },
      calendar: {
        connections: spy,
      },
    } as unknown as LudyClient;

    // Viewer role: zero RPCs
    expect(await loadMeetingsTodayFacts({ client }, { role: 'viewer' })).toEqual({
      ok: false,
      reason: 'viewer',
    });
    expect(await loadMorningNotice({ client }, { role: 'viewer' })).toEqual({
      ok: false,
      reason: 'viewer',
    });
    expect(
      await setMorningNotice({ client }, { enabled: true, language: 'vi', role: 'viewer' }),
    ).toEqual({ ok: false, reason: 'viewer' });
    expect(await loadWeeklyNotice({ client }, { role: 'viewer' })).toEqual({
      ok: false,
      reason: 'viewer',
    });
    expect(
      await setWeeklyNotice({ client }, { enabled: true, language: 'vi', role: 'viewer' }),
    ).toEqual({ ok: false, reason: 'viewer' });
    expect(await loadCalendarConnections({ client }, { role: 'viewer' })).toEqual({
      ok: false,
      reason: 'viewer',
    });
    expect(
      await setCalendarReadEvents(
        { client },
        { connectionId: CONN_1, enabled: true, role: 'viewer' },
      ),
    ).toEqual({ ok: false, reason: 'viewer' });

    // Offline mode: zero RPCs
    expect(await loadMeetingsTodayFacts({ client, isOffline: true }, { role: 'member' })).toEqual({
      ok: false,
      reason: 'offline',
    });
    expect(
      await setMorningNotice(
        { client, isOffline: true },
        { enabled: true, language: 'vi', role: 'member' },
      ),
    ).toEqual({ ok: false, reason: 'offline' });
    expect(
      await setCalendarReadEvents(
        { client, isOffline: true },
        { connectionId: CONN_1, enabled: true, role: 'member' },
      ),
    ).toEqual({ ok: false, reason: 'offline' });

    // Revoked access: zero RPCs
    expect(
      await loadWeeklyNotice({ client }, { role: 'member', accessRevoked: true }),
    ).toEqual({ ok: false, reason: 'auth' });

    expect(spy).not.toHaveBeenCalled();
  });

  it('maps TIME_ZONE_NOT_SERVED and CALENDAR_* errors explicitly and preserves 401 escalation vs 403 handling', async () => {
    const onKernelError = vi.fn();

    const tzClient = {
      meetings: {
        morning: {
          set: async () => {
            throw makeDomainError('TIME_ZONE_NOT_SERVED', 422);
          },
        },
        weekly: {
          set: async () => {
            throw makeDomainError('TIME_ZONE_NOT_SERVED', 422);
          },
        },
        agenda: {
          setReadEvents: async (input: { connectionId: string }) => {
            if (input.connectionId === CONN_1) throw makeDomainError('CALENDAR_NOT_FOUND', 404);
            if (input.connectionId === CONN_2) throw makeDomainError('CALENDAR_NOT_ACTIVE', 409);
            throw makeDomainError('CALENDAR_READ_SCOPE_MISSING', 409);
          },
        },
      },
    } as unknown as LudyClient;

    const morningTzErr = await setMorningNotice(
      { client: tzClient, onKernelError },
      { enabled: true, minute: 420, timeZone: 'Asia/Ho_Chi_Minh', language: 'vi', role: 'member' },
    );
    expect(morningTzErr).toEqual({
      ok: false,
      reason: 'time-zone-not-served',
      code: 'TIME_ZONE_NOT_SERVED',
    });
    if (!morningTzErr.ok) {
      expect(safeMeetingErrorKey(morningTzErr.reason)).toBe(
        'meetings.settings.error.timeZoneNotServed',
      );
    }

    const weeklyTzErr = await setWeeklyNotice(
      { client: tzClient, onKernelError },
      { enabled: true, minute: 480, timeZone: 'Asia/Ho_Chi_Minh', language: 'en', role: 'member' },
    );
    expect(weeklyTzErr).toEqual({
      ok: false,
      reason: 'time-zone-not-served',
      code: 'TIME_ZONE_NOT_SERVED',
    });

    const calNotFound = await setCalendarReadEvents(
      { client: tzClient, onKernelError },
      { connectionId: CONN_1, enabled: true, role: 'member' },
    );
    expect(calNotFound).toEqual({
      ok: false,
      reason: 'calendar-not-found',
      code: 'CALENDAR_NOT_FOUND',
    });
    if (!calNotFound.ok) {
      expect(safeMeetingErrorKey(calNotFound.reason)).toBe(
        'meetings.settings.error.calendarNotFound',
      );
    }

    const calNotActive = await setCalendarReadEvents(
      { client: tzClient, onKernelError },
      { connectionId: CONN_2, enabled: true, role: 'member' },
    );
    expect(calNotActive).toEqual({
      ok: false,
      reason: 'calendar-not-active',
      code: 'CALENDAR_NOT_ACTIVE',
    });
    if (!calNotActive.ok) {
      expect(safeMeetingErrorKey(calNotActive.reason)).toBe(
        'meetings.settings.error.calendarNotActive',
      );
    }

    const calScopeMissing = await setCalendarReadEvents(
      { client: tzClient, onKernelError },
      { connectionId: EVENT_1, enabled: true, role: 'member' },
    );
    expect(calScopeMissing).toEqual({
      ok: false,
      reason: 'calendar-read-scope-missing',
      code: 'CALENDAR_READ_SCOPE_MISSING',
    });
    if (!calScopeMissing.ok) {
      expect(safeMeetingErrorKey(calScopeMissing.reason)).toBe(
        'meetings.settings.error.calendarReadScopeMissing',
      );
    }

    expect(onKernelError).not.toHaveBeenCalled();

    // 403 FORBIDDEN maps cleanly to reason='auth' without falsely invoking 401 session lock
    const forbiddenClient = {
      meetings: {
        today: {
          facts: async () => {
            throw makeDomainError('FORBIDDEN', 403);
          },
        },
      },
    } as unknown as LudyClient;
    const forbiddenOutcome = await loadMeetingsTodayFacts(
      { client: forbiddenClient, onKernelError },
      { role: 'member' },
    );
    expect(forbiddenOutcome).toEqual({ ok: false, reason: 'auth', code: 'FORBIDDEN' });
    expect(onKernelError).not.toHaveBeenCalled();

    // 401 UNAUTHENTICATED escalates via onKernelError without being masked
    const unauthError = makeDomainError('UNAUTHENTICATED', 401);
    const unauthClient = {
      calendar: {
        connections: async () => {
          throw unauthError;
        },
      },
    } as unknown as LudyClient;
    const unauthOutcome = await loadCalendarConnections(
      { client: unauthClient, onKernelError },
      { role: 'member' },
    );
    expect(unauthOutcome).toEqual({ ok: false, reason: 'auth' });
    expect(onKernelError).toHaveBeenCalledTimes(1);
    expect(onKernelError).toHaveBeenCalledWith(unauthError);
  });

  it('calls calendar.connections with zero arguments and enforces vyLines refine on morning.set', async () => {
    const connSpy = vi.fn(async () => [
      {
        id: CONN_1,
        provider: 'google',
        displayName: 'team@example.org',
        status: 'active',
        statusReason: null,
        lastSyncedAt: null,
        writeBack: false,
        canWriteBack: true,
        writeBackTodos: false,
        todoWriteBackTitles: false,
        readEvents: false,
        canReadEvents: true,
        connectedAt: '2026-12-01T00:00:00.000Z',
      },
    ]);
    const morningSetSpy = vi.fn(async (input: Record<string, unknown>) => ({
      enabled: input['enabled'],
      minute: input['minute'],
      timeZone: input['timeZone'],
      language: input['language'],
      content: input['content'],
      vyLines: input['vyLines'],
    }));
    const client = {
      calendar: { connections: connSpy },
      meetings: { morning: { set: morningSetSpy } },
    } as unknown as LudyClient;

    const conns = await loadCalendarConnections({ client }, { role: 'owner' });
    expect(conns.ok).toBe(true);
    expect(connSpy).toHaveBeenCalledWith();

    const saved = await setMorningNotice(
      { client },
      {
        enabled: true,
        minute: 420,
        timeZone: 'Asia/Ho_Chi_Minh',
        language: 'vi',
        content: 'count',
        vyLines: true,
        role: 'owner',
      },
    );
    expect(saved.ok).toBe(true);
    expect(morningSetSpy).toHaveBeenCalledWith({
      enabled: true,
      minute: 420,
      timeZone: 'Asia/Ho_Chi_Minh',
      language: 'vi',
      content: 'count',
      vyLines: false,
    });
  });
});

describe('Slice 3w: React Query cache eviction, source hygiene & i18n parity (#9769)', () => {
  it('evicts all 4 new query prefixes on not-found and scope revocation without touching other tenants', () => {
    const qc = new QueryClient();
    const todayKey = ['meetings', 'today', SERVER, ORG_A, USER_1] as const;
    const morningKey = ['meetings', 'morning-notice', SERVER, ORG_A, USER_1] as const;
    const weeklyKey = ['meetings', 'weekly-notice', SERVER, ORG_A, USER_1] as const;
    const calendarKey = ['meetings', 'calendar-connections', SERVER, ORG_A, USER_1] as const;
    const otherOrgTodayKey = ['meetings', 'today', SERVER, ORG_B, USER_1] as const;
    const otherServerMorningKey = ['meetings', 'morning-notice', OTHER_SERVER, ORG_A, USER_1] as const;

    for (const key of [
      todayKey,
      morningKey,
      weeklyKey,
      calendarKey,
      otherOrgTodayKey,
      otherServerMorningKey,
    ]) {
      qc.setQueryData(key, { seeded: true });
    }

    evictNotFoundMeetingQueries(qc, {
      serverUrl: SERVER,
      orgSlug: ORG_A,
      meetingId: MEETING_1,
    });
    expect(qc.getQueryData(todayKey)).toBeUndefined();
    expect(qc.getQueryData(morningKey)).toBeUndefined();
    expect(qc.getQueryData(weeklyKey)).toBeUndefined();
    expect(qc.getQueryData(calendarKey)).toBeUndefined();
    expect(qc.getQueryData(otherOrgTodayKey)).toBeDefined();
    expect(qc.getQueryData(otherServerMorningKey)).toBeDefined();

    // Re-seed and test full revocation clearing with preserveQueryKey
    for (const key of [todayKey, morningKey, weeklyKey, calendarKey]) {
      qc.setQueryData(key, { seeded: true });
    }
    clearRevokedMeetingsQueries(qc, {
      serverUrl: SERVER,
      orgSlug: ORG_A,
      preserveQueryKey: todayKey,
    });
    expect(qc.getQueryData(todayKey)).toBeDefined();
    expect(qc.getQueryData(morningKey)).toBeUndefined();
    expect(qc.getQueryData(weeklyKey)).toBeUndefined();
    expect(qc.getQueryData(calendarKey)).toBeUndefined();
    expect(qc.getQueryData(otherOrgTodayKey)).toBeDefined();
    expect(qc.getQueryData(otherServerMorningKey)).toBeDefined();
  });

  it('maintains source hygiene (zero em dashes, zero kernel-contract refs, independent seq refs, no 6th sub-tab, AI coworker rule) and VI/EN i18n parity', () => {
    const todayCardSource = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/TodayMeetingsHubCard.tsx'),
      'utf8',
    );
    const modalSource = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/MeetingsPersonalSettingsModal.tsx'),
      'utf8',
    );
    const listSource = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/MeetingsListScreen.tsx'),
      'utf8',
    );
    const modelSource = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/model.ts'),
      'utf8',
    );
    const actionsSource = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/actions.ts'),
      'utf8',
    );

    const forbiddenContractRef = ['@ludy', 'kernel-contract'].join('/');
    for (const src of [todayCardSource, modalSource, listSource, modelSource, actionsSource]) {
      expect(src).not.toContain(forbiddenContractRef);
    }

    for (const src of [todayCardSource, modalSource]) {
      expect(src).not.toContain('\u2014');
      expect(src).not.toMatch(/Hỏi\s+(?:Ly|Uy|Dy|My|Ty)\b/);
    }

    // Independent action sequence refs in MeetingsPersonalSettingsModal
    expect(modalSource).toContain('calendarActionSeqRef');
    expect(modalSource).toContain('morningActionSeqRef');
    expect(modalSource).toContain('weeklyActionSeqRef');
    expect(modalSource).toContain('meetingsCache.clearScope');
    expect(modalSource).toContain('refetchOnWindowFocus: false');

    // Today Hub wired above UpcomingMeetingsCard without adding a 6th sub-tab
    const todayIdx = listSource.indexOf('<TodayMeetingsHubCard');
    const upcomingIdx = listSource.indexOf('<UpcomingMeetingsCard');
    expect(todayIdx).toBeGreaterThan(-1);
    expect(upcomingIdx).toBeGreaterThan(todayIdx);
    const tabMatches = listSource.match(/accessibilityRole="tab"/g) ?? [];
    expect(tabMatches).toHaveLength(5);

    const slice3wKeys = (Object.keys(MESSAGES.vi) as Array<keyof typeof MESSAGES.vi>).filter(
      (k) => k.startsWith('meetings.today.') || k.startsWith('meetings.settings.'),
    );
    expect(slice3wKeys.length).toBeGreaterThanOrEqual(65);
    for (const key of slice3wKeys) {
      const viVal = MESSAGES.vi[key];
      const enVal = MESSAGES.en[key];
      expect(typeof viVal).toBe('string');
      expect(typeof enVal).toBe('string');
      expect(viVal.trim().length).toBeGreaterThan(0);
      expect(enVal.trim().length).toBeGreaterThan(0);
      expect(viVal).not.toContain('\u2014');
      expect(enVal).not.toContain('\u2014');
    }
  });
});
