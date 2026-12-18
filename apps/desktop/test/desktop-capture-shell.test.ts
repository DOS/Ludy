// SPDX-License-Identifier: AGPL-3.0-only
// Integration tests for desktop capture scoping, server-toggle reconnect prompts, session checks, and recording tray states.
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createDesktopCaptureModule, type ElectronWorkerBridge } from '../src/capture/desktop-capture.ts';
import { CaptureCancelledError } from '../src/capture/interface.ts';
import { loadConfig } from '../src/config.ts';
import { buildConnectUrl } from '../src/connect-url.ts';
import { exchangeCode, type FetchLike } from '../src/exchange.ts';
import { trayIconPng } from '../src/icons.ts';
import type { CallbackResult, LoopbackListener } from '../src/loopback.ts';
import { inspectSession } from '../src/session-check.ts';
import { createShell } from '../src/shell.ts';
import type { SessionStore, StoredSession } from '../src/token-store.ts';
import { describeTray, formatDurationClock, type ShellModel } from '../src/tray-model.ts';
import { createUpdater, type AutoUpdaterLike } from '../src/updater.ts';

const TOKEN = `crx_${'s'.repeat(43)}`;
const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function memoryStore(initial: StoredSession | null = null): SessionStore {
  let held = initial;
  return {
    load: async () => held,
    save: async (s) => {
      held = s;
      return 'persisted';
    },
    clear: async () => {
      held = null;
    },
  };
}

function noUpdater() {
  const adapter: AutoUpdaterLike = {
    setFeedURL() {},
    checkForUpdates() {},
    quitAndInstall() {},
    subscribe() {},
  };
  return createUpdater({ updater: adapter, feedUrl: null, supported: false });
}

describe('connect-url, exchange & inspectSession scopes', () => {
  it('omits scope by default and includes requested scopes only when passed', () => {
    const plain = new URL(
      buildConnectUrl('https://ludy.example.vn', {
        challenge: 'ch',
        state: 'st',
        redirectUri: 'http://127.0.0.1:42/cb',
        deviceName: 'WinBox',
      }),
    );
    expect(plain.searchParams.has('scope')).toBe(false);

    const scoped = new URL(
      buildConnectUrl('https://ludy.example.vn', {
        challenge: 'ch',
        state: 'st',
        redirectUri: 'http://127.0.0.1:42/cb',
        deviceName: 'WinBox',
        scopes: ['meetings', 'agenda'],
      }),
    );
    expect(scoped.searchParams.get('scope')).toBe('meetings agenda');
  });

  it('preserves granted scopes in exchangeCode and reads features in inspectSession', async () => {
    const done = await exchangeCode(
      async () => json(200, { token: TOKEN, tokenId: 'tid', orgId: 'oid', scopes: ['meetings', 'agenda'], expiresAt: '2027-02-01T00:00:00.000Z' }),
      'https://ludy.example.vn',
      'crc_1',
      'verifier',
    );
    expect(done.scopes).toEqual(['meetings', 'agenda']);

    const checked = await inspectSession(
      async () =>
        json(200, {
          tokenId: 'tid',
          orgId: 'oid',
          client: 'desktop',
          scopes: ['meetings'],
          expiresAt: '2027-02-01T00:00:00.000Z',
          features: { meetings: true, agenda: false, notes: true },
        }),
      'https://ludy.example.vn',
      TOKEN,
    );
    expect(checked).toEqual({
      status: 'valid',
      me: {
        tokenId: 'tid',
        orgId: 'oid',
        client: 'desktop',
        scopes: ['meetings'],
        expiresAt: '2027-02-01T00:00:00.000Z',
        features: { meetings: true, agenda: false, notes: true },
      },
    });
  });
});

