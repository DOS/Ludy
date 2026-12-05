// SPDX-License-Identifier: AGPL-3.0-only
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from 'electron';

const electronState = vi.hoisted(() => ({
  micStatus: 'granted' as 'not-determined' | 'granted' | 'denied' | 'restricted' | 'unknown',
  askResult: true,
  askCalls: 0,
  screens: [{ id: 'screen:0:0', name: 'Entire screen' }] as Array<{ id: string; name: string }>,
  frameToWc: new WeakMap<object, { id: number; mainFrame: object | null }>(),
}));

vi.mock('electron', () => ({
  systemPreferences: {
    getMediaAccessStatus: () => electronState.micStatus,
    askForMediaAccess: async () => {
      electronState.askCalls += 1;
      return electronState.askResult;
    },
  },
  desktopCapturer: {
    getSources: async () => electronState.screens,
  },
  webContents: {
    fromFrame: (frame: object) => electronState.frameToWc.get(frame) ?? null,
  },
}));

import { installCaptureSessionHandlers, requestMacMicrophoneAccess } from '../src/capture/session-handlers.ts';

describe('session-handlers permissions and one-shot system fallback', () => {
  beforeEach(() => {
    electronState.micStatus = 'granted';
    electronState.askResult = true;
    electronState.askCalls = 0;
    electronState.screens = [{ id: 'screen:0:0', name: 'Entire screen' }];
  });

  it('requests macOS microphone access only when status is not-determined', async () => {
    electronState.micStatus = 'granted';
    expect(await requestMacMicrophoneAccess()).toBe(true);
    expect(electronState.askCalls).toBe(0);

    electronState.micStatus = 'not-determined';
    electronState.askResult = true;
    expect(await requestMacMicrophoneAccess()).toBe(true);
    expect(electronState.askCalls).toBe(1);

    electronState.micStatus = 'denied';
    expect(await requestMacMicrophoneAccess()).toBe(false);
    expect(electronState.askCalls).toBe(1);
  });

  it('restricts media/display-capture permissions and displayMedia fallback strictly to the active worker main frame', async () => {
    let checkHandler: Parameters<Session['setPermissionCheckHandler']>[0] = null;
    let requestHandler: Parameters<Session['setPermissionRequestHandler']>[0] = null;
    let displayHandler: Parameters<Session['setDisplayMediaRequestHandler']>[0] = null;

    const fakeSession = {
      setPermissionCheckHandler(fn: Parameters<Session['setPermissionCheckHandler']>[0]) {
        checkHandler = fn;
      },
      setPermissionRequestHandler(fn: Parameters<Session['setPermissionRequestHandler']>[0]) {
        requestHandler = fn;
      },
      setDisplayMediaRequestHandler(fn: Parameters<Session['setDisplayMediaRequestHandler']>[0]) {
        displayHandler = fn;
      },
    } as unknown as Session;

    let activeWorkerId: number | null = 42;
    let fallbackArmed = true;

    installCaptureSessionHandlers(fakeSession, 'ludy-desktop://ui', {
      getActiveWorkerId: () => activeWorkerId,
      consumeSystemFallbackArmed: () => {
        if (!fallbackArmed) return false;
        fallbackArmed = false;
        return true;
      },
    });

    const workerWc = { id: 42, getURL: () => 'ludy-desktop://ui/worker.html' } as unknown as Electron.WebContents;
    const otherWc = { id: 99, getURL: () => 'ludy-desktop://ui/worker.html' } as unknown as Electron.WebContents;

    // Permission check handler.
    expect(checkHandler!(workerWc, 'media', 'ludy-desktop://ui', { isMainFrame: true } as Electron.PermissionCheckHandlerHandlerDetails)).toBe(true);
    expect(
      checkHandler!(workerWc, 'display-capture', 'ludy-desktop://ui', { isMainFrame: true } as Electron.PermissionCheckHandlerHandlerDetails),
    ).toBe(true);
    expect(
      checkHandler!(workerWc, 'geolocation', 'ludy-desktop://ui', { isMainFrame: true } as Electron.PermissionCheckHandlerHandlerDetails),
    ).toBe(false);
    expect(
      checkHandler!(workerWc, 'media', 'https://evil.example', { isMainFrame: true } as Electron.PermissionCheckHandlerHandlerDetails),
    ).toBe(false);
    expect(
      checkHandler!(workerWc, 'media', 'ludy-desktop://ui', { isMainFrame: false } as Electron.PermissionCheckHandlerHandlerDetails),
    ).toBe(false);
    expect(
      checkHandler!(otherWc, 'media', 'ludy-desktop://ui', { isMainFrame: true } as Electron.PermissionCheckHandlerHandlerDetails),
    ).toBe(false);

    // Permission request handler.
    type RequestPermission = Parameters<NonNullable<Parameters<Session['setPermissionRequestHandler']>[0]>>[1];
    const ask = async (wc: Electron.WebContents, perm: RequestPermission, isMainFrame: boolean, origin: string) =>
      await new Promise<boolean>((resolve) => {
        requestHandler!(wc, perm, resolve, { isMainFrame, securityOrigin: origin, requestingUrl: origin } as Electron.MediaAccessPermissionRequest);
      });
    expect(await ask(workerWc, 'media', true, 'ludy-desktop://ui')).toBe(true);
    expect(await ask(workerWc, 'notifications', true, 'ludy-desktop://ui')).toBe(false);
    expect(await ask(workerWc, 'media', false, 'ludy-desktop://ui')).toBe(false);
    expect(await ask(otherWc, 'media', true, 'ludy-desktop://ui')).toBe(false);

    // Display media handler: subframe or wrong origin does NOT consume armed fallback.
    const mainFrame = { parent: null } as unknown as Electron.WebFrameMain;
    const subFrame = { parent: mainFrame } as unknown as Electron.WebFrameMain;
    electronState.frameToWc.set(mainFrame, { id: 42, mainFrame });
    electronState.frameToWc.set(subFrame, { id: 42, mainFrame });

    const callDisplay = async (frame: Electron.WebFrameMain, securityOrigin: string) =>
      await new Promise<Electron.Streams | null>((resolve) => {
        displayHandler!({ frame, securityOrigin } as Electron.DisplayMediaRequestHandlerHandlerRequest, resolve);
      });

    expect(await callDisplay(subFrame, 'ludy-desktop://ui')).toEqual({});
    expect(await callDisplay(mainFrame, 'https://evil.example')).toEqual({});
    expect(fallbackArmed).toBe(true);

    // First valid call consumes the one-shot system fallback and grants loopback audio.
    const granted = await callDisplay(mainFrame, 'ludy-desktop://ui');
    expect(granted).toEqual({ video: { id: 'screen:0:0', name: 'Entire screen' }, audio: 'loopback' });
    expect(fallbackArmed).toBe(false);

    // Second call is denied because fallback is one-shot.
    expect(await callDisplay(mainFrame, 'ludy-desktop://ui')).toEqual({});

    // Inactive worker is denied.
    activeWorkerId = null;
    fallbackArmed = true;
    expect(await callDisplay(mainFrame, 'ludy-desktop://ui')).toEqual({});
  });
});
