// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for settings-ui hardening (#11354): re-boot disposal, re-entrant unsubscribe,
// missing DOM guards, focus rescue, reconnectBtn gating, getter-safe IPC reads, bridge method
// guards, accelerator signature/canonical round-trip/conflict guards, Escape guards, and userId scope.
import { describe, expect, it } from 'vitest';
import {
  acceleratorConflictSignature,
  bootSettingsUi,
  safeReadProp,
  scopeKeyFor,
  validateHotkeyConflicts,
  type SettingsViewState,
} from '../src/capture/ui/settings-ui.ts';

interface FakeEvent {
  preventDefault(): void;
  defaultPrevented?: boolean;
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

const REQUIRED_IDS = [
  'settings-heading',
  'settings-account',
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
] as const;

interface FakeDocRef {
  activeElement: FakeEl | null;
}

interface FakeEl {
  id: string;
  value: string;
  textContent: string;
  checked: boolean;
  disabled: boolean;
  hidden: boolean;
  readonly focusCount: number;
  setAttribute(name: string, val: string): void;
  removeAttribute(name: string): void;
  getAttribute(name: string): string | null;
  focus(): void;
  classList: {
    add(c: string): void;
    remove(c: string): void;
    contains(c: string): boolean;
  };
  addEventListener(type: string, cb: (ev: FakeEvent) => void): void;
  removeEventListener(type: string, cb: (ev: FakeEvent) => void): void;
  listenerCount(type?: string): number;
  dispatch(type: string, ev?: Partial<FakeEvent>): boolean;
}

function makeEl(id: string, docRef: FakeDocRef): FakeEl {
  const listeners = new Map<string, Array<(ev: FakeEvent) => void>>();
  const classes = new Set<string>();
  const attrs = new Map<string, string>();
  let focusCount = 0;
  const el: FakeEl = {
    id,
    value: '',
    textContent: '',
    checked: false,
    disabled: false,
    hidden: false,
    get focusCount() {
      return focusCount;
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
      focusCount += 1;
      docRef.activeElement = el;
    },
    classList: {
      add: (c: string) => {
        classes.add(c);
      },
      remove: (c: string) => {
        classes.delete(c);
      },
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
      let prevented = ev.defaultPrevented === true;
      const full: FakeEvent = {
        ...ev,
        get defaultPrevented() {
          return prevented;
        },
        preventDefault: () => {
          prevented = true;
        },
      };
      for (const cb of Array.from(listeners.get(type) ?? [])) cb(full);
      return prevented;
    },
  };
  return el;
}

function makeState(overrides: Partial<SettingsViewState> = {}): SettingsViewState {
  return {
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
  };
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function defer<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 10));
}

interface TestHarness {
  readonly byId: Map<string, FakeEl>;
  readonly docRef: FakeDocRef;
  readonly doc: {
    activeElement: FakeEl | null;
    getElementById(id: string): FakeEl | null;
  };
  readonly win: Record<string, unknown>;
  readonly dispose: (() => void) | null;
  push(state: unknown): void;
  dispatchWindow(type: string, ev?: Partial<FakeEvent>): boolean;
  windowListenerCount(): number;
  readonly unsubscribeCount: number;
  cleanup(): void;
}

