// SPDX-License-Identifier: AGPL-3.0-only
// DOM and accessibility unit tests for Quick Add window (focus management, helper hints, aria-invalid, 1200ms auto-close).
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { bootQuickAddUi, type QuickAddViewState } from '../src/capture/ui/quick-add-ui.ts';

interface FakeEvent {
  preventDefault(): void;
  key?: string;
  keyCode?: number;
  isComposing?: boolean;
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
    dispatch(type: string, ev: Partial<FakeEvent> = {}) {
      const full: FakeEvent = { preventDefault() {}, ...ev };
      for (const cb of listeners.get(type) ?? []) cb(full);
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
    expect(stripTypeScriptTypes(quickAddSrc, { mode: 'strip' })).not.toMatch(/\bimport\s+[^'"]*['"]\.\//);
  });
});
