// SPDX-License-Identifier: AGPL-3.0-only
// DOM and keyboard-shortcut unit tests for Settings window (shortcut capture, OS reserved keys, Option+key, serverHost, signed-out UX).
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  bootSettingsUi,
  formatAcceleratorLabel,
  isReservedSingleModifierShortcut,
  keyFromKeyboardEvent,
  validateHotkeyConflicts,
  type SettingsViewState,
} from '../src/capture/ui/settings-ui.ts';

interface FakeEvent {
  preventDefault(): void;
  key?: string;
  code?: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
}

function makeEl() {
  const listeners = new Map<string, Array<(ev: FakeEvent) => void>>();
  const classes = new Set<string>();
  const attrs = new Map<string, string>();
  let focused = false;
  return {
    value: '',
    textContent: '',
    checked: false,
    disabled: false,
    get focused() {
      return focused;
    },
    setAttribute(name: string, val: string) {
      attrs.set(name, val);
    },
    removeAttribute(name: string) {
      attrs.delete(name);
    },
    getAttribute(name: string) {
      return attrs.get(name) ?? null;
    },
    focus() {
      focused = true;
    },
    classList: {
      add: (c: string) => classes.add(c),
      remove: (c: string) => classes.delete(c),
      contains: (c: string) => classes.has(c),
    },
    addEventListener(type: string, cb: (ev: FakeEvent) => void) {
      const list = listeners.get(type) ?? [];
      list.push(cb);
      listeners.set(type, list);
    },
    dispatch(type: string, ev: Partial<FakeEvent> = {}) {
      let prevented = false;
      const full: FakeEvent = {
        preventDefault: () => {
          prevented = true;
        },
        ...ev,
      };
      for (const cb of listeners.get(type) ?? []) cb(full);
      return prevented;
    },
  };
}

describe('settings-ui shortcut helpers', () => {
  it('formats accelerator labels cleanly per OS and rejects single-modifier OS shortcuts', () => {
    expect(formatAcceleratorLabel('CommandOrControl+Shift+L', 'win32')).toBe('Ctrl+Shift+L');
    expect(formatAcceleratorLabel('CommandOrControl+Shift+L', 'darwin')).toBe('Cmd+Shift+L');
    expect(formatAcceleratorLabel('CommandOrControl+Alt+K', 'darwin')).toBe('Cmd+Option+K');

    for (const key of ['A', 'C', 'V', 'X', 'Z', 'W', 'Q']) {
      expect(
        keyFromKeyboardEvent({
          key: key.toLowerCase(),
          code: `Key${key}`,
          ctrlKey: true,
          metaKey: false,
          altKey: false,
          shiftKey: false,
        } as KeyboardEvent),
      ).toBeNull();
      expect(isReservedSingleModifierShortcut(`CommandOrControl+${key}`)).toBe(true);
      expect(isReservedSingleModifierShortcut(`CommandOrControl+Shift+${key}`)).toBe(false);
    }

    // macOS Option+letter produces composed or Dead event.key; falls back to event.code.
    expect(
      keyFromKeyboardEvent({
        key: '¬',
        code: 'KeyL',
        ctrlKey: false,
        metaKey: false,
        altKey: true,
        shiftKey: false,
      } as KeyboardEvent),
    ).toBe('Alt+L');
    expect(
      keyFromKeyboardEvent({
        key: 'Dead',
        code: 'KeyE',
        ctrlKey: false,
        metaKey: true,
        altKey: true,
        shiftKey: false,
      } as KeyboardEvent),
    ).toBe('CommandOrControl+Alt+E');
    expect(
      keyFromKeyboardEvent({
        key: '¡',
        code: 'Digit1',
        ctrlKey: false,
        metaKey: false,
        altKey: true,
        shiftKey: true,
      } as KeyboardEvent),
    ).toBe('Alt+Shift+1');
  });
});

