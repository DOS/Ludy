// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import type { AgendaEvent, BriefFacts, MeetingListItem, MeetingsTodayFacts } from '@ludy/kernel-contract';
import {
  buildMeetingsDailyRitual,
  getMeetingsDailyRitualCopy,
  isSafeDailyRitualRouteId,
  sanitizeDailyRitualRecordTitle,
  sanitizeDailyRitualText,
} from '../src/lib/meetings-daily-ritual.ts';

// 2026-12-25 10:00:00 Vietnam time (UTC+7) = 2026-12-25T03:00:00.000Z
const NOW_MS = Date.parse('2026-12-25T03:00:00.000Z');
const MEETING_ID_1 = '00000000-0000-4000-8000-000000000101';
const MEETING_ID_2 = '00000000-0000-4000-8000-000000000102';
const AGENDA_ID_1 = '00000000-0000-4000-8000-00000000a001';
const AGENDA_ID_2 = '00000000-0000-4000-8000-00000000a002';
const AGENDA_ID_3 = '00000000-0000-4000-8000-00000000a003';
const AGENDA_ID_4 = '00000000-0000-4000-8000-00000000a004';
const AGENDA_ID_5 = '00000000-0000-4000-8000-00000000a005';

function makeEvent(over: Partial<AgendaEvent> = {}): AgendaEvent {
  return {
    id: AGENDA_ID_1,
    title: 'Weekly sales check-in',
    startsAt: '2026-12-25T03:10:00.000Z',
    endsAt: '2026-12-25T03:40:00.000Z',
    timeZone: 'Asia/Ho_Chi_Minh',
    joinUrl: 'https://meet.google.com/abc-defg-hij',
    invitees: 3,
    meetingId: null,
    ...over,
  };
}

function makeEmptyBrief(): BriefFacts {
  return {
    previous: null,
    decisions: [],
    items: [],
    customer: null,
    deals: [],
    supplier: null,
    receivable: null,
    sign: null,
    empty: true,
  };
}

function makeRichBrief(): BriefFacts {
  return {
    previous: {
      meetingId: MEETING_ID_1,
      title: 'Kickoff \u202eQ4\u0007',
      startedAt: '2026-12-18T03:00:00.000Z',
    },
    decisions: [
      'Lock pricing tier B\u200b',
      'Ship pilot on Monday',
      'Assign Minh as account lead',
      'Extra decision 4 omitted from preview',
    ],
    items: [
      {
        id: '00000000-0000-4000-8000-00000000b001',
        title: 'Send revised quote',
        who: 'Lan',
        whoUserId: null,
        assigneeSeat: null,
        when: '26/12/2026',
        whenDate: '2026-12-26',
        assigned: false,
        taskStatus: null,
        // Live task due timestamp: 2026-12-25T17:00:00.000Z is 2026-12-26 00:00 UTC+7
        due: '2026-12-25T17:00:00.000Z',
      },
      {
        id: '00000000-0000-4000-8000-00000000b002',
        title: 'Verify tax code',
        who: 'Minh',
        whoUserId: null,
        assigneeSeat: null,
        when: '',
        whenDate: null,
        assigned: false,
        taskStatus: null,
        due: '2026-02-31',
      },
    ],
    customer: {
      partyId: '00000000-0000-4000-8000-00000000c001',
      name: 'Cong ty Minh Anh',
    },
    deals: [
      {
        id: '00000000-0000-4000-8000-00000000d001',
        title: 'Annual package 2027',
        stage: 'Negotiation',
        amount: '125000000',
        expectedClose: '2027-01-15',
      },
    ],
    supplier: null,
    receivable: null,
    sign: null,
    empty: false,
    omitted: { decisions: 1, items: 2, moreDeals: false },
  };
}

function makeMeeting(id: string, openActionCount?: number): Pick<MeetingListItem, 'id' | 'openActionCount'> {
  return openActionCount !== undefined ? { id, openActionCount } : { id };
}

