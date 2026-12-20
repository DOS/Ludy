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
const ISO_DATE_TIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?:[Zz]|([+-])(\d{2}):?(\d{2}))$/;

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    try {
      return String(error.message);
    } catch {
      return 'unknown error';
    }
  }
  try {
    return String(error);
  } catch {
    return 'unknown error';
  }
}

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
  if (typeof startsAt !== 'string') return Number.NaN;
  const trimmed = startsAt.trim();
  if (trimmed.length === 0) return Number.NaN;
  const match = ISO_DATE_TIME_RE.exec(trimmed);
  if (!match) return Number.NaN;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] === undefined ? 0 : Number(match[6]);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return Number.NaN;
  }

  if (match[9] !== undefined && match[10] !== undefined) {
    const tzHour = Number(match[9]);
    const tzMinute = Number(match[10]);
    if (tzHour > 23 || tzMinute > 59) return Number.NaN;
  }

  const probe = new Date(Date.UTC(year, month - 1, day));
  if (year < 100) probe.setUTCFullYear(year, month - 1, day);
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) {
    return Number.NaN;
  }

  return Date.parse(trimmed);
}

function isStartMsStartingSoon(startsAtMs: number, nowMs: number): boolean {
  if (!Number.isFinite(startsAtMs) || !Number.isFinite(nowMs)) return false;
  const deltaMs = startsAtMs - nowMs;
  return deltaMs <= MEETING_REMINDER_WINDOW_MS && deltaMs >= -MEETING_REMINDER_LATE_GRACE_MS;
}

function formatReminderEventKey(id: string, startsAt: string, parsedMs: number): string {
  const normalizedId = typeof id === 'string' ? id.trim() : '';
  const canonicalStartsAt = Number.isFinite(parsedMs) ? String(parsedMs) : startsAt;
  return `${normalizedId}|${canonicalStartsAt}`;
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
    if (typeof event.id !== 'string') continue;
    const trimmedId = event.id.trim();
    if (trimmedId.length === 0) continue;
    const startsAtMs = parseEventStartMs(event.startsAt);
    if (!isStartMsStartingSoon(startsAtMs, nowMs)) continue;
    const key = formatReminderEventKey(trimmedId, event.startsAt, startsAtMs);
    if (remindedKeys.has(key) || seenKeys.has(key)) continue;
    seenKeys.add(key);
    due.push({ event, key, startsAtMs });
  }
  due.sort((a, b) => a.startsAtMs - b.startsAtMs || a.key.localeCompare(b.key));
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
  if (typeof sess.ludyUrl !== 'string') return null;
  const ludyUrl = sess.ludyUrl.trim();
  if (ludyUrl.length === 0) return null;
  const trimmedApiUrl = typeof sess.apiUrl === 'string' ? sess.apiUrl.trim() : '';
  const apiUrl = trimmedApiUrl.length > 0 ? trimmedApiUrl : ludyUrl;
  return JSON.stringify([ludyUrl, apiUrl, sess.orgId ?? '', sess.userId ?? '']);
}

