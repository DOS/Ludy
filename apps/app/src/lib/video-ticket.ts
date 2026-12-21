// SPDX-License-Identifier: AGPL-3.0-only
// Meeting video by a short-lived ticket (#2703). A <video src> cannot send the bearer header and the app must not download
// a 2 GB file into a blob, so the kernel gives a ticket (POST /api/meetings/:id/video/ticket, with the bearer header) and
// the player streams `/api/meetings/:id/video/stream?ticket=...` with range requests. The ticket lives ten minutes at most:
// this player gets a new one at 80% of its life and when the media element reports an error (an expired ticket, a dropped
// connection), swaps the source and puts the playback back where it was.
import { apiUrl } from './api-base.ts';

export interface VideoTicket {
  ticket: string;
  expiresInSeconds: number;
}

export function videoStreamUrl(meetingId: string, ticket: string, origin?: string): string {
  const path = `/api/meetings/${encodeURIComponent(meetingId)}/video/stream?ticket=${encodeURIComponent(ticket)}`;
  return origin === undefined ? apiUrl(path) : apiUrl(path, origin);
}

// What the player needs of a <video> element.
export interface VideoElementLike {
  src: string;
  currentTime: number;
  paused: boolean;
  ended: boolean;
  play(): Promise<void> | void;
  addEventListener(type: 'loadedmetadata', listener: () => void, options?: { once?: boolean }): void;
  removeEventListener?(type: 'loadedmetadata', listener: () => void): void;
}

export interface VideoTicketPlayerDeps {
  fetchTicket: () => Promise<VideoTicket>;
  urlFor: (ticket: string) => string;
  element: () => VideoElementLike | null;
  // A ticket could not be had (or kept failing): the reason, for the screen.
  onFailure: (error: unknown) => void;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  now?: () => number;
}

export const REFRESH_AT_FRACTION = 0.8;
// Errors in a row (no metadata loaded in between), or errors within ERROR_WINDOW_MS whatever loaded in between, after which
// the player stops asking for tickets: a source that loads and then fails again cannot make it ask without end.
export const MAX_ERROR_REFRESHES = 3;
export const ERROR_WINDOW_MS = 60_000;
export const DEFAULT_TICKET_TTL_SECONDS = 60;
export const MAX_TICKET_TTL_SECONDS = 86_400;

function hasWhitespaceOrControl(value: string): boolean {
  if (/\s/.test(value)) return true;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function normalizeTicketTtlSeconds(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    return DEFAULT_TICKET_TTL_SECONDS;
  }
  return Math.min(MAX_TICKET_TTL_SECONDS, Math.max(1, raw));
}

function validateVideoTicket(raw: unknown): VideoTicket {
  if (typeof raw !== 'object' || raw === null) {
    throw new Error('VIDEO_TICKET_INVALID');
  }
  const candidate = raw as { ticket?: unknown; expiresInSeconds?: unknown };
  if (typeof candidate.ticket !== 'string' || candidate.ticket.length === 0 || hasWhitespaceOrControl(candidate.ticket)) {
    throw new Error('VIDEO_TICKET_INVALID');
  }
  return {
    ticket: candidate.ticket,
    expiresInSeconds: normalizeTicketTtlSeconds(candidate.expiresInSeconds),
  };
}

export interface VideoTicketPlayer {
  // The first ticket: the URL to give the element.
  start: () => Promise<string>;
  // The element's `error` event.
  mediaError: () => void;
  // The element loaded a source: the errors in a row start again.
  mediaLoaded: () => void;
  stop: () => void;
}

