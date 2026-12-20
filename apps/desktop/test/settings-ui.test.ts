// SPDX-License-Identifier: AGPL-3.0-only
// DOM and keyboard-shortcut unit tests for Settings window (shortcut capture, OS reserved keys, Option+key, serverHost, signed-out UX).
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  acceleratorConflictSignature,
  bootSettingsUi,
  formatAcceleratorLabel,
  isReservedSingleModifierShortcut,
  keyFromKeyboardEvent,
  scopeKeyFor,
  validateHotkeyConflicts,
  type SettingsViewState,
} from '../src/capture/ui/settings-ui.ts';

interface FakeEvent {
  preventDefault(): void;
  key?: string;
  code?: string;
  keyCode?: number;
  isComposing?: boolean;
  repeat?: boolean;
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
    removeEventListener(type: string, cb: (ev: FakeEvent) => void) {
      const list = listeners.get(type);
      if (!list) return;
      const next = list.filter((fn) => fn !== cb);
      if (next.length === 0) listeners.delete(type);
      else listeners.set(type, next);
    },
    listenerCount(type?: string) {
      if (type !== undefined) return listeners.get(type)?.length ?? 0;
      let total = 0;
      for (const list of listeners.values()) total += list.length;
      return total;
    },
    dispatch(type: string, ev: Partial<FakeEvent> = {}) {
      let prevented = false;
      const full: FakeEvent = {
        preventDefault: () => {
          prevented = true;
        },
        ...ev,
      };
      for (const cb of Array.from(listeners.get(type) ?? [])) cb(full);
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

  it('guards against cross-org dirty bleed, init/save races, unload leaks, and IME/busy Escape hazards (#10015)', async () => {
    const ALL_IDS = [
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
    ] as const;

    const makeState = (overrides: Partial<SettingsViewState> = {}): SettingsViewState => ({
      orgSlug: 'acme',
      serverHost: 'app.ludy.vn',
      notificationsAvailable: true,
      notesAvailable: true,
      reconnectNeeded: false,
      notificationsEnabled: false,
      quickAddEnabled: true,
      quickAddAccelerator: 'CommandOrControl+Shift+L',
      defaultAccelerator: 'CommandOrControl+Shift+L',
      recordingHotkeysEnabled: false,
      recordingBookmarkAccelerator: 'CommandOrControl+Alt+M',
      recordingNoteAccelerator: 'CommandOrControl+Alt+N',
      recordingPauseAccelerator: 'CommandOrControl+Alt+P',
      defaultRecordingBookmarkAccelerator: 'CommandOrControl+Alt+M',
      defaultRecordingNoteAccelerator: 'CommandOrControl+Alt+N',
      defaultRecordingPauseAccelerator: 'CommandOrControl+Alt+P',
      platform: 'darwin',
      shortcutError: null,
      ...overrides,
    });

    interface Deferred<T> {
      promise: Promise<T>;
      resolve: (value: T) => void;
      reject: (reason?: unknown) => void;
    }

    const defer = <T>(): Deferred<T> => {
      let resolve!: (value: T) => void;
      let reject!: (reason?: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    };

    const flush = async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    };

    const createHarness = (opts: {
      settingsInit: () => Promise<SettingsViewState>;
      settingsSave?: (patch: Record<string, unknown>) => Promise<{ ok: boolean; error?: string; state?: SettingsViewState }>;
    }) => {
      const byId = new Map<string, ReturnType<typeof makeEl>>(ALL_IDS.map((id) => [id, makeEl()]));
      const winListeners = new Map<string, Set<(ev: FakeEvent) => void>>();
      let pushState: ((s: SettingsViewState) => void) | null = null;
      let unsubscribeCount = 0;
      let closeCount = 0;

      const g = globalThis as Record<string, unknown>;
      const prevWindow = g.window;
      const prevDocument = g.document;

      g.document = { getElementById: (id: string) => byId.get(id) ?? null };
      g.window = {
        ludyDesktopBridge: {
          settingsInit: opts.settingsInit,
          settingsSave: opts.settingsSave ?? (async () => ({ ok: true })),
          settingsOpenWebNotifications: async () => undefined,
          settingsReconnect: async () => undefined,
          settingsClose: async () => {
            closeCount += 1;
          },
          onSettingsState: (cb: (s: SettingsViewState) => void) => {
            pushState = cb;
            return () => {
              unsubscribeCount += 1;
            };
          },
        },
        addEventListener: (type: string, cb: (ev: FakeEvent) => void) => {
          const set = winListeners.get(type) ?? new Set<(ev: FakeEvent) => void>();
          set.add(cb);
          winListeners.set(type, set);
        },
        removeEventListener: (type: string, cb: (ev: FakeEvent) => void) => {
          winListeners.get(type)?.delete(cb);
        },
      };

      bootSettingsUi();

      return {
        byId,
        push: (state: SettingsViewState) => pushState?.(state),
        dispatchWindow: (type: string, ev: Partial<FakeEvent> = {}) => {
          let prevented = false;
          const full: FakeEvent = {
            preventDefault: () => {
              prevented = true;
            },
            ...ev,
          };
          for (const cb of Array.from(winListeners.get(type) ?? [])) cb(full);
          return prevented;
        },
        get unsubscribeCount() {
          return unsubscribeCount;
        },
        get closeCount() {
          return closeCount;
        },
        cleanup: () => {
          g.window = prevWindow;
          g.document = prevDocument;
        },
      };
    };

    // 1. Cross-org, cross-server, and sign-out dirty-state reset.
    const orgA = makeState({
      orgSlug: 'acme',
      serverHost: 'app.ludy.vn',
      notificationsEnabled: false,
      quickAddEnabled: true,
      quickAddAccelerator: 'CommandOrControl+Shift+L',
      recordingHotkeysEnabled: false,
    });
    const orgB = makeState({
      orgSlug: 'beta',
      serverHost: 'app.ludy.vn',
      notificationsEnabled: true,
      quickAddEnabled: false,
      quickAddAccelerator: 'CommandOrControl+Shift+B',
      recordingHotkeysEnabled: true,
      recordingBookmarkAccelerator: 'CommandOrControl+Alt+7',
    });
    const h1 = createHarness({ settingsInit: async () => orgA });
    try {
      await flush();
      // Dirty Org A with toggled checkbox, invalid reserved shortcut, error banner, and status banner.
      h1.byId.get('notify-toggle')!.checked = true;
      h1.byId.get('notify-toggle')!.dispatch('change');
      h1.byId.get('quick-add-shortcut')!.value = 'Cmd+C';
      h1.byId.get('quick-add-shortcut')!.dispatch('input');
      h1.byId.get('settings-form')!.dispatch('submit');
      await flush();
      h1.byId.get('settings-status')!.textContent = 'Stale status';
      h1.byId.get('settings-status')!.classList.remove('hidden');
      expect(h1.byId.get('quick-add-shortcut')!.getAttribute('aria-invalid')).toBe('true');
      expect(h1.byId.get('settings-error')!.classList.contains('hidden')).toBe(false);

      // Same-org push preserves unsaved edits.
      h1.push({ ...orgA, notificationsEnabled: false });
      expect(h1.byId.get('notify-toggle')!.checked).toBe(true);
      expect(h1.byId.get('quick-add-shortcut')!.value).toBe('Cmd+C');

      // Switching org discards Org A's dirty edits, clears banners and aria-invalid, and renders Org B.
      h1.push(orgB);
      expect(h1.byId.get('settings-account')!.textContent).toContain('Tổ chức: beta');
      expect(h1.byId.get('notify-toggle')!.checked).toBe(true);
      expect(h1.byId.get('quick-add-toggle')!.checked).toBe(false);
      expect(h1.byId.get('quick-add-shortcut')!.value).toBe('Cmd+Shift+B');
      expect(h1.byId.get('recording-hotkeys-toggle')!.checked).toBe(true);
      expect(h1.byId.get('recording-bookmark-shortcut')!.value).toBe('Cmd+Option+7');
      expect(h1.byId.get('quick-add-shortcut')!.getAttribute('aria-invalid')).toBeNull();
      expect(h1.byId.get('settings-error')!.classList.contains('hidden')).toBe(true);
      expect(h1.byId.get('settings-error')!.textContent).toBe('');
      expect(h1.byId.get('settings-status')!.classList.contains('hidden')).toBe(true);
      expect(h1.byId.get('settings-status')!.textContent).toBe('');
      expect(h1.byId.get('hotkey-conflict-preview')!.classList.contains('hidden')).toBe(true);

      // Clean Org B receives subsequent updates (dirty was reset to false).
      h1.push({ ...orgB, notificationsEnabled: false });
      expect(h1.byId.get('notify-toggle')!.checked).toBe(false);

      // Switching serverHost with the same orgSlug also resets dirty state and banners.
      h1.byId.get('notify-toggle')!.checked = true;
      h1.byId.get('notify-toggle')!.dispatch('change');
      h1.byId.get('hotkeys-reset-all-btn')!.dispatch('click');
      expect(h1.byId.get('settings-status')!.classList.contains('hidden')).toBe(false);
      h1.push({
        ...orgB,
        serverHost: 'staging.ludy.vn',
        notificationsEnabled: false,
        quickAddAccelerator: 'CommandOrControl+Shift+S',
      });
      expect(h1.byId.get('settings-account')!.textContent).toContain('Máy chủ: staging.ludy.vn');
      expect(h1.byId.get('notify-toggle')!.checked).toBe(false);
      expect(h1.byId.get('quick-add-shortcut')!.value).toBe('Cmd+Shift+S');
      expect(h1.byId.get('settings-status')!.classList.contains('hidden')).toBe(true);

      // Signing out while dirty resets edits, clears banners and invalid markers.
      h1.byId.get('quick-add-shortcut')!.value = 'Cmd+Q';
      h1.byId.get('quick-add-shortcut')!.dispatch('input');
      expect(h1.byId.get('quick-add-shortcut')!.getAttribute('aria-invalid')).toBe('true');
      h1.push({ ...orgB, serverHost: 'staging.ludy.vn', orgSlug: null, notificationsEnabled: false });
      expect(h1.byId.get('quick-add-shortcut')!.getAttribute('aria-invalid')).toBeNull();
      expect(h1.byId.get('settings-error')!.classList.contains('hidden')).toBe(true);
      expect(h1.byId.get('settings-status')!.classList.contains('hidden')).toBe(true);
      expect(h1.byId.get('settings-save')!.disabled).toBe(true);
    } finally {
      h1.cleanup();
    }

    // 2a. Delayed settingsInit() after early onSettingsState push does not overwrite newer state or edits; unload unsubscribes once.
    const initDef = defer<SettingsViewState>();
    const h2 = createHarness({ settingsInit: () => initDef.promise });
    try {
      const pushed = makeState({
        orgSlug: 'beta',
        notificationsEnabled: true,
        quickAddAccelerator: 'CommandOrControl+Shift+Y',
      });
      h2.push(pushed);
      expect(h2.byId.get('notify-toggle')!.checked).toBe(true);
      expect(h2.byId.get('notify-toggle')!.focused).toBe(true);
      expect(h2.byId.get('quick-add-shortcut')!.value).toBe('Cmd+Shift+Y');

      // User makes a local edit before settingsInit resolves.
      h2.byId.get('quick-add-toggle')!.checked = false;
      h2.byId.get('quick-add-toggle')!.dispatch('change');

      // Late settingsInit() resolves with older Org A state and must be ignored.
      initDef.resolve(makeState({ orgSlug: 'acme', notificationsEnabled: false, quickAddAccelerator: 'CommandOrControl+Shift+X' }));
      await flush();
      expect(h2.byId.get('settings-account')!.textContent).toContain('Tổ chức: beta');
      expect(h2.byId.get('notify-toggle')!.checked).toBe(true);
      expect(h2.byId.get('quick-add-toggle')!.checked).toBe(false);
      expect(h2.byId.get('quick-add-shortcut')!.value).toBe('Cmd+Shift+Y');

      // Unload unsubscribes onSettingsState and removes keydown listener idempotently.
      h2.dispatchWindow('pagehide');
      h2.dispatchWindow('beforeunload');
      expect(h2.unsubscribeCount).toBe(1);
      h2.dispatchWindow('keydown', { key: 'Escape' });
      expect(h2.closeCount).toBe(0);
    } finally {
      h2.cleanup();
    }

    // 2b. Rejected settingsInit() renders a clear Vietnamese error banner instead of an unhandled rejection; beforeunload unsubscribes.
    const h2Err = createHarness({
      settingsInit: () => Promise.reject(new Error('IPC init failed')),
    });
    try {
      await flush();
      expect(h2Err.byId.get('settings-error')!.classList.contains('hidden')).toBe(false);
      expect(h2Err.byId.get('settings-error')!.textContent).toContain('Không tải được cài đặt');
      expect(h2Err.byId.get('notify-toggle')!.disabled).toBe(true);
      expect(h2Err.byId.get('open-web-notify-btn')!.disabled).toBe(true);
      expect(h2Err.byId.get('quick-add-toggle')!.disabled).toBe(true);
      expect(h2Err.byId.get('quick-add-shortcut')!.disabled).toBe(true);
      expect(h2Err.byId.get('shortcut-reset-btn')!.disabled).toBe(true);
      expect(h2Err.byId.get('recording-hotkeys-toggle')!.disabled).toBe(true);
      expect(h2Err.byId.get('recording-bookmark-shortcut')!.disabled).toBe(true);
      expect(h2Err.byId.get('recording-bookmark-reset-btn')!.disabled).toBe(true);
      expect(h2Err.byId.get('settings-save')!.disabled).toBe(true);
      expect(h2Err.byId.get('hotkeys-reset-all-btn')!.disabled).toBe(true);
      expect(h2Err.byId.get('settings-close')!.focused).toBe(true);

      h2Err.dispatchWindow('beforeunload');
      expect(h2Err.unsubscribeCount).toBe(1);
    } finally {
      h2Err.cleanup();
    }

    // 3. Rejected settingsSave() surfaces error & re-enables buttons; stale save after org switch/sign-out/ABA is ignored.
    const saveQueue: Array<Deferred<{ ok: boolean; error?: string; state?: SettingsViewState }>> = [];
    const h3 = createHarness({
      settingsInit: async () => orgA,
      settingsSave: () => {
        const d = defer<{ ok: boolean; error?: string; state?: SettingsViewState }>();
        saveQueue.push(d);
        return d.promise;
      },
    });
    try {
      await flush();
      // 3a. IPC rejection shows Vietnamese error and re-enables buttons.
      h3.byId.get('settings-form')!.dispatch('submit');
      expect(h3.byId.get('settings-save')!.disabled).toBe(true);
      expect(h3.byId.get('hotkeys-reset-all-btn')!.disabled).toBe(true);

      // 4a. Escape while busy does not close Settings.
      const escBusyPrevented = h3.dispatchWindow('keydown', { key: 'Escape' });
      expect(escBusyPrevented).toBe(false);
      expect(h3.closeCount).toBe(0);

      saveQueue[0]!.reject(new Error('IPC write failed'));
      await flush();
      expect(h3.byId.get('settings-error')!.classList.contains('hidden')).toBe(false);
      expect(h3.byId.get('settings-error')!.textContent).toContain('Không lưu được cài đặt');
      expect(h3.byId.get('settings-status')!.classList.contains('hidden')).toBe(true);
      expect(h3.byId.get('settings-save')!.disabled).toBe(false);
      expect(h3.byId.get('hotkeys-reset-all-btn')!.disabled).toBe(false);

      // 3b. Stale save completing after org switch does not clobber new org UI.
      h3.byId.get('settings-form')!.dispatch('submit');
      expect(saveQueue).toHaveLength(2);
      h3.push(orgB);
      expect(h3.byId.get('settings-save')!.disabled).toBe(false);
      expect(h3.byId.get('quick-add-shortcut')!.value).toBe('Cmd+Shift+B');
      saveQueue[1]!.resolve({ ok: true, state: { ...orgA, notificationsEnabled: false } });
      await flush();
      expect(h3.byId.get('settings-account')!.textContent).toContain('Tổ chức: beta');
      expect(h3.byId.get('quick-add-shortcut')!.value).toBe('Cmd+Shift+B');
      expect(h3.byId.get('settings-status')!.classList.contains('hidden')).toBe(true);
      expect(h3.byId.get('settings-error')!.classList.contains('hidden')).toBe(true);

      // 3c. Stale save rejecting after sign-out does not show error or re-enable buttons.
      h3.byId.get('settings-form')!.dispatch('submit');
      expect(saveQueue).toHaveLength(3);
      h3.push({ ...orgB, orgSlug: null });
      expect(h3.byId.get('settings-save')!.disabled).toBe(true);
      saveQueue[2]!.reject(new Error('late failure'));
      await flush();
      expect(h3.byId.get('settings-error')!.classList.contains('hidden')).toBe(true);
      expect(h3.byId.get('settings-save')!.disabled).toBe(true);

      // 3d. ABA race: Org A save #1 -> sign-out -> Org A save #2 -> save #1 settles and must not clobber save #2 busy state.
      h3.push(orgA);
      h3.byId.get('settings-form')!.dispatch('submit');
      const abaFirst = saveQueue[3]!;
      h3.push({ ...orgA, orgSlug: null });
      h3.push(orgA);
      h3.byId.get('settings-form')!.dispatch('submit');
      const abaSecond = saveQueue[4]!;
      expect(h3.byId.get('settings-save')!.disabled).toBe(true);
      abaFirst.resolve({ ok: true, state: orgA });
      await flush();
      expect(h3.byId.get('settings-save')!.disabled).toBe(true);
      expect(h3.byId.get('settings-status')!.classList.contains('hidden')).toBe(true);
      abaSecond.resolve({ ok: true, state: orgA });
      await flush();
      expect(h3.byId.get('settings-save')!.disabled).toBe(false);
      expect(h3.byId.get('settings-status')!.classList.contains('hidden')).toBe(false);

      // 3e. Failed save returning a different org's state before onSettingsState fires does not bleed Org A's error onto Org B.
      h3.byId.get('settings-form')!.dispatch('submit');
      const crossOrgErrSave = saveQueue[5]!;
      crossOrgErrSave.resolve({ ok: false, error: 'Phím tắt Lưu nhanh đã bị trùng ở Org A.', state: orgB });
      await flush();
      expect(h3.byId.get('settings-account')!.textContent).toContain('Tổ chức: beta');
      expect(h3.byId.get('quick-add-shortcut')!.value).toBe('Cmd+Shift+B');
      expect(h3.byId.get('settings-error')!.classList.contains('hidden')).toBe(true);
      expect(h3.byId.get('settings-error')!.textContent).toBe('');
      h3.push(orgB);
      expect(h3.byId.get('settings-error')!.classList.contains('hidden')).toBe(true);
      h3.push(orgA);

      // 4b. Escape ignored during IME composition (isComposing and keyCode 229) and key repeat, works when idle.
      expect(h3.dispatchWindow('keydown', { key: 'Escape', isComposing: true })).toBe(false);
      expect(h3.dispatchWindow('keydown', { key: 'Escape', keyCode: 229 })).toBe(false);
      expect(h3.dispatchWindow('keydown', { key: 'Escape', repeat: true })).toBe(false);
      expect(h3.closeCount).toBe(0);
      expect(h3.dispatchWindow('keydown', { key: 'Escape' })).toBe(true);
      expect(h3.closeCount).toBe(1);

      // 4c. IME and repeated keydowns inside shortcut inputs do not corrupt values or mark dirty.
      expect(
        keyFromKeyboardEvent({
          key: 'k',
          code: 'KeyK',
          metaKey: true,
          shiftKey: true,
          isComposing: true,
        } as KeyboardEvent),
      ).toBeNull();
      expect(
        keyFromKeyboardEvent({
          key: 'k',
          code: 'KeyK',
          metaKey: true,
          shiftKey: true,
          keyCode: 229,
        } as KeyboardEvent),
      ).toBeNull();

      const shortcutEl = h3.byId.get('quick-add-shortcut')!;
      expect(shortcutEl.value).toBe('Cmd+Shift+L');
      expect(shortcutEl.dispatch('keydown', { key: 'k', code: 'KeyK', metaKey: true, shiftKey: true, isComposing: true })).toBe(false);
      expect(shortcutEl.dispatch('keydown', { key: 'k', code: 'KeyK', metaKey: true, shiftKey: true, keyCode: 229 })).toBe(false);
      expect(shortcutEl.value).toBe('Cmd+Shift+L');

      // Repeated capturable shortcut prevents character insertion but does not overwrite value or trigger onChange.
      expect(shortcutEl.dispatch('keydown', { key: 'j', code: 'KeyJ', metaKey: true, shiftKey: true, repeat: true })).toBe(true);
      expect(shortcutEl.value).toBe('Cmd+Shift+L');
      // Repeated Backspace is not prevented.
      expect(shortcutEl.dispatch('keydown', { key: 'Backspace', repeat: true })).toBe(false);
      // Confirm repeated/IME events did not mark form dirty: same-org push still updates input cleanly.
      h3.push({ ...orgA, quickAddAccelerator: 'CommandOrControl+Shift+Z' });
      expect(shortcutEl.value).toBe('Cmd+Shift+Z');
    } finally {
      h3.cleanup();
    }
  });

  it('hardens listener disposal, mid-save locks, sync bridge throws, toggle/rollback sync, and shortcut edge cases (#10219)', async () => {
    // 1. Shortcut normalization and reserved single-modifier edge cases.
    // macOS Cmd+Option+Space and Option+Space emit NBSP (\u00a0) with code='Space'.
    expect(
      keyFromKeyboardEvent({
        key: '\u00a0',
        code: 'Space',
        ctrlKey: false,
        metaKey: true,
        altKey: true,
        shiftKey: false,
      } as KeyboardEvent),
    ).toBe('CommandOrControl+Alt+Space');
    expect(
      keyFromKeyboardEvent({
        key: '\u00a0',
        code: 'Space',
        ctrlKey: false,
        metaKey: false,
        altKey: true,
        shiftKey: false,
      } as KeyboardEvent),
    ).toBe('Alt+Space');
    expect(
      keyFromKeyboardEvent({
        key: 'Spacebar',
        code: '',
        ctrlKey: true,
        metaKey: false,
        altKey: false,
        shiftKey: true,
      } as KeyboardEvent),
    ).toBe('CommandOrControl+Shift+Space');

    // Duplicate primary modifiers and Meta/Super single-modifier reserved shortcuts.
    expect(isReservedSingleModifierShortcut('Ctrl+Ctrl+C')).toBe(true);
    expect(isReservedSingleModifierShortcut('Control+Ctrl+V')).toBe(true);
    expect(isReservedSingleModifierShortcut('Cmd+Command+Q')).toBe(true);
    expect(isReservedSingleModifierShortcut('CommandOrControl+CmdOrCtrl+A')).toBe(true);
    expect(isReservedSingleModifierShortcut('CommandOrControl+Ctrl+C')).toBe(true);
    expect(isReservedSingleModifierShortcut('CommandOrControl+Cmd+Q')).toBe(true);
    expect(isReservedSingleModifierShortcut('Meta+Q')).toBe(true);
    expect(isReservedSingleModifierShortcut('Super+Q')).toBe(true);
    expect(isReservedSingleModifierShortcut('Meta+Super+W')).toBe(true);
    expect(isReservedSingleModifierShortcut('Meta+Shift+Q')).toBe(false);
    expect(isReservedSingleModifierShortcut('Super+Alt+C')).toBe(false);
    expect(isReservedSingleModifierShortcut('Ctrl+Ctrl+Shift+C')).toBe(false);
    expect(isReservedSingleModifierShortcut('Ctrl+Cmd+C')).toBe(false);
    expect(isReservedSingleModifierShortcut('Alt+C')).toBe(false);
    expect(isReservedSingleModifierShortcut('Ctrl+Ctrl+L')).toBe(false);

    expect(
      validateHotkeyConflicts(
        [
          { id: 'quick-add', label: 'Lưu nhanh', value: 'Ctrl+Ctrl+C' },
          { id: 'recording-bookmark', label: 'Đánh dấu', value: 'Meta+Q' },
        ],
        'darwin',
      ),
    ).toMatchObject({ kind: 'reserved', invalidIds: ['quick-add', 'recording-bookmark'] });

    const ALL_IDS = [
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
    ] as const;

    const makeState = (overrides: Partial<SettingsViewState> = {}): SettingsViewState => ({
      orgSlug: 'acme',
      serverHost: 'app.ludy.vn',
      notificationsAvailable: true,
      notesAvailable: true,
      reconnectNeeded: false,
      notificationsEnabled: false,
      quickAddEnabled: true,
      quickAddAccelerator: 'CommandOrControl+Shift+L',
      defaultAccelerator: 'CommandOrControl+Shift+L',
      recordingHotkeysEnabled: false,
      recordingBookmarkAccelerator: 'CommandOrControl+Alt+M',
      recordingNoteAccelerator: 'CommandOrControl+Alt+N',
      recordingPauseAccelerator: 'CommandOrControl+Alt+P',
      defaultRecordingBookmarkAccelerator: 'CommandOrControl+Alt+M',
      defaultRecordingNoteAccelerator: 'CommandOrControl+Alt+N',
      defaultRecordingPauseAccelerator: 'CommandOrControl+Alt+P',
      platform: 'darwin',
      shortcutError: null,
      recordingHotkeyError: null,
      ...overrides,
    });

    interface Deferred<T> {
      promise: Promise<T>;
      resolve: (value: T) => void;
      reject: (reason?: unknown) => void;
    }

    const defer = <T>(): Deferred<T> => {
      let resolve!: (value: T) => void;
      let reject!: (reason?: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    };

    const flush = async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    };

    const createHarness = (opts: {
      settingsInit: () => Promise<SettingsViewState | null>;
      settingsSave?: (patch: Record<string, unknown>) => Promise<{ ok: boolean; error?: string; state?: SettingsViewState }>;
      settingsOpenWebNotifications?: () => Promise<void>;
      settingsReconnect?: () => Promise<void>;
      settingsClose?: () => Promise<void>;
    }) => {
      const byId = new Map<string, ReturnType<typeof makeEl>>(ALL_IDS.map((id) => [id, makeEl()]));
      const winListeners = new Map<string, Set<(ev: FakeEvent) => void>>();
      let pushState: ((s: unknown) => void) | null = null;
      let unsubscribeCount = 0;

      const g = globalThis as Record<string, unknown>;
      const prevWindow = g.window;
      const prevDocument = g.document;

      g.document = { getElementById: (id: string) => byId.get(id) ?? null };
      g.window = {
        ludyDesktopBridge: {
          settingsInit: opts.settingsInit,
          settingsSave: opts.settingsSave ?? (async () => ({ ok: true })),
          settingsOpenWebNotifications: opts.settingsOpenWebNotifications ?? (async () => undefined),
          settingsReconnect: opts.settingsReconnect ?? (async () => undefined),
          settingsClose: opts.settingsClose ?? (async () => undefined),
          onSettingsState: (cb: (s: unknown) => void) => {
            pushState = cb;
            return () => {
              unsubscribeCount += 1;
            };
          },
        },
        addEventListener: (type: string, cb: (ev: FakeEvent) => void) => {
          const set = winListeners.get(type) ?? new Set<(ev: FakeEvent) => void>();
          set.add(cb);
          winListeners.set(type, set);
        },
        removeEventListener: (type: string, cb: (ev: FakeEvent) => void) => {
          winListeners.get(type)?.delete(cb);
        },
      };

      bootSettingsUi();

      return {
        byId,
        push: (state: unknown) => pushState?.(state),
        dispatchWindow: (type: string, ev: Partial<FakeEvent> = {}) => {
          let prevented = false;
          const full: FakeEvent = {
            preventDefault: () => {
              prevented = true;
            },
            ...ev,
          };
          for (const cb of Array.from(winListeners.get(type) ?? [])) cb(full);
          return prevented;
        },
        windowListenerCount: () => {
          let total = 0;
          for (const set of winListeners.values()) total += set.size;
          return total;
        },
        get unsubscribeCount() {
          return unsubscribeCount;
        },
        cleanup: () => {
          g.window = prevWindow;
          g.document = prevDocument;
        },
      };
    };

    // 2. Complete DOM listener cleanup on dispose() (pagehide / beforeunload).
    const hDispose = createHarness({ settingsInit: async () => makeState() });
    try {
      await flush();
      expect(hDispose.byId.get('notify-toggle')!.listenerCount('change')).toBe(1);
      expect(hDispose.byId.get('quick-add-toggle')!.listenerCount('change')).toBe(1);
      expect(hDispose.byId.get('recording-hotkeys-toggle')!.listenerCount('change')).toBe(1);
      expect(hDispose.byId.get('hotkeys-reset-all-btn')!.listenerCount('click')).toBe(1);
      expect(hDispose.byId.get('open-web-notify-btn')!.listenerCount('click')).toBe(1);
      expect(hDispose.byId.get('settings-reconnect-btn')!.listenerCount('click')).toBe(1);
      expect(hDispose.byId.get('settings-close')!.listenerCount('click')).toBe(1);
      expect(hDispose.byId.get('settings-form')!.listenerCount('submit')).toBe(1);
      expect(hDispose.byId.get('quick-add-shortcut')!.listenerCount()).toBe(2);
      expect(hDispose.byId.get('shortcut-reset-btn')!.listenerCount('click')).toBe(1);
      expect(hDispose.byId.get('recording-bookmark-shortcut')!.listenerCount()).toBe(2);
      expect(hDispose.byId.get('recording-bookmark-reset-btn')!.listenerCount('click')).toBe(1);
      expect(hDispose.byId.get('recording-note-shortcut')!.listenerCount()).toBe(2);
      expect(hDispose.byId.get('recording-note-reset-btn')!.listenerCount('click')).toBe(1);
      expect(hDispose.byId.get('recording-pause-shortcut')!.listenerCount()).toBe(2);
      expect(hDispose.byId.get('recording-pause-reset-btn')!.listenerCount('click')).toBe(1);
      expect(hDispose.windowListenerCount()).toBe(3);

      hDispose.dispatchWindow('pagehide');
      hDispose.dispatchWindow('beforeunload');
      expect(hDispose.unsubscribeCount).toBe(1);
      expect(hDispose.windowListenerCount()).toBe(0);
      for (const id of ALL_IDS) {
        expect(hDispose.byId.get(id)!.listenerCount()).toBe(0);
      }
    } finally {
      hDispose.cleanup();
    }

    // 3. Mid-save control locking, aria-busy, availability restoration, and edit-race prevention.
    const saveDefs: Array<Deferred<{ ok: boolean; error?: string; state?: SettingsViewState }>> = [];
    const initialLockState = makeState({
      notificationsAvailable: true,
      notesAvailable: false,
      quickAddAccelerator: 'CommandOrControl+Shift+L',
      recordingBookmarkAccelerator: 'CommandOrControl+Alt+M',
    });
    const hLock = createHarness({
      settingsInit: async () => initialLockState,
      settingsSave: () => {
        const d = defer<{ ok: boolean; error?: string; state?: SettingsViewState }>();
        saveDefs.push(d);
        return d.promise;
      },
    });
    try {
      await flush();
      expect(hLock.byId.get('notify-toggle')!.disabled).toBe(false);
      expect(hLock.byId.get('quick-add-toggle')!.disabled).toBe(true);
      expect(hLock.byId.get('recording-hotkeys-toggle')!.disabled).toBe(false);
      expect(hLock.byId.get('settings-save')!.getAttribute('aria-busy')).toBeNull();

      // Start save -> every editable control locks and saveBtn sets aria-busy="true".
      hLock.byId.get('settings-form')!.dispatch('submit');
      expect(saveDefs).toHaveLength(1);
      expect(hLock.byId.get('settings-save')!.disabled).toBe(true);
      expect(hLock.byId.get('settings-save')!.getAttribute('aria-busy')).toBe('true');
      expect(hLock.byId.get('hotkeys-reset-all-btn')!.disabled).toBe(true);
      expect(hLock.byId.get('notify-toggle')!.disabled).toBe(true);
      expect(hLock.byId.get('quick-add-toggle')!.disabled).toBe(true);
      expect(hLock.byId.get('recording-hotkeys-toggle')!.disabled).toBe(true);
      for (const id of [
        'quick-add-shortcut',
        'shortcut-reset-btn',
        'recording-bookmark-shortcut',
        'recording-bookmark-reset-btn',
        'recording-note-shortcut',
        'recording-note-reset-btn',
        'recording-pause-shortcut',
        'recording-pause-reset-btn',
      ]) {
        expect(hLock.byId.get(id)!.disabled).toBe(true);
      }

      // Mid-save synthetic edits on shortcut inputs, reset buttons, and toggles are ignored.
      const prevShortcut = hLock.byId.get('quick-add-shortcut')!.value;
      const midKeyPrevented = hLock.byId
        .get('quick-add-shortcut')!
        .dispatch('keydown', { key: 'k', code: 'KeyK', metaKey: true, shiftKey: true });
      expect(midKeyPrevented).toBe(false);
      expect(hLock.byId.get('quick-add-shortcut')!.value).toBe(prevShortcut);
      hLock.byId.get('recording-bookmark-reset-btn')!.dispatch('click');
      hLock.byId.get('hotkeys-reset-all-btn')!.dispatch('click');
      hLock.byId.get('notify-toggle')!.dispatch('change');
      expect(hLock.byId.get('settings-status')!.classList.contains('hidden')).toBe(true);

      // Same-org push arriving mid-save keeps all controls locked and aria-busy="true",
      // while recording updated notificationsAvailable / notesAvailable flags.
      hLock.push(makeState({ notificationsAvailable: false, notesAvailable: true }));
      expect(hLock.byId.get('notify-toggle')!.disabled).toBe(true);
      expect(hLock.byId.get('quick-add-toggle')!.disabled).toBe(true);
      expect(hLock.byId.get('recording-hotkeys-toggle')!.disabled).toBe(true);
      expect(hLock.byId.get('quick-add-shortcut')!.disabled).toBe(true);
      expect(hLock.byId.get('shortcut-reset-btn')!.disabled).toBe(true);
      expect(hLock.byId.get('settings-save')!.disabled).toBe(true);
      expect(hLock.byId.get('settings-save')!.getAttribute('aria-busy')).toBe('true');

      // Resolve save without res.state -> unlocks controls using mid-save pushed availability flags and clears aria-busy.
      saveDefs[0]!.resolve({ ok: true });
      await flush();
      expect(hLock.byId.get('settings-save')!.disabled).toBe(false);
      expect(hLock.byId.get('settings-save')!.getAttribute('aria-busy')).toBeNull();
      expect(hLock.byId.get('hotkeys-reset-all-btn')!.disabled).toBe(false);
      expect(hLock.byId.get('notify-toggle')!.disabled).toBe(true);
      expect(hLock.byId.get('quick-add-toggle')!.disabled).toBe(false);
      expect(hLock.byId.get('recording-hotkeys-toggle')!.disabled).toBe(false);
      expect(hLock.byId.get('quick-add-shortcut')!.disabled).toBe(false);
      expect(hLock.byId.get('shortcut-reset-btn')!.disabled).toBe(false);
      expect(hLock.byId.get('settings-status')!.classList.contains('hidden')).toBe(false);
      expect(hLock.byId.get('settings-status')!.textContent).toBe('Đã lưu cài đặt.');

      // 4. Toggling enabled switches clears stale "Đã lưu cài đặt." and error banners.
      hLock.byId.get('quick-add-toggle')!.checked = false;
      hLock.byId.get('quick-add-toggle')!.dispatch('change');
      expect(hLock.byId.get('settings-status')!.classList.contains('hidden')).toBe(true);
      expect(hLock.byId.get('settings-error')!.classList.contains('hidden')).toBe(true);

      // Failed save surfaces error and clears aria-busy; toggling recordingHotkeysToggle clears stale error.
      hLock.byId.get('settings-form')!.dispatch('submit');
      expect(hLock.byId.get('settings-save')!.getAttribute('aria-busy')).toBe('true');
      saveDefs[1]!.resolve({ ok: false, error: 'Phím tắt Đánh dấu đã bị ứng dụng khác sử dụng.' });
      await flush();
      expect(hLock.byId.get('settings-save')!.getAttribute('aria-busy')).toBeNull();
      expect(hLock.byId.get('settings-error')!.classList.contains('hidden')).toBe(false);
      expect(hLock.byId.get('recording-bookmark-shortcut')!.disabled).toBe(false);
      expect(hLock.byId.get('recording-bookmark-shortcut')!.getAttribute('aria-invalid')).toBe('true');
      expect(hLock.byId.get('recording-bookmark-shortcut')!.focused).toBe(true);

      hLock.byId.get('recording-hotkeys-toggle')!.checked = true;
      hLock.byId.get('recording-hotkeys-toggle')!.dispatch('change');
      expect(hLock.byId.get('settings-error')!.classList.contains('hidden')).toBe(true);

      // 4b. When dirty (preserveEdits=true):
      // - Unsaved toggle ON while backend was already false is NOT clobbered by a background push.
      // - Failed save rollback (fromSave=true) OR backend transition true -> false with recordingHotkeyError
      //   rolls back recordingHotkeysToggle.checked = false (symmetric to quickAddToggle rollback).
      hLock.byId.get('notify-toggle')!.checked = true;
      hLock.byId.get('quick-add-toggle')!.checked = true;
      hLock.byId.get('quick-add-toggle')!.dispatch('change');
      hLock.push(
        makeState({
          notificationsAvailable: true,
          notesAvailable: true,
          notificationsEnabled: false,
          quickAddEnabled: false,
          shortcutError: 'Không đăng ký được phím tắt Lưu nhanh.',
          recordingHotkeysEnabled: false,
          recordingHotkeyError: 'Không đăng ký được phím tắt ghi âm.',
        }),
      );
      expect(hLock.byId.get('notify-toggle')!.checked).toBe(true);
      expect(hLock.byId.get('quick-add-toggle')!.checked).toBe(false);
      expect(hLock.byId.get('recording-hotkeys-toggle')!.checked).toBe(true);
      expect(hLock.byId.get('recording-hotkeys-error')!.textContent).toContain('phím tắt ghi âm');

      // Failed save with an unrelated validation error does NOT clobber unsaved recordingHotkeysToggle=true.
      hLock.byId.get('settings-form')!.dispatch('submit');
      saveDefs[2]!.resolve({
        ok: false,
        error: 'Phím tắt Ghi chú nhanh không được trùng với phím tắt Đánh dấu.',
        state: makeState({
          notificationsAvailable: true,
          notesAvailable: true,
          notificationsEnabled: false,
          recordingHotkeysEnabled: false,
          recordingHotkeyError: 'Không đăng ký được phím tắt ghi âm.',
        }),
      });
      await flush();
      expect(hLock.byId.get('recording-hotkeys-toggle')!.checked).toBe(true);

      // Failed save returning recordingHotkeysEnabled=false + matching recordingHotkeyError rolls back checkbox even while dirty.
      hLock.byId.get('settings-form')!.dispatch('submit');
      saveDefs[3]!.resolve({
        ok: false,
        error: 'Không đăng ký được phím tắt ghi âm.',
        state: makeState({
          notificationsAvailable: true,
          notesAvailable: true,
          notificationsEnabled: false,
          recordingHotkeysEnabled: false,
          recordingHotkeyError: 'Không đăng ký được phím tắt ghi âm.',
        }),
      });
      await flush();
      expect(hLock.byId.get('recording-hotkeys-toggle')!.checked).toBe(false);
      expect(hLock.byId.get('notify-toggle')!.checked).toBe(true);

      // Backend rollback transition (true -> false with recordingHotkeyError) while dirty also syncs checkbox to false.
      hLock.push(
        makeState({
          notificationsAvailable: true,
          notesAvailable: true,
          recordingHotkeysEnabled: true,
          recordingHotkeyError: null,
        }),
      );
      hLock.byId.get('recording-hotkeys-toggle')!.checked = true;
      hLock.byId.get('recording-hotkeys-toggle')!.dispatch('change');
      hLock.push(
        makeState({
          notificationsAvailable: true,
          notesAvailable: true,
          recordingHotkeysEnabled: false,
          recordingHotkeyError: 'Không đăng ký được phím tắt ghi âm.',
        }),
      );
      expect(hLock.byId.get('recording-hotkeys-toggle')!.checked).toBe(false);
      expect(hLock.byId.get('notify-toggle')!.checked).toBe(true);

      // 5. Malformed nullish/non-object onSettingsState pushes are safely ignored without corrupting scope.
      expect(() => {
        hLock.push(null);
        hLock.push(undefined);
        hLock.push('invalid');
        hLock.push([]);
      }).not.toThrow();
      expect(hLock.byId.get('settings-account')!.textContent).toContain('Tổ chức: acme');
      expect(hLock.byId.get('notify-toggle')!.checked).toBe(true);

      // Mid-save org switch and mid-save sign-out both clear aria-busy cleanly.
      hLock.byId.get('settings-form')!.dispatch('submit');
      expect(hLock.byId.get('settings-save')!.getAttribute('aria-busy')).toBe('true');
      hLock.push(makeState({ orgSlug: 'beta' }));
      expect(hLock.byId.get('settings-save')!.getAttribute('aria-busy')).toBeNull();
      expect(hLock.byId.get('settings-save')!.disabled).toBe(false);

      hLock.byId.get('settings-form')!.dispatch('submit');
      expect(hLock.byId.get('settings-save')!.getAttribute('aria-busy')).toBe('true');
      hLock.push(makeState({ orgSlug: null }));
      expect(hLock.byId.get('settings-save')!.getAttribute('aria-busy')).toBeNull();
      expect(hLock.byId.get('settings-save')!.disabled).toBe(true);
    } finally {
      hLock.cleanup();
    }

    // 6. Synchronous settingsInit() throw enters fallback UI instead of crashing bootSettingsUi().
    const syncInitRef: { current: ReturnType<typeof createHarness> | null } = { current: null };
    try {
      expect(() => {
        syncInitRef.current = createHarness({
          settingsInit: () => {
            throw new Error('sync preload init throw');
          },
        });
      }).not.toThrow();
      await flush();
      expect(syncInitRef.current!.byId.get('settings-error')!.classList.contains('hidden')).toBe(false);
      expect(syncInitRef.current!.byId.get('settings-error')!.textContent).toContain('Không tải được cài đặt');
      expect(syncInitRef.current!.byId.get('settings-save')!.disabled).toBe(true);
      expect(syncInitRef.current!.byId.get('settings-close')!.focused).toBe(true);
    } finally {
      syncInitRef.current?.cleanup();
    }

    // 7. Synchronous auxiliary bridge throws are caught and double-clicks are deduplicated per action.
    let openCalls = 0;
    let reconnectCalls = 0;
    let closeCalls = 0;
    const openDefs: Array<Deferred<void>> = [];
    const reconnectDefs: Array<Deferred<void>> = [];
    const closeDefs: Array<Deferred<void>> = [];
    const hAux = createHarness({
      settingsInit: async () => makeState({ reconnectNeeded: true }),
      settingsOpenWebNotifications: () => {
        openCalls += 1;
        if (openCalls === 1) throw new Error('sync open throw');
        const d = defer<void>();
        openDefs.push(d);
        return d.promise;
      },
      settingsReconnect: () => {
        reconnectCalls += 1;
        if (reconnectCalls === 1) throw new Error('sync reconnect throw');
        const d = defer<void>();
        reconnectDefs.push(d);
        return d.promise;
      },
      settingsClose: () => {
        closeCalls += 1;
        if (closeCalls <= 2) throw new Error('sync close throw');
        const d = defer<void>();
        closeDefs.push(d);
        return d.promise;
      },
    });
    try {
      await flush();
      // Sync throws on all 3 buttons + Escape do not propagate.
      expect(() => hAux.byId.get('open-web-notify-btn')!.dispatch('click')).not.toThrow();
      expect(() => hAux.byId.get('settings-reconnect-btn')!.dispatch('click')).not.toThrow();
      expect(() => hAux.byId.get('settings-close')!.dispatch('click')).not.toThrow();
      expect(openCalls).toBe(1);
      expect(reconnectCalls).toBe(1);
      expect(closeCalls).toBe(1);
      await flush();
      expect(() => hAux.dispatchWindow('keydown', { key: 'Escape' })).not.toThrow();
      expect(closeCalls).toBe(2);
      await flush();

      // Double-clicking while in-flight deduplicates each action independently.
      hAux.byId.get('open-web-notify-btn')!.dispatch('click');
      hAux.byId.get('open-web-notify-btn')!.dispatch('click');
      expect(openCalls).toBe(2);
      hAux.byId.get('settings-reconnect-btn')!.dispatch('click');
      hAux.byId.get('settings-reconnect-btn')!.dispatch('click');
      expect(reconnectCalls).toBe(2);
      hAux.byId.get('settings-close')!.dispatch('click');
      hAux.dispatchWindow('keydown', { key: 'Escape' });
      expect(closeCalls).toBe(3);

      // Once settled, each action unlocks and can run again.
      openDefs[0]!.resolve();
      reconnectDefs[0]!.reject(new Error('async reconnect fail'));
      closeDefs[0]!.resolve();
      await flush();
      hAux.byId.get('open-web-notify-btn')!.dispatch('click');
      hAux.byId.get('settings-reconnect-btn')!.dispatch('click');
      hAux.dispatchWindow('keydown', { key: 'Escape' });
      expect(openCalls).toBe(3);
      expect(reconnectCalls).toBe(3);
      expect(closeCalls).toBe(4);
    } finally {
      hAux.cleanup();
    }
  });

  it('hardens accelerator/state sanitization, prototype-safe aliases, Vietnamese NFD error mapping, and bridge init resilience (#10685)', async () => {
    // 1. formatAcceleratorLabel & isReservedSingleModifierShortcut guards and sanitization.
    expect(formatAcceleratorLabel(null as unknown as string)).toBe('');
    expect(formatAcceleratorLabel(undefined as unknown as string)).toBe('');
    expect(formatAcceleratorLabel(123 as unknown as string)).toBe('');
    expect(formatAcceleratorLabel('Ctrl++A', 'win32')).toBe('Ctrl+A');
    expect(formatAcceleratorLabel('+++', 'win32')).toBe('');
    expect(formatAcceleratorLabel(' + CommandOrControl + \u200B + + Shift + \u202EL + ', 'darwin')).toBe('Cmd+Shift+L');
    expect(formatAcceleratorLabel('\uD800Ctrl+\u{E0001}\u0007Alt+\uFEFFK\uDC00', 'win32')).toBe('Ctrl+Alt+K');
    expect(formatAcceleratorLabel('CommandOrControl+Shift+L', 'linux')).toBe('Ctrl+Shift+L');
    expect(formatAcceleratorLabel('CommandOrControl+Shift+L', 'solaris')).toBe('Ctrl+Shift+L');
    expect(formatAcceleratorLabel('Ctrl+Shift+' + 'e\u0301', 'win32')).toBe('Ctrl+Shift+\u00e9');

    expect(isReservedSingleModifierShortcut(null as unknown as string)).toBe(false);
    expect(isReservedSingleModifierShortcut(undefined as unknown as string)).toBe(false);
    expect(isReservedSingleModifierShortcut(42 as unknown as string)).toBe(false);
    expect(isReservedSingleModifierShortcut({} as unknown as string)).toBe(false);
    expect(isReservedSingleModifierShortcut('Ctrl+\u200BC')).toBe(true);
    expect(isReservedSingleModifierShortcut('Ctrl++Q')).toBe(true);

    // 2. Prototype-safe SPECIAL_KEY_ALIASES and case-insensitive unknown modifiers.
    expect(acceleratorConflictSignature('Ctrl+toString', 'win32')).toBe('Control+TOSTRING');
    expect(acceleratorConflictSignature('Ctrl+constructor', 'win32')).toBe('Control+CONSTRUCTOR');
    expect(acceleratorConflictSignature('Ctrl+__proto__', 'win32')).toBe('Control+__PROTO__');
    expect(acceleratorConflictSignature('Ctrl+valueOf', 'win32')).toBe('Control+VALUEOF');
    expect(acceleratorConflictSignature('Ctrl+Enter', 'win32')).toBe('Control+RETURN');
    expect(acceleratorConflictSignature('Ctrl+Esc', 'win32')).toBe('Control+ESCAPE');
    expect(acceleratorConflictSignature('Ctrl+Spacebar', 'win32')).toBe('Control+SPACE');
    expect(acceleratorConflictSignature(null as unknown as string, 'win32')).toBe('');
    expect(acceleratorConflictSignature('AltGr+M', 'win32')).toBe(acceleratorConflictSignature('altgr+M', 'win32'));
    expect(acceleratorConflictSignature('AltGr+M', 'win32')).toBe('altgr+M');

    expect(
      validateHotkeyConflicts(
        [
          { id: 'quick-add', label: 'Lưu nhanh', value: 'AltGr+M' },
          { id: 'recording-bookmark', label: 'Đánh dấu', value: 'altgr+m' },
        ],
        'win32',
      ),
    ).toMatchObject({ kind: 'duplicate', invalidIds: ['recording-bookmark', 'quick-add'] });

    expect(
      validateHotkeyConflicts(
        [
          { id: 'quick-add', label: 'Lưu nhanh', value: 'Ctrl+toString' },
          { id: 'recording-bookmark', label: 'Đánh dấu', value: 'Ctrl+constructor' },
          { id: 'recording-note', label: 'Ghi chú nhanh', value: 'Ctrl+__proto__' },
        ],
        'win32',
      ),
    ).toBeNull();

    // 3. Collision-free, normalized scopeKeyFor.
    expect(scopeKeyFor({ serverHost: 'a|b', orgSlug: 'c' })).not.toBe(scopeKeyFor({ serverHost: 'a', orgSlug: 'b|c' }));
    expect(scopeKeyFor({ serverHost: ' APP.LUDY.VN\u200B ', orgSlug: ' acme\u202E ' })).toBe(
      scopeKeyFor({ serverHost: 'app.ludy.vn', orgSlug: 'acme' }),
    );
    expect(scopeKeyFor({ serverHost: 'app.ludy.vn', orgSlug: '   \u200B\uFEFF  ' })).toBe(
      scopeKeyFor({ serverHost: 'app.ludy.vn', orgSlug: null }),
    );

    const ALL_IDS = [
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
    ] as const;

    const makeState = (overrides: Partial<SettingsViewState> = {}): SettingsViewState => ({
      orgSlug: 'acme',
      serverHost: 'app.ludy.vn',
      notificationsAvailable: true,
      notesAvailable: true,
      reconnectNeeded: false,
      notificationsEnabled: false,
      quickAddEnabled: true,
      quickAddAccelerator: 'CommandOrControl+Shift+L',
      defaultAccelerator: 'CommandOrControl+Shift+L',
      recordingHotkeysEnabled: true,
      recordingBookmarkAccelerator: 'CommandOrControl+Alt+M',
      recordingNoteAccelerator: 'CommandOrControl+Alt+N',
      recordingPauseAccelerator: 'CommandOrControl+Alt+P',
      defaultRecordingBookmarkAccelerator: 'CommandOrControl+Alt+M',
      defaultRecordingNoteAccelerator: 'CommandOrControl+Alt+N',
      defaultRecordingPauseAccelerator: 'CommandOrControl+Alt+P',
      platform: 'darwin',
      shortcutError: null,
      recordingHotkeyError: null,
      ...overrides,
    });

    const flush = async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    };

    const createHarness = (opts: {
      settingsInit: () => Promise<SettingsViewState | null>;
      settingsSave?: (patch: Record<string, unknown>) => Promise<{ ok: boolean; error?: string; state?: SettingsViewState }>;
      onSettingsStateMode?: 'normal' | 'missing' | 'throws';
    }) => {
      const byId = new Map<string, ReturnType<typeof makeEl>>(ALL_IDS.map((id) => [id, makeEl()]));
      const winListeners = new Map<string, Set<(ev: FakeEvent) => void>>();
      let pushState: ((s: unknown) => void) | null = null;
      let initCalls = 0;

      const g = globalThis as Record<string, unknown>;
      const prevWindow = g.window;
      const prevDocument = g.document;

      const bridge: Record<string, unknown> = {
        settingsInit: () => {
          initCalls += 1;
          return opts.settingsInit();
        },
        settingsSave: opts.settingsSave ?? (async () => ({ ok: true })),
        settingsOpenWebNotifications: async () => undefined,
        settingsReconnect: async () => undefined,
        settingsClose: async () => undefined,
      };
      if (opts.onSettingsStateMode === 'throws') {
        bridge.onSettingsState = () => {
          throw new Error('onSettingsState failed');
        };
      } else if (opts.onSettingsStateMode !== 'missing') {
        bridge.onSettingsState = (cb: (s: unknown) => void) => {
          pushState = cb;
          return () => undefined;
        };
      }

      g.document = { getElementById: (id: string) => byId.get(id) ?? null };
      g.window = {
        ludyDesktopBridge: bridge,
        addEventListener: (type: string, cb: (ev: FakeEvent) => void) => {
          const set = winListeners.get(type) ?? new Set<(ev: FakeEvent) => void>();
          set.add(cb);
          winListeners.set(type, set);
        },
        removeEventListener: (type: string, cb: (ev: FakeEvent) => void) => {
          winListeners.get(type)?.delete(cb);
        },
      };

      bootSettingsUi();

      return {
        byId,
        push: (state: unknown) => pushState?.(state),
        get initCalls() {
          return initCalls;
        },
        windowListenerCount: () => {
          let total = 0;
          for (const set of winListeners.values()) total += set.size;
          return total;
        },
        dispatchWindow: (type: string, ev: Partial<FakeEvent> = {}) => {
          const full: FakeEvent = { preventDefault: () => undefined, ...ev };
          for (const cb of Array.from(winListeners.get(type) ?? [])) cb(full);
        },
        cleanup: () => {
          g.window = prevWindow;
          g.document = prevDocument;
        },
      };
    };

    // 4. Whitespace/invisible-only orgSlug renders signed-out; bidi/control/Unicode-tag/lone-surrogates stripped & bounded.
    const hSan = createHarness({
      settingsInit: async () =>
        makeState({
          orgSlug: '   \u200B\u202E\u{E0001}\uFEFF  ',
          serverHost: '\u202Eapp.\u200Bludy.vn\u0007\uD800',
          recordingHotkeysEnabled: true,
        }),
    });
    try {
      await flush();
      expect(hSan.byId.get('settings-signed-out')!.classList.contains('hidden')).toBe(false);
      expect(hSan.byId.get('settings-save')!.disabled).toBe(true);
      expect(hSan.byId.get('settings-account')!.textContent).toBe('Chưa đăng nhập vào Ludy · Máy chủ: app.ludy.vn');
      expect(hSan.byId.get('recording-hotkeys-status')!.classList.contains('hidden')).toBe(true);

      // Push signed-in state with hostile strings and overlong errors.
      const overlongErr = `Lỗi: ${'x'.repeat(500)}`;
      hSan.push(
        makeState({
          orgSlug: '\u202Eacme\u200B\u{E0041}\u0000\uDC00',
          serverHost: `host-${'h'.repeat(300)}`,
          shortcutError: `\u202E\u200B${overlongErr}`,
          recordingHotkeyError: `\uD800\u0007Phím tắt ghi âm lỗi\u202E`,
        }),
      );
      expect(hSan.byId.get('settings-signed-out')!.classList.contains('hidden')).toBe(true);
      expect(hSan.byId.get('settings-save')!.disabled).toBe(false);
      expect(hSan.byId.get('settings-account')!.textContent).toBe(
        `Tổ chức: acme · Hệ điều hành: macOS · Máy chủ: host-${'h'.repeat(251)}`,
      );
      expect(hSan.byId.get('shortcut-error')!.textContent.length).toBeLessThanOrEqual(320);
      expect(hSan.byId.get('recording-hotkeys-error')!.textContent).toBe('Phím tắt ghi âm lỗi');

      // Malformed SettingsViewState (non-string or separator-only accelerators, non-boolean toggles, invalid platform) never crashes.
      expect(() => {
        hSan.push({
          ...makeState(),
          orgSlug: 'acme',
          platform: 'solaris',
          notificationsEnabled: 'true' as unknown as boolean,
          quickAddEnabled: 1 as unknown as boolean,
          recordingHotkeysEnabled: 'yes' as unknown as boolean,
          quickAddAccelerator: '+++' as unknown as string,
          defaultAccelerator: null as unknown as string,
          recordingBookmarkAccelerator: {} as unknown as string,
          recordingNoteAccelerator: null as unknown as string,
          recordingPauseAccelerator: 99 as unknown as string,
        });
      }).not.toThrow();
      expect(hSan.byId.get('settings-account')!.textContent).toContain('Hệ điều hành: Windows');
      expect(hSan.byId.get('notify-toggle')!.checked).toBe(false);
      expect(hSan.byId.get('quick-add-toggle')!.checked).toBe(false);
      expect(hSan.byId.get('recording-hotkeys-toggle')!.checked).toBe(false);
      expect(hSan.byId.get('quick-add-shortcut')!.value).toBe('Ctrl+Shift+L');
      expect(hSan.byId.get('recording-bookmark-shortcut')!.value).toBe('Ctrl+Alt+M');
      expect(hSan.byId.get('recording-note-shortcut')!.value).toBe('Ctrl+Alt+N');
      expect(hSan.byId.get('recording-pause-shortcut')!.value).toBe('Ctrl+Alt+P');

      // Linux platform is accepted cleanly.
      hSan.push(makeState({ platform: 'linux' }));
      expect(hSan.byId.get('settings-account')!.textContent).toContain('Hệ điều hành: Linux');
      expect(hSan.byId.get('quick-add-shortcut')!.value).toBe('Ctrl+Shift+L');
    } finally {
      hSan.cleanup();
    }

    // 5. Vietnamese NFD save errors highlight and focus the correct input, strip unsafe chars, and match NFD rollback.
    const nextSaveResponses: Array<{ ok: boolean; error?: string; state?: SettingsViewState; onSave?: () => void }> = [];
    const savedPatches: Array<Record<string, unknown>> = [];
    const hNfd = createHarness({
      settingsInit: async () => makeState({ platform: 'darwin' }),
      settingsSave: async (patch) => {
        savedPatches.push(patch);
        const next = nextSaveResponses.shift() ?? { ok: true };
        next.onSave?.();
        return next;
      },
    });
    try {
      await flush();

      // 5a. NFD Đánh dấu error highlights & focuses recording-bookmark-shortcut.
      nextSaveResponses.push({
        ok: false,
        error: `\u200B${'Phím tắt Đánh dấu: không hợp lệ'.normalize('NFD')}\u202E`,
      });
      hNfd.byId.get('settings-form')!.dispatch('submit');
      await flush();
      expect(hNfd.byId.get('recording-bookmark-shortcut')!.getAttribute('aria-invalid')).toBe('true');
      expect(hNfd.byId.get('recording-bookmark-shortcut')!.focused).toBe(true);
      expect(hNfd.byId.get('settings-error')!.textContent).toBe('Phím tắt Đánh dấu: không hợp lệ');

      // 5b. NFD Ghi chú nhanh error highlights & focuses recording-note-shortcut.
      nextSaveResponses.push({
        ok: false,
        error: 'Phím tắt Ghi chú nhanh: bị trùng'.normalize('NFD'),
      });
      hNfd.byId.get('settings-form')!.dispatch('submit');
      await flush();
      expect(hNfd.byId.get('recording-note-shortcut')!.getAttribute('aria-invalid')).toBe('true');
      expect(hNfd.byId.get('recording-note-shortcut')!.focused).toBe(true);

      // 5c. NFD Tạm dừng/Tiếp tục and Bắt đầu/Dừng ghi errors highlight & focus recording-pause-shortcut.
      nextSaveResponses.push({
        ok: false,
        error: 'Phím tắt Tạm dừng/Tiếp tục: đã được sử dụng'.normalize('NFD'),
      });
      hNfd.byId.get('settings-form')!.dispatch('submit');
      await flush();
      expect(hNfd.byId.get('recording-pause-shortcut')!.getAttribute('aria-invalid')).toBe('true');
      expect(hNfd.byId.get('recording-pause-shortcut')!.focused).toBe(true);

      hNfd.byId.get('recording-pause-shortcut')!.removeAttribute('aria-invalid');
      nextSaveResponses.push({
        ok: false,
        error: 'Phím tắt Bắt đầu/Dừng ghi: đã được sử dụng'.normalize('NFD'),
      });
      hNfd.byId.get('settings-form')!.dispatch('submit');
      await flush();
      expect(hNfd.byId.get('recording-pause-shortcut')!.getAttribute('aria-invalid')).toBe('true');
      expect(hNfd.byId.get('recording-pause-shortcut')!.focused).toBe(true);

      // 5d. NFD Thêm nhanh error highlights & focuses quick-add-shortcut.
      nextSaveResponses.push({
        ok: false,
        error: 'Phím tắt Thêm nhanh: thiếu phím bổ trợ'.normalize('NFD'),
      });
      hNfd.byId.get('settings-form')!.dispatch('submit');
      await flush();
      expect(hNfd.byId.get('quick-add-shortcut')!.getAttribute('aria-invalid')).toBe('true');
      expect(hNfd.byId.get('quick-add-shortcut')!.focused).toBe(true);

      // 5d2. NFD res.error matches NFC state.recordingHotkeyError to roll back recordingHotkeysToggle while dirty.
      hNfd.push(makeState({ recordingHotkeysEnabled: false, recordingHotkeyError: null }));
      hNfd.byId.get('recording-hotkeys-toggle')!.checked = true;
      hNfd.byId.get('recording-hotkeys-toggle')!.dispatch('change');
      nextSaveResponses.push({
        ok: false,
        error: 'Không đăng ký được phím tắt ghi âm.'.normalize('NFD'),
        state: makeState({
          recordingHotkeysEnabled: false,
          recordingHotkeyError: 'Không đăng ký được phím tắt ghi âm.',
        }),
      });
      hNfd.byId.get('settings-form')!.dispatch('submit');
      await flush();
      expect(hNfd.byId.get('recording-hotkeys-toggle')!.checked).toBe(false);

      // 5e. valueToSave() strips invisible/bidi/tag/lone-surrogate characters before settingsSave,
      // and successful save with omitted res.state clears stale conflict preview and invalid markers injected mid-save.
      hNfd.byId.get('quick-add-shortcut')!.value = '  Ctrl+\u200BShift+\u202E\u{E0041}K\uD800  ';
      hNfd.byId.get('quick-add-shortcut')!.dispatch('input');
      nextSaveResponses.push({
        ok: true,
        onSave: () => {
          hNfd.byId.get('quick-add-shortcut')!.setAttribute('aria-invalid', 'true');
          hNfd.byId.get('hotkey-conflict-preview')!.textContent = 'Stale conflict';
          hNfd.byId.get('hotkey-conflict-preview')!.classList.remove('hidden');
        },
      });
      hNfd.byId.get('settings-form')!.dispatch('submit');
      await flush();
      expect(savedPatches[savedPatches.length - 1]?.quickAddAccelerator).toBe('Ctrl+Shift+K');
      expect(hNfd.byId.get('quick-add-shortcut')!.getAttribute('aria-invalid')).toBeNull();
      expect(hNfd.byId.get('hotkey-conflict-preview')!.classList.contains('hidden')).toBe(true);
      expect(hNfd.byId.get('hotkey-conflict-preview')!.textContent).toBe('');
      expect(hNfd.byId.get('settings-status')!.textContent).toBe('Đã lưu cài đặt.');

      // 5f. Platform change while dirty (preserveEdits=true) refreshes conflict preview immediately.
      hNfd.push(makeState({ platform: 'darwin', recordingBookmarkAccelerator: 'CommandOrControl+Alt+M' }));
      hNfd.byId.get('quick-add-shortcut')!.value = 'Control+Alt+M';
      hNfd.byId.get('quick-add-shortcut')!.dispatch('input');
      // Distinct on darwin (Control+Alt+M vs Command+Alt+M).
      expect(hNfd.byId.get('hotkey-conflict-preview')!.classList.contains('hidden')).toBe(true);
      // Push win32 while dirty -> Control+Alt+M collides with CommandOrControl+Alt+M.
      hNfd.push(makeState({ platform: 'win32', recordingBookmarkAccelerator: 'CommandOrControl+Alt+M' }));
      expect(hNfd.byId.get('quick-add-shortcut')!.value).toBe('Control+Alt+M');
      expect(hNfd.byId.get('hotkey-conflict-preview')!.classList.contains('hidden')).toBe(false);
      expect(hNfd.byId.get('quick-add-shortcut')!.getAttribute('aria-invalid')).toBe('true');
      expect(hNfd.byId.get('recording-bookmark-shortcut')!.getAttribute('aria-invalid')).toBe('true');

      // Switching org triggers resetTransientState and clears hotkeyConflictPreviewBox.
      hNfd.push(makeState({ orgSlug: 'beta', platform: 'win32' }));
      expect(hNfd.byId.get('hotkey-conflict-preview')!.classList.contains('hidden')).toBe(true);
      expect(hNfd.byId.get('hotkey-conflict-preview')!.textContent).toBe('');
      expect(hNfd.byId.get('quick-add-shortcut')!.getAttribute('aria-invalid')).toBeNull();

      // Save returning whitespace-only orgSlug treats user as signed out without showing saved banner.
      nextSaveResponses.push({
        ok: true,
        state: makeState({ orgSlug: '   \u200B  ' }),
      });
      hNfd.byId.get('settings-form')!.dispatch('submit');
      await flush();
      expect(hNfd.byId.get('settings-signed-out')!.classList.contains('hidden')).toBe(false);
      expect(hNfd.byId.get('settings-status')!.classList.contains('hidden')).toBe(true);
    } finally {
      hNfd.cleanup();
    }

    // 6. Missing or throwing bridge.onSettingsState does not abort bootSettingsUi, unload hooks, or settingsInit().
    const missingRef: { current: ReturnType<typeof createHarness> | null } = { current: null };
    try {
      expect(() => {
        missingRef.current = createHarness({
          settingsInit: async () => makeState({ orgSlug: 'missing-hook-org' }),
          onSettingsStateMode: 'missing',
        });
      }).not.toThrow();
      await flush();
      expect(missingRef.current!.initCalls).toBe(1);
      expect(missingRef.current!.byId.get('settings-account')!.textContent).toContain('Tổ chức: missing-hook-org');
      expect(missingRef.current!.windowListenerCount()).toBe(3);
      missingRef.current!.dispatchWindow('pagehide');
      expect(missingRef.current!.windowListenerCount()).toBe(0);
    } finally {
      missingRef.current?.cleanup();
    }

    const throwingRef: { current: ReturnType<typeof createHarness> | null } = { current: null };
    try {
      expect(() => {
        throwingRef.current = createHarness({
          settingsInit: async () => makeState({ orgSlug: 'throwing-hook-org' }),
          onSettingsStateMode: 'throws',
        });
      }).not.toThrow();
      await flush();
      expect(throwingRef.current!.initCalls).toBe(1);
      expect(throwingRef.current!.byId.get('settings-account')!.textContent).toContain('Tổ chức: throwing-hook-org');
      expect(throwingRef.current!.windowListenerCount()).toBe(3);
      expect(() => throwingRef.current!.dispatchWindow('pagehide')).not.toThrow();
      expect(throwingRef.current!.windowListenerCount()).toBe(0);
    } finally {
      throwingRef.current?.cleanup();
    }
  });
});
