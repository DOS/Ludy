// SPDX-License-Identifier: AGPL-3.0-only
// The offscreen document: it holds the capture, because a service worker cannot (ADR-0047 point 10). It answers only the
// background worker's messages and reports the elapsed time once a second for the REC badge.
import { isRecordingStopReason, type RecordingStopReason } from '@ludy/meeting-recorder';
import { startCapture, type Running } from './capture-run.ts';
import {
  isOwnSender,
  parseCaptureStart,
  type CaptureHeld,
  type CaptureStart,
  type Lost,
  type OffscreenMessage,
  type PauseReply,
  type StartFailure,
  type StartReply,
  type StopReply,
  type Tick,
} from './messages.ts';

const LOST_TITLE_MAX_CODE_POINTS = 200;
const LOST_TITLE_MAX_RAW_LENGTH = 4096;
const MAX_HELD_SINCE_LENGTH = 64;
// Keep the MV3 service worker awake while long-recording uploads flush after tab_closed or manual Stop.
const UPLOAD_KEEPALIVE_INTERVAL_MS = 15_000;
// Strips C0/C1 controls (\p{Cc}), format/bidi/zero-width chars (\p{Cf}, including \u200B-\u200D, \uFEFF, \u2060, \u00AD),
// lone UTF-16 surrogates (\p{Cs}), combining grapheme joiner (\u034F), Hangul/Braille fillers (\u115F, \u1160, \u2800,
// \u3164, \uFFA0), Mongolian variation selectors & vowel separator (\u180B-\u180E), line/paragraph separators
// (\u2028-\u2029), variation selectors (\uFE00-\uFE0F, \u{E0100}-\u{E01EF}), interlinear annotations (\uFFF9-\uFFFB),
// and Unicode Tags (\u{E0000}-\u{E007F}).
const LOST_TITLE_DISALLOWED_RE =
  /(?:[\p{Cc}\p{Cf}\p{Cs}\u034F\u115F\u1160\u180E\u2028\u2029\u2800\u3164\uFFA0\uFFF9-\uFFFB\u{E0000}-\u{E007F}]|\p{Variation_Selector})+/gu;
const LOST_TITLE_GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const START_FAILURES: ReadonlySet<string> = new Set<StartFailure>([
  'invalid',
  'title',
  'consentMethod',
  'consentAgreed',
  'consentPolicy',
  'permission',
  'busy',
  'signedOut',
  'device',
  'store',
  'setup',
  'captureRunning',
  'linkTarget',
]);

let current: Running | null = null;
let ticker: ReturnType<typeof setInterval> | undefined;
let startPromise: Promise<void> | null = null;
let stopping: Promise<StopReply> | null = null;
let failedStop: Running | null = null;
let pauseChain: Promise<void> | null = null;
let pauseSeq = 0;

function clearTicker(): void {
  if (ticker !== undefined) {
    clearInterval(ticker);
    ticker = undefined;
  }
}