describe('meetings-daily-ritual pure model (#12634)', () => {
  it('sanitizes titles, strips control/BiDi chars, and slices record title params by Unicode code points <= 200', () => {
    expect(sanitizeDailyRitualText('  Hop\t\n\u202e\u200b khach\u0007 hang  ')).toBe('Hop khach hang');
    expect(sanitizeDailyRitualText('\u200b\uFEFF\u0000   ')).toBe('');

    const longEmojiTitle = `${'A'.repeat(198)}🎉🚀XYZ`;
    const param = sanitizeDailyRitualRecordTitle(longEmojiTitle);
    expect(Array.from(param).length).toBeLessThanOrEqual(200);
    expect(param).toBe(`${'A'.repeat(198)}🎉🚀`);
    expect(param.isWellFormed()).toBe(true);

    expect(isSafeDailyRitualRouteId(AGENDA_ID_1)).toBe(true);
    expect(isSafeDailyRitualRouteId('../escape')).toBe(false);
    expect(isSafeDailyRitualRouteId('bad/id')).toBe(false);
    expect(isSafeDailyRitualRouteId('   ')).toBe(false);
  });

  it('prioritizes up to 3 actionable today meetings (in_progress > starting_soon > upcoming > ended, unrecorded first)', () => {
    const todayFacts: MeetingsTodayFacts = {
      enabled: true,
      totalMinutes: 180,
      items: [
        // Ended earlier today
        {
          event: makeEvent({
            id: AGENDA_ID_1,
            title: 'Morning standup',
            startsAt: '2026-12-25T01:00:00.000Z',
            endsAt: '2026-12-25T01:30:00.000Z',
            meetingId: null,
          }),
          brief: makeEmptyBrief(),
        },
        // Later today (unrecorded)
        {
          event: makeEvent({
            id: AGENDA_ID_2,
            title: 'Afternoon demo',
            startsAt: '2026-12-25T06:00:00.000Z',
            endsAt: '2026-12-25T07:00:00.000Z',
            meetingId: null,
          }),
          brief: makeEmptyBrief(),
        },
        // Starting soon (10 min from NOW_MS, unrecorded, with rich brief)
        {
          event: makeEvent({
            id: AGENDA_ID_3,
            title: 'Client pricing call',
            startsAt: '2026-12-25T03:10:00.000Z',
            endsAt: '2026-12-25T03:45:00.000Z',
            meetingId: null,
          }),
          brief: makeRichBrief(),
        },
        // In progress (already recorded)
        {
          event: makeEvent({
            id: AGENDA_ID_4,
            title: 'Ops triage',
            startsAt: '2026-12-25T02:45:00.000Z',
            endsAt: '2026-12-25T03:15:00.000Z',
            meetingId: MEETING_ID_2,
          }),
          brief: makeEmptyBrief(),
        },
        // In progress (unrecorded - highest priority!)
        {
          event: makeEvent({
            id: AGENDA_ID_5,
            title: 'Live customer call',
            startsAt: '2026-12-25T02:50:00.000Z',
            endsAt: '2026-12-25T03:20:00.000Z',
            meetingId: null,
          }),
          brief: makeEmptyBrief(),
        },
        // Yesterday in Vietnam (UTC+7) - filtered out after midnight rollover
        {
          event: makeEvent({
            id: '00000000-0000-4000-8000-00000000a099',
            title: 'Stale yesterday sync',
            startsAt: '2026-12-24T16:30:00.000Z',
            endsAt: '2026-12-24T16:50:00.000Z',
            meetingId: null,
          }),
          brief: makeEmptyBrief(),
        },
      ],
    };

    const summary = buildMeetingsDailyRitual({
      todayFacts,
      upcomingAgenda: null,
      meetings: [makeMeeting(MEETING_ID_1, 3), makeMeeting(MEETING_ID_2, 0)],
      serverTotalOpenActions: 5,
      nowMs: NOW_MS,
    });

    expect(summary.visible).toBe(true);
    expect(summary.calendarEnabled).toBe(true);
    expect(summary.showCalendarSetupPrompt).toBe(false);
    expect(summary.totalTodayCount).toBe(5);
    expect(summary.unrecordedTodayCount).toBe(4);
    expect(summary.todayItems.map((i) => i.agendaId)).toEqual([
      AGENDA_ID_5,
      AGENDA_ID_4,
      AGENDA_ID_3,
    ]);
    expect(summary.todayItems.map((i) => i.statusBadge)).toEqual([
      'in_progress',
      'in_progress',
      'starting_soon',
    ]);
    expect(summary.todayItems[1]?.recordedMeetingId).toBe(MEETING_ID_2);

    const brief = summary.todayItems[2]?.brief;
    expect(brief).not.toBeNull();
    expect(brief?.previousTitle).toBe('Kickoff Q4');
    expect(brief?.customerName).toBe('Cong ty Minh Anh');
    expect(brief?.decisions).toEqual([
      'Lock pricing tier B',
      'Ship pilot on Monday',
      'Assign Minh as account lead',
    ]);
    expect(brief?.openItems).toEqual([
      { title: 'Send revised quote', due: '2026-12-26' },
      { title: 'Verify tax code', due: null },
    ]);
    expect(brief?.deals).toEqual([
      { title: 'Annual package 2027', stage: 'Negotiation', amount: '125000000' },
    ]);
    // 1 local extra decision + 1 server omitted decision + 2 server omitted items = 4
    expect(brief?.omittedCount).toBe(4);

    expect(summary.displayOpenActionsCount).toBe(5);
    expect(summary.loadedOpenMeetingsCount).toBe(1);
    expect(summary.loadedOpenActionsCount).toBe(3);
    expect(summary.hasMoreServerOpenActions).toBe(true);
  });

  it('falls back gracefully to Vietnam UTC+7 today events from upcomingAgenda when todayFacts is absent', () => {
    const summary = buildMeetingsDailyRitual({
      todayFacts: undefined,
      upcomingAgenda: {
        enabled: true,
        events: [
          // 2026-12-25 23:30 VN (UTC+7) = 2026-12-25T16:30:00Z -> still Dec 25 in Vietnam!
          makeEvent({
            id: AGENDA_ID_1,
            title: 'Late VN sync',
            startsAt: '2026-12-25T16:30:00.000Z',
            endsAt: '2026-12-25T16:55:00.000Z',
          }),
          // Solo focus block (no joinUrl, 0 invitees) -> excluded from upcoming fallback
          makeEvent({
            id: AGENDA_ID_3,
            title: 'Focus time',
            startsAt: '2026-12-25T05:00:00.000Z',
            endsAt: '2026-12-25T06:00:00.000Z',
            joinUrl: null,
            invitees: 0,
          }),
          // All-day / > 12h block -> excluded from upcoming fallback
          makeEvent({
            id: AGENDA_ID_4,
            title: 'Company offsite',
            startsAt: '2026-12-25T01:00:00.000Z',
            endsAt: '2026-12-25T15:00:00.000Z',
            joinUrl: 'https://meet.google.com/offsite',
            invitees: 10,
          }),
          // 2026-12-26 00:30 VN (UTC+7) = 2026-12-25T17:30:00Z -> Dec 26 in Vietnam (excluded!)
          makeEvent({
            id: AGENDA_ID_2,
            title: 'Tomorrow early call',
            startsAt: '2026-12-25T17:30:00.000Z',
            endsAt: '2026-12-25T18:00:00.000Z',
          }),
        ],
      },
      meetings: [],
      serverTotalOpenActions: 0,
      nowMs: NOW_MS,
    });

    expect(summary.visible).toBe(true);
    expect(summary.todayItems).toHaveLength(1);
    expect(summary.todayItems[0]?.agendaId).toBe(AGENDA_ID_1);
    expect(summary.todayItems[0]?.statusBadge).toBe('today');
    expect(summary.todayItems[0]?.brief).toBeNull();
  });

  it('shows quiet setup prompt only when calendar read is disabled and 0 open follow-ups exist', () => {
    const quiet = buildMeetingsDailyRitual({
      todayFacts: undefined,
      upcomingAgenda: { enabled: false, events: [] },
      meetings: [],
      serverTotalOpenActions: 0,
      nowMs: NOW_MS,
    });
    expect(quiet.visible).toBe(true);
    expect(quiet.showCalendarSetupPrompt).toBe(true);

    const withFollowUps = buildMeetingsDailyRitual({
      todayFacts: undefined,
      upcomingAgenda: { enabled: false, events: [] },
      meetings: [makeMeeting(MEETING_ID_1, 2)],
      serverTotalOpenActions: 2,
      nowMs: NOW_MS,
    });
    expect(withFollowUps.visible).toBe(true);
    expect(withFollowUps.showCalendarSetupPrompt).toBe(false);
    expect(withFollowUps.displayOpenActionsCount).toBe(2);

    const unconfigured = buildMeetingsDailyRitual({
      todayFacts: undefined,
      upcomingAgenda: { enabled: false, events: [] },
      meetings: [],
      serverTotalOpenActions: 0,
      canConnectCalendar: false,
      nowMs: NOW_MS,
    });
    expect(unconfigured.visible).toBe(false);
    expect(unconfigured.showCalendarSetupPrompt).toBe(false);

    const pendingOpenActions = buildMeetingsDailyRitual({
      todayFacts: undefined,
      upcomingAgenda: { enabled: false, events: [] },
      meetings: [],
      serverTotalOpenActions: undefined,
      nowMs: NOW_MS,
    });
    expect(pendingOpenActions.visible).toBe(false);
    expect(pendingOpenActions.showCalendarSetupPrompt).toBe(false);

    const loading = buildMeetingsDailyRitual({
      todayFacts: undefined,
      upcomingAgenda: undefined,
      meetings: [],
      serverTotalOpenActions: undefined,
      nowMs: NOW_MS,
    });
    expect(loading.visible).toBe(false);
    expect(loading.showCalendarSetupPrompt).toBe(false);
  });

  it('uses clean VI and EN copy without em dashes', () => {
    for (const locale of ['vi', 'en'] as const) {
      const copy = getMeetingsDailyRitualCopy(locale);
      const strings = [
        copy.regionLabel,
        copy.heading,
        copy.todayListLabel,
        copy.statusLabels.in_progress,
        copy.statusLabels.starting_soon,
        copy.statusLabels.today,
        copy.recordNow,
        copy.openMeeting,
        copy.showBriefPreview,
        copy.hideBriefPreview,
        copy.viewTodaySchedule,
        copy.openActionsCount(3),
        copy.loadedOpenMeetingsCount(2, false),
        copy.loadedOpenMeetingsCount(2, true),
        copy.filterOpenActions,
        copy.openActionsQueue,
        copy.setupPromptText,
        copy.setupPromptLink,
        copy.untitledMeeting,
        copy.briefPreviousPrefix('A'),
        copy.briefCustomerPrefix('B'),
        copy.briefDecisionsHeading,
        copy.briefOpenItemsHeading,
        copy.briefDealsHeading,
        copy.briefDuePrefix('26/12/2026'),
        copy.briefAdditionalContextNote,
        copy.briefMoreNote(2),
        copy.todayOverflowNote(3, 5),
      ];
      for (const s of strings) {
        expect(s.length).toBeGreaterThan(0);
        expect(s).not.toContain('\u2014');
      }
    }
  });
});
