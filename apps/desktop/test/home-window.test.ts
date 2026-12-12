// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for the Ludy Desktop Home window, macOS Dock activate handler, and bundle allowlist (#8280).
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildHomeViewState } from '../src/capture/ui/home-model.ts';
import { createHomeApplier } from '../src/capture/ui/home-ui.ts';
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

  it('serves home.html and home-ui.js only on the expected UI origin and rejects home-model.js', () => {
    expect(resolveUiBundleFile(uiRoot, `${CAPTURE_UI_SPECS.origin}/home.html`)).toEqual({
      path: resolve(uiRoot, 'home.html'),
      mimeType: 'text/html; charset=utf-8',
    });
    expect(resolveUiBundleFile(uiRoot, `${CAPTURE_UI_SPECS.origin}/home-ui.js`)).toEqual({
      path: resolve(uiRoot, 'home-ui.js'),
      mimeType: 'application/javascript; charset=utf-8',
    });
    expect(resolveUiBundleFile(uiRoot, `${CAPTURE_UI_SPECS.origin}/home-model.js`)).toBeNull();
    expect(resolveUiBundleFile(uiRoot, 'https://evil.example/home.html')).toBeNull();
    expect(resolveUiBundleFile(uiRoot, `${CAPTURE_UI_SPECS.origin}/../package.json`)).toBeNull();
    expect(resolveUiBundleFile(uiRoot, `${CAPTURE_UI_SPECS.origin}/sub/home.html`)).toBeNull();
    expect(resolveUiBundleFile(uiRoot, `${CAPTURE_UI_SPECS.origin}/%2e%2e/home.html`)).toBeNull();
  });

  it('preserves button DOM identity and keyboard focus across 1-second recording ticks and pauses aria-live', () => {
    interface FakeEl {
      tagName: string;
      type: string;
      disabled: boolean;
      className: string;
      dataset: Record<string, string | undefined>;
      children: FakeEl[];
      listeners: Record<string, Array<() => void>>;
      focusedCount: number;
      hidden: boolean;
      textContent: string;
      classList: { toggle(name: string, force?: boolean): void };
      appendChild(child: FakeEl): FakeEl;
      contains(node: unknown): boolean;
      addEventListener(event: string, fn: () => void): void;
      focus(): void;
    }

    const fakeDoc: { activeElement: FakeEl | null; createElement(tag: string): FakeEl } = {
      activeElement: null,
      createElement(tag: string): FakeEl {
        let text = '';
        const el: FakeEl = {
          tagName: tag.toUpperCase(),
          type: '',
          disabled: false,
          className: '',
          dataset: {},
          children: [],
          listeners: {},
          focusedCount: 0,
          hidden: false,
          get textContent(): string {
            return text;
          },
          set textContent(v: string) {
            text = v;
            if (v === '') {
              if (fakeDoc.activeElement && el.children.includes(fakeDoc.activeElement)) {
                fakeDoc.activeElement = null;
              }
              el.children = [];
            }
          },
          classList: {
            toggle(name: string, force?: boolean) {
              if (name === 'hidden') el.hidden = Boolean(force);
            },
          },
          appendChild(child: FakeEl) {
            el.children.push(child);
            return child;
          },
          contains(node: unknown) {
            return el === node || el.children.includes(node as FakeEl);
          },
          addEventListener(event: string, fn: () => void) {
            (el.listeners[event] ??= []).push(fn);
          },
          focus() {
            el.focusedCount += 1;
            fakeDoc.activeElement = el;
          },
        };
        return el;
      },
    };

    const dot = { dataset: {} as Record<string, string | undefined> };
    const attrs: Record<string, string> = {};
    const statusSection = {
      setAttribute(name: string, value: string) {
        attrs[name] = value;
      },
    };
    const statusList = fakeDoc.createElement('ul');
    const primaryBox = fakeDoc.createElement('section');
    const secondaryBox = fakeDoc.createElement('section');
    const clicked: string[] = [];

    const applyState = createHomeApplier(
      {
        dot,
        statusSection,
        statusList: statusList as unknown as HTMLElement,
        primaryBox: primaryBox as unknown as HTMLElement,
        secondaryBox: secondaryBox as unknown as HTMLElement,
      },
      (id) => clicked.push(id),
      fakeDoc as unknown as Pick<Document, 'createElement' | 'activeElement'>,
    );

    const recordingAt = (elapsedMs: number) =>
      buildHomeViewState(
        describeTray(
          baseModel({
            auth: { kind: 'signed-in', orgSlug: 'dos', online: true, persisted: true },
            capture: {
              enabled: true,
              reconnectNeeded: false,
              agendaEnabled: true,
              phase: 'recording',
              meetingTitle: 'Họp tuần',
              elapsedMs,
              detectedApp: null,
              warning: null,
            },
          }),
        ),
      );

    applyState(recordingAt(32_000));
    expect(attrs['aria-live']).toBe('off');
    const stopBtn = primaryBox.children[0];
    expect(stopBtn?.dataset.actionId).toBe('stop-record');
    stopBtn?.focus();

    // Next 1-second tick updates elapsed time in statusLines only; buttons must keep identical DOM references & focus.
    applyState(recordingAt(33_000));
    expect(primaryBox.children[0]).toBe(stopBtn);
    expect(fakeDoc.activeElement).toBe(stopBtn);
    expect(statusList.children.map((c) => c.textContent).join(' ')).toContain('00:33');

    // Triggering click on the preserved button fires the action.
    stopBtn?.listeners.click?.[0]?.();
    expect(clicked).toEqual(['stop-record']);

    // When focus is on a secondary action that stays present across a state transition, focus is restored.
    const quitBtnBefore = secondaryBox.children.find((b) => b.dataset.actionId === 'quit');
    expect(quitBtnBefore).toBeDefined();
    quitBtnBefore?.focus();
    applyState(buildHomeViewState(describeTray(baseModel())));
    expect(attrs['aria-live']).toBe('polite');
    expect(fakeDoc.activeElement?.dataset.actionId).toBe('quit');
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
