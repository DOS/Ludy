// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for mic permission page and popup disclosure state hardening (#11254).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { bootMicPage, createChromeTabClosers, type MicPageDeps } from '../src/mic.ts';
import {
  applyPopupDisclosureState,
  createPopupDisclosureController,
  type PopupDisclosureBodyTarget,
  type PopupDisclosureDocumentLike,
  type PopupDisclosureToggleTarget,
} from '../src/popup-disclosure.ts';
import { T } from '../src/strings.ts';

interface FakeMicEl {
  id: string;
  className: string;
  textContent: string | null;
  disabled?: boolean;
  hidden?: boolean;
  attrs: Record<string, string>;
  parent: FakeMicEl | null;
  children: FakeMicEl[];
  listeners: Map<string, Array<() => void>>;
  removed: boolean;
  addEventListener: (t: string, l: () => void) => void;
  setAttribute: (n: string, v: string) => void;
  append: (...items: FakeMicEl[]) => void;
  replaceChildren: (...items: FakeMicEl[]) => void;
  remove: () => void;
}

function makeMicEl(): FakeMicEl {
  const e: FakeMicEl = {
    id: '',
    className: '',
    textContent: null,
    attrs: {},
    parent: null,
    children: [],
    listeners: new Map(),
    removed: false,
    addEventListener: (t, l) => {
      e.listeners.set(t, [...(e.listeners.get(t) ?? []), l]);
    },
    setAttribute: (n, v) => {
      e.attrs[n] = v;
    },
    append: (...items) => {
      for (const item of items) {
        item.parent = e;
        e.children.push(item);
      }
    },
    replaceChildren: (...items) => {
      e.children = [];
      for (const item of items) {
        item.parent = e;
        e.children.push(item);
      }
    },
    remove: () => {
      e.removed = true;
      if (e.parent) {
        e.parent.children = e.parent.children.filter((c) => c !== e);
        e.parent = null;
      }
    },
  };
  return e;
}

function findMicEl(root: FakeMicEl, id: string): FakeMicEl | null {
  if (root.id === id) return root;
  for (const child of root.children) {
    const found = findMicEl(child, id);
    if (found) return found;
  }
  return null;
}

function clickMicEl(e: FakeMicEl | null): void {
  e?.listeners.get('click')?.forEach((l) => l());
}

const flush = () => new Promise((r) => setTimeout(r, 0));

function setupMic(over: Partial<MicPageDeps> = {}, opts: { root?: FakeMicEl | null } = {}) {
  const root = opts.root === undefined ? makeMicEl() : opts.root;
  const winListeners = new Map<string, () => void>();
  const addEventListener = vi.fn((t: string, l: () => void) => {
    winListeners.set(t, l);
  });
  const close = vi.fn<() => void>();
  const win: {
    top: unknown;
    close: typeof close;
    addEventListener: (type: string, listener: () => void) => void;
    removeEventListener?: (type: string, listener: () => void) => void;
  } = {
    top: null as unknown,
    close,
    addEventListener,
  };
  win.top = win;
  const timers: Array<() => void> = [];
  const setTimeoutMock = vi.fn((fn: () => void) => {
    timers.push(fn);
    return timers.length;
  });
  const clearTimeoutMock = vi.fn();
  const removeTab = vi.fn(async () => undefined);
  const deps: MicPageDeps = {
    document: {
      title: '',
      getElementById: () => root as unknown as ReturnType<MicPageDeps['document']['getElementById']>,
      createElement: () => makeMicEl() as unknown as ReturnType<MicPageDeps['document']['createElement']>,
    },
    window: win,
    getUserMedia: null,
    currentTabId: async () => 7,
    removeTab,
    setTimeout: setTimeoutMock,
    clearTimeout: clearTimeoutMock,
    ...over,
  };
  return { root, win, winListeners, addEventListener, timers, setTimeoutMock, clearTimeoutMock, removeTab, deps };
}

