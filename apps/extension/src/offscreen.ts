// SPDX-License-Identifier: AGPL-3.0-only
// The offscreen document: it holds the capture, because a service worker cannot (ADR-0047 point 10). It answers only the
// background worker's messages and reports the elapsed time once a second for the REC badge.
import { startCapture, type Running } from './capture-run.ts';
import {
  isOwnSender,
  parseCaptureStart,
  type CaptureStart,
  type Lost,
  type OffscreenMessage,
  type PauseReply,
  type StartReply,
  type StopReply,
  type Tick,
} from './messages.ts';

const LOST_TITLE_MAX_CODE_POINTS = 200;
// Strips C0/C1 controls (\p{Cc}), format/bidi/zero-width chars (\p{Cf}, including \u200B-\u200D, \uFEFF, \u2060, \u00AD),
// lone UTF-16 surrogates (\p{Cs}), combining grapheme joiner (\u034F), Mongolian vowel separator (\u180E),
// line/paragraph separators (\u2028-\u2029), interlinear annotations (\uFFF9-\uFFFB), and Unicode Tags (\u{E0000}-\u{E007F}).
const LOST_TITLE_DISALLOWED_RE = /[\p{Cc}\p{Cf}\p{Cs}\u034F\u180E\u2028\u2029\uFFF9-\uFFFB\u{E0000}-\u{E007F}]+/gu;
const LOST_TITLE_GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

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
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function readOwn(record: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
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

export function sanitizeLostTitle(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw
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
        const res = target.pause ? await target.pause() : { paused: true, elapsedMs: target.elapsedMs() };
        if (current !== target || stopping !== null || seq !== pauseSeq) {
          return { ok: false, reason: 'idle' };
        }
        return {
          ok: true,
          paused: res.paused === true,
          elapsedMs: sanitizeNonNegativeNumber(res.elapsedMs, 0),
        };
      }
      const res = target.resume ? await target.resume() : { paused: false, elapsedMs: target.elapsedMs(), resumedAt: Date.now() };
      if (current !== target || stopping !== null || seq !== pauseSeq) {
        return { ok: false, reason: 'idle' };
      }
      const fallbackResumedAt = sanitizeNonNegativeNumber(Date.now(), 0);
      return {
        ok: true,
        paused: res.paused === true,
        elapsedMs: sanitizeNonNegativeNumber(res.elapsedMs, 0),
        resumedAt: sanitizeNonNegativeNumber(res.resumedAt, fallbackResumedAt),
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
      ...(activeRunning ? { meetingId: activeRunning.meetingId, paused: safeIsPaused(activeRunning) } : {}),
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
      const started = await startCapture(command);
      if (!started.ok) return { ok: false, reason: started.reason, ...(started.held ? { held: started.held } : {}) };
      const running = started.running;
      current = running;
      let lostClaimed = false;
      try {
        // A recording that ends without the member's click (A1, #3159): what was saved is uploaded with the reason code, and the
        // worker is told so the badge and the popup say so. The same running object, so a stop the member clicks is not reported.
        running.onLost((reason) => {
          if (lostClaimed || (current !== running && failedStop !== running) || stopping !== null) return;
          lostClaimed = true;
          current = null;
          failedStop = null;
          clearTicker();
          let task: Promise<StopReply> | null = null;
          let settled = false;
          task = (async (): Promise<StopReply> => {
            try {
              if (pauseChain) {
                await awaitPendingPauseChain();
              }
              let done: { uploaded: boolean; meetingId: string; message?: string };
              try {
                done = await running.stop(reason);
              } catch {
                done = { uploaded: false, meetingId: running.meetingId };
              }
              // Wait until capture-start's reply has been sent so the worker can bind meetingId before receiving 'lost'.
              await startResponded;
              await safeSendRuntimeMessage({
                type: 'lost',
                reason,
                meetingId: running.meetingId,
                title: sanitizeLostTitle(command.title),
                uploaded: done.uploaded,
              } satisfies Lost);
              return { ok: true, ...done };
            } finally {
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
        return {
          ok: true,
          meetingId: running.meetingId,
          startedAt: running.startedAt,
          micMissing: running.micMissing,
          ...(running.videoMissing ? { videoMissing: true } : {}),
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
          try {
            const done = await running.stop();
            return { ok: true, ...done };
          } catch {
            failedStop = running;
            return { ok: false, reason: 'error' };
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
