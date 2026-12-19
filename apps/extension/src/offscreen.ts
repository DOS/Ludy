// SPDX-License-Identifier: AGPL-3.0-only
// The offscreen document: it holds the capture, because a service worker cannot (ADR-0047 point 10). It answers only the
// background worker's messages and reports the elapsed time once a second for the REC badge.
import { startCapture, type Running } from './capture-run.ts';
import { isOwnSender, parseCaptureStart, type Lost, type OffscreenMessage, type PauseReply, type StartReply, type StopReply, type Tick } from './messages.ts';

const LOST_TITLE_CONTROL_OR_BIDI_RE = /[\p{Cc}\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]+/gu;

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

export function sanitizeLostTitle(raw: string): string {
  return raw
    .toWellFormed()
    .replace(/[\r\n\t]+/g, ' ')
    .replace(LOST_TITLE_CONTROL_OR_BIDI_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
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
        return { ok: true, paused: res.paused, elapsedMs: res.elapsedMs };
      }
      const res = target.resume ? await target.resume() : { paused: false, elapsedMs: target.elapsedMs(), resumedAt: Date.now() };
      if (current !== target || stopping !== null || seq !== pauseSeq) {
        return { ok: false, reason: 'idle' };
      }
      return { ok: true, paused: res.paused, elapsedMs: res.elapsedMs, resumedAt: res.resumedAt };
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

chrome.runtime.onMessage.addListener((raw, sender, respond) => {
  // Only this extension's own worker commands the capture.
  if (!isOwnSender(sender, chrome.runtime?.id)) return undefined;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const message = raw as Partial<OffscreenMessage> & { type?: string };
  if (message.target !== 'offscreen') return undefined;
  if (message.type === 'capture-status') {
    const activeRunning = current ?? failedStop;
    safeRespond(respond, {
      active: activeRunning !== null || startPromise !== null || stopping !== null,
      ...(activeRunning ? { meetingId: activeRunning.meetingId, paused: safeIsPaused(activeRunning) } : {}),
    });
    return undefined;
  }
  if (message.type === 'capture-start') {
    const command = parseCaptureStart(raw);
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
          if ((current !== running && failedStop !== running) || stopping !== null) return;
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
        if (current === running && stopping === null) {
          clearTicker();
          ticker = setInterval(() => {
            try {
              if (current !== running || stopping !== null || !hasRuntimeContext()) {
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
  if (message.type === 'capture-pause') {
    void enqueuePauseOperation('pause').then(
      (reply) => safeRespond(respond, reply),
      () => safeRespond(respond, { ok: false, reason: 'error' } satisfies PauseReply),
    );
    return true;
  }
  if (message.type === 'capture-resume') {
    void enqueuePauseOperation('resume').then(
      (reply) => safeRespond(respond, reply),
      () => safeRespond(respond, { ok: false, reason: 'error' } satisfies PauseReply),
    );
    return true;
  }
  if (message.type === 'capture-stop') {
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
});