describe('shell capture gate & reconnect', () => {
  function fakeLoopback(result: CallbackResult): () => Promise<LoopbackListener> {
    return async () => ({
      redirectUri: 'http://127.0.0.1:4444/callback',
      result: Promise.resolve(result),
      close() {},
    });
  }

  it('requests notifications only and keeps capture inert when meetingsDesktopCapture is false', async () => {
    const openedUrls: string[] = [];
    const fetchImpl: FetchLike = async (url) => {
      if (String(url).endsWith('/api/config')) return json(200, { meetingsDesktopCapture: false, uploads: 'direct', modules: [] });
      if (String(url).endsWith('/api/extension/token')) return json(200, { token: TOKEN, tokenId: 'tid', orgId: 'oid', scopes: [], expiresAt: '2027-02-01T00:00:00.000Z' });
      return json(200, { client: 'desktop', scopes: [], features: { meetings: true, agenda: true, notes: false } });
    };

    const s = createShell({
      config: loadConfig({ env: { LUDY_URL: 'https://ludy.example.vn' }, configFile: null }),
      store: memoryStore(),
      updater: noUpdater(),
      fetch: fetchImpl,
      openExternal: async (url) => {
        openedUrls.push(url);
      },
      deviceName: 'WinBox',
      startLoopback: fakeLoopback({ code: 'crc_ok', org: 'acme' }),
      newPkce: () => ({ verifier: 'v', challenge: 'c', state: 'st' }),
      setInterval: () => 0,
      clearInterval: () => {},
    });

    await s.signIn();
    expect(new URL(openedUrls[0]!).searchParams.get('scope')).toBe('notifications');
    expect(s.model().capture).toMatchObject({ enabled: false, agendaEnabled: false, reconnectNeeded: false });
  });

  it('requests meetings+agenda scopes when enabled and reconnects cleanly if server enabled later', async () => {
    let serverEnabled = true;
    const openedUrls: string[] = [];
    let returnedScopes: string[] = [];

    const fetchImpl: FetchLike = async (url) => {
      const u = String(url);
      if (u.endsWith('/api/config')) return json(200, { meetingsDesktopCapture: serverEnabled, uploads: 'presigned', modules: ['meetings'] });
      if (u.endsWith('/api/extension/token')) return json(200, { token: TOKEN, tokenId: 'tid', orgId: 'oid', scopes: returnedScopes, expiresAt: '2027-02-01T00:00:00.000Z' });
      if (u.endsWith('/api/extension/me')) {
        return json(200, {
          tokenId: 'tid',
          orgId: 'oid',
          client: 'desktop',
          scopes: returnedScopes,
          expiresAt: '2027-02-01T00:00:00.000Z',
          features: {
            meetings: returnedScopes.includes('meetings'),
            agenda: returnedScopes.includes('agenda'),
            notes: true,
          },
        });
      }
      return json(404, {});
    };

    const s = createShell({
      config: loadConfig({ env: { LUDY_URL: 'https://ludy.example.vn' }, configFile: null }),
      store: memoryStore({
        ludyUrl: 'https://ludy.example.vn',
        token: TOKEN,
        tokenId: 'tid',
        orgId: 'oid',
        orgSlug: 'acme',
        scopes: [],
        expiresAt: '2027-02-01T00:00:00.000Z',
      }),
      updater: noUpdater(),
      fetch: fetchImpl,
      openExternal: async (url) => {
        openedUrls.push(url);
      },
      deviceName: 'WinBox',
      startLoopback: fakeLoopback({ code: 'crc_ok', org: 'acme' }),
      newPkce: () => ({ verifier: 'v', challenge: 'c', state: 'st' }),
      setInterval: () => 0,
      clearInterval: () => {},
    });

    await s.start();
    expect(s.model().capture).toMatchObject({ enabled: false, reconnectNeeded: true });

    returnedScopes = ['notifications', 'meetings', 'agenda'];
    await s.reconnectForCapture();
    expect(new URL(openedUrls[0]!).searchParams.get('scope')).toBe('notifications meetings agenda');
    expect(s.model().capture).toMatchObject({ enabled: true, agendaEnabled: true, reconnectNeeded: false });
    expect(s.currentSession()).toMatchObject({ uploads: 'presigned', meetingsEnabled: true, agendaEnabled: true });

    // Org disables Meetings in features -> capture disabled safely.
    serverEnabled = true;
    const sDisabled = createShell({
      config: loadConfig({ env: { LUDY_URL: 'https://ludy.example.vn' }, configFile: null }),
      store: memoryStore({
        ludyUrl: 'https://ludy.example.vn',
        token: TOKEN,
        tokenId: 'tid',
        orgId: 'oid',
        orgSlug: 'acme',
        scopes: ['meetings', 'agenda'],
        expiresAt: '2027-02-01T00:00:00.000Z',
      }),
      updater: noUpdater(),
      fetch: async (url) => {
        if (String(url).endsWith('/api/config')) return json(200, { meetingsDesktopCapture: true, uploads: 'direct', modules: [] });
        return json(200, {
          client: 'desktop',
          scopes: ['meetings', 'agenda'],
          features: { meetings: false, agenda: false, notes: false },
        });
      },
      openExternal: async () => undefined,
      deviceName: 'WinBox',
      setInterval: () => 0,
      clearInterval: () => {},
    });
    await sDisabled.start();
    expect(sDisabled.model().capture?.enabled).toBe(false);

    // Server disables meetings module -> reconnectNeeded stays false even with zero-scope token.
    const sModuleOff = createShell({
      config: loadConfig({ env: { LUDY_URL: 'https://ludy.example.vn' }, configFile: null }),
      store: memoryStore({
        ludyUrl: 'https://ludy.example.vn',
        token: TOKEN,
        tokenId: 'tid',
        orgId: 'oid',
        orgSlug: 'acme',
        scopes: [],
        expiresAt: '2027-02-01T00:00:00.000Z',
      }),
      updater: noUpdater(),
      fetch: async (url) => {
        if (String(url).endsWith('/api/config')) return json(200, { meetingsDesktopCapture: true, uploads: 'direct', modules: [] });
        return json(200, {
          client: 'desktop',
          scopes: [],
          features: { meetings: false, agenda: false, notes: false },
        });
      },
      openExternal: async () => undefined,
      deviceName: 'WinBox',
      setInterval: () => 0,
      clearInterval: () => {},
    });
    await sModuleOff.start();
    expect(sModuleOff.model().capture).toMatchObject({ enabled: false, reconnectNeeded: false });
  });

  it('gates reconnectNeeded on orgFeatures.meetings during refreshSession and keeps legacy fallback when omitted (#6983)', async () => {
    const stored: StoredSession = {
      ludyUrl: 'https://ludy.example.vn',
      token: TOKEN,
      tokenId: 'tid',
      orgId: 'oid',
      orgSlug: 'acme',
      scopes: [],
      expiresAt: '2027-02-01T00:00:00.000Z',
    };

    const makeShell = (meBody: Record<string, unknown>) =>
      createShell({
        config: loadConfig({ env: { LUDY_URL: 'https://ludy.example.vn' }, configFile: null }),
        store: memoryStore(stored),
        updater: noUpdater(),
        fetch: async (url) => {
          if (String(url).endsWith('/api/config')) return json(200, { meetingsDesktopCapture: true, uploads: 'direct', modules: ['meetings'] });
          return json(200, meBody);
        },
        openExternal: async () => undefined,
        deviceName: 'WinBox',
        setInterval: () => 0,
        clearInterval: () => {},
      });

    const orgDisabled = makeShell({
      client: 'desktop',
      scopes: [],
      features: { meetings: false, agenda: false, notes: false },
      orgFeatures: { meetings: false },
    });
    await orgDisabled.start();
    expect(orgDisabled.model().capture).toMatchObject({ enabled: false, reconnectNeeded: false });

    const orgEnabled = makeShell({
      client: 'desktop',
      scopes: [],
      features: { meetings: false, agenda: false, notes: false },
      orgFeatures: { meetings: true },
    });
    await orgEnabled.start();
    expect(orgEnabled.model().capture).toMatchObject({ enabled: false, reconnectNeeded: true });

    const olderServer = makeShell({
      client: 'desktop',
      scopes: [],
      features: { meetings: false, agenda: false, notes: false },
    });
    await olderServer.start();
    expect(olderServer.model().capture).toMatchObject({ enabled: false, reconnectNeeded: true });
  });

  it('keeps reconnectNeeded false after fresh sign-in when meetings was requested and withheld by server (#6983)', async () => {
    const openedUrls: string[] = [];
    const s = createShell({
      config: loadConfig({ env: { LUDY_URL: 'https://ludy.example.vn' }, configFile: null }),
      store: memoryStore(),
      updater: noUpdater(),
      fetch: async (url) => {
        if (String(url).endsWith('/api/config')) return json(200, { desktopSignIn: true, meetingsDesktopCapture: true, uploads: 'direct', modules: ['meetings'] });
        if (String(url).endsWith('/api/extension/token')) {
          return json(200, { token: TOKEN, tokenId: 'tid', orgId: 'oid', scopes: ['notifications'], expiresAt: '2027-02-01T00:00:00.000Z' });
        }
        return json(404, {});
      },
      openExternal: async (url) => {
        openedUrls.push(url);
      },
      deviceName: 'WinBox',
      startLoopback: fakeLoopback({ code: 'crc_ok', org: 'acme' }),
      newPkce: () => ({ verifier: 'v', challenge: 'c', state: 'st' }),
      setInterval: () => 0,
      clearInterval: () => {},
    });

    await s.signIn();
    expect(new URL(openedUrls[0]!).searchParams.get('scope')).toBe('notifications meetings agenda');
    expect(s.model().capture).toMatchObject({ enabled: false, agendaEnabled: false, reconnectNeeded: false });
  });
});

