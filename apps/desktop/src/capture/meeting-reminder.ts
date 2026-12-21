// SPDX-License-Identifier: AGPL-3.0-only
// Pre-meeting 5-minute reminder poller for Ludy Desktop (#8536):
//   - Polls upcoming meetings every 60 s only when running interactively, signed in with meetings + agenda enabled,
//     idle (never interrupting an active recording/consent/upload), and not suspended.
//   - Deduplicates by canonical `reminderEventKey` (`${event.id}|<epochMs>` with raw fallback) per configured session key
//     (cleared on sign-out / account switch, preserved across sleep) so each imminent meeting triggers at most one
//     content-free OS reminder (rescheduled times remind again).
//   - Uses monotonic sequence, session-epoch, and session-key guards to discard stale in-flight responses and prevent
//     cross-session dedupe pollution.
import type { AgendaEvent } from '../server-api.ts';

export const MEETING_REMINDER_WINDOW_MS = 5 * 60 * 1000;
export const MEETING_REMINDER_LATE_GRACE_MS = 2 * 60 * 1000;
export const MEETING_REMINDER_POLL_MS = 60_000;
export const MAX_REMINDERS_PER_POLL = 2;
export const MAX_REMINDED_EVENTS = 200;
export const MAX_SCANNED_EVENTS = 500;
const MAX_TIMER_INTERVAL_MS = 2_147_483_647;
const MAX_LOG_ERROR_CODE_POINTS = 240;
const MAX_LOG_RAW_SCAN_UNITS = 4096;
const FORMAT_CHAR_RE = /^\p{Cf}$/u;
const ISO_DATE_TIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?:[Zz]|([+-])(\d{2}):?(\d{2}))$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  try {
    const proto: unknown = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

type OwnPropResult =
  | { ok: true; present: false; value: undefined }
  | { ok: true; present: true; value: unknown }
  | { ok: false };

function safeOwnProp(obj: object, key: string): OwnPropResult {
  try {
    if (!Object.hasOwn(obj, key)) {
      return { ok: true, present: false, value: undefined };
    }
    return { ok: true, present: true, value: (obj as Record<string, unknown>)[key] };
  } catch {
    return { ok: false };
  }
}

function safeProp(obj: object, key: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: (obj as Record<string, unknown>)[key] };
  } catch {
    return { ok: false };
  }
}

function skipAnsiEscape(raw: string, start: number, limit: number): number {
  const first = raw.charCodeAt(start);
  let i = start + 1;
  if (first === 0x9b) {
    // C1 CSI: parameter bytes 0x30-0x3f, intermediate 0x20-0x2f, final 0x40-0x7e.
    while (i < limit && raw.charCodeAt(i) >= 0x30 && raw.charCodeAt(i) <= 0x3f) i += 1;
    while (i < limit && raw.charCodeAt(i) >= 0x20 && raw.charCodeAt(i) <= 0x2f) i += 1;
    if (i < limit && raw.charCodeAt(i) >= 0x40 && raw.charCodeAt(i) <= 0x7e) i += 1;
    return i;
  }
  if (first !== 0x1b || i >= limit) return i;
  const next = raw.charCodeAt(i);
  if (next === 0x5b) {
    // ESC '[' CSI
    i += 1;
    while (i < limit && raw.charCodeAt(i) >= 0x30 && raw.charCodeAt(i) <= 0x3f) i += 1;
    while (i < limit && raw.charCodeAt(i) >= 0x20 && raw.charCodeAt(i) <= 0x2f) i += 1;
    if (i < limit && raw.charCodeAt(i) >= 0x40 && raw.charCodeAt(i) <= 0x7e) i += 1;
    return i;
  }
  if (next === 0x5d || next === 0x50 || next === 0x58 || next === 0x5e || next === 0x5f) {
    // ESC ']' (OSC) / 'P' (DCS) / 'X' (SOS) / '^' (PM) / '_' (APC)
    const allowBel = next === 0x5d;
    i += 1;
    while (i < limit) {
      const c = raw.charCodeAt(i);
      if ((allowBel && c === 0x07) || c === 0x9c) return i + 1;
      if (c === 0x1b && i + 1 < limit && raw.charCodeAt(i + 1) === 0x5c) return i + 2;
      if (c === 0x0a || c === 0x0d) return i;
      i += 1;
    }
    return i;
  }
  if (next >= 0x40 && next <= 0x5f) {
    return i + 1;
  }
  return i;
}

