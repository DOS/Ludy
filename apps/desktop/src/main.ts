// SPDX-License-Identifier: AGPL-3.0-only
// Ludy Desktop's main process (ADR-0055 slices 2 and 3, #4515/#4516/#4884/#4885): tray shell + Windows/macOS meeting capture.
// Loads ONLY local bundled files over privileged ludy-desktop://ui with strict CSP, locks permissions exclusively to the
// internal capture worker window, persists tokens in DPAPI/Keychain, and keeps capture logic isolated under src/capture/.
import { spawn } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { existsSync, statSync } from 'node:fs';
import { chmod, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  app,
  autoUpdater,
  BrowserWindow,
  clipboard,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  net,
  Notification,
  powerMonitor,
  protocol,
  safeStorage,
  session,
  shell,
  Tray,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  type MenuItemConstructorOptions,
} from 'electron';
import { noticeToCopy, type RecordingNoticeLanguage } from './capture/consent.ts';
import { createCaptureController, type CaptureDraft, type ConsentWindowViewState, type PillViewState } from './capture/controller.ts';
import { createDesktopCaptureModule, CAPTURE_UI_SPECS, type ElectronWorkerBridge } from './capture/desktop-capture.ts';
import { createDiskRecordingStore } from './capture/live-sender.ts';
import { installCaptureSessionHandlers, requestMacMicrophoneAccess } from './capture/session-handlers.ts';
import { isExpectedUiOrigin, resolveUiBundleFile, UI_CSP } from './capture/ui-bundle.ts';
import type { QuickAddViewState } from './capture/ui/quick-add-ui.ts';
import type { SettingsViewState } from './capture/ui/settings-ui.ts';
import { listMeetingWindows, resolveHelperExePath } from './capture/windows.ts';
import { deviceNameFor } from './connect-url.ts';
import { loadUpdateConfig, parseLudyUrl } from './config.ts';
import { trayIconPng } from './icons.ts';
import { createNotificationPoller, resolveNotificationUrl } from './notifications.ts';
import {
  createPrefsStore,
  DEFAULT_DESKTOP_PREFS,
  DEFAULT_QUICK_ADD_ACCELERATOR,
  formatAcceleratorLabel,
  prefsKeyFor,
  validateAccelerator,
  type DesktopPrefs,
} from './prefs.ts';
import { submitQuickAdd, type QuickAddInput } from './quick-add.ts';
import { createLogger } from './redact.ts';
import { createShell } from './shell.ts';
import { createSmoke, smokeDirFor, type SmokeCommand } from './smoke.ts';
import { handleSquirrelStartup } from './squirrel.ts';
import { createSessionStore, type FileIO, type SecretBox } from './token-store.ts';
import { describeTray, type TrayIcon, type TrayItem } from './tray-model.ts';
import { extractEmbeddedPkcs7Der, verifyWindowsAuthenticodeFiles, verifyWindowsSignedManifest, verifyWindowsSignedPackage } from './authenticode.ts';
import { resolveMacAppBundlePath, verifyMacAppBundle, verifyMacSignedPackage } from './codesign.ts';
import { createPinnedFetch, isLiteralLoopbackHost } from './update-feed.ts';
import { createUpdater, type AutoUpdaterLike } from './updater.ts';

const log = createLogger((line) => console.log(`[ludy-desktop] ${line}`));