describe('recording tray icon & menu state', () => {
  const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

  it('produces a valid recording tray icon and displays elapsed time, warnings, and reconnect items', () => {
    const recIcon = trayIconPng('recording', 16);
    expect(Array.from(recIcon.subarray(0, 8))).toEqual(PNG_SIGNATURE);
    expect(recIcon.equals(trayIconPng('signed-in', 16))).toBe(false);
    expect(formatDurationClock(125_000)).toBe('02:05');
    expect(formatDurationClock(3_665_000)).toBe('1:01:05');

    const recordingModel: ShellModel = {
      auth: { kind: 'signed-in', orgSlug: 'acme', online: true, persisted: true },
      update: { kind: 'idle' },
      configProblems: [],
      configured: true,
      notice: null,
      capture: {
        enabled: true,
        reconnectNeeded: false,
        agendaEnabled: true,
        phase: 'recording',
        meetingTitle: 'Design Review',
        elapsedMs: 65_000,
        detectedApp: 'Zoom',
        warning: 'Micro đang im lặng',
      },
    };
    const spec = describeTray(recordingModel);
    expect(spec.icon).toBe('recording');
    expect(spec.tooltip).toContain('Đang ghi âm Design Review (01:05)');
    expect(spec.items.some((i) => i.kind === 'action' && i.id === 'stop-record' && i.enabled)).toBe(true);
    expect(spec.items.some((i) => i.kind === 'action' && i.id === 'sign-out' && !i.enabled)).toBe(true);

    const reconnectSpec = describeTray({
      ...recordingModel,
      capture: {
        enabled: false,
        reconnectNeeded: true,
        agendaEnabled: false,
        phase: 'idle',
        meetingTitle: null,
        elapsedMs: 0,
        detectedApp: null,
        warning: null,
      },
    });
    expect(reconnectSpec.items.some((i) => i.kind === 'action' && i.id === 'reconnect-capture' && i.enabled)).toBe(true);
  });

  it('supports transient shell.setNotice for upload failures and retries without dropping capture state (#6598)', () => {
    const s = createShell({
      config: loadConfig({ env: { LUDY_URL: 'https://ludy.example.vn' }, configFile: null }),
      store: memoryStore(),
      updater: noUpdater(),
      fetch: async () => json(200, {}),
      openExternal: async () => undefined,
      deviceName: 'WinBox',
      setInterval: () => 0,
      clearInterval: () => {},
    });

    s.setNotice('Đã lưu tạm bản ghi trên máy để tải lại sau');
    expect(s.model().notice).toBe('Đã lưu tạm bản ghi trên máy để tải lại sau');
    expect(describeTray(s.model()).items.some((i) => i.kind === 'status' && i.label === 'Đã lưu tạm bản ghi trên máy để tải lại sau')).toBe(true);

    s.setNotice(null);
    expect(s.model().notice).toBeNull();
  });

  it('wires autoplay-policy, worker crash recovery, before-quit guard, startup sweep order, window sizing, and upload failure visibility in main.ts (#6598)', () => {
    const mainSrc = readFileSync(fileURLToPath(new URL('../src/main.ts', import.meta.url)), 'utf8').replace(/\r\n/g, '\n');

    // Autoplay switch before app.whenReady()
    const autoplayIdx = mainSrc.indexOf("app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required')");
    const readyIdx = mainSrc.indexOf('await app.whenReady()');
    expect(autoplayIdx).toBeGreaterThan(-1);
    expect(autoplayIdx).toBeLessThan(readyIdx);

    // Unsigned macOS loopback smoke matches ad-hoc refusal too
    expect(mainSrc).toContain('/code object is not signed at all|Refused ad-hoc macOS code signature/i');

    // Hidden worker render-process-gone clears state, destroys window, and invokes workerEndedListeners
    expect(mainSrc).toContain("win.webContents.on('render-process-gone'");
    expect(mainSrc).toContain("cb('unknown')");

    // Window geometry & pill bounds
    expect(mainSrc).toContain('pillWindowBounds(screen.getPrimaryDisplay().workArea, state)');
    expect(mainSrc).toMatch(/ensureQuickAddWindow[\s\S]*?height:\s*560,\s*\n\s*minHeight:\s*460/);
    expect(mainSrc).toMatch(/ensureSettingsWindow[\s\S]*?height:\s*650,\s*\n\s*minHeight:\s*520/);

    // Consent closed on sign-out, serverHost passed to settings, invalid PID pushed to consent UI
    expect(mainSrc).toContain('onSignedOut: () => {\n      controller.cancelConsent();');
    expect(mainSrc).toContain('serverHost,');
    expect(mainSrc).toContain("controller.reportConsentError('Mã tiến trình ứng dụng không hợp lệ.')");

    // Startup sweep runs strictly after await desktop.start() and wires onUnauthorized
    const desktopStartIdx = mainSrc.indexOf('await desktop.start();');
    const sweepSubscribeIdx = mainSrc.indexOf('desktop.subscribe(sweepForSession);');
    expect(desktopStartIdx).toBeGreaterThan(-1);
    expect(sweepSubscribeIdx).toBeGreaterThan(desktopStartIdx);
    expect(mainSrc).toContain('onUnauthorized: () => void desktop.checkSessionNow()');

    // Upload failure visibility & manual retry state
    expect(mainSrc).toContain('Đã lưu tạm bản ghi trên máy để tải lại sau');
    expect(mainSrc).toContain('Không thể lưu bản ghi tạm do thiếu kho khóa hệ điều hành');
    expect(mainSrc).toContain('retryingRecordings: true');
    expect(mainSrc).toContain('retryingRecordings: false');
    expect(mainSrc).toContain('sameAccount(e.meta, sess)');

    // before-quit clean cancel/stop guard across preparing/recording/uploading
    expect(mainSrc).toContain("app.on('before-quit', (event) =>");
    expect(mainSrc).toContain("activePhase === 'recording' || activePhase === 'preparing' || activePhase === 'uploading'");
    expect(mainSrc).toContain('controller.prepareForQuit()');
  });
});

