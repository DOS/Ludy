// SPDX-License-Identifier: AGPL-3.0-only
// Comprehensive unit tests for Mobile Meetings Slice 3v (#9764, Refs #4889):
// (1) Cross-Meeting Search Triage (stage filter counts, grouping by meeting, 1-tap safe quote),
// (2) Weekly Keyword Trackers, Tracked Term Validation & Personal Alerts,
// (3) Owner/Admin Weekly Meeting Load (sortable member breakdown, zero raw UUIDs, trim signals),
// (4) Strict role/offline/revocation guards across all 7 RPC wrappers, React Query isolation,
//     source hygiene (zero contract package references, zero em dashes), and VI/EN i18n parity.

import type { LudyClient } from '@ludy/client';
import { QueryClient } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MESSAGES } from '../src/i18n.ts';
import {
  addMeetingTrackerTerm,
  loadMeetingLoadWeek,
  loadMeetingTrackerAlert,
  loadMeetingTrackerTerms,
  loadMeetingTrackerWeek,
  removeMeetingTrackerTerm,
  setMeetingTrackerAlert,
} from '../src/screens/meetings/actions.ts';
import {
  buildLoadWeekInput,
  buildTrackerAddInput,
  buildTrackerAlertSetInput,
  buildTrackerRemoveInput,
  buildTrackerWeekInput,
  canManageMeetingTrackers,
  canShowInsightsSubTabView,
  canViewMeetingLoad,
  canViewMeetingsInsights,
  clampLoadWeeksBack,
  clampTrackerWeeksBack,
  clearRevokedMeetingsQueries,
  countDistinctSearchMeetings,
  countSearchHitsByStage,
  evictNotFoundMeetingQueries,
  filterSearchHitsByStage,
  filterWeeklyTrackerTerms,
  formatLoadDuration,
  formatLoadSeriesSignalText,
  formatSearchHitQuotePlainText,
  formatWeeklyLoadSummaryPlainText,
  formatWeeklyTrackerReportPlainText,
  groupSearchHitsByMeeting,
  LOAD_WEEKS_BACK_MAX,
  resolveLoadMemberDisplayName,
  safeMeetingErrorKey,
  sanitizeMeetingLoadWeek,
  sanitizeMeetingTrackerWeek,
  sortLoadMembers,
  TRACKER_TERM_MAX_LENGTH,
  TRACKER_TERMS_MAX,
  TRACKER_WEEKS_BACK_MAX,
  validateTrackerTermInput,
  type MeetingLoadMember,
  type MeetingLoadWeek,
  type MeetingSearchHit,
  type MeetingTrackerWeek,
  type OrgMemberSummary,
} from '../src/screens/meetings/model.ts';
import { SERVER } from './helpers.ts';

const MOBILE_ROOT = join(import.meta.dirname, '..');

const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const OTHER_SERVER = 'https://other.example.test';
const USER_1 = '00000000-0000-4000-8000-000000000101';
const USER_2 = '00000000-0000-4000-8000-000000000102';
const USER_3 = '00000000-0000-4000-8000-000000000103';
const USER_UNKNOWN = '00000000-0000-4000-8000-000000000199';
const MEETING_1 = '00000000-0000-4000-8000-000000000201';
const MEETING_2 = '00000000-0000-4000-8000-000000000202';
const SEG_1 = '00000000-0000-4000-8000-000000000301';
const SEG_2 = '00000000-0000-4000-8000-000000000302';
const SEG_3 = '00000000-0000-4000-8000-000000000303';
const TERM_1 = '00000000-0000-4000-8000-000000000401';
const TERM_2 = '00000000-0000-4000-8000-000000000402';
const SERIES_1 = '00000000-0000-4000-8000-000000000501';

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

const ORG_MEMBERS: OrgMemberSummary[] = [
  { userId: USER_1, displayName: 'Minh An', email: 'an@example.com', role: 'owner' },
  { userId: USER_2, displayName: null, email: 'binh@example.org', role: 'member' },
  { userId: USER_3, displayName: 'Gia Bảo', email: 'bao@example.test', role: 'admin' },
];

function makeDomainError(code: string, status = 422): Error {
  return Object.assign(new Error(code), { code, status });
}

