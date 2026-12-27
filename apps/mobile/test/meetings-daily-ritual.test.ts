// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  buildMobileDailyRitual,
  getMobileDailyRitualCopy,
} from '../src/screens/meetings/daily-ritual-model.ts';
import type {
  MeetingListItem,
  MeetingsTodayFacts,
  UpcomingAgendaEvent,
} from '../src/screens/meetings/model.ts';

const MOBILE_ROOT = fileURLToPath(new URL('..', import.meta.url));
// 2026-12-25 10:00:00 Vietnam time (UTC+7)
const NOW_MS = Date.parse('2026-12-25T03:00:00.000Z');
const AGENDA_1 = '00000000-0000-4000-8000-00000000a001';
const AGENDA_2 = '00000000-0000-4000-8000-00000000a002';
const AGENDA_3 = '00000000-0000-4000-8000-00000000a003';
const MEETING_1 = '00000000-0000-4000-8000-000000000101';
const MEETING_2 = '00000000-0000-4000-8000-000000000102';

function makeEvent(over: Partial<UpcomingAgendaEvent> = {}): UpcomingAgendaEvent {
  return {
    id: AGENDA_1,
    title: 'Hop chot hop dong',
    startsAt: '2026-12-25T03:10:00.000Z',
    endsAt: '2026-12-25T03:45:00.000Z',
    timeZone: 'Asia/Ho_Chi_Minh',
    joinUrl: 'https://meet.google.com/abc-defg-hij',
    invitees: 3,
    meetingId: null,
    ...over,
  };
}

function makeMeeting(id: string, openActionCount?: number): MeetingListItem {
  return {
    id,
    title: `Meeting ${id.slice(-3)}`,
    language: 'vi',
    visibility: 'attendees',
    status: 'completed',
    recorderUserId: '00000000-0000-4000-8000-000000000901',
    startedAt: '2026-12-24T08:00:00.000Z',
    endedAt: '2026-12-24T08:30:00.000Z',
    lengthSeconds: 1800,
    keepVideo: false,
    liveNotes: false,
    summaryTemplate: 'general',
    place: null,
    audioRetentionDate: '2027-01-24',
    textRetentionDate: null,
    hasAudio: true,
    hasVideo: false,
    hasTranscript: true,
    platform: null,
    readersCount: 2,
    createdAt: '2026-12-24T08:00:00.000Z',
    updatedAt: '2026-12-24T08:30:00.000Z',
    labels: [],
    ...(openActionCount !== undefined ? { openActionCount } : {}),
  };
}

function makeTodayFacts(): MeetingsTodayFacts {
  return {
    enabled: true,
    totalMinutes: 120,
    moreEvents: false,
    briefsFor: null,
    items: [
      // Ended meeting earlier today (excluded from remaining count & nextMeeting)
      {
        event: makeEvent({
          id: AGENDA_1,
          title: 'Early standup',
          startsAt: '2026-12-25T01:00:00.000Z',
          endsAt: '2026-12-25T01:30:00.000Z',
        }),
        brief: {
          previous: null,
          decisions: [],
          items: [],
          customer: null,
          deals: [],
          supplier: null,
          receivable: null,
          sign: null,
          empty: true,
        },
      },
      // Starting soon unrecorded meeting with brief facts
      {
        event: makeEvent({
          id: AGENDA_2,
          title: '  Hop\u202e khach\u0007 hang  ',
          startsAt: '2026-12-25T03:10:00.000Z',
          endsAt: '2026-12-25T03:45:00.000Z',
        }),
        brief: {
          previous: {
            meetingId: MEETING_1,
            title: 'Previous sync',
            startedAt: '2026-12-18T03:00:00.000Z',
          },
          decisions: ['Hold 10% discount', 'Deliver on Friday'],
          items: [
            {
              id: '00000000-0000-4000-8000-00000000b001',
              title: 'Send invoice draft',
              who: 'Lan',
              whoUserId: null,
              assigneeSeat: null,
              when: '26/12/2026',
              whenDate: '2026-12-26',
              assigned: false,
              taskStatus: null,
              due: '2026-12-25T17:00:00.000Z',
            },
          ],
          customer: { partyId: '00000000-0000-4000-8000-00000000c001', name: 'Minh Anh' },
          deals: [
            {
              id: '00000000-0000-4000-8000-00000000d001',
              title: 'Enterprise Plan',
              stage: 'Negotiation',
              amount: '50000000',
              expectedClose: null,
            },
          ],
          supplier: null,
          receivable: null,
          sign: null,
          empty: false,
        },
      },
      // Later today already recorded
      {
        event: makeEvent({
          id: AGENDA_3,
          title: 'Afternoon sync',
          startsAt: '2026-12-25T07:00:00.000Z',
          endsAt: '2026-12-25T07:30:00.000Z',
          meetingId: MEETING_2,
        }),
        brief: {
          previous: null,
          decisions: [],
          items: [],
          customer: null,
          deals: [],
          supplier: null,
          receivable: null,
          sign: null,
          empty: true,
        },
      },
    ],
  };
}

