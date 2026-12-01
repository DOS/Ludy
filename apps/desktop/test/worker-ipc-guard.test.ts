// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for active capture worker IPC main-frame and expected-origin sender validation (#5610).
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { CAPTURE_UI_SPECS } from '../src/capture/desktop-capture.ts';
import {
  isActiveWorkerMainFrameSender,
  type IpcFrameLike,
  type IpcTargetWindowLike,
} from '../src/capture/ui-bundle.ts';

function makeWorkerWindow(
  id: number,
  url: string | undefined,
  destroyed = false,
): { win: IpcTargetWindowLike; mainFrame: IpcFrameLike } {
  const mainFrame: IpcFrameLike = { url };
  return {
    mainFrame,
    win: {
      isDestroyed: () => destroyed,
      webContents: { id, mainFrame },
    },
  };
}

describe('isActiveWorkerMainFrameSender', () => {
  it('accepts the active capture worker main frame on the expected UI origin', () => {
    const worker = makeWorkerWindow(42, `${CAPTURE_UI_SPECS.origin}/worker.html`);
    expect(
      isActiveWorkerMainFrameSender(
        { sender: { id: 42 }, senderFrame: worker.mainFrame },
        worker.win,
        42,
        CAPTURE_UI_SPECS.origin,
      ),
    ).toBe(true);
  });

  it('rejects null, destroyed, or inactive worker windows and mismatched webContents ids', () => {
    const worker = makeWorkerWindow(42, `${CAPTURE_UI_SPECS.origin}/worker.html`);
    const destroyed = makeWorkerWindow(42, `${CAPTURE_UI_SPECS.origin}/worker.html`, true);
    const other = makeWorkerWindow(43, `${CAPTURE_UI_SPECS.origin}/worker.html`);

    // Null or destroyed window.
    expect(
      isActiveWorkerMainFrameSender(
        { sender: { id: 42 }, senderFrame: worker.mainFrame },
        null,
        42,
        CAPTURE_UI_SPECS.origin,
      ),
    ).toBe(false);
    expect(
      isActiveWorkerMainFrameSender(
        { sender: { id: 42 }, senderFrame: destroyed.mainFrame },
        destroyed.win,
        42,
        CAPTURE_UI_SPECS.origin,
      ),
    ).toBe(false);

    // Cleared activeWorkerWebContentsId (e.g. during teardown).
    expect(
      isActiveWorkerMainFrameSender(
        { sender: { id: 42 }, senderFrame: worker.mainFrame },
        worker.win,
        null,
        CAPTURE_UI_SPECS.origin,
      ),
    ).toBe(false);

    // Sender id does not match activeWorkerWebContentsId.
    expect(
      isActiveWorkerMainFrameSender(
        { sender: { id: 99 }, senderFrame: worker.mainFrame },
        worker.win,
        42,
        CAPTURE_UI_SPECS.origin,
      ),
    ).toBe(false);

    // Stale worker window reference after activeWorkerWebContentsId moved to a recreated worker.
    expect(
      isActiveWorkerMainFrameSender(
        { sender: { id: 43 }, senderFrame: other.mainFrame },
        worker.win,
        43,
        CAPTURE_UI_SPECS.origin,
      ),
    ).toBe(false);

    // Recreated worker window: old sender is rejected and new sender is accepted.
    expect(
      isActiveWorkerMainFrameSender(
        { sender: { id: 42 }, senderFrame: worker.mainFrame },
        other.win,
        43,
        CAPTURE_UI_SPECS.origin,
      ),
    ).toBe(false);
    expect(
      isActiveWorkerMainFrameSender(
        { sender: { id: 43 }, senderFrame: other.mainFrame },
        other.win,
        43,
        CAPTURE_UI_SPECS.origin,
      ),
    ).toBe(true);
  });

  it('rejects missing senderFrame, null mainFrame, subframes, and foreign or malformed origins', () => {
    const worker = makeWorkerWindow(50, `${CAPTURE_UI_SPECS.origin}/worker.html`);

    // Null senderFrame (frame navigated or destroyed).
    expect(
      isActiveWorkerMainFrameSender(
        { sender: { id: 50 }, senderFrame: null },
        worker.win,
        50,
        CAPTURE_UI_SPECS.origin,
      ),
    ).toBe(false);

    // Null mainFrame on the worker window.
    const nullMainFrameWin: IpcTargetWindowLike = {
      isDestroyed: () => false,
      webContents: { id: 51, mainFrame: null },
    };
    expect(
      isActiveWorkerMainFrameSender(
        { sender: { id: 51 }, senderFrame: null },
        nullMainFrameWin,
        51,
        CAPTURE_UI_SPECS.origin,
      ),
    ).toBe(false);
    expect(
      isActiveWorkerMainFrameSender(
        { sender: { id: 51 }, senderFrame: { url: `${CAPTURE_UI_SPECS.origin}/worker.html` } },
        nullMainFrameWin,
        51,
        CAPTURE_UI_SPECS.origin,
      ),
    ).toBe(false);

    // Subframe with identical expected-origin URL is rejected because senderFrame !== mainFrame.
    const subframe: IpcFrameLike = { url: `${CAPTURE_UI_SPECS.origin}/worker.html` };
    expect(
      isActiveWorkerMainFrameSender(
        { sender: { id: 50 }, senderFrame: subframe },
        worker.win,
        50,
        CAPTURE_UI_SPECS.origin,
      ),
    ).toBe(false);

    // Foreign, blank, credentialed, or wrong-port origins are rejected.
    for (const badUrl of [
      undefined,
      '',
      'about:blank',
      'https://evil.example/worker.html',
      'file:///worker.html',
      'ludy-desktop://ui_evil/worker.html',
      'ludy-desktop://user:pass@ui/worker.html',
      'ludy-desktop://ui:8080/worker.html',
    ]) {
      const foreign = makeWorkerWindow(52, badUrl);
      expect(
        isActiveWorkerMainFrameSender(
          { sender: { id: 52 }, senderFrame: foreign.mainFrame },
          foreign.win,
          52,
          CAPTURE_UI_SPECS.origin,
        ),
      ).toBe(false);
    }
  });

  it('wires all five desktop-capture:worker-* ipcMain.on handlers in main.ts through isActiveWorkerMainFrameSender', () => {
    const mainSrc = readFileSync(fileURLToPath(new URL('../src/main.ts', import.meta.url)), 'utf8');

    expect(mainSrc).toContain(
      'isActiveWorkerMainFrameSender(ev, workerWindow, activeWorkerWebContentsId, CAPTURE_UI_SPECS.origin)',
    );
    expect(mainSrc).toContain('await win.loadURL(`${CAPTURE_UI_SPECS.origin}/worker.html`)');
    expect(mainSrc).not.toContain('if (activeWorkerWebContentsId === null || ev.sender.id !== activeWorkerWebContentsId) return;');

    const workerChannels = [
      'desktop-capture:worker-ready',
      'desktop-capture:worker-stopped',
      'desktop-capture:worker-chunk',
      'desktop-capture:worker-levels',
      'desktop-capture:worker-ended',
    ] as const;

    for (const channel of workerChannels) {
      const registerIdx = mainSrc.indexOf(`ipcMain.on('${channel}', handler);`);
      expect(registerIdx, channel).toBeGreaterThan(-1);
      const handlerWindow = mainSrc.slice(Math.max(0, registerIdx - 320), registerIdx);
      expect(handlerWindow, channel).toContain('if (!isWorkerSender(ev)) return;');
    }
  });
});