function makeSearchHits(): MeetingSearchHit[] {
  return [
    {
      segmentId: SEG_1,
      meetingId: MEETING_1,
      meetingTitle: 'Họp báo giá Q4',
      heldAt: '2026-12-15T09:00:00.000Z',
      speakerLabel: 'Minh An',
      startSeconds: 85,
      text: 'Mức chiết khấu năm nay chốt 10% cho gói chuẩn.',
      stage: 'published',
    },
    {
      segmentId: SEG_2,
      meetingId: MEETING_2,
      meetingTitle: 'Trao đổi khách hàng Minh Long',
      heldAt: '2026-12-16T14:00:00.000Z',
      speakerLabel: 'Thanh Bình',
      startSeconds: 3665,
      text: 'Khách hỏi thêm về chiết khấu thanh toán sớm.',
      stage: 'draft',
    },
    {
      segmentId: SEG_3,
      meetingId: MEETING_1,
      meetingTitle: 'Họp báo giá Q4',
      heldAt: '2026-12-15T09:00:00.000Z',
      speakerLabel: 'Gia Bảo',
      startSeconds: 240,
      text: 'Đã thống nhất điều khoản chiết khấu.',
      stage: 'published',
    },
  ];
}

describe('Slice 3v: Cross-Meeting Search Triage helpers (#9764)', () => {
  it('computes stage counts, filters by stage, counts distinct meetings, and groups by meeting in first-appearance order', () => {
    const hits = makeSearchHits();
    expect(countSearchHitsByStage(hits)).toEqual({ all: 3, published: 2, draft: 1 });
    expect(countDistinctSearchMeetings(hits)).toBe(2);

    expect(filterSearchHitsByStage(hits, 'all').map((h) => h.segmentId)).toEqual([SEG_1, SEG_2, SEG_3]);
    expect(filterSearchHitsByStage(hits, 'published').map((h) => h.segmentId)).toEqual([SEG_1, SEG_3]);
    expect(filterSearchHitsByStage(hits, 'draft').map((h) => h.segmentId)).toEqual([SEG_2]);

    const grouped = groupSearchHitsByMeeting(hits);
    expect(grouped).toHaveLength(2);
    expect(grouped[0]?.meetingId).toBe(MEETING_1);
    expect(grouped[0]?.hits.map((h) => h.segmentId)).toEqual([SEG_1, SEG_3]);
    expect(grouped[1]?.meetingId).toBe(MEETING_2);
    expect(grouped[1]?.hits.map((h) => h.segmentId)).toEqual([SEG_2]);
  });

  it('formats search hit quotes cleanly as "<Title> [mm:ss] <Speaker>: <line>" without raw UUIDs or em dashes', () => {
    const hits = makeSearchHits();
    expect(formatSearchHitQuotePlainText(hits[0]!)).toBe(
      'Họp báo giá Q4 [01:25] Minh An: Mức chiết khấu năm nay chốt 10% cho gói chuẩn.',
    );
    expect(formatSearchHitQuotePlainText(hits[1]!)).toBe(
      'Trao đổi khách hàng Minh Long [1:01:05] Thanh Bình: Khách hỏi thêm về chiết khấu thanh toán sớm.',
    );

    const dirty = formatSearchHitQuotePlainText({
      meetingTitle: `Họp \u2014 ${MEETING_1}`,
      startSeconds: 12,
      speakerLabel: `  ${USER_1}  `,
      text: `Nội dung \u2014 kiểm tra ${SEG_1}`,
    });
    expect(dirty).not.toMatch(UUID_RE);
    expect(dirty).not.toContain('\u2014');
    expect(dirty).toBe('Họp - [00:12] Nội dung - kiểm tra');
  });
});