describe('buildMobileDailyRitual (#12634)', () => {
  it('summarizes today unrecorded count, next actionable meeting, brief cue, and online server follow-up total', () => {
    const model = buildMobileDailyRitual({
      today: makeTodayFacts(),
      openActionsTotal: 9,
      displayedItems: [makeMeeting(MEETING_1, 3), makeMeeting(MEETING_2, 2)],
      role: 'member',
      isOffline: false,
      isBlocked: false,
      isRecordingActive: false,
      nowMs: NOW_MS,
    });

    expect(model.visible).toBe(true);
    expect(model.todayTotalCount).toBe(3);
    expect(model.todayRemainingUnrecordedCount).toBe(1);
    expect(model.nextMeeting?.agendaId).toBe(AGENDA_2);
    expect(model.nextMeeting?.title).toBe('Hop khach hang');
    expect(model.nextMeeting?.status).toBe('starting_soon');
    expect(model.nextMeeting?.canRecordNow).toBe(true);
    expect(model.nextMeeting?.canOpenBrief).toBe(true);
    expect(model.nextMeeting?.briefDecisionsCount).toBe(2);
    expect(model.nextMeeting?.briefOpenItemsCount).toBe(1);
    expect(model.nextMeeting?.briefDealsCount).toBe(1);
    expect(model.followUpCount).toBe(9);
    expect(model.followUpSource).toBe('server');
    expect(model.followUpMeetingsCount).toBe(2);
    expect(model.canOpenActionsTab).toBe(true);
  });

  it('hides record CTA for viewer role, active recording, or pending upload', () => {
    const viewer = buildMobileDailyRitual({
      today: makeTodayFacts(),
      openActionsTotal: 4,
      displayedItems: [makeMeeting(MEETING_1, 4)],
      role: 'viewer',
      isOffline: false,
      isBlocked: false,
      isRecordingActive: false,
      nowMs: NOW_MS,
    });
    expect(viewer.visible).toBe(true);
    expect(viewer.nextMeeting).toBeNull();
    expect(viewer.todayRemainingUnrecordedCount).toBe(0);
    expect(viewer.followUpCount).toBe(4);

    const recording = buildMobileDailyRitual({
      today: makeTodayFacts(),
      openActionsTotal: 0,
      displayedItems: [],
      role: 'owner',
      isOffline: false,
      isBlocked: false,
      isRecordingActive: true,
      nowMs: NOW_MS,
    });
    expect(recording.nextMeeting?.canRecordNow).toBe(false);
    expect(recording.nextMeeting?.canOpenBrief).toBe(true);

    const pending = buildMobileDailyRitual({
      today: makeTodayFacts(),
      openActionsTotal: 0,
      displayedItems: [],
      role: 'admin',
      isOffline: false,
      isBlocked: false,
      isRecordingActive: false,
      pendingAgendaIds: new Set([AGENDA_2.toUpperCase()]),
      nowMs: NOW_MS,
    });
    expect(pending.todayRemainingUnrecordedCount).toBe(0);
    expect(pending.nextMeeting?.isPendingUpload).toBe(true);
    expect(pending.nextMeeting?.canRecordNow).toBe(false);
  });

  it('does not fall through to solo/all-day upcomingEvents when today.facts is loaded and empty', () => {
    const emptyToday = buildMobileDailyRitual({
      today: { enabled: true, totalMinutes: 0, moreEvents: false, briefsFor: null, items: [] },
      upcomingEvents: [
        makeEvent({
          id: AGENDA_1,
          title: 'Focus time',
          startsAt: '2026-12-25T03:10:00.000Z',
          endsAt: '2026-12-25T04:10:00.000Z',
          joinUrl: null,
          invitees: 0,
        }),
      ],
      openActionsTotal: null,
      displayedItems: [],
      role: 'member',
      isOffline: false,
      isBlocked: false,
      isRecordingActive: false,
      nowMs: NOW_MS,
    });
    expect(emptyToday.visible).toBe(false);
    expect(emptyToday.todayRemainingUnrecordedCount).toBe(0);
    expect(emptyToday.nextMeeting).toBeNull();
  });

  it('filters stale yesterday today items after midnight rollover and falls back to upcomingEvents', () => {
    // Next day in Vietnam (2026-12-26 08:00 VN = 2026-12-26T01:00:00Z)
    const nextDayNowMs = Date.parse('2026-12-26T01:00:00.000Z');
    const nextDayEvent = makeEvent({
      id: '00000000-0000-4000-8000-00000000a010',
      title: 'Next day kickoff',
      startsAt: '2026-12-26T02:00:00.000Z',
      endsAt: '2026-12-26T02:30:00.000Z',
    });
    const rolled = buildMobileDailyRitual({
      today: makeTodayFacts(),
      upcomingEvents: [nextDayEvent],
      openActionsTotal: null,
      displayedItems: [],
      role: 'member',
      isOffline: false,
      isBlocked: false,
      isRecordingActive: false,
      nowMs: nextDayNowMs,
    });

    expect(rolled.visible).toBe(true);
    expect(rolled.todayTotalCount).toBe(1);
    expect(rolled.nextMeeting?.agendaId).toBe(nextDayEvent.id);
    expect(rolled.nextMeeting?.title).toBe('Next day kickoff');
  });

  it('uses loaded follow-up count with non-cached source when online before Actions tab loads', () => {
    const onlineInitial = buildMobileDailyRitual({
      today: makeTodayFacts(),
      openActionsTotal: null,
      displayedItems: [makeMeeting(MEETING_1, 3), makeMeeting(MEETING_2, 2)],
      role: 'member',
      isOffline: false,
      isBlocked: false,
      isRecordingActive: false,
      hasMoreMeetings: false,
      nowMs: NOW_MS,
    });

    expect(onlineInitial.visible).toBe(true);
    expect(onlineInitial.followUpCount).toBe(5);
    expect(onlineInitial.followUpSource).toBe('loaded');
    expect(onlineInitial.hasMoreFollowUpPages).toBe(false);
    expect(onlineInitial.followUpMeetingsCount).toBe(2);

    const onlinePaginated = buildMobileDailyRitual({
      today: makeTodayFacts(),
      openActionsTotal: null,
      displayedItems: [makeMeeting(MEETING_1, 3)],
      role: 'member',
      isOffline: false,
      isBlocked: false,
      isRecordingActive: false,
      hasMoreMeetings: true,
      nowMs: NOW_MS,
    });
    expect(onlinePaginated.followUpSource).toBe('loaded');
    expect(onlinePaginated.hasMoreFollowUpPages).toBe(true);
  });

  it('falls back to sum of preserved cached item.openActionCount offline (#12602)', () => {
    const offline = buildMobileDailyRitual({
      today: makeTodayFacts(),
      openActionsTotal: 99,
      displayedItems: [makeMeeting(MEETING_1, 3), makeMeeting(MEETING_2, 2)],
      role: 'member',
      isOffline: true,
      isBlocked: false,
      isRecordingActive: false,
      nowMs: NOW_MS,
    });

    expect(offline.visible).toBe(true);
    expect(offline.nextMeeting).toBeNull();
    expect(offline.todayRemainingUnrecordedCount).toBe(0);
    expect(offline.followUpCount).toBe(5);
    expect(offline.followUpSource).toBe('offline-cache');
  });

  it('fails closed when blocked and hides when search query is active', () => {
    const blocked = buildMobileDailyRitual({
      today: makeTodayFacts(),
      openActionsTotal: 5,
      displayedItems: [makeMeeting(MEETING_1, 5)],
      role: 'owner',
      isOffline: false,
      isBlocked: true,
      isRecordingActive: false,
      nowMs: NOW_MS,
    });
    expect(blocked.visible).toBe(false);
    expect(blocked.canOpenActionsTab).toBe(false);

    const searching = buildMobileDailyRitual({
      today: makeTodayFacts(),
      openActionsTotal: 5,
      displayedItems: [makeMeeting(MEETING_1, 5)],
      role: 'owner',
      isOffline: false,
      isBlocked: false,
      isRecordingActive: false,
      searchQuery: 'pricing',
      nowMs: NOW_MS,
    });
    expect(searching.visible).toBe(false);
  });

  it('keeps Hermes regex safety, VI/EN copy without em dashes, and MeetingsListScreen wiring', () => {
    for (const locale of ['vi', 'en'] as const) {
      const copy = getMobileDailyRitualCopy(locale);
      const samples = [
        copy.heading,
        copy.remainingUnrecorded(2),
        copy.statusLabels.in_progress,
        copy.statusLabels.starting_soon,
        copy.statusLabels.today,
        copy.recordNow,
        copy.recordNowA11y('Demo'),
        copy.openMeeting,
        copy.openMeetingA11y('Demo'),
        copy.viewBrief,
        copy.viewBriefA11y('Demo'),
        copy.pendingUploadBadge,
        copy.followUpPill(3),
        copy.followUpLoadedPill(3, false),
        copy.followUpLoadedPill(3, true),
        copy.followUpOfflinePill(3),
        copy.openActionsTab,
        copy.filterNeedsAction,
        copy.briefCue(2, 1, 1) ?? '',
        copy.untitledMeeting,
      ];
      for (const s of samples) {
        expect(s.length).toBeGreaterThan(0);
        expect(s).not.toContain('\u2014');
      }
    }

    const modelSrc = readFileSync(join(MOBILE_ROOT, 'src/screens/meetings/daily-ritual-model.ts'), 'utf8');
    const screenSrc = readFileSync(join(MOBILE_ROOT, 'src/screens/meetings/MeetingsListScreen.tsx'), 'utf8');
    const cacheSrc = readFileSync(join(MOBILE_ROOT, 'src/screens/meetings/cache.ts'), 'utf8');

    for (const src of [modelSrc, screenSrc, cacheSrc]) {
      expect(src).not.toMatch(/\\p\{/);
      expect(src).not.toContain('\u2014');
    }

    expect(screenSrc).toContain('buildMobileDailyRitual');
    expect(screenSrc).toContain('testID="mobile-meetings-daily-ritual"');
    expect(screenSrc).toContain('setBriefSheetEvent(nextMeeting.event)');
    expect(screenSrc).toContain("setSubTab('actions')");
    expect(screenSrc).toContain("smartChip === 'needs_action'");
  });
});