// Register secure standard scheme before app.ready so ES modules and AudioWorklet run inside locked-down local UI windows.
protocol.registerSchemesAsPrivileged([
  { scheme: 'ludy-desktop', privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);

// The user data folder is fixed (%APPDATA%\\ludy-desktop on Windows), not derived from the product name, so the docs can name it.
// LUDY_DESKTOP_USER_DATA is a throwaway profile for the CI smoke run and for tests: it never reads or writes a member's real one.
app.setPath('userData', process.env.LUDY_DESKTOP_USER_DATA ? resolve(process.env.LUDY_DESKTOP_USER_DATA) : join(app.getPath('appData'), 'ludy-desktop'));

async function main(): Promise<void> {
  // Squirrel.Windows runs the app with a flag at install, update and uninstall: make or remove the shortcuts, then quit.
  const hookOnly = await handleSquirrelStartup(process.argv, {
    platform: process.platform,
    execPath: process.execPath,
    runUpdate: (updateExe, args) =>
      new Promise<void>((done) => {
        const child = spawn(updateExe, args, { detached: true, stdio: 'ignore' });
        child.once('error', () => done());
        child.once('close', () => done());
      }),
  });
  if (hookOnly) return app.quit();
  if (!app.requestSingleInstanceLock()) return app.quit();

  app.on('web-contents-created', (_event, contents) => {
    contents.on('will-navigate', (event, url) => {
      if (!isExpectedUiOrigin(url, CAPTURE_UI_SPECS.origin)) event.preventDefault();
    });
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  });
  app.on('window-all-closed', () => undefined);
  await app.whenReady();

  const distDir = fileURLToPath(new URL('.', import.meta.url));
  const uiRoot = resolve(distDir, 'capture', 'ui');
  const preloadPath = resolve(distDir, 'capture', 'preload.cjs');

  session.defaultSession.protocol.handle('ludy-desktop', async (request) => {
    try {
      const resolved = resolveUiBundleFile(uiRoot, request.url);
      if (!resolved || !statSync(resolved.path).isFile()) {
        return new Response('Not found', { status: 404 });
      }
      const res = await net.fetch(pathToFileURL(resolved.path).toString());
      const headers = new Headers(res.headers);
      headers.set('content-type', resolved.mimeType);
      headers.set('content-security-policy', UI_CSP);
      headers.set('x-content-type-options', 'nosniff');
      return new Response(res.body, { status: res.status, headers });
    } catch {
      return new Response('Not found', { status: 404 });
    }
  });

  let activeWorkerWebContentsId: number | null = null;
  let systemFallbackArmed = false;

  installCaptureSessionHandlers(session.defaultSession, CAPTURE_UI_SPECS.origin, {
    getActiveWorkerId: () => activeWorkerWebContentsId,
    consumeSystemFallbackArmed: () => {
      if (!systemFallbackArmed) return false;
      systemFallbackArmed = false;
      return true;
    },
  });

  const userData = app.getPath('userData');
  const configFile = await readFile(join(userData, 'config.json'), 'utf8').catch(() => null);
  const config = loadUpdateConfig({ env: process.env, configFile });
  for (const problem of config.problems) log(problem);

  const box: SecretBox = {
    isAvailable: () => safeStorage.isEncryptionAvailable() && (process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text'),
    encrypt: (plain) => safeStorage.encryptString(plain),
    decrypt: (blob) => safeStorage.decryptString(Buffer.from(blob)),
  };
  const sessionFile = join(userData, 'session.bin');
  const io: FileIO = {
    read: (path) => readFile(path).catch(() => null),
    write: async (path, data) => {
      const temp = `${path}.tmp`;
      await writeFile(temp, data, { mode: 0o600 });
      await chmod(temp, 0o600).catch(() => undefined);
      await rename(temp, path);
    },
    remove: (path) => rm(path, { force: true }),
  };

  const isDarwin = process.platform === 'darwin';
  const squirrelInstalled = process.platform === 'win32' && app.isPackaged && existsSync(resolve(dirname(process.execPath), '..', 'Update.exe'));
  const macAppBundlePath = isDarwin && app.isPackaged ? resolveMacAppBundlePath(process.execPath) : null;
  const updaterAdapter: AutoUpdaterLike = {
    setFeedURL: (url) => autoUpdater.setFeedURL(isDarwin ? { url, serverType: 'default' } : { url }),
    checkForUpdates: () => autoUpdater.checkForUpdates(),
    quitAndInstall: () => autoUpdater.quitAndInstall(),
    subscribe(events) {
      autoUpdater.on('checking-for-update', () => events.checking());
      autoUpdater.on('update-available', () => events.available());
      autoUpdater.on('update-not-available', () => events.notAvailable());
      autoUpdater.on('update-downloaded', (_event, _notes, name) => events.downloaded(name || null));
      autoUpdater.on('error', (error) => events.error(error.message));
    },
  };
  const smokeDir = smokeDirFor(process.env, config.ludyUrl);
  type MacBundleStatus =
    | { kind: 'signed'; teamId: string }
    | { kind: 'unsigned' }
    | { kind: 'error'; reason: string };
  let cachedMacStatusPromise: Promise<MacBundleStatus> | null = null;
  const probeRunningMacBundle = (): Promise<MacBundleStatus> => {
    if (config.expectedTeamId) {
      return Promise.resolve({ kind: 'signed', teamId: config.expectedTeamId });
    }
    if (!isDarwin || !app.isPackaged || macAppBundlePath === null) {
      return Promise.resolve({ kind: 'error', reason: 'not running inside packaged macOS .app bundle' });
    }
    if (!cachedMacStatusPromise) {
      cachedMacStatusPromise = verifyMacAppBundle(macAppBundlePath, {
        expectedTeamId: config.expectedTeamId,
        requireGatekeeper: false,
      })
        .then((verified): MacBundleStatus => ({ kind: 'signed', teamId: verified.teamId }))
        .catch((err): MacBundleStatus => {
          const reason = err instanceof Error ? err.message : String(err);
          if (/code object is not signed at all/i.test(reason)) {
            return { kind: 'unsigned' };
          }
          cachedMacStatusPromise = null;
          return { kind: 'error', reason };
        });
    }
    return cachedMacStatusPromise;
  };
  const verifyRunningMacBundle = async (): Promise<string | null> => {
    const status = await probeRunningMacBundle();
    return status.kind === 'signed' ? status.teamId : null;
  };
  let runningExecutableUnsigned = false;
  if (!isDarwin) {
    try {
      extractEmbeddedPkcs7Der(process.execPath);
    } catch {
      runningExecutableUnsigned = true;
    }
  } else if (smokeDir !== null && config.updateUrl !== null && !config.expectedTeamId && macAppBundlePath !== null) {
    const macStatus = await probeRunningMacBundle();
    runningExecutableUnsigned = macStatus.kind === 'unsigned';
  }
  const updaterSupported = squirrelInstalled || (isDarwin && app.isPackaged && macAppBundlePath !== null);
  const isLoopbackUpdateFeed = (() => {
    if (config.updateUrl === null) return false;
    try {
      return isLiteralLoopbackHost(new URL(config.updateUrl).hostname);
    } catch {
      return false;
    }
  })();
  const allowUnsignedSmoke =
    smokeDir !== null &&
    isLoopbackUpdateFeed &&
    !config.expectedPublisherThumbprint &&
    !config.expectedTeamId &&
    runningExecutableUnsigned;
  const resolveHost = (targetHost: string) => lookup(targetHost, { all: true });
  let cachedRunningThumbprint: string | null = config.expectedPublisherThumbprint;
  const resolveTrustedThumbprint = async (): Promise<string | null> => {
    if (cachedRunningThumbprint) return cachedRunningThumbprint;
    if (process.platform !== 'win32' || !squirrelInstalled) return null;
    const verified = await verifyWindowsAuthenticodeFiles([process.execPath]);
    cachedRunningThumbprint = verified.thumbprint;
    return cachedRunningThumbprint;
  };
  const updater = createUpdater({
    updater: updaterAdapter,
    feedUrl: config.updateUrl,
    supported: updaterSupported,
    platform: isDarwin ? 'darwin' : 'win32',
    arch: process.arch === 'arm64' ? 'arm64' : 'x64',
    fetch: createPinnedFetch(resolveHost),
    allowedOrigin: config.allowedUpdateOrigin,
    expectedPublisherThumbprint: config.expectedPublisherThumbprint,
    expectedTeamId: config.expectedTeamId,
    allowUnsigned: allowUnsignedSmoke,
    lookupHost: resolveHost,
    currentVersion: app.getVersion(),
    stagingDir: join(userData, 'update-staging'),
    resolveTrustedThumbprint,
    resolveTrustedTeamId: verifyRunningMacBundle,
    verifySignedManifest: isDarwin ? undefined : verifyWindowsSignedManifest,
    verifySignedPackage: isDarwin
      ? async (pkgPath, teamId, target) => {
          const targetArch = target?.arch === 'arm64' || target?.arch === 'x64' ? target.arch : undefined;
          await verifyMacSignedPackage(pkgPath, teamId, {
            expectedVersion: target?.version,
            expectedArch: targetArch,
          });
        }
      : (pkgPath, thumbprint) => verifyWindowsSignedPackage(pkgPath, thumbprint),
    log,
  });

  const openExternalChecked = async (url: string): Promise<void> => {
    const target = new URL(url);
    const allowed = config.ludyUrl !== null && target.origin === config.ludyUrl && parseLudyUrl(config.ludyUrl).ok;
    if (!allowed) throw new Error('address is not the configured Ludy address');
    await shell.openExternal(target.toString());
  };

  const desktop = createShell({
    config,
    store: createSessionStore({ file: sessionFile, box, io }),
    updater,
    fetch: globalThis.fetch,
    openExternal: openExternalChecked,
    deviceName: deviceNameFor(hostname(), process.platform),
    log,
  });

  let consentWindow: BrowserWindow | null = null;
  let openingConsent: Promise<void> | null = null;
  let pillWindow: BrowserWindow | null = null;
  let lastConsentView: ConsentWindowViewState | null = null;
  let lastPillView: PillViewState | null = null;
  let allowPillClose = false;

  const ensureConsentWindow = (): Promise<void> => {
    if (openingConsent) return openingConsent;
    const run = (async () => {
      const view = await controller.openConsent();
      lastConsentView = view;
      if (consentWindow && !consentWindow.isDestroyed()) {
        consentWindow.show();
        consentWindow.focus();
        consentWindow.webContents.send('desktop-capture:consent-state', view);
        return;
      }
      const win = new BrowserWindow({
        width: 520,
        height: 700,
        resizable: true,
        minimizable: false,
        maximizable: false,
        autoHideMenuBar: true,
        title: 'Bắt đầu ghi cuộc họp - Ludy Desktop',
        webPreferences: { preload: preloadPath, contextIsolation: true, nodeIntegration: false, sandbox: true },
      });
      consentWindow = win;
      win.on('closed', () => {
        if (consentWindow === win) consentWindow = null;
        controller.cancelConsent();
      });
      await win.loadURL(`${CAPTURE_UI_SPECS.origin}/consent.html`);
    })();
    openingConsent = run.finally(() => {
      if (openingConsent === run) openingConsent = null;
    });
    return openingConsent;
  };

  const ensurePillWindow = (state: PillViewState) => {
    lastPillView = state;
    if (pillWindow && !pillWindow.isDestroyed()) {
      pillWindow.setSize(360, state.warning ? 112 : 68);
      pillWindow.webContents.send('desktop-capture:pill-update', state);
      return;
    }
    allowPillClose = false;
    pillWindow = new BrowserWindow({
      width: 360,
      height: state.warning ? 112 : 68,
      frame: false,
      resizable: false,
      minimizable: false,
      maximizable: false,
      closable: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      autoHideMenuBar: true,
      title: 'Ludy Desktop đang ghi âm',
      webPreferences: { preload: preloadPath, contextIsolation: true, nodeIntegration: false, sandbox: true },
    });
    pillWindow.on('close', (e) => {
      if (!allowPillClose) e.preventDefault();
    });
    pillWindow.on('closed', () => {
      pillWindow = null;
    });
    void pillWindow.loadURL(`${CAPTURE_UI_SPECS.origin}/pill.html`);
  };

  const workerBridge: ElectronWorkerBridge = {
    async openWorkerWindow() {
      const win = new BrowserWindow({
        show: false,
        webPreferences: { preload: preloadPath, contextIsolation: true, nodeIntegration: false, sandbox: true },
      });
      const workerId = win.webContents.id;
      activeWorkerWebContentsId = workerId;
      win.on('closed', () => {
        if (activeWorkerWebContentsId === workerId) activeWorkerWebContentsId = null;
      });
      await win.loadURL(`${CAPTURE_UI_SPECS.origin}/worker.html`);
      return {
        webContentsId: workerId,
        sendStart: (cfg) => {
          if (!win.isDestroyed()) win.webContents.send('desktop-capture:worker-start', cfg);
        },
        sendStop: () => {
          if (!win.isDestroyed()) win.webContents.send('desktop-capture:worker-stop');
        },
        sendPcm: (buf) => {
          if (!win.isDestroyed()) win.webContents.send('desktop-capture:worker-pcm', buf);
        },
        close: () => {
          if (activeWorkerWebContentsId === workerId) activeWorkerWebContentsId = null;
          if (!win.isDestroyed()) win.destroy();
        },
      };
    },
    armSystemFallback() {
      systemFallbackArmed = true;
    },
    disarmSystemFallback() {
      systemFallbackArmed = false;
    },
    onWorkerReady(cb) {
      const handler = (ev: IpcMainEvent, res: { ok: boolean; error?: string; micMissing?: boolean }) => {
        if (activeWorkerWebContentsId === null || ev.sender.id !== activeWorkerWebContentsId) return;
        cb(res);
      };
      ipcMain.on('desktop-capture:worker-ready', handler);
      return () => ipcMain.removeListener('desktop-capture:worker-ready', handler);
    },
    onWorkerStopped(cb) {
      const handler = (ev: IpcMainEvent) => {
        if (activeWorkerWebContentsId === null || ev.sender.id !== activeWorkerWebContentsId) return;
        cb();
      };
      ipcMain.on('desktop-capture:worker-stopped', handler);
      return () => ipcMain.removeListener('desktop-capture:worker-stopped', handler);
    },
    onWorkerChunk(cb) {
      const handler = (ev: IpcMainEvent, chunk: { kind: 'main' | 'live'; seq: number; bytes: ArrayBuffer; mimeType: string; offsetMs: number; durationMs: number }) => {
        if (activeWorkerWebContentsId === null || ev.sender.id !== activeWorkerWebContentsId) return;
        cb(chunk);
      };
      ipcMain.on('desktop-capture:worker-chunk', handler);
      return () => ipcMain.removeListener('desktop-capture:worker-chunk', handler);
    },
    onWorkerLevels(cb) {
      const handler = (ev: IpcMainEvent, levels: { loopbackRms: number; micRms: number }) => {
        if (activeWorkerWebContentsId === null || ev.sender.id !== activeWorkerWebContentsId) return;
        cb(levels);
      };
      ipcMain.on('desktop-capture:worker-levels', handler);
      return () => ipcMain.removeListener('desktop-capture:worker-levels', handler);
    },
    onWorkerEnded(cb) {
      const handler = (ev: IpcMainEvent, reason: 'device_lost' | 'unknown') => {
        if (activeWorkerWebContentsId === null || ev.sender.id !== activeWorkerWebContentsId) return;
        cb(reason);
      };
      ipcMain.on('desktop-capture:worker-ended', handler);
      return () => ipcMain.removeListener('desktop-capture:worker-ended', handler);
    },
  };

  const captureModule = createDesktopCaptureModule({
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    bridge: workerBridge,
    ...(isDarwin ? { requestMicPermission: requestMacMicrophoneAccess } : {}),
    log,
  });

  const helperExe = resolveHelperExePath({ isPackaged: app.isPackaged, resourcesPath: process.resourcesPath });
  const controller = createCaptureController({
    capture: captureModule,
    recordingStore: createDiskRecordingStore(userData),
    fetch: globalThis.fetch,
    listWindows: () => listMeetingWindows({ exePath: helperExe }),
    getSession: () => desktop.currentSession(),
    onTrayState: (patch) => desktop.setCaptureState(patch),
    ui: {
      updateConsentState(state) {
        lastConsentView = state;
        if (consentWindow && !consentWindow.isDestroyed()) consentWindow.webContents.send('desktop-capture:consent-state', state);
      },
      showPill: ensurePillWindow,
      updatePill(state) {
        lastPillView = state;
        if (pillWindow && !pillWindow.isDestroyed()) {
          pillWindow.setSize(360, state.warning ? 112 : 68);
          pillWindow.webContents.send('desktop-capture:pill-update', state);
        }
      },
      hidePill() {
        lastPillView = null;
        if (pillWindow && !pillWindow.isDestroyed()) {
          allowPillClose = true;
          pillWindow.setClosable(true);
          pillWindow.close();
        }
      },
      closeConsent() {
        if (consentWindow && !consentWindow.isDestroyed()) consentWindow.close();
      },
    },
    log,
  });

  const isConsentSender = (senderId: number): boolean => Boolean(consentWindow && !consentWindow.isDestroyed() && senderId === consentWindow.webContents.id);
  const isPillSender = (senderId: number): boolean => Boolean(pillWindow && !pillWindow.isDestroyed() && senderId === pillWindow.webContents.id);

  ipcMain.handle('desktop-capture:consent-init', (ev) => (isConsentSender(ev.sender.id) ? (lastConsentView ?? controller.openConsent()) : null));
  ipcMain.handle('desktop-capture:refresh-windows', (ev) => (isConsentSender(ev.sender.id) ? controller.refreshWindows() : []));
  ipcMain.handle('desktop-capture:refresh-agenda', (ev) => (isConsentSender(ev.sender.id) ? controller.refreshAgenda() : []));
  ipcMain.handle('desktop-capture:copy-notice', (ev, lang: RecordingNoticeLanguage) => {
    if (!isConsentSender(ev.sender.id)) return;
    clipboard.writeText(noticeToCopy(lang === 'en' ? 'en' : 'vi').text);
  });
  ipcMain.handle('desktop-capture:start', (ev, draft: CaptureDraft) => {
    if (!isConsentSender(ev.sender.id)) return { ok: false, error: 'INVALID_SENDER' };
    if (draft.targetPid !== undefined && (!Number.isInteger(draft.targetPid) || draft.targetPid < 1 || draft.targetPid > 0x7fffffff)) {
      return { ok: false, error: 'Mã tiến trình ứng dụng không hợp lệ.' };
    }
    return controller.startCapture(draft);
  });
  ipcMain.handle('desktop-capture:cancel', (ev) => {
    if (!isConsentSender(ev.sender.id)) return;
    controller.cancelConsent();
  });
  ipcMain.handle('desktop-capture:pill-init', (ev) => (isPillSender(ev.sender.id) ? lastPillView : null));
  ipcMain.handle('desktop-capture:stop', (ev) => (isPillSender(ev.sender.id) ? controller.stopCapture('user') : undefined));

  const prefsStore = createPrefsStore({ file: join(userData, 'prefs.json'), io });
  let activePrefsKey: string | null = null;
  let currentPrefs: DesktopPrefs = { ...DEFAULT_DESKTOP_PREFS };
  let registeredAccelerator: string | null = null;
  let shortcutError: string | null = null;
  let prefsLoadSeq = 0;
  let quickAddWindow: BrowserWindow | null = null;
  let settingsWindow: BrowserWindow | null = null;
  let openingQuickAdd: Promise<void> | null = null;
  let openingSettings: Promise<void> | null = null;
  let lastDesktopTrayJson = '';

  const buildQuickAddViewState = (): QuickAddViewState => {
    const sess = desktop.currentSession();
    return {
      orgSlug: sess?.orgSlug ?? null,
      notesEnabled: Boolean(sess?.notesEnabled),
      acceleratorLabel: formatAcceleratorLabel(currentPrefs.quickAddAccelerator, process.platform),
    };
  };

  const buildSettingsViewState = (): SettingsViewState => {
    const sess = desktop.currentSession();
    return {
      orgSlug: sess?.orgSlug ?? null,
      notificationsAvailable: Boolean(sess?.notificationsEnabled),
      notesAvailable: Boolean(sess?.notesEnabled),
      reconnectNeeded: Boolean(sess?.d3ReconnectNeeded),
      notificationsEnabled: currentPrefs.notificationsEnabled,
      quickAddEnabled: currentPrefs.quickAddEnabled,
      quickAddAccelerator: currentPrefs.quickAddAccelerator,
      defaultAccelerator: DEFAULT_QUICK_ADD_ACCELERATOR,
      platform: process.platform,
      shortcutError,
    };
  };

  const pushD3WindowStates = (): void => {
    if (quickAddWindow && !quickAddWindow.isDestroyed()) {
      quickAddWindow.webContents.send('desktop:quick-add-state', buildQuickAddViewState());
    }
    if (settingsWindow && !settingsWindow.isDestroyed()) {
      settingsWindow.webContents.send('desktop:settings-state', buildSettingsViewState());
    }
  };

  const ensureQuickAddWindow = (): Promise<void> => {
    if (openingQuickAdd) return openingQuickAdd;
    const run = (async () => {
      if (quickAddWindow && !quickAddWindow.isDestroyed()) {
        quickAddWindow.show();
        quickAddWindow.focus();
        quickAddWindow.webContents.send('desktop:quick-add-state', buildQuickAddViewState());
        return;
      }
      const win = new BrowserWindow({
        width: 460,
        height: 430,
        resizable: true,
        minimizable: false,
        maximizable: false,
        autoHideMenuBar: true,
        title: 'Lưu nhanh - Ludy Desktop',
        webPreferences: { preload: preloadPath, contextIsolation: true, nodeIntegration: false, sandbox: true },
      });
      quickAddWindow = win;
      win.on('closed', () => {
        if (quickAddWindow === win) quickAddWindow = null;
      });
      await win.loadURL(`${CAPTURE_UI_SPECS.origin}/quick-add.html`);
    })();
    openingQuickAdd = run;
    void run.finally(() => {
      if (openingQuickAdd === run) openingQuickAdd = null;
    });
    return run;
  };

  const ensureSettingsWindow = (): Promise<void> => {
    if (openingSettings) return openingSettings;
    const run = (async () => {
      if (settingsWindow && !settingsWindow.isDestroyed()) {
        settingsWindow.show();
        settingsWindow.focus();
        settingsWindow.webContents.send('desktop:settings-state', buildSettingsViewState());
        return;
      }
      const win = new BrowserWindow({
        width: 480,
        height: 490,
        resizable: true,
        minimizable: false,
        maximizable: false,
        autoHideMenuBar: true,
        title: 'Cài đặt - Ludy Desktop',
        webPreferences: { preload: preloadPath, contextIsolation: true, nodeIntegration: false, sandbox: true },
      });
      settingsWindow = win;
      win.on('closed', () => {
        if (settingsWindow === win) settingsWindow = null;
      });
      await win.loadURL(`${CAPTURE_UI_SPECS.origin}/settings.html`);
    })();
    openingSettings = run;
    void run.finally(() => {
      if (openingSettings === run) openingSettings = null;
    });
    return run;
  };

  const unregisterQuickAddShortcut = (): void => {
    if (registeredAccelerator !== null) {
      globalShortcut.unregister(registeredAccelerator);
      registeredAccelerator = null;
    }
  };

  const notificationPoller = createNotificationPoller({
    fetch: globalThis.fetch,
    getSession: () => desktop.currentSession(),
    isOptedIn: () => activePrefsKey !== null && currentPrefs.notificationsEnabled,
    showNotification({ title, body, onClick }) {
      if (!Notification.isSupported()) return;
      const osNote = new Notification({ title, body });
      osNote.on('click', () => {
        try {
          onClick();
        } catch (error: unknown) {
          log(`notification click failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      });
      osNote.show();
    },
    openExternal: openExternalChecked,
    onUnauthorized: async () => {
      await desktop.checkSessionNow();
    },
    log,
  });

  const syncDesktopCapabilities = (): void => {
    const sess = desktop.currentSession();
    const wantShortcut = Boolean(sess && sess.notesEnabled && currentPrefs.quickAddEnabled);
    if (!wantShortcut) {
      unregisterQuickAddShortcut();
      shortcutError = null;
    } else if (registeredAccelerator !== currentPrefs.quickAddAccelerator) {
      unregisterQuickAddShortcut();
      let ok = false;
      try {
        ok = globalShortcut.register(currentPrefs.quickAddAccelerator, () => {
          void ensureQuickAddWindow();
        });
      } catch {
        ok = false;
      }
      if (ok) {
        registeredAccelerator = currentPrefs.quickAddAccelerator;
        shortcutError = null;
      } else {
        registeredAccelerator = null;
        shortcutError = 'Không đăng ký được phím tắt Lưu nhanh (đang bị ứng dụng khác dùng)';
      }
    }

    notificationPoller.refreshConfig();

    const nextDesktopState = sess
      ? {
          notificationsAvailable: sess.notificationsEnabled,
          notificationsEnabled: currentPrefs.notificationsEnabled,
          quickAddAvailable: sess.notesEnabled,
          quickAddEnabled: currentPrefs.quickAddEnabled,
          quickAddAccelerator: currentPrefs.quickAddAccelerator,
          reconnectNeeded: sess.d3ReconnectNeeded,
          shortcutError,
        }
      : undefined;
    const nextJson = JSON.stringify(nextDesktopState ?? null);
    if (nextJson !== lastDesktopTrayJson) {
      lastDesktopTrayJson = nextJson;
      desktop.setDesktopState(nextDesktopState);
    }
    pushD3WindowStates();
  };

  const syncAuthPrefs = (): void => {
    const sess = desktop.currentSession();
    const nextKey = sess ? prefsKeyFor({ ludyUrl: sess.ludyUrl, orgId: sess.orgId ?? sess.orgSlug, userId: sess.userId }) : null;
    if (nextKey === activePrefsKey) {
      syncDesktopCapabilities();
      return;
    }
    activePrefsKey = nextKey;
    currentPrefs = { ...DEFAULT_DESKTOP_PREFS };
    if (nextKey === null) {
      prefsLoadSeq += 1;
      if (quickAddWindow && !quickAddWindow.isDestroyed()) quickAddWindow.close();
      syncDesktopCapabilities();
      return;
    }
    syncDesktopCapabilities();
    const seq = ++prefsLoadSeq;
    void prefsStore.get(nextKey).then((loaded) => {
      if (seq !== prefsLoadSeq || activePrefsKey !== nextKey) return;
      currentPrefs = loaded;
      syncDesktopCapabilities();
    });
  };

  const isWindowMainFrameSender = (ev: IpcMainInvokeEvent, win: BrowserWindow | null): boolean =>
    Boolean(
      win &&
        !win.isDestroyed() &&
        ev.sender.id === win.webContents.id &&
        ev.senderFrame !== null &&
        ev.senderFrame === win.webContents.mainFrame &&
        isExpectedUiOrigin(ev.senderFrame?.url, CAPTURE_UI_SPECS.origin),
    );
  const isQuickAddSender = (ev: IpcMainInvokeEvent): boolean => isWindowMainFrameSender(ev, quickAddWindow);
  const isSettingsSender = (ev: IpcMainInvokeEvent): boolean => isWindowMainFrameSender(ev, settingsWindow);

  ipcMain.handle('desktop:quick-add-init', (ev) => (isQuickAddSender(ev) ? buildQuickAddViewState() : null));
  ipcMain.handle('desktop:quick-add-submit', async (ev, draft: QuickAddInput) => {
    if (!isQuickAddSender(ev)) return { ok: false, error: 'INVALID_SENDER' };
    const result = await submitQuickAdd(globalThis.fetch, desktop.currentSession(), draft);
    if (!result.ok && result.unauthorized) {
      void desktop.checkSessionNow();
    }
    return result;
  });
  ipcMain.handle('desktop:quick-add-close', (ev) => {
    if (!isQuickAddSender(ev)) return;
    if (quickAddWindow && !quickAddWindow.isDestroyed()) quickAddWindow.close();
  });
  ipcMain.handle('desktop:quick-add-open-settings', (ev) => {
    if (!isQuickAddSender(ev)) return;
    void ensureSettingsWindow();
  });

  ipcMain.handle('desktop:settings-init', (ev) => (isSettingsSender(ev) ? buildSettingsViewState() : null));
  ipcMain.handle('desktop:settings-save', async (ev, patch: unknown) => {
    if (!isSettingsSender(ev)) return { ok: false, error: 'INVALID_SENDER' };
    if (
      patch === null ||
      typeof patch !== 'object' ||
      Array.isArray(patch) ||
      typeof (patch as { notificationsEnabled?: unknown }).notificationsEnabled !== 'boolean' ||
      typeof (patch as { quickAddEnabled?: unknown }).quickAddEnabled !== 'boolean' ||
      typeof (patch as { quickAddAccelerator?: unknown }).quickAddAccelerator !== 'string'
    ) {
      return { ok: false, error: 'Dữ liệu cài đặt không hợp lệ.', state: buildSettingsViewState() };
    }
    const typedPatch = patch as { notificationsEnabled: boolean; quickAddEnabled: boolean; quickAddAccelerator: string };
    const sess = desktop.currentSession();
    if (!sess || activePrefsKey === null) {
      return { ok: false, error: 'Bạn chưa đăng nhập vào Ludy.', state: buildSettingsViewState() };
    }
    const accCheck = validateAccelerator(typedPatch.quickAddAccelerator);
    if (!accCheck.ok) {
      return { ok: false, error: accCheck.reason, state: buildSettingsViewState() };
    }
    const nextPrefs: DesktopPrefs = {
      notificationsEnabled: typedPatch.notificationsEnabled,
      quickAddEnabled: typedPatch.quickAddEnabled,
      quickAddAccelerator: accCheck.accelerator,
    };
    prefsLoadSeq += 1;
    currentPrefs = nextPrefs;
    syncDesktopCapabilities();
    if (nextPrefs.quickAddEnabled && sess.notesEnabled && shortcutError !== null) {
      const regError = shortcutError;
      currentPrefs = await prefsStore.set(activePrefsKey, { ...nextPrefs, quickAddEnabled: false });
      syncDesktopCapabilities();
      return { ok: false, error: regError, state: buildSettingsViewState() };
    }
    currentPrefs = await prefsStore.set(activePrefsKey, nextPrefs);
    syncDesktopCapabilities();
    return { ok: true, state: buildSettingsViewState() };
  });
  ipcMain.handle('desktop:settings-open-web-notifications', (ev) => {
    if (!isSettingsSender(ev)) return;
    const sess = desktop.currentSession();
    if (!sess) return;
    const url = resolveNotificationUrl(sess.ludyUrl, `/o/${encodeURIComponent(sess.orgSlug)}/settings/notifications`);
    if (url) void openExternalChecked(url).catch((error: unknown) => log(`open web notifications failed: ${error instanceof Error ? error.message : String(error)}`));
  });
  ipcMain.handle('desktop:settings-reconnect', (ev) => {
    if (!isSettingsSender(ev)) return;
    void desktop.reconnectForCapture();
  });
  ipcMain.handle('desktop:settings-close', (ev) => {
    if (!isSettingsSender(ev)) return;
    if (settingsWindow && !settingsWindow.isDestroyed()) settingsWindow.close();
  });

  powerMonitor.on('suspend', () => notificationPoller.suspend());
  powerMonitor.on('resume', () => notificationPoller.resume());

  const icons = new Map<TrayIcon, Electron.NativeImage>();
  const iconFor = (kind: TrayIcon): Electron.NativeImage => {
    let image = icons.get(kind);
    if (!image) {
      image = nativeImage.createFromBuffer(trayIconPng(kind, 32), { scaleFactor: 2 });
      icons.set(kind, image);
    }
    return image;
  };

  const tray = new Tray(iconFor('signed-out'));
  const actions: Record<Extract<TrayItem, { kind: 'action' }>['id'], () => void> = {
    open: () => void desktop.openLudy(),
    'sign-in': () => void desktop.signIn(),
    'cancel-sign-in': () => desktop.cancelSignIn(),
    'sign-out': () => void desktop.signOut(),
    record: () => void ensureConsentWindow(),
    'stop-record': () => void controller.stopCapture('user'),
    'reconnect-capture': () => void desktop.reconnectForCapture(),
    'quick-add': () => void ensureQuickAddWindow(),
    settings: () => void ensureSettingsWindow(),
    'reconnect-d3': () => void desktop.reconnectForCapture(),
    restart: () => void desktop.restartForUpdate(),
    quit: () => {
      void controller.stopCapture('user').finally(() => app.quit());
    },
  };
  const render = (): void => {
    const spec = describeTray(desktop.model());
    tray.setImage(iconFor(spec.icon));
    tray.setToolTip(spec.tooltip);
    const template: MenuItemConstructorOptions[] = spec.items.map((item) => {
      if (item.kind === 'separator') return { type: 'separator' };
      if (item.kind === 'status') return { label: item.label, enabled: false };
      return { label: item.label, enabled: item.enabled, click: actions[item.id] };
    });
    tray.setContextMenu(Menu.buildFromTemplate(template));
  };
  // The Windows smoke channel (#4566): off unless LUDY_DESKTOP_SMOKE_DIR is set AND the Ludy address is a loopback one (src/smoke.ts).
  let secondInstances = 0;
  let lastSpec = describeTray(desktop.model());
  const smoke =
    smokeDir === null
      ? null
      : createSmoke({
          io: {
            writeState: async (json) => {
              const temp = join(smokeDir, 'state.json.tmp');
              await writeFile(temp, json);
              await rename(temp, join(smokeDir, 'state.json'));
            },
            takeCommand: async () => {
              const file = join(smokeDir, 'command.json');
              const text = await readFile(file, 'utf8').catch(() => null);
              if (text !== null) await rm(file, { force: true });
              return text;
            },
          },
          snapshot: () => ({
            pid: process.pid,
            version: app.getVersion(),
            execPath: process.execPath,
            packaged: app.isPackaged,
            squirrelInstalled,
            tray: {
              created: !tray.isDestroyed(),
              icon: lastSpec.icon,
              tooltip: lastSpec.tooltip,
              items: lastSpec.items.flatMap((item) => (item.kind === 'separator' ? [] : [`${item.kind === 'action' ? item.id : 'status'}: ${item.label}`])),
            },
            auth: desktop.model().auth,
            update: desktop.model().update,
            secondInstances,
            updatedAt: new Date().toISOString(),
          }),
          run: (command: SmokeCommand) => {
            // The same functions as the tray menu items.
            if (command === 'check-update') desktop.checkForUpdates();
            else actions[command]();
          },
          log,
        });
  const renderAndReport = (): void => {
    syncAuthPrefs();
    lastSpec = describeTray(desktop.model());
    render();
    smoke?.report();
  };
  desktop.subscribe(renderAndReport);
  render();
  smoke?.start();

  const windowPoll = setInterval(() => {
    const sess = desktop.currentSession();
    if (sess?.meetingsEnabled && controller.phase() === 'idle') {
      void controller.refreshWindows();
    }
  }, 10_000);

  tray.on('click', () => tray.popUpContextMenu());
  app.on('second-instance', () => {
    secondInstances += 1;
    smoke?.report();
    tray.popUpContextMenu();
  });
  app.on('before-quit', () => {
    allowPillClose = true;
    if (pillWindow && !pillWindow.isDestroyed()) pillWindow.setClosable(true);
    if (quickAddWindow && !quickAddWindow.isDestroyed()) quickAddWindow.close();
    if (settingsWindow && !settingsWindow.isDestroyed()) settingsWindow.close();
    clearInterval(windowPoll);
    notificationPoller.stop();
    unregisterQuickAddShortcut();
    globalShortcut.unregisterAll();
    smoke?.stop();
    desktop.stop();
  });

  await desktop.start();
}

main().catch((error: unknown) => {
  log(`fatal: ${error instanceof Error ? error.message : String(error)}`);
  app.exit(1);
});
