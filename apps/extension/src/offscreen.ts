// SPDX-License-Identifier: AGPL-3.0-only
// The offscreen document: it holds the capture, because a service worker cannot (ADR-0047 point 10). It answers only the
// background worker's messages and reports the elapsed time once a second for the REC badge.
import { startCapture, type Running } from './capture-run.ts';
import { isOwnSender, parseCaptureStart, type Lost, type OffscreenMessage, type PauseReply, type StartReply, type StopReply, type Tick } from './messages.ts';

let current: Running | null = null;
let ticker: ReturnType<typeof setInterval> | undefined;
let startPromise: Promise<void> | null = null;
let stopping: Promise<StopReply> | null = null;
let failedStop: Running | null = null;

function clearTicker(): void {
  if (ticker !== undefined) {
    clearInterval(ticker);
    ticker = undefined;
  }
}

chrome.runtime.onMessage.addListener((raw, sender, respond) => {
  // Only this extension's own worker commands the capture.
  if (!isOwnSender(sender, chrome.runtime.id)) return undefined;
  const message = raw as Partial<OffscreenMessage> & { type?: string };
  if (message.target !== 'offscreen') return undefined;
  if (message.type === 'capture-status') {
    const activeRunning = current ?? failedStop;
    respond({
      active: activeRunning !== null || startPromise !== null || stopping !== null,
      ...(activeRunning ? { meetingId: activeRunning.meetingId, paused: activeRunning.isPaused?.() === true } : {}),
    });
    return undefined;
  }
  if (message.type === 'capture-start') {
    const command = parseCaptureStart(raw);
    if (!command) {
      respond({ ok: false, reason: 'invalid' } satisfies StartReply);
      return undefined;
    }
    if (current || startPromise || stopping) {
      void Promise.resolve({ ok: false, reason: 'busy' } satisfies StartReply).then(respond);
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
        respond(reply);
      } finally {
        markStartResponded();
      }
    };
    const startTask = (async (): Promise<StartReply> => {
      const staleFailed = failedStop;
      failedStop = null;
      if (staleFailed) await staleFailed.stop().catch(() => undefined);
      if (stopping !== null) return { ok: false, reason: 'setup' };
      const started = await startCapture(command);
      if (!started.ok) return { ok: false, reason: started.reason, ...(started.held ? { held: started.held } : {}) };
      const running = started.running;
      current = running;
      // A recording that ends without the member's click (A1, #3159): what was saved is uploaded with the reason code, and the
      // worker is told so the badge and the popup say so. The same running object, so a stop the member clicks is not reported.
      running.onLost((reason) => {
        if ((current !== running && failedStop !== running) || stopping !== null) return;
        current = null;
        failedStop = null;
        clearTicker();
        let task: Promise<StopReply> | null = null;
        let settled = false;
        task = (async (): Promise<StopReply> => {
          try {
            let done: { uploaded: boolean; meetingId: string; message?: string };
            try {
              done = await running.stop(reason);
            } catch {
              done = { uploaded: false, meetingId: running.meetingId };
            }
            // Wait until capture-start's reply has been sent so the worker can bind meetingId before receiving 'lost'.
            await startResponded;
            await chrome.runtime
              .sendMessage({
                type: 'lost',
                reason,
                meetingId: running.meetingId,
                title: command.title.trim(),
                uploaded: done.uploaded,
              } satisfies Lost)
              .catch(() => undefined);
            return { ok: true, ...done };
          } finally {
            settled = true;
            if (stopping === task) stopping = null;
          }
        })();
        if (!settled) stopping = task;
        void task;
      });
      if (current === running && stopping === null) {
        clearTicker();
        ticker = setInterval(() => {
          if (current !== running) {
            clearTicker();
            return;
          }
          if (running.isPaused?.()) return;
          void chrome.runtime.sendMessage({ type: 'tick', elapsedMs: running.elapsedMs() } satisfies Tick).catch(() => undefined);
        }, 1000);
      }
      return {
        ok: true,
        meetingId: running.meetingId,
        startedAt: running.startedAt,
        micMissing: running.micMissing,
        ...(running.videoMissing ? { videoMissing: true } : {}),
      };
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
    void (async (): Promise<PauseReply> => {
      if (stopping) return { ok: false, reason: 'idle' };
      const running = current;
      if (!running) return { ok: false, reason: failedStop ? 'error' : 'idle' };
      try {
        const res = running.pause ? await running.pause() : { paused: true, elapsedMs: running.elapsedMs() };
        if (current !== running || stopping) return { ok: false, reason: 'idle' };
        return { ok: true, paused: res.paused, elapsedMs: res.elapsedMs };
      } catch {
        return { ok: false, reason: 'error' };
      }
    })().then(respond, () => respond({ ok: false, reason: 'error' } satisfies PauseReply));
    return true;
  }
  if (message.type === 'capture-resume') {
    void (async (): Promise<PauseReply> => {
      if (stopping) return { ok: false, reason: 'idle' };
      const running = current;
      if (!running) return { ok: false, reason: failedStop ? 'error' : 'idle' };
      try {
        const res = running.resume ? await running.resume() : { paused: false, elapsedMs: running.elapsedMs(), resumedAt: Date.now() };
        if (current !== running || stopping) return { ok: false, reason: 'idle' };
        return { ok: true, paused: res.paused, elapsedMs: res.elapsedMs, resumedAt: res.resumedAt };
      } catch {
        return { ok: false, reason: 'error' };
      }
    })().then(respond, () => respond({ ok: false, reason: 'error' } satisfies PauseReply));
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
    })().then(respond, () => respond({ ok: false, reason: 'error' } satisfies StopReply));
    return true;
  }
  return undefined;
});