describe('Slice 3v: Weekly Keyword Trackers & Term Validation (#9764)', () => {
  it('validates candidate tracker terms matching server rules (empty, length, letters, NFKC contact/URL, digits, duplicates, 20-term cap)', () => {
    expect(validateTrackerTermInput('   ')).toEqual({ ok: false, reason: 'empty' });
    expect(validateTrackerTermInput('a'.repeat(TRACKER_TERM_MAX_LENGTH + 1))).toEqual({
      ok: false,
      reason: 'too-long',
    });
    expect(validateTrackerTermInput('1234')).toEqual({ ok: false, reason: 'no-letter' });
    expect(validateTrackerTermInput('sales@example.com')).toEqual({
      ok: false,
      reason: 'contact-or-url',
    });
    // Full-width '@' after NFKC folding
    expect(validateTrackerTermInput('sales\uFF20example.com')).toEqual({
      ok: false,
      reason: 'contact-or-url',
    });
    expect(validateTrackerTermInput('https://example.org')).toEqual({
      ok: false,
      reason: 'contact-or-url',
    });
    expect(validateTrackerTermInput('www.example.test')).toEqual({
      ok: false,
      reason: 'contact-or-url',
    });
    expect(validateTrackerTermInput('HD12345')).toEqual({
      ok: false,
      reason: 'too-many-digits',
    });
    expect(validateTrackerTermInput('HD1234')).toEqual({ ok: true, term: 'HD1234' });

    expect(
      validateTrackerTermInput('  Giá  Hợp Đồng  ', [{ term: 'giá hợp đồng' }]),
    ).toEqual({ ok: false, reason: 'duplicate' });

    const fullList = Array.from({ length: TRACKER_TERMS_MAX }, (_, idx) => ({
      term: `từ khóa ${idx + 1}`,
    }));
    expect(validateTrackerTermInput('đối thủ mới', fullList)).toEqual({
      ok: false,
      reason: 'limit-reached',
    });
  });

  it('filters weekly tracker terms diacritic-insensitively and formats sanitized plain-text reports without UUIDs or em dashes', () => {
    const week: MeetingTrackerWeek = sanitizeMeetingTrackerWeek({
      weekStart: '2026-12-14',
      weekEnd: '2026-12-20',
      tracked: 2,
      meetings: 5,
      cut: false,
      terms: [
        {
          id: TERM_1,
          term: 'Giá hợp đồng',
          count: 7,
          meetings: [
            { meetingId: MEETING_1, title: `Họp chốt giá \u2014 ${MEETING_1}`, count: 5 },
            { meetingId: MEETING_2, title: 'Rà soát báo giá', count: 2 },
          ],
          moreMeetings: 2,
        },
        {
          id: TERM_2,
          term: 'Đối thủ Beta',
          count: 3,
          meetings: [{ meetingId: MEETING_2, title: 'Đánh giá thị trường', count: 3 }],
          moreMeetings: 0,
        },
      ],
    });

    expect(filterWeeklyTrackerTerms(week.terms, '').map((t) => t.id)).toEqual([TERM_1, TERM_2]);
    expect(filterWeeklyTrackerTerms(week.terms, 'gia dong').map((t) => t.id)).toEqual([TERM_1]);
    expect(filterWeeklyTrackerTerms(week.terms, 'doi thu').map((t) => t.id)).toEqual([TERM_2]);
    expect(filterWeeklyTrackerTerms(week.terms, 'không khớp')).toEqual([]);

    const viReport = formatWeeklyTrackerReportPlainText(week, { locale: 'vi', filterQuery: 'gia' });
    expect(viReport).toContain('Báo cáo từ khóa theo dõi tuần');
    expect(viReport).toContain('14/12/2026 đến 20/12/2026');
    expect(viReport).toContain('Giá hợp đồng: 7 lần');
    expect(viReport).toContain('và 2 cuộc họp nữa');
    expect(viReport).not.toMatch(UUID_RE);
    expect(viReport).not.toContain('\u2014');

    const enReport = formatWeeklyTrackerReportPlainText(week, { locale: 'en' });
    expect(enReport).toContain('Weekly keyword trackers');
    expect(enReport).toContain('2026-12-14 to 2026-12-20');
    expect(enReport).toContain('+2 more meeting(s)');
    expect(enReport).not.toMatch(UUID_RE);

    expect(
      formatWeeklyTrackerReportPlainText({ ...week, terms: [] }, { locale: 'vi' }),
    ).toBe('');
  });

  it('clamps tracker and load weeksBack cleanly into 0..12', () => {
    expect(clampTrackerWeeksBack(-3)).toBe(0);
    expect(clampTrackerWeeksBack(4.9)).toBe(4);
    expect(clampTrackerWeeksBack(99)).toBe(TRACKER_WEEKS_BACK_MAX);
    expect(clampTrackerWeeksBack(Number.NaN)).toBe(0);
    expect(buildTrackerWeekInput(25)).toEqual({ weeksBack: 12 });

    expect(clampLoadWeeksBack(-1)).toBe(0);
    expect(clampLoadWeeksBack(50)).toBe(LOAD_WEEKS_BACK_MAX);
    expect(buildLoadWeekInput(15)).toEqual({ weeksBack: 12 });
  });
});

