// SPDX-License-Identifier: AGPL-3.0-only
// Hardening unit tests for Ludy Desktop pre-meeting reminder poller (#11375).
import { describe, expect, it, vi } from 'vitest';
import {
  createMeetingReminderPoller,
  isEventStartingSoon,
  MAX_SCANNED_EVENTS,
  meetingReminderSessionKey,
  reminderEventKey,
  selectDueMeetingReminders,
  type MeetingReminderPollerDeps,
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

describe('meeting-reminder hardening (#11375)', () => {
  describe('safe error log sanitization', () => {
    it('strips CRLF, C0/C1 controls, ANSI CSI/OSC escapes, lone surrogates, and bidi/format chars, and caps at 240 code points', async () => {
      const logs: string[] = [];
      let errorToThrow: unknown = new Error(
        '\x1b[31mred\x1b[0m\r\n\x1b]0;spoofed\x07\x9b32mgreen\x00\x07\x7f\x80\x9f\u202e\u2066\u200b\ufeff\ud800\udc00\udc00\ud800ok',
      );

      const poller = createMeetingReminderPoller({
        isEnabled: () => true,
        getSession: () => sessionA,
        isBusy: () => false,
        fetchEvents: async () => {
          throw errorToThrow;
        },
        onReminder: () => undefined,
        log: (msg) => logs.push(msg),
        now: () => BASE_MS,
        setInterval: () => 1,
        clearInterval: () => undefined,
      });

      await poller.pollNow();
      expect(logs).toHaveLength(1);
      const firstLine = logs[0] ?? '';
      expect(firstLine.startsWith('meeting reminder poll failed: ')).toBe(true);
      const detail = firstLine.slice('meeting reminder poll failed: '.length);
      expect(detail).not.toMatch(/[\p{Cc}\p{Cf}]/u);
      expect(detail).not.toContain('\x1b');
      expect(detail).not.toContain('31m');
      expect(detail).not.toContain('spoofed');
      expect(detail).toContain('red');
      expect(detail).toContain('green');
      expect(detail).toContain('ok');
      expect(detail.isWellFormed()).toBe(true);

      // Lone high/low surrogates are stripped while valid emoji surrogate pairs remain intact and bounded at 240 code points.
      errorToThrow = new Error(`a\ud800b\udc00c${'😀'.repeat(300)}`);
      await poller.pollNow();
      const emojiDetail = (logs[1] ?? '').slice('meeting reminder poll failed: '.length);
      expect(emojiDetail.isWellFormed()).toBe(true);
      expect(Array.from(emojiDetail)).toHaveLength(240);
      expect(emojiDetail.startsWith('abc😀')).toBe(true);

      // Purely control/invisible error falls back to 'unknown error'.
      errorToThrow = new Error('\r\n\x1b[31m\u202e\u200b\x00');
      await poller.pollNow();
      expect(logs[2]).toBe('meeting reminder poll failed: unknown error');

      // Throwing error getter and Proxy error never crash logging.
      errorToThrow = {
        get message() {
          throw new Error('getter boom');
        },
      };
      await poller.pollNow();
      expect(logs[3]).toBe('meeting reminder poll failed: unknown error');

      const nullProtoObj = Object.create(null) as Record<string, unknown>;
      errorToThrow = nullProtoObj;
      await poller.pollNow();
      expect(logs[4]).toBe('meeting reminder poll failed: unknown error');

      poller.stop();
    });
  });

  describe('getter-safe & strict session/event parsing', () => {
    it('rejects non-plain, array, prototype-inherited, throwing-getter, and non-string optional session fields', () => {
      expect(meetingReminderSessionKey([] as unknown as MeetingReminderSession)).toBeNull();
      expect(meetingReminderSessionKey(new Date() as unknown as MeetingReminderSession)).toBeNull();
      expect(meetingReminderSessionKey('session' as unknown as MeetingReminderSession)).toBeNull();

      // Prototype-inherited flags or fields fail closed.
      const inherited = Object.create({
        ludyUrl: 'https://app.ludy.vn',
        meetingsEnabled: true,
        agendaEnabled: true,
      }) as MeetingReminderSession;
      expect(meetingReminderSessionKey(inherited)).toBeNull();

      // Non-boolean truthy flags fail closed.
      expect(
        meetingReminderSessionKey({
          ludyUrl: 'https://app.ludy.vn',
          meetingsEnabled: 1 as unknown as boolean,
          agendaEnabled: true,
        }),
      ).toBeNull();
      expect(
        meetingReminderSessionKey({
          ludyUrl: 'https://app.ludy.vn',
          meetingsEnabled: true,
          agendaEnabled: 'true' as unknown as boolean,
        }),
      ).toBeNull();

      // Throwing getters on any field fail closed to null.
      for (const field of ['meetingsEnabled', 'agendaEnabled', 'ludyUrl', 'apiUrl', 'orgId', 'userId']) {
        const hostile: Record<string, unknown> = {
          ludyUrl: 'https://app.ludy.vn',
          apiUrl: 'https://api.ludy.vn',
          orgId: 'org-a',
          userId: 'user-a',
          meetingsEnabled: true,
          agendaEnabled: true,
        };
        Object.defineProperty(hostile, field, {
          enumerable: true,
          get() {
            throw new Error(`boom:${field}`);
          },
        });
        expect(meetingReminderSessionKey(hostile as unknown as MeetingReminderSession)).toBeNull();
      }

      // Reject non-string orgId, userId, apiUrl (other than null/undefined).
      expect(
        meetingReminderSessionKey({
          ...sessionA,
          orgId: 123 as unknown as string,
        }),
      ).toBeNull();
      expect(
        meetingReminderSessionKey({
          ...sessionA,
          userId: {} as unknown as string,
        }),
      ).toBeNull();
      expect(
        meetingReminderSessionKey({
          ...sessionA,
          apiUrl: 456 as unknown as string,
        }),
      ).toBeNull();

      // Valid trimmed orgId/userId/apiUrl and null-prototype plain object succeed.
      const trimmedKey = meetingReminderSessionKey({
        ludyUrl: '  https://app.ludy.vn  ',
        apiUrl: '  https://app.ludy.vn  ',
        orgId: '  org-a  ',
        userId: '  user-a  ',
        meetingsEnabled: true,
        agendaEnabled: true,
      });
      expect(trimmedKey).toBe(meetingReminderSessionKey(sessionA));

      const nullProtoSession = Object.assign(Object.create(null) as Record<string, unknown>, {
        ludyUrl: 'https://app.ludy.vn',
        orgId: null,
        userId: undefined,
        meetingsEnabled: true,
        agendaEnabled: true,
      }) as MeetingReminderSession;
      expect(meetingReminderSessionKey(nullProtoSession)).toBe(
        JSON.stringify(['https://app.ludy.vn', 'https://app.ludy.vn', '', '']),
      );
    });

    it('rejects year < 1 (e.g. 0000-...) while keeping single Date.parse call per valid event', () => {
      const yearZeroIso = '0000-01-01T00:00:00.000Z';
      const yearZeroMs = Date.parse(yearZeroIso);
      expect(isEventStartingSoon(yearZeroIso, yearZeroMs)).toBe(false);
      expect(reminderEventKey({ id: 'evt-y0', startsAt: yearZeroIso })).toBe(`evt-y0|${yearZeroIso}`);

      const spy = vi.spyOn(Date, 'parse');
      try {
        expect(isEventStartingSoon(yearZeroIso, BASE_MS)).toBe(false);
        expect(spy).not.toHaveBeenCalled();

        const valid = eventAt('evt-ok', 60_000);
        const due = selectDueMeetingReminders([valid], BASE_MS, new Set<string>());
        expect(due.map((e) => e.id)).toEqual(['evt-ok']);
        expect(spy).toHaveBeenCalledTimes(1);
      } finally {
        spy.mockRestore();
      }
    });

    it('makes reminderEventKey null-safe, getter-safe, prototype-safe, and deterministic for non-string startsAt', () => {
      expect(reminderEventKey(null as unknown as Pick<AgendaEvent, 'id' | 'startsAt'>)).toBe('|');
      expect(reminderEventKey(undefined as unknown as Pick<AgendaEvent, 'id' | 'startsAt'>)).toBe('|');
      expect(reminderEventKey([] as unknown as Pick<AgendaEvent, 'id' | 'startsAt'>)).toBe('|');

      const inherited = Object.create({
        id: 'evt-proto',
        startsAt: new Date(BASE_MS + 60_000).toISOString(),
      }) as Pick<AgendaEvent, 'id' | 'startsAt'>;
      expect(reminderEventKey(inherited)).toBe('|');

      const throwingStartsAt = {
        id: 'evt-1',
        get startsAt(): string {
          throw new Error('getter boom');
        },
      };
      expect(reminderEventKey(throwingStartsAt)).toBe('|');

      expect(reminderEventKey({ id: ' evt-1 ', startsAt: undefined as unknown as string })).toBe('evt-1|');
      expect(reminderEventKey({ id: ' evt-1 ', startsAt: null as unknown as string })).toBe('evt-1|');
      expect(reminderEventKey({ id: ' evt-1 ', startsAt: 12345 as unknown as string })).toBe('evt-1|');
      expect(reminderEventKey({ id: ' evt-1 ', startsAt: '  not-a-date  ' })).toBe('evt-1|not-a-date');
    });

    it('skips throwing event getters/inherited fields, caps scanned events at MAX_SCANNED_EVENTS, and sorts by UTF-16 code units', () => {
      const throwingIdEvent = {
        get id(): string {
          throw new Error('id boom');
        },
        startsAt: new Date(BASE_MS + 60_000).toISOString(),
      };
      const throwingStartsAtEvent = {
        id: 'evt-bad-start',
        get startsAt(): string {
          throw new Error('startsAt boom');
        },
      };
      const inheritedEvent = Object.create({
        id: 'evt-inherited',
        startsAt: new Date(BASE_MS + 60_000).toISOString(),
      });
      const upperEvt = eventAt('evt-B', 60_000);
      const lowerEvt = eventAt('evt-a', 60_000);

      // UTF-16 code unit order places 'B' (66) before 'a' (97), unlike localeCompare in English locales.
      const selected = selectDueMeetingReminders(
        [
          throwingIdEvent as unknown as AgendaEvent,
          throwingStartsAtEvent as unknown as AgendaEvent,
          inheritedEvent as unknown as AgendaEvent,
          lowerEvt,
          upperEvt,
        ],
        BASE_MS,
        new Set<string>(),
      );
      expect(selected.map((e) => e.id)).toEqual(['evt-B', 'evt-a']);

      // Events beyond MAX_SCANNED_EVENTS are not scanned.
      const paddedEvents: AgendaEvent[] = [];
      for (let i = 0; i < MAX_SCANNED_EVENTS; i += 1) {
        paddedEvents.push(eventAt(`far-${i}`, 60 * 60_000));
      }
      paddedEvents.push(eventAt('evt-beyond-cap', 60_000));
      expect(selectDueMeetingReminders(paddedEvents, BASE_MS, new Set<string>())).toEqual([]);
    });
  });

  describe('re-entrant callback fencing & mid-flight switch guards', () => {
    it('prevents cross-session dedupe pollution when onReminder bounces A -> B -> A via refreshConfig()', async () => {
      let sess: MeetingReminderSession | null = sessionA;
      let bounced = false;
      const delivered: string[] = [];

      const poller = createMeetingReminderPoller({
        isEnabled: () => true,
        getSession: () => sess,
        isBusy: () => false,
        fetchEvents: async () => [eventAt('evt-bounce', 60_000)],
        onReminder: (ev) => {
          delivered.push(ev.id);
          if (!bounced) {
            bounced = true;
            sess = sessionB;
            poller.refreshConfig();
            sess = sessionA;
            poller.refreshConfig();
          }
        },
        now: () => BASE_MS,
        setInterval: () => 1,
        clearInterval: () => undefined,
      });

      await poller.pollNow();
      // Let any refreshConfig-triggered poll finish cleanly.
      await Promise.resolve();
      await poller.pollNow();
      // Because sessionEpoch changed during A -> B -> A inside onReminder, the fresh sessionA
      // must NOT have evt-bounce pre-marked as reminded from the invalidated pre-bounce poll.
      expect(delivered).toEqual(['evt-bounce', 'evt-bounce']);
      poller.stop();
    });

    it('fences inFlight and stops stale timer on mid-flight session switch without clobbering a newer in-flight poll', async () => {
      // Subcase 1: Silent mid-flight switch stops stale timer so timer & activeKey stay aligned.
      let sess: MeetingReminderSession | null = sessionA;
      let resolveFetch1!: (events: AgendaEvent[]) => void;
      let activeTimers = 0;
      const reminded: string[] = [];

      const poller1 = createMeetingReminderPoller({
        isEnabled: () => true,
        getSession: () => sess,
        isBusy: () => false,
        fetchEvents: () =>
          new Promise<AgendaEvent[]>((resolve) => {
            resolveFetch1 = resolve;
          }),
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

      poller1.refreshConfig();
      expect(activeTimers).toBe(1);
      const pending1 = poller1.pollNow();
      sess = sessionB;
      resolveFetch1([eventAt('evt-stale-a', 60_000)]);
      await pending1;
      expect(reminded).toEqual([]);
      expect(activeTimers).toBe(0);
      // Subsequent refreshConfig cleanly re-arms timer for sessionB.
      poller1.refreshConfig();
      expect(activeTimers).toBe(1);
      poller1.stop();

      // Subcase 2: Switching to sessionB mid-flight and starting sessionB's poll preserves sessionB's inFlight.
      let sess2: MeetingReminderSession | null = sessionA;
      let resolveA!: (events: AgendaEvent[]) => void;
      let resolveB!: (events: AgendaEvent[]) => void;
      let call = 0;
      const reminded2: string[] = [];

      const poller2 = createMeetingReminderPoller({
        isEnabled: () => true,
        getSession: () => sess2,
        isBusy: () => false,
        fetchEvents: () => {
          call += 1;
          if (call === 1) {
            return new Promise<AgendaEvent[]>((resolve) => {
              resolveA = resolve;
            });
          }
          return new Promise<AgendaEvent[]>((resolve) => {
            resolveB = resolve;
          });
        },
        onReminder: (ev) => reminded2.push(ev.id),
        now: () => BASE_MS,
        setInterval: () => 1,
        clearInterval: () => undefined,
      });

      const pollA = poller2.pollNow();
      sess2 = sessionB;
      const pollB1 = poller2.pollNow();
      // Settling stale pollA must NOT clear pollB1's inFlight entry.
      resolveA([eventAt('evt-stale-a', 60_000)]);
      await pollA;
      const pollB2 = poller2.pollNow();
      expect(pollB2).toBe(pollB1);
      expect(call).toBe(2);

      resolveB([eventAt('evt-fresh-b', 60_000)]);
      await Promise.all([pollB1, pollB2]);
      expect(reminded2).toEqual(['evt-fresh-b']);
      poller2.stop();
    });

    it('keeps activeKey stable across repeated busy ticks for the same session without resetting reminded state', async () => {
      let busy = true;
      let fetches = 0;
      const reminded: string[] = [];

      const poller = createMeetingReminderPoller({
        isEnabled: () => true,
        getSession: () => sessionA,
        isBusy: () => busy,
        fetchEvents: async () => {
          fetches += 1;
          return [eventAt('evt-1', 60_000)];
        },
        onReminder: (ev) => reminded.push(ev.id),
        now: () => BASE_MS,
        setInterval: () => 1,
        clearInterval: () => undefined,
      });

      // Multiple busy ticks before becoming idle keep activeKey latched to sessionA.
      await poller.pollNow();
      await poller.pollNow();
      expect(fetches).toBe(0);

      busy = false;
      await poller.pollNow();
      expect(fetches).toBe(1);
      expect(reminded).toEqual(['evt-1']);

      // Subsequent busy ticks on the same session must not clear remindedSet.
      busy = true;
      await poller.pollNow();
      await poller.pollNow();
      busy = false;
      await poller.pollNow();
      expect(reminded).toEqual(['evt-1']);
      poller.stop();
    });
  });

  describe('timer & dependency boundary hardening', () => {
    it('handles null/invalid deps and non-function optional or required hooks without uncaught throws', async () => {
      const inert = createMeetingReminderPoller(null as unknown as MeetingReminderPollerDeps);
      expect(() => inert.refreshConfig()).not.toThrow();
      await expect(inert.pollNow()).resolves.toBeUndefined();
      expect(() => inert.suspend()).not.toThrow();
      expect(() => inert.resume()).not.toThrow();
      expect(() => inert.stop()).not.toThrow();

      // Non-function optional hooks fall back safely without throwing.
      const pollerBadOptionals = createMeetingReminderPoller({
        isEnabled: () => true,
        getSession: () => sessionA,
        isBusy: () => false,
        fetchEvents: async () => [eventAt('evt-opt', 60_000)],
        onReminder: () => undefined,
        now: 'not-a-fn' as unknown as () => number,
        log: 123 as unknown as (msg: string) => void,
        setInterval: () => 1,
        clearInterval: 'not-a-fn' as unknown as (h: unknown) => void,
      });
      expect(() => pollerBadOptionals.refreshConfig()).not.toThrow();
      await expect(pollerBadOptionals.pollNow()).resolves.toBeUndefined();
      expect(() => pollerBadOptionals.stop()).not.toThrow();

      // Non-function fetchEvents / onReminder log safely and never crash or reject.
      const logs: string[] = [];
      const pollerBadFetch = createMeetingReminderPoller({
        isEnabled: () => true,
        getSession: () => sessionA,
        isBusy: () => false,
        fetchEvents: 'bad' as unknown as () => Promise<readonly AgendaEvent[]>,
        onReminder: () => undefined,
        log: (m) => logs.push(m),
        now: () => BASE_MS,
        setInterval: () => 1,
        clearInterval: () => undefined,
      });
      await expect(pollerBadFetch.pollNow()).resolves.toBeUndefined();
      expect(logs.some((l) => l.includes('fetchEvents is not a function'))).toBe(true);
      pollerBadFetch.stop();

      const pollerBadCallback = createMeetingReminderPoller({
        isEnabled: () => true,
        getSession: () => sessionA,
        isBusy: () => false,
        fetchEvents: async () => [eventAt('evt-cb', 60_000)],
        onReminder: 42 as unknown as (ev: AgendaEvent) => void,
        log: (m) => logs.push(m),
        now: () => BASE_MS,
        setInterval: () => 1,
        clearInterval: () => undefined,
      });
      await expect(pollerBadCallback.pollNow()).resolves.toBeUndefined();
      expect(logs.some((l) => l.includes('onReminder is not a function'))).toBe(true);
      pollerBadCallback.stop();
    });

    it('clears redundant timer handle when setInterval re-entrantly arms another timer', () => {
      let nextHandle = 1;
      const cleared: unknown[] = [];
      let reentered = false;

      const poller = createMeetingReminderPoller({
        isEnabled: () => true,
        getSession: () => sessionA,
        isBusy: () => true,
        fetchEvents: async () => [],
        onReminder: () => undefined,
        now: () => BASE_MS,
        setInterval: () => {
          const handle = nextHandle;
          nextHandle += 1;
          if (!reentered) {
            reentered = true;
            // Re-entrantly arm timer while outer setInterval is still on the stack.
            poller.refreshConfig();
          }
          return handle;
        },
        clearInterval: (handle) => {
          cleared.push(handle);
        },
      });

      poller.refreshConfig();
      // Inner refreshConfig armed handle 2; outer setInterval returned handle 1 which must be cleared immediately.
      expect(cleared).toEqual([1]);

      poller.stop();
      // Stopping clears the live handle 2 as well, leaving zero leaked handles.
      expect(cleared).toEqual([1, 2]);
    });

    it('short-circuits pollNow() cleanly when now() returns NaN or Infinity without scanning events', async () => {
      let nowVal = Number.NaN;
      let idGetterCalls = 0;
      const reminded: string[] = [];

      const spyEvent = {
        get id(): string {
          idGetterCalls += 1;
          return 'evt-never-scanned';
        },
        startsAt: new Date(BASE_MS + 60_000).toISOString(),
        endsAt: new Date(BASE_MS + 30 * 60_000).toISOString(),
        title: 'Họp test',
        joinHost: 'meet.google.com',
      } as AgendaEvent;

      const poller = createMeetingReminderPoller({
        isEnabled: () => true,
        getSession: () => sessionA,
        isBusy: () => false,
        fetchEvents: async () => [spyEvent],
        onReminder: (ev) => reminded.push(ev.id),
        now: () => nowVal,
        setInterval: () => 1,
        clearInterval: () => undefined,
      });

      await poller.pollNow();
      nowVal = Number.POSITIVE_INFINITY;
      await poller.pollNow();
      nowVal = Number.NEGATIVE_INFINITY;
      await poller.pollNow();

      expect(idGetterCalls).toBe(0);
      expect(reminded).toEqual([]);
      poller.stop();
    });
  });
});