function createHarness(opts: {
  omitIds?: readonly string[];
  bridge?: Record<string, unknown> | null;
  settingsInit?: () => Promise<unknown>;
  settingsSave?: (patch: Record<string, unknown>) => Promise<unknown>;
  settingsOpenWebNotifications?: () => Promise<void>;
  settingsReconnect?: () => Promise<void>;
  settingsClose?: () => Promise<void>;
  onSettingsState?: (cb: (s: unknown) => void) => () => void;
  autoBoot?: boolean;
}): TestHarness {
  const omit = new Set(opts.omitIds ?? []);
  const docRef: FakeDocRef = { activeElement: null };
  const byId = new Map<string, FakeEl>();
  for (const id of ALL_IDS) {
    if (!omit.has(id)) {
      byId.set(id, makeEl(id, docRef));
    }
  }
  const winListeners = new Map<string, Set<(ev: FakeEvent) => void>>();
  let pushState: ((s: unknown) => void) | null = null;
  let unsubscribeCount = 0;

  const g = globalThis as Record<string, unknown>;
  const prevWindow = g.window;
  const prevDocument = g.document;

  const defaultBridge: Record<string, unknown> = {
    settingsInit: opts.settingsInit ?? (async () => makeState()),
    settingsSave: opts.settingsSave ?? (async () => ({ ok: true })),
    settingsOpenWebNotifications: opts.settingsOpenWebNotifications ?? (async () => undefined),
    settingsReconnect: opts.settingsReconnect ?? (async () => undefined),
    settingsClose: opts.settingsClose ?? (async () => undefined),
    onSettingsState:
      opts.onSettingsState ??
      ((cb: (s: unknown) => void) => {
        pushState = cb;
        return () => {
          unsubscribeCount += 1;
        };
      }),
  };

  const doc = {
    get activeElement() {
      return docRef.activeElement;
    },
    set activeElement(el: FakeEl | null) {
      docRef.activeElement = el;
    },
    getElementById: (id: string) => byId.get(id) ?? null,
  };

  const win: Record<string, unknown> = {
    ludyDesktopBridge: opts.bridge === undefined ? defaultBridge : opts.bridge,
    addEventListener: (type: string, cb: (ev: FakeEvent) => void) => {
      const set = winListeners.get(type) ?? new Set<(ev: FakeEvent) => void>();
      set.add(cb);
      winListeners.set(type, set);
    },
    removeEventListener: (type: string, cb: (ev: FakeEvent) => void) => {
      winListeners.get(type)?.delete(cb);
    },
  };

  g.document = doc;
  g.window = win;

  const dispose = opts.autoBoot === false ? null : bootSettingsUi();

  return {
    byId,
    docRef,
    doc,
    win,
    dispose,
    push: (state: unknown) => pushState?.(state),
    dispatchWindow: (type: string, ev: Partial<FakeEvent> = {}) => {
      let prevented = ev.defaultPrevented === true;
      const full: FakeEvent = {
        ...ev,
        get defaultPrevented() {
          return prevented;
        },
        preventDefault: () => {
          prevented = true;
        },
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
}

describe('settings-ui hardening (#11354)', () => {
  it('disposes prior instance on re-boot, invokes unsubscribe on re-entrant teardown, and guards missing DOM nodes', async () => {
    // 1. Re-booting bootSettingsUi() disposes prior instance before binding listeners.
    let unsubCount = 0;
    let closeCalls = 0;
    const h = createHarness({
      autoBoot: false,
      settingsClose: async () => {
        closeCalls += 1;
      },
      onSettingsState: () => {
        return () => {
          unsubCount += 1;
        };
      },
    });
    try {
      const dispose1 = bootSettingsUi();
      await flush();
      expect(h.windowListenerCount()).toBe(3);
      expect(h.byId.get('settings-form')!.listenerCount('submit')).toBe(1);
      expect(h.byId.get('settings-close')!.listenerCount('click')).toBe(1);

      const dispose2 = bootSettingsUi();
      await flush();
      expect(unsubCount).toBe(1);
      expect(h.windowListenerCount()).toBe(3);
      expect(h.byId.get('settings-form')!.listenerCount('submit')).toBe(1);
      expect(h.byId.get('settings-close')!.listenerCount('click')).toBe(1);
      expect(h.byId.get('quick-add-shortcut')!.listenerCount()).toBe(2);

      // Calling old disposer is a no-op and must not disturb the second instance.
      dispose1();
      expect(unsubCount).toBe(1);
      expect(h.windowListenerCount()).toBe(3);
      h.byId.get('settings-close')!.dispatch('click');
      expect(closeCalls).toBe(1);

      // Calling active disposer cleans up all listeners and unsubscribes once.
      dispose2();
      dispose2();
      expect(unsubCount).toBe(2);
      expect(h.windowListenerCount()).toBe(0);
      for (const id of ALL_IDS) {
        expect(h.byId.get(id)!.listenerCount()).toBe(0);
      }
    } finally {
      h.cleanup();
    }

    // 2. Re-entrant dispose() during bridge.onSettingsState() immediately invokes returned unsubscribe in try/catch.
    let reentrantUnsubCalls = 0;
    let initCallsAfterReentrant = 0;
    const hReentrant = createHarness({
      autoBoot: false,
      settingsInit: async () => {
        initCallsAfterReentrant += 1;
        return makeState();
      },
      onSettingsState: () => {
        // Synchronously trigger pagehide while onSettingsState is still executing.
        hReentrant.dispatchWindow('pagehide');
        return () => {
          reentrantUnsubCalls += 1;
          throw new Error('teardown error should be swallowed');
        };
      },
    });
    try {
      expect(() => bootSettingsUi()).not.toThrow();
      await flush();
      expect(reentrantUnsubCalls).toBe(1);
      expect(initCallsAfterReentrant).toBe(0);
      expect(hReentrant.windowListenerCount()).toBe(0);
    } finally {
      hReentrant.cleanup();
    }

    // 3. Re-entrant bootSettingsUi() inside onSettingsState() disposes outer and cleans up outer unsubscribe.
    let outerUnsubCalls = 0;
    let innerUnsubCalls = 0;
    let subIndex = 0;
    const hNestedBoot = createHarness({
      autoBoot: false,
      onSettingsState: () => {
        subIndex += 1;
        if (subIndex === 1) {
          bootSettingsUi();
          return () => {
            outerUnsubCalls += 1;
          };
        }
        return () => {
          innerUnsubCalls += 1;
        };
      },
    });
    try {
      bootSettingsUi();
      await flush();
      expect(outerUnsubCalls).toBe(1);
      expect(innerUnsubCalls).toBe(0);
      expect(hNestedBoot.windowListenerCount()).toBe(3);
      hNestedBoot.dispatchWindow('pagehide');
      expect(innerUnsubCalls).toBe(1);
      expect(hNestedBoot.windowListenerCount()).toBe(0);
    } finally {
      hNestedBoot.cleanup();
    }

    // 4. Missing any required DOM element aborts cleanly without throwing or binding listeners.
    for (const missingId of REQUIRED_IDS) {
      let subscribeCalled = false;
      let initCalled = false;
      const hMissing = createHarness({
        omitIds: [missingId],
        autoBoot: false,
        onSettingsState: () => {
          subscribeCalled = true;
          return () => undefined;
        },
        settingsInit: async () => {
          initCalled = true;
          return makeState();
        },
      });
      try {
        let disposeFn: (() => void) | null = null;
        expect(() => {
          disposeFn = bootSettingsUi();
        }).not.toThrow();
        await flush();
        expect(subscribeCalled).toBe(false);
        expect(initCalled).toBe(false);
        expect(hMissing.windowListenerCount()).toBe(0);
        expect(() => disposeFn?.()).not.toThrow();
      } finally {
        hMissing.cleanup();
      }
    }
  });

  it('gates reconnectBtn when signed out, busy, or hidden, and rescues focus on sign-out or hide/disable', async () => {
    let reconnectCalls = 0;
    const saveQueue: Array<Deferred<{ ok: boolean; state?: SettingsViewState }>> = [];
    const h = createHarness({
      settingsInit: async () => makeState({ reconnectNeeded: false, notificationsAvailable: true }),
      settingsReconnect: async () => {
        reconnectCalls += 1;
      },
      settingsSave: () => {
        const d = defer<{ ok: boolean; state?: SettingsViewState }>();
        saveQueue.push(d);
        return d.promise;
      },
    });
    try {
      await flush();

      const reconnectBox = h.byId.get('settings-reconnect-box')!;
      const reconnectBtn = h.byId.get('settings-reconnect-btn')!;
      const notifyToggle = h.byId.get('notify-toggle')!;
      const shortcutInput = h.byId.get('quick-add-shortcut')!;
      const closeBtn = h.byId.get('settings-close')!;
      const headingEl = h.byId.get('settings-heading')!;

      // When reconnectNeeded=false, reconnectBox is hidden and reconnectBtn is disabled and blocked.
      expect(reconnectBox.classList.contains('hidden')).toBe(true);
      expect(reconnectBtn.disabled).toBe(true);
      reconnectBtn.dispatch('click');
      expect(reconnectCalls).toBe(0);

      // Showing reconnectBox enables reconnectBtn and permits clicking.
      h.push(makeState({ reconnectNeeded: true, notificationsAvailable: true }));
      expect(reconnectBox.classList.contains('hidden')).toBe(false);
      expect(reconnectBtn.disabled).toBe(false);
      reconnectBtn.dispatch('click');
      expect(reconnectCalls).toBe(1);
      await flush();

      // While saving (busy=true), reconnectBtn is disabled and clicks are blocked.
      h.byId.get('settings-form')!.dispatch('submit');
      expect(reconnectBtn.disabled).toBe(true);
      reconnectBtn.dispatch('click');
      expect(reconnectCalls).toBe(1);
      saveQueue[0]!.resolve({ ok: true, state: makeState({ reconnectNeeded: true }) });
      await flush();
      expect(reconnectBtn.disabled).toBe(false);

      // Focus rescue when reconnectBox hides while activeElement is reconnectBtn.
      reconnectBtn.focus();
      expect(h.docRef.activeElement).toBe(reconnectBtn);
      h.push(makeState({ reconnectNeeded: false, notificationsAvailable: true }));
      expect(reconnectBox.classList.contains('hidden')).toBe(true);
      expect(reconnectBtn.disabled).toBe(true);
      expect(h.docRef.activeElement).toBe(closeBtn);

      // Focus rescue when notifyToggle becomes disabled while focused.
      notifyToggle.focus();
      expect(h.docRef.activeElement).toBe(notifyToggle);
      h.push(makeState({ reconnectNeeded: false, notificationsAvailable: false }));
      expect(notifyToggle.disabled).toBe(true);
      expect(h.docRef.activeElement).toBe(closeBtn);

      // Focus rescue on sign-out moves focus off disabled inputs to closeBtn.
      shortcutInput.focus();
      expect(h.docRef.activeElement).toBe(shortcutInput);
      h.push(makeState({ orgSlug: null }));
      expect(shortcutInput.disabled).toBe(true);
      expect(reconnectBtn.disabled).toBe(true);
      expect(h.docRef.activeElement).toBe(closeBtn);

      // Clicking reconnectBtn while signed out is blocked even if hidden class is removed externally.
      reconnectBox.classList.remove('hidden');
      reconnectBtn.dispatch('click');
      expect(reconnectCalls).toBe(1);

      // Fallback focus rescue to headingEl when closeBtn is disabled on sign-out.
      h.push(makeState({ orgSlug: 'acme', notificationsAvailable: true }));
      shortcutInput.focus();
      closeBtn.disabled = true;
      h.push(makeState({ orgSlug: null }));
      expect(h.docRef.activeElement).toBe(headingEl);
    } finally {
      h.cleanup();
    }
  });

  it('uses getter-safe IPC reads and guards missing bridge methods without crashing', async () => {
    // 1. safeReadProp and scopeKeyFor tolerate throwing getters and revoked Proxies.
    const throwingObj = Object.defineProperty({}, 'orgSlug', {
      enumerable: true,
      get() {
        throw new Error('hostile getter');
      },
    });
    expect(safeReadProp(throwingObj, 'orgSlug')).toBeUndefined();
    expect(safeReadProp(null, 'orgSlug')).toBeUndefined();
    expect(safeReadProp({ orgSlug: 'acme' }, 'orgSlug')).toBe('acme');

    const { proxy: revokedProxy, revoke } = Proxy.revocable({ orgSlug: 'acme', serverHost: 'app.ludy.vn' }, {});
    revoke();
    expect(safeReadProp(revokedProxy, 'orgSlug')).toBeUndefined();
    expect(() => scopeKeyFor(throwingObj as unknown as SettingsViewState)).not.toThrow();
    expect(() => scopeKeyFor(revokedProxy as unknown as SettingsViewState)).not.toThrow();

    // 2. Throwing getters on init, pushed, and save IPC payloads never crash or leave half-rendered UI.
    const hostileInit = {
      ...makeState({ orgSlug: 'acme', serverHost: 'app.ludy.vn', platform: 'darwin' }),
    };
    Object.defineProperty(hostileInit, 'quickAddAccelerator', {
      enumerable: true,
      get() {
        throw new Error('boom accelerator');
      },
    });
    const saveResponses: unknown[] = [];
    const h = createHarness({
      settingsInit: async () => hostileInit,
      settingsSave: async () => saveResponses.shift() ?? { ok: true },
    });
    try {
      await flush();
      expect(h.byId.get('settings-account')!.textContent).toContain('Tổ chức: acme');
      expect(h.byId.get('quick-add-shortcut')!.value).toBe('Cmd+Shift+L');
      expect(h.byId.get('settings-save')!.disabled).toBe(false);

      // Pushed state with throwing orgSlug fails closed to signed-out cleanly.
      const hostilePush = { ...makeState({ serverHost: 'app.ludy.vn' }) };
      Object.defineProperty(hostilePush, 'orgSlug', {
        enumerable: true,
        get() {
          throw new Error('boom orgSlug');
        },
      });
      expect(() => h.push(hostilePush)).not.toThrow();
      expect(h.byId.get('settings-signed-out')!.classList.contains('hidden')).toBe(false);
      expect(h.byId.get('settings-save')!.disabled).toBe(true);

      // Restore signed-in, then return a save response with throwing ok/error/state getters.
      h.push(makeState({ orgSlug: 'acme' }));
      const hostileSaveRes: Record<string, unknown> = {};
      Object.defineProperty(hostileSaveRes, 'ok', {
        get() {
          throw new Error('boom ok');
        },
      });
      Object.defineProperty(hostileSaveRes, 'error', {
        get() {
          throw new Error('boom error');
        },
      });
      Object.defineProperty(hostileSaveRes, 'state', {
        get() {
          throw new Error('boom state');
        },
      });
      saveResponses.push(hostileSaveRes);
      h.byId.get('settings-form')!.dispatch('submit');
      await flush();
      expect(h.byId.get('settings-error')!.classList.contains('hidden')).toBe(false);
      expect(h.byId.get('settings-error')!.textContent).toContain('Không lưu được cài đặt');
      expect(h.byId.get('settings-save')!.disabled).toBe(false);
      expect(h.byId.get('settings-save')!.getAttribute('aria-busy')).toBeNull();
    } finally {
      h.cleanup();
    }

    // 3. Missing settingsInit enters fallback error state cleanly.
    const hNoInit = createHarness({
      bridge: {
        onSettingsState: () => () => undefined,
      },
    });
    try {
      await flush();
      expect(hNoInit.byId.get('settings-error')!.classList.contains('hidden')).toBe(false);
      expect(hNoInit.byId.get('settings-error')!.textContent).toContain('Không tải được cài đặt');
      expect(hNoInit.byId.get('settings-save')!.disabled).toBe(true);
      expect(hNoInit.docRef.activeElement).toBe(hNoInit.byId.get('settings-close'));
    } finally {
      hNoInit.cleanup();
    }

    // 4. Missing settingsSave / auxiliary methods fail cleanly without throwing or locking controls.
    const hMissingMethods = createHarness({
      bridge: {
        settingsInit: async () => makeState({ reconnectNeeded: true }),
        onSettingsState: () => () => undefined,
      },
    });
    try {
      await flush();
      expect(hMissingMethods.byId.get('settings-save')!.disabled).toBe(false);
      expect(() => hMissingMethods.byId.get('open-web-notify-btn')!.dispatch('click')).not.toThrow();
      expect(() => hMissingMethods.byId.get('settings-reconnect-btn')!.dispatch('click')).not.toThrow();
      expect(() => hMissingMethods.byId.get('settings-close')!.dispatch('click')).not.toThrow();
      expect(() => hMissingMethods.dispatchWindow('keydown', { key: 'Escape' })).not.toThrow();

      hMissingMethods.byId.get('settings-form')!.dispatch('submit');
      await flush();
      expect(hMissingMethods.byId.get('settings-error')!.classList.contains('hidden')).toBe(false);
      expect(hMissingMethods.byId.get('settings-error')!.textContent).toContain('Không lưu được cài đặt');
      expect(hMissingMethods.byId.get('settings-save')!.disabled).toBe(false);
      expect(hMissingMethods.byId.get('settings-save')!.getAttribute('aria-busy')).toBeNull();
    } finally {
      hMissingMethods.cleanup();
    }
  });

  it('rejects trailing-plus/modifier-only accelerator signatures, preserves canonical shortcuts around whitespace, and guards malformed conflict inputs', async () => {
    // 1. Trailing-plus and modifier-only accelerators return empty signature instead of fake main key.
    for (const malformed of [
      'CommandOrControl+Shift+',
      'CommandOrControl+Shift+   ',
      'CommandOrControl+Shift',
      'Ctrl+Alt',
      'Cmd+Option',
      'Shift',
      'CommandOrControl',
      'Ctrl+L+',
      '+++',
    ]) {
      expect(acceleratorConflictSignature(malformed, 'win32')).toBe('');
      expect(acceleratorConflictSignature(malformed, 'darwin')).toBe('');
    }

    // Incomplete trailing-plus accelerators must not falsely collide with each other.
    expect(
      validateHotkeyConflicts(
        [
          { id: 'quick-add', label: 'Lưu nhanh', value: 'CommandOrControl+Shift+' },
          { id: 'recording-bookmark', label: 'Đánh dấu', value: 'Ctrl+Shift+' },
        ],
        'win32',
      ),
    ).toBeNull();

    // 2. Non-array fields and malformed entries never throw in validateHotkeyConflicts.
    expect(validateHotkeyConflicts(null as unknown as [])).toBeNull();
    expect(validateHotkeyConflicts(undefined as unknown as [])).toBeNull();
    expect(validateHotkeyConflicts('CommandOrControl+Shift+L' as unknown as [])).toBeNull();
    expect(validateHotkeyConflicts(123 as unknown as [])).toBeNull();
    expect(validateHotkeyConflicts({} as unknown as [])).toBeNull();

    const throwingEntry = Object.defineProperty({ id: 'bad', label: 'Bad' }, 'value', {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    });
    expect(
      validateHotkeyConflicts(
        [
          null,
          undefined,
          42,
          [],
          {},
          { id: '', label: 'Empty', value: 'Ctrl+C' },
          { id: 123, label: 'Num', value: 'Ctrl+C' },
          throwingEntry,
          { id: 'quick-add', label: 'Lưu nhanh', value: 'Control+Alt+M' },
          { id: 'recording-bookmark', label: 'Đánh dấu', value: 'CommandOrControl+Alt+M' },
        ] as unknown as Parameters<typeof validateHotkeyConflicts>[0],
        'win32',
      ),
    ).toMatchObject({ kind: 'duplicate', invalidIds: ['recording-bookmark', 'quick-add'] });

    // 3. Pasted surrounding whitespace around displayed shortcut preserves canonical CommandOrControl+... on save.
    const savedPatches: Array<Record<string, unknown>> = [];
    const h = createHarness({
      settingsInit: async () =>
        makeState({
          platform: 'darwin',
          quickAddAccelerator: 'CommandOrControl+Shift+L',
          recordingBookmarkAccelerator: 'CommandOrControl+Alt+M',
        }),
      settingsSave: async (patch) => {
        savedPatches.push(patch);
        return { ok: true, state: { ...makeState({ platform: 'darwin' }), ...patch } };
      },
    });
    try {
      await flush();
      expect(h.byId.get('quick-add-shortcut')!.value).toBe('Cmd+Shift+L');
      expect(h.byId.get('recording-bookmark-shortcut')!.value).toBe('Cmd+Option+M');

      h.byId.get('quick-add-shortcut')!.value = '   Cmd+Shift+L   ';
      h.byId.get('recording-bookmark-shortcut')!.value = '  \u200BCmd+Option+M  ';
      h.byId.get('settings-form')!.dispatch('submit');
      await flush();

      expect(savedPatches).toHaveLength(1);
      expect(savedPatches[0]).toMatchObject({
        quickAddAccelerator: 'CommandOrControl+Shift+L',
        recordingBookmarkAccelerator: 'CommandOrControl+Alt+M',
      });
    } finally {
      h.cleanup();
    }
  });

  it('ignores modified or defaultPrevented Escape and isolates dirty state across same-org userId switches', async () => {
    // 1. scopeKeyFor preserves existing output when userId is omitted/null and isolates distinct userIds.
    expect(scopeKeyFor({ serverHost: 'app.ludy.vn', orgSlug: 'acme' })).toBe(
      JSON.stringify(['app.ludy.vn', 'acme']),
    );
    expect(scopeKeyFor({ serverHost: 'app.ludy.vn', orgSlug: 'acme', userId: null })).toBe(
      JSON.stringify(['app.ludy.vn', 'acme']),
    );
    expect(scopeKeyFor({ serverHost: 'app.ludy.vn', orgSlug: 'acme', userId: '   \u200B  ' })).toBe(
      JSON.stringify(['app.ludy.vn', 'acme']),
    );
    expect(scopeKeyFor({ serverHost: 'app.ludy.vn', orgSlug: 'acme', userId: 'user-1' })).not.toBe(
      scopeKeyFor({ serverHost: 'app.ludy.vn', orgSlug: 'acme', userId: 'user-2' }),
    );
    expect(scopeKeyFor({ serverHost: 'app.ludy.vn', orgSlug: 'acme', userId: ' user-1\u202E ' })).toBe(
      scopeKeyFor({ serverHost: 'app.ludy.vn', orgSlug: 'acme', userId: 'user-1' }),
    );

    // 2. Escape ignores defaultPrevented and modifier combos; userId switch within same org resets dirty edits/errors.
    let closeCalls = 0;
    const saveQueue: Array<Deferred<{ ok: boolean; state?: SettingsViewState }>> = [];
    const userA = makeState({
      orgSlug: 'acme',
      serverHost: 'app.ludy.vn',
      userId: 'user-a',
      notificationsEnabled: false,
      quickAddAccelerator: 'CommandOrControl+Shift+A',
    });
    const userB = makeState({
      orgSlug: 'acme',
      serverHost: 'app.ludy.vn',
      userId: 'user-b',
      notificationsEnabled: true,
      quickAddAccelerator: 'CommandOrControl+Shift+B',
    });
    const h = createHarness({
      settingsInit: async () => userA,
      settingsClose: async () => {
        closeCalls += 1;
      },
      settingsSave: () => {
        const d = defer<{ ok: boolean; state?: SettingsViewState }>();
        saveQueue.push(d);
        return d.promise;
      },
    });
    try {
      await flush();

      // Escape with defaultPrevented or any modifier key is ignored.
      expect(h.dispatchWindow('keydown', { key: 'Escape', defaultPrevented: true })).toBe(true);
      expect(h.dispatchWindow('keydown', { key: 'Escape', ctrlKey: true })).toBe(false);
      expect(h.dispatchWindow('keydown', { key: 'Escape', metaKey: true })).toBe(false);
      expect(h.dispatchWindow('keydown', { key: 'Escape', altKey: true })).toBe(false);
      expect(h.dispatchWindow('keydown', { key: 'Escape', shiftKey: true })).toBe(false);
      expect(closeCalls).toBe(0);

      // Plain Escape still closes.
      expect(h.dispatchWindow('keydown', { key: 'Escape' })).toBe(true);
      expect(closeCalls).toBe(1);
      await flush();

      // Make userA dirty with an invalid shortcut and error/status banners, plus start a save.
      h.byId.get('notify-toggle')!.checked = true;
      h.byId.get('notify-toggle')!.dispatch('change');
      h.byId.get('quick-add-shortcut')!.value = 'Cmd+C';
      h.byId.get('quick-add-shortcut')!.dispatch('input');
      h.byId.get('settings-form')!.dispatch('submit');
      await flush();
      expect(h.byId.get('quick-add-shortcut')!.getAttribute('aria-invalid')).toBe('true');
      expect(h.byId.get('settings-error')!.classList.contains('hidden')).toBe(false);

      // Same-user push preserves unsaved edits.
      h.push({ ...userA, notificationsEnabled: false });
      expect(h.byId.get('notify-toggle')!.checked).toBe(true);
      expect(h.byId.get('quick-add-shortcut')!.value).toBe('Cmd+C');

      // Switching userId within the same orgSlug + serverHost resets dirty edits, banners, and aria-invalid.
      h.push(userB);
      expect(h.byId.get('notify-toggle')!.checked).toBe(true);
      expect(h.byId.get('quick-add-shortcut')!.value).toBe('Cmd+Shift+B');
      expect(h.byId.get('quick-add-shortcut')!.getAttribute('aria-invalid')).toBeNull();
      expect(h.byId.get('settings-error')!.classList.contains('hidden')).toBe(true);
      expect(h.byId.get('settings-status')!.classList.contains('hidden')).toBe(true);

      // Clean userB accepts subsequent pushes, and stale in-flight save from userB after switching back to userA is ignored.
      h.byId.get('settings-form')!.dispatch('submit');
      expect(saveQueue).toHaveLength(1);
      h.push(userA);
      saveQueue[0]!.resolve({ ok: true, state: userB });
      await flush();
      expect(h.byId.get('quick-add-shortcut')!.value).toBe('Cmd+Shift+A');
      expect(h.byId.get('settings-status')!.classList.contains('hidden')).toBe(true);
    } finally {
      h.cleanup();
    }
  });
});
