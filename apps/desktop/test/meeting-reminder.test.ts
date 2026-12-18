// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for the 5-minute pre-meeting reminder poller (#8536).
import { describe, expect, it } from 'vitest';
import {
  createMeetingReminderPoller,
  isEventStartingSoon,
  MAX_REMINDERS_PER_POLL,
  MEETING_REMINDER_LATE_GRACE_MS,
  MEETING_REMINDER_WINDOW_MS,
  reminderEventKey,
  selectDueMeetingReminders,
  type MeetingReminderSession,
} from '../src/capture/meeting-reminder.ts';
import type { AgendaEvent } from '../src/server-api.ts';

const BASE_MS = Date.parse('2026-12-13T10:00:00.000Z');
const eventAt = (id: string, offsetMs: number, title = `Họp ${id}`): AgendaEvent => ({
  id,
  title,
  startsAt: new Date(BASE_MS + offsetMs).toISOString(),
  endsAt: new Date(BASE_MS + offsetMs + 30 * 60_000).toISOString(),
  joinHost: 'meet.google.com',
});

describe('meeting reminder window & selection (#8536)', () => {
  it('matches events strictly within [-2 min, +5 min] and rejects invalid or distant timestamps', () => {
    expect(isEventStartingSoon(new Date(BASE_MS + MEETING_REMINDER_WINDOW_MS).toISOString(), BASE_MS)).toBe(true);
    expect(isEventStartingSoon(new Date(BASE_MS + MEETING_REMINDER_WINDOW_MS + 1).toISOString(), BASE_MS)).toBe(false);
    expect(isEventStartingSoon(new Date(BASE_MS - MEETING_REMINDER_LATE_GRACE_MS).toISOString(), BASE_MS)).toBe(true);
    expect(isEventStartingSoon(new Date(BASE_MS - MEETING_REMINDER_LATE_GRACE_MS - 1).toISOString(), BASE_MS)).toBe(false);
    expect(isEventStartingSoon('not-a-date', BASE_MS)).toBe(false);
    expect(isEventStartingSoon('', BASE_MS)).toBe(false);
  });

  it('sorts due events earliest first, deduplicates by id|startsAt, and re-reminds when rescheduled', () => {
    const soonLater = eventAt('evt-2', 4 * 60_000);
    const soonFirst = eventAt('evt-1', 1 * 60_000);
    const tooFar = eventAt('evt-3', 10 * 60_000);
    const alreadyPassed = eventAt('evt-4', -5 * 60_000);

    const reminded = new Set<string>();
    const due = selectDueMeetingReminders([soonLater, tooFar, alreadyPassed, soonFirst], BASE_MS, reminded);
    expect(due.map((e) => e.id)).toEqual(['evt-1', 'evt-2']);

    reminded.add(reminderEventKey(soonFirst));
    expect(selectDueMeetingReminders([soonFirst, soonLater], BASE_MS, reminded).map((e) => e.id)).toEqual(['evt-2']);

    // Rescheduled startsAt generates a new dedupe key so the member is reminded again.
    const rescheduled = eventAt('evt-1', 3 * 60_000);
    expect(selectDueMeetingReminders([rescheduled], BASE_MS, reminded).map((e) => e.id)).toEqual(['evt-1']);
  });

  it('canonicalizes equivalent timezone offsets to epoch ms and deduplicates within a single poll (#9957)', () => {
    const utcEvent: AgendaEvent = {
      id: 'evt-tz',
      title: 'Họp múi giờ',
      startsAt: '2026-12-13T10:02:00.000Z',
      endsAt: '2026-12-13T10:32:00.000Z',
      joinHost: 'meet.google.com',
    };
    const vnOffsetEvent: AgendaEvent = {
      id: 'evt-tz',
      title: 'Họp múi giờ',
      startsAt: '2026-12-13T17:02:00+07:00',
      endsAt: '2026-12-13T17:32:00+07:00',
      joinHost: 'meet.google.com',
    };
    const exactDupEvent: AgendaEvent = { ...utcEvent };

    expect(reminderEventKey(utcEvent)).toBe(`evt-tz|${Date.parse('2026-12-13T10:02:00.000Z')}`);
    expect(reminderEventKey(vnOffsetEvent)).toBe(reminderEventKey(utcEvent));
    expect(reminderEventKey({ id: 'evt-bad', startsAt: 'not-a-date' })).toBe('evt-bad|not-a-date');

    const reminded = new Set<string>();
    const due = selectDueMeetingReminders([utcEvent, exactDupEvent, vnOffsetEvent], BASE_MS, reminded);
    expect(due).toHaveLength(1);
    expect(due[0]?.id).toBe('evt-tz');

    // Once reminded via UTC format, an equivalent +07:00 entry on the next poll is also suppressed.
    reminded.add(reminderEventKey(utcEvent));
    expect(selectDueMeetingReminders([vnOffsetEvent], BASE_MS, reminded)).toEqual([]);
  });
});

