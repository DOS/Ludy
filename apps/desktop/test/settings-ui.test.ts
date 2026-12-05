// SPDX-License-Identifier: AGPL-3.0-only
// DOM and keyboard-shortcut unit tests for Settings window (shortcut capture, OS reserved keys, Option+key, serverHost, signed-out UX).
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  bootSettingsUi,
  formatAcceleratorLabel,
  isReservedSingleModifierShortcut,
  keyFromKeyboardEvent,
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
});
