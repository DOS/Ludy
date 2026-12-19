// SPDX-License-Identifier: AGPL-3.0-only
// Pre-meeting 5-minute reminder poller for Ludy Desktop (#8536):
//   - Polls upcoming meetings every 60 s only when running interactively, signed in with meetings + agenda enabled,
//     idle (never interrupting an active recording/consent/upload), and not suspended.
//   - Deduplicates by canonical `reminderEventKey` (`${event.id}|<epochMs>` with raw fallback) per configured session key
//     (cleared on sign-out / account switch, preserved across sleep) so each imminent meeting triggers at most one
//     content-free OS reminder (rescheduled times remind again).
//   - Uses monotonic sequence + session-key guards to discard stale in-flight responses.
import type { AgendaEvent } from '../server-api.ts';

export const MEETING_REMINDER_WINDOW_MS = 5 * 60 * 1000;
export const MEETING_REMINDER_LATE_GRACE_MS = 2 * 60 * 1000;
export const MEETING_REMINDER_POLL_MS = 60_000;
export const MAX_REMINDERS_PER_POLL = 2;
export const MAX_REMINDED_EVENTS = 200;
const MAX_TIMER_INTERVAL_MS = 2_147_483_647;

export interface MeetingReminderSession {
  ludyUrl: string;
  apiUrl?: string | undefined;
  orgId?: string | null | undefined;
  userId?: string | null | undefined;
  meetingsEnabled: boolean;
  agendaEnabled: boolean;
}

export interface MeetingReminderPollerDeps {
  isEnabled(): boolean;
  getSession(): MeetingReminderSession | null;
  isBusy(): boolean;
  fetchEvents(): Promise<readonly AgendaEvent[]>;
  onReminder(event: AgendaEvent): void;
  pollIntervalMs?: number | undefined;
  now?: (() => number) | undefined;
  setInterval?: ((cb: () => void, ms: number) => unknown) | undefined;
  clearInterval?: ((handle: unknown) => void) | undefined;
  log?: ((message: string) => void) | undefined;
}

export interface MeetingReminderPoller {
  refreshConfig(): void;
  pollNow(): Promise<void>;
  suspend(): void;
  resume(): void;
  stop(): void;
}

function parseEventStartMs(startsAt: unknown): number {
  if (typeof startsAt !== 'string' || startsAt.length === 0) return Number.NaN;
  return Date.parse(startsAt);
}

function isStartMsStartingSoon(startsAtMs: number, nowMs: number): boolean {
  if (!Number.isFinite(startsAtMs) || !Number.isFinite(nowMs)) return false;
  const deltaMs = startsAtMs - nowMs;
  return deltaMs <= MEETING_REMINDER_WINDOW_MS && deltaMs >= -MEETING_REMINDER_LATE_GRACE_MS;
}

function formatReminderEventKey(id: string, startsAt: string, parsedMs: number): string {
  const canonicalStartsAt = Number.isFinite(parsedMs) ? String(parsedMs) : startsAt;
  return `${id}|${canonicalStartsAt}`;
}

/** True when a calendar event starts within [-2 min, +5 min] of `nowMs`. */
export function isEventStartingSoon(startsAt: string, nowMs: number): boolean {
  if (!Number.isFinite(nowMs)) return false;
  return isStartMsStartingSoon(parseEventStartMs(startsAt), nowMs);
}

export function reminderEventKey(event: Pick<AgendaEvent, 'id' | 'startsAt'>): string {
  const parsedMs = parseEventStartMs(event.startsAt);
  return formatReminderEventKey(event.id, event.startsAt, parsedMs);
}

function selectDueMeetingReminderEntries(
  events: readonly AgendaEvent[],
  nowMs: number,
  remindedKeys: ReadonlySet<string>,
): Array<{ event: AgendaEvent; key: string; startsAtMs: number }> {
  if (!Array.isArray(events) || !Number.isFinite(nowMs)) return [];
  const due: Array<{ event: AgendaEvent; key: string; startsAtMs: number }> = [];
  const seenKeys = new Set<string>();
  for (const event of events) {
    if (event === null || typeof event !== 'object') continue;
    if (typeof event.id !== 'string' || event.id.trim().length === 0) continue;
    const startsAtMs = parseEventStartMs(event.startsAt);
    if (!isStartMsStartingSoon(startsAtMs, nowMs)) continue;
    const key = formatReminderEventKey(event.id, event.startsAt, startsAtMs);
    if (remindedKeys.has(key) || seenKeys.has(key)) continue;
    seenKeys.add(key);
    due.push({ event, key, startsAtMs });
  }
  due.sort((a, b) => a.startsAtMs - b.startsAtMs);
  return due;
}

/** Filters events starting within [-2 min, +5 min] that have not been reminded yet, earliest first. */
export function selectDueMeetingReminders(
  events: readonly AgendaEvent[],
  nowMs: number,
  remindedKeys: ReadonlySet<string>,
): AgendaEvent[] {
  return selectDueMeetingReminderEntries(events, nowMs, remindedKeys).map((entry) => entry.event);
}

