// SPDX-License-Identifier: AGPL-3.0-only
import { app, BrowserWindow, shell, ipcMain, Notification, globalShortcut, type IpcMainEvent } from 'electron';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import type { DesktopConfig } from './config.ts';
import { isWindowMainFrameSender } from './capture/ui-bundle.ts';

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
          if (target.protocol === 'https:') {
            void shell.openExternal(url).catch(() => undefined);
          }
        }
      } catch {
        event.preventDefault();
      }
    });

    win.webContents.on('will-redirect', (event, url) => {
      try {
        const target = new URL(url);
        if (target.origin !== allowedOrigin) {
          event.preventDefault();
        }
      } catch {
        event.preventDefault();
      }
    });

    win.webContents.setWindowOpenHandler(({ url }) => {
      try {
        const target = new URL(url);
        if (target.origin === allowedOrigin) {
          void win.loadURL(url).catch(() => undefined);
        } else if (target.protocol === 'https:') {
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

let workspaceHandlersRegistered = false;

export function __resetWorkspaceHandlersForTest(): void {
  workspaceHandlersRegistered = false;
}

export function setupWorkspaceHandlers(config: DesktopConfig) {
  if (workspaceHandlersRegistered) return;
  workspaceHandlersRegistered = true;
  
  const isSenderValid = (event: IpcMainEvent): boolean => {
    if (!config.ludyUrl) return false;
    const allowedOrigin = new URL(config.ludyUrl).origin;
    return isWindowMainFrameSender(event, getWorkspaceWindow(), allowedOrigin);
  };

  ipcMain.on('workspace-set-badge-count', (event, count) => {
    if (!isSenderValid(event)) return;
    if (typeof count === 'number' && count >= 0 && count <= 9999 && Number.isInteger(count)) {
      app.setBadgeCount(count);
    }
  });

  ipcMain.on('workspace-show-notification', (event, title, options) => {
    if (!isSenderValid(event)) return;
    if (!Notification.isSupported()) return;
    
    const safeTitle = typeof title === 'string' ? title.slice(0, 256) : 'Ludy';
    const safeBody = typeof options?.body === 'string' ? options.body.slice(0, 256) : undefined;
    
    const notification = new Notification({
      title: safeTitle,
      body: safeBody,
    });
    
    if (typeof options?.route === 'string') {
      const route = options.route;
      // eslint-disable-next-line no-control-regex
      if (/^\/(?!\/)/.test(route) && !route.includes('..') && !route.includes('\\') && !/[\x00-\x1f\x7f]/.test(route) && route.length <= 256) {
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