describe('Slice 3v: Weekly Meeting Load sorting, member resolution, trim signals & summary (#9764)', () => {
  it('resolves member names with email/generic fallback and never leaks raw UUIDs', () => {
    expect(resolveLoadMemberDisplayName(USER_1, ORG_MEMBERS, 'Một thành viên')).toBe('Minh An');
    expect(resolveLoadMemberDisplayName(USER_2, ORG_MEMBERS, 'Một thành viên')).toBe('binh@example.org');
    expect(resolveLoadMemberDisplayName(USER_UNKNOWN, ORG_MEMBERS, 'Một thành viên')).toBe('Một thành viên');
    expect(resolveLoadMemberDisplayName(USER_UNKNOWN, ORG_MEMBERS, 'Một thành viên')).not.toMatch(UUID_RE);
  });

  it('sorts members deterministically by minutes desc vs meetings desc with stable tie-breaking', () => {
    const members: MeetingLoadMember[] = [
      { userId: USER_1, meetings: 5, minutes: 120 },
      { userId: USER_2, meetings: 2, minutes: 180 },
      { userId: USER_3, meetings: 5, minutes: 120 },
    ];

    const byMinutes = sortLoadMembers(members, 'minutes', ORG_MEMBERS);
    expect(byMinutes.map((m) => m.userId)).toEqual([USER_2, USER_3, USER_1]);

    const byMeetings = sortLoadMembers(members, 'meetings', ORG_MEMBERS);
    // USER_3 ("Gia Bảo") sorts before USER_1 ("Minh An") on equal meetings & minutes
    expect(byMeetings.map((m) => m.userId)).toEqual([USER_3, USER_1, USER_2]);
  });

  it('formats durations, series trim signals, and sanitized weekly load summaries in VI & EN with zero UUIDs', () => {
    expect(formatLoadDuration(45, 'vi')).toBe('45 phút');
    expect(formatLoadDuration(120, 'vi')).toBe('2 giờ');
    expect(formatLoadDuration(95, 'vi')).toBe('1 giờ 35 phút');
    expect(formatLoadDuration(95, 'en')).toBe('1h 35m');

    const load: MeetingLoadWeek = sanitizeMeetingLoadWeek({
      weeksBack: 0,
      weekStart: '2026-12-14',
      weekEnd: '2026-12-20',
      meetings: 6,
      personMinutes: 300,
      members: [
        { userId: USER_1, meetings: 4, minutes: 180 },
        { userId: USER_UNKNOWN, meetings: 2, minutes: 120 },
      ],
      series: [
        {
          seriesId: SERIES_1,
          latestMeetingId: MEETING_1,
          title: `Giao ban tuần \u2014 ${SERIES_1}`,
          meetings: 4,
          averageMinutes: 45,
          soloMeetings: 2,
          withMinutes: 1,
          openItems: [5, 3],
          signals: ['few_people', 'no_minutes', 'items_piling'],
        },
      ],
      seriesCut: false,
    });

    expect(formatLoadSeriesSignalText(load.series[0]!, 'few_people', 'vi')).toContain('2/4');
    expect(formatLoadSeriesSignalText(load.series[0]!, 'no_minutes', 'vi')).toContain('1/4');
    expect(formatLoadSeriesSignalText(load.series[0]!, 'items_piling', 'vi')).toContain('5');
    expect(formatLoadSeriesSignalText(load.series[0]!, 'items_piling', 'en')).toContain('5');

    const viSummary = formatWeeklyLoadSummaryPlainText(load, {
      locale: 'vi',
      orgMembers: ORG_MEMBERS,
      sortBy: 'minutes',
    });
    expect(viSummary).toContain('Tóm tắt thời gian họp tuần');
    expect(viSummary).toContain('Minh An: 4 cuộc họp, 3 giờ');
    expect(viSummary).toContain('Một thành viên: 2 cuộc họp, 2 giờ');
    expect(viSummary).toContain('Giao ban tuần - (4 buổi, TB 45 phút)');
    expect(viSummary).not.toMatch(UUID_RE);
    expect(viSummary).not.toContain('\u2014');

    const enSummary = formatWeeklyLoadSummaryPlainText(load, {
      locale: 'en',
      orgMembers: ORG_MEMBERS,
      sortBy: 'meetings',
    });
    expect(enSummary).toContain('Weekly meeting load');
    expect(enSummary).toContain('Team member: 2 meeting(s), 2h');
    expect(enSummary).not.toMatch(UUID_RE);
  });
});

