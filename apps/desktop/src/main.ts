// SPDX-License-Identifier: AGPL-3.0-only
// Ludy Desktop's main process (ADR-0055 slices 2 and 3, #4515/#4516/#4884/#4885): tray shell + Windows/macOS meeting capture.
// Loads ONLY local bundled files over privileged ludy-desktop://ui with strict CSP, locks permissions exclusively to the
// internal capture worker window, persists tokens in DPAPI/Keychain, and keeps capture logic isolated under src/capture/.
import { spawn } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { existsSync, statSync } from 'node:fs';
import { chmod, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { hostname, release } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  app,
  autoUpdater,
  BrowserWindow,
  clipboard,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  net,
  Notification,
  powerMonitor,
  protocol,
  safeStorage,
  screen,
  session,
  shell,
  systemPreferences,
  Tray,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  type MenuItemConstructorOptions,
} from 'electron';
import {
  DEFAULT_SUMMARY_TEMPLATE,
  isMeetingLanguage,
  isMeetingVisibility,
  normalizeMeetingLanguage,
  normalizeMeetingVisibility,
  noticeToCopy,
  type BuiltInSummaryTemplate,
  type RecordingNoticeLanguage,
} from './capture/consent.ts';
import { createCaptureController, pillWindowBounds, type CaptureDraft, type CaptureSessionInfo, type ConsentWindowViewState, type PillViewState } from './capture/controller.ts';
import { createDesktopCaptureModule, CAPTURE_UI_SPECS, type ElectronWorkerBridge } from './capture/desktop-capture.ts';
import { createDiskRecordingStore } from './capture/live-sender.ts';
import {
  isMacOsCoreAudioSupported,
  listMacMeetingAppsWithSignals,
  MAC_AUDIO_CAPTURE_SETTINGS_URL,
  macPrivacySettingsUrl,
  normalizeMacMicAccessStatus,
  resolveMacHelperPath,
} from './capture/macos.ts';
import { createActiveMeetingDetector, type DetectedMeetingCandidate } from './capture/meeting-detector.ts';
import { createMeetingReminderPoller } from './capture/meeting-reminder.ts';
import { createRecentMeetingsRefresher, createRecentMeetingsStore, recentMeetingsKeyFor, type RecentMeetingItem } from './capture/recent-meetings.ts';
import { createRecordingHotkeysManager, formatRecordingHotkeysError } from './capture/recording-hotkeys.ts';
import { createRecordingSweeper, sameAccount } from './capture/recording-sweep.ts';
import { installCaptureSessionHandlers, requestMacMicrophoneAccess } from './capture/session-handlers.ts';
import {
  isActiveWorkerMainFrameSender,
  isExpectedUiOrigin,
  isWindowMainFrameSender,
  resolveUiBundleFile,
  UI_CSP,
} from './capture/ui-bundle.ts';
import {
  buildHomeViewState,
  MAX_HOME_UPCOMING_EVENTS,
  type HomeMacPermissions,
  type HomeUpcomingEvent,
} from './capture/ui/home-model.ts';
import type { QuickAddViewState } from './capture/ui/quick-add-ui.ts';
import type { SettingsViewState } from './capture/ui/settings-ui.ts';
import { listMeetingWindows, resolveHelperExePath } from './capture/windows.ts';
import { deviceNameFor } from './connect-url.ts';
import { loadUpdateConfig, parseLudyUrl } from './config.ts';
import { trayIconPng } from './icons.ts';
import { buildPrepMeetingUrl, createNotificationPoller, resolveNotificationUrl } from './notifications.ts';
import { DESKTOP_OAUTH_SCHEME, extractDesktopOauthUrlFromArgv, parseDesktopOauthCallbackUrl } from './oauth-callback.ts';
import {
  createDesktopPrefsController,
  createPrefsStore,
  DEFAULT_QUICK_ADD_ACCELERATOR,
  DEFAULT_RECORDING_BOOKMARK_ACCELERATOR,
  DEFAULT_RECORDING_NOTE_ACCELERATOR,
  DEFAULT_RECORDING_PAUSE_ACCELERATOR,
  formatAcceleratorLabel,
  resolveRecordingHotkeysPrefs,
} from './prefs.ts';
import { submitQuickAdd, type QuickAddInput } from './quick-add.ts';
import { fetchDesktopMeetingStatus, uploadDesktopMedia, type AgendaPrepItem } from './server-api.ts';
import { createLogger } from './redact.ts';
import { createShell } from './shell.ts';
import { createSmoke, smokeDirFor, type SmokeCommand } from './smoke.ts';
import { handleSquirrelStartup } from './squirrel.ts';
import { createSessionStore, type FileIO, type SecretBox, type SessionStore, type StoredSession } from './token-store.ts';
import { describeTray, type TrayIcon, type TrayItem } from './tray-model.ts';
import { extractEmbeddedPkcs7Der, verifyWindowsAuthenticodeFiles, verifyWindowsSignedManifest, verifyWindowsSignedPackage } from './authenticode.ts';
import { resolveMacAppBundlePath, verifyMacAppBundle, verifyMacSignedPackage } from './codesign.ts';
import { createPinnedFetch, isLiteralLoopbackHost } from './update-feed.ts';
import { createUpdater, type AutoUpdaterLike } from './updater.ts';
import {
  ensureWorkspaceWindow,
  getWorkspaceOrgSlug,
  getWorkspaceWindow,
  loadWorkspaceOauthCallback,
  navigateWorkspaceRoute,
  pushWorkspaceNotetakerState,
  setupWorkspaceHandlers,
  type WorkspaceNotetakerAction,
  type WorkspaceNotetakerBridge,
  type WorkspaceNotetakerState,
} from './workspace-window.ts';

const log = createLogger((line) => console.log(`[ludy-desktop] ${line}`));