describe('mic page hardening (#11254)', () => {
  it('bails out cleanly with zero side effects and safe no-op handle when #root is missing or getElementById throws', () => {
    const getUserMedia = vi.fn(() => Promise.resolve({ getTracks: () => [] }));
    const missing = setupMic({ getUserMedia }, { root: null });

    const page = bootMicPage(missing.deps);
    expect(page).not.toBeNull();
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(missing.setTimeoutMock).not.toHaveBeenCalled();
    expect(missing.addEventListener).not.toHaveBeenCalled();
    expect(missing.deps.document.title).toBe('');

    expect(() => page?.request()).not.toThrow();
    expect(() => page?.dispose()).not.toThrow();
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(missing.setTimeoutMock).not.toHaveBeenCalled();

    const throwingGet = setupMic({
      getUserMedia,
      document: {
        title: '',
        getElementById: () => {
          throw new Error('DOM disconnected');
        },
        createElement: () => makeMicEl() as unknown as ReturnType<MicPageDeps['document']['createElement']>,
      },
    });
    const safePage = bootMicPage(throwingGet.deps);
    expect(safePage).not.toBeNull();
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(throwingGet.addEventListener).not.toHaveBeenCalled();
    expect(() => safePage?.dispose()).not.toThrow();
  });

  it('wraps win.addEventListener in try/catch so listener registration errors do not break bootMicPage', async () => {
    const registered: string[] = [];
    const { root, win, deps } = setupMic({
      getUserMedia: async () => ({ getTracks: () => [] }),
    });
    win.addEventListener = (type) => {
      if (type === 'pagehide') {
        throw new Error('pagehide blocked');
      }
      registered.push(type);
    };

    const page = bootMicPage(deps);
    expect(page).not.toBeNull();
    expect(registered).toEqual(['beforeunload']);
    await flush();
    expect(root && findMicEl(root, 'status')?.textContent).toBe(T.micDone);
    expect(() => page?.dispose()).not.toThrow();
  });

  it('rejects invalid tab IDs (-1, 0, NaN, float, negative, unsafe integer) in createChromeTabClosers and closeThisTab', async () => {
    const invalidIds = [-1, 0, Number.NaN, 1.5, -42, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1];

    for (const badId of invalidIds) {
      const remove = vi.fn(async () => undefined);
      const closers = createChromeTabClosers({
        tabs: {
          getCurrent: async () => ({ id: badId }),
          remove,
        },
      });
      await expect(closers.currentTabId()).resolves.toBeUndefined();
      await expect(closers.removeTab(badId)).rejects.toThrow('Invalid Chrome tab id');
      expect(remove).not.toHaveBeenCalled();

      // Even when a custom currentTabId returns an invalid ID, closeThisTab must skip removeTab and fall back to window.close().
      const custom = setupMic({
        getUserMedia: async () => ({ getTracks: () => [] }),
        currentTabId: async () => badId,
      });
      bootMicPage(custom.deps);
      await flush();
      clickMicEl(custom.root && findMicEl(custom.root, 'mic-close'));
      await flush();
      expect(custom.removeTab).not.toHaveBeenCalled();
      expect(custom.win.close).toHaveBeenCalledTimes(1);
    }

    // Valid positive safe integer still closes via chrome.tabs.remove.
    const validRemove = vi.fn(async () => undefined);
    const validClosers = createChromeTabClosers({
      tabs: {
        getCurrent: async () => ({ id: 19 }),
        remove: validRemove,
      },
    });
    await expect(validClosers.currentTabId()).resolves.toBe(19);
    await validClosers.removeTab(19);
    expect(validRemove).toHaveBeenCalledWith(19);
  });

  it('recovers inFlight when deps.getUserMedia() returns non-thenables or throwing thenables', async () => {
    const nonThenables: unknown[] = [
      undefined,
      null,
      42,
      {},
      // oxlint-disable-next-line unicorn/no-thenable -- deliberately testing non-function .then property
      { then: 'not-a-function' },
      // oxlint-disable-next-line unicorn/no-thenable -- deliberately testing throwing .then getter
      Object.defineProperty({}, 'then', {
        get() {
          throw new Error('hostile getter');
        },
      }),
      {
        // oxlint-disable-next-line unicorn/no-thenable -- deliberately testing throwing .then() method
        then() {
          throw new Error('hostile then()');
        },
      },
    ];

    for (const badReturn of nonThenables) {
      let attempt = 0;
      const getUserMedia = vi.fn(() => {
        attempt += 1;
        if (attempt === 1) return badReturn;
        return Promise.resolve({ getTracks: () => [] });
      });

      const { root, deps } = setupMic({
        getUserMedia: getUserMedia as unknown as MicPageDeps['getUserMedia'],
      });
      const page = bootMicPage(deps);
      expect(page).not.toBeNull();
      expect(root && findMicEl(root, 'status')?.textContent).toBe(T.micDenied);
      expect(root && findMicEl(root, 'mic-retry')).not.toBeNull();

      // inFlight was reset, so Retry immediately triggers the second request and reaches granted.
      clickMicEl(root && findMicEl(root, 'mic-retry'));
      await flush();
      expect(getUserMedia).toHaveBeenCalledTimes(2);
      expect(root && findMicEl(root, 'status')?.textContent).toBe(T.micDone);
    }
  });

  it('catches throwing deps.setTimeout without unhandled rejection, clears countdown, and keeps page usable', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const { root, deps } = setupMic({
        getUserMedia: async () => ({ getTracks: () => [] }),
        setTimeout: () => {
          throw new Error('timer quota exceeded');
        },
      });
      const page = bootMicPage(deps);
      await flush();

      expect(unhandled).toEqual([]);
      expect(root && findMicEl(root, 'status')?.textContent).toBe(T.micDone);
      expect(root && findMicEl(root, 'close-countdown')).toBeNull();
      const closeBtn = root && findMicEl(root, 'mic-close');
      expect(closeBtn).not.toBeNull();
      expect(closeBtn?.disabled).not.toBe(true);

      // inFlight is not locked and manual close still works.
      clickMicEl(closeBtn);
      await flush();
      expect(deps.removeTab).toHaveBeenCalledWith(7);
      expect(() => page?.dispose()).not.toThrow();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('clears the stale countdown and re-enables #mic-close when post-countdown closeThisTab() fails', async () => {
    const { root, win, timers, deps } = setupMic({
      getUserMedia: async () => ({ getTracks: () => [] }),
      removeTab: vi.fn(async () => {
        throw new Error('tab cannot close');
      }),
    });
    win.close.mockImplementationOnce(() => {
      throw new Error('window.close blocked');
    });

    bootMicPage(deps);
    await flush();
    expect(root && findMicEl(root, 'close-countdown')).not.toBeNull();
    expect(timers).toHaveLength(1);

    // Auto-close countdown fires and both removeTab and window.close() fail.
    timers[0]?.();
    await flush();

    expect(root && findMicEl(root, 'status')?.textContent).toBe(T.micDone);
    expect(root && findMicEl(root, 'close-countdown')).toBeNull();
    const closeBtn = root && findMicEl(root, 'mic-close');
    expect(closeBtn).not.toBeNull();
    expect(closeBtn?.disabled).toBe(false);

    // User can still click Close manually after failed auto-close.
    win.close.mockImplementationOnce(() => undefined);
    clickMicEl(closeBtn);
    await flush();
    expect(win.close).toHaveBeenCalledTimes(2);
  });

  it('sets accessible role and aria-live on #status across waiting (prompt), granted, denied, and unavailable states', async () => {
    // 1. waiting (prompt) -> role="status", aria-live="polite"
    let resolveWaiting!: (s: { getTracks: () => [] }) => void;
    const waiting = setupMic({
      getUserMedia: () => new Promise((r) => (resolveWaiting = r)),
    });
    bootMicPage(waiting.deps);
    const waitingStatus = waiting.root && findMicEl(waiting.root, 'status');
    expect(waitingStatus?.textContent).toBe(T.micPrompt);
    expect(waitingStatus?.attrs.role).toBe('status');
    expect(waitingStatus?.attrs['aria-live']).toBe('polite');

    // 2. granted -> role="status", aria-live="polite"
    resolveWaiting({ getTracks: () => [] });
    await flush();
    const grantedStatus = waiting.root && findMicEl(waiting.root, 'status');
    expect(grantedStatus?.textContent).toBe(T.micDone);
    expect(grantedStatus?.attrs.role).toBe('status');
    expect(grantedStatus?.attrs['aria-live']).toBe('polite');

    // 3. denied -> role="alert", aria-live="assertive"
    const denied = setupMic({
      getUserMedia: () => Promise.reject(Object.assign(new Error('denied'), { name: 'NotAllowedError' })),
    });
    bootMicPage(denied.deps);
    await flush();
    const deniedStatus = denied.root && findMicEl(denied.root, 'status');
    expect(deniedStatus?.textContent).toBe(T.micDenied);
    expect(deniedStatus?.attrs.role).toBe('alert');
    expect(deniedStatus?.attrs['aria-live']).toBe('assertive');

    // 4. unavailable -> role="alert", aria-live="assertive"
    const unavailable = setupMic({ getUserMedia: null });
    bootMicPage(unavailable.deps);
    const unavailableStatus = unavailable.root && findMicEl(unavailable.root, 'status');
    expect(unavailableStatus?.textContent).toBe(T.micUnavailable);
    expect(unavailableStatus?.attrs.role).toBe('alert');
    expect(unavailableStatus?.attrs['aria-live']).toBe('assertive');
  });
});

interface DisclosureHarness {
  toggleAttrs: Record<string, string>;
  bodyAttrs: Record<string, string>;
  toggle: PopupDisclosureToggleTarget & { focusCalls: number };
  body: PopupDisclosureBodyTarget & { inert: boolean };
}

function createDisclosureHarness(
  options: {
    bodyId?: string;
    initialAriaControls?: string;
    descendants?: ReadonlySet<unknown>;
    ownerDocument?: PopupDisclosureDocumentLike | null;
    rootNode?: unknown;
  } = {},
): DisclosureHarness {
  const toggleAttrs: Record<string, string> = {};
  const bodyAttrs: Record<string, string> = {};
  if (options.initialAriaControls !== undefined) {
    toggleAttrs['aria-controls'] = options.initialAriaControls;
  }

  const toggle: PopupDisclosureToggleTarget & { focusCalls: number } = {
    textContent: null,
    focusCalls: 0,
    setAttribute(name, value) {
      toggleAttrs[name] = value;
    },
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(toggleAttrs, name) ? (toggleAttrs[name] ?? null) : null;
    },
    hasAttribute(name) {
      return Object.prototype.hasOwnProperty.call(toggleAttrs, name);
    },
    focus() {
      this.focusCalls += 1;
    },
  };

  const body: PopupDisclosureBodyTarget & { inert: boolean } = {
    inert: false,
    setAttribute(name, value) {
      bodyAttrs[name] = value;
    },
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(bodyAttrs, name) ? (bodyAttrs[name] ?? null) : null;
    },
    removeAttribute(name) {
      delete bodyAttrs[name];
    },
    contains(other) {
      return options.descendants ? options.descendants.has(other) : false;
    },
  };

  if (options.bodyId !== undefined) body.id = options.bodyId;
  if (options.ownerDocument !== undefined) body.ownerDocument = options.ownerDocument;
  if (options.rootNode !== undefined) body.getRootNode = () => options.rootNode;

  return { toggleAttrs, bodyAttrs, toggle, body };
}