describe('createMeetingReminderPoller (#8536)', () => {
  const sessionA: MeetingReminderSession = {
    ludyUrl: 'https://app.ludy.vn',
    orgId: 'org-a',
    userId: 'user-a',
    meetingsEnabled: true,
    agendaEnabled: true,
  };
  const sessionB: MeetingReminderSession = {
    ludyUrl: 'https://app.ludy.vn',
    orgId: 'org-b',
    userId: 'user-b',
    meetingsEnabled: true,
    agendaEnabled: true,
  };

  it('stays completely inert when disabled (headless CI smoke / idle-memory) or when busy', async () => {
    let enabled = false;
    let busy = false;
    let fetches = 0;
    const reminded: string[] = [];
    let timerSet = 0;

    const poller = createMeetingReminderPoller({
      isEnabled: () => enabled,
      getSession: () => sessionA,
      isBusy: () => busy,
      fetchEvents: async () => {
        fetches += 1;
        return [eventAt('evt-1', 2 * 60_000)];
      },
      onReminder: (ev) => reminded.push(ev.id),
      now: () => BASE_MS,
      setInterval: () => {
        timerSet += 1;
        return 1;
      },
      clearInterval: () => undefined,
    });

    poller.refreshConfig();
    await poller.pollNow();
    expect(timerSet).toBe(0);
    expect(fetches).toBe(0);
    expect(reminded).toEqual([]);

    enabled = true;
    busy = true;
    poller.refreshConfig();
    await poller.pollNow();
    expect(fetches).toBe(0);
    expect(reminded).toEqual([]);
  });

  it('fires once per imminent event, caps reminders per poll, and resets dedupe on account switch', async () => {
    let sess: MeetingReminderSession | null = sessionA;
    const reminded: string[] = [];
    let events: AgendaEvent[] = [
      eventAt('evt-1', 60_000),
      eventAt('evt-2', 120_000),
      eventAt('evt-3', 180_000),
    ];

    const poller = createMeetingReminderPoller({
      isEnabled: () => true,
      getSession: () => sess,
      isBusy: () => false,
      fetchEvents: async () => events,
      onReminder: (ev) => reminded.push(ev.id),
      now: () => BASE_MS,
      setInterval: () => 1,
      clearInterval: () => undefined,
    });

    await poller.pollNow();
    expect(reminded).toHaveLength(MAX_REMINDERS_PER_POLL);
    expect(reminded).toEqual(['evt-1', 'evt-2']);

    // Second poll fires only the remaining un-reminded event (evt-3), not evt-1 or evt-2 again.
    await poller.pollNow();
    expect(reminded).toEqual(['evt-1', 'evt-2', 'evt-3']);

    // Switching to another account clears reminded keys and starts fresh.
    sess = sessionB;
    events = [eventAt('evt-1', 60_000)];
    poller.refreshConfig();
    await Promise.resolve();
    await poller.pollNow();
    expect(reminded).toEqual(['evt-1', 'evt-2', 'evt-3', 'evt-1']);
    poller.stop();
  });

  it('discards stale in-flight fetches when signed out or suspended mid-flight', async () => {
    let sess: MeetingReminderSession | null = sessionA;
    let resolveFetch!: (events: AgendaEvent[]) => void;
    const reminded: string[] = [];

    const poller = createMeetingReminderPoller({
      isEnabled: () => true,
      getSession: () => sess,
      isBusy: () => false,
      fetchEvents: () =>
        new Promise<AgendaEvent[]>((resolve) => {
          resolveFetch = resolve;
        }),
      onReminder: (ev) => reminded.push(ev.id),
      now: () => BASE_MS,
      setInterval: () => 1,
      clearInterval: () => undefined,
    });

    const p = poller.pollNow();
    // Sign out before the fetch resolves.
    sess = null;
    poller.refreshConfig();
    resolveFetch([eventAt('evt-stale', 60_000)]);
    await p;
    expect(reminded).toEqual([]);
  });

  it('preserves remindedSet across suspend -> refreshConfig -> resume for unchanged session and clears on account change (#9957)', async () => {
    let sess: MeetingReminderSession | null = sessionA;
    const reminded: string[] = [];
    let activeTimers = 0;
    let fetches = 0;
    const events: AgendaEvent[] = [eventAt('evt-sleep', 2 * 60_000)];

    const poller = createMeetingReminderPoller({
      isEnabled: () => true,
      getSession: () => sess,
      isBusy: () => false,
      fetchEvents: async () => {
        fetches += 1;
        return events;
      },
      onReminder: (ev) => reminded.push(ev.id),
      now: () => BASE_MS,
      setInterval: () => {
        activeTimers += 1;
        return activeTimers;
      },
      clearInterval: () => {
        activeTimers = Math.max(0, activeTimers - 1);
      },
    });

    poller.refreshConfig();
    await poller.pollNow();
    expect(reminded).toEqual(['evt-sleep']);
    expect(activeTimers).toBe(1);

    // Suspend, then refreshConfig() fires during laptop sleep with the SAME session.
    poller.suspend();
    expect(activeTimers).toBe(0);
    const fetchesBeforeSleepRefresh = fetches;
    poller.refreshConfig();
    expect(activeTimers).toBe(0);
    expect(fetches).toBe(fetchesBeforeSleepRefresh);

    // Resume: must NOT re-fire evt-sleep because remindedSet was preserved.
    poller.resume();
    await poller.pollNow();
    expect(activeTimers).toBe(1);
    expect(reminded).toEqual(['evt-sleep']);

    // Suspend, then account switches during sleep and refreshConfig() runs -> clears remindedSet without polling yet.
    poller.suspend();
    sess = sessionB;
    poller.refreshConfig();
    expect(activeTimers).toBe(0);

    // Resume on new account B -> reminds evt-sleep once for account B.
    poller.resume();
    await poller.pollNow();
    expect(reminded).toEqual(['evt-sleep', 'evt-sleep']);

    poller.stop();
  });

  it('does not coalesce resume poll onto an invalidated pre-suspend in-flight fetch (#9957)', async () => {
    let resolveFirst!: (events: AgendaEvent[]) => void;
    let callCount = 0;
    const reminded: string[] = [];

    const poller = createMeetingReminderPoller({
      isEnabled: () => true,
      getSession: () => sessionA,
      isBusy: () => false,
      fetchEvents: () => {
        callCount += 1;
        if (callCount === 1) {
          return new Promise<AgendaEvent[]>((resolve) => {
            resolveFirst = resolve;
          });
        }
        return Promise.resolve([eventAt('evt-fresh', 60_000)]);
      },
      onReminder: (ev) => reminded.push(ev.id),
      now: () => BASE_MS,
      setInterval: () => 1,
      clearInterval: () => undefined,
    });

    const stalePoll = poller.pollNow();
    poller.suspend();
    poller.resume();
    await poller.pollNow();
    expect(callCount).toBe(2);
    expect(reminded).toEqual(['evt-fresh']);

    resolveFirst([eventAt('evt-stale', 60_000)]);
    await stalePoll;
    expect(reminded).toEqual(['evt-fresh']);

    poller.stop();
  });
});