// Register secure standard scheme before app.ready so ES modules and AudioWorklet run inside locked-down local UI windows.
protocol.registerSchemesAsPrivileged([
  { scheme: 'ludy-desktop', privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);

let pendingOauthDeepLink: string | null = null;
let activeHandleOauthDeepLink: ((rawUrl: string) => void) | null = null;

// Buffer macOS open-url events that arrive before app.whenReady() and config load complete (#14141).
app.on('open-url', (event, rawUrl) => {
  event.preventDefault();
  if (typeof rawUrl !== 'string' || rawUrl.length === 0 || rawUrl.length > 2048) return;
  if (!rawUrl.toLowerCase().startsWith(`${DESKTOP_OAUTH_SCHEME}:`)) return;
  if (activeHandleOauthDeepLink) {
    activeHandleOauthDeepLink(rawUrl);
  } else if (pendingOauthDeepLink === null && extractDesktopOauthUrlFromArgv([rawUrl]) !== null) {
    // Only keep the first valid callback deep link so a malformed URL cannot overwrite it.
    pendingOauthDeepLink = rawUrl;
  }
});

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

  const userData = app.getPath('userData');
  const configFile = await readFile(join(userData, 'config.json'), 'utf8').catch(() => null);
  const config = loadUpdateConfig({ env: process.env, configFile });

  function isAllowedDesktopNavigationOrigin(contents: Electron.WebContents, url: string): boolean {
    const workspaceWin = getWorkspaceWindow();
    const isWorkspace = workspaceWin && contents === workspaceWin.webContents;
    const allowedOrigin = config.ludyUrl;
    if (isWorkspace && allowedOrigin) return isExpectedUiOrigin(url, allowedOrigin);
    if (isWorkspace) return false;
    const ok = isExpectedUiOrigin(url, CAPTURE_UI_SPECS.origin);
    if (ok) return isExpectedUiOrigin(url, CAPTURE_UI_SPECS.origin);
    return false;
  }

  app.on('web-contents-created', (_event, contents) => {
    contents.on('will-navigate', (event, url) => {
      if (!isAllowedDesktopNavigationOrigin(contents, url)) event.preventDefault();
    });
    contents.on('will-redirect', (event, url) => {
      if (!isAllowedDesktopNavigationOrigin(contents, url)) event.preventDefault();
    });
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  });
  
  app.on('window-all-closed', () => undefined);
  app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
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
  let workerWindow: BrowserWindow | null = null;
  let systemFallbackArmed = false;

  const clearActiveWorker = (win: BrowserWindow, workerId: number): void => {
    if (activeWorkerWebContentsId === workerId) activeWorkerWebContentsId = null;
    if (workerWindow === win) workerWindow = null;
  };

  installCaptureSessionHandlers(session.defaultSession, CAPTURE_UI_SPECS.origin, {
    getActiveWorkerId: () => activeWorkerWebContentsId,
    consumeSystemFallbackArmed: () => {
      if (!systemFallbackArmed) return false;
      systemFallbackArmed = false;
      return true;
    },
  });
  
  let workspaceNotetakerBridgeRef: WorkspaceNotetakerBridge | null = null;
  setupWorkspaceHandlers(config, {
    getState: () =>
      workspaceNotetakerBridgeRef?.getState() ?? {
        phase: 'idle',
        elapsedMs: 0,
        pendingRecordings: 0,
        meetingsEnabled: false,
        reconnectNeeded: false,
        canRecord: false,
        desktopSignedIn: false,
        quickAddAvailable: false,
        retryingRecordings: false,
        orgMismatch: false,
      },
    runAction: (action) => workspaceNotetakerBridgeRef?.runAction(action) ?? false,
  });
  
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
  const smokeDir = smokeDirFor(process.env, config.ludyUrl, config.ludyApiUrl);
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
          if (/code object is not signed at all|Refused ad-hoc macOS code signature/i.test(reason)) {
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

  const rawSessionStore = createSessionStore({ file: sessionFile, box, io });
  const tokenIdsByToken = new Map<string, string>();
  const rememberSessionTokenId = (stored: StoredSession): void => {
    if (stored.token.length > 0 && stored.tokenId.length > 0) {
      tokenIdsByToken.set(stored.token, stored.tokenId);
      while (tokenIdsByToken.size > 5) {
        const oldest = tokenIdsByToken.keys().next().value;
        if (oldest === undefined) break;
        tokenIdsByToken.delete(oldest);
      }
    }
  };
  const tokenIdForToken = (token: string | undefined): string | null =>
    typeof token === 'string' && token.length > 0 ? (tokenIdsByToken.get(token) ?? null) : null;
  const sessionStore: SessionStore = {
    async load(ludyUrl, ludyApiUrl) {
      const loaded = await rawSessionStore.load(ludyUrl, ludyApiUrl);
      if (loaded) rememberSessionTokenId(loaded);
      return loaded;
    },
    save(session) {
      rememberSessionTokenId(session);
      return rawSessionStore.save(session);
    },
    clear() {
      tokenIdsByToken.clear();
      return rawSessionStore.clear();
    },
  };

  const desktop = createShell({
    config,
    store: sessionStore,
    updater,
    fetch: globalThis.fetch,
    openExternal: openExternalChecked,
    deviceName: deviceNameFor(hostname(), process.platform),
    log,
  });

  type ConsentOpenOptions = {
    preselectedEventId?: string | null;
    preselectedPid?: number | null;
    detectedMeetingLabel?: string | null;
  };
  let consentWindow: BrowserWindow | null = null;
  let openingConsent: Promise<void> | null = null;
  let pendingConsentOptions: ConsentOpenOptions | null = null;
  let pillWindow: BrowserWindow | null = null;
  let lastConsentView: ConsentWindowViewState | null = null;
  let lastPillView: PillViewState | null = null;
  let allowPillClose = false;

  const ensureConsentWindow = (options?: ConsentOpenOptions): Promise<void> => {
    if (openingConsent) {
      if (options?.preselectedEventId || options?.preselectedPid || options?.detectedMeetingLabel) {
        pendingConsentOptions = options;
      }
      return openingConsent;
    }
    const run = (async () => {
      const view = await controller.openConsent(options);
      lastConsentView = view;
      if (consentWindow && !consentWindow.isDestroyed()) {
        if (consentWindow.isMinimized()) consentWindow.restore();
        consentWindow.show();
        consentWindow.focus();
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
    const tracked = run.finally(() => {
      if (openingConsent === tracked) openingConsent = null;
      const queued = pendingConsentOptions;
      pendingConsentOptions = null;
      if (queued) void ensureConsentWindow(queued);
    });
    openingConsent = tracked;
    return tracked;
  };

  const ensurePillWindow = (state: PillViewState) => {
    lastPillView = state;
    const bounds = pillWindowBounds(screen.getPrimaryDisplay().workArea, state);
    if (pillWindow && !pillWindow.isDestroyed()) {
      pillWindow.setSize(bounds.width, bounds.height);
      pillWindow.webContents.send('desktop-capture:pill-update', state);
      return;
    }
    allowPillClose = false;
    pillWindow = new BrowserWindow({
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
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

  const isWorkerSender = (ev: IpcMainEvent): boolean =>
    isActiveWorkerMainFrameSender(ev, workerWindow, activeWorkerWebContentsId, CAPTURE_UI_SPECS.origin);

  const workerEndedListeners = new Set<(reason: 'device_lost' | 'unknown') => void>();

  const workerBridge: ElectronWorkerBridge = {
    async openWorkerWindow() {
      const win = new BrowserWindow({
        show: false,
        webPreferences: { preload: preloadPath, contextIsolation: true, nodeIntegration: false, sandbox: true },
      });
      const workerId = win.webContents.id;
      activeWorkerWebContentsId = workerId;
      workerWindow = win;
      win.on('closed', () => {
        clearActiveWorker(win, workerId);
      });
      win.webContents.on('render-process-gone', (_event, details) => {
        log(`capture worker render-process-gone (${details.reason})`);
        const wasActive = activeWorkerWebContentsId === workerId || workerWindow === win;
        clearActiveWorker(win, workerId);
        if (!win.isDestroyed()) win.destroy();
        if (wasActive) {
          for (const cb of Array.from(workerEndedListeners)) {
            cb('unknown');
          }
        }
      });
      try {
        await win.loadURL(`${CAPTURE_UI_SPECS.origin}/worker.html`);
      } catch (error) {
        clearActiveWorker(win, workerId);
        if (!win.isDestroyed()) win.destroy();
        throw error;
      }
      return {
        webContentsId: workerId,
        sendStart: (cfg) => {
          if (!win.isDestroyed()) win.webContents.send('desktop-capture:worker-start', cfg);
        },
        sendStop: () => {
          if (!win.isDestroyed()) win.webContents.send('desktop-capture:worker-stop');
        },
        sendPause: () => {
          if (!win.isDestroyed()) win.webContents.send('desktop-capture:worker-pause');
        },
        sendResume: () => {
          if (!win.isDestroyed()) win.webContents.send('desktop-capture:worker-resume');
        },
        sendPcm: (buf) => {
          if (!win.isDestroyed()) win.webContents.send('desktop-capture:worker-pcm', buf);
        },
        close: () => {
          clearActiveWorker(win, workerId);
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
        if (!isWorkerSender(ev)) return;
        cb(res);
      };
      ipcMain.on('desktop-capture:worker-ready', handler);
      return () => ipcMain.removeListener('desktop-capture:worker-ready', handler);
    },
    onWorkerStopped(cb) {
      const handler = (ev: IpcMainEvent) => {
        if (!isWorkerSender(ev)) return;
        cb();
      };
      ipcMain.on('desktop-capture:worker-stopped', handler);
      return () => ipcMain.removeListener('desktop-capture:worker-stopped', handler);
    },
    onWorkerChunk(cb) {
      const handler = (ev: IpcMainEvent, chunk: { kind: 'main' | 'live'; seq: number; bytes: ArrayBuffer; mimeType: string; offsetMs: number; durationMs: number }) => {
        if (!isWorkerSender(ev)) return;
        cb(chunk);
      };
      ipcMain.on('desktop-capture:worker-chunk', handler);
      return () => ipcMain.removeListener('desktop-capture:worker-chunk', handler);
    },
    onWorkerLevels(cb) {
      const handler = (ev: IpcMainEvent, levels: { loopbackRms: number; micRms: number }) => {
        if (!isWorkerSender(ev)) return;
        cb(levels);
      };
      ipcMain.on('desktop-capture:worker-levels', handler);
      return () => ipcMain.removeListener('desktop-capture:worker-levels', handler);
    },
    onWorkerEnded(cb) {
      workerEndedListeners.add(cb);
      const handler = (ev: IpcMainEvent, reason: 'device_lost' | 'unknown') => {
        if (!isWorkerSender(ev)) return;
        cb(reason);
      };
      ipcMain.on('desktop-capture:worker-ended', handler);
      return () => {
        workerEndedListeners.delete(cb);
        ipcMain.removeListener('desktop-capture:worker-ended', handler);
      };
    },
  };

  const captureModule = createDesktopCaptureModule({
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    bridge: workerBridge,
    ...(isDarwin ? { requestMicPermission: requestMacMicrophoneAccess } : {}),
    log,
  });

  const showSystemNotification = (title: string, body: string): void => {
    if (!Notification.isSupported()) return;
    new Notification({ title, body }).show();
  };

  const helperExe = resolveHelperExePath({ isPackaged: app.isPackaged, resourcesPath: process.resourcesPath });
  const recordingStore = createDiskRecordingStore(userData, box);
  const recentMeetingsStore = createRecentMeetingsStore({ file: join(userData, 'recent-meetings.bin'), box, io });
  const interactiveLaunch = smokeDir === null && !process.env.LUDY_DESKTOP_USER_DATA;
  let onMeetingUploadComplete: ((info: {
    meetingId: string;
    title: string;
    recordedAtMs: number;
    lengthSeconds: number;
    session: { ludyUrl: string; apiUrl?: string | undefined; token?: string | undefined; orgId?: string | null; userId?: string | null };
  }) => void) | null = null;
  let getConsentSummaryTemplate: ((session: CaptureSessionInfo | null) => Promise<BuiltInSummaryTemplate>) | null = null;
  let saveConsentSummaryTemplate: ((template: BuiltInSummaryTemplate, session: CaptureSessionInfo) => Promise<void>) | null = null;
  let syncRecordingHotkeysHook: ((retryFailed?: boolean) => void) | null = null;
  const controller = createCaptureController({
    capture: captureModule,
    recordingStore,
    fetch: globalThis.fetch,
    listWindows: () => listMeetingWindows({ exePath: helperExe }),
    getSession: () => desktop.currentSession(),
    getSummaryTemplate: (sess) => (getConsentSummaryTemplate ? getConsentSummaryTemplate(sess) : DEFAULT_SUMMARY_TEMPLATE),
    onSummaryTemplateUsed: (template, sess) => saveConsentSummaryTemplate?.(template, sess),
    platform: process.platform,
    onTrayState: (patch) => {
      if (patch.phase === 'recording') desktop.setNotice(null);
      desktop.setCaptureState(patch);
      if (patch.phase !== undefined) {
        syncRecordingHotkeysHook?.();
      }
    },
    onUploadComplete: (info) => {
      onMeetingUploadComplete?.(info);
    },
    onUploadFailed: ({ keptOnDisk }) => {
      const trayMsg = keptOnDisk
        ? 'Đã lưu tạm bản ghi trên máy để tải lại sau'
        : 'Không thể lưu bản ghi tạm do thiếu kho khóa hệ điều hành';
      desktop.setNotice(trayMsg);
      showSystemNotification(
        'Ludy Desktop',
        keptOnDisk
          ? 'Không tải được bản ghi lên máy chủ. Đã lưu tạm bản ghi trên máy để tải lại sau.'
          : 'Không tải được bản ghi lên máy chủ và không thể lưu bản ghi tạm do thiếu kho khóa hệ điều hành.',
      );
    },
    ui: {
      updateConsentState(state) {
        lastConsentView = state;
        if (consentWindow && !consentWindow.isDestroyed()) consentWindow.webContents.send('desktop-capture:consent-state', state);
      },
      showPill: ensurePillWindow,
      updatePill(state) {
        lastPillView = state;
        if (pillWindow && !pillWindow.isDestroyed()) {
          const bounds = pillWindowBounds(screen.getPrimaryDisplay().workArea, state);
          pillWindow.setSize(bounds.width, bounds.height);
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

  // The recordings an earlier run or a failed upload left on the disk (#5860): sent again as the account that made them, or deleted after seven days.
  const sweeper = createRecordingSweeper({
    store: recordingStore,
    getSession: () => desktop.currentSession(),
    upload: (sess, input) => uploadDesktopMedia(globalThis.fetch, sess.apiUrl ?? sess.ludyUrl, sess.token, input),
    isBusy: () => {
      const phase = controller.phase();
      return phase === 'preparing' || phase === 'recording' || phase === 'paused' || phase === 'uploading';
    },
    onPending: (count) => desktop.setCaptureState({ pendingRecordings: count }),
    onUnauthorized: () => void desktop.checkSessionNow(),
    log,
  });

  const isConsentSender = (ev: IpcMainInvokeEvent): boolean => isWindowMainFrameSender(ev, consentWindow, CAPTURE_UI_SPECS.origin);
  const isPillSender = (ev: IpcMainInvokeEvent): boolean => isWindowMainFrameSender(ev, pillWindow, CAPTURE_UI_SPECS.origin);

  ipcMain.handle('desktop-capture:consent-init', (ev) => (isConsentSender(ev) ? (lastConsentView ?? controller.openConsent()) : null));
  ipcMain.handle('desktop-capture:refresh-windows', (ev) => (isConsentSender(ev) ? controller.refreshWindows() : []));
  ipcMain.handle('desktop-capture:refresh-agenda', (ev) => (isConsentSender(ev) ? controller.refreshAgenda() : { events: [], suggestedId: null }));
  ipcMain.handle('desktop-capture:refresh-link-targets', (ev) => (isConsentSender(ev) ? controller.refreshLinkTargets() : { projects: [], parties: [] }));
  ipcMain.handle('desktop-capture:copy-notice', (ev, lang: RecordingNoticeLanguage) => {
    if (!isConsentSender(ev)) return;
    clipboard.writeText(noticeToCopy(lang === 'en' ? 'en' : 'vi').text);
  });
  ipcMain.handle('desktop-capture:start', (ev, draft: CaptureDraft) => {
    if (!isConsentSender(ev)) return { ok: false, error: 'INVALID_SENDER' };
    if (draft === null || typeof draft !== 'object' || Array.isArray(draft)) {
      return controller.reportConsentError('Dữ liệu bắt đầu ghi âm không hợp lệ.');
    }
    if (draft.targetPid !== undefined && (!Number.isInteger(draft.targetPid) || draft.targetPid < 1 || draft.targetPid > 0x7fffffff)) {
      return controller.reportConsentError('Mã tiến trình ứng dụng không hợp lệ.');
    }
    if (draft.language !== undefined && !isMeetingLanguage(draft.language)) {
      return controller.reportConsentError('Ngôn ngữ cuộc họp không hợp lệ.');
    }
    if (draft.visibility !== undefined && !isMeetingVisibility(draft.visibility)) {
      return controller.reportConsentError('Quyền xem cuộc họp không hợp lệ.');
    }
    return controller.startCapture({
      ...draft,
      language: normalizeMeetingLanguage(draft.language),
      visibility: normalizeMeetingVisibility(draft.visibility),
    });
  });
  ipcMain.handle('desktop-capture:cancel', (ev) => {
    if (!isConsentSender(ev)) return;
    controller.cancelConsent();
  });
  ipcMain.handle('desktop-capture:pill-init', (ev) => (isPillSender(ev) ? lastPillView : null));
  ipcMain.handle('desktop-capture:pause', (ev) => (isPillSender(ev) ? controller.pauseCapture() : { ok: false }));
  ipcMain.handle('desktop-capture:resume', (ev) => (isPillSender(ev) ? controller.resumeCapture() : { ok: false }));
  ipcMain.handle('desktop-capture:stop', (ev) => (isPillSender(ev) ? controller.stopCapture('user') : undefined));
  ipcMain.handle('desktop-capture:pill-detach-event', (ev) => (isPillSender(ev) ? controller.detachEvent() : { ok: false }));
  ipcMain.handle('desktop-capture:pill-bookmark', (ev) => (isPillSender(ev) ? controller.appendBookmark() : { ok: false }));
  ipcMain.handle('desktop-capture:pill-quick-note', (ev, text: unknown, elapsedSeconds?: unknown) =>
    isPillSender(ev)
      ? controller.appendQuickNote(
          typeof text === 'string' ? text : '',
          typeof elapsedSeconds === 'number' && Number.isFinite(elapsedSeconds) ? elapsedSeconds : undefined,
        )
      : { ok: false },
  );
  ipcMain.handle('desktop-capture:pill-set-expanded', (ev, expanded: unknown) =>
    isPillSender(ev) ? controller.setPillNotesExpanded(expanded === true) : { ok: false, expanded: false },
  );
  ipcMain.handle('desktop-capture:open-mac-audio-settings', (ev) => {
    if (!isDarwin || (!isConsentSender(ev) && !isPillSender(ev))) return;
    void shell
      .openExternal(MAC_AUDIO_CAPTURE_SETTINGS_URL)
      .catch((error: unknown) => log(`open macOS audio capture settings failed: ${error instanceof Error ? error.message : String(error)}`));
  });

  const prefsStore = createPrefsStore({ file: join(userData, 'prefs.json'), io });
  let registeredAccelerator: string | null = null;
  let shortcutError: string | null = null;
  let recordingHotkeyError: string | null = null;
  let retryingRecordingHotkeys = false;
  let quickAddWindow: BrowserWindow | null = null;
  let settingsWindow: BrowserWindow | null = null;
  let openingQuickAdd: Promise<void> | null = null;
  let openingSettings: Promise<void> | null = null;
  let lastDesktopTrayJson = '';
  let lastQuickAddStateJson = '';
  let lastSettingsStateJson = '';

  const focusPillQuickNote = (): void => {
    if (!pillWindow || pillWindow.isDestroyed()) return;
    if (pillWindow.isMinimized()) pillWindow.restore();
    pillWindow.show();
    pillWindow.focus();
    if (pillWindow.webContents.isLoading()) {
      pillWindow.webContents.once('did-finish-load', () => {
        if (pillWindow && !pillWindow.isDestroyed() && (controller.phase() === 'recording' || controller.phase() === 'paused')) {
          pillWindow.webContents.send('desktop-capture:pill-focus-note');
        }
      });
      return;
    }
    pillWindow.webContents.send('desktop-capture:pill-focus-note');
  };

  const recordingHotkeys = createRecordingHotkeysManager({
    shortcut: globalShortcut,
    platform: process.platform,
    log,
    handlers: {
      async onBookmark() {
        const activePhase = controller.phase();
        if (activePhase !== 'recording' && activePhase !== 'paused') return;
        await controller.appendBookmark();
      },
      onQuickNoteFocus() {
        const activePhase = controller.phase();
        if (activePhase !== 'recording' && activePhase !== 'paused') return;
        const expanded = controller.setPillNotesExpanded(true);
        if (!expanded.ok) return;
        focusPillQuickNote();
      },
      async onTogglePause() {
        const activePhase = controller.phase();
        if (activePhase === 'recording') {
          await controller.pauseCapture();
        } else if (activePhase === 'paused') {
          await controller.resumeCapture();
        }
      },
    },
  });

  const prefsController = createDesktopPrefsController<SettingsViewState>({
    store: prefsStore,
    applyCapabilities: () => syncDesktopCapabilities(),
    buildState: () => buildSettingsViewState(),
    onSignedOut: () => {
      controller.cancelConsent();
      if (quickAddWindow && !quickAddWindow.isDestroyed()) quickAddWindow.close();
      recordingHotkeys.unregisterAll();
    },
  });
  getConsentSummaryTemplate = (sess) => prefsController.getSummaryTemplate(sess);
  saveConsentSummaryTemplate = async (template, sess) => {
    const activeSess = desktop.currentSession();
    const target =
      activeSess &&
      activeSess.ludyUrl === sess.ludyUrl &&
      (activeSess.orgId ?? null) === (sess.orgId ?? null) &&
      (activeSess.userId ?? null) === (sess.userId ?? null)
        ? activeSess
        : sess;
    await prefsController.saveSummaryTemplate(template, target);
  };

  const buildQuickAddViewState = (): QuickAddViewState => {
    const sess = desktop.currentSession();
    const prefs = prefsController.current();
    return {
      orgSlug: sess?.orgSlug ?? null,
      notesEnabled: Boolean(sess?.notesEnabled),
      acceleratorLabel: formatAcceleratorLabel(prefs.quickAddAccelerator, process.platform),
    };
  };

  const buildSettingsViewState = (): SettingsViewState => {
    const sess = desktop.currentSession();
    const prefs = prefsController.current();
    const resolvedHotkeys = resolveRecordingHotkeysPrefs(prefs);
    const activePhase = controller.phase();
    const serverHost = (() => {
      const rawUrl = sess?.ludyUrl ?? config.ludyUrl;
      if (!rawUrl) return null;
      try {
        return new URL(rawUrl).host;
      } catch {
        return null;
      }
    })();
    return {
      orgSlug: sess?.orgSlug ?? null,
      serverHost,
      notificationsAvailable: Boolean(sess?.notificationsEnabled),
      notesAvailable: Boolean(sess?.notesEnabled),
      reconnectNeeded: Boolean(sess?.d3ReconnectNeeded),
      notificationsEnabled: prefs.notificationsEnabled,
      quickAddEnabled: prefs.quickAddEnabled,
      quickAddAccelerator: prefs.quickAddAccelerator,
      defaultAccelerator: DEFAULT_QUICK_ADD_ACCELERATOR,
      recordingHotkeysEnabled: resolvedHotkeys.enabled,
      recordingBookmarkAccelerator: resolvedHotkeys.accelerators.bookmark,
      recordingNoteAccelerator: resolvedHotkeys.accelerators.note,
      recordingPauseAccelerator: resolvedHotkeys.accelerators.pause,
      defaultRecordingBookmarkAccelerator: DEFAULT_RECORDING_BOOKMARK_ACCELERATOR,
      defaultRecordingNoteAccelerator: DEFAULT_RECORDING_NOTE_ACCELERATOR,
      defaultRecordingPauseAccelerator: DEFAULT_RECORDING_PAUSE_ACCELERATOR,
      recordingHotkeyError,
      recordingCaptureActive: activePhase === 'recording' || activePhase === 'paused',
      platform: process.platform,
      shortcutError,
    };
  };

  const pushQuickAddWindowState = (force = false): void => {
    if (!quickAddWindow || quickAddWindow.isDestroyed()) return;
    const view = buildQuickAddViewState();
    const json = JSON.stringify(view);
    if (!force && json === lastQuickAddStateJson) return;
    lastQuickAddStateJson = json;
    quickAddWindow.webContents.send('desktop:quick-add-state', view);
  };

  const pushSettingsWindowState = (force = false): void => {
    if (!settingsWindow || settingsWindow.isDestroyed()) return;
    const view = buildSettingsViewState();
    const json = JSON.stringify(view);
    if (!force && json === lastSettingsStateJson) return;
    lastSettingsStateJson = json;
    settingsWindow.webContents.send('desktop:settings-state', view);
  };

  const pushD3WindowStates = (): void => {
    pushQuickAddWindowState();
    pushSettingsWindowState();
  };

  const ensureQuickAddWindow = (): Promise<void> => {
    if (openingQuickAdd) return openingQuickAdd;
    const run = (async () => {
      if (quickAddWindow && !quickAddWindow.isDestroyed()) {
        quickAddWindow.show();
        quickAddWindow.focus();
        pushQuickAddWindowState(true);
        return;
      }
      const win = new BrowserWindow({
        width: 460,
        height: 560,
        minHeight: 460,
        resizable: true,
        minimizable: false,
        maximizable: false,
        autoHideMenuBar: true,
        title: 'Lưu nhanh - Ludy Desktop',
        webPreferences: { preload: preloadPath, contextIsolation: true, nodeIntegration: false, sandbox: true },
      });
      quickAddWindow = win;
      lastQuickAddStateJson = '';
      win.on('closed', () => {
        if (quickAddWindow === win) {
          quickAddWindow = null;
          lastQuickAddStateJson = '';
        }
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
        pushSettingsWindowState(true);
        return;
      }
      const win = new BrowserWindow({
        width: 480,
        height: 650,
        minHeight: 520,
        resizable: true,
        minimizable: false,
        maximizable: false,
        autoHideMenuBar: true,
        title: 'Cài đặt - Ludy Desktop',
        webPreferences: { preload: preloadPath, contextIsolation: true, nodeIntegration: false, sandbox: true },
      });
      settingsWindow = win;
      lastSettingsStateJson = '';
      win.on('closed', () => {
        if (settingsWindow === win) {
          settingsWindow = null;
          lastSettingsStateJson = '';
        }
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
    isOptedIn: () => prefsController.activeKey() !== null && prefsController.current().notificationsEnabled,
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
    openExternal: async (url) => {
      if (getWorkspaceWindow() !== null && navigateWorkspaceRoute(url)) {
        return;
      }
      await openExternalChecked(url);
    },
    onUnauthorized: async () => {
      await desktop.checkSessionNow();
    },
    log,
  });

  const syncRecordingHotkeys = (retryFailed = false): void => {
    const sess = desktop.currentSession();
    const prefs = prefsController.current();
    const resolvedHotkeys = resolveRecordingHotkeysPrefs(prefs);
    const status = recordingHotkeys.sync({
      signedIn: sess !== null,
      phase: controller.phase(),
      config: {
        enabled: resolvedHotkeys.enabled,
        bookmark: resolvedHotkeys.accelerators.bookmark,
        note: resolvedHotkeys.accelerators.note,
        pause: resolvedHotkeys.accelerators.pause,
      },
      quickAddAccelerator: prefs.quickAddAccelerator,
      retryFailed,
    });
    const nextError = formatRecordingHotkeysError(status.failures, process.platform);
    if (nextError !== recordingHotkeyError) {
      recordingHotkeyError = nextError;
      pushSettingsWindowState();
    }
  };
  syncRecordingHotkeysHook = syncRecordingHotkeys;

  const syncDesktopCapabilities = (): { shortcutError: string | null } => {
    const sess = desktop.currentSession();
    const prefs = prefsController.current();
    const wantShortcut = Boolean(sess && sess.notesEnabled && prefs.quickAddEnabled);

    // Release disabled or changed Quick Add shortcut before syncing recording hotkeys so swaps never self-collide.
    if (!wantShortcut) {
      unregisterQuickAddShortcut();
      shortcutError = null;
    } else if (registeredAccelerator !== prefs.quickAddAccelerator) {
      unregisterQuickAddShortcut();
    }

    const shouldRetryHotkeys = retryingRecordingHotkeys;
    retryingRecordingHotkeys = false;
    syncRecordingHotkeys(shouldRetryHotkeys);

    if (wantShortcut && registeredAccelerator !== prefs.quickAddAccelerator) {
      let ok = false;
      try {
        ok = globalShortcut.register(prefs.quickAddAccelerator, () => {
          void ensureQuickAddWindow();
        });
      } catch {
        ok = false;
      }
      if (ok) {
        registeredAccelerator = prefs.quickAddAccelerator;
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
          notificationsEnabled: prefs.notificationsEnabled,
          quickAddAvailable: sess.notesEnabled,
          quickAddEnabled: prefs.quickAddEnabled,
          quickAddAccelerator: prefs.quickAddAccelerator,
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
    return { shortcutError };
  };

  const syncAuthPrefs = (): void => {
    void prefsController.syncSession(desktop.currentSession());
  };

  let lastSpec = describeTray(desktop.model());
  let homeUpcomingEvents: HomeUpcomingEvent[] = [];
  let homeAgendaPrep: AgendaPrepItem[] = [];
  let homeAgendaSessionKey: string | null = null;
  let homeAgendaRefreshSeq = 0;
  let refreshingHomeAgenda: { key: string; promise: Promise<HomeUpcomingEvent[]> } | null = null;
  let homeRecentMeetings: RecentMeetingItem[] = [];
  let homeRecentSessionKey: string | null = null;
  let homeRecentLoadSeq = 0;
  let homeRecentRefreshing = false;
  let cachedMacPermissions: HomeMacPermissions | null = null;
  let detectedMeetingCandidate: DetectedMeetingCandidate | null = null;
  let detectedMeetingSessionKey: string | null = null;

  const homeSessionKeyOf = (): string | null => {
    const sess = desktop.currentSession();
    return sess && sess.agendaEnabled
      ? `${sess.ludyUrl}|${sess.apiUrl ?? sess.ludyUrl}|${sess.orgId ?? ''}|${sess.userId ?? ''}`
      : null;
  };

  const recentSessionKeyOf = (): string | null => {
    const sess = desktop.currentSession();
    return sess ? recentMeetingsKeyFor(sess) : null;
  };

  const readHomeMacPermissions = (): HomeMacPermissions | null => {
    if (!isDarwin) return null;
    let rawMic = 'unknown';
    try {
      rawMic = systemPreferences.getMediaAccessStatus('microphone');
    } catch {
      rawMic = 'unknown';
    }
    return {
      microphone: normalizeMacMicAccessStatus(rawMic),
      coreAudioSupported: isMacOsCoreAudioSupported(release()),
      helperInstalled: resolveMacHelperPath({ isPackaged: app.isPackaged, resourcesPath: process.resourcesPath }) !== null,
    };
  };

  const refreshHomeMacPermissions = (): HomeMacPermissions | null => {
    cachedMacPermissions = readHomeMacPermissions();
    return cachedMacPermissions;
  };

  const buildCurrentHomeViewState = (spec = lastSpec) => {
    const agendaEnabled = homeSessionKeyOf() !== null;
    const macPermissions = isDarwin ? (cachedMacPermissions ?? refreshHomeMacPermissions()) : null;
    const hasRecentSession = recentSessionKeyOf() !== null;
    const recentMeetings = hasRecentSession ? homeRecentMeetings : [];
    const recentRefreshing = hasRecentSession ? homeRecentRefreshing : false;
    const detectedMeeting =
      detectedMeetingCandidate !== null &&
      controller.phase() === 'idle' &&
      Boolean(desktop.currentSession()?.meetingsEnabled)
        ? {
            key: detectedMeetingCandidate.key,
            pid: detectedMeetingCandidate.pid,
            appName: detectedMeetingCandidate.appName,
            label: detectedMeetingCandidate.label,
            activeCall: detectedMeetingCandidate.callState === 'active-call',
          }
        : null;
    return buildHomeViewState(spec, {
      agendaEnabled,
      upcomingEvents: agendaEnabled ? homeUpcomingEvents : [],
      agendaPrep: agendaEnabled ? homeAgendaPrep : [],
      recentMeetings,
      recentRefreshing,
      macPermissions,
      ...(detectedMeeting ? { detectedMeeting } : {}),
      ...(agendaEnabled && homeUpcomingEvents.length > 0 ? { nowMs: Date.now() } : {}),
    });
  };

  const pushHomeState = (): void => {
    
  };

  const isHomeWindowVisible = (): boolean => {
    const win = getWorkspaceWindow();
    return win ? win.isVisible() && !win.isMinimized() : false;
  };

  const recentMeetingsRefresher = createRecentMeetingsRefresher({
    store: recentMeetingsStore,
    getSession: () => {
      const sess = desktop.currentSession();
      const key = sess ? recentMeetingsKeyFor(sess) : null;
      if (!sess || !key) return null;
      return {
        key,
        apiUrl: sess.apiUrl ?? sess.ludyUrl,
        token: sess.token,
        tokenId: tokenIdForToken(sess.token),
        meetingsEnabled: sess.meetingsEnabled,
      };
    },
    isHomeVisible: isHomeWindowVisible,
    fetchStatus: (apiUrl, token, meetingId, signal) =>
      fetchDesktopMeetingStatus(globalThis.fetch, apiUrl, token, meetingId, { signal }),
    onUpdate: (key, items, refreshing) => {
      if (recentSessionKeyOf() !== key) return;
      homeRecentSessionKey = key;
      homeRecentMeetings = items;
      homeRecentRefreshing = refreshing;
      pushHomeState();
    },
    onUnauthorized: () => {
      void desktop.checkSessionNow();
    },
    log,
  });

  const syncHomeRecentMeetings = (): void => {
    const key = recentSessionKeyOf();
    if (key === null) {
      if (homeRecentSessionKey !== null || homeRecentMeetings.length > 0) homeRecentLoadSeq += 1;
      homeRecentMeetings = [];
      homeRecentSessionKey = null;
      homeRecentRefreshing = false;
      recentMeetingsRefresher.syncSession();
      return;
    }
    if (key === homeRecentSessionKey) {
      const { becameActive, tokenChanged } = recentMeetingsRefresher.syncSession();
      homeRecentRefreshing = recentMeetingsRefresher.isRefreshing();
      // Fires when meetingsEnabled activates or tokenId rotates on the already-selected account.
      if ((becameActive || tokenChanged) && homeRecentMeetings.length > 0 && isHomeWindowVisible()) {
        void recentMeetingsRefresher.onHomeOpened();
      }
      return;
    }
    const seq = ++homeRecentLoadSeq;
    homeRecentMeetings = [];
    homeRecentSessionKey = key;
    homeRecentRefreshing = false;
    recentMeetingsRefresher.syncSession();
    void recentMeetingsStore
      .list(key)
      .then((items) => {
        if (seq !== homeRecentLoadSeq || recentSessionKeyOf() !== key) return;
        homeRecentMeetings = items;
        pushHomeState();
        if (items.length > 0 && isHomeWindowVisible()) {
          void recentMeetingsRefresher.onHomeOpened();
        }
      })
      .catch(() => undefined);
  };

  onMeetingUploadComplete = (info) => {
    const key = recentMeetingsKeyFor(info.session);
    if (!key) return;
    const tokenId = tokenIdForToken(info.session.token);
    void recentMeetingsStore
      .record(key, {
        meetingId: info.meetingId,
        title: info.title,
        recordedAtMs: info.recordedAtMs,
        lengthSeconds: info.lengthSeconds,
        status: 'uploaded',
        ...(tokenId ? { tokenId } : {}),
      })
      .then((items) => {
        if (recentSessionKeyOf() !== key) return;
        homeRecentSessionKey = key;
        homeRecentMeetings = items;
        pushHomeState();
        recentMeetingsRefresher.onMeetingRecorded(key, info.meetingId);
      })
      .catch((error: unknown) => log(`recent meetings record failed: ${error instanceof Error ? error.message : String(error)}`));
  };

  const refreshHomeAgenda = async (): Promise<HomeUpcomingEvent[]> => {
    const key = homeSessionKeyOf();
    if (!key) {
      homeAgendaRefreshSeq += 1;
      homeUpcomingEvents = [];
      homeAgendaPrep = [];
      homeAgendaSessionKey = null;
      pushHomeState();
      return [];
    }
    if (refreshingHomeAgenda !== null && refreshingHomeAgenda.key === key) {
      return refreshingHomeAgenda.promise;
    }
    const seq = ++homeAgendaRefreshSeq;
    const run = (async (): Promise<HomeUpcomingEvent[]> => {
      const res = await controller.refreshAgenda();
      if (seq !== homeAgendaRefreshSeq || homeSessionKeyOf() !== key) {
        return [];
      }
      homeUpcomingEvents = res.events.slice(0, MAX_HOME_UPCOMING_EVENTS);
      homeAgendaPrep = homeAgendaPrep.filter((item) => homeUpcomingEvents.some((ev) => ev.id.toLowerCase() === item.agendaId));
      homeAgendaSessionKey = key;
      pushHomeState();
      return homeUpcomingEvents;
    })();
    const tracked = run.finally(() => {
      if (refreshingHomeAgenda?.promise === tracked) refreshingHomeAgenda = null;
    });
    refreshingHomeAgenda = { key, promise: tracked };
    return tracked;
  };

  const meetingReminderPoller = createMeetingReminderPoller({
    isEnabled: () => interactiveLaunch,
    getSession: () => desktop.currentSession(),
    isBusy: () => controller.phase() !== 'idle',
    fetchEvents: () => refreshHomeAgenda(),
    onReminder: (event) => {
      if (!Notification.isSupported()) return;
      const reminderSessionKey = homeSessionKeyOf();
      if (reminderSessionKey === null) return;
      // Content-free OS notification (ADR-0059 parity: never leak meeting titles onto lock screen / screen share).
      const osNote = new Notification({
        title: 'Ludy Desktop',
        body: 'Bạn có cuộc họp sắp bắt đầu trong vài phút. Bấm để mở cửa sổ xác nhận ghi âm.',
      });
      osNote.on('click', () => {
        if (homeSessionKeyOf() !== reminderSessionKey) return;
        const canRecord = lastSpec.items.some((item) => item.kind === 'action' && item.id === 'record' && item.enabled);
        if (!canRecord) return;
        void ensureConsentWindow({ preselectedEventId: event.id });
      });
      osNote.show();
    },
    log,
  });


  const showPrimaryWindow = (): Promise<void> => {
    for (const active of [getWorkspaceWindow(), consentWindow, settingsWindow, quickAddWindow]) {
      if (active && !active.isDestroyed()) {
        if (active.isMinimized()) active.restore();
        active.show();
        active.focus();
        return Promise.resolve();
      }
    }
    return ensureWorkspaceWindow(config);
  };

  const isQuickAddSender = (ev: IpcMainInvokeEvent): boolean => isWindowMainFrameSender(ev, quickAddWindow, CAPTURE_UI_SPECS.origin);
  const isSettingsSender = (ev: IpcMainInvokeEvent): boolean => isWindowMainFrameSender(ev, settingsWindow, CAPTURE_UI_SPECS.origin);
  const isHomeSender = (ev: IpcMainInvokeEvent): boolean => {
    if (!config.ludyUrl) return false;
    const allowedOrigin = new URL(config.ludyUrl).origin;
    return isWindowMainFrameSender(ev, getWorkspaceWindow(), allowedOrigin);
  };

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
    retryingRecordingHotkeys = true;
    try {
      return await prefsController.saveSettings(patch, desktop.currentSession());
    } finally {
      retryingRecordingHotkeys = false;
    }
  });
  ipcMain.handle('desktop:settings-open-web-notifications', (ev) => {
    if (!isSettingsSender(ev)) return;
    const sess = desktop.currentSession();
    if (!sess) return;
    const url = resolveNotificationUrl(sess.ludyUrl, `/${encodeURIComponent(sess.orgSlug)}/settings/notifications`);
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

  let refreshTrayMenu: (() => void) | null = null;
  const activeMeetingDetector = createActiveMeetingDetector({
    listWindows: async () => {
      if (isDarwin) {
        const res = await listMacMeetingAppsWithSignals();
        return { windows: res.apps, activeCallClients: res.activeCallClients };
      }
      return await listMeetingWindows({ exePath: helperExe });
    },
    isIdle: () => Boolean(desktop.currentSession()?.meetingsEnabled && controller.phase() === 'idle'),
    platform: process.platform,
    intervalMs: 10_000,
    cooldownMs: 30 * 60_000,
    onChange: (state) => {
      detectedMeetingCandidate = state.candidate;
      if (controller.phase() === 'idle') {
        desktop.setCaptureState({ detectedApp: state.candidate?.appName ?? null });
      }
      refreshTrayMenu?.();
      pushHomeState();
    },
    log,
  });

  powerMonitor.on('suspend', () => {
    notificationPoller.suspend();
    meetingReminderPoller.suspend();
    recentMeetingsRefresher.suspend();
    activeMeetingDetector.suspend();
    if (homeRecentRefreshing) {
      homeRecentRefreshing = false;
      pushHomeState();
    }
  });
  powerMonitor.on('resume', () => {
    notificationPoller.resume();
    meetingReminderPoller.resume();
    recentMeetingsRefresher.resume();
    activeMeetingDetector.resume();
  });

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
  const confirmDeleteRecordings = async (): Promise<void> => {
    const answer = await dialog.showMessageBox({
      type: 'warning',
      buttons: ['Xóa', 'Hủy'],
      defaultId: 1,
      cancelId: 1,
      title: 'Ludy Desktop',
      message: 'Xóa các bản ghi chưa tải lên?',
      detail: 'Các bản ghi này sẽ bị xóa khỏi máy này và không thể khôi phục.',
    });
    if (answer.response === 0) {
      const res = await sweeper.deleteAll();
      if (res.deleted > 0) desktop.setNotice(null);
    }
  };
  const retryPendingRecordings = async (): Promise<void> => {
    desktop.setNotice(null);
    desktop.setCaptureState({ retryingRecordings: true });
    try {
      const result = await sweeper.run();
      if (result.skipped) return;
      const sess = desktop.currentSession();
      if (result.pending > 0 && sess) {
        const entries = await recordingStore.list().catch(() => []);
        const otherAccountCount = entries.filter((e) => e.meta !== null && !sameAccount(e.meta, sess)).length;
        if (otherAccountCount > 0 && otherAccountCount === result.pending) {
          const msg = 'Các bản ghi chưa tải lên thuộc tài khoản khác nên không thể tải lại bằng tài khoản hiện tại';
          desktop.setNotice(msg);
          showSystemNotification('Ludy Desktop', msg);
          return;
        }
        const msg =
          result.uploaded > 0
            ? `Đã tải lên ${result.uploaded} bản ghi, còn ${result.pending} bản ghi chưa tải được`
            : `Chưa tải lại được ${result.pending} bản ghi lên máy chủ`;
        desktop.setNotice(msg);
        showSystemNotification('Ludy Desktop', msg);
        return;
      }
      if (result.uploaded > 0) {
        const msg = `Đã tải lên lại ${result.uploaded} bản ghi thành công`;
        desktop.setNotice(msg);
        showSystemNotification('Ludy Desktop', msg);
      } else if (result.deleted > 0) {
        const msg = `Đã dọn ${result.deleted} bản ghi hết hạn hoặc không còn hợp lệ`;
        desktop.setNotice(msg);
        showSystemNotification('Ludy Desktop', msg);
      }
    } catch (error: unknown) {
      log(`retry recordings failed: ${error instanceof Error ? error.name : 'error'}`);
      const msg = 'Không thể tải lại bản ghi lúc này, hãy thử lại sau';
      desktop.setNotice(msg);
      showSystemNotification('Ludy Desktop', msg);
    } finally {
      desktop.setCaptureState({ retryingRecordings: false });
    }
  };
  const actions: Record<Extract<TrayItem, { kind: 'action' }>['id'], () => void> = {
    open: () => void ensureWorkspaceWindow(config),
    'sign-in': () => void desktop.signIn(),
    'cancel-sign-in': () => desktop.cancelSignIn(),
    'sign-out': () => void desktop.signOut(),
    record: () =>
      void ensureConsentWindow(
        detectedMeetingCandidate
          ? {
              preselectedPid: detectedMeetingCandidate.pid,
              detectedMeetingLabel: detectedMeetingCandidate.label,
            }
          : undefined,
      ),
    'pause-record': () => void controller.pauseCapture(),
    'resume-record': () => void controller.resumeCapture(),
    'stop-record': () => void controller.stopCapture('user'),
    'reconnect-capture': () => void desktop.reconnectForCapture(),
    'retry-recordings': () => void retryPendingRecordings(),
    'delete-recordings': () => void confirmDeleteRecordings().catch((error: unknown) => log(`delete recordings failed: ${error instanceof Error ? error.name : 'error'}`)),
    'quick-add': () => void ensureQuickAddWindow(),
    settings: () => void ensureSettingsWindow(),
    'reconnect-d3': () => void desktop.reconnectForCapture(),
    restart: () => void desktop.restartForUpdate(),
    quit: () => app.quit(),
  };
  let pushNotetakerStateHook: (() => void) | null = null;
  const render = (): void => {
    const spec = describeTray(desktop.model());
    lastSpec = spec;
    tray.setImage(iconFor(spec.icon));
    tray.setToolTip(spec.tooltip);
    const template: MenuItemConstructorOptions[] = [];
    const activeCandidate =
      detectedMeetingCandidate !== null &&
      controller.phase() === 'idle' &&
      Boolean(desktop.currentSession()?.meetingsEnabled)
        ? detectedMeetingCandidate
        : null;
    for (const item of spec.items) {
      if (item.kind === 'separator') {
        template.push({ type: 'separator' });
      } else if (item.kind === 'status') {
        template.push({ label: item.label, enabled: false });
      } else {
        template.push({ label: item.label, enabled: item.enabled, click: actions[item.id] });
        if (item.id === 'record' && item.enabled && activeCandidate !== null) {
          const snoozeKey = activeCandidate.key;
          template.push({
            label: `Nhắc lại sau 30 phút (${activeCandidate.appName})`,
            enabled: true,
            click: () => {
              activeMeetingDetector.snooze(snoozeKey);
              render();
            },
          });
        }
      }
    }
    tray.setContextMenu(Menu.buildFromTemplate(template));
    const currentAgendaKey = homeSessionKeyOf();
    if (currentAgendaKey === null) {
      if (homeAgendaSessionKey !== null || homeUpcomingEvents.length > 0) homeAgendaRefreshSeq += 1;
      homeUpcomingEvents = [];
      homeAgendaPrep = [];
      homeAgendaSessionKey = null;
    } else if (currentAgendaKey !== homeAgendaSessionKey) {
      homeAgendaRefreshSeq += 1;
      homeUpcomingEvents = [];
      homeAgendaPrep = [];
      homeAgendaSessionKey = currentAgendaKey;
      
    }
    syncHomeRecentMeetings();
    const currentCaptureKey = (() => {
      const sess = desktop.currentSession();
      return sess && sess.meetingsEnabled
        ? `${sess.ludyUrl}|${sess.apiUrl ?? sess.ludyUrl}|${sess.orgId ?? ''}|${sess.userId ?? ''}`
        : null;
    })();
    if (currentCaptureKey !== detectedMeetingSessionKey) {
      detectedMeetingSessionKey = currentCaptureKey;
      detectedMeetingCandidate = null;
      activeMeetingDetector.resetForSessionChange();
    }
    meetingReminderPoller.refreshConfig();
    pushHomeState();
    pushNotetakerStateHook?.();
  };
  const isWorkspaceOrgMismatched = (): boolean => {
    const sess = desktop.currentSession();
    const workspaceSlug = getWorkspaceOrgSlug();
    if (!sess || !workspaceSlug) return false;
    return workspaceSlug.toLowerCase() !== sess.orgSlug.toLowerCase();
  };
  const buildWorkspaceNotetakerState = (): WorkspaceNotetakerState => {
    const model = desktop.model();
    const signedIn = model.auth.kind === 'signed-in';
    const capture = model.capture;
    if (!signedIn) {
      return {
        phase: 'idle',
        elapsedMs: 0,
        pendingRecordings: 0,
        meetingsEnabled: false,
        reconnectNeeded: false,
        canRecord: false,
        desktopSignedIn: false,
        quickAddAvailable: false,
        retryingRecordings: false,
        orgMismatch: false,
      };
    }
    const orgMismatch = isWorkspaceOrgMismatched();
    if (orgMismatch) {
      return {
        phase: 'idle',
        elapsedMs: 0,
        pendingRecordings: 0,
        meetingsEnabled: false,
        reconnectNeeded: false,
        canRecord: false,
        desktopSignedIn: true,
        quickAddAvailable: false,
        retryingRecordings: false,
        orgMismatch: true,
      };
    }
    const phase = controller.phase();
    const elapsedMs = phase === 'recording' || phase === 'paused' ? (capture?.elapsedMs ?? 0) : 0;
    const canRecord = lastSpec.items.some((item) => item.kind === 'action' && item.id === 'record' && item.enabled);
    const quickAddAvailable = lastSpec.items.some(
      (item) => item.kind === 'action' && item.id === 'quick-add' && item.enabled,
    );
    return {
      phase,
      elapsedMs,
      pendingRecordings: capture?.pendingRecordings ?? 0,
      meetingsEnabled: Boolean(capture?.enabled),
      reconnectNeeded: Boolean(capture?.reconnectNeeded),
      canRecord,
      desktopSignedIn: true,
      quickAddAvailable,
      retryingRecordings: Boolean(capture?.retryingRecordings),
      orgMismatch: false,
    };
  };
  const isTrayActionEnabled = (id: Extract<TrayItem, { kind: 'action' }>['id']): boolean =>
    lastSpec.items.some((item) => item.kind === 'action' && item.id === id && item.enabled);
  const runWorkspaceNotetakerAction = async (action: WorkspaceNotetakerAction): Promise<boolean> => {
    const signedIn = desktop.model().auth.kind === 'signed-in';
    if (!signedIn) return false;
    // Allow opening local Desktop Settings even on org mismatch so the user can inspect/reconnect accounts.
    if (action !== 'openSettings' && isWorkspaceOrgMismatched()) return false;
    switch (action) {
      case 'openRecordConsent': {
        const phase = controller.phase();
        // Allow refocusing an already-open non-modal consent window even if it sits behind Workspace.
        if (phase === 'consent') {
          await ensureConsentWindow();
          return true;
        }
        if (phase !== 'idle' || !isTrayActionEnabled('record')) return false;
        await ensureConsentWindow(
          detectedMeetingCandidate
            ? {
                preselectedPid: detectedMeetingCandidate.pid,
                detectedMeetingLabel: detectedMeetingCandidate.label,
              }
            : undefined,
        );
        return true;
      }
      case 'pauseRecording': {
        if (controller.phase() !== 'recording' || !isTrayActionEnabled('pause-record')) return false;
        const res = await controller.pauseCapture();
        return res.ok === true;
      }
      case 'resumeRecording': {
        if (controller.phase() !== 'paused' || !isTrayActionEnabled('resume-record')) return false;
        const res = await controller.resumeCapture();
        return res.ok === true;
      }
      case 'stopRecording': {
        const phase = controller.phase();
        if ((phase !== 'recording' && phase !== 'paused') || !isTrayActionEnabled('stop-record')) return false;
        // Return once stop has started so Quick Add and Settings remain usable while the upload completes.
        void controller.stopCapture('user').catch((error: unknown) => {
          log(`workspace stop recording failed: ${error instanceof Error ? error.name : 'error'}`);
        });
        return true;
      }
      case 'openQuickAdd':
        if (!isTrayActionEnabled('quick-add')) return false;
        await ensureQuickAddWindow();
        return true;
      case 'openSettings':
        if (!isTrayActionEnabled('settings')) return false;
        await ensureSettingsWindow();
        return true;
      case 'retryPendingRecordings':
        if (!isTrayActionEnabled('retry-recordings')) return false;
        void retryPendingRecordings().catch((error: unknown) => {
          log(`workspace retry recordings failed: ${error instanceof Error ? error.name : 'error'}`);
        });
        return true;
    }
  };
  pushNotetakerStateHook = () => {
    pushWorkspaceNotetakerState(buildWorkspaceNotetakerState());
  };
  workspaceNotetakerBridgeRef = {
    getState: buildWorkspaceNotetakerState,
    runAction: runWorkspaceNotetakerAction,
  };
  refreshTrayMenu = render;
  ipcMain.handle('desktop:home-init', (ev) => {
    if (!isHomeSender(ev)) return null;
    if (isDarwin) refreshHomeMacPermissions();
    syncHomeRecentMeetings();
    if (recentSessionKeyOf() !== null && homeRecentMeetings.length > 0) {
      void recentMeetingsRefresher.onHomeOpened();
    }
    return buildCurrentHomeViewState();
  });
  ipcMain.handle('desktop:home-action', (ev, id: unknown) => {
    if (!isHomeSender(ev) || typeof id !== 'string') return false;
    if (id === 'snooze-detected-meeting') {
      if (
        detectedMeetingCandidate === null ||
        controller.phase() !== 'idle' ||
        !desktop.currentSession()?.meetingsEnabled
      ) {
        return false;
      }
      activeMeetingDetector.snooze(detectedMeetingCandidate.key);
      render();
      return true;
    }
    if (id === 'record-detected') {
      const canRecord = lastSpec.items.some((item) => item.kind === 'action' && item.id === 'record' && item.enabled);
      if (!canRecord || controller.phase() !== 'idle' || detectedMeetingCandidate === null) return false;
      void ensureConsentWindow({
        preselectedPid: detectedMeetingCandidate.pid,
        detectedMeetingLabel: detectedMeetingCandidate.label,
      });
      return true;
    }
    if (!Object.hasOwn(actions, id)) return false;
    const actionId = id as Extract<TrayItem, { kind: 'action' }>['id'];
    const enabled = lastSpec.items.some((item) => item.kind === 'action' && item.id === actionId && item.enabled);
    if (!enabled) return false;
    actions[actionId]();
    return true;
  });
  ipcMain.handle('desktop:home-refresh-agenda', async (ev) => {
    if (!isHomeSender(ev)) return [];
    return await refreshHomeAgenda();
  });
  ipcMain.handle('desktop:home-refresh-recent', async (ev) => {
    if (!isHomeSender(ev)) return [];
    return await recentMeetingsRefresher.refreshNow(true);
  });
  ipcMain.handle('desktop:home-record-event', (ev, eventId: unknown) => {
    if (!isHomeSender(ev) || typeof eventId !== 'string' || eventId.length === 0) return false;
    if (homeSessionKeyOf() === null || !homeUpcomingEvents.some((item) => item.id === eventId)) return false;
    const canRecord = lastSpec.items.some((item) => item.kind === 'action' && item.id === 'record' && item.enabled);
    if (!canRecord) return false;
    void ensureConsentWindow({ preselectedEventId: eventId });
    return true;
  });
  ipcMain.handle('desktop:home-open-prep-meeting', (ev, meetingId: unknown) => {
    if (!isHomeSender(ev) || typeof meetingId !== 'string' || meetingId.length === 0) return false;
    const sess = desktop.currentSession();
    if (!sess || homeSessionKeyOf() === null) return false;
    const normalizedId = meetingId.trim().toLowerCase();
    if (!homeAgendaPrep.some((item) => item.previousMeetingId === normalizedId)) return false;
    const url = buildPrepMeetingUrl(sess.ludyUrl, sess.orgSlug, normalizedId);
    if (!url) return false;
    void openExternalChecked(url).catch((error: unknown) =>
      log(`open prep meeting failed: ${error instanceof Error ? error.message : String(error)}`),
    );
    return true;
  });
  ipcMain.handle('desktop:home-open-recent-meeting', (ev, meetingId: unknown) => {
    if (!isHomeSender(ev) || typeof meetingId !== 'string' || meetingId.length === 0) return false;
    const sess = desktop.currentSession();
    if (!sess || recentSessionKeyOf() === null) return false;
    const normalizedId = meetingId.trim().toLowerCase();
    if (!homeRecentMeetings.some((item) => item.meetingId === normalizedId)) return false;
    const url = resolveNotificationUrl(sess.ludyUrl, `/${encodeURIComponent(sess.orgSlug)}/meetings/${encodeURIComponent(normalizedId)}`);
    if (!url) return false;
    void openExternalChecked(url).catch((error: unknown) =>
      log(`open recent meeting failed: ${error instanceof Error ? error.message : String(error)}`),
    );
    return true;
  });
  ipcMain.handle('desktop:home-refresh-permissions', (ev) => {
    if (!isHomeSender(ev)) return null;
    if (isDarwin) refreshHomeMacPermissions();
    const state = buildCurrentHomeViewState();
    pushHomeState();
    return state.macPermissions;
  });
  ipcMain.handle('desktop:home-request-mac-mic', async (ev) => {
    if (!isHomeSender(ev) || !isDarwin) return false;
    const granted = await requestMacMicrophoneAccess().catch(() => false);
    refreshHomeMacPermissions();
    pushHomeState();
    return granted;
  });
  ipcMain.handle('desktop:home-open-mac-settings', (ev, target: unknown) => {
    if (!isHomeSender(ev) || !isDarwin) return false;
    const url = macPrivacySettingsUrl(target);
    if (!url) return false;
    void shell
      .openExternal(url)
      .catch((error: unknown) => log(`open macOS privacy settings failed: ${error instanceof Error ? error.message : String(error)}`));
    return true;
  });
  // The Windows smoke channel (#4566): off unless LUDY_DESKTOP_SMOKE_DIR is set AND the Ludy address is a loopback one (src/smoke.ts).
  let secondInstances = 0;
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
  // At the start (deletes what is too old, for any account) and each time a member signs in (sends what that account recorded).
  let sweptFor: string | null = null;
  const sweepForSession = (): void => {
    const sess = desktop.currentSession();
    if (sess === null) {
      sweptFor = null;
      return;
    }
    const key = `${sess.ludyUrl}|${sess.apiUrl}|${sess.orgId ?? ''}|${sess.userId ?? ''}`;
    if (key === sweptFor) return;
    sweptFor = key;
    void sweeper.run().then((result) => {
      // A sweep that was already running did nothing for this session: ask again at the next change.
      if (result.skipped && sweptFor === key) sweptFor = null;
    });
  };
  render();
  smoke?.start();

  activeMeetingDetector.start();

  const handleOauthDeepLink = (rawUrl: string): void => {
    const callbackUrl = parseDesktopOauthCallbackUrl(rawUrl, config.ludyUrl);
    if (!callbackUrl) return;
    void loadWorkspaceOauthCallback(config, callbackUrl).catch(() => {
      // Log a fixed message so a future loadURL error can never print a callback URL or code.
      log('oauth deep link callback failed');
    });
  };

  if (interactiveLaunch) {
    if (typeof app.setAsDefaultProtocolClient === 'function') {
      app.setAsDefaultProtocolClient(DESKTOP_OAUTH_SCHEME);
    }
    activeHandleOauthDeepLink = handleOauthDeepLink;
  }

  tray.on('click', () => tray.popUpContextMenu());
  app.on('activate', () => {
    if (interactiveLaunch) void showPrimaryWindow();
  });
  app.on('second-instance', (_event, argv) => {
    secondInstances += 1;
    smoke?.report();
    const oauthUrl = Array.isArray(argv) ? extractDesktopOauthUrlFromArgv(argv) : null;
    if (oauthUrl && interactiveLaunch) {
      handleOauthDeepLink(oauthUrl);
      return;
    }
    if (interactiveLaunch) void showPrimaryWindow();
    else tray.popUpContextMenu();
  });

  let quittingCleanly = false;
  let quitCleanupPromise: Promise<void> | null = null;
  app.on('before-quit', (event) => {
    recordingHotkeys.unregisterAll();
    const activePhase = controller.phase();
    if (
      !quittingCleanly &&
      (activePhase === 'recording' || activePhase === 'preparing' || activePhase === 'uploading' || activePhase === 'paused')
    ) {
      event.preventDefault();
      if (!quitCleanupPromise) {
        quitCleanupPromise = (async () => {
          let timer: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([
            controller.prepareForQuit().catch(() => undefined),
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, 15_000);
            }),
          ]);
          if (timer !== undefined) clearTimeout(timer);
          quittingCleanly = true;
          app.quit();
        })();
      }
      return;
    }
    allowPillClose = true;
    if (pillWindow && !pillWindow.isDestroyed()) pillWindow.setClosable(true);
    if (quickAddWindow && !quickAddWindow.isDestroyed()) quickAddWindow.close();
    if (settingsWindow && !settingsWindow.isDestroyed()) settingsWindow.close();
    if (getWorkspaceWindow() && !getWorkspaceWindow()!.isDestroyed()) getWorkspaceWindow()!.close();
    
    activeMeetingDetector.stop();
    notificationPoller.stop();
    meetingReminderPoller.stop();
    recentMeetingsRefresher.stop();
    unregisterQuickAddShortcut();
    recordingHotkeys.unregisterAll();
    globalShortcut.unregisterAll();
    smoke?.stop();
    desktop.stop();
  });

  await desktop.start();
  desktop.subscribe(sweepForSession);
  if (desktop.currentSession() !== null) {
    sweepForSession();
  } else {
    void sweeper.run();
  }
  // Show the Workspace control window on normal interactive startup, then deliver any queued OAuth callback.
  if (interactiveLaunch) {
    const queuedDeepLink = pendingOauthDeepLink ?? extractDesktopOauthUrlFromArgv(process.argv);
    pendingOauthDeepLink = null;
    if (queuedDeepLink) {
      const callbackUrl = parseDesktopOauthCallbackUrl(queuedDeepLink, config.ludyUrl);
      if (callbackUrl) {
        void loadWorkspaceOauthCallback(config, callbackUrl).catch(() => {
          // Log a fixed message so a future loadURL error can never print a callback URL or code.
          log('oauth cold-launch callback failed');
        });
      } else {
        void ensureWorkspaceWindow(config);
      }
    } else {
      void ensureWorkspaceWindow(config);
    }
  }
}

main().catch((error: unknown) => {
  log(`fatal: ${error instanceof Error ? error.message : String(error)}`);
  app.exit(1);
});
