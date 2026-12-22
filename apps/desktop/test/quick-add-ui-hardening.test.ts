// SPDX-License-Identifier: AGPL-3.0-only
// Hardening tests for Quick Add window UI: NFC/invisible hygiene, getter-safe IPC reads, shortcut guards, and error focus rescue (#11423).
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  bootQuickAddUi,
  browserTimeZone,
  normalizeQuickAddState,
  sanitizeUiText,
  scopeKeyFor,
  type QuickAddViewState,
} from '../src/capture/ui/quick-add-ui.ts';

interface FakeEvent {
  preventDefault(): void;
  key?: string;
  keyCode?: number;
  isComposing?: boolean;
  repeat?: boolean;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
}

function makeEl() {
  const listeners = new Map<string, Array<(ev: FakeEvent) => void>>();
  const classes = new Set<string>();
  const attrs = new Map<string, string>();
  let focused = false;
  return {
    value: '',
    textContent: '',
    placeholder: '',
    tabIndex: 0,
    disabled: false,
    get focused() {
      return focused;
    },
    resetFocus() {
      focused = false;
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
      const idx = list.indexOf(cb);
      if (idx >= 0) list.splice(idx, 1);
    },
    listenerCount(type: string) {
      return listeners.get(type)?.length ?? 0;
    },
    dispatch(type: string, ev: Partial<FakeEvent> = {}) {
      let prevented = false;
      const full: FakeEvent = {
        preventDefault() {
          prevented = true;
        },
        ...ev,
      };
      for (const cb of (listeners.get(type) ?? []).slice()) cb(full);
      return prevented;
    },
  };
}

const QUICK_ADD_IDS = [
  'quick-add-context',
  'reconnect-warning',
  'open-settings-btn',
  'quick-add-form',
  'kind-note',
  'kind-todo',
  'quick-title',
  'body-label',
  'quick-body',
  'note-fields',
  'quick-tags',
  'todo-fields',
  'quick-due-on',
  'quick-due-time',
  'quick-error',
  'quick-status',
  'quick-cancel',
  'quick-submit',
] as const;