function startUploadKeepalive(meetingId: string): () => void {
  let timer: ReturnType<typeof setInterval> | undefined;
  const stopKeepalive = (): void => {
    if (timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
  };
  timer = setInterval(() => {
    try {
      if (stopping === null || !hasRuntimeContext()) {
        stopKeepalive();
        return;
      }
      void safeSendRuntimeMessage({ type: 'upload-keepalive', meetingId });
    } catch {
      // Isolate keepalive timer errors so upload completion is never interrupted.
    }
  }, UPLOAD_KEEPALIVE_INTERVAL_MS);
  return stopKeepalive;
}

function hasRuntimeContext(): boolean {
  try {
    return (
      typeof chrome !== 'undefined' &&
      typeof chrome.runtime?.id === 'string' &&
      chrome.runtime.id !== '' &&
      typeof chrome.runtime.sendMessage === 'function'
    );
  } catch {
    return false;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  try {
    const proto: unknown = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function readOwn(record: Record<string, unknown>, key: string): unknown {
  try {
    return Object.hasOwn(record, key) ? record[key] : undefined;
  } catch {
    return undefined;
  }
}

function safeReadProp(target: unknown, key: string): unknown {
  if (typeof target !== 'object' || target === null) return undefined;
  try {
    return (target as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function safeReadString(target: unknown, key: string, fallback = ''): string {
  const value = safeReadProp(target, key);
  return typeof value === 'string' ? value : fallback;
}

function isStartFailure(value: unknown): value is StartFailure {
  return typeof value === 'string' && START_FAILURES.has(value);
}

function extractCaptureHeld(raw: unknown): CaptureHeld | undefined {
  if (!isPlainObject(raw)) return undefined;
  const kind = readOwn(raw, 'kind');
  const since = readOwn(raw, 'since');
  const own = readOwn(raw, 'own');
  if (kind !== 'extension' && kind !== 'app' && kind !== 'desktop') return undefined;
  if (
    typeof since !== 'string' ||
    since.length === 0 ||
    since.length > MAX_HELD_SINCE_LENGTH ||
    /\s/u.test(since) ||
    /[\p{Cc}\p{Cf}\p{Cs}]/u.test(since)
  ) {
    return undefined;
  }
  return { kind, since, ...(own === true ? { own: true as const } : {}) };
}

function extractStopResult(
  done: unknown,
  fallbackMeetingId: string,
): { uploaded: boolean; meetingId: string; message?: string } {
  if (!isPlainObject(done)) {
    return { uploaded: false, meetingId: fallbackMeetingId };
  }
  const rawUploaded = readOwn(done, 'uploaded');
  const rawMeetingId = readOwn(done, 'meetingId');
  const rawMessage = readOwn(done, 'message');
  const meetingId = typeof rawMeetingId === 'string' && rawMeetingId !== '' ? rawMeetingId : fallbackMeetingId;
  const message = typeof rawMessage === 'string' ? rawMessage : undefined;
  return {
    uploaded: rawUploaded === true,
    meetingId,
    ...(message !== undefined ? { message } : {}),
  };
}

type OffscreenMessageType = OffscreenMessage['type'];

function isOffscreenMessageType(value: unknown): value is OffscreenMessageType {
  return (
    value === 'capture-status' ||
    value === 'capture-start' ||
    value === 'capture-pause' ||
    value === 'capture-resume' ||
    value === 'capture-stop'
  );
}

function sanitizeNonNegativeNumber(value: unknown, fallback = 0): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return fallback;
  return value === 0 ? 0 : value;
}

function codePointCountExceeds(text: string, limit: number): boolean {
  let count = 0;
  for (let i = 0; i < text.length; i += (text.codePointAt(i) ?? 0) > 0xffff ? 2 : 1) {
    count += 1;
    if (count > limit) return true;
  }
  return false;
}

function countCodePoints(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i += (text.codePointAt(i) ?? 0) > 0xffff ? 2 : 1) {
    count += 1;
  }
  return count;
}

function boundRawLostTitle(raw: string): string {
  if (raw.length <= LOST_TITLE_MAX_RAW_LENGTH) return raw;
  let end = LOST_TITLE_MAX_RAW_LENGTH;
  const prev = raw.charCodeAt(end - 1);
  const next = raw.charCodeAt(end);
  if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
    end -= 1;
  }
  return raw.slice(0, end);
}

export function sanitizeLostTitle(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const cleaned = boundRawLostTitle(raw)
    .replace(/[\r\n\t]+/g, ' ')
    .replace(LOST_TITLE_DISALLOWED_RE, '')
    .normalize('NFC')
    .replace(/\s+/gu, ' ')
    .trim();
  if (!codePointCountExceeds(cleaned, LOST_TITLE_MAX_CODE_POINTS)) return cleaned;
  let result = '';
  let usedCodePoints = 0;
  for (const { segment } of LOST_TITLE_GRAPHEME_SEGMENTER.segment(cleaned)) {
    const segCodePoints = countCodePoints(segment);
    if (usedCodePoints + segCodePoints > LOST_TITLE_MAX_CODE_POINTS) break;
    result += segment;
    usedCodePoints += segCodePoints;
  }
  return result.trim();
}

function safeIsPaused(running: Running): boolean {
  try {
    return typeof running.isPaused === 'function' && running.isPaused() === true;
  } catch {
    return false;
  }
}

function safeSendRuntimeMessage(payload: unknown): Promise<void> {
  if (!hasRuntimeContext()) return Promise.resolve();
  return Promise.resolve()
    .then(() => chrome.runtime.sendMessage(payload))
    .then(
      () => undefined,
      () => undefined,
    );
}

function safeRespond(respond: (response?: unknown) => void, payload: unknown): void {
  try {
    respond(payload);
  } catch {
    // Ignore disconnected IPC response callbacks during MV3 teardown.
  }
}

async function awaitPendingPauseChain(): Promise<void> {
  while (pauseChain) {
    const pendingPause = pauseChain;
    await pendingPause.catch(() => undefined);
    if (pauseChain === pendingPause) break;
  }
}

function enqueuePauseOperation(action: 'pause' | 'resume'): Promise<PauseReply> {
  if (stopping !== null) return Promise.resolve({ ok: false, reason: 'idle' });
  const target = current;
  if (!target) return Promise.resolve({ ok: false, reason: failedStop ? 'error' : 'idle' });
  const seq = ++pauseSeq;
  const prev = pauseChain;
  let settled = false;
  let chainTask: Promise<void> | null = null;
  const resultPromise = (async (): Promise<PauseReply> => {
    if (prev) {
      await prev.catch(() => undefined);
    }
    if (current !== target || stopping !== null || seq !== pauseSeq) {
      return { ok: false, reason: 'idle' };
    }
    try {
      if (action === 'pause') {
        const res: unknown =
          typeof target.pause === 'function' ? await target.pause() : { paused: true, elapsedMs: target.elapsedMs() };
        if (current !== target || stopping !== null || seq !== pauseSeq) {
          return { ok: false, reason: 'idle' };
        }
        return {
          ok: true,
          paused: safeReadProp(res, 'paused') === true,
          elapsedMs: sanitizeNonNegativeNumber(safeReadProp(res, 'elapsedMs'), 0),
        };
      }
      const res: unknown =
        typeof target.resume === 'function'
          ? await target.resume()
          : { paused: false, elapsedMs: target.elapsedMs(), resumedAt: Date.now() };
      if (current !== target || stopping !== null || seq !== pauseSeq) {
        return { ok: false, reason: 'idle' };
      }
      const fallbackResumedAt = sanitizeNonNegativeNumber(Date.now(), 0);
      return {
        ok: true,
        paused: safeReadProp(res, 'paused') === true,
        elapsedMs: sanitizeNonNegativeNumber(safeReadProp(res, 'elapsedMs'), 0),
        resumedAt: sanitizeNonNegativeNumber(safeReadProp(res, 'resumedAt'), fallbackResumedAt),
      };
    } catch {
      if (current !== target || stopping !== null || seq !== pauseSeq) {
        return { ok: false, reason: 'idle' };
      }
      return { ok: false, reason: 'error' };
    }
  })();
  chainTask = resultPromise
    .then(
      () => undefined,
      () => undefined,
    )
    .finally(() => {
      settled = true;
      if (pauseChain === chainTask) pauseChain = null;
    });
  if (!settled) pauseChain = chainTask;
  return resultPromise;
}

function handleMessage(raw: unknown, sender: unknown, respond: (response?: unknown) => void): boolean | undefined {
  let type: OffscreenMessageType;
  try {
    // Only this extension's own worker commands the capture.
    const ownId = typeof chrome !== 'undefined' ? chrome.runtime?.id : undefined;
    if (!isOwnSender(sender, ownId)) return undefined;
    if (!isPlainObject(raw)) return undefined;
    if (readOwn(raw, 'target') !== 'offscreen') return undefined;
    const rawType = readOwn(raw, 'type');
    if (!isOffscreenMessageType(rawType)) return undefined;
    type = rawType;
  } catch {
    return undefined;
  }
  if (type === 'capture-status') {
    const activeRunning = current ?? failedStop;
    safeRespond(respond, {
      active: activeRunning !== null || startPromise !== null || stopping !== null,
      ...(activeRunning
        ? { meetingId: safeReadString(activeRunning, 'meetingId', ''), paused: safeIsPaused(activeRunning) }
        : {}),
    });
    return undefined;
  }
  if (type === 'capture-start') {
    let command: CaptureStart | null = null;
    try {
      command = parseCaptureStart(raw);
    } catch {
      command = null;
    }
    if (!command) {
      safeRespond(respond, { ok: false, reason: 'invalid' } satisfies StartReply);
      return undefined;
    }
    if (current || startPromise || stopping) {
      void Promise.resolve({ ok: false, reason: 'busy' } satisfies StartReply).then((reply) => safeRespond(respond, reply));
      return true;
    }
    let markStartResponded!: () => void;
    const startResponded = new Promise<void>((resolve) => {
      markStartResponded = resolve;
    });
    let settledStart: Promise<void> | null = null;
    const respondStart = (reply: StartReply): void => {
      if (startPromise === settledStart) startPromise = null;
      try {
        safeRespond(respond, reply);
      } finally {
        markStartResponded();
      }
    };
    const startTask = (async (): Promise<StartReply> => {
      const staleFailed = failedStop;
      failedStop = null;
      if (staleFailed) {
        await Promise.resolve()
          .then(() => staleFailed.stop())
          .catch(() => undefined);
      }
      if (stopping !== null) return { ok: false, reason: 'setup' };
      const started: unknown = await startCapture(command);
      if (!isPlainObject(started)) return { ok: false, reason: 'setup' };
      if (readOwn(started, 'ok') !== true) {
        const rawReason = readOwn(started, 'reason');
        const reason: StartFailure = isStartFailure(rawReason) ? rawReason : 'setup';
        const held = extractCaptureHeld(readOwn(started, 'held'));
        return { ok: false, reason, ...(held ? { held } : {}) };
      }
      const rawRunning = readOwn(started, 'running');
      if (typeof rawRunning !== 'object' || rawRunning === null) return { ok: false, reason: 'setup' };
      const running = rawRunning as Running;
      current = running;
      let lostClaimed = false;
      try {
        // A recording that ends without the member's click (A1, #3159): what was saved is uploaded with the reason code, and the
        // worker is told so the badge and the popup say so. The same running object, so a stop the member clicks is not reported.
        running.onLost((reason) => {
          if (lostClaimed || (current !== running && failedStop !== running) || stopping !== null) return;
          const safeReason: RecordingStopReason = isRecordingStopReason(reason) ? reason : 'unknown';
          lostClaimed = true;
          current = null;
          failedStop = null;
          clearTicker();
          let task: Promise<StopReply> | null = null;
          let settled = false;
          task = (async (): Promise<StopReply> => {
            const stopKeepalive = startUploadKeepalive(safeReadString(running, 'meetingId', ''));
            try {
              if (pauseChain) {
                await awaitPendingPauseChain();
              }
              let done: unknown;
              try {
                done = await running.stop(safeReason);
              } catch {
                done = undefined;
              }
              const fallbackMeetingId = safeReadString(running, 'meetingId', '');
              const stopResult = extractStopResult(done, fallbackMeetingId);
              const lostMeetingId = fallbackMeetingId || stopResult.meetingId;
              // Wait until capture-start's reply has been sent so the worker can bind meetingId before receiving 'lost'.
              await startResponded;
              await safeSendRuntimeMessage({
                type: 'lost',
                reason: safeReason,
                meetingId: lostMeetingId,
                title: sanitizeLostTitle(command.title),
                uploaded: stopResult.uploaded,
              } satisfies Lost);
              return {
                ok: true,
                uploaded: stopResult.uploaded,
                meetingId: stopResult.meetingId,
                ...(stopResult.message !== undefined ? { message: stopResult.message } : {}),
              };
            } finally {
              stopKeepalive();
              settled = true;
              if (stopping === task) stopping = null;
            }
          })();
          if (!settled) stopping = task;
          void task.catch(() => undefined);
        });
        // Preserve #9996/#10053 reply contracts (background.ts binds meetingId before 'lost' and capture-stop awaits pendingStart),
        // while guaranteeing no ticker ever starts when lostClaimed fired synchronously or stopping is already active.
        if (!lostClaimed && current === running && stopping === null) {
          clearTicker();
          ticker = setInterval(() => {
            try {
              if (lostClaimed || current !== running || stopping !== null || !hasRuntimeContext()) {
                clearTicker();
                return;
              }
              if (safeIsPaused(running)) return;
              const elapsedMs = running.elapsedMs();
              if (typeof elapsedMs !== 'number' || !Number.isFinite(elapsedMs) || elapsedMs < 0) return;
              void safeSendRuntimeMessage({ type: 'tick', elapsedMs: elapsedMs === 0 ? 0 : elapsedMs } satisfies Tick);
            } catch {
              // Isolate unexpected ticker callback errors so the 1s interval never throws uncaught exceptions.
            }
          }, 1000);
        }
        const meetingId = safeReadString(running, 'meetingId', '');
        const startedAt = sanitizeNonNegativeNumber(safeReadProp(running, 'startedAt'), 0);
        const micMissing = safeReadProp(running, 'micMissing') === true;
        const videoMissing = safeReadProp(running, 'videoMissing') === true;
        return {
          ok: true,
          meetingId,
          startedAt,
          micMissing,
          ...(videoMissing ? { videoMissing: true } : {}),
        };
      } catch {
        clearTicker();
        if (current === running) current = null;
        if (failedStop === running) failedStop = null;
        if (!lostClaimed) {
          await Promise.resolve()
            .then(() => running.stop())
            .catch(() => undefined);
        }
        return { ok: false, reason: 'setup' };
      }
    })();
    settledStart = startTask
      .then(respondStart, () => respondStart({ ok: false, reason: 'setup' } satisfies StartReply))
      .catch(() => undefined)
      .finally(() => {
        if (startPromise === settledStart) startPromise = null;
      });
    startPromise = settledStart;
    return true;
  }
  if (type === 'capture-pause') {
    void enqueuePauseOperation('pause').then(
      (reply) => safeRespond(respond, reply),
      () => safeRespond(respond, { ok: false, reason: 'error' } satisfies PauseReply),
    );
    return true;
  }
  if (type === 'capture-resume') {
    void enqueuePauseOperation('resume').then(
      (reply) => safeRespond(respond, reply),
      () => safeRespond(respond, { ok: false, reason: 'error' } satisfies PauseReply),
    );
    return true;
  }
  if (type === 'capture-stop') {
    void (async (): Promise<StopReply> => {
      if (stopping) return stopping;
      const pendingStart = startPromise;
      if (!pendingStart && !current && !failedStop) return { ok: false, reason: 'idle' };
      let task: Promise<StopReply> | null = null;
      let settled = false;
      task = (async (): Promise<StopReply> => {
        try {
          if (pendingStart) {
            await pendingStart.catch(() => undefined);
          }
          clearTicker();
          if (pauseChain) {
            await awaitPendingPauseChain();
          }
          const running = current ?? failedStop;
          if (!running) return { ok: false, reason: 'idle' };
          current = null;
          failedStop = null;
          // Keep ticker cleared even if running.stop() rejects so intervals never leak while awaiting a retry.
          clearTicker();
          const stopKeepalive = startUploadKeepalive(safeReadString(running, 'meetingId', ''));
          try {
            const done: unknown = await running.stop();
            const fallbackMeetingId = safeReadString(running, 'meetingId', '');
            const stopResult = extractStopResult(done, fallbackMeetingId);
            return {
              ok: true,
              uploaded: stopResult.uploaded,
              meetingId: stopResult.meetingId,
              ...(stopResult.message !== undefined ? { message: stopResult.message } : {}),
            };
          } catch {
            failedStop = running;
            return { ok: false, reason: 'error' };
          } finally {
            stopKeepalive();
          }
        } finally {
          settled = true;
          if (stopping === task) stopping = null;
        }
      })();
      if (!settled) stopping = task;
      return task;
    })().then(
      (reply) => safeRespond(respond, reply),
      () => safeRespond(respond, { ok: false, reason: 'error' } satisfies StopReply),
    );
    return true;
  }
  return undefined;
}

chrome.runtime.onMessage.addListener(handleMessage);