function sanitizeLogText(raw: string, maxCodePoints: number): string {
  if (maxCodePoints <= 0 || raw.length === 0) return '';
  const scanLimit = Math.min(raw.length, MAX_LOG_RAW_SCAN_UNITS);
  let out = '';
  let codePoints = 0;
  let pendingSpace = false;
  let i = 0;

  while (i < scanLimit && codePoints < maxCodePoints) {
    const code = raw.charCodeAt(i);
    if (code === 0x1b || code === 0x9b) {
      i = skipAnsiEscape(raw, i, scanLimit);
      continue;
    }
    if (code <= 0x9f) {
      i += 1;
      if (code === 0x20 || (code >= 0x09 && code <= 0x0d) || code === 0x85) {
        if (codePoints > 0) pendingSpace = true;
        continue;
      }
      if (code < 0x20 || code >= 0x7f) {
        continue;
      }
      if (pendingSpace) {
        if (codePoints + 2 > maxCodePoints) break;
        out += ' ';
        codePoints += 1;
        pendingSpace = false;
      }
      out += String.fromCharCode(code);
      codePoints += 1;
      continue;
    }

    if (code === 0x2028 || code === 0x2029) {
      i += 1;
      if (codePoints > 0) pendingSpace = true;
      continue;
    }

    let cp: string;
    let codePoint: number;
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < raw.length) {
        const next = raw.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          cp = raw.slice(i, i + 2);
          codePoint = raw.codePointAt(i) ?? 0;
          i += 2;
        } else {
          i += 1;
          continue;
        }
      } else {
        i += 1;
        continue;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      i += 1;
      continue;
    } else {
      cp = raw.charAt(i);
      codePoint = code;
      i += 1;
    }

    if ((codePoint >= 0xe0000 && codePoint <= 0xe007f) || FORMAT_CHAR_RE.test(cp)) {
      continue;
    }

    const needed = (pendingSpace ? 1 : 0) + 1;
    if (codePoints + needed > maxCodePoints) break;
    if (pendingSpace) {
      out += ' ';
      codePoints += 1;
      pendingSpace = false;
    }
    out += cp;
    codePoints += 1;
  }

  return out.trimEnd();
}

function errorMessage(error: unknown): string {
  let raw = '';
  try {
    if (typeof error === 'string') {
      raw = error;
    } else if (error instanceof Error) {
      const msg: unknown = error.message;
      if (typeof msg === 'string' && msg.length > 0) {
        raw = msg;
      } else if (msg !== undefined && msg !== null && msg !== '') {
        raw = String(msg);
      } else if (typeof error.name === 'string' && error.name.length > 0) {
        raw = error.name;
      }
    } else if (error !== null && typeof error === 'object') {
      const msgProp = safeOwnProp(error, 'message');
      if (!msgProp.ok) return 'unknown error';
      if (msgProp.present && typeof msgProp.value === 'string' && msgProp.value.length > 0) {
        raw = msgProp.value;
      } else {
        raw = String(error);
      }
    } else {
      raw = String(error);
    }
  } catch {
    return 'unknown error';
  }
  const sanitized = sanitizeLogText(raw, MAX_LOG_ERROR_CODE_POINTS);
  return sanitized.length > 0 ? sanitized : 'unknown error';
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
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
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
  const canonicalStartsAt = Number.isFinite(parsedMs) ? String(parsedMs) : startsAt.trim();
  return `${normalizedId}|${canonicalStartsAt}`;
}

