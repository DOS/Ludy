// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for the 5-minute pre-meeting reminder poller (#8536).
import { describe, expect, it, vi } from 'vitest';
import {
  createMeetingReminderPoller,
  isEventStartingSoon,
  MAX_REMINDED_EVENTS,
  MAX_REMINDERS_PER_POLL,
  MEETING_REMINDER_LATE_GRACE_MS,
  MEETING_REMINDER_POLL_MS,
  MEETING_REMINDER_WINDOW_MS,
  meetingReminderSessionKey,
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

  it('rejects non-finite nowMs, malformed event lists/entries, and whitespace-only event IDs (#10148)', () => {
    const validIso = new Date(BASE_MS + 60_000).toISOString();
    expect(isEventStartingSoon(validIso, Number.NaN)).toBe(false);
    expect(isEventStartingSoon(validIso, Number.POSITIVE_INFINITY)).toBe(false);
    expect(isEventStartingSoon(validIso, Number.NEGATIVE_INFINITY)).toBe(false);

    const reminded = new Set<string>();
    const valid = eventAt('evt-ok', 60_000);
    expect(selectDueMeetingReminders([valid], Number.NaN, reminded)).toEqual([]);
    expect(selectDueMeetingReminders([valid], Number.POSITIVE_INFINITY, reminded)).toEqual([]);
    expect(selectDueMeetingReminders(null as unknown as AgendaEvent[], BASE_MS, reminded)).toEqual([]);
    expect(selectDueMeetingReminders(undefined as unknown as AgendaEvent[], BASE_MS, reminded)).toEqual([]);
    expect(selectDueMeetingReminders({} as unknown as AgendaEvent[], BASE_MS, reminded)).toEqual([]);

    const mixed = [
      null,
      undefined,
      'bad-entry',
      42,
      eventAt('', 60_000),
      eventAt('   \t\n ', 60_000),
      valid,
    ] as unknown as AgendaEvent[];
    expect(selectDueMeetingReminders(mixed, BASE_MS, reminded).map((e) => e.id)).toEqual(['evt-ok']);
  });

  it('parses each event startsAt once per selection call (#10148)', () => {
    const events = [eventAt('evt-1', 60_000), eventAt('evt-2', 120_000)];
    const spy = vi.spyOn(Date, 'parse');
    try {
      const due = selectDueMeetingReminders(events, BASE_MS, new Set<string>());
      expect(due.map((e) => e.id)).toEqual(['evt-1', 'evt-2']);
      expect(spy).toHaveBeenCalledTimes(2);
    } finally {
      spy.mockRestore();
    }
  });

  it('serializes session keys safely so pipe characters cannot collide (#10148)', () => {
    expect(meetingReminderSessionKey(null)).toBeNull();
    expect(
      meetingReminderSessionKey({
        ludyUrl: 'https://app.ludy.vn',
        orgId: 'org',
        userId: 'user',
        meetingsEnabled: false,
        agendaEnabled: true,
      }),
    ).toBeNull();
    expect(
      meetingReminderSessionKey({
        ludyUrl: 'https://app.ludy.vn',
        orgId: 'org',
        userId: 'user',
        meetingsEnabled: true,
        agendaEnabled: false,
      }),
    ).toBeNull();

    const key1 = meetingReminderSessionKey({
      ludyUrl: 'https://app.ludy.vn',
      orgId: 'a|b',
      userId: 'c',
      meetingsEnabled: true,
      agendaEnabled: true,
    });
    const key2 = meetingReminderSessionKey({
      ludyUrl: 'https://app.ludy.vn',
      orgId: 'a',
      userId: 'b|c',
      meetingsEnabled: true,
      agendaEnabled: true,
    });
    expect(key1).not.toBeNull();
    expect(key2).not.toBeNull();
    expect(key1).not.toBe(key2);

    const urlKey1 = meetingReminderSessionKey({
      ludyUrl: 'https://a|b',
      apiUrl: 'https://c',
      orgId: 'o',
      userId: 'u',
      meetingsEnabled: true,
      agendaEnabled: true,
    });
    const urlKey2 = meetingReminderSessionKey({
      ludyUrl: 'https://a',
      apiUrl: 'b|https://c',
      orgId: 'o',
      userId: 'u',
      meetingsEnabled: true,
      agendaEnabled: true,
    });
    expect(urlKey1).not.toBe(urlKey2);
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

  it('latches terminal stopped state in stop() so suspend -> stop -> refreshConfig/resume/pollNow are strict no-ops (#10544)', async () => {
    const reminded: string[] = [];
    let activeTimers = 0;
    let fetches = 0;
    let enabledCalls = 0;
    let sessionCalls = 0;

    const poller = createMeetingReminderPoller({
      isEnabled: () => {
        enabledCalls += 1;
        return true;
      },
      getSession: () => {
        sessionCalls += 1;
        return sessionA;
      },
      isBusy: () => false,
      fetchEvents: async () => {
        fetches += 1;
        return [eventAt('evt-after-stop', 60_000)];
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
    expect(activeTimers).toBe(1);
    expect(reminded).toEqual(['evt-after-stop']);

    poller.suspend();
    expect(activeTimers).toBe(0);
    poller.stop();
    expect(activeTimers).toBe(0);

    // After terminal stop(), every lifecycle method is a strict no-op and never resurrects timers or fetches.
    const fetchesAtStop = fetches;
    const enabledAtStop = enabledCalls;
    const sessionAtStop = sessionCalls;
    poller.refreshConfig();
    poller.resume();
    poller.suspend();
    await poller.pollNow();
    poller.stop();
    expect(activeTimers).toBe(0);
    expect(fetches).toBe(fetchesAtStop);
    expect(enabledCalls).toBe(enabledAtStop);
    expect(sessionCalls).toBe(sessionAtStop);
    expect(reminded).toEqual(['evt-after-stop']);
  });

  it('isolates onReminder throws, retries failed event on next poll, and delivers remaining due events without consuming quota (#10148)', async () => {
    const delivered: string[] = [];
    const logs: string[] = [];
    let failFirst = true;

    const poller = createMeetingReminderPoller({
      isEnabled: () => true,
      getSession: () => sessionA,
      isBusy: () => false,
      fetchEvents: async () => [eventAt('evt-1', 60_000), eventAt('evt-2', 120_000), eventAt('evt-3', 180_000)],
      onReminder: (ev) => {
        if (ev.id === 'evt-1' && failFirst) {
          failFirst = false;
          throw new Error('notification bridge unavailable');
        }
        delivered.push(ev.id);
      },
      log: (msg) => logs.push(msg),
      now: () => BASE_MS,
      setInterval: () => 1,
      clearInterval: () => undefined,
    });

    await poller.pollNow();
    expect(delivered).toEqual(['evt-2', 'evt-3']);
    expect(logs.some((line) => line.includes('notification bridge unavailable'))).toBe(true);

    // Next poll retries evt-1 (not marked reminded on throw) and skips evt-2/evt-3 (already reminded).
    await poller.pollNow();
    expect(delivered).toEqual(['evt-2', 'evt-3', 'evt-1']);

    // Third poll skips all because all succeeded.
    await poller.pollNow();
    expect(delivered).toEqual(['evt-2', 'evt-3', 'evt-1']);

    poller.stop();
  });

  it('stops delivering remaining events in the same poll if onReminder synchronously sets busy or stops/changes session (#10148)', async () => {
    // Case 1: onReminder synchronously marks the app busy.
    let busy = false;
    const deliveredBusy: string[] = [];
    const pollerBusy = createMeetingReminderPoller({
      isEnabled: () => true,
      getSession: () => sessionA,
      isBusy: () => busy,
      fetchEvents: async () => [eventAt('evt-1', 60_000), eventAt('evt-2', 120_000)],
      onReminder: (ev) => {
        deliveredBusy.push(ev.id);
        busy = true;
      },
      now: () => BASE_MS,
      setInterval: () => 1,
      clearInterval: () => undefined,
    });

    await pollerBusy.pollNow();
    expect(deliveredBusy).toEqual(['evt-1']);

    // Once idle again, evt-1 stays reminded while evt-2 is delivered.
    busy = false;
    await pollerBusy.pollNow();
    expect(deliveredBusy).toEqual(['evt-1', 'evt-2']);
    pollerBusy.stop();

    // Case 2: onReminder synchronously calls stop() (terminal shutdown).
    const deliveredStop: string[] = [];
    const pollerStop = createMeetingReminderPoller({
      isEnabled: () => true,
      getSession: () => sessionA,
      isBusy: () => false,
      fetchEvents: async () => [eventAt('evt-1', 60_000), eventAt('evt-2', 120_000)],
      onReminder: (ev) => {
        deliveredStop.push(ev.id);
        pollerStop.stop();
      },
      now: () => BASE_MS,
      setInterval: () => 1,
      clearInterval: () => undefined,
    });

    await pollerStop.pollNow();
    expect(deliveredStop).toEqual(['evt-1']);

    // Once stop() is latched inside onReminder, subsequent calls never re-fetch or re-fire reminders.
    pollerStop.refreshConfig();
    pollerStop.resume();
    await pollerStop.pollNow();
    expect(deliveredStop).toEqual(['evt-1']);
    pollerStop.stop();

    // Case 3: onReminder synchronously switches session without calling refreshConfig().
    let sess: MeetingReminderSession | null = sessionA;
    const deliveredSwitch: string[] = [];
    const pollerSwitch = createMeetingReminderPoller({
      isEnabled: () => true,
      getSession: () => sess,
      isBusy: () => false,
      fetchEvents: async () => [eventAt('evt-1', 60_000), eventAt('evt-2', 120_000)],
      onReminder: (ev) => {
        deliveredSwitch.push(ev.id);
        sess = sessionB;
      },
      now: () => BASE_MS,
      setInterval: () => 1,
      clearInterval: () => undefined,
    });

    await pollerSwitch.pollNow();
    expect(deliveredSwitch).toEqual(['evt-1']);
    pollerSwitch.stop();
  });

  it('clears stale session state, timer, and in-flight poll when pollNow() sees an inactive/disabled session (#10148)', async () => {
    let sess: MeetingReminderSession | null = sessionA;
    const reminded: string[] = [];
    let activeTimers = 0;

    const poller = createMeetingReminderPoller({
      isEnabled: () => true,
      getSession: () => sess,
      isBusy: () => false,
      fetchEvents: async () => [eventAt('evt-relogin', 60_000)],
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
    expect(activeTimers).toBe(1);
    expect(reminded).toEqual(['evt-relogin']);

    // Sign out without calling refreshConfig(), then pollNow() observes null session.
    sess = null;
    await poller.pollNow();
    expect(activeTimers).toBe(0);

    // Same account signs back in before refreshConfig(): stale remindedSet must NOT suppress the reminder.
    sess = sessionA;
    await poller.pollNow();
    expect(reminded).toEqual(['evt-relogin', 'evt-relogin']);

    // Mid-flight sign-out followed by pollNow() must invalidate the in-flight poll.
    let resolveInFlight!: (events: AgendaEvent[]) => void;
    let sessInFlight: MeetingReminderSession | null = sessionA;
    const staleReminded: string[] = [];
    const pollerInFlight = createMeetingReminderPoller({
      isEnabled: () => true,
      getSession: () => sessInFlight,
      isBusy: () => false,
      fetchEvents: () =>
        new Promise<AgendaEvent[]>((resolve) => {
          resolveInFlight = resolve;
        }),
      onReminder: (ev) => staleReminded.push(ev.id),
      now: () => BASE_MS,
      setInterval: () => 1,
      clearInterval: () => undefined,
    });
    const pending = pollerInFlight.pollNow();
    sessInFlight = null;
    await pollerInFlight.pollNow();
    // Sign back in before the stale fetch settles so only pollSeq invalidation can discard it.
    sessInFlight = sessionA;
    resolveInFlight([eventAt('evt-stale-direct', 60_000)]);
    await pending;
    expect(staleReminded).toEqual([]);

    poller.stop();
    pollerInFlight.stop();
  });

  it('validates pollIntervalMs against non-positive, NaN, infinite, and 32-bit-overflowing values while keeping valid intervals (#10148)', async () => {
    const captureInterval = (pollIntervalMs: number | undefined): number | undefined => {
      let seenMs: number | undefined;
      const poller = createMeetingReminderPoller({
        isEnabled: () => true,
        getSession: () => sessionA,
        isBusy: () => true,
        fetchEvents: async () => [],
        onReminder: () => undefined,
        pollIntervalMs,
        setInterval: (_cb, ms) => {
          seenMs = ms;
          return 1;
        },
        clearInterval: () => undefined,
      });
      poller.refreshConfig();
      poller.stop();
      return seenMs;
    };

    expect(captureInterval(undefined)).toBe(MEETING_REMINDER_POLL_MS);
    expect(captureInterval(0)).toBe(MEETING_REMINDER_POLL_MS);
    expect(captureInterval(-1)).toBe(MEETING_REMINDER_POLL_MS);
    expect(captureInterval(0.5)).toBe(MEETING_REMINDER_POLL_MS);
    expect(captureInterval(0.999)).toBe(MEETING_REMINDER_POLL_MS);
    expect(captureInterval(Number.NaN)).toBe(MEETING_REMINDER_POLL_MS);
    expect(captureInterval(Number.POSITIVE_INFINITY)).toBe(MEETING_REMINDER_POLL_MS);
    expect(captureInterval(1.9)).toBe(1);
    expect(captureInterval(50.7)).toBe(50);
    expect(captureInterval(50)).toBe(50);
    expect(captureInterval(1e12)).toBe(2_147_483_647);

    // Malformed non-array fetchEvents result must never throw and logs a diagnostic message.
    const logs: string[] = [];
    const poller = createMeetingReminderPoller({
      isEnabled: () => true,
      getSession: () => sessionA,
      isBusy: () => false,
      fetchEvents: async () => null as unknown as AgendaEvent[],
      onReminder: () => undefined,
      log: (msg) => logs.push(msg),
      now: () => BASE_MS,
      setInterval: () => 1,
      clearInterval: () => undefined,
    });
    await poller.pollNow();
    expect(logs.some((line) => line.includes('non-array events'))).toBe(true);
    poller.stop();
  });

  it('enforces strict ISO-8601 Gregorian timestamps, trims event IDs, tie-breaks deterministically, and validates ludyUrl (#10544)', () => {
    // Reject non-ISO strings, missing timezone, impossible calendar dates, and out-of-range time/offset fields.
    const march3Ms = Date.parse('2026-03-03T09:00:00Z');
    expect(isEventStartingSoon('2026-02-31T09:00:00Z', march3Ms)).toBe(false);
    expect(isEventStartingSoon('2026-02-29T09:00:00Z', Date.parse('2026-03-01T09:00:00Z'))).toBe(false);
    expect(isEventStartingSoon('2026-04-31T09:00:00Z', Date.parse('2026-05-01T09:00:00Z'))).toBe(false);
    expect(isEventStartingSoon('foo 1', Date.parse('2001-01-01T00:00:00Z'))).toBe(false);
    expect(isEventStartingSoon('Dec 13, 2026 10:02:00 GMT', BASE_MS)).toBe(false);
    expect(isEventStartingSoon('2026-12-13', Date.parse('2026-12-13T00:00:00Z'))).toBe(false);
    expect(isEventStartingSoon('2026-12-13T10:02:00', BASE_MS)).toBe(false);
    expect(isEventStartingSoon('2026-12-13T24:00:00Z', Date.parse('2026-12-14T00:00:00Z'))).toBe(false);
    expect(isEventStartingSoon('2026-12-13T10:60:00Z', BASE_MS)).toBe(false);
    expect(isEventStartingSoon('2026-12-13T10:02:60Z', BASE_MS)).toBe(false);
    expect(isEventStartingSoon('2026-12-13T10:02:00+24:00', BASE_MS)).toBe(false);
    expect(isEventStartingSoon('2026-12-13T10:02:00+07:60', BASE_MS)).toBe(false);

    // Accept valid leap day and valid ISO-8601 timezone/fractional variants.
    expect(isEventStartingSoon('2028-02-29T10:02:00Z', Date.parse('2028-02-29T10:00:00Z'))).toBe(true);
    expect(isEventStartingSoon('2026-12-13T10:02:00Z', BASE_MS)).toBe(true);
    expect(isEventStartingSoon('2026-12-13T10:02:00.123456Z', BASE_MS)).toBe(true);
    expect(isEventStartingSoon('2026-12-13T17:02:00+0700', BASE_MS)).toBe(true);

    // Trimmed event.id deduplication across reminderEventKey and selectDueMeetingReminders.
    const cleanEvt = eventAt('evt-1', 60_000);
    const trailingSpaceEvt = eventAt('evt-1 ', 60_000);
    const paddedEvt = eventAt('  evt-1\t', 60_000);
    expect(reminderEventKey(trailingSpaceEvt)).toBe(reminderEventKey(cleanEvt));
    expect(reminderEventKey(paddedEvt)).toBe(reminderEventKey(cleanEvt));

    const reminded = new Set<string>();
    const deduped = selectDueMeetingReminders([trailingSpaceEvt, cleanEvt, paddedEvt], BASE_MS, reminded);
    expect(deduped).toHaveLength(1);
    reminded.add(reminderEventKey(trailingSpaceEvt));
    expect(selectDueMeetingReminders([cleanEvt], BASE_MS, reminded)).toEqual([]);

    // Deterministic tie-breaking when two events share the exact same startsAtMs.
    const tieB = eventAt('evt-b', 120_000);
    const tieA = eventAt('evt-a', 120_000);
    const tieC = eventAt('evt-c', 120_000);
    expect(selectDueMeetingReminders([tieC, tieB, tieA], BASE_MS, new Set<string>()).map((e) => e.id)).toEqual([
      'evt-a',
      'evt-b',
      'evt-c',
    ]);
    expect(selectDueMeetingReminders([tieA, tieC, tieB], BASE_MS, new Set<string>()).map((e) => e.id)).toEqual([
      'evt-a',
      'evt-b',
      'evt-c',
    ]);

    // Validate sess.ludyUrl is a non-empty trimmed string in meetingReminderSessionKey.
    expect(
      meetingReminderSessionKey({
        ludyUrl: '',
        orgId: 'org-a',
        userId: 'user-a',
        meetingsEnabled: true,
        agendaEnabled: true,
      }),
    ).toBeNull();
    expect(
      meetingReminderSessionKey({
        ludyUrl: '   \t\n ',
        orgId: 'org-a',
        userId: 'user-a',
        meetingsEnabled: true,
        agendaEnabled: true,
      }),
    ).toBeNull();
    expect(
      meetingReminderSessionKey({
        ludyUrl: undefined as unknown as string,
        orgId: 'org-a',
        userId: 'user-a',
        meetingsEnabled: true,
        agendaEnabled: true,
      }),
    ).toBeNull();
    expect(
      meetingReminderSessionKey({
        ludyUrl: ' https://app.ludy.vn ',
        apiUrl: '   ',
        orgId: 'org-a',
        userId: 'user-a',
        meetingsEnabled: true,
        agendaEnabled: true,
      }),
    ).toBe(meetingReminderSessionKey(sessionA));
  });

  it('clears prior account reminded state when isBusy() short-circuits pollNow() after a session change (#10544)', async () => {
    let sess: MeetingReminderSession | null = sessionA;
    let busy = false;
    let fetches = 0;
    const reminded: string[] = [];

    const poller = createMeetingReminderPoller({
      isEnabled: () => true,
      getSession: () => sess,
      isBusy: () => busy,
      fetchEvents: async () => {
        fetches += 1;
        return [eventAt('evt-shared', 60_000)];
      },
      onReminder: (ev) => reminded.push(ev.id),
      now: () => BASE_MS,
      setInterval: () => 1,
      clearInterval: () => undefined,
    });

    await poller.pollNow();
    expect(reminded).toEqual(['evt-shared']);
    expect(fetches).toBe(1);

    // Switch to sessionB while busy: pollNow() must clear sessionA's remindedSet before returning on isBusy().
    sess = sessionB;
    busy = true;
    await poller.pollNow();
    expect(fetches).toBe(1);

    // Switch back to sessionA and become idle: evt-shared must fire again because sessionA's state was reset.
    sess = sessionA;
    busy = false;
    await poller.pollNow();
    expect(fetches).toBe(2);
    expect(reminded).toEqual(['evt-shared', 'evt-shared']);
    poller.stop();
  });

  it('coalesces synchronous re-entrant pollNow() invoked inside fetchEvents() into a single fetch (#10544)', async () => {
    let fetchCalls = 0;
    let resolveFetch!: (events: AgendaEvent[]) => void;
    let nestedPromise: Promise<void> | undefined;
    const reminded: string[] = [];

    const poller = createMeetingReminderPoller({
      isEnabled: () => true,
      getSession: () => sessionA,
      isBusy: () => false,
      fetchEvents: () => {
        fetchCalls += 1;
        if (fetchCalls === 1) {
          nestedPromise = poller.pollNow();
        }
        return new Promise<AgendaEvent[]>((resolve) => {
          resolveFetch = resolve;
        });
      },
      onReminder: (ev) => reminded.push(ev.id),
      now: () => BASE_MS,
      setInterval: () => 1,
      clearInterval: () => undefined,
    });

    const outerPromise = poller.pollNow();
    expect(fetchCalls).toBe(1);
    expect(nestedPromise).toBe(outerPromise);

    resolveFetch([eventAt('evt-reentrant', 60_000)]);
    await Promise.all([outerPromise, nestedPromise]);
    expect(fetchCalls).toBe(1);
    expect(reminded).toEqual(['evt-reentrant']);
    poller.stop();
  });

  it('preserves dedupe when onReminder synchronously calls suspend() or refreshConfig(), without leaking across account switch (#10544)', async () => {
    // Case 1: onReminder calls suspend() after receiving evt-1 -> evt-1 stays reminded on resume, evt-2 fires next.
    const deliveredSuspend: string[] = [];
    const pollerSuspend = createMeetingReminderPoller({
      isEnabled: () => true,
      getSession: () => sessionA,
      isBusy: () => false,
      fetchEvents: async () => [eventAt('evt-1', 60_000), eventAt('evt-2', 120_000)],
      onReminder: (ev) => {
        deliveredSuspend.push(ev.id);
        if (ev.id === 'evt-1') pollerSuspend.suspend();
      },
      now: () => BASE_MS,
      setInterval: () => 1,
      clearInterval: () => undefined,
    });

    await pollerSuspend.pollNow();
    expect(deliveredSuspend).toEqual(['evt-1']);

    pollerSuspend.resume();
    await pollerSuspend.pollNow();
    expect(deliveredSuspend).toEqual(['evt-1', 'evt-2']);
    pollerSuspend.stop();

    // Case 2: onReminder calls refreshConfig() for the same session -> evt-1 is still remembered.
    const deliveredRefresh: string[] = [];
    const pollerRefresh = createMeetingReminderPoller({
      isEnabled: () => true,
      getSession: () => sessionA,
      isBusy: () => false,
      fetchEvents: async () => [eventAt('evt-1', 60_000)],
      onReminder: (ev) => {
        deliveredRefresh.push(ev.id);
        pollerRefresh.refreshConfig();
      },
      now: () => BASE_MS,
      setInterval: () => 1,
      clearInterval: () => undefined,
    });

    await pollerRefresh.pollNow();
    await pollerRefresh.pollNow();
    expect(deliveredRefresh).toEqual(['evt-1']);
    pollerRefresh.stop();

    // Case 3: onReminder switches to sessionB and calls refreshConfig() -> sessionA's evt-1 must NOT pollute sessionB.
    let sess: MeetingReminderSession | null = sessionA;
    const deliveredAccountSwitch: string[] = [];
    const pollerAccountSwitch = createMeetingReminderPoller({
      isEnabled: () => true,
      getSession: () => sess,
      isBusy: () => false,
      fetchEvents: async () => [eventAt('evt-1', 60_000)],
      onReminder: (ev) => {
        deliveredAccountSwitch.push(`${sess?.orgId}:${ev.id}`);
        if (sess === sessionA) {
          sess = sessionB;
          pollerAccountSwitch.refreshConfig();
        }
      },
      now: () => BASE_MS,
      setInterval: () => 1,
      clearInterval: () => undefined,
    });

    await pollerAccountSwitch.pollNow();
    await pollerAccountSwitch.pollNow();
    expect(deliveredAccountSwitch).toEqual(['org-a:evt-1', 'org-b:evt-1']);
    pollerAccountSwitch.stop();
  });

  it('evicts the oldest reminded entry in FIFO Set insertion order once MAX_REMINDED_EVENTS is exceeded (#10544)', async () => {
    let currentEvents: AgendaEvent[] = [];
    const reminded: string[] = [];

    const poller = createMeetingReminderPoller({
      isEnabled: () => true,
      getSession: () => sessionA,
      isBusy: () => false,
      fetchEvents: async () => currentEvents,
      onReminder: (ev) => reminded.push(ev.id),
      now: () => BASE_MS,
      setInterval: () => 1,
      clearInterval: () => undefined,
    });

    for (let i = 0; i < MAX_REMINDED_EVENTS; i += MAX_REMINDERS_PER_POLL) {
      currentEvents = [eventAt(`evt-${i}`, 60_000), eventAt(`evt-${i + 1}`, 60_000)];
      await poller.pollNow();
    }
    expect(reminded).toHaveLength(MAX_REMINDED_EVENTS);

    // One more distinct event evicts evt-0 (oldest), while evt-1 remains deduplicated.
    currentEvents = [eventAt('evt-overflow', 60_000)];
    await poller.pollNow();
    expect(reminded).toHaveLength(MAX_REMINDED_EVENTS + 1);

    currentEvents = [eventAt('evt-0', 60_000), eventAt('evt-1', 60_000)];
    await poller.pollNow();
    expect(reminded.slice(-2)).toEqual(['evt-overflow', 'evt-0']);
    poller.stop();
  });

  it('isolates throwing isEnabled, getSession, isBusy, now, setInterval, clearInterval, and log callbacks without uncaught throws or unhandled rejections (#10544)', async () => {
    let throwEnabled = false;
    let throwSession = false;
    let throwBusy = false;
    let throwNow = false;
    let throwClear = false;
    let throwSet = false;
    let throwLog = false;
    let clearCalls = 0;
    let timerCb: (() => void) | undefined;
    const logs: string[] = [];
    const reminded: string[] = [];

    const poller = createMeetingReminderPoller({
      isEnabled: () => {
        if (throwEnabled) throw new Error('isEnabled boom');
        return true;
      },
      getSession: () => {
        if (throwSession) throw new Error('getSession boom');
        return sessionA;
      },
      isBusy: () => {
        if (throwBusy) throw new Error('isBusy boom');
        return false;
      },
      fetchEvents: async () => [eventAt('evt-safe', 60_000)],
      onReminder: (ev) => reminded.push(ev.id),
      now: () => {
        if (throwNow) throw new Error('now boom');
        return BASE_MS;
      },
      setInterval: (cb) => {
        if (throwSet) throw new Error('setInterval boom');
        timerCb = cb;
        return 77;
      },
      clearInterval: () => {
        clearCalls += 1;
        if (throwClear) throw new Error('clearInterval boom');
      },
      log: (msg) => {
        if (throwLog) throw new Error('log boom');
        logs.push(msg);
      },
    });

    // Throwing isEnabled / getSession / setInterval on refreshConfig & resume must not throw.
    throwEnabled = true;
    expect(() => poller.refreshConfig()).not.toThrow();
    await expect(poller.pollNow()).resolves.toBeUndefined();
    throwEnabled = false;

    throwSession = true;
    expect(() => poller.resume()).not.toThrow();
    await expect(poller.pollNow()).resolves.toBeUndefined();
    throwSession = false;

    throwBusy = true;
    throwSet = true;
    expect(() => poller.refreshConfig()).not.toThrow();
    throwSet = false;

    // Arm timer cleanly, then verify throwing isBusy and now inside timer tick and pollNow().
    poller.refreshConfig();
    expect(timerCb).toBeDefined();
    expect(() => timerCb?.()).not.toThrow();
    await expect(poller.pollNow()).resolves.toBeUndefined();
    expect(reminded).toEqual([]);
    throwBusy = false;

    throwNow = true;
    await expect(poller.pollNow()).resolves.toBeUndefined();
    expect(reminded).toEqual([]);
    throwNow = false;

    // Throwing log combined with throwing clearInterval during stop() must never escape or double-clear timer.
    throwLog = true;
    throwClear = true;
    expect(() => poller.stop()).not.toThrow();
    expect(clearCalls).toBe(1);
    expect(() => poller.stop()).not.toThrow();
    expect(clearCalls).toBe(1);

    expect(logs.some((line) => line.includes('isEnabled boom'))).toBe(true);
    expect(logs.some((line) => line.includes('getSession boom'))).toBe(true);
    expect(logs.some((line) => line.includes('setInterval boom'))).toBe(true);
    expect(logs.some((line) => line.includes('isBusy boom'))).toBe(true);
    expect(logs.some((line) => line.includes('now boom'))).toBe(true);
  });
});