export function createMeetingReminderPoller(deps: MeetingReminderPollerDeps): MeetingReminderPoller {
  const rawIntervalMs = deps.pollIntervalMs;
  const flooredIntervalMs =
    typeof rawIntervalMs === 'number' && Number.isFinite(rawIntervalMs) ? Math.floor(rawIntervalMs) : 0;
  const intervalMs =
    flooredIntervalMs > 0 ? Math.min(flooredIntervalMs, MAX_TIMER_INTERVAL_MS) : MEETING_REMINDER_POLL_MS;
  const now = deps.now ?? (() => Date.now());
  const setTimer = deps.setInterval ?? ((cb: () => void, ms: number) => setInterval(cb, ms));
  const clearTimer = deps.clearInterval ?? ((h: unknown) => clearInterval(h as ReturnType<typeof setInterval>));
  const log = deps.log ?? (() => undefined);

  let timer: unknown;
  let stopped = false;
  let suspended = false;
  let activeKey: string | null = null;
  let pollSeq = 0;
  let inFlight: { key: string; promise: Promise<void> } | null = null;
  const remindedSet = new Set<string>();

  const safeLog = (message: string): void => {
    try {
      log(message);
    } catch {
      // Never let a throwing logger abort polling or teardown.
    }
  };

  const safeIsEnabled = (): boolean => {
    try {
      return Boolean(deps.isEnabled());
    } catch (error: unknown) {
      safeLog(`meeting reminder isEnabled failed: ${errorMessage(error)}`);
      return false;
    }
  };

  const safeGetSession = (): MeetingReminderSession | null => {
    try {
      return deps.getSession();
    } catch (error: unknown) {
      safeLog(`meeting reminder getSession failed: ${errorMessage(error)}`);
      return null;
    }
  };

  const safeIsBusy = (): boolean => {
    try {
      return Boolean(deps.isBusy());
    } catch (error: unknown) {
      safeLog(`meeting reminder isBusy failed: ${errorMessage(error)}`);
      return true;
    }
  };

  const safeNow = (): number => {
    try {
      return now();
    } catch (error: unknown) {
      safeLog(`meeting reminder now failed: ${errorMessage(error)}`);
      return Number.NaN;
    }
  };

  const rememberEvent = (key: string): void => {
    if (remindedSet.has(key)) return;
    remindedSet.add(key);
    while (remindedSet.size > MAX_REMINDED_EVENTS) {
      const oldest = remindedSet.values().next().value;
      if (oldest === undefined) break;
      remindedSet.delete(oldest);
    }
  };

  const clearReminded = (): void => {
    remindedSet.clear();
  };

  const stopTimer = (): void => {
    if (timer === undefined) return;
    const handle = timer;
    timer = undefined;
    try {
      clearTimer(handle);
    } catch (error: unknown) {
      safeLog(`meeting reminder clearInterval failed: ${errorMessage(error)}`);
    } finally {
      if (timer === handle) timer = undefined;
    }
  };

  const startTimer = (): void => {
    if (timer !== undefined || stopped || suspended) return;
    let handle: unknown;
    try {
      handle = setTimer(() => {
        void pollNow();
      }, intervalMs);
    } catch (error: unknown) {
      safeLog(`meeting reminder setInterval failed: ${errorMessage(error)}`);
      return;
    }
    if (stopped || suspended || activeKey === null) {
      if (handle !== undefined) {
        try {
          clearTimer(handle);
        } catch (error: unknown) {
          safeLog(`meeting reminder clearInterval failed: ${errorMessage(error)}`);
        }
      }
      return;
    }
    timer = handle;
  };

  const resetSessionState = (): void => {
    pollSeq += 1;
    inFlight = null;
    activeKey = null;
    clearReminded();
    stopTimer();
  };

  const configuredSessionKey = (): string | null => {
    if (!safeIsEnabled()) return null;
    try {
      return meetingReminderSessionKey(safeGetSession());
    } catch (error: unknown) {
      safeLog(`meeting reminder session key failed: ${errorMessage(error)}`);
      return null;
    }
  };

  const pollNow = (): Promise<void> => {
    if (stopped || suspended) return Promise.resolve();
    const key = configuredSessionKey();
    if (stopped || suspended) return Promise.resolve();
    if (key === null) {
      resetSessionState();
      return Promise.resolve();
    }
    const busy = safeIsBusy();
    if (stopped || suspended) return Promise.resolve();
    if (key !== activeKey) {
      pollSeq += 1;
      inFlight = null;
      clearReminded();
      activeKey = busy ? null : key;
    }
    if (busy) return Promise.resolve();
    if (inFlight !== null && inFlight.key === key) return inFlight.promise;

    const seq = ++pollSeq;
    let resolveTracked!: () => void;
    const tracked = new Promise<void>((resolve) => {
      resolveTracked = resolve;
    });
    const entry = { key, promise: tracked };
    inFlight = entry;

    void (async (): Promise<void> => {
      try {
        const events = await deps.fetchEvents();
        if (stopped || seq !== pollSeq || suspended) return;
        const currentKey = configuredSessionKey();
        if (stopped || seq !== pollSeq || suspended) return;
        if (currentKey === null) {
          resetSessionState();
          return;
        }
        if (currentKey !== key) {
          pollSeq += 1;
          inFlight = null;
          activeKey = null;
          clearReminded();
          return;
        }
        if (safeIsBusy()) return;
        if (stopped || seq !== pollSeq || suspended) return;
        if (!Array.isArray(events)) {
          safeLog('meeting reminder poll ignored non-array events');
          return;
        }
        const nowMs = safeNow();
        if (stopped || seq !== pollSeq || suspended) return;
        const due = selectDueMeetingReminderEntries(events, nowMs, remindedSet);
        let fired = 0;
        for (const { event, key: eventKey } of due) {
          if (fired >= MAX_REMINDERS_PER_POLL) break;
          if (stopped || seq !== pollSeq || suspended) break;
          const loopKey = configuredSessionKey();
          if (stopped || seq !== pollSeq || suspended) break;
          if (loopKey === null) {
            resetSessionState();
            break;
          }
          if (loopKey !== key) {
            pollSeq += 1;
            inFlight = null;
            activeKey = null;
            clearReminded();
            break;
          }
          if (safeIsBusy()) break;
          if (stopped || seq !== pollSeq || suspended) break;
          try {
            deps.onReminder(event);
          } catch (error: unknown) {
            safeLog(`meeting reminder callback failed: ${errorMessage(error)}`);
            continue;
          }
          if (!stopped && activeKey === key) {
            rememberEvent(eventKey);
          }
          fired += 1;
        }
      } catch (error: unknown) {
        safeLog(`meeting reminder poll failed: ${errorMessage(error)}`);
      } finally {
        if (inFlight === entry) inFlight = null;
        resolveTracked();
      }
    })();

    return tracked;
  };

  const refreshConfig = (): void => {
    if (stopped) return;
    const key = configuredSessionKey();
    if (stopped) return;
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
    if (stopped || suspended) {
      stopTimer();
      return;
    }
    if (changed) {
      startTimer();
      void pollNow();
    } else if (timer === undefined) {
      startTimer();
    }
  };

  return {
    refreshConfig,
    pollNow,
    suspend() {
      if (stopped) return;
      suspended = true;
      pollSeq += 1;
      inFlight = null;
      stopTimer();
    },
    resume() {
      if (stopped) return;
      suspended = false;
      const key = configuredSessionKey();
      if (stopped || suspended) return;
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
      if (stopped || suspended) return;
      if (timer === undefined) startTimer();
      void pollNow();
    },
    stop() {
      if (stopped) return;
      stopped = true;
      suspended = false;
      resetSessionState();
    },
  };
}
