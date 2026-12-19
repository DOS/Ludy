// SPDX-License-Identifier: AGPL-3.0-only
// DOM and accessibility unit tests for Quick Add window (focus management, helper hints, aria-invalid, 1200ms auto-close).
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  bootQuickAddUi,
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

function createQuickAddHarness(opts: {
  initImpl?: () => Promise<QuickAddViewState | null>;
  submitImpl?: (draft: QuickAddSubmitDraft) => Promise<{ ok: boolean; error?: string }>;
  closeImpl?: () => Promise<void>;
  onStateImpl?: (cb: (state: QuickAddViewState) => void) => () => void;
  omitIds?: readonly string[];
  requestSubmitImpl?: (() => void) | null;
} = {}) {
  const omit = new Set(opts.omitIds ?? []);
  const byId = new Map<string, ReturnType<typeof makeEl>>();
  for (const id of QUICK_ADD_IDS) {
    if (!omit.has(id)) {
      byId.set(id, makeEl());
    }
  }
  for (const hiddenId of ['reconnect-warning', 'todo-fields', 'quick-error', 'quick-status'] as const) {
    byId.get(hiddenId)?.classList.add('hidden');
  }
  let requestSubmitCount = 0;
  const formEl = byId.get('quick-add-form') as (ReturnType<typeof makeEl> & { requestSubmit?: () => void }) | undefined;
  if (formEl) {
    if (opts.requestSubmitImpl === null) {
      delete formEl.requestSubmit;
    } else if (opts.requestSubmitImpl) {
      formEl.requestSubmit = opts.requestSubmitImpl;
    } else {
      formEl.requestSubmit = () => {
        requestSubmitCount += 1;
      };
    }
  }

  const windowListeners = new Map<string, Array<(ev: FakeEvent) => void>>();
  const docListeners = new Map<string, Array<(ev: FakeEvent) => void>>();
  let stateCb: ((state: QuickAddViewState) => void) | null = null;
  let unsubscribedCount = 0;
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
  g.document = doc;
  g.window = {
    ludyDesktopBridge: {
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
      onQuickAddState: (cb: (state: QuickAddViewState) => void) => {
        stateCb = cb;
        if (opts.onStateImpl) {
          return opts.onStateImpl(cb);
        }
        return () => {
          unsubscribedCount += 1;
          stateCb = null;
        };
      },
    },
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

  const dispose = bootQuickAddUi();

  return {
    byId,
    doc,
    dispose,
    pushState: (state: QuickAddViewState) => {
      stateCb?.(state);
    },
    pushRawState: (raw: unknown) => {
      stateCb?.(raw as QuickAddViewState);
    },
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
    dispatchDoc: (type: string, init: Partial<FakeEvent> = {}) => {
      let prevented = false;
      const ev: FakeEvent = {
        ...init,
        preventDefault() {
          prevented = true;
        },
      };
      for (const cb of (docListeners.get(type) ?? []).slice()) cb(ev);
      return prevented;
    },
    windowListenerCount: (type: string) => windowListeners.get(type)?.length ?? 0,
    docListenerCount: (type: string) => docListeners.get(type)?.length ?? 0,
    unsubscribedCount: () => unsubscribedCount,
    closedCount: () => closedCount,
    requestSubmitCount: () => requestSubmitCount,
    submittedDrafts,
    cleanup: () => {
      g.window = prevWindow;
      g.document = prevDocument;
    },
  };
}

describe('quick-add-ui DOM & accessibility', () => {
  it('verifies due-time helper hint and alert semantics in quick-add.html', () => {
    const html = readFileSync(fileURLToPath(new URL('../src/capture/ui/quick-add.html', import.meta.url)), 'utf8');
    expect(html).toContain('Chọn ngày hạn trước khi đặt giờ');
    expect(html).toContain('aria-describedby="due-time-hint"');
    expect(html).not.toMatch(/role="alert"[^>]*aria-live="polite"/);
    expect(html).not.toMatch(/\sstyle=/);
  });

  it('focuses open-settings button when notesEnabled is false, validates with aria-invalid, and auto-closes at 1200ms', async () => {
    const makeDom = (initial: QuickAddViewState, submitImpl?: () => Promise<{ ok: boolean; error?: string }>) => {
      const byId = new Map<string, ReturnType<typeof makeEl>>();
      for (const id of [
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
      ]) {
        byId.set(id, makeEl());
      }
      let closedCount = 0;
      let submittedCount = 0;
      const g = globalThis as Record<string, unknown>;
      const prevWindow = g.window;
      const prevDocument = g.document;
      g.document = { activeElement: null, body: {}, getElementById: (id: string) => byId.get(id) ?? null };
      g.window = {
        ludyDesktopBridge: {
          quickAddInit: async () => initial,
          quickAddSubmit: async () => {
            submittedCount += 1;
            return submitImpl ? submitImpl() : { ok: true };
          },
          quickAddClose: async () => {
            closedCount += 1;
          },
          quickAddOpenSettings: async () => undefined,
          onQuickAddState: () => () => undefined,
        },
        addEventListener: () => undefined,
      };
      bootQuickAddUi();
      return {
        byId,
        closedCount: () => closedCount,
        submittedCount: () => submittedCount,
        cleanup: () => {
          g.window = prevWindow;
          g.document = prevDocument;
        },
      };
    };

    // Case 1: notesEnabled === false focuses open-settings-btn.
    const disabledDom = makeDom({ orgSlug: 'acme', notesEnabled: false, acceleratorLabel: 'Ctrl+Shift+L' });
    try {
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(disabledDom.byId.get('reconnect-warning')!.classList.contains('hidden')).toBe(false);
      expect(disabledDom.byId.get('quick-submit')!.disabled).toBe(true);
      expect(disabledDom.byId.get('open-settings-btn')!.focused).toBe(true);
    } finally {
      disabledDom.cleanup();
    }

    // Case 2: validation errors set aria-invalid + focus, and success auto-closes after 1200 ms.
    vi.useFakeTimers();
    const enabledDom = makeDom({ orgSlug: 'acme', notesEnabled: true, acceleratorLabel: 'Ctrl+Shift+L' });
    try {
      await vi.advanceTimersByTimeAsync(10);
      expect(enabledDom.byId.get('quick-title')!.focused).toBe(true);
      enabledDom.byId.get('quick-title')!.resetFocus();

      // Empty title sets aria-invalid and focuses titleInput without calling submit.
      enabledDom.byId.get('quick-add-form')!.dispatch('submit');
      expect(enabledDom.submittedCount()).toBe(0);
      expect(enabledDom.byId.get('quick-title')!.getAttribute('aria-invalid')).toBe('true');
      expect(enabledDom.byId.get('quick-title')!.focused).toBe(true);

      // Valid submit clears aria-invalid and closes at 1200ms (not 600ms).
      enabledDom.byId.get('quick-title')!.value = 'Call partner';
      enabledDom.byId.get('quick-add-form')!.dispatch('submit');
      await vi.advanceTimersByTimeAsync(0);
      expect(enabledDom.submittedCount()).toBe(1);
      expect(enabledDom.byId.get('quick-title')!.getAttribute('aria-invalid')).toBeNull();
      expect(enabledDom.byId.get('quick-status')!.classList.contains('hidden')).toBe(false);

      await vi.advanceTimersByTimeAsync(600);
      expect(enabledDom.closedCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(600);
      expect(enabledDom.closedCount()).toBe(1);
    } finally {
      vi.useRealTimers();
      enabledDom.cleanup();
    }
  });

  it('ignores Escape, Cmd/Ctrl+Enter, and arrow keys during Vietnamese IME composition and keeps zero runtime imports (#9935)', async () => {
    const byId = new Map<string, ReturnType<typeof makeEl>>();
    for (const id of [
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
    ]) {
      byId.set(id, makeEl());
    }
    let requestSubmitCount = 0;
    const formEl = byId.get('quick-add-form')! as ReturnType<typeof makeEl> & { requestSubmit(): void };
    formEl.requestSubmit = () => {
      requestSubmitCount += 1;
    };

    const windowListeners = new Map<string, Array<(ev: FakeEvent) => void>>();
    const dispatchWindowKey = (init: Partial<FakeEvent>) => {
      let prevented = false;
      const ev: FakeEvent = {
        ...init,
        preventDefault() {
          prevented = true;
        },
      };
      for (const cb of windowListeners.get('keydown') ?? []) cb(ev);
      return prevented;
    };

    let closedCount = 0;
    const g = globalThis as Record<string, unknown>;
    const prevWindow = g.window;
    const prevDocument = g.document;
    try {
      g.document = { activeElement: null, body: {}, getElementById: (id: string) => byId.get(id) ?? null };
      g.window = {
        ludyDesktopBridge: {
          quickAddInit: async (): Promise<QuickAddViewState> => ({
            orgSlug: 'acme',
            notesEnabled: true,
            acceleratorLabel: 'Ctrl+Shift+L',
          }),
          quickAddSubmit: async () => ({ ok: true }),
          quickAddClose: async () => {
            closedCount += 1;
          },
          quickAddOpenSettings: async () => undefined,
          onQuickAddState: () => () => undefined,
        },
        addEventListener: (type: string, cb: (ev: FakeEvent) => void) => {
          const list = windowListeners.get(type) ?? [];
          list.push(cb);
          windowListeners.set(type, list);
        },
      };

      bootQuickAddUi();
      await new Promise((resolve) => setTimeout(resolve, 10));

      // Composing Escape / Cmd+Enter / Ctrl+Enter are ignored without preventDefault.
      expect(dispatchWindowKey({ key: 'Escape', isComposing: true })).toBe(false);
      expect(dispatchWindowKey({ key: 'Escape', keyCode: 229 })).toBe(false);
      expect(dispatchWindowKey({ key: 'Enter', metaKey: true, isComposing: true })).toBe(false);
      expect(dispatchWindowKey({ key: 'Enter', ctrlKey: true, keyCode: 229 })).toBe(false);
      expect(closedCount).toBe(0);
      expect(requestSubmitCount).toBe(0);

      // Composing ArrowRight on kind radio does not switch kind.
      const kindNote = byId.get('kind-note')!;
      kindNote.setAttribute('aria-checked', 'true');
      kindNote.dispatch('keydown', { key: 'ArrowRight', isComposing: true });
      kindNote.dispatch('keydown', { key: 'ArrowRight', keyCode: 229 });
      expect(kindNote.getAttribute('aria-checked')).toBe('true');

      // Non-composing Cmd/Ctrl+Enter submits and Escape closes.
      expect(dispatchWindowKey({ key: 'Enter', ctrlKey: true, isComposing: false, keyCode: 13 })).toBe(true);
      expect(requestSubmitCount).toBe(1);
      expect(dispatchWindowKey({ key: 'Escape', isComposing: false, keyCode: 27 })).toBe(true);
      expect(closedCount).toBe(1);
    } finally {
      g.window = prevWindow;
      g.document = prevDocument;
    }

    const quickAddSrc = readFileSync(fileURLToPath(new URL('../src/capture/ui/quick-add-ui.ts', import.meta.url)), 'utf8');
    expect(quickAddSrc).not.toContain('\u2014');
    expect(stripTypeScriptTypes(quickAddSrc, { mode: 'strip' })).not.toMatch(/\bimport\s+[^'"]*['"]/);
  });

  it('clears all draft fields, validation flags, and banners on org switch, host switch, or sign-out, while preserving same-org draft (#10039)', async () => {
    const h = createQuickAddHarness({
      initImpl: async () => ({
        orgSlug: 'acme',
        serverHost: 'a.ludy.vn',
        notesEnabled: true,
        acceleratorLabel: 'Ctrl+Shift+L',
      }),
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 10));

      const title = h.byId.get('quick-title')!;
      const body = h.byId.get('quick-body')!;
      const tags = h.byId.get('quick-tags')!;
      const dueOn = h.byId.get('quick-due-on')!;
      const dueTime = h.byId.get('quick-due-time')!;
      const errorBox = h.byId.get('quick-error')!;
      const statusBox = h.byId.get('quick-status')!;

      title.value = 'Org A confidential draft';
      body.value = 'Private details';
      tags.value = 'finance, secret';
      dueOn.value = '2026-12-20';
      dueOn.dispatch('input');
      dueTime.value = '09:30';
      title.setAttribute('aria-invalid', 'true');
      body.setAttribute('aria-invalid', 'true');
      tags.setAttribute('aria-invalid', 'true');
      dueOn.setAttribute('aria-invalid', 'true');
      dueTime.setAttribute('aria-invalid', 'true');
      errorBox.textContent = 'Old error';
      errorBox.classList.remove('hidden');
      statusBox.textContent = 'Old status';
      statusBox.classList.remove('hidden');

      // Same org + host push (e.g. accelerator label update) preserves unsent draft.
      h.pushState({
        orgSlug: 'acme',
        serverHost: 'a.ludy.vn',
        notesEnabled: true,
        acceleratorLabel: 'Cmd+Shift+N',
      });
      expect(title.value).toBe('Org A confidential draft');
      expect(body.value).toBe('Private details');
      expect(h.byId.get('quick-add-context')!.textContent).toContain('Cmd+Shift+N');

      // Switching org clears every field, aria-invalid, error, and status banner.
      title.resetFocus();
      h.pushState({
        orgSlug: 'beta',
        serverHost: 'a.ludy.vn',
        notesEnabled: true,
        acceleratorLabel: 'Cmd+Shift+N',
      });
      expect(title.value).toBe('');
      expect(body.value).toBe('');
      expect(tags.value).toBe('');
      expect(dueOn.value).toBe('');
      expect(dueTime.value).toBe('');
      expect(dueTime.disabled).toBe(true);
      expect(title.getAttribute('aria-invalid')).toBeNull();
      expect(body.getAttribute('aria-invalid')).toBeNull();
      expect(tags.getAttribute('aria-invalid')).toBeNull();
      expect(dueOn.getAttribute('aria-invalid')).toBeNull();
      expect(dueTime.getAttribute('aria-invalid')).toBeNull();
      expect(errorBox.textContent).toBe('');
      expect(errorBox.classList.contains('hidden')).toBe(true);
      expect(statusBox.textContent).toBe('');
      expect(statusBox.classList.contains('hidden')).toBe(true);
      expect(h.byId.get('quick-add-context')!.textContent).toContain('beta');
      expect(title.focused).toBe(true);

      // Switching serverHost with the same orgSlug also resets the draft.
      title.value = 'Host A beta draft';
      h.pushState({
        orgSlug: 'beta',
        serverHost: 'b.ludy.vn',
        notesEnabled: true,
        acceleratorLabel: 'Cmd+Shift+N',
      });
      expect(title.value).toBe('');

      // Signing out (orgSlug === null) clears fields/banners and focuses open-settings-btn.
      title.value = 'Draft before sign-out';
      body.value = 'Secret body';
      dueOn.value = '2026-12-21';
      dueOn.dispatch('input');
      dueTime.value = '14:00';
      errorBox.textContent = 'Stale error';
      errorBox.classList.remove('hidden');
      h.byId.get('open-settings-btn')!.resetFocus();

      h.pushState({
        orgSlug: null,
        serverHost: null,
        notesEnabled: false,
        acceleratorLabel: 'Cmd+Shift+N',
      });
      expect(title.value).toBe('');
      expect(body.value).toBe('');
      expect(dueOn.value).toBe('');
      expect(dueTime.value).toBe('');
      expect(dueTime.disabled).toBe(true);
      expect(errorBox.textContent).toBe('');
      expect(errorBox.classList.contains('hidden')).toBe(true);
      expect(h.byId.get('quick-submit')!.disabled).toBe(true);
      expect(h.byId.get('reconnect-warning')!.classList.contains('hidden')).toBe(false);
      expect(h.byId.get('open-settings-btn')!.focused).toBe(true);
    } finally {
      h.cleanup();
    }
  });

  it('prevents late quickAddInit from overwriting pushed state and catches quickAddInit rejections (#10039)', async () => {
    // Case 1: pushed state arrives before deferred quickAddInit resolves.
    const deferredInit = createDeferred<QuickAddViewState | null>();
    const h1 = createQuickAddHarness({ initImpl: () => deferredInit.promise });
    try {
      h1.pushState({ orgSlug: 'beta', notesEnabled: true, acceleratorLabel: 'Ctrl+Shift+B' });
      h1.byId.get('quick-title')!.value = 'Fresh beta draft';

      deferredInit.resolve({ orgSlug: 'acme', notesEnabled: false, acceleratorLabel: 'Ctrl+Shift+A' });
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(h1.byId.get('quick-add-context')!.textContent).toContain('beta');
      expect(h1.byId.get('quick-title')!.value).toBe('Fresh beta draft');
      expect(h1.byId.get('quick-submit')!.disabled).toBe(false);
    } finally {
      h1.cleanup();
    }

    // Case 2: quickAddInit rejects when no pushed state arrived, then a push recovers the window.
    const h2 = createQuickAddHarness({
      initImpl: () => Promise.reject(new Error('IPC init failed')),
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(h2.byId.get('quick-error')!.classList.contains('hidden')).toBe(false);
      expect(h2.byId.get('quick-error')!.textContent).toContain('Không tải được cửa sổ Lưu nhanh');
      expect(h2.byId.get('quick-submit')!.disabled).toBe(true);
      expect(h2.byId.get('quick-cancel')!.focused).toBe(true);

      h2.doc.activeElement = h2.byId.get('quick-cancel');
      h2.byId.get('quick-title')!.resetFocus();
      h2.pushState({ orgSlug: 'acme', notesEnabled: true, acceleratorLabel: 'Ctrl+Shift+L' });
      expect(h2.byId.get('quick-error')!.classList.contains('hidden')).toBe(true);
      expect(h2.byId.get('quick-submit')!.disabled).toBe(false);
      expect(h2.byId.get('quick-title')!.focused).toBe(true);
    } finally {
      h2.cleanup();
    }

    // Case 3: quickAddInit resolving to null (sender mismatch) shows readable error and disables submit.
    const hNull = createQuickAddHarness({
      initImpl: async () => null,
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(hNull.byId.get('quick-error')!.classList.contains('hidden')).toBe(false);
      expect(hNull.byId.get('quick-error')!.textContent).toContain('Không tải được cửa sổ Lưu nhanh');
      expect(hNull.byId.get('quick-submit')!.disabled).toBe(true);
      expect(hNull.byId.get('quick-cancel')!.focused).toBe(true);
    } finally {
      hNull.cleanup();
    }

    // Case 4: late quickAddInit rejection after pushed state does not overwrite working UI.
    const deferredReject = createDeferred<QuickAddViewState | null>();
    const h3 = createQuickAddHarness({ initImpl: () => deferredReject.promise });
    try {
      h3.pushState({ orgSlug: 'acme', notesEnabled: true, acceleratorLabel: 'Ctrl+Shift+L' });
      deferredReject.reject(new Error('Late init error'));
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(h3.byId.get('quick-error')!.classList.contains('hidden')).toBe(true);
      expect(h3.byId.get('quick-error')!.textContent).toBe('');
      expect(h3.byId.get('quick-submit')!.disabled).toBe(false);
    } finally {
      h3.cleanup();
    }
  });

  it('catches quickAddSubmit IPC rejections and ignores stale completions after org switch, sign-out, or reopen (#10039)', async () => {
    vi.useFakeTimers();

    // Case 1: IPC rejection shows error banner, keeps draft, and re-enables submit.
    let failFirst = true;
    const hReject = createQuickAddHarness({
      submitImpl: async () => {
        if (failFirst) {
          failFirst = false;
          throw new Error('IPC channel disconnected');
        }
        return { ok: true };
      },
    });
    try {
      await vi.advanceTimersByTimeAsync(10);
      const title = hReject.byId.get('quick-title')!;
      title.value = 'Retryable note';
      hReject.byId.get('quick-add-form')!.dispatch('submit');
      await vi.advanceTimersByTimeAsync(0);

      expect(hReject.byId.get('quick-error')!.classList.contains('hidden')).toBe(false);
      expect(hReject.byId.get('quick-error')!.textContent).toBe('Không lưu được, hãy thử lại.');
      expect(title.value).toBe('Retryable note');
      expect(hReject.byId.get('quick-submit')!.disabled).toBe(false);
      expect(hReject.byId.get('quick-submit')!.textContent).toBe('Lưu vào Ludy');

      // Retry succeeds.
      hReject.byId.get('quick-add-form')!.dispatch('submit');
      await vi.advanceTimersByTimeAsync(0);
      expect(hReject.byId.get('quick-error')!.classList.contains('hidden')).toBe(true);
      expect(hReject.byId.get('quick-status')!.classList.contains('hidden')).toBe(false);
    } finally {
      hReject.cleanup();
    }

    // Case 2: Org switch mid-submit invalidates Org A's completion so Org B's draft and window stay intact.
    const pendingOrgA = createDeferred<{ ok: boolean; error?: string }>();
    const hOrgSwitch = createQuickAddHarness({
      submitImpl: () => pendingOrgA.promise,
    });
    try {
      await vi.advanceTimersByTimeAsync(10);
      hOrgSwitch.byId.get('quick-title')!.value = 'Org A note';
      hOrgSwitch.byId.get('quick-add-form')!.dispatch('submit');
      expect(hOrgSwitch.byId.get('quick-submit')!.disabled).toBe(true);

      hOrgSwitch.pushState({ orgSlug: 'beta', notesEnabled: true, acceleratorLabel: 'Ctrl+Shift+L' });
      expect(hOrgSwitch.byId.get('quick-title')!.value).toBe('');
      expect(hOrgSwitch.byId.get('quick-submit')!.disabled).toBe(false);
      expect(hOrgSwitch.byId.get('quick-submit')!.textContent).toBe('Lưu vào Ludy');

      hOrgSwitch.byId.get('quick-title')!.value = 'Org B new draft';
      pendingOrgA.resolve({ ok: true });
      await vi.advanceTimersByTimeAsync(2000);

      expect(hOrgSwitch.byId.get('quick-title')!.value).toBe('Org B new draft');
      expect(hOrgSwitch.byId.get('quick-status')!.classList.contains('hidden')).toBe(true);
      expect(hOrgSwitch.byId.get('quick-submit')!.disabled).toBe(false);
      expect(hOrgSwitch.closedCount()).toBe(0);
    } finally {
      hOrgSwitch.cleanup();
    }

    // Case 3: Sign-out mid-submit ignores stale rejection error.
    const pendingSignOut = createDeferred<{ ok: boolean; error?: string }>();
    const hSignOut = createQuickAddHarness({
      submitImpl: () => pendingSignOut.promise,
    });
    try {
      await vi.advanceTimersByTimeAsync(10);
      hSignOut.byId.get('quick-title')!.value = 'Before logout';
      hSignOut.byId.get('quick-add-form')!.dispatch('submit');

      hSignOut.pushState({ orgSlug: null, notesEnabled: false, acceleratorLabel: 'Ctrl+Shift+L' });
      pendingSignOut.reject(new Error('401 Unauthorized'));
      await vi.advanceTimersByTimeAsync(10);

      expect(hSignOut.byId.get('quick-error')!.classList.contains('hidden')).toBe(true);
      expect(hSignOut.byId.get('quick-submit')!.disabled).toBe(true);
    } finally {
      hSignOut.cleanup();
    }

    // Case 4: Same-org window reopen mid-submit keeps submit locked (no duplicate POST), completes cleanly,
    // unlocks the form for next capture, and suppresses post-save auto-close so the reopened window stays open.
    const pendingReopen = createDeferred<{ ok: boolean; error?: string }>();
    const hReopen = createQuickAddHarness({
      submitImpl: () => pendingReopen.promise,
    });
    try {
      await vi.advanceTimersByTimeAsync(10);
      hReopen.byId.get('quick-title')!.value = 'In-flight draft';
      hReopen.byId.get('quick-add-form')!.dispatch('submit');
      expect(hReopen.submittedDrafts.length).toBe(1);

      hReopen.pushState({ orgSlug: 'acme', notesEnabled: true, acceleratorLabel: 'Ctrl+Shift+L' });
      expect(hReopen.byId.get('quick-submit')!.disabled).toBe(true);
      hReopen.byId.get('quick-add-form')!.dispatch('submit');
      expect(hReopen.submittedDrafts.length).toBe(1);

      pendingReopen.resolve({ ok: true });
      await vi.advanceTimersByTimeAsync(2000);

      expect(hReopen.byId.get('quick-title')!.value).toBe('');
      expect(hReopen.byId.get('quick-status')!.classList.contains('hidden')).toBe(false);
      expect(hReopen.byId.get('quick-submit')!.disabled).toBe(false);
      expect(hReopen.byId.get('kind-note')!.getAttribute('aria-disabled')).toBeNull();
      expect(hReopen.closedCount()).toBe(0);
    } finally {
      hReopen.cleanup();
    }

    // Case 5: Same-org notesEnabled flipping false mid-submit invalidates the in-flight completion.
    const pendingRevoked = createDeferred<{ ok: boolean; error?: string }>();
    const hRevoked = createQuickAddHarness({
      submitImpl: () => pendingRevoked.promise,
    });
    try {
      await vi.advanceTimersByTimeAsync(10);
      hRevoked.byId.get('quick-title')!.value = 'Revoked mid-submit';
      hRevoked.byId.get('quick-add-form')!.dispatch('submit');

      hRevoked.pushState({ orgSlug: 'acme', notesEnabled: false, acceleratorLabel: 'Ctrl+Shift+L' });
      expect(hRevoked.byId.get('quick-submit')!.disabled).toBe(true);
      expect(hRevoked.byId.get('quick-submit')!.textContent).toBe('Lưu vào Ludy');

      pendingRevoked.resolve({ ok: true });
      await vi.advanceTimersByTimeAsync(2000);

      expect(hRevoked.byId.get('quick-status')!.classList.contains('hidden')).toBe(true);
      expect(hRevoked.byId.get('quick-submit')!.disabled).toBe(true);
      expect(hRevoked.closedCount()).toBe(0);
    } finally {
      hRevoked.cleanup();
      vi.useRealTimers();
    }
  });

  it('locks kind switching while saving/saved, guards repeat and IME input Enter/submit, and syncs dueOn on input (#10039)', async () => {
    vi.useFakeTimers();
    const pendingSubmit = createDeferred<{ ok: boolean; error?: string }>();
    const h = createQuickAddHarness({
      submitImpl: () => pendingSubmit.promise,
    });
    try {
      await vi.advanceTimersByTimeAsync(10);

      const kindNote = h.byId.get('kind-note')!;
      const kindTodo = h.byId.get('kind-todo')!;
      const title = h.byId.get('quick-title')!;
      const tags = h.byId.get('quick-tags')!;
      const dueOn = h.byId.get('quick-due-on')!;
      const dueTime = h.byId.get('quick-due-time')!;
      const form = h.byId.get('quick-add-form')!;

      // dueOn 'input' immediately toggles dueTime.disabled and clears dueTime.value when emptied.
      expect(dueTime.disabled).toBe(true);
      dueOn.value = '2026-12-25';
      dueOn.setAttribute('aria-invalid', 'true');
      dueOn.dispatch('input');
      expect(dueTime.disabled).toBe(false);
      expect(dueOn.getAttribute('aria-invalid')).toBeNull();
      dueTime.value = '10:00';
      dueOn.value = '';
      dueOn.dispatch('input');
      expect(dueTime.disabled).toBe(true);
      expect(dueTime.value).toBe('');

      // IME composition on input Enter calls preventDefault; compositionstart blocks form submit.
      title.value = 'Ghi chú tiếng Việt';
      expect(title.dispatch('keydown', { key: 'Enter', isComposing: true })).toBe(true);
      expect(title.dispatch('keydown', { key: 'Enter', keyCode: 229 })).toBe(true);
      expect(tags.dispatch('keydown', { key: 'Enter', repeat: true })).toBe(true);
      expect(title.dispatch('keydown', { key: 'Enter', isComposing: false, keyCode: 13 })).toBe(false);

      title.dispatch('compositionstart');
      form.dispatch('submit');
      expect(h.submittedDrafts.length).toBe(0);
      expect(h.dispatchWindow('keydown', { key: 'Escape' })).toBe(false);
      expect(h.closedCount()).toBe(0);
      // Window blur clears stuck composition state if compositionend is dropped.
      h.dispatchWindow('blur');
      expect(title.dispatch('keydown', { key: 'Enter', isComposing: false, keyCode: 13 })).toBe(false);

      // Hidden visibilitychange also clears stuck composition state.
      title.dispatch('compositionstart');
      h.doc.hidden = true;
      h.dispatchDoc('visibilitychange');
      h.doc.hidden = false;
      expect(title.dispatch('keydown', { key: 'Enter', isComposing: false, keyCode: 13 })).toBe(false);

      title.dispatch('compositionstart');
      title.dispatch('compositionend');

      // event.repeat on window shortcuts and radio arrows is ignored.
      expect(h.dispatchWindow('keydown', { key: 'Escape', repeat: true })).toBe(false);
      expect(h.dispatchWindow('keydown', { key: 'Enter', ctrlKey: true, repeat: true })).toBe(false);
      expect(h.closedCount()).toBe(0);
      expect(h.requestSubmitCount()).toBe(0);

      kindNote.setAttribute('aria-checked', 'true');
      kindTodo.setAttribute('aria-checked', 'false');
      kindNote.dispatch('keydown', { key: 'ArrowRight', repeat: true });
      expect(kindNote.getAttribute('aria-checked')).toBe('true');

      // Submit as 'note': kind switching is locked (with aria-disabled) while busy.
      form.dispatch('submit');
      expect(h.submittedDrafts.length).toBe(1);
      expect(h.submittedDrafts[0]!.kind).toBe('note');
      expect(kindNote.getAttribute('aria-disabled')).toBe('true');
      expect(kindTodo.getAttribute('aria-disabled')).toBe('true');

      kindTodo.resetFocus();
      kindTodo.dispatch('click');
      kindNote.dispatch('keydown', { key: 'ArrowRight' });
      expect(kindNote.getAttribute('aria-checked')).toBe('true');
      expect(kindTodo.getAttribute('aria-checked')).toBe('false');
      expect(kindTodo.focused).toBe(false);

      // Resolve submit: uses submittedKind ('note') and keeps kind locked while savedOk.
      pendingSubmit.resolve({ ok: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(h.byId.get('quick-status')!.textContent).toBe('Đã lưu ghi chú riêng tư vào Ludy.');
      expect(kindNote.getAttribute('aria-disabled')).toBe('true');

      kindTodo.dispatch('click');
      kindNote.dispatch('keydown', { key: 'ArrowRight' });
      expect(kindNote.getAttribute('aria-checked')).toBe('true');
      expect(kindTodo.getAttribute('aria-checked')).toBe('false');

      // Reopen during 1200ms post-save timer cancels auto-close and unlocks kind switching.
      h.pushState({ orgSlug: 'acme', notesEnabled: true, acceleratorLabel: 'Ctrl+Shift+L' });
      await vi.advanceTimersByTimeAsync(2000);
      expect(h.closedCount()).toBe(0);
      expect(h.byId.get('quick-status')!.classList.contains('hidden')).toBe(true);
      expect(kindNote.getAttribute('aria-disabled')).toBeNull();
      expect(kindTodo.getAttribute('aria-disabled')).toBeNull();
      kindTodo.dispatch('click');
      expect(kindTodo.getAttribute('aria-checked')).toBe('true');
    } finally {
      h.cleanup();
      vi.useRealTimers();
    }
  });

  it('cancels pending closeTimer on Cancel/Escape and cleans up listeners, timer, and subscription on pagehide/beforeunload (#10039)', async () => {
    vi.useFakeTimers();

    // Case 1: Cancel button cancels pending 1200ms closeTimer.
    const hCancel = createQuickAddHarness();
    try {
      await vi.advanceTimersByTimeAsync(10);
      hCancel.byId.get('quick-title')!.value = 'Quick note';
      hCancel.byId.get('quick-add-form')!.dispatch('submit');
      await vi.advanceTimersByTimeAsync(300);
      expect(hCancel.closedCount()).toBe(0);

      hCancel.byId.get('quick-cancel')!.dispatch('click');
      expect(hCancel.closedCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(2000);
      expect(hCancel.closedCount()).toBe(1);
    } finally {
      hCancel.cleanup();
    }

    // Case 2: Escape key cancels pending 1200ms closeTimer.
    const hEsc = createQuickAddHarness();
    try {
      await vi.advanceTimersByTimeAsync(10);
      hEsc.byId.get('quick-title')!.value = 'Quick note';
      hEsc.byId.get('quick-add-form')!.dispatch('submit');
      await vi.advanceTimersByTimeAsync(300);

      expect(hEsc.dispatchWindow('keydown', { key: 'Escape' })).toBe(true);
      expect(hEsc.closedCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(2000);
      expect(hEsc.closedCount()).toBe(1);
    } finally {
      hEsc.cleanup();
    }

    // Case 3: pagehide / beforeunload cleans up state subscription, timers, and window/DOM listeners idempotently.
    const pendingUnloadSubmit = createDeferred<{ ok: boolean; error?: string }>();
    const hUnload = createQuickAddHarness({
      submitImpl: () => pendingUnloadSubmit.promise,
    });
    try {
      await vi.advanceTimersByTimeAsync(10);
      expect(hUnload.windowListenerCount('keydown')).toBe(1);
      expect(hUnload.windowListenerCount('blur')).toBe(1);
      expect(hUnload.windowListenerCount('pagehide')).toBe(1);
      expect(hUnload.windowListenerCount('beforeunload')).toBe(1);
      expect(hUnload.docListenerCount('visibilitychange')).toBe(1);

      hUnload.byId.get('quick-title')!.value = 'Closing mid-submit';
      hUnload.byId.get('quick-add-form')!.dispatch('submit');

      hUnload.dispatchWindow('pagehide');
      hUnload.dispatchWindow('beforeunload');
      expect(hUnload.unsubscribedCount()).toBe(1);
      expect(hUnload.windowListenerCount('keydown')).toBe(0);
      expect(hUnload.windowListenerCount('blur')).toBe(0);
      expect(hUnload.windowListenerCount('pagehide')).toBe(0);
      expect(hUnload.windowListenerCount('beforeunload')).toBe(0);
      expect(hUnload.docListenerCount('visibilitychange')).toBe(0);
      expect(hUnload.byId.get('quick-add-form')!.listenerCount('submit')).toBe(0);
      expect(hUnload.byId.get('quick-cancel')!.listenerCount('click')).toBe(0);

      // Late submit resolution after unload does not schedule closeTimer or close window.
      pendingUnloadSubmit.resolve({ ok: true });
      await vi.advanceTimersByTimeAsync(2000);
      expect(hUnload.closedCount()).toBe(0);

      // Subsequent Escape after unload does nothing.
      expect(hUnload.dispatchWindow('keydown', { key: 'Escape' })).toBe(false);
      expect(hUnload.closedCount()).toBe(0);
    } finally {
      hUnload.cleanup();
    }

    // Case 4: pagehide cancels an already-scheduled 1200ms post-save closeTimer.
    const hUnloadTimer = createQuickAddHarness();
    try {
      await vi.advanceTimersByTimeAsync(10);
      hUnloadTimer.byId.get('quick-title')!.value = 'Saved then hidden';
      hUnloadTimer.byId.get('quick-add-form')!.dispatch('submit');
      await vi.advanceTimersByTimeAsync(300);
      expect(hUnloadTimer.closedCount()).toBe(0);

      hUnloadTimer.dispatchWindow('pagehide');
      expect(hUnloadTimer.unsubscribedCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(2000);
      expect(hUnloadTimer.closedCount()).toBe(0);
    } finally {
      hUnloadTimer.cleanup();
      vi.useRealTimers();
    }
  });

  it('validates malformed IPC state, sanitizes control/bidi metadata and errors, and isolates userId in scopeKeyFor (#10505)', async () => {
    expect(sanitizeUiText('Acme\r\n\t\u0000\u001f\u007f\u009f\u202e\u2066Corp\u2069\uD800')).toBe('Acme Corp');
    expect(sanitizeUiText('   \u202e\u0007\u200b  ')).toBe('');
    expect(sanitizeUiText('🎉🎉🎉🎉🎉', 3)).toBe('🎉🎉🎉');
    expect(sanitizeUiText(123)).toBe('');
    expect(sanitizeUiText('hello', 0)).toBe('');
    expect(sanitizeUiText('hello', Number.NaN)).toBe('');

    expect(normalizeQuickAddState(null)).toBeNull();
    expect(normalizeQuickAddState('corrupt')).toBeNull();
    expect(normalizeQuickAddState([])).toBeNull();
    expect(normalizeQuickAddState({})).toBeNull();
    expect(normalizeQuickAddState({ orgSlug: 123, notesEnabled: true, acceleratorLabel: 'Ctrl+L' })).toBeNull();
    expect(normalizeQuickAddState({ orgSlug: 'acme', notesEnabled: 'yes', acceleratorLabel: 'Ctrl+L' })).toBeNull();
    expect(normalizeQuickAddState({ orgSlug: 'acme', userId: 42, notesEnabled: true, acceleratorLabel: 'Ctrl+L' })).toBeNull();
    expect(
      normalizeQuickAddState({
        orgSlug: '  acme\u202e\r\n ',
        serverHost: 'A.Ludy.VN\u0007',
        userId: 'user-1\u2066',
        notesEnabled: true,
        acceleratorLabel: 'Ctrl\u202e+Shift+L',
      }),
    ).toEqual({
      orgSlug: 'acme',
      serverHost: 'a.ludy.vn',
      userId: 'user-1',
      notesEnabled: true,
      acceleratorLabel: 'Ctrl+Shift+L',
    });

    expect(scopeKeyFor(null)).toBeNull();
    expect(scopeKeyFor({ orgSlug: '   \u202e ' })).toBeNull();
    expect(scopeKeyFor({ orgSlug: 'acme', serverHost: 'a.ludy.vn', userId: 'u1' })).not.toBe(
      scopeKeyFor({ orgSlug: 'acme', serverHost: 'a.ludy.vn', userId: 'u2' }),
    );
    expect(scopeKeyFor({ orgSlug: 'a|b', serverHost: '', userId: 'c' })).not.toBe(
      scopeKeyFor({ orgSlug: 'a', serverHost: '', userId: 'b|c' }),
    );

    // Malformed pushed state never crashes or clobbers valid init; sanitized metadata and errors are clamped.
    const deferredInit = createDeferred<QuickAddViewState | null>();
    let submitAttempt = 0;
    const h = createQuickAddHarness({
      initImpl: () => deferredInit.promise,
      submitImpl: async () => {
        submitAttempt += 1;
        if (submitAttempt === 1) {
          return {
            ok: false,
            error: `\u202e\u0000Ngày hạn\r\n\u2066 không hợp lệ ${'x'.repeat(400)}`,
          };
        }
        return { ok: false, error: '   \u202e\u0007  ' };
      },
    });
    try {
      expect(() => h.pushRawState(null)).not.toThrow();
      expect(() => h.pushRawState('malformed')).not.toThrow();
      expect(() => h.pushRawState([])).not.toThrow();
      expect(() => h.pushRawState({ orgSlug: 99, notesEnabled: true })).not.toThrow();

      deferredInit.resolve({
        orgSlug: `acme\u202e\u0007${'a'.repeat(120)}`,
        serverHost: 'a.ludy.vn',
        userId: 'u1',
        notesEnabled: true,
        acceleratorLabel: `Ctrl\u202e\u001b+Shift+${'K'.repeat(100)}`,
      });
      await new Promise((resolve) => setTimeout(resolve, 10));

      const contextText = h.byId.get('quick-add-context')!.textContent;
      expect(contextText).not.toMatch(/[\p{Cc}\u202A-\u202E\u2066-\u2069]/u);
      expect(contextText.length).toBeLessThan(240);
      expect(h.byId.get('quick-submit')!.disabled).toBe(false);

      // Submit error strips bidi/control chars, clamps length, unlocks inputs, and focuses flagged visible field.
      const title = h.byId.get('quick-title')!;
      const dueOn = h.byId.get('quick-due-on')!;
      h.byId.get('kind-todo')!.dispatch('click');
      title.value = 'Valid title';
      dueOn.resetFocus();
      h.byId.get('quick-add-form')!.dispatch('submit');
      await new Promise((resolve) => setTimeout(resolve, 10));

      const errText = h.byId.get('quick-error')!.textContent;
      expect(errText).toContain('Ngày hạn không hợp lệ');
      expect(errText).not.toMatch(/[\p{Cc}\u202A-\u202E\u2066-\u2069]/u);
      expect(Array.from(errText).length).toBeLessThanOrEqual(280);
      expect(dueOn.disabled).toBe(false);
      expect(dueOn.getAttribute('aria-invalid')).toBe('true');
      expect(dueOn.focused).toBe(true);

      // Control/bidi-only server error falls back to default readable Vietnamese error.
      h.byId.get('quick-add-form')!.dispatch('submit');
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(h.byId.get('quick-error')!.textContent).toBe('Không lưu được, hãy thử lại.');
    } finally {
      h.cleanup();
    }

    // Malformed quickAddInit payload enters initFailed with inputs and kind buttons locked.
    const hBadInit = createQuickAddHarness({
      initImpl: async () => 'not-an-object' as unknown as QuickAddViewState,
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(hBadInit.byId.get('quick-error')!.classList.contains('hidden')).toBe(false);
      expect(hBadInit.byId.get('reconnect-warning')!.classList.contains('hidden')).toBe(true);
      expect(hBadInit.byId.get('quick-submit')!.disabled).toBe(true);
      expect(hBadInit.byId.get('quick-title')!.disabled).toBe(true);
      expect(hBadInit.byId.get('quick-body')!.disabled).toBe(true);
      expect(hBadInit.byId.get('quick-tags')!.disabled).toBe(true);
      expect(hBadInit.byId.get('quick-due-on')!.disabled).toBe(true);
      expect(hBadInit.byId.get('quick-due-time')!.disabled).toBe(true);
      expect(hBadInit.byId.get('kind-note')!.getAttribute('aria-disabled')).toBe('true');
      expect(hBadInit.byId.get('kind-todo')!.getAttribute('aria-disabled')).toBe('true');
      expect(hBadInit.byId.get('quick-cancel')!.focused).toBe(true);

      // A subsequent malformed push stays failed, then a valid push clears initFailed and re-enables inputs.
      hBadInit.pushRawState({ orgSlug: 123, notesEnabled: true });
      expect(hBadInit.byId.get('quick-title')!.disabled).toBe(true);
      expect(hBadInit.byId.get('quick-submit')!.disabled).toBe(true);

      hBadInit.doc.activeElement = hBadInit.byId.get('quick-cancel');
      hBadInit.byId.get('quick-title')!.resetFocus();
      hBadInit.pushState({
        orgSlug: 'acme',
        serverHost: 'a.ludy.vn',
        userId: 'u1',
        notesEnabled: true,
        acceleratorLabel: 'Ctrl+Shift+L',
      });
      expect(hBadInit.byId.get('quick-error')!.classList.contains('hidden')).toBe(true);
      expect(hBadInit.byId.get('quick-submit')!.disabled).toBe(false);
      expect(hBadInit.byId.get('quick-title')!.disabled).toBe(false);
      expect(hBadInit.byId.get('quick-body')!.disabled).toBe(false);
      expect(hBadInit.byId.get('quick-tags')!.disabled).toBe(false);
      expect(hBadInit.byId.get('quick-due-on')!.disabled).toBe(false);
      expect(hBadInit.byId.get('quick-due-time')!.disabled).toBe(true);
      expect(hBadInit.byId.get('kind-note')!.getAttribute('aria-disabled')).toBeNull();
      expect(hBadInit.byId.get('kind-todo')!.getAttribute('aria-disabled')).toBeNull();
      expect(hBadInit.byId.get('quick-title')!.focused).toBe(true);
    } finally {
      hBadInit.cleanup();
    }
  });

  it('resets kind back to note on userId/org switch and sign-out, and locks inputs with aria-busy during submit (#10505)', async () => {
    vi.useFakeTimers();
    const pendingSubmit = createDeferred<{ ok: boolean; error?: string }>();
    const h = createQuickAddHarness({
      initImpl: async () => ({
        orgSlug: 'acme',
        serverHost: 'a.ludy.vn',
        userId: 'user-a',
        notesEnabled: true,
        acceleratorLabel: 'Ctrl+Shift+L',
      }),
      submitImpl: () => pendingSubmit.promise,
    });
    try {
      // Inputs start locked before init resolves.
      expect(h.byId.get('quick-title')!.disabled).toBe(true);
      expect(h.byId.get('quick-submit')!.disabled).toBe(true);

      await vi.advanceTimersByTimeAsync(10);

      const form = h.byId.get('quick-add-form')!;
      const kindNote = h.byId.get('kind-note')!;
      const kindTodo = h.byId.get('kind-todo')!;
      const noteFields = h.byId.get('note-fields')!;
      const todoFields = h.byId.get('todo-fields')!;
      const title = h.byId.get('quick-title')!;
      const body = h.byId.get('quick-body')!;
      const tags = h.byId.get('quick-tags')!;
      const dueOn = h.byId.get('quick-due-on')!;
      const dueTime = h.byId.get('quick-due-time')!;

      expect(title.disabled).toBe(false);
      expect(body.disabled).toBe(false);
      expect(tags.disabled).toBe(false);
      expect(dueOn.disabled).toBe(false);
      expect(dueTime.disabled).toBe(true);

      // Switch to todo mode and fill draft.
      kindTodo.dispatch('click');
      expect(kindTodo.getAttribute('aria-checked')).toBe('true');
      expect(kindTodo.tabIndex).toBe(0);
      expect(kindNote.getAttribute('aria-checked')).toBe('false');
      expect(kindNote.tabIndex).toBe(-1);
      expect(todoFields.classList.contains('hidden')).toBe(false);
      expect(noteFields.classList.contains('hidden')).toBe(true);

      title.value = 'User A todo';
      dueOn.value = '2026-12-22';
      dueOn.dispatch('input');
      dueTime.value = '08:30';
      expect(dueTime.disabled).toBe(false);

      // Same org + host but different userId wipes draft AND resets kind to 'note'.
      h.pushState({
        orgSlug: 'acme',
        serverHost: 'a.ludy.vn',
        userId: 'user-b',
        notesEnabled: true,
        acceleratorLabel: 'Ctrl+Shift+L',
      });
      expect(title.value).toBe('');
      expect(dueOn.value).toBe('');
      expect(dueTime.value).toBe('');
      expect(kindNote.getAttribute('aria-checked')).toBe('true');
      expect(kindNote.tabIndex).toBe(0);
      expect(kindTodo.getAttribute('aria-checked')).toBe('false');
      expect(kindTodo.tabIndex).toBe(-1);
      expect(noteFields.classList.contains('hidden')).toBe(false);
      expect(todoFields.classList.contains('hidden')).toBe(true);
      expect(h.byId.get('body-label')!.textContent).toBe('Nội dung (tùy chọn)');

      // Switch to todo again, then sign out -> resets kind to 'note' and locks all inputs.
      kindTodo.dispatch('click');
      title.value = 'Will be wiped on sign-out';
      h.pushState({
        orgSlug: null,
        serverHost: null,
        userId: null,
        notesEnabled: false,
        acceleratorLabel: 'Ctrl+Shift+L',
      });
      expect(title.value).toBe('');
      expect(kindNote.getAttribute('aria-checked')).toBe('true');
      expect(kindTodo.getAttribute('aria-checked')).toBe('false');
      expect(noteFields.classList.contains('hidden')).toBe(false);
      expect(todoFields.classList.contains('hidden')).toBe(true);
      expect(title.disabled).toBe(true);
      expect(body.disabled).toBe(true);
      expect(tags.disabled).toBe(true);
      expect(dueOn.disabled).toBe(true);
      expect(dueTime.disabled).toBe(true);
      expect(kindNote.getAttribute('aria-disabled')).toBe('true');

      // Sign back in and submit: inputs stay locked and form has aria-busy="true" while in-flight.
      h.pushState({
        orgSlug: 'acme',
        serverHost: 'a.ludy.vn',
        userId: 'user-b',
        notesEnabled: true,
        acceleratorLabel: 'Ctrl+Shift+L',
      });
      title.value = 'Locked while saving';
      form.dispatch('submit');
      expect(form.getAttribute('aria-busy')).toBe('true');
      expect(title.disabled).toBe(true);
      expect(body.disabled).toBe(true);
      expect(tags.disabled).toBe(true);
      expect(dueOn.disabled).toBe(true);
      expect(dueTime.disabled).toBe(true);

      // Ctrl+Enter while busy does not trigger requestSubmit.
      expect(h.dispatchWindow('keydown', { key: 'Enter', ctrlKey: true })).toBe(true);
      expect(h.requestSubmitCount()).toBe(0);

      // Resolve submit: aria-busy clears, inputs remain locked during post-save countdown.
      pendingSubmit.resolve({ ok: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(form.getAttribute('aria-busy')).toBeNull();
      expect(title.disabled).toBe(true);
      expect(body.disabled).toBe(true);
      expect(tags.disabled).toBe(true);
      expect(dueOn.disabled).toBe(true);
      expect(dueTime.disabled).toBe(true);

      // Reopen push cancels savedOk and unlocks inputs again.
      h.pushState({
        orgSlug: 'acme',
        serverHost: 'a.ludy.vn',
        userId: 'user-b',
        notesEnabled: true,
        acceleratorLabel: 'Ctrl+Shift+L',
      });
      expect(title.disabled).toBe(false);
      expect(body.disabled).toBe(false);
      expect(tags.disabled).toBe(false);
      expect(dueOn.disabled).toBe(false);
      expect(dueTime.disabled).toBe(true);
    } finally {
      h.cleanup();
      vi.useRealTimers();
    }
  });

  it('strips inactive-kind hidden fields before submit and trims whitespace-only dueOn (#10505)', async () => {
    const h = createQuickAddHarness();
    try {
      await new Promise((resolve) => setTimeout(resolve, 10));

      const kindNote = h.byId.get('kind-note')!;
      const kindTodo = h.byId.get('kind-todo')!;
      const form = h.byId.get('quick-add-form')!;
      const title = h.byId.get('quick-title')!;
      const tags = h.byId.get('quick-tags')!;
      const dueOn = h.byId.get('quick-due-on')!;
      const dueTime = h.byId.get('quick-due-time')!;

      // Whitespace-only dueOn clears dueTime and disables dueTimeInput.
      dueOn.value = '2026-12-25';
      dueOn.dispatch('input');
      dueTime.value = '10:30';
      expect(dueTime.disabled).toBe(false);
      dueOn.value = '   ';
      dueOn.dispatch('input');
      expect(dueTime.value).toBe('');
      expect(dueTime.disabled).toBe(true);

      // Fill dueOn/dueTime in todo mode, switch back to note mode, fill tags, submit -> dueOn/dueTime stripped.
      kindTodo.dispatch('click');
      dueOn.value = '2026-12-25';
      dueOn.dispatch('input');
      dueTime.value = '09:45';
      kindNote.dispatch('click');
      title.value = 'Note without leaked due date';
      tags.value = 'sales, vip';
      form.dispatch('submit');
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(h.submittedDrafts.length).toBe(1);
      expect(h.submittedDrafts[0]).toMatchObject({
        kind: 'note',
        title: 'Note without leaked due date',
        tags: 'sales, vip',
        dueOn: '',
        dueTime: '',
      });

      // Reopen to clear savedOk, fill tags in note mode, switch to todo mode, submit -> tags stripped and dueOn/dueTime trimmed.
      h.pushState({ orgSlug: 'acme', notesEnabled: true, acceleratorLabel: 'Ctrl+Shift+L' });
      tags.value = 'secret-note-tag';
      kindTodo.dispatch('click');
      title.value = 'Todo without leaked tags';
      dueOn.value = ' 2026-12-26 ';
      dueOn.dispatch('input');
      dueTime.value = ' 14:15 ';
      form.dispatch('submit');
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(h.submittedDrafts.length).toBe(2);
      expect(h.submittedDrafts[1]).toMatchObject({
        kind: 'todo',
        title: 'Todo without leaked tags',
        tags: '',
        dueOn: '2026-12-26',
        dueTime: '14:15',
      });
    } finally {
      h.cleanup();
    }
  });

  it('handles incomplete DOM, throwing onQuickAddState/unsubscribeState, idempotent double-boot, and Ctrl/Cmd+Enter submit fallback (#10505)', async () => {
    // Case 1: Missing required DOM element returns cleanly without throwing or registering listeners.
    const hMissing = createQuickAddHarness({ omitIds: ['quick-submit'] });
    try {
      expect(hMissing.windowListenerCount('keydown')).toBe(0);
      expect(hMissing.windowListenerCount('pagehide')).toBe(0);
      expect(hMissing.docListenerCount('visibilitychange')).toBe(0);
      expect(() => hMissing.dispose()).not.toThrow();
    } finally {
      hMissing.cleanup();
    }

    // Case 2: Throwing onQuickAddState does not crash boot or leak listeners on pagehide.
    const hThrowSub = createQuickAddHarness({
      onStateImpl: () => {
        throw new Error('preload subscribe boom');
      },
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(hThrowSub.byId.get('quick-submit')!.disabled).toBe(false);
      expect(hThrowSub.windowListenerCount('keydown')).toBe(1);
      hThrowSub.dispatchWindow('pagehide');
      expect(hThrowSub.windowListenerCount('keydown')).toBe(0);
      expect(hThrowSub.byId.get('quick-add-form')!.listenerCount('submit')).toBe(0);
    } finally {
      hThrowSub.cleanup();
    }

    // Case 3: Throwing unsubscribeState still removes all window, document, and DOM listeners.
    let throwUnsubCalls = 0;
    const hThrowUnsub = createQuickAddHarness({
      onStateImpl: () => () => {
        throwUnsubCalls += 1;
        throw new Error('unsubscribe boom');
      },
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(() => hThrowUnsub.dispatchWindow('pagehide')).not.toThrow();
      expect(throwUnsubCalls).toBe(1);
      expect(hThrowUnsub.windowListenerCount('keydown')).toBe(0);
      expect(hThrowUnsub.windowListenerCount('blur')).toBe(0);
      expect(hThrowUnsub.windowListenerCount('pagehide')).toBe(0);
      expect(hThrowUnsub.windowListenerCount('beforeunload')).toBe(0);
      expect(hThrowUnsub.docListenerCount('visibilitychange')).toBe(0);
      expect(hThrowUnsub.byId.get('quick-add-form')!.listenerCount('submit')).toBe(0);
      expect(hThrowUnsub.byId.get('quick-title')!.listenerCount('input')).toBe(0);
    } finally {
      hThrowUnsub.cleanup();
    }

    // Case 4: Double-booting on the same window/document disposes the previous instance, resets stale DOM kind/label, and submits once.
    const hDouble = createQuickAddHarness();
    try {
      await new Promise((resolve) => setTimeout(resolve, 10));
      hDouble.byId.get('kind-todo')!.dispatch('click');
      hDouble.byId.get('quick-submit')!.textContent = 'Đang lưu...';
      const disposeSecond = bootQuickAddUi();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(hDouble.unsubscribedCount()).toBe(1);
      expect(hDouble.windowListenerCount('keydown')).toBe(1);
      expect(hDouble.byId.get('quick-add-form')!.listenerCount('submit')).toBe(1);
      expect(hDouble.byId.get('kind-note')!.getAttribute('aria-checked')).toBe('true');
      expect(hDouble.byId.get('kind-todo')!.getAttribute('aria-checked')).toBe('false');
      expect(hDouble.byId.get('quick-submit')!.textContent).toBe('Lưu vào Ludy');

      // Calling stale first disposer is a no-op and does not tear down the active second instance.
      hDouble.dispose();
      expect(hDouble.byId.get('quick-add-form')!.listenerCount('submit')).toBe(1);

      hDouble.byId.get('quick-title')!.value = 'Single submit only';
      hDouble.byId.get('quick-add-form')!.dispatch('submit');
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(hDouble.submittedDrafts.length).toBe(1);

      disposeSecond();
      expect(hDouble.unsubscribedCount()).toBe(2);
      expect(hDouble.windowListenerCount('keydown')).toBe(0);
      expect(hDouble.byId.get('quick-add-form')!.listenerCount('submit')).toBe(0);
    } finally {
      hDouble.cleanup();
    }

    // Case 5: Ctrl/Cmd+Enter falls back safely when form.requestSubmit is absent or throws.
    const hNoReqSubmit = createQuickAddHarness({ requestSubmitImpl: null });
    try {
      await new Promise((resolve) => setTimeout(resolve, 10));
      hNoReqSubmit.byId.get('quick-title')!.value = 'Submitted without requestSubmit';
      expect(hNoReqSubmit.dispatchWindow('keydown', { key: 'Enter', metaKey: true })).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(hNoReqSubmit.submittedDrafts.length).toBe(1);
      expect(hNoReqSubmit.submittedDrafts[0]!.title).toBe('Submitted without requestSubmit');
    } finally {
      hNoReqSubmit.cleanup();
    }

    const hThrowReqSubmit = createQuickAddHarness({
      requestSubmitImpl: () => {
        throw new Error('requestSubmit unsupported');
      },
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 10));
      hThrowReqSubmit.byId.get('quick-title')!.value = 'Submitted after requestSubmit throw';
      expect(hThrowReqSubmit.dispatchWindow('keydown', { key: 'Enter', ctrlKey: true })).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(hThrowReqSubmit.submittedDrafts.length).toBe(1);
      expect(hThrowReqSubmit.submittedDrafts[0]!.title).toBe('Submitted after requestSubmit throw');
    } finally {
      hThrowReqSubmit.cleanup();
    }
  });
});