describe('settings-ui DOM behavior and HTML copy', () => {
  it('checks settings.html copy, biên bản cuộc họp mention, and alert live semantics', () => {
    const html = readFileSync(fileURLToPath(new URL('../src/capture/ui/settings.html', import.meta.url)), 'utf8');
    expect(html).toContain('biên bản cuộc họp');
    expect(html).not.toContain('placeholder="CommandOrControl+Shift+L"');
    expect(html).not.toMatch(/role="alert"[^>]*aria-live="polite"/);
    expect(html).not.toMatch(/\sstyle=/);
  });

  it('shows serverHost, formats shortcuts, validates reserved shortcuts, and handles signed-out state', async () => {
    const makeDom = (initial: SettingsViewState) => {
      const byId = new Map<string, ReturnType<typeof makeEl>>();
      for (const id of [
        'settings-heading',
        'settings-account',
        'settings-signed-out',
        'settings-reconnect-box',
        'settings-reconnect-btn',
        'settings-form',
        'notify-toggle',
        'open-web-notify-btn',
        'quick-add-toggle',
        'quick-add-shortcut',
        'shortcut-reset-btn',
        'shortcut-error',
        'settings-error',
        'settings-status',
        'settings-close',
        'settings-save',
      ]) {
        byId.set(id, makeEl());
      }
      const savedPatches: Array<{ notificationsEnabled: boolean; quickAddEnabled: boolean; quickAddAccelerator: string }> = [];
      const g = globalThis as Record<string, unknown>;
      const prevWindow = g.window;
      const prevDocument = g.document;
      g.document = { getElementById: (id: string) => byId.get(id) ?? null };
      g.window = {
        ludyDesktopBridge: {
          settingsInit: async () => initial,
          settingsSave: async (patch: { notificationsEnabled: boolean; quickAddEnabled: boolean; quickAddAccelerator: string }) => {
            savedPatches.push(patch);
            return { ok: true, state: { ...initial, ...patch } };
          },
          settingsOpenWebNotifications: async () => undefined,
          settingsReconnect: async () => undefined,
          settingsClose: async () => undefined,
          onSettingsState: () => () => undefined,
        },
        addEventListener: () => undefined,
      };
      bootSettingsUi();
      return {
        byId,
        savedPatches,
        cleanup: () => {
          g.window = prevWindow;
          g.document = prevDocument;
        },
      };
    };

    // Signed-in on macOS with serverHost.
    const mac = makeDom({
      orgSlug: 'acme',
      serverHost: 'app.ludy.vn',
      notificationsAvailable: true,
      notesAvailable: true,
      reconnectNeeded: false,
      notificationsEnabled: true,
      quickAddEnabled: true,
      quickAddAccelerator: 'CommandOrControl+Shift+L',
      defaultAccelerator: 'CommandOrControl+Shift+L',
      platform: 'darwin',
      shortcutError: null,
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(mac.byId.get('settings-account')!.textContent).toContain('Tổ chức: acme');
      expect(mac.byId.get('settings-account')!.textContent).toContain('Máy chủ: app.ludy.vn');
      expect(mac.byId.get('settings-signed-out')!.classList.contains('hidden')).toBe(true);
      expect(mac.byId.get('quick-add-shortcut')!.value).toBe('Cmd+Shift+L');

      // Pressing Cmd+C does not capture or prevent default.
      const copyPrevented = mac.byId.get('quick-add-shortcut')!.dispatch('keydown', { key: 'c', code: 'KeyC', metaKey: true });
      expect(copyPrevented).toBe(false);
      expect(mac.byId.get('quick-add-shortcut')!.value).toBe('Cmd+Shift+L');

      // Pressing Option+L captures and displays Option+L on darwin.
      const optPrevented = mac.byId.get('quick-add-shortcut')!.dispatch('keydown', { key: '¬', code: 'KeyL', altKey: true });
      expect(optPrevented).toBe(true);
      expect(mac.byId.get('quick-add-shortcut')!.value).toBe('Option+L');

      // Reset goes back to human-friendly Cmd+Shift+L, and saving sends canonical CommandOrControl+Shift+L.
      mac.byId.get('shortcut-reset-btn')!.dispatch('click');
      expect(mac.byId.get('quick-add-shortcut')!.value).toBe('Cmd+Shift+L');
      mac.byId.get('settings-form')!.dispatch('submit');
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(mac.savedPatches[0]?.quickAddAccelerator).toBe('CommandOrControl+Shift+L');

      // Manually typing Ctrl+C and submitting is blocked with aria-invalid + focus.
      mac.byId.get('quick-add-shortcut')!.value = 'Ctrl+C';
      mac.byId.get('settings-form')!.dispatch('submit');
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(mac.savedPatches).toHaveLength(1);
      expect(mac.byId.get('quick-add-shortcut')!.getAttribute('aria-invalid')).toBe('true');
      expect(mac.byId.get('quick-add-shortcut')!.focused).toBe(true);
      expect(mac.byId.get('settings-error')!.classList.contains('hidden')).toBe(false);
    } finally {
      mac.cleanup();
    }

    // Signed-out state shows clear banner and focuses Close instead of leaving a dead disabled screen.
    const signedOut = makeDom({
      orgSlug: null,
      notificationsAvailable: false,
      notesAvailable: false,
      reconnectNeeded: false,
      notificationsEnabled: false,
      quickAddEnabled: false,
      quickAddAccelerator: 'CommandOrControl+Shift+L',
      defaultAccelerator: 'CommandOrControl+Shift+L',
      platform: 'win32',
      shortcutError: null,
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(signedOut.byId.get('settings-signed-out')!.classList.contains('hidden')).toBe(false);
      expect(signedOut.byId.get('settings-save')!.disabled).toBe(true);
      expect(signedOut.byId.get('settings-close')!.disabled).toBe(false);
      expect(signedOut.byId.get('settings-close')!.focused).toBe(true);
    } finally {
      signedOut.cleanup();
    }
  });

  it('shows live hotkey conflict/reserved preview before Save and resets all 4 hotkeys in 1 click (#9855)', async () => {
    // Pure conflict validator handles reserved keys, OS aliases, and clean configs.
    expect(
      validateHotkeyConflicts(
        [
          { id: 'quick-add', label: 'Lưu nhanh', value: 'Ctrl+C' },
          { id: 'recording-bookmark', label: 'Đánh dấu', value: 'CommandOrControl+Alt+M' },
        ],
        'win32',
      ),
    ).toMatchObject({ kind: 'reserved', invalidIds: ['quick-add'] });

    expect(
      validateHotkeyConflicts(
        [
          { id: 'quick-add', label: 'Lưu nhanh', value: 'Control+Alt+M' },
          { id: 'recording-bookmark', label: 'Đánh dấu', value: 'CommandOrControl+Alt+M' },
        ],
        'win32',
      ),
    ).toMatchObject({ kind: 'duplicate', invalidIds: ['recording-bookmark', 'quick-add'] });

    // On darwin, Control+Alt+M and CommandOrControl+Alt+M (Cmd+Alt+M) are distinct.
    expect(
      validateHotkeyConflicts(
        [
          { id: 'quick-add', label: 'Lưu nhanh', value: 'Control+Alt+M' },
          { id: 'recording-bookmark', label: 'Đánh dấu', value: 'CommandOrControl+Alt+M' },
        ],
        'darwin',
      ),
    ).toBeNull();

    const ids = [
      'settings-heading',
      'settings-account',
      'settings-signed-out',
      'settings-reconnect-box',
      'settings-reconnect-btn',
      'settings-form',
      'notify-toggle',
      'open-web-notify-btn',
      'quick-add-toggle',
      'quick-add-shortcut',
      'shortcut-reset-btn',
      'shortcut-error',
      'recording-hotkeys-toggle',
      'recording-bookmark-shortcut',
      'recording-bookmark-reset-btn',
      'recording-note-shortcut',
      'recording-note-reset-btn',
      'recording-pause-shortcut',
      'recording-pause-reset-btn',
      'recording-hotkeys-status',
      'recording-hotkeys-error',
      'hotkey-conflict-preview',
      'hotkeys-reset-all-btn',
      'settings-error',
      'settings-status',
      'settings-close',
      'settings-save',
    ];
    const byId = new Map(ids.map((id) => [id, makeEl()]));
    const savedPatches: Array<Record<string, unknown>> = [];
    const stateHook: { push: ((s: SettingsViewState) => void) | null } = { push: null };

    const initial: SettingsViewState = {
      orgSlug: 'acme',
      serverHost: 'app.ludy.vn',
      notificationsAvailable: true,
      notesAvailable: true,
      reconnectNeeded: false,
      notificationsEnabled: false,
      quickAddEnabled: true,
      quickAddAccelerator: 'CommandOrControl+Shift+K',
      defaultAccelerator: 'CommandOrControl+Shift+L',
      recordingHotkeysEnabled: true,
      recordingBookmarkAccelerator: 'CommandOrControl+Alt+1',
      recordingNoteAccelerator: 'CommandOrControl+Alt+2',
      recordingPauseAccelerator: 'CommandOrControl+Alt+3',
      defaultRecordingBookmarkAccelerator: 'CommandOrControl+Alt+M',
      defaultRecordingNoteAccelerator: 'CommandOrControl+Alt+N',
      defaultRecordingPauseAccelerator: 'CommandOrControl+Alt+P',
      platform: 'darwin',
      shortcutError: null,
    };

    const g = globalThis as Record<string, unknown>;
    const prevWindow = g.window;
    const prevDocument = g.document;
    try {
      g.document = { getElementById: (id: string) => byId.get(id) ?? null };
      g.window = {
        ludyDesktopBridge: {
          settingsInit: async () => initial,
          settingsSave: async (patch: Record<string, unknown>) => {
            savedPatches.push(patch);
            return { ok: true, state: { ...initial, ...patch } };
          },
          settingsOpenWebNotifications: async () => undefined,
          settingsReconnect: async () => undefined,
          settingsClose: async () => undefined,
          onSettingsState: (cb: (s: SettingsViewState) => void) => {
            stateHook.push = cb;
            return () => undefined;
          },
        },
        addEventListener: () => undefined,
      };

      bootSettingsUi();
      await new Promise((resolve) => setTimeout(resolve, 10));

      const previewBox = byId.get('hotkey-conflict-preview')!;
      const resetAllBtn = byId.get('hotkeys-reset-all-btn')!;
      expect(previewBox.classList.contains('hidden')).toBe(true);
      expect(resetAllBtn.disabled).toBe(false);

      // Typing a reserved single-modifier shortcut warns live BEFORE Save without stealing focus.
      byId.get('quick-add-shortcut')!.value = 'Cmd+Q';
      byId.get('quick-add-shortcut')!.dispatch('input');
      expect(previewBox.classList.contains('hidden')).toBe(false);
      expect(previewBox.textContent).toContain('phím tắt hệ thống');
      expect(byId.get('quick-add-shortcut')!.getAttribute('aria-invalid')).toBe('true');
      expect(byId.get('quick-add-shortcut')!.focused).toBe(false);

      // Capturing a duplicate hotkey warns live BEFORE Save on both colliding inputs.
      byId.get('quick-add-shortcut')!.dispatch('keydown', { key: 'k', code: 'KeyK', metaKey: true, shiftKey: true });
      expect(previewBox.classList.contains('hidden')).toBe(true);
      byId.get('recording-bookmark-shortcut')!.dispatch('keydown', { key: 'k', code: 'KeyK', metaKey: true, shiftKey: true });
      expect(previewBox.classList.contains('hidden')).toBe(false);
      expect(previewBox.textContent).toContain('Đánh dấu');
      expect(previewBox.textContent).toContain('Lưu nhanh');
      expect(byId.get('recording-bookmark-shortcut')!.getAttribute('aria-invalid')).toBe('true');
      expect(byId.get('quick-add-shortcut')!.getAttribute('aria-invalid')).toBe('true');
      expect(savedPatches).toHaveLength(0);

      // Submitting while conflicted hands off to #settings-error and hides #hotkey-conflict-preview (no duplicate banners).
      byId.get('settings-form')!.dispatch('submit');
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(savedPatches).toHaveLength(0);
      expect(byId.get('settings-error')!.classList.contains('hidden')).toBe(false);
      expect(previewBox.classList.contains('hidden')).toBe(true);

      // Editing a shortcut clears stale #settings-error cleanly.
      byId.get('recording-bookmark-shortcut')!.dispatch('keydown', { key: 'b', code: 'KeyB', metaKey: true, altKey: true });
      expect(byId.get('settings-error')!.classList.contains('hidden')).toBe(true);
      expect(previewBox.classList.contains('hidden')).toBe(true);

      // Re-introduce conflict then verify 1-click Reset All restores all 4 hotkeys to darwin defaults, marks form dirty, clears conflict preview, and announces status.
      byId.get('recording-bookmark-shortcut')!.dispatch('keydown', { key: 'k', code: 'KeyK', metaKey: true, shiftKey: true });
      expect(previewBox.classList.contains('hidden')).toBe(false);
      resetAllBtn.dispatch('click');
      expect(byId.get('quick-add-shortcut')!.value).toBe('Cmd+Shift+L');
      expect(byId.get('recording-bookmark-shortcut')!.value).toBe('Cmd+Option+M');
      expect(byId.get('recording-note-shortcut')!.value).toBe('Cmd+Option+N');
      expect(byId.get('recording-pause-shortcut')!.value).toBe('Cmd+Option+P');
      expect(previewBox.classList.contains('hidden')).toBe(true);
      expect(byId.get('quick-add-shortcut')!.getAttribute('aria-invalid')).toBeNull();
      expect(byId.get('recording-bookmark-shortcut')!.getAttribute('aria-invalid')).toBeNull();
      expect(byId.get('settings-status')!.classList.contains('hidden')).toBe(false);
      expect(byId.get('settings-status')!.textContent).toContain('mặc định');

      // Form is dirty after Reset All -> background state push must not clobber the reset values.
      stateHook.push?.(initial);
      expect(byId.get('quick-add-shortcut')!.value).toBe('Cmd+Shift+L');
      expect(byId.get('recording-pause-shortcut')!.value).toBe('Cmd+Option+P');

      // Saving persists canonical defaults for all 4 hotkeys.
      byId.get('settings-form')!.dispatch('submit');
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(savedPatches).toHaveLength(1);
      expect(savedPatches[0]).toMatchObject({
        quickAddAccelerator: 'CommandOrControl+Shift+L',
        recordingBookmarkAccelerator: 'CommandOrControl+Alt+M',
        recordingNoteAccelerator: 'CommandOrControl+Alt+N',
        recordingPauseAccelerator: 'CommandOrControl+Alt+P',
      });

      // Signed-out update disables Reset All button and hides preview cleanly.
      stateHook.push?.({ ...initial, orgSlug: null });
      expect(resetAllBtn.disabled).toBe(true);
      expect(previewBox.classList.contains('hidden')).toBe(true);
    } finally {
      g.window = prevWindow;
      g.document = prevDocument;
    }

    // Invariants: settings-ui.ts stays strictly zero-runtime-imports and settings.html carries conflict preview + reset-all button cleanly.
    const settingsUiSrc = readFileSync(fileURLToPath(new URL('../src/capture/ui/settings-ui.ts', import.meta.url)), 'utf8');
    const settingsHtml = readFileSync(fileURLToPath(new URL('../src/capture/ui/settings.html', import.meta.url)), 'utf8');
    expect(stripTypeScriptTypes(settingsUiSrc, { mode: 'strip' })).not.toMatch(/\bimport\s+[^'"]*['"]\.\//);
    expect(settingsUiSrc).not.toContain('\u2014');
    expect(settingsHtml).not.toContain('\u2014');
    expect(settingsHtml).toContain('id="hotkey-conflict-preview"');
    expect(settingsHtml).toMatch(/id="hotkey-conflict-preview"[^>]*role="status"[^>]*aria-live="polite"/);
    expect(settingsHtml).toContain('id="hotkeys-reset-all-btn"');
    expect(settingsHtml).toContain('Khôi phục tất cả mặc định');
  });
});
