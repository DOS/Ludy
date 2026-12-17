// SPDX-License-Identifier: AGPL-3.0-only
import { app, BrowserWindow, shell, ipcMain, Notification, globalShortcut } from 'electron';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import type { DesktopConfig } from './config.ts';

let workspaceWindow: BrowserWindow | null = null;
let openingWorkspace: Promise<void> | null = null;

export function ensureWorkspaceWindow(config: DesktopConfig): Promise<void> {
  if (!config.ludyUrl!) return Promise.resolve();
  if (openingWorkspace) return openingWorkspace;

  const run = async () => {
    if (workspaceWindow && !workspaceWindow.isDestroyed()) {
      if (workspaceWindow.isMinimized()) workspaceWindow.restore();
      workspaceWindow.show();
      workspaceWindow.focus();
      return;
    }

    const distDir = fileURLToPath(new URL('.', import.meta.url));
    const preloadPath = resolve(distDir, 'workspace-preload.cjs');

    const win = new BrowserWindow({
      width: 1200,
      height: 800,
      minWidth: 800,
      minHeight: 600,
      show: false,
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webviewTag: false,
        preload: preloadPath,
      },
    });
    workspaceWindow = win;

    const allowedOrigin = new URL(config.ludyUrl!).origin;

    win.webContents.on('will-attach-webview', (event) => {
      event.preventDefault();
    });

    win.webContents.on('will-navigate', (event, url) => {
      try {
        const target = new URL(url);
        if (target.origin !== allowedOrigin) {
          event.preventDefault();
          if (target.protocol === 'https:' || target.protocol === 'mailto:' || target.protocol === 'tel:') {
            void shell.openExternal(url).catch(() => undefined);
          }
        }
      } catch {
        event.preventDefault();
      }
    });

    win.webContents.setWindowOpenHandler(({ url }) => {
      try {
        const target = new URL(url);
        if (target.origin === allowedOrigin) {
          return { action: 'allow', overrideBrowserWindowOptions: { webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true, webviewTag: false, preload: preloadPath } } };
        }
        if (target.protocol === 'https:' || target.protocol === 'mailto:' || target.protocol === 'tel:') {
          void shell.openExternal(url).catch(() => undefined);
        }
      } catch {
        // ignore
      }
      return { action: 'deny' };
    });

    win.on('ready-to-show', () => {
      if (!win.isDestroyed()) win.show();
    });

    win.on('closed', () => {
      if (workspaceWindow === win) workspaceWindow = null;
    });

    try {
      await win.loadURL(config.ludyUrl!);
    } catch {
      if (!win.isDestroyed()) {
        await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent('<!DOCTYPE html><html><head><title>Offline - Ludy</title><style>body{font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;color:#333;background:#f9f9f9;}</style></head><body><div><h2>Ludy is offline</h2><p>Cannot reach the Ludy server.</p></div></body></html>')}`).catch(() => undefined);
      }
    }
  };

  const tracked = run().finally(() => {
    if (openingWorkspace === tracked) openingWorkspace = null;
  });
  openingWorkspace = tracked;
  return tracked;
}

export function closeWorkspaceWindow(): void {
  if (workspaceWindow && !workspaceWindow.isDestroyed()) {
    workspaceWindow.close();
  }
}

export function getWorkspaceWindow(): BrowserWindow | null {
  return workspaceWindow && !workspaceWindow.isDestroyed() ? workspaceWindow : null;
}

export function setupWorkspaceHandlers(config: DesktopConfig) {
  ipcMain.on('workspace-set-badge-count', (event, count) => {
    const win = getWorkspaceWindow();
    if (!win || event.sender !== win.webContents) return;
    if (typeof count === 'number' && count >= 0 && Number.isInteger(count)) {
      app.setBadgeCount(count);
    }
  });

  ipcMain.on('workspace-show-notification', (event, title, options) => {
    const win = getWorkspaceWindow();
    if (!win || event.sender !== win.webContents) return;
    if (!Notification.isSupported()) return;
    const notification = new Notification({
      title: typeof title === 'string' ? title : 'Ludy',
      body: typeof options?.body === 'string' ? options.body : undefined,
    });
    if (typeof options?.route === 'string') {
      const route = options.route;
      notification.on('click', () => {
        const w = getWorkspaceWindow();
        if (w && !w.isDestroyed()) {
          if (w.isMinimized()) w.restore();
          w.show();
          w.focus();
          w.webContents.send('workspace-navigate-route', route);
        }
      });
    }
    notification.show();
  });

  const focusShortcut = 'CommandOrControl+Shift+Space';
  if (!globalShortcut.isRegistered(focusShortcut)) {
    globalShortcut.register(focusShortcut, () => {
      const win = getWorkspaceWindow();
      if (win && !win.isDestroyed()) {
        if (win.isMinimized()) win.restore();
        win.show();
        win.focus();
      } else {
        void ensureWorkspaceWindow(config);
      }
    });
    app.once('will-quit', () => {
      globalShortcut.unregister(focusShortcut);
    });
  }
}