describe('Slice 3v: Role, Offline & Revoked-Session Guards on all 7 RPC wrappers (#9764)', () => {
  it('enforces owner/admin gate on meetings.load.week and tracker add/remove (zero RPC calls for member/viewer)', async () => {
    let loadCalls = 0;
    let addCalls = 0;
    let removeCalls = 0;
    let weekCalls = 0;
    let listCalls = 0;
    let alertGetCalls = 0;
    let alertSetCalls = 0;

    const client = {
      meetings: {
        load: {
          week: async () => {
            loadCalls += 1;
            return {
              weeksBack: 0,
              weekStart: '2026-12-14',
              weekEnd: '2026-12-20',
              meetings: 1,
              personMinutes: 30,
              members: [{ userId: USER_1, meetings: 1, minutes: 30 }],
              series: [],
              seriesCut: false,
            };
          },
        },
        tracker: {
          week: async () => {
            weekCalls += 1;
            return {
              weekStart: '2026-12-14',
              weekEnd: '2026-12-20',
              tracked: 1,
              meetings: 1,
              cut: false,
              terms: [],
            };
          },
          list: async () => {
            listCalls += 1;
            return { terms: [{ id: TERM_1, term: 'hợp đồng' }] };
          },
          add: async () => {
            addCalls += 1;
            return { termId: TERM_1 };
          },
          remove: async () => {
            removeCalls += 1;
            return { termId: TERM_1 };
          },
          alertGet: async () => {
            alertGetCalls += 1;
            return { on: false };
          },
          alertSet: async (input: { on: boolean }) => {
            alertSetCalls += 1;
            return { on: input.on };
          },
        },
      },
    } as unknown as LudyClient;

    // Non-owner/admin members NEVER call load.week, tracker.add, or tracker.remove
    expect(canViewMeetingLoad({ role: 'member' })).toBe(false);
    expect(canManageMeetingTrackers({ role: 'member' })).toBe(false);
    expect(canViewMeetingsInsights({ role: 'member' })).toBe(true);
    expect(canViewMeetingsInsights({ role: 'viewer' })).toBe(false);

    expect(await loadMeetingLoadWeek({ client }, { weeksBack: 0, role: 'member' })).toEqual({
      ok: false,
      reason: 'auth',
    });
    expect(await loadMeetingLoadWeek({ client }, { weeksBack: 0, role: 'viewer' })).toEqual({
      ok: false,
      reason: 'viewer',
    });
    expect(await addMeetingTrackerTerm({ client }, { term: 'giá', role: 'member' })).toEqual({
      ok: false,
      reason: 'auth',
    });
    expect(await removeMeetingTrackerTerm({ client }, { termId: TERM_1, role: 'member' })).toEqual({
      ok: false,
      reason: 'auth',
    });
    expect(loadCalls).toBe(0);
    expect(addCalls).toBe(0);
    expect(removeCalls).toBe(0);

    // Viewer blocked on all member-level tracker reads/writes
    expect(await loadMeetingTrackerWeek({ client }, { weeksBack: 0, role: 'viewer' })).toEqual({
      ok: false,
      reason: 'viewer',
    });
    expect(await loadMeetingTrackerTerms({ client }, { role: 'viewer' })).toEqual({
      ok: false,
      reason: 'viewer',
    });
    expect(await loadMeetingTrackerAlert({ client }, { role: 'viewer' })).toEqual({
      ok: false,
      reason: 'viewer',
    });
    expect(
      await setMeetingTrackerAlert({ client }, { on: true, language: 'vi', role: 'viewer' }),
    ).toEqual({ ok: false, reason: 'viewer' });
    expect(weekCalls + listCalls + alertGetCalls + alertSetCalls).toBe(0);

    // Offline and accessRevoked block before RPC
    expect(
      await loadMeetingLoadWeek({ client, isOffline: true }, { weeksBack: 0, role: 'owner' }),
    ).toEqual({ ok: false, reason: 'offline' });
    expect(
      await loadMeetingLoadWeek(
        { client },
        { weeksBack: 0, role: 'owner', accessRevoked: true },
      ),
    ).toEqual({ ok: false, reason: 'auth' });
    expect(loadCalls).toBe(0);

    // Valid member/owner calls succeed
    expect((await loadMeetingTrackerWeek({ client }, { weeksBack: 0, role: 'member' })).ok).toBe(true);
    expect((await loadMeetingTrackerTerms({ client }, { role: 'member' })).ok).toBe(true);
    expect((await loadMeetingTrackerAlert({ client }, { role: 'member' })).ok).toBe(true);
    expect(
      await setMeetingTrackerAlert({ client }, { on: true, language: 'vi', role: 'member' }),
    ).toEqual({ ok: true, value: { on: true } });
    expect((await loadMeetingLoadWeek({ client }, { weeksBack: 0, role: 'admin' })).ok).toBe(true);
    expect((await addMeetingTrackerTerm({ client }, { term: 'hợp đồng', role: 'owner' })).ok).toBe(
      true,
    );
    expect(
      (await removeMeetingTrackerTerm({ client }, { termId: TERM_1, role: 'admin' })).ok,
    ).toBe(true);
    expect(loadCalls).toBe(1);
    expect(addCalls).toBe(1);
    expect(removeCalls).toBe(1);
  });

  it('maps TRACKER_TERM_TAKEN, TRACKER_MAX, and TRACKER_TERM_NOT_FOUND to exact localized safe keys', async () => {
    const failingClient = (code: string, status: number) =>
      ({
        meetings: {
          tracker: {
            add: async () => {
              throw makeDomainError(code, status);
            },
            remove: async () => {
              throw makeDomainError(code, status);
            },
          },
        },
      }) as unknown as LudyClient;

    const taken = await addMeetingTrackerTerm(
      { client: failingClient('TRACKER_TERM_TAKEN', 409) },
      { term: 'giá', role: 'owner' },
    );
    expect(taken).toEqual({ ok: false, reason: 'tracker-term-taken', code: 'TRACKER_TERM_TAKEN' });
    if (!taken.ok) {
      expect(safeMeetingErrorKey(taken.reason)).toBe('meetings.insights.trackers.error.taken');
    }

    const max = await addMeetingTrackerTerm(
      { client: failingClient('TRACKER_MAX', 422) },
      { term: 'giá mới', role: 'admin' },
    );
    expect(max).toEqual({ ok: false, reason: 'tracker-max', code: 'TRACKER_MAX' });
    if (!max.ok) {
      expect(safeMeetingErrorKey(max.reason)).toBe('meetings.insights.trackers.error.max');
    }

    const notFound = await removeMeetingTrackerTerm(
      { client: failingClient('TRACKER_TERM_NOT_FOUND', 404) },
      { termId: TERM_1, role: 'owner' },
    );
    expect(notFound).toEqual({
      ok: false,
      reason: 'tracker-term-not-found',
      code: 'TRACKER_TERM_NOT_FOUND',
    });
    if (!notFound.ok) {
      expect(safeMeetingErrorKey(notFound.reason)).toBe(
        'meetings.insights.trackers.error.notFound',
      );
    }

    // Invalid payload checks fail client-side without touching network
    expect(buildTrackerAddInput('12345').ok).toBe(false);
    expect(buildTrackerRemoveInput('not-a-uuid').ok).toBe(false);
    expect(buildTrackerAlertSetInput({ on: true, language: 'en' })).toEqual({
      on: true,
      language: 'en',
    });
  });
});