/** True when a calendar event starts within [-2 min, +5 min] of `nowMs`. */
export function isEventStartingSoon(startsAt: string, nowMs: number): boolean {
  if (!Number.isFinite(nowMs)) return false;
  return isStartMsStartingSoon(parseEventStartMs(startsAt), nowMs);
}

export function reminderEventKey(event: Pick<AgendaEvent, 'id' | 'startsAt'>): string {
  if (!isPlainObject(event)) return '|';
  const idProp = safeOwnProp(event, 'id');
  const startsAtProp = safeOwnProp(event, 'startsAt');
  if (!idProp.ok || !startsAtProp.ok) return '|';
  const rawId = idProp.present && typeof idProp.value === 'string' ? idProp.value : '';
  const rawStartsAt = startsAtProp.present && typeof startsAtProp.value === 'string' ? startsAtProp.value : '';
  const parsedMs = parseEventStartMs(rawStartsAt);
  return formatReminderEventKey(rawId, rawStartsAt, parsedMs);
}

function selectDueMeetingReminderEntries(
  events: readonly AgendaEvent[],
  nowMs: number,
  remindedKeys: ReadonlySet<string>,
): Array<{ event: AgendaEvent; key: string; startsAtMs: number }> {
  if (!Array.isArray(events) || !Number.isFinite(nowMs)) return [];
  const hasReminded =
    remindedKeys !== null && typeof remindedKeys === 'object' && typeof remindedKeys.has === 'function';
  let rawLen: number;
  try {
    rawLen = events.length;
  } catch {
    return [];
  }
  const scanLimit = Math.min(Number.isFinite(rawLen) && rawLen > 0 ? Math.floor(rawLen) : 0, MAX_SCANNED_EVENTS);
  const due: Array<{ event: AgendaEvent; key: string; startsAtMs: number }> = [];
  const seenKeys = new Set<string>();
  for (let i = 0; i < scanLimit; i += 1) {
    let event: unknown;
    try {
      if (!Object.hasOwn(events, i)) continue;
      event = events[i];
    } catch {
      continue;
    }
    if (!isPlainObject(event)) continue;
    const idProp = safeOwnProp(event, 'id');
    if (!idProp.ok || !idProp.present || typeof idProp.value !== 'string') continue;
    const trimmedId = idProp.value.trim();
    if (trimmedId.length === 0) continue;
    const startsAtProp = safeOwnProp(event, 'startsAt');
    if (!startsAtProp.ok || !startsAtProp.present || typeof startsAtProp.value !== 'string') continue;
    const startsAtMs = parseEventStartMs(startsAtProp.value);
    if (!isStartMsStartingSoon(startsAtMs, nowMs)) continue;
    const key = formatReminderEventKey(trimmedId, startsAtProp.value, startsAtMs);
    if ((hasReminded && remindedKeys.has(key)) || seenKeys.has(key)) continue;
    seenKeys.add(key);
    due.push({ event: event as unknown as AgendaEvent, key, startsAtMs });
  }
  due.sort((a, b) => a.startsAtMs - b.startsAtMs || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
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

function readOptionalTrimmedString(obj: object, key: string): { ok: true; value: string } | { ok: false } {
  const prop = safeOwnProp(obj, key);
  if (!prop.ok) return { ok: false };
  if (!prop.present || prop.value === undefined || prop.value === null) {
    return { ok: true, value: '' };
  }
  if (typeof prop.value !== 'string') return { ok: false };
  return { ok: true, value: prop.value.trim() };
}

export function meetingReminderSessionKey(sess: MeetingReminderSession | null): string | null {
  if (!isPlainObject(sess)) return null;
  const meetingsProp = safeOwnProp(sess, 'meetingsEnabled');
  if (!meetingsProp.ok || !meetingsProp.present || meetingsProp.value !== true) return null;
  const agendaProp = safeOwnProp(sess, 'agendaEnabled');
  if (!agendaProp.ok || !agendaProp.present || agendaProp.value !== true) return null;

  const ludyUrlProp = safeOwnProp(sess, 'ludyUrl');
  if (!ludyUrlProp.ok || !ludyUrlProp.present || typeof ludyUrlProp.value !== 'string') return null;
  const ludyUrl = ludyUrlProp.value.trim();
  if (ludyUrl.length === 0) return null;

  const apiUrlProp = readOptionalTrimmedString(sess, 'apiUrl');
  if (!apiUrlProp.ok) return null;
  const apiUrl = apiUrlProp.value.length > 0 ? apiUrlProp.value : ludyUrl;

  const orgIdProp = readOptionalTrimmedString(sess, 'orgId');
  if (!orgIdProp.ok) return null;

  const userIdProp = readOptionalTrimmedString(sess, 'userId');
  if (!userIdProp.ok) return null;

  return JSON.stringify([ludyUrl, apiUrl, orgIdProp.value, userIdProp.value]);
}

export function createMeetingReminderPoller(deps: MeetingReminderPollerDeps): MeetingReminderPoller {
  const depsObj = deps !== null && typeof deps === 'object' && !Array.isArray(deps) ? deps : null;
  const readDep = (key: keyof MeetingReminderPollerDeps): unknown => {
    if (depsObj === null) return undefined;
    const prop = safeProp(depsObj, key);
    return prop.ok ? prop.value : undefined;
  };

  const rawIntervalMs = readDep('pollIntervalMs');
  const flooredIntervalMs =
    typeof rawIntervalMs === 'number' && Number.isFinite(rawIntervalMs) ? Math.floor(rawIntervalMs) : 0;
  const intervalMs =
    flooredIntervalMs > 0 ? Math.min(flooredIntervalMs, MAX_TIMER_INTERVAL_MS) : MEETING_REMINDER_POLL_MS;

  const rawIsEnabled = readDep('isEnabled');
  const rawGetSession = readDep('getSession');
  const rawIsBusy = readDep('isBusy');
  const rawFetchEvents = readDep('fetchEvents');
  const rawOnReminder = readDep('onReminder');
  const rawNow = readDep('now');
  const rawSetInterval = readDep('setInterval');
  const rawClearInterval = readDep('clearInterval');
  const rawLog = readDep('log');

  const isEnabledFn = typeof rawIsEnabled === 'function' ? (rawIsEnabled as () => boolean) : null;
  const getSessionFn =
    typeof rawGetSession === 'function' ? (rawGetSession as () => MeetingReminderSession | null) : null;
  const isBusyFn = typeof rawIsBusy === 'function' ? (rawIsBusy as () => boolean) : null;
  const fetchEventsFn =
    typeof rawFetchEvents === 'function' ? (rawFetchEvents as () => Promise<readonly AgendaEvent[]>) : null;
  const onReminderFn = typeof rawOnReminder === 'function' ? (rawOnReminder as (event: AgendaEvent) => void) : null;

  const now: () => number =
    typeof rawNow === 'function' ? () => (rawNow as () => number).call(depsObj) : () => Date.now();
  const hasCustomTimerPair = typeof rawSetInterval === 'function' && typeof rawClearInterval === 'function';
  const setTimer: (cb: () => void, ms: number) => unknown = hasCustomTimerPair
    ? (cb: () => void, ms: number) =>
        (rawSetInterval as (cb: () => void, ms: number) => unknown).call(depsObj, cb, ms)
    : (cb: () => void, ms: number) => setInterval(cb, ms);
  const clearTimer: (handle: unknown) => void = hasCustomTimerPair
    ? (h: unknown) => (rawClearInterval as (handle: unknown) => void).call(depsObj, h)
    : (h: unknown) => clearInterval(h as ReturnType<typeof setInterval>);
  const log: (message: string) => void =
    typeof rawLog === 'function' ? (m: string) => (rawLog as (message: string) => void).call(depsObj, m) : () => undefined;

  let timer: unknown;
  let stopped = false;
  let suspended = false;
  let activeKey: string | null = null;
  let pollSeq = 0;
  let sessionEpoch = 0;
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
    if (isEnabledFn === null) return false;
    try {
      return Boolean(isEnabledFn.call(depsObj));
    } catch (error: unknown) {
      safeLog(`meeting reminder isEnabled failed: ${errorMessage(error)}`);
      return false;
    }
  };

  const safeGetSession = (): MeetingReminderSession | null => {
    if (getSessionFn === null) return null;
    try {
      return getSessionFn.call(depsObj);
    } catch (error: unknown) {
      safeLog(`meeting reminder getSession failed: ${errorMessage(error)}`);
      return null;
    }
  };

  const safeIsBusy = (): boolean => {
    if (isBusyFn === null) return true;
    try {
      return Boolean(isBusyFn.call(depsObj));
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
    sessionEpoch += 1;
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
    if (stopped || suspended || activeKey === null || timer !== undefined) {
      if (handle !== undefined && handle !== timer) {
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

  const resetMidFlight = (entryRef: { key: string; promise: Promise<void> }): void => {
    pollSeq += 1;
    if (inFlight === entryRef) inFlight = null;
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
    if (key !== activeKey) {
      pollSeq += 1;
      inFlight = null;
      clearReminded();
      activeKey = key;
    }
    const busy = safeIsBusy();
    if (stopped || suspended) return Promise.resolve();
    if (busy) return Promise.resolve();
    if (activeKey !== key) return Promise.resolve();
    if (inFlight !== null && inFlight.key === key) return inFlight.promise;

    const seq = ++pollSeq;
    const pollSessionEpoch = sessionEpoch;
    let resolveTracked!: () => void;
    const tracked = new Promise<void>((resolve) => {
      resolveTracked = resolve;
    });
    const entry = { key, promise: tracked };
    inFlight = entry;

    void (async (): Promise<void> => {
      try {
        if (fetchEventsFn === null) {
          safeLog('meeting reminder poll failed: fetchEvents is not a function');
          return;
        }
        const events = await fetchEventsFn.call(depsObj);
        if (stopped || seq !== pollSeq || suspended) return;
        const currentKey = configuredSessionKey();
        if (stopped || seq !== pollSeq || suspended) return;
        if (currentKey === null || currentKey !== key) {
          resetMidFlight(entry);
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
        if (!Number.isFinite(nowMs)) return;
        const due = selectDueMeetingReminderEntries(events, nowMs, remindedSet);
        let fired = 0;
        for (const { event, key: eventKey } of due) {
          if (fired >= MAX_REMINDERS_PER_POLL) break;
          if (stopped || seq !== pollSeq || suspended) break;
          const loopKey = configuredSessionKey();
          if (stopped || seq !== pollSeq || suspended) break;
          if (loopKey === null || loopKey !== key) {
            resetMidFlight(entry);
            break;
          }
          if (safeIsBusy()) break;
          if (stopped || seq !== pollSeq || suspended) break;
          if (onReminderFn === null) {
            safeLog('meeting reminder callback failed: onReminder is not a function');
            break;
          }
          try {
            onReminderFn.call(depsObj, event);
          } catch (error: unknown) {
            safeLog(`meeting reminder callback failed: ${errorMessage(error)}`);
            continue;
          }
          // Fence with sessionEpoch rather than !suspended/pollSeq so a synchronous suspend()
          // inside onReminder still preserves single-shot dedupe across sleep (#10544), while any
          // sign-out, stop, or A -> B -> A session bounce blocks cross-session pollution (#11375).
          if (!stopped && sessionEpoch === pollSessionEpoch && activeKey === key) {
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