describe('popup-disclosure sanitization and DOM guard hardening (#11254)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('normalizes Vietnamese NFD to NFC, collapses CR/LF/tabs to single spaces, and strips C0/C1, BiDi, zero-width, and lone surrogates', () => {
    const h = createDisclosureHarness({ bodyId: 'agenda-panel' });
    const nfdCollapse = 'Thu\r\n\tgọn'.normalize('NFD');
    const nfdExpand = 'Mở\n\t  rộng'.normalize('NFD');
    const nfdSection = 'Sắp\thọp\u2028hôm\u2029nay'.normalize('NFD');

    const ctrl = createPopupDisclosureController({
      toggle: h.toggle,
      body: h.body,
      collapseLabel: ` \u0000\u0080\u0085\u009f\u202e\u2066${nfdCollapse}\u200b\u200d\u2060\ufeff\ud800 `,
      expandLabel: `\u061c\u200e\u200f\u2069${nfdExpand}\u00ad\u034f\udc00\ud800`,
      sectionLabel: `\u202a${nfdSection}\u202c\u200c`,
      initialOpen: true,
    });

    expect(h.toggle.textContent).toBe('Thu gọn');
    expect(h.toggle.textContent).toBe('Thu gọn'.normalize('NFC'));
    expect(h.toggleAttrs['aria-label']).toBe('Thu gọn: Sắp họp hôm nay');

    ctrl.toggleOpen();
    expect(h.toggle.textContent).toBe('Mở rộng');
    expect(h.toggle.textContent).toBe('Mở rộng'.normalize('NFC'));
    expect(h.toggleAttrs['aria-label']).toBe('Mở rộng: Sắp họp hôm nay');

    // Valid surrogate pairs (emoji) are preserved while lone surrogates are removed.
    const emojiHarness = createDisclosureHarness();
    applyPopupDisclosureState(emojiHarness.toggle, emojiHarness.body, true, {
      collapseLabel: 'Thu\uD800 gọn \uD83C\uDFA4\uDC00',
      expandLabel: 'Mở rộng',
      sectionLabel: 'Họp\nnhanh',
    });
    expect(emojiHarness.toggle.textContent).toBe('Thu gọn 🎤');
    expect(emojiHarness.toggleAttrs['aria-label']).toBe('Thu gọn 🎤: Họp nhanh');
  });

  it('rejects body IDs containing C1, BiDi, zero-width, lone surrogates, or whitespace and overwrites invisible-only aria-controls', () => {
    const badIds = [
      'panel\u0080id',
      'panel\u0085id',
      'panel\u009fid',
      'panel\u202eid',
      'panel\u2066id\u2069',
      'panel\u200bid',
      'panel\ufeffid',
      'panel\u00adid',
      'panel\ud800id',
      'panel\udc00id',
      'panel\tid',
      'panel\nid',
    ];

    for (const badId of badIds) {
      const h = createDisclosureHarness({ bodyId: badId });
      applyPopupDisclosureState(h.toggle, h.body, true, {
        collapseLabel: 'Hide',
        expandLabel: 'Show',
        sectionLabel: 'Section',
      });
      expect('aria-controls' in h.toggleAttrs).toBe(false);
    }

    // Existing invisible-only aria-controls is treated as empty and replaced with a clean body ID.
    const invisibleExisting = createDisclosureHarness({
      bodyId: 'clean-panel',
      initialAriaControls: '\u200b\u202e\u0085\ud800',
    });
    applyPopupDisclosureState(invisibleExisting.toggle, invisibleExisting.body, true, {
      collapseLabel: 'Hide',
      expandLabel: 'Show',
      sectionLabel: 'Section',
    });
    expect(invisibleExisting.toggleAttrs['aria-controls']).toBe('clean-panel');

    // Clean Vietnamese NFC and NFD body IDs are accepted without stripping characters.
    const vnNfc = createDisclosureHarness({ bodyId: 'mục-họp' });
    applyPopupDisclosureState(vnNfc.toggle, vnNfc.body, true, {
      collapseLabel: 'Hide',
      expandLabel: 'Show',
      sectionLabel: 'Section',
    });
    expect(vnNfc.toggleAttrs['aria-controls']).toBe('mục-họp');

    const nfdBodyId = 'mục-họp'.normalize('NFD');
    const vnNfd = createDisclosureHarness({ bodyId: nfdBodyId });
    applyPopupDisclosureState(vnNfd.toggle, vnNfd.body, true, {
      collapseLabel: 'Hide',
      expandLabel: 'Show',
      sectionLabel: 'Section',
    });
    expect(vnNfd.toggleAttrs['aria-controls']).toBe(nfdBodyId);
  });

  it('keeps toggle and body disclosure attributes synchronized when getRootNode, activeElement, contains, or toggle.focus throws', () => {
    const innerBtn = { nodeName: 'BUTTON' } as unknown as Node;
    const fallbackDoc: PopupDisclosureDocumentLike = { activeElement: innerBtn };

    // 1. Throwing getRootNode falls back to ownerDocument and still rescues focus + syncs DOM.
    const throwRoot = createDisclosureHarness({
      bodyId: 'panel-root',
      descendants: new Set([innerBtn]),
      ownerDocument: fallbackDoc,
    });
    throwRoot.body.getRootNode = () => {
      throw new Error('shadow root denied');
    };
    const rootCtrl = createPopupDisclosureController({
      toggle: throwRoot.toggle,
      body: throwRoot.body,
      collapseLabel: 'Thu gọn',
      expandLabel: 'Mở rộng',
      sectionLabel: 'Sắp họp',
      initialOpen: true,
    });
    expect(rootCtrl.toggleOpen()).toBe(false);
    expect(throwRoot.toggle.focusCalls).toBe(1);
    expect(throwRoot.toggleAttrs['aria-expanded']).toBe('false');
    expect(throwRoot.bodyAttrs['data-open']).toBe('false');
    expect(throwRoot.bodyAttrs['aria-hidden']).toBe('true');
    expect(throwRoot.bodyAttrs.inert).toBe('');
    expect(throwRoot.body.inert).toBe(true);

    // 2. Throwing activeElement getter on ShadowRoot and ownerDocument never breaks sync.
    const hostileDoc: PopupDisclosureDocumentLike = {
      get activeElement(): Node | null {
        throw new Error('activeElement denied');
      },
    };
    const throwActive = createDisclosureHarness({
      bodyId: 'panel-active',
      descendants: new Set([innerBtn]),
      rootNode: hostileDoc,
      ownerDocument: hostileDoc,
    });
    const activeCtrl = createPopupDisclosureController({
      toggle: throwActive.toggle,
      body: throwActive.body,
      collapseLabel: 'Thu gọn',
      expandLabel: 'Mở rộng',
      sectionLabel: 'Sắp họp',
      initialOpen: true,
    });
    expect(activeCtrl.toggleOpen()).toBe(false);
    expect(throwActive.toggleAttrs['aria-expanded']).toBe('false');
    expect(throwActive.bodyAttrs['data-open']).toBe('false');
    expect(throwActive.bodyAttrs['aria-hidden']).toBe('true');
    expect(throwActive.bodyAttrs.inert).toBe('');
    expect(throwActive.body.inert).toBe(true);

    // 3. Throwing body.contains() never breaks sync.
    const throwContains = createDisclosureHarness({
      bodyId: 'panel-contains',
      ownerDocument: fallbackDoc,
    });
    throwContains.body.contains = () => {
      throw new Error('contains failed');
    };
    const containsCtrl = createPopupDisclosureController({
      toggle: throwContains.toggle,
      body: throwContains.body,
      collapseLabel: 'Thu gọn',
      expandLabel: 'Mở rộng',
      sectionLabel: 'Sắp họp',
      initialOpen: true,
    });
    expect(containsCtrl.toggleOpen()).toBe(false);
    expect(throwContains.toggleAttrs['aria-expanded']).toBe('false');
    expect(throwContains.bodyAttrs['data-open']).toBe('false');
    expect(throwContains.bodyAttrs['aria-hidden']).toBe('true');
    expect(throwContains.bodyAttrs.inert).toBe('');
    expect(throwContains.body.inert).toBe(true);

    // 4. Throwing toggle.focus() never breaks sync.
    const throwFocus = createDisclosureHarness({
      bodyId: 'panel-focus',
      descendants: new Set([innerBtn]),
      ownerDocument: fallbackDoc,
    });
    throwFocus.toggle.focus = () => {
      throw new Error('focus blocked');
    };
    const focusCtrl = createPopupDisclosureController({
      toggle: throwFocus.toggle,
      body: throwFocus.body,
      collapseLabel: 'Thu gọn',
      expandLabel: 'Mở rộng',
      sectionLabel: 'Sắp họp',
      initialOpen: true,
    });
    expect(focusCtrl.toggleOpen()).toBe(false);
    expect(throwFocus.toggleAttrs['aria-expanded']).toBe('false');
    expect(throwFocus.bodyAttrs['data-open']).toBe('false');
    expect(throwFocus.bodyAttrs['aria-hidden']).toBe('true');
    expect(throwFocus.bodyAttrs.inert).toBe('');
    expect(throwFocus.body.inert).toBe(true);
  });

  it('keeps toggle and body synchronized when body.inert assignment or removeAttribute throws', () => {
    const toggleAttrs: Record<string, string> = {};
    const bodyAttrs: Record<string, string> = {};
    const toggle: PopupDisclosureToggleTarget = {
      textContent: null,
      setAttribute(name, value) {
        toggleAttrs[name] = value;
      },
    };
    const body: PopupDisclosureBodyTarget = {
      id: 'inert-throw-panel',
      get inert() {
        return false;
      },
      set inert(_value: boolean) {
        throw new Error('inert setter unsupported');
      },
      setAttribute(name, value) {
        bodyAttrs[name] = value;
      },
      removeAttribute(name) {
        if (name === 'aria-hidden') {
          throw new Error('removeAttribute aria-hidden failed');
        }
        delete bodyAttrs[name];
      },
    };

    const ctrl = createPopupDisclosureController({
      toggle,
      body,
      collapseLabel: 'Thu gọn',
      expandLabel: 'Mở rộng',
      sectionLabel: 'Gần đây',
      initialOpen: false,
    });

    expect(ctrl.isOpen()).toBe(false);
    expect(toggleAttrs['aria-expanded']).toBe('false');
    expect(bodyAttrs['data-open']).toBe('false');
    expect(bodyAttrs['aria-hidden']).toBe('true');
    expect(bodyAttrs.inert).toBe('');

    // Expanding tolerates both removeAttribute('aria-hidden') and body.inert = false throwing,
    // falls back to aria-hidden="false", still removes inert attribute, and keeps state in sync.
    expect(ctrl.toggleOpen()).toBe(true);
    expect(ctrl.isOpen()).toBe(true);
    expect(toggleAttrs['aria-expanded']).toBe('true');
    expect(bodyAttrs['data-open']).toBe('true');
    expect(bodyAttrs['aria-hidden']).toBe('false');
    expect('inert' in bodyAttrs).toBe(false);
  });
});