interface QuickAddSubmitDraft {
  kind: 'note' | 'todo';
  title: string;
  body: string;
  tags: string;
  dueOn: string;
  dueTime: string;
  timeZone: string;
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createHarness(opts: {
  initImpl?: () => Promise<QuickAddViewState | null>;
  submitImpl?: (draft: QuickAddSubmitDraft) => Promise<unknown>;
  closeImpl?: () => Promise<void>;
  bridgeOverride?: Record<string, unknown>;
  windowOverride?: Record<string, unknown>;
} = {}) {
  const byId = new Map<string, ReturnType<typeof makeEl>>();
  for (const id of QUICK_ADD_IDS) {
    byId.set(id, makeEl());
  }
  for (const hiddenId of ['reconnect-warning', 'todo-fields', 'quick-error', 'quick-status'] as const) {
    byId.get(hiddenId)?.classList.add('hidden');
  }
  let requestSubmitCount = 0;
  const formEl = byId.get('quick-add-form')! as ReturnType<typeof makeEl> & { requestSubmit?: () => void };
  formEl.requestSubmit = () => {
    requestSubmitCount += 1;
  };

  const windowListeners = new Map<string, Array<(ev: FakeEvent) => void>>();
  const docListeners = new Map<string, Array<(ev: FakeEvent) => void>>();
  let stateCb: ((state: unknown) => void) | null = null;
  let closedCount = 0;
  const submittedDrafts: QuickAddSubmitDraft[] = [];

  const g = globalThis as Record<string, unknown>;
  const prevWindow = g.window;
  const prevDocument = g.document;
  const body = {};
  const doc = {
    activeElement: null as unknown,
    body,
    hidden: false,
    getElementById: (id: string) => byId.get(id) ?? null,
    addEventListener: (type: string, cb: (ev: FakeEvent) => void) => {
      const list = docListeners.get(type) ?? [];
      list.push(cb);
      docListeners.set(type, list);
    },
    removeEventListener: (type: string, cb: (ev: FakeEvent) => void) => {
      const list = docListeners.get(type);
      if (!list) return;
      const idx = list.indexOf(cb);
      if (idx >= 0) list.splice(idx, 1);
    },
  };
  const defaultBridge: Record<string, unknown> = {
    quickAddInit: () =>
      opts.initImpl
        ? opts.initImpl()
        : Promise.resolve<QuickAddViewState>({
            orgSlug: 'acme',
            notesEnabled: true,
            acceleratorLabel: 'Ctrl+Shift+L',
          }),
    quickAddSubmit: (draft: QuickAddSubmitDraft) => {
      submittedDrafts.push(draft);
      return opts.submitImpl ? opts.submitImpl(draft) : Promise.resolve({ ok: true });
    },
    quickAddClose: () => {
      closedCount += 1;
      return opts.closeImpl ? opts.closeImpl() : Promise.resolve();
    },
    quickAddOpenSettings: () => Promise.resolve(),
    onQuickAddState: (cb: (state: unknown) => void) => {
      stateCb = cb;
      return () => {
        stateCb = null;
      };
    },
  };
  const winObj: Record<string, unknown> = opts.windowOverride ?? {
    ludyDesktopBridge: opts.bridgeOverride ?? defaultBridge,
    addEventListener: (type: string, cb: (ev: FakeEvent) => void) => {
      const list = windowListeners.get(type) ?? [];
      list.push(cb);
      windowListeners.set(type, list);
    },
    removeEventListener: (type: string, cb: (ev: FakeEvent) => void) => {
      const list = windowListeners.get(type);
      if (!list) return;
      const idx = list.indexOf(cb);
      if (idx >= 0) list.splice(idx, 1);
    },
  };
  if (opts.windowOverride) {
    winObj.addEventListener = (type: string, cb: (ev: FakeEvent) => void) => {
      const list = windowListeners.get(type) ?? [];
      list.push(cb);
      windowListeners.set(type, list);
    };
    winObj.removeEventListener = (type: string, cb: (ev: FakeEvent) => void) => {
      const list = windowListeners.get(type);
      if (!list) return;
      const idx = list.indexOf(cb);
      if (idx >= 0) list.splice(idx, 1);
    };
  }

  g.document = doc;
  g.window = winObj;

  const dispose = bootQuickAddUi();

  return {
    byId,
    doc,
    body,
    dispose,
    pushRawState: (raw: unknown) => stateCb?.(raw),
    dispatchWindow: (type: string, init: Partial<FakeEvent> = {}) => {
      let prevented = false;
      const ev: FakeEvent = {
        ...init,
        preventDefault() {
          prevented = true;
        },
      };
      for (const cb of (windowListeners.get(type) ?? []).slice()) cb(ev);
      return prevented;
    },
    windowListenerCount: (type: string) => windowListeners.get(type)?.length ?? 0,
    closedCount: () => closedCount,
    requestSubmitCount: () => requestSubmitCount,
    submittedDrafts,
    cleanup: () => {
      dispose();
      g.window = prevWindow;
      g.document = prevDocument;
    },
  };
}

describe('quick-add-ui hardening (#11423)', () => {
  it('strips Cf/Cc/Cs and invisible fillers, normalizes NFD Vietnamese to NFC, and clamps by grapheme clusters without splitting marks or emoji ZWJ', () => {
    // Strips full Cf, Cc, Cs, CGJ, Hangul fillers, Mongolian vowel separator, invisible math ops, interlinear annotations, and Tag chars.
    const fillerBomb =
      'a\u034Fb\u115Fc\u1160d\u180Ee\u2061f\u2062g\u2063h\u2064i\u3164j\uFFA0k\uFFF9l\uFFFAm\uFFFBn\u{E0001}\u{E007F}o\u0600p\u200Dq';
    expect(sanitizeUiText(fillerBomb)).toBe('abcdefghijklmnopq');

    // Invisible-only strings collapse to empty string.
    expect(sanitizeUiText('\u034F\u115F\u1160\u180E\u2061\u3164\uFFA0\uFFF9\u{E0020}\u200B\u200D')).toBe('');

    // NFD Vietnamese (even with invisible chars injected between base and combining marks) normalizes to NFC before clamping.
    const nfdVietnamese = 'Tie\u200B\u0302\u0301ng Vie\u034F\u0302\u0323t';
    expect(sanitizeUiText(nfdVietnamese, 10)).toBe('Tiếng Việt');
    expect(sanitizeUiText(nfdVietnamese, 3)).toBe('Tiế');
    expect(sanitizeUiText(nfdVietnamese, 3)).toBe('Tiế'.normalize('NFC'));

    // Uncomposable combining clusters are never split across the maxCodePoints boundary (NFC orders ccc=220 before ccc=230).
    const uncomposable = 'ab' + 'q\u0301\u0323' + 'z';
    expect(sanitizeUiText(uncomposable, 3)).toBe('ab');
    expect(sanitizeUiText(uncomposable, 5)).toBe('abq\u0323\u0301');

    // Emoji ZWJ sequences stay intact when within budget and are never split mid-sequence when exceeding budget.
    const family = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}';
    const rainbowFlag = '\u{1F3F3}\uFE0F\u200D\u{1F308}';
    expect(sanitizeUiText(family, 10)).toBe(family);
    expect(sanitizeUiText(`ab${family}`, 5)).toBe('ab');
    expect(sanitizeUiText(`ab${family}cd`, 9)).toBe(`ab${family}`);
    expect(sanitizeUiText(rainbowFlag, 10)).toBe(rainbowFlag);
    expect(sanitizeUiText(`x${rainbowFlag}`, 3)).toBe('x');
  });

  it('rejects invisible-only titles locally while allowing valid emoji ZWJ titles, and focuses right field on NFD Vietnamese server errors', async () => {
    const errors = [
      'Gio\u031B\u0300 ha\u0323n không hợp lệ',
      'Gio\u031B\u0300 ha\u0323n không hợp lệ',
      'Nga\u0300y ha\u0323n không hợp lệ',
      'The\u0309 quá dài',
      'No\u0323\u0302i dung quá dài',
    ];
    let errorIdx = 0;
    const h = createHarness({
      submitImpl: async () => {
        if (errorIdx < errors.length) {
          const error = errors[errorIdx]!;
          errorIdx += 1;
          return { ok: false, error };
        }
        return { ok: true };
      },
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 10));
      const form = h.byId.get('quick-add-form')!;
      const title = h.byId.get('quick-title')!;
      const body = h.byId.get('quick-body')!;
      const tags = h.byId.get('quick-tags')!;
      const dueOn = h.byId.get('quick-due-on')!;
      const dueTime = h.byId.get('quick-due-time')!;
      const kindTodo = h.byId.get('kind-todo')!;
      const kindNote = h.byId.get('kind-note')!;

      // Invisible-only title is rejected locally without invoking bridge.quickAddSubmit.
      title.resetFocus();
      title.value = '\u200B\u3164\uFFA0\u034F\u180E\u{E0001}\u200D';
      form.dispatch('submit');
      expect(h.submittedDrafts.length).toBe(0);
      expect(h.byId.get('quick-error')!.textContent).toBe('Hãy nhập tiêu đề trước khi lưu.');
      expect(title.getAttribute('aria-invalid')).toBe('true');
      expect(title.focused).toBe(true);

      // Todo mode: NFD "Giờ hạn" error when dueTimeInput is disabled (no dueOn) falls back to dueOnInput.
      kindTodo.dispatch('click');
      title.value = 'Hop khach hang';
      dueOn.value = '';
      dueOn.dispatch('input');
      expect(dueTime.disabled).toBe(true);
      dueOn.resetFocus();
      dueTime.resetFocus();
      form.dispatch('submit');
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(h.submittedDrafts.length).toBe(1);
      expect(dueOn.getAttribute('aria-invalid')).toBe('true');
      expect(dueOn.focused).toBe(true);
      expect(dueTime.getAttribute('aria-invalid')).toBeNull();
      expect(dueTime.focused).toBe(false);

      // Todo mode: NFD "Giờ hạn" error when dueTimeInput is enabled focuses dueTimeInput.
      dueOn.value = '2026-12-25';
      dueOn.dispatch('input');
      dueTime.value = '09:00';
      expect(dueTime.disabled).toBe(false);
      dueOn.resetFocus();
      dueTime.resetFocus();
      form.dispatch('submit');
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(dueTime.getAttribute('aria-invalid')).toBe('true');
      expect(dueTime.focused).toBe(true);

      // Todo mode: NFD "Ngày hạn" error focuses dueOnInput.
      dueOn.resetFocus();
      form.dispatch('submit');
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(dueOn.getAttribute('aria-invalid')).toBe('true');
      expect(dueOn.focused).toBe(true);

      // Note mode: NFD "Thẻ" error focuses tagsInput.
      kindNote.dispatch('click');
      tags.resetFocus();
      form.dispatch('submit');
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(tags.getAttribute('aria-invalid')).toBe('true');
      expect(tags.focused).toBe(true);

      // Note mode: NFD "Nội dung" error focuses bodyInput.
      body.resetFocus();
      form.dispatch('submit');
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(body.getAttribute('aria-invalid')).toBe('true');
      expect(body.focused).toBe(true);

      // Valid emoji ZWJ title is accepted (not falsely treated as invisible-only).
      title.value = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}';
      form.dispatch('submit');
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(h.submittedDrafts.length).toBe(6);
      expect(h.submittedDrafts[5]!.title).toBe('\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}');
    } finally {
      h.cleanup();
    }
  });

  it('sanitizes and bounds browserTimeZone() with fallback to Asia/Ho_Chi_Minh on empty/invalid/throwing values', async () => {
    const spy = vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions');
    try {
      spy.mockReturnValue({ timeZone: 'America/New_York\u202E\u200B\u034F' } as Intl.ResolvedDateTimeFormatOptions);
      expect(browserTimeZone()).toBe('America/New_York');

      spy.mockReturnValue({ timeZone: '   \u200B\u3164  ' } as Intl.ResolvedDateTimeFormatOptions);
      expect(browserTimeZone()).toBe('Asia/Ho_Chi_Minh');

      spy.mockReturnValue({ timeZone: 'Invalid/Not_A_Real_Zone' } as Intl.ResolvedDateTimeFormatOptions);
      expect(browserTimeZone()).toBe('Asia/Ho_Chi_Minh');

      spy.mockReturnValue({ timeZone: '../etc/passwd' } as Intl.ResolvedDateTimeFormatOptions);
      expect(browserTimeZone()).toBe('Asia/Ho_Chi_Minh');

      spy.mockReturnValue({ timeZone: `Asia/${'a'.repeat(100)}` } as Intl.ResolvedDateTimeFormatOptions);
      expect(browserTimeZone()).toBe('Asia/Ho_Chi_Minh');

      spy.mockImplementation(() => {
        throw new Error('Intl unavailable');
      });
      expect(browserTimeZone()).toBe('Asia/Ho_Chi_Minh');

      // Submit draft receives the sanitized fallback timeZone.
      const h = createHarness();
      try {
        await new Promise((resolve) => setTimeout(resolve, 10));
        h.byId.get('quick-title')!.value = 'Check timezone';
        h.byId.get('quick-add-form')!.dispatch('submit');
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(h.submittedDrafts.length).toBe(1);
        expect(h.submittedDrafts[0]!.timeZone).toBe('Asia/Ho_Chi_Minh');
      } finally {
        h.cleanup();
      }
    } finally {
      spy.mockRestore();
    }
  });

  it('enforces single-read getter-safe own-property parsing in normalizeQuickAddState and scopeKeyFor', () => {
    // Throwing getters are safely rejected (null) instead of throwing.
    const throwingNotes = {
      orgSlug: 'acme',
      get notesEnabled() {
        throw new Error('getter boom');
      },
    };
    const throwingOptional = {
      orgSlug: 'acme',
      notesEnabled: true,
      get serverHost() {
        throw new Error('optional getter boom');
      },
    };
    expect(normalizeQuickAddState(throwingNotes)).toBeNull();
    expect(normalizeQuickAddState(throwingOptional)).toBeNull();
    expect(
      scopeKeyFor({
        orgSlug: 'acme',
        get userId() {
          throw new Error('scope getter boom');
        },
      } as unknown as QuickAddViewState),
    ).toBeNull();

    // TOCTOU getters: each property is read exactly once.
    let notesReads = 0;
    let orgReads = 0;
    let hostReads = 0;
    let userReads = 0;
    let accelReads = 0;
    const toctouState = {
      get notesEnabled() {
        notesReads += 1;
        return notesReads === 1 ? true : 'corrupted';
      },
      get orgSlug() {
        orgReads += 1;
        return orgReads === 1 ? 'acme' : 999;
      },
      get serverHost() {
        hostReads += 1;
        return hostReads === 1 ? 'App.Ludy.VN' : 999;
      },
      get userId() {
        userReads += 1;
        return userReads === 1 ? 'u1' : 999;
      },
      get acceleratorLabel() {
        accelReads += 1;
        return accelReads === 1 ? 'Ctrl+Shift+L' : 999;
      },
    };
    expect(normalizeQuickAddState(toctouState)).toEqual({
      orgSlug: 'acme',
      serverHost: 'app.ludy.vn',
      userId: 'u1',
      notesEnabled: true,
      acceleratorLabel: 'Ctrl+Shift+L',
    });
    expect(notesReads).toBe(1);
    expect(orgReads).toBe(1);
    expect(hostReads).toBe(1);
    expect(userReads).toBe(1);
    expect(accelReads).toBe(1);

    let scopeOrgReads = 0;
    const toctouScope = {
      get orgSlug() {
        scopeOrgReads += 1;
        return scopeOrgReads === 1 ? 'acme' : 'evil';
      },
      serverHost: 'a.ludy.vn',
      userId: 'u1',
    };
    expect(scopeKeyFor(toctouScope)).toBe(JSON.stringify(['a.ludy.vn', 'acme', 'u1']));
    expect(scopeOrgReads).toBe(1);

    // Arrays, non-plain objects, and prototype-inherited properties are rejected.
    const arrState = Object.assign([], { orgSlug: 'acme', notesEnabled: true, acceleratorLabel: 'Ctrl+L' });
    const inheritedState = Object.create({ orgSlug: 'acme', notesEnabled: true, acceleratorLabel: 'Ctrl+L' });
    expect(normalizeQuickAddState(arrState)).toBeNull();
    expect(normalizeQuickAddState(inheritedState)).toBeNull();
    expect(normalizeQuickAddState(new Date())).toBeNull();
    expect(scopeKeyFor(arrState as unknown as QuickAddViewState)).toBeNull();
    expect(scopeKeyFor(inheritedState as unknown as QuickAddViewState)).toBeNull();
    expect(scopeKeyFor({ orgSlug: 'acme', userId: 42 as unknown as string })).toBeNull();

    // Null-prototype plain objects with own properties are accepted.
    const nullProtoState = Object.assign(Object.create(null), {
      orgSlug: 'acme',
      serverHost: 'a.ludy.vn',
      userId: 'u1',
      notesEnabled: true,
      acceleratorLabel: 'Ctrl+L',
    });
    expect(normalizeQuickAddState(nullProtoState)).toEqual({
      orgSlug: 'acme',
      serverHost: 'a.ludy.vn',
      userId: 'u1',
      notesEnabled: true,
      acceleratorLabel: 'Ctrl+L',
    });
    expect(scopeKeyFor(nullProtoState)).toBe(JSON.stringify(['a.ludy.vn', 'acme', 'u1']));
  });

  it('isolates throwing/TOCTOU getters, arrays, and prototype-inherited payloads in bootQuickAddUi and onFormSubmit', async () => {
    // 1. Throwing win.ludyDesktopBridge getter returns noop without crashing or registering listeners.
    const throwingWin: Record<string, unknown> = {};
    Object.defineProperty(throwingWin, 'ludyDesktopBridge', {
      enumerable: true,
      get() {
        throw new Error('bridge getter boom');
      },
    });
    const hThrowWin = createHarness({ windowOverride: throwingWin });
    try {
      expect(hThrowWin.windowListenerCount('keydown')).toBe(0);
    } finally {
      hThrowWin.cleanup();
    }

    // 2. Prototype-inherited win.ludyDesktopBridge and array bridge are rejected.
    const inheritedWin = Object.create({
      ludyDesktopBridge: {
        quickAddInit: async () => ({ orgSlug: 'acme', notesEnabled: true, acceleratorLabel: 'Ctrl+L' }),
      },
    });
    const hInheritedWin = createHarness({ windowOverride: inheritedWin });
    try {
      expect(hInheritedWin.windowListenerCount('keydown')).toBe(0);
    } finally {
      hInheritedWin.cleanup();
    }

    const arrayBridge = Object.assign([], {
      quickAddInit: async () => ({ orgSlug: 'acme', notesEnabled: true, acceleratorLabel: 'Ctrl+L' }),
    }) as unknown as Record<string, unknown>;
    const hArrayBridge = createHarness({ bridgeOverride: arrayBridge });
    try {
      expect(hArrayBridge.windowListenerCount('keydown')).toBe(0);
    } finally {
      hArrayBridge.cleanup();
    }

    // 3. TOCTOU bridge getter and method getters are read only once; throwing onQuickAddState getter does not crash boot.
    let bridgeReads = 0;
    let initMethodReads = 0;
    let submitMethodReads = 0;
    const toctouBridge: Record<string, unknown> = {
      get quickAddInit() {
        initMethodReads += 1;
        return initMethodReads === 1
          ? async () => ({ orgSlug: 'acme', notesEnabled: true, acceleratorLabel: 'Ctrl+L' })
          : () => {
              throw new Error('second read');
            };
      },
      get quickAddSubmit() {
        submitMethodReads += 1;
        return submitMethodReads === 1
          ? async () => ({ ok: true })
          : () => {
              throw new Error('second read');
            };
      },
      get onQuickAddState() {
        throw new Error('onQuickAddState getter boom');
      },
      quickAddClose: async () => undefined,
      quickAddOpenSettings: async () => undefined,
    };
    const toctouWin: Record<string, unknown> = {};
    Object.defineProperty(toctouWin, 'ludyDesktopBridge', {
      enumerable: true,
      get() {
        bridgeReads += 1;
        return bridgeReads === 1 ? toctouBridge : null;
      },
    });
    const hToctouBridge = createHarness({ windowOverride: toctouWin });
    try {
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(bridgeReads).toBe(1);
      expect(initMethodReads).toBe(1);
      expect(submitMethodReads).toBe(1);
      expect(hToctouBridge.byId.get('quick-submit')!.disabled).toBe(false);
    } finally {
      hToctouBridge.cleanup();
    }

    // 4. onFormSubmit rejects prototype-inherited ok:true, array ok:true, throwing ok/error getters, and reads ok once.
    let okToctouReads = 0;
    let errorGetterCalledAfterOkThrow = 0;
    const results: unknown[] = [
      Object.create({ ok: true }),
      Object.assign([], { ok: true }),
      {
        get ok() {
          throw new Error('ok getter boom');
        },
        get error() {
          errorGetterCalledAfterOkThrow += 1;
          return 'Should not be read';
        },
      },
      {
        ok: false,
        get error() {
          throw new Error('error getter boom');
        },
      },
      {
        get ok() {
          okToctouReads += 1;
          return okToctouReads === 1 ? false : true;
        },
        error: 'Lỗi máy chủ',
      },
    ];
    let idx = 0;
    const hSubmit = createHarness({
      submitImpl: async () => {
        const res = results[idx]!;
        idx += 1;
        return res;
      },
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 10));
      const form = hSubmit.byId.get('quick-add-form')!;
      const title = hSubmit.byId.get('quick-title')!;
      const errorBox = hSubmit.byId.get('quick-error')!;
      const statusBox = hSubmit.byId.get('quick-status')!;

      for (let i = 0; i < 4; i += 1) {
        title.value = `Draft ${i}`;
        form.dispatch('submit');
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(statusBox.classList.contains('hidden')).toBe(true);
        expect(errorBox.classList.contains('hidden')).toBe(false);
        expect(errorBox.textContent).toBe('Không lưu được, hãy thử lại.');
        expect(title.value).toBe(`Draft ${i}`);
        expect(hSubmit.byId.get('quick-submit')!.disabled).toBe(false);
      }

      // 5th case: TOCTOU ok getter returns false on first read and is never read a second time.
      expect(errorGetterCalledAfterOkThrow).toBe(0);
      title.value = 'Draft TOCTOU';
      form.dispatch('submit');
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(okToctouReads).toBe(1);
      expect(statusBox.classList.contains('hidden')).toBe(true);
      expect(errorBox.textContent).toBe('Lỗi máy chủ');
    } finally {
      hSubmit.cleanup();
    }
  });

  it('blocks Escape while busy or with modifiers, blocks AltGr Enter chords, and ignores modifier+Arrow on kind radios', async () => {
    vi.useFakeTimers();
    const pendingSubmit = createDeferred<{ ok: boolean; error?: string }>();
    const h = createHarness({
      submitImpl: () => pendingSubmit.promise,
    });
    try {
      await vi.advanceTimersByTimeAsync(10);
      const form = h.byId.get('quick-add-form')!;
      const title = h.byId.get('quick-title')!;
      const kindNote = h.byId.get('kind-note')!;
      const kindTodo = h.byId.get('kind-todo')!;

      // Modifier + Escape is ignored when idle.
      expect(h.dispatchWindow('keydown', { key: 'Escape', ctrlKey: true })).toBe(false);
      expect(h.dispatchWindow('keydown', { key: 'Escape', metaKey: true })).toBe(false);
      expect(h.dispatchWindow('keydown', { key: 'Escape', altKey: true })).toBe(false);
      expect(h.closedCount()).toBe(0);

      // AltGr chords (Ctrl+Alt+Enter, Meta+Alt+Enter) do not submit.
      expect(h.dispatchWindow('keydown', { key: 'Enter', ctrlKey: true, altKey: true })).toBe(false);
      expect(h.dispatchWindow('keydown', { key: 'Enter', metaKey: true, altKey: true })).toBe(false);
      expect(h.requestSubmitCount()).toBe(0);

      // Modifier + Arrow keys do not toggle kind radio or steal focus.
      kindTodo.resetFocus();
      expect(kindNote.dispatch('keydown', { key: 'ArrowRight', altKey: true })).toBe(false);
      expect(kindNote.dispatch('keydown', { key: 'ArrowRight', ctrlKey: true })).toBe(false);
      expect(kindNote.dispatch('keydown', { key: 'ArrowLeft', metaKey: true })).toBe(false);
      expect(kindNote.getAttribute('aria-checked')).toBe('true');
      expect(kindTodo.getAttribute('aria-checked')).toBe('false');
      expect(kindTodo.focused).toBe(false);

      // Plain ArrowRight still toggles kind.
      expect(kindNote.dispatch('keydown', { key: 'ArrowRight' })).toBe(true);
      expect(kindTodo.getAttribute('aria-checked')).toBe('true');
      expect(kindTodo.focused).toBe(true);

      // Start submit: Escape is blocked while busy === true.
      title.value = 'In-flight task';
      form.dispatch('submit');
      expect(h.dispatchWindow('keydown', { key: 'Escape' })).toBe(false);
      expect(h.closedCount()).toBe(0);

      // After submit finishes (savedOk === true, busy === false), plain Escape closes cleanly.
      pendingSubmit.resolve({ ok: true });
      await vi.advanceTimersByTimeAsync(100);
      expect(h.dispatchWindow('keydown', { key: 'Escape' })).toBe(true);
      expect(h.closedCount()).toBe(1);
    } finally {
      h.cleanup();
      vi.useRealTimers();
    }
  });

  it('rescues focus to titleInput when quickAddSubmit rejects with activeElement missing, body, or submitBtn', async () => {
    const h = createHarness({
      submitImpl: async () => {
        throw new Error('IPC disconnected');
      },
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 10));
      const form = h.byId.get('quick-add-form')!;
      const title = h.byId.get('quick-title')!;
      const submitBtn = h.byId.get('quick-submit')!;
      const cancelBtn = h.byId.get('quick-cancel')!;

      // Case 1: activeElement === submitBtn (disabled during submit).
      title.value = 'Retry 1';
      title.resetFocus();
      h.doc.activeElement = submitBtn;
      form.dispatch('submit');
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(title.disabled).toBe(false);
      expect(title.focused).toBe(true);

      // Case 2: activeElement === doc.body.
      title.resetFocus();
      h.doc.activeElement = h.body;
      form.dispatch('submit');
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(title.focused).toBe(true);

      // Case 3: activeElement === null.
      title.resetFocus();
      h.doc.activeElement = null;
      form.dispatch('submit');
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(title.focused).toBe(true);

      // Case 4: user moved focus to cancelBtn -> do not steal focus.
      title.resetFocus();
      h.doc.activeElement = cancelBtn;
      form.dispatch('submit');
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(title.focused).toBe(false);
    } finally {
      h.cleanup();
    }
  });

  it('preserves zero runtime imports (#9935), SPDX header, zero em dashes, and Vy boundary', () => {
    const quickAddSrc = readFileSync(
      fileURLToPath(new URL('../src/capture/ui/quick-add-ui.ts', import.meta.url)),
      'utf8',
    );
    expect(quickAddSrc.split(/\r?\n/)[0]).toBe('// SPDX-License-Identifier: AGPL-3.0-only');
    expect(quickAddSrc).not.toContain('\u2014');
    expect(quickAddSrc).not.toMatch(/Hỏi\s+(?:Ly|Uy|Dy|My|Ty)/i);
    expect(stripTypeScriptTypes(quickAddSrc, { mode: 'strip' })).not.toMatch(/\bimport\s+[^'"]*['"]/);
  });
});