describe('desktop-capture start() re-entrancy guard & bounded worker startup timeout (#9991)', () => {
  function deferred<T = void>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  function makeFakeHelper() {
    let killedCount = 0;
    const ee = new EventEmitter() as EventEmitter & {
      stdin: PassThrough;
      stdout: PassThrough;
      stderr: PassThrough;
      killed: boolean;
      exitCode: number | null;
      kill(): boolean;
    };
    ee.stdin = new PassThrough();
    ee.stdout = new PassThrough();
    ee.stderr = new PassThrough();
    ee.killed = false;
    ee.exitCode = null;
    ee.kill = () => {
      killedCount += 1;
      ee.killed = true;
      ee.exitCode = 0;
      ee.emit('exit', 0);
      return true;
    };
    return {
      proc: ee as unknown as ChildProcessWithoutNullStreams,
      ee,
      killedCount: () => killedCount,
    };
  }

  it('rejects overlapping start() calls synchronously without spawning duplicate helpers or windows', async () => {
    const readyHandlers = new Set<(res: { ok: boolean; error?: string; micMissing?: boolean }) => void>();
    const stopHandlers = new Set<() => void>();
    const helperSpawned = deferred<void>();
    const openEntered = deferred<void>();
    const openGate = deferred<void>();
    const sendStartEntered = deferred<void>();
    let spawnCalls = 0;
    let openCalls = 0;
    let workerClosed = 0;
    let latestHelper: ReturnType<typeof makeFakeHelper> | null = null;

    const bridge: ElectronWorkerBridge = {
      async openWorkerWindow() {
        openCalls += 1;
        openEntered.resolve();
        await openGate.promise;
        return {
          webContentsId: 91,
          sendStart: () => {
            sendStartEntered.resolve();
          },
          sendStop: () => {
            queueMicrotask(() => stopHandlers.forEach((cb) => cb()));
          },
          sendPcm: () => undefined,
          close: () => {
            workerClosed += 1;
          },
        };
      },
      armSystemFallback: () => undefined,
      disarmSystemFallback: () => undefined,
      onWorkerReady: (cb) => {
        readyHandlers.add(cb);
        return () => readyHandlers.delete(cb);
      },
      onWorkerStopped: (cb) => {
        stopHandlers.add(cb);
        return () => stopHandlers.delete(cb);
      },
      onWorkerChunk: () => () => undefined,
      onWorkerLevels: () => () => undefined,
      onWorkerEnded: () => () => undefined,
    };

    const mod = createDesktopCaptureModule({
      isPackaged: false,
      resourcesPath: '',
      platform: 'win32',
      bridge,
      startupTimeoutMs: 2_000,
      resolveHelperPath: () => 'C:\\fake\\ludy-wasapi-loopback.exe',
      spawnHelper: () => {
        spawnCalls += 1;
        latestHelper = makeFakeHelper();
        helperSpawned.resolve();
        return latestHelper.proc;
      },
    });

    const firstStart = mod.start('system-audio-and-microphone', '', { targetPid: 555 });
    await helperSpawned.promise;

    // Overlapping start during helper startup rejects cleanly without spawning a 2nd helper.
    await expect(mod.start('system-audio-and-microphone', '', { targetPid: 555 })).rejects.toThrow('capture already running');
    expect(spawnCalls).toBe(1);
    expect(openCalls).toBe(0);

    // Advance into openWorkerWindow(); overlapping start must still reject without opening a 2nd window.
    latestHelper!.ee.stderr.write('WASAPI_READY\n');
    await openEntered.promise;
    await expect(mod.start('microphone', '')).rejects.toThrow('capture already running');
    expect(spawnCalls).toBe(1);
    expect(openCalls).toBe(1);

    // Advance into workerReadyPromise; overlapping start must still reject cleanly.
    openGate.resolve();
    await sendStartEntered.promise;
    await expect(mod.start('microphone', '')).rejects.toThrow('capture already running');
    expect(spawnCalls).toBe(1);
    expect(openCalls).toBe(1);
    expect(latestHelper!.killedCount()).toBe(0);
    expect(workerClosed).toBe(0);

    // Original start completes cleanly and subsequent stop tears down helper + worker once.
    readyHandlers.forEach((cb) => cb({ ok: true }));
    await firstStart;
    await expect(mod.start('microphone', '')).rejects.toThrow('capture already running');
    await mod.stop();
    expect(latestHelper!.killedCount()).toBe(1);
    expect(workerClosed).toBe(1);
  });

  it('rejects stalled workerReadyPromise and openWorkerWindow after startupTimeoutMs and cleans up helper/window', async () => {
    const readyHandlers = new Set<(res: { ok: boolean; error?: string; micMissing?: boolean }) => void>();
    const stopHandlers = new Set<() => void>();
    let workerClosed = 0;
    let disarmed = 0;
    let mode: 'stall-ready' | 'stall-open' | 'succeed' = 'stall-ready';
    const lateOpenGate = deferred<void>();
    let lateWindowClosed = 0;
    const helpers: Array<ReturnType<typeof makeFakeHelper>> = [];

    const bridge: ElectronWorkerBridge = {
      async openWorkerWindow() {
        if (mode === 'stall-open') {
          await lateOpenGate.promise;
          return {
            webContentsId: 99,
            sendStart: () => undefined,
            sendStop: () => undefined,
            sendPcm: () => undefined,
            close: () => {
              lateWindowClosed += 1;
            },
          };
        }
        return {
          webContentsId: 92,
          sendStart: () => {
            if (mode === 'succeed') {
              queueMicrotask(() => readyHandlers.forEach((cb) => cb({ ok: true })));
            }
          },
          sendStop: () => {
            queueMicrotask(() => stopHandlers.forEach((cb) => cb()));
          },
          sendPcm: () => undefined,
          close: () => {
            workerClosed += 1;
          },
        };
      },
      armSystemFallback: () => undefined,
      disarmSystemFallback: () => {
        disarmed += 1;
      },
      onWorkerReady: (cb) => {
        readyHandlers.add(cb);
        return () => readyHandlers.delete(cb);
      },
      onWorkerStopped: (cb) => {
        stopHandlers.add(cb);
        return () => stopHandlers.delete(cb);
      },
      onWorkerChunk: () => () => undefined,
      onWorkerLevels: () => () => undefined,
      onWorkerEnded: () => () => undefined,
    };

    const mod = createDesktopCaptureModule({
      isPackaged: false,
      resourcesPath: '',
      platform: 'win32',
      bridge,
      startupTimeoutMs: 40,
      resolveHelperPath: () => 'C:\\fake\\ludy-wasapi-loopback.exe',
      spawnHelper: () => {
        const fake = makeFakeHelper();
        helpers.push(fake);
        queueMicrotask(() => fake.ee.stderr.write('WASAPI_READY\n'));
        return fake.proc;
      },
    });

    // Case 1: workerReadyPromise stalls past startupTimeoutMs -> rejects, closes worker, kills helper, unsubscribes listener.
    mode = 'stall-ready';
    await expect(mod.start('system-audio-and-microphone', '', { targetPid: 701 })).rejects.toThrow(/worker ready timed out/i);
    expect(helpers).toHaveLength(1);
    expect(helpers[0]!.killedCount()).toBe(1);
    expect(workerClosed).toBe(1);
    expect(readyHandlers.size).toBe(0);
    expect(disarmed).toBeGreaterThanOrEqual(1);
    expect(() => mod.pieces).toThrow('capture is not running');

    // Case 2: openWorkerWindow() stalls past startupTimeoutMs -> rejects, kills helper, and closes late-opened window.
    mode = 'stall-open';
    await expect(mod.start('system-audio-and-microphone', '', { targetPid: 702 })).rejects.toThrow(/worker window open timed out/i);
    expect(helpers).toHaveLength(2);
    expect(helpers[1]!.killedCount()).toBe(1);
    lateOpenGate.resolve();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(lateWindowClosed).toBe(1);

    // Case 3: abort right as workerReady resolves must throw CaptureCancelledError, clean up helper/window, and clear starting lock.
    mode = 'succeed';
    const lateAbort = new AbortController();
    const origReady = bridge.onWorkerReady;
    let triggerLateMicMissing = true;
    const modLateAbort = createDesktopCaptureModule({
      isPackaged: false,
      resourcesPath: '',
      platform: 'win32',
      bridge: {
        ...bridge,
        onWorkerReady: (cb) =>
          origReady((res) => {
            if (triggerLateMicMissing) {
              triggerLateMicMissing = false;
              cb({ ...res, micMissing: true });
              return;
            }
            cb(res);
          }),
      },
      startupTimeoutMs: 200,
      resolveHelperPath: () => 'C:\\fake\\ludy-wasapi-loopback.exe',
      spawnHelper: () => {
        const fake = makeFakeHelper();
        helpers.push(fake);
        queueMicrotask(() => fake.ee.stderr.write('WASAPI_READY\n'));
        return fake.proc;
      },
    });
    await expect(
      modLateAbort.start('system-audio-and-microphone', '', {
        targetPid: 703,
        signal: lateAbort.signal,
        onMicMissing: () => {
          lateAbort.abort();
        },
      }),
    ).rejects.toBeInstanceOf(CaptureCancelledError);
    expect(helpers).toHaveLength(3);
    expect(helpers[2]!.killedCount()).toBe(1);
    expect(() => modLateAbort.pieces).toThrow('capture is not running');

    // Case 4: starting lock was cleared in finally so a subsequent healthy start succeeds cleanly.
    await modLateAbort.start('microphone', '');
    await modLateAbort.stop();

    // Case 5: workerReady arriving after startupTimeoutMs but within workerReadyTimeoutMs (e.g. OS permission prompt) succeeds.
    const delayedReadyHandlers = new Set<(res: { ok: boolean; error?: string; micMissing?: boolean }) => void>();
    const delayedStopHandlers = new Set<() => void>();
    let delayedReadyTimer: ReturnType<typeof setTimeout> | undefined;
    const modPermissionWindow = createDesktopCaptureModule({
      isPackaged: false,
      resourcesPath: '',
      platform: 'win32',
      startupTimeoutMs: 25,
      workerReadyTimeoutMs: 200,
      bridge: {
        async openWorkerWindow() {
          return {
            webContentsId: 95,
            sendStart: () => {
              delayedReadyTimer = setTimeout(() => {
                delayedReadyHandlers.forEach((cb) => cb({ ok: true }));
              }, 50);
            },
            sendStop: () => {
              queueMicrotask(() => delayedStopHandlers.forEach((cb) => cb()));
            },
            sendPcm: () => undefined,
            close: () => {
              if (delayedReadyTimer !== undefined) clearTimeout(delayedReadyTimer);
            },
          };
        },
        armSystemFallback: () => undefined,
        disarmSystemFallback: () => undefined,
        onWorkerReady: (cb) => {
          delayedReadyHandlers.add(cb);
          return () => delayedReadyHandlers.delete(cb);
        },
        onWorkerStopped: (cb) => {
          delayedStopHandlers.add(cb);
          return () => delayedStopHandlers.delete(cb);
        },
        onWorkerChunk: () => () => undefined,
        onWorkerLevels: () => () => undefined,
        onWorkerEnded: () => () => undefined,
      },
    });
    await modPermissionWindow.start('microphone', '');
    await modPermissionWindow.stop();

    await mod.start('microphone', '');
    await mod.stop();
    expect(workerClosed).toBe(4);
  });
});