export function createVideoTicketPlayer(deps: VideoTicketPlayerDeps): VideoTicketPlayer {
  const setTimer = deps.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  let stopped = false;
  let timer: unknown = null;
  let starting: Promise<string> | null = null;
  let refreshing: Promise<void> | null = null;
  let errorsInARow = 0;
  let errorTimes: number[] = [];
  let swapSeq = 0;
  let scheduleEpoch = 0;
  let pendingSwapCleanup: (() => void) | null = null;
  const now = deps.now ?? (() => Date.now());

  const safeNow = (): number => {
    const reading = now();
    return Number.isFinite(reading) ? reading : Date.now();
  };

  const clearPendingSwap = () => {
    if (pendingSwapCleanup) {
      const cleanup = pendingSwapCleanup;
      pendingSwapCleanup = null;
      cleanup();
    }
  };

  const clearActiveTimer = () => {
    if (timer !== null) {
      const activeTimer = timer;
      timer = null;
      clearTimer(activeTimer);
    }
  };

  const schedule = (ticket: VideoTicket) => {
    if (stopped) return;
    clearActiveTimer();
    const delayMs = Math.max(1, Math.round(normalizeTicketTtlSeconds(ticket.expiresInSeconds) * REFRESH_AT_FRACTION * 1000));
    timer = setTimer(() => {
      timer = null;
      void refresh();
    }, delayMs);
  };

  async function refresh(): Promise<void> {
    if (stopped) return;
    if (refreshing) return refreshing;
    const epoch = ++scheduleEpoch;
    starting = null;
    let settled = false;
    let pending: Promise<void> | null = null;
    pending = (async () => {
      try {
        const rawNext = await deps.fetchTicket();
        if (stopped || epoch !== scheduleEpoch) return;
        const next = validateVideoTicket(rawNext);
        const el = deps.element();
        const nextUrl = el ? deps.urlFor(next.ticket) : null;
        if (stopped || epoch !== scheduleEpoch) return;
        clearPendingSwap();
        const seq = ++swapSeq;
        if (el && nextUrl !== null) {
          const at = el.currentTime;
          const wasPlaying = !el.paused && !el.ended;
          let handled = false;
          const onLoadedMetadata = () => {
            if (pendingSwapCleanup === cleanup) pendingSwapCleanup = null;
            if (handled || stopped || seq !== swapSeq) return;
            handled = true;
            cleanup();
            if (deps.element() !== el) return;
            if (Number.isFinite(at) && at > 0) {
              try {
                el.currentTime = at;
              } catch {
                // Ignore browser InvalidStateError if the media element cannot seek yet.
              }
            }
            if (wasPlaying) {
              try {
                void Promise.resolve(el.play()).catch(() => undefined);
              } catch {
                // Ignore synchronous play() errors on detached or restricted elements.
              }
            }
          };
          const cleanup = () => {
            el.removeEventListener?.('loadedmetadata', onLoadedMetadata);
          };
          pendingSwapCleanup = cleanup;
          el.addEventListener('loadedmetadata', onLoadedMetadata, { once: true });
          try {
            el.src = nextUrl;
          } catch (srcError) {
            swapSeq += 1;
            clearPendingSwap();
            throw srcError;
          }
        }
        if (stopped || epoch !== scheduleEpoch) return;
        schedule(next);
      } catch (error) {
        if (!stopped && epoch === scheduleEpoch) deps.onFailure(error);
      } finally {
        settled = true;
        if (refreshing === pending) refreshing = null;
      }
    })();
    if (!settled) refreshing = pending;
    return pending;
  }

  return {
    start() {
      if (stopped) return Promise.resolve('');
      if (starting) return starting;
      const epoch = ++scheduleEpoch;
      let settled = false;
      let pending: Promise<string> | null = null;
      pending = (async () => {
        try {
          const rawFirst = await deps.fetchTicket();
          if (stopped || epoch !== scheduleEpoch) return '';
          const first = validateVideoTicket(rawFirst);
          const url = deps.urlFor(first.ticket);
          if (stopped || epoch !== scheduleEpoch) return '';
          schedule(first);
          return url;
        } finally {
          settled = true;
          if (starting === pending) starting = null;
        }
      })();
      if (!settled) starting = pending;
      return pending;
    },
    mediaError() {
      if (stopped) return;
      errorsInARow += 1;
      const at = safeNow();
      errorTimes = [...errorTimes.filter((t) => t <= at && at - t < ERROR_WINDOW_MS), at];
      if (errorsInARow > MAX_ERROR_REFRESHES || errorTimes.length > MAX_ERROR_REFRESHES) {
        scheduleEpoch += 1;
        starting = null;
        swapSeq += 1;
        clearPendingSwap();
        clearActiveTimer();
        deps.onFailure(new Error('VIDEO_TICKET_INVALID'));
        return;
      }
      void refresh();
    },
    mediaLoaded() {
      errorsInARow = 0;
    },
    stop() {
      stopped = true;
      scheduleEpoch += 1;
      starting = null;
      swapSeq += 1;
      clearPendingSwap();
      clearActiveTimer();
    },
  };
}
