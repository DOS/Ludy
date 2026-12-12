// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for the Ludy Desktop Home window, macOS Dock activate handler, and bundle allowlist (#8280).
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildHomeViewState } from '../src/capture/ui/home-model.ts';
import { CAPTURE_UI_SPECS } from '../src/capture/desktop-capture.ts';
import { resolveUiBundleFile } from '../src/capture/ui-bundle.ts';
import { describeTray, type ShellModel } from '../src/tray-model.ts';

const baseModel = (over: Partial<ShellModel> = {}): ShellModel => ({
  auth: { kind: 'signed-out' },
  update: { kind: 'idle' },
  configProblems: [],
  configured: true,
  notice: null,
  ...over,
});

describe('buildHomeViewState (#8280)', () => {
  it('promotes sign-in as a primary button when signed out', () => {
    const state = buildHomeViewState(describeTray(baseModel()));
    expect(state.icon).toBe('signed-out');
    expect(state.statusLines).toContain('Chưa đăng nhập');
    expect(state.primaryActions.map((a) => ({ id: a.id, tone: a.tone, enabled: a.enabled }))).toEqual([
      { id: 'sign-in', tone: 'primary', enabled: true },
    ]);
    expect(state.secondaryActions.map((a) => a.id)).toEqual(['open', 'quit']);
  });

  it('promotes record or stop-record as primary/danger action when signed in', () => {
    const ready = buildHomeViewState(
      describeTray(
        baseModel({
          auth: { kind: 'signed-in', orgSlug: 'dos', online: true, persisted: true },
          capture: {
            enabled: true,
            reconnectNeeded: false,
            agendaEnabled: true,
            phase: 'idle',
            meetingTitle: null,
            elapsedMs: 0,
            detectedApp: 'Zoom',
            warning: null,
          },
          desktop: {
            notificationsAvailable: true,
            notificationsEnabled: true,
            quickAddAvailable: true,
            quickAddEnabled: true,
            quickAddAccelerator: 'CommandOrControl+Shift+L',
            reconnectNeeded: false,
            shortcutError: null,
          },
        }),
      ),
    );
    expect(ready.icon).toBe('signed-in');
    expect(ready.primaryActions.map((a) => ({ id: a.id, tone: a.tone }))).toEqual([{ id: 'record', tone: 'primary' }]);
    expect(ready.secondaryActions.map((a) => a.id)).toEqual(['quick-add', 'settings', 'open', 'sign-out', 'quit']);

    const recording = buildHomeViewState(
      describeTray(
        baseModel({
          auth: { kind: 'signed-in', orgSlug: 'dos', online: true, persisted: true },
          capture: {
            enabled: true,
            reconnectNeeded: false,
            agendaEnabled: true,
            phase: 'recording',
            meetingTitle: 'Họp tuần',
            elapsedMs: 32_000,
            detectedApp: null,
            warning: null,
          },
        }),
      ),
    );
    expect(recording.icon).toBe('recording');
    expect(recording.primaryActions.map((a) => ({ id: a.id, tone: a.tone }))).toEqual([{ id: 'stop-record', tone: 'danger' }]);
  });
});

describe('home window bundle allowlist and main.ts macOS activate wiring (#8280)', () => {
  const uiRoot = fileURLToPath(new URL('../src/capture/ui', import.meta.url));

  it('serves home.html, home-ui.js, and home-model.js only on the expected UI origin', () => {
    expect(resolveUiBundleFile(uiRoot, `${CAPTURE_UI_SPECS.origin}/home.html`)).toEqual({
      path: resolve(uiRoot, 'home.html'),
      mimeType: 'text/html; charset=utf-8',
    });
    expect(resolveUiBundleFile(uiRoot, `${CAPTURE_UI_SPECS.origin}/home-ui.js`)).toEqual({
      path: resolve(uiRoot, 'home-ui.js'),
      mimeType: 'application/javascript; charset=utf-8',
    });
    expect(resolveUiBundleFile(uiRoot, `${CAPTURE_UI_SPECS.origin}/home-model.js`)).toEqual({
      path: resolve(uiRoot, 'home-model.js'),
      mimeType: 'application/javascript; charset=utf-8',
    });
    expect(resolveUiBundleFile(uiRoot, 'https://evil.example/home.html')).toBeNull();
    expect(resolveUiBundleFile(uiRoot, `${CAPTURE_UI_SPECS.origin}/../home.html`)).toBeNull();
  });

  it('handles macOS app activate and guards home IPC handlers with isHomeSender', () => {
    const mainSrc = readFileSync(fileURLToPath(new URL('../src/main.ts', import.meta.url)), 'utf8');
    expect(mainSrc).toContain("app.on('activate'");
    expect(mainSrc).toContain('isWindowMainFrameSender(ev, homeWindow, CAPTURE_UI_SPECS.origin)');
    expect(mainSrc).toContain("ipcMain.handle('desktop:home-init'");
    expect(mainSrc).toContain("ipcMain.handle('desktop:home-action'");
    expect(mainSrc).toContain('await win.loadURL(`${CAPTURE_UI_SPECS.origin}/home.html`)');
  });
});