export function meetingReminderSessionKey(sess: MeetingReminderSession | null): string | null {
  if (!sess || !sess.meetingsEnabled || !sess.agendaEnabled) return null;
  const apiUrl = sess.apiUrl ?? sess.ludyUrl;
  return JSON.stringify([sess.ludyUrl, apiUrl, sess.orgId ?? '', sess.userId ?? '']);
}

export function createMeetingReminderPoller(deps: MeetingReminderPollerDeps): MeetingReminderPoller {
  const rawIntervalMs = deps.pollIntervalMs;
  const intervalMs =
    typeof rawIntervalMs === 'number' && Number.isFinite(rawIntervalMs) && rawIntervalMs > 0
      ? Math.min(rawIntervalMs, MAX_TIMER_INTERVAL_MS)
      : MEETING_REMINDER_POLL_MS;
  const now = deps.now ?? (() => Date.now());
  const setTimer = deps.setInterval ?? ((cb: () => void, ms: number) => setInterval(cb, ms));
  const clearTimer = deps.clearInterval ?? ((h: unknown) => clearInterval(h as ReturnType<typeof setInterval>));
  const log = deps.log ?? (() => undefined);

  let timer: unknown;
  let suspended = false;
  let activeKey: string | null = null;
  let pollSeq = 0;
  let inFlight: { key: string; promise: Promise<void> } | null = null;
  const remindedOrder: string[] = [];
  const remindedSet = new Set<string>();

  const rememberEvent = (key: string): void => {
    if (remindedSet.has(key)) return;
    remindedSet.add(key);
    remindedOrder.push(key);
    if (remindedOrder.length > MAX_REMINDED_EVENTS) {
      const oldest = remindedOrder.shift();
      if (oldest !== undefined) remindedSet.delete(oldest);
    }
  };

  const clearReminded = (): void => {
    remindedOrder.length = 0;
    remindedSet.clear();
  };

  const stopTimer = (): void => {
    if (timer !== undefined) clearTimer(timer);
    timer = undefined;
  };

  const resetSessionState = (): void => {
    pollSeq += 1;
    inFlight = null;
    activeKey = null;
    clearReminded();
    stopTimer();
  };

  const configuredSessionKey = (): string | null => {
    if (!deps.isEnabled()) return null;
    return meetingReminderSessionKey(deps.getSession());
  };

  const pollNow = async (): Promise<void> => {
    if (suspended) return;
    const key = configuredSessionKey();
    if (key === null) {
      resetSessionState();
      return;
    }
    if (deps.isBusy()) return;
    if (inFlight !== null && inFlight.key === key) return inFlight.promise;
    if (key !== activeKey) {
      activeKey = key;
      clearReminded();
    }
    const seq = ++pollSeq;

    const run = (async (): Promise<void> => {
      try {
        const events = await deps.fetchEvents();
        if (seq !== pollSeq || suspended) return;
        const currentKey = configuredSessionKey();
        if (currentKey === null) {
          resetSessionState();
          return;
        }
        if (currentKey !== key || deps.isBusy()) return;
        if (!Array.isArray(events)) {
          log('meeting reminder poll ignored non-array events');
          return;
        }
        const due = selectDueMeetingReminderEntries(events, now(), remindedSet);
        let fired = 0;
        for (const { event, key: eventKey } of due) {
          if (fired >= MAX_REMINDERS_PER_POLL) break;
          if (seq !== pollSeq || suspended) break;
          const loopKey = configuredSessionKey();
          if (loopKey === null) {
            resetSessionState();
            break;
          }
          if (loopKey !== key || deps.isBusy()) break;
          try {
            deps.onReminder(event);
          } catch (error: unknown) {
            log(`meeting reminder callback failed: ${error instanceof Error ? error.message : String(error)}`);
            continue;
          }
          if (seq === pollSeq && activeKey === key) {
            rememberEvent(eventKey);
          }
          fired += 1;
        }
      } catch (error: unknown) {
        log(`meeting reminder poll failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    })();

    const tracked = run.finally(() => {
      if (inFlight?.promise === tracked) inFlight = null;
    });
    if (seq === pollSeq) inFlight = { key, promise: tracked };
    return tracked;
  };

  const refreshConfig = (): void => {
    const key = configuredSessionKey();
    if (key === null) {
      resetSessionState();
      return;
    }
    const changed = key !== activeKey;
    if (changed) {
      pollSeq += 1;
      inFlight = null;
      activeKey = key;
      clearReminded();
      stopTimer();
    }
    if (suspended) {
      stopTimer();
      return;
    }
    if (changed) {
      timer = setTimer(() => void pollNow(), intervalMs);
      void pollNow();
    } else if (timer === undefined) {
      timer = setTimer(() => void pollNow(), intervalMs);
    }
  };

  return {
    refreshConfig,
    pollNow,
    suspend() {
      suspended = true;
      pollSeq += 1;
      inFlight = null;
      stopTimer();
    },
    resume() {
      suspended = false;
      const key = configuredSessionKey();
      if (key === null) {
        resetSessionState();
        return;
      }
      if (key !== activeKey) {
        pollSeq += 1;
        inFlight = null;
        activeKey = key;
        clearReminded();
        stopTimer();
      }
      if (timer === undefined) timer = setTimer(() => void pollNow(), intervalMs);
      void pollNow();
    },
    stop() {
      suspended = false;
      resetSessionState();
    },
  };
}