describe('Slice 3v: Sub-tab gating, React Query cache isolation, source hygiene & i18n parity (#9764)', () => {
  it('gates Insights sub-tab cleanly and clears all Slice 3v query keys on revocation or not-found', () => {
    expect(canShowInsightsSubTabView({ subTab: 'insights', isBlocked: false })).toBe(true);
    expect(canShowInsightsSubTabView({ subTab: 'insights', isBlocked: true })).toBe(false);
    expect(canShowInsightsSubTabView({ subTab: 'meetings', isBlocked: false })).toBe(false);

    const qc = new QueryClient();
    const trackerWeekKey = ['meetings', 'tracker-week', SERVER, ORG_A, USER_1, 0] as const;
    const trackerListKey = ['meetings', 'tracker-list', SERVER, ORG_A, USER_1] as const;
    const trackerAlertKey = ['meetings', 'tracker-alert', SERVER, ORG_A, USER_1] as const;
    const loadWeekKey = ['meetings', 'load-week', SERVER, ORG_A, USER_1, 0] as const;
    const membersKey = ['meetings', 'insights-members', SERVER, ORG_A, USER_1] as const;
    const otherOrgKey = ['meetings', 'tracker-week', SERVER, ORG_B, USER_1, 0] as const;
    const otherServerKey = ['meetings', 'load-week', OTHER_SERVER, ORG_A, USER_1, 0] as const;

    for (const key of [
      trackerWeekKey,
      trackerListKey,
      trackerAlertKey,
      loadWeekKey,
      membersKey,
      otherOrgKey,
      otherServerKey,
    ]) {
      qc.setQueryData(key, { seeded: true });
    }

    // Not-found eviction clears weekly aggregates while keeping org term list/alert and other scopes
    evictNotFoundMeetingQueries(qc, {
      serverUrl: SERVER,
      orgSlug: ORG_A,
      meetingId: MEETING_1,
    });
    expect(qc.getQueryData(trackerWeekKey)).toBeUndefined();
    expect(qc.getQueryData(loadWeekKey)).toBeUndefined();
    expect(qc.getQueryData(otherOrgKey)).toBeDefined();
    expect(qc.getQueryData(otherServerKey)).toBeDefined();

    // Full scope revocation clears every Slice 3v key for ORG_A without touching ORG_B or OTHER_SERVER
    qc.setQueryData(trackerWeekKey, { seeded: true });
    qc.setQueryData(loadWeekKey, { seeded: true });
    clearRevokedMeetingsQueries(qc, {
      serverUrl: SERVER,
      orgSlug: ORG_A,
      preserveQueryKey: trackerWeekKey,
    });
    expect(qc.getQueryData(trackerWeekKey)).toBeDefined();
    expect(qc.getQueryData(trackerListKey)).toBeUndefined();
    expect(qc.getQueryData(trackerAlertKey)).toBeUndefined();
    expect(qc.getQueryData(loadWeekKey)).toBeUndefined();
    expect(qc.getQueryData(membersKey)).toBeUndefined();
    expect(qc.getQueryData(otherOrgKey)).toBeDefined();
    expect(qc.getQueryData(otherServerKey)).toBeDefined();
  });

  it('maintains source hygiene (no kernel-contract mentions, revocation wired, refetchOnWindowFocus disabled) and VI/EN i18n parity', () => {
    const insightsSource = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/MeetingInsightsView.tsx'),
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

    for (const src of [insightsSource, listSource, modelSource, actionsSource]) {
      expect(src).not.toContain('@ludy/kernel-contract');
    }
    expect(insightsSource).toContain('clearRevokedMeetingsQueries');
    expect(insightsSource).toContain('refetchOnWindowFocus: false');
    expect(insightsSource).toContain('enabled: canViewLoad && !isReadOnly && isActiveTab');
    expect(listSource).toContain("t('meetings.tabs.insights')");
    expect(listSource).toContain('canShowInsightsSubTabView');
    expect(listSource).toContain('formatSearchHitQuotePlainText');

    const slice3vKeys = (Object.keys(MESSAGES.vi) as Array<keyof typeof MESSAGES.vi>).filter(
      (k) =>
        k === 'meetings.tabs.insights' ||
        k.startsWith('meetings.insights.') ||
        k === 'meetings.search.summary' ||
        k.startsWith('meetings.search.stage') ||
        k.startsWith('meetings.search.view') ||
        k.startsWith('meetings.search.group') ||
        k.startsWith('meetings.search.copyQuote') ||
        k.startsWith('meetings.search.quote'),
    );
    expect(slice3vKeys.length).toBeGreaterThanOrEqual(75);
    for (const key of slice3vKeys) {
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
