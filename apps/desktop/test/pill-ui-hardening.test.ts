// SPDX-License-Identifier: AGPL-3.0-only
// Hardening tests for Ludy Desktop's floating recording pill UI controller (#11275).
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  PILL_STOPPING_LABEL,
  PILL_STOP_LABEL,
  applyPillQuickTagPrefix,
  bootPillUi,
  formatPillNoteToggleAriaLabel,
  hasPillNoteBody,
  sanitizePillText,
  type PillNoteResponse,
  type PillViewPayload,
} from '../src/capture/ui/pill-ui.ts';

interface FakeEvent {
  key?: string;
  code?: string;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  repeat?: boolean;
  isComposing?: boolean;
  keyCode?: number;
  defaultPrevented: boolean;
  preventDefault(): void;
}

interface FakeHardeningEl {
  id: string;
  textContent: string;
  value: string;
  disabled: boolean;
  dataset: Record<string, string | undefined>;
  classList: {
    add(c: string): Set<string>;
    remove(c: string): boolean;
    contains(c: string): boolean;
  };
  setAttribute(k: string, v: string): Map<string, string>;
  removeAttribute(k: string): boolean;
  getAttribute(k: string): string | null;
  focus(): void;
  setSelectionRange(): void;
  contains: ((node: unknown) => boolean) | undefined;
  addEventListener(type: string, cb: (ev: FakeEvent) => void): void;
  removeEventListener(type: string, cb: (ev: FakeEvent) => void): void;
  listenerCount(type?: string): number;
  counts(): { addedCount: number; removedCount: number };
  dispatch(type: string, init?: Partial<Omit<FakeEvent, 'preventDefault' | 'defaultPrevented'>>): FakeEvent;
}

function makeHardeningEl(id: string, onFocus?: (el: FakeHardeningEl) => void, children?: Set<unknown>): FakeHardeningEl {
  const listeners = new Map<string, Set<(ev: FakeEvent) => void>>();
  const classes = new Set<string>();
  const attrs = new Map<string, string>();
  let addedCount = 0;
  let removedCount = 0;

  const el: FakeHardeningEl = {
    id,
    textContent: '',
    value: '',
    disabled: false,
    dataset: {} as Record<string, string | undefined>,
    classList: {
      add: (c: string) => classes.add(c),
      remove: (c: string) => classes.delete(c),
      contains: (c: string) => classes.has(c),
    },
    setAttribute: (k: string, v: string) => attrs.set(k, v),
    removeAttribute: (k: string) => attrs.delete(k),
    getAttribute: (k: string) => attrs.get(k) ?? null,
    focus: () => {
      onFocus?.(el);
    },
    setSelectionRange: () => undefined,
    contains: children ? (node: unknown) => node === el || children.has(node) : undefined,
    addEventListener(type: string, cb: (ev: FakeEvent) => void) {
      const set = listeners.get(type) ?? new Set<(ev: FakeEvent) => void>();
      set.add(cb);
      listeners.set(type, set);
      addedCount += 1;
    },
    removeEventListener(type: string, cb: (ev: FakeEvent) => void) {
      if (listeners.get(type)?.delete(cb)) {
        removedCount += 1;
      }
    },
    listenerCount(type?: string) {
      if (type !== undefined) return listeners.get(type)?.size ?? 0;
      let total = 0;
      for (const set of listeners.values()) total += set.size;
      return total;
    },
    counts: () => ({ addedCount, removedCount }),
    dispatch(type: string, init: Partial<Omit<FakeEvent, 'preventDefault' | 'defaultPrevented'>> = {}) {
      const ev: FakeEvent = {
        ...init,
        defaultPrevented: false,
        preventDefault() {
          ev.defaultPrevented = true;
        },
      };
      for (const cb of Array.from(listeners.get(type) ?? [])) {
        cb(ev);
      }
      return ev;
    },
  };
  return el;
}

const ALL_PILL_IDS = [
  'pill-shell',
  'pill-paused-badge',
  'pill-pause',
  'pill-title',
  'pill-clock',
  'pill-warning',
  'pill-mac-settings',
  'pill-stop',
  'pill-event',
  'pill-event-title',
  'pill-detach',
  'pill-detach-status',
  'pill-bookmark',
  'pill-note-toggle',
  'pill-notes-count',
  'pill-note-bar',
  'pill-note-timestamp',
  'pill-note-input',
  'pill-note-save',
  'pill-note-status',
  'pill-sync-badge',
  'pill-recent-markers',
  'pill-recent-markers-list',
  'pill-audio-health',
  'pill-health-app',
  'pill-health-mic',
  'pill-tag-decision',
  'pill-tag-pricing',
  'pill-tag-action',
  'pill-tag-risk',
  'pill-tag-question',
] as const;

const REQUIRED_PILL_IDS = [
  'pill-title',
  'pill-clock',
  'pill-warning',
  'pill-stop',
  'pill-event',
  'pill-event-title',
  'pill-detach',
  'pill-detach-status',
] as const;

const flush = () => new Promise((resolve) => setTimeout(resolve, 10));

function createPillHarness(options?: { omitIds?: readonly string[]; withContains?: boolean }) {
  const omit = new Set(options?.omitIds ?? []);
  const withContains = options?.withContains ?? true;
  const noteBarChildren = new Set<unknown>();
  const docListeners = new Map<string, Set<() => void>>();
  const winListeners = new Map<string, Set<(ev?: FakeEvent) => void>>();

  const doc = {
    hidden: false,
    activeElement: null as FakeHardeningEl | null,
    getElementById: (id: string) => byId.get(id) ?? null,
    addEventListener(type: string, cb: () => void) {
      const set = docListeners.get(type) ?? new Set<() => void>();
      set.add(cb);
      docListeners.set(type, set);
    },
    removeEventListener(type: string, cb: () => void) {
      docListeners.get(type)?.delete(cb);
    },
    dispatch(type: string) {
      for (const cb of Array.from(docListeners.get(type) ?? [])) cb();
    },
  };

  const onFocus = (el: FakeHardeningEl) => {
    doc.activeElement = el;
  };

  const byId = new Map<string, FakeHardeningEl>();
  for (const id of ALL_PILL_IDS) {
    if (omit.has(id)) continue;
    const el = makeHardeningEl(id, onFocus, id === 'pill-note-bar' && withContains ? noteBarChildren : undefined);
    byId.set(id, el);
  }
  for (const childId of [
    'pill-note-input',
    'pill-note-save',
    'pill-tag-decision',
    'pill-tag-pricing',
    'pill-tag-action',
    'pill-tag-risk',
    'pill-tag-question',
  ]) {
    const child = byId.get(childId);
    if (child) noteBarChildren.add(child);
  }
  byId.get('pill-note-bar')?.classList.add('hidden');
  byId.get('pill-notes-count')?.classList.add('hidden');
  byId.get('pill-note-status')?.classList.add('hidden');
  byId.get('pill-sync-badge')?.classList.add('hidden');
  byId.get('pill-recent-markers')?.classList.add('hidden');
  byId.get('pill-audio-health')?.classList.add('hidden');

  const dispatchWindow = (type: string, opts?: Partial<Omit<FakeEvent, 'defaultPrevented' | 'preventDefault'>>) => {
    const ev: FakeEvent = {
      ...opts,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
    };
    for (const cb of Array.from(winListeners.get(type) ?? [])) cb(ev);
    return ev;
  };

  const makeWindow = (bridge: Record<string, unknown>) => ({
    ludyDesktopBridge: bridge,
    addEventListener(type: string, cb: (ev?: FakeEvent) => void) {
      const set = winListeners.get(type) ?? new Set<(ev?: FakeEvent) => void>();
      set.add(cb);
      winListeners.set(type, set);
    },
    removeEventListener(type: string, cb: (ev?: FakeEvent) => void) {
      winListeners.get(type)?.delete(cb);
    },
  });

  return { byId, doc, docListeners, winListeners, noteBarChildren, dispatchWindow, makeWindow };
}

describe('pill-ui hardening (#11275)', () => {
  it('sanitizes text with grapheme-safe code-point clamping, preserves valid interior emoji ZWJ, and rejects tag-only note drafts', () => {
    // Valid interior emoji ZWJ sequences are preserved intact.
    expect(sanitizePillText('Họp 👨‍💻 chốt 👨‍👩‍👧‍👦 kế hoạch 🏳️‍🌈 🧑‍⚕️ ❤️‍🔥')).toBe(
      'Họp 👨‍💻 chốt 👨‍👩‍👧‍👦 kế hoạch 🏳️‍🌈 🧑‍⚕️ ❤️‍🔥',
    );

    // Stray/edge/non-emoji ZWJ and BiDi/control chars are stripped.
    expect(sanitizePillText('\u200D👨‍💻\u200D')).toBe('👨‍💻');
    expect(sanitizePillText('a\u200Db')).toBe('ab');
    expect(sanitizePillText('👨\u200D\u200D💻')).toBe('👨💻');
    expect(sanitizePillText('\u202E\u2066\u200B\u200D\u0007\uFEFF')).toBe('');

    // Grapheme-safe clamping never splits an emoji ZWJ sequence or combining mark cluster.
    expect(sanitizePillText('abc👨‍👩‍👧‍👦def', 5)).toBe('abc');
    expect(sanitizePillText('abc👨‍👩‍👧‍👦def', 10)).toBe('abc👨‍👩‍👧‍👦');
    expect(sanitizePillText('Hi e\u0301\u0323x', 4)).toBe('Hi');
    expect(sanitizePillText('Hi e\u0301\u0323x', 5)).toBe('Hi \u1EB9\u0301');
    expect(sanitizePillText('Hi x\u0301\u0302z', 5)).toBe('Hi');
    expect(sanitizePillText('🎯'.repeat(12), 10)).toBe('🎯'.repeat(10));

    // Default cap bounds oversized text to 500 code points; invalid limits fail closed.
    expect(Array.from(sanitizePillText('a'.repeat(800))).length).toBe(500);
    expect(sanitizePillText('Họp tuần', 0)).toBe('');
    expect(sanitizePillText('Họp tuần', -5)).toBe('');
    expect(sanitizePillText('Họp tuần', Number.NaN)).toBe('');
    expect(sanitizePillText('Họp tuần', Number.POSITIVE_INFINITY)).toBe('');

    // Quick-tag prefix application clamps oversized drafts without breaking normal prefix trailing space.
    expect(applyPillQuickTagPrefix('', '[Quyết định] ')).toBe('[Quyết định] ');
    expect(Array.from(applyPillQuickTagPrefix('x'.repeat(700), '[Quyết định] ')).length).toBe(500);

    // Tag-only note body detection rejects empty/prefix-only drafts and allows real bodies.
    expect(hasPillNoteBody('')).toBe(false);
    expect(hasPillNoteBody('   ')).toBe(false);
    expect(hasPillNoteBody('[Quyết định]')).toBe(false);
    expect(hasPillNoteBody('[Quyết định] ')).toBe(false);
    expect(hasPillNoteBody('[Giá/Chốt]')).toBe(false);
    expect(hasPillNoteBody('[Giá/Chốt] ')).toBe(false);
    expect(hasPillNoteBody('  [Việc cần làm]   ')).toBe(false);
    expect(hasPillNoteBody('[Rủi ro] ')).toBe(false);
    expect(hasPillNoteBody('[Câu hỏi]\u200B\u202E ')).toBe(false);
    expect(hasPillNoteBody('[Quyết định] '.normalize('NFD'))).toBe(false);
    expect(hasPillNoteBody('[Giá/Chốt] 15tr')).toBe(true);
    expect(hasPillNoteBody('[Rủi ro] Thiếu hàng')).toBe(true);
    expect(hasPillNoteBody('[Quyết định] Chốt giá 15tr')).toBe(true);
    expect(hasPillNoteBody('[Câu hỏi] 👨‍💻')).toBe(true);
    expect(hasPillNoteBody('[Q4]')).toBe(true);
    expect(hasPillNoteBody('Gửi báo giá thứ 6')).toBe(true);

    // Dynamic accessible toggle label helper formats state and capped count cleanly.
    expect(formatPillNoteToggleAriaLabel(false, 0)).toBe('Mở khung ghi chú nhanh');
    expect(formatPillNoteToggleAriaLabel(true, 0)).toBe('Đóng khung ghi chú nhanh');
    expect(formatPillNoteToggleAriaLabel(false, 3)).toBe('Mở khung ghi chú nhanh (3 ghi chú)');
    expect(formatPillNoteToggleAriaLabel(true, 3.9)).toBe('Đóng khung ghi chú nhanh (3 ghi chú)');
    expect(formatPillNoteToggleAriaLabel(false, 1200)).toBe('Mở khung ghi chú nhanh (hơn 999 ghi chú)');
    expect(formatPillNoteToggleAriaLabel(true, 1200)).toBe('Đóng khung ghi chú nhanh (hơn 999 ghi chú)');
    expect(formatPillNoteToggleAriaLabel(false, Number.NaN)).toBe('Mở khung ghi chú nhanh');
    expect(formatPillNoteToggleAriaLabel(false, -4)).toBe('Mở khung ghi chú nhanh');

    // Keep pill-ui.ts self-contained (zero runtime module imports) and free of em dashes.
    const pillSrc = readFileSync(fileURLToPath(new URL('../src/capture/ui/pill-ui.ts', import.meta.url)), 'utf8');
    expect(pillSrc).not.toContain('\u2014');
    expect(stripTypeScriptTypes(pillSrc, { mode: 'strip' })).not.toMatch(/\bimport\s+[^'"]*['"]\.\//);
  });

  it('enforces a single active controller per window/document in bootPillUi() and guards missing required DOM nodes', async () => {
    const g = globalThis as Record<string, unknown>;
    const prevWindow = g.window;
    const prevDocument = g.document;
    try {
      // Missing any required DOM node returns safely without throwing or calling bridge listeners.
      for (const missingId of REQUIRED_PILL_IDS) {
        const partial = createPillHarness({ omitIds: [missingId] });
        let initCalled = 0;
        let updateSubCalled = 0;
        g.document = partial.doc;
        g.window = partial.makeWindow({
          pillInit: async () => {
            initCalled += 1;
            return null;
          },
          pillStop: async () => undefined,
          pillDetachEvent: async () => ({ ok: true }),
          onPillUpdate: () => {
            updateSubCalled += 1;
            return () => undefined;
          },
        });
        expect(() => bootPillUi()).not.toThrow();
        expect(initCalled).toBe(0);
        expect(updateSubCalled).toBe(0);
      }

      // Calling bootPillUi() twice on the same window/document disposes the prior controller completely.
      const h = createPillHarness();
      const counts = { stop: 0, pause: 0, bookmark: 0, note: 0, unsubUpdate: 0, unsubFocus: 0 };
      let resolveFirstInit!: (state: PillViewPayload) => void;
      let initInvocation = 0;

      g.document = h.doc;
      g.window = h.makeWindow({
        pillInit: () => {
          initInvocation += 1;
          if (initInvocation === 1) {
            return new Promise<PillViewPayload>((resolve) => {
              resolveFirstInit = resolve;
            });
          }
          return Promise.resolve<PillViewPayload>({
            meetingId: 'm-second',
            title: 'Lần khởi tạo 2',
            elapsedMs: 12_000,
            warning: null,
          });
        },
        pillStop: async () => {
          counts.stop += 1;
          return { ok: false };
        },
        pillPause: async () => {
          counts.pause += 1;
          return { ok: true };
        },
        pillResume: async () => ({ ok: true }),
        pillDetachEvent: async () => ({ ok: true }),
        pillBookmark: async () => {
          counts.bookmark += 1;
          return { ok: true, notesCount: counts.bookmark };
        },
        pillQuickNote: async () => {
          counts.note += 1;
          return { ok: true, notesCount: counts.note };
        },
        pillSetExpanded: async (expanded: boolean) => ({ ok: true, expanded }),
        onPillUpdate: () => () => {
          counts.unsubUpdate += 1;
        },
        onPillFocusNote: () => () => {
          counts.unsubFocus += 1;
        },
      });

      bootPillUi();
      const disposeSecond = bootPillUi();
      await flush();

      expect(counts.unsubUpdate).toBe(1);
      expect(counts.unsubFocus).toBe(1);
      expect(h.byId.get('pill-stop')!.listenerCount('click')).toBe(1);
      expect(h.byId.get('pill-pause')!.listenerCount('click')).toBe(1);
      expect(h.byId.get('pill-bookmark')!.listenerCount('click')).toBe(1);
      expect(h.byId.get('pill-note-save')!.listenerCount('click')).toBe(1);

      // Late pillInit() resolution from the disposed first controller must not overwrite DOM.
      resolveFirstInit({
        meetingId: 'm-first',
        title: 'Lần khởi tạo cũ',
        elapsedMs: 1_000,
        warning: null,
      });
      await flush();
      expect(h.byId.get('pill-title')!.textContent).toBe('Lần khởi tạo 2');

      // Each action fires exactly once per click.
      h.byId.get('pill-stop')!.dispatch('click');
      await flush();
      h.byId.get('pill-pause')!.dispatch('click');
      await flush();
      h.byId.get('pill-bookmark')!.dispatch('click');
      await flush();
      h.byId.get('pill-note-toggle')!.dispatch('click');
      const input = h.byId.get('pill-note-input')!;
      input.value = 'Ghi chú duy nhất';
      input.dispatch('input');
      h.byId.get('pill-note-save')!.dispatch('click');
      await flush();

      expect(counts.stop).toBe(1);
      expect(counts.pause).toBe(1);
      expect(counts.bookmark).toBe(1);
      expect(counts.note).toBe(1);

      // Re-booting with a new window on the same document also disposes the previous controller.
      g.window = h.makeWindow({
        pillInit: async () => null,
        pillStop: async () => {
          counts.stop += 1;
          return { ok: false };
        },
        pillDetachEvent: async () => ({ ok: true }),
        onPillUpdate: () => () => {
          counts.unsubUpdate += 1;
        },
      });
      const disposeThird = bootPillUi();
      expect(counts.unsubUpdate).toBe(2);
      expect(counts.unsubFocus).toBe(2);
      h.byId.get('pill-stop')!.dispatch('click');
      await flush();
      expect(counts.stop).toBe(2);

      // Explicit dispose is idempotent and clears all remaining listeners.
      disposeSecond();
      disposeThird();
      disposeThird();
      expect(counts.unsubUpdate).toBe(3);
      expect(h.byId.get('pill-stop')!.listenerCount()).toBe(0);
      expect(h.winListeners.get('blur')?.size ?? 0).toBe(0);
      expect(h.docListeners.get('visibilitychange')?.size ?? 0).toBe(0);
    } finally {
      g.window = prevWindow;
      g.document = prevDocument;
    }
  });

  it('unlocks stopping and restores pill controls when bridge.pillStop() resolves to { ok: false } or false', async () => {
    const g = globalThis as Record<string, unknown>;
    const prevWindow = g.window;
    const prevDocument = g.document;
    try {
      const h = createPillHarness();
      let resolveStop!: (res: void | { ok?: boolean } | boolean) => void;
      let stopCalls = 0;

      g.document = h.doc;
      g.window = h.makeWindow({
        pillInit: async (): Promise<PillViewPayload> => ({
          meetingId: 'm-stop-unlock',
          title: 'Họp giao ban',
          elapsedMs: 30_000,
          warning: 'Thiếu quyền âm thanh',
          macAudioSettingsAvailable: true,
          eventTitle: 'Weekly Sync',
          eventDetached: false,
          notesExpanded: true,
        }),
        pillStop: () => {
          stopCalls += 1;
          return new Promise<void | { ok?: boolean } | boolean>((resolve) => {
            resolveStop = resolve;
          });
        },
        pillDetachEvent: async () => ({ ok: true }),
        onPillUpdate: () => () => undefined,
      });

      const dispose = bootPillUi();
      await flush();

      const stopBtn = h.byId.get('pill-stop')!;
      const pauseBtn = h.byId.get('pill-pause')!;
      const bookmarkBtn = h.byId.get('pill-bookmark')!;
      const noteToggleBtn = h.byId.get('pill-note-toggle')!;
      const detachBtn = h.byId.get('pill-detach')!;
      const macSettingsBtn = h.byId.get('pill-mac-settings')!;
      const noteInputEl = h.byId.get('pill-note-input')!;
      const noteSaveBtn = h.byId.get('pill-note-save')!;
      const decisionChip = h.byId.get('pill-tag-decision')!;

      // 1. Resolving { ok: false } unlocks stopping and restores every control.
      stopBtn.dispatch('click');
      expect(stopBtn.disabled).toBe(true);
      expect(stopBtn.textContent).toBe(PILL_STOPPING_LABEL);
      expect(pauseBtn.disabled).toBe(true);
      expect(bookmarkBtn.disabled).toBe(true);
      expect(noteToggleBtn.disabled).toBe(true);
      expect(detachBtn.disabled).toBe(true);
      expect(macSettingsBtn.disabled).toBe(true);
      expect(noteInputEl.disabled).toBe(true);
      expect(noteSaveBtn.disabled).toBe(true);
      expect(decisionChip.disabled).toBe(true);

      resolveStop({ ok: false });
      await flush();

      expect(stopBtn.disabled).toBe(false);
      expect(stopBtn.textContent).toBe(PILL_STOP_LABEL);
      expect(pauseBtn.disabled).toBe(false);
      expect(bookmarkBtn.disabled).toBe(false);
      expect(noteToggleBtn.disabled).toBe(false);
      expect(detachBtn.disabled).toBe(false);
      expect(macSettingsBtn.disabled).toBe(false);
      expect(noteInputEl.disabled).toBe(false);
      expect(noteSaveBtn.disabled).toBe(false);
      expect(decisionChip.disabled).toBe(false);

      // 2. Resolving boolean false also unlocks stopping cleanly.
      stopBtn.dispatch('click');
      expect(stopBtn.disabled).toBe(true);
      resolveStop(false);
      await flush();
      expect(stopBtn.disabled).toBe(false);
      expect(stopBtn.textContent).toBe(PILL_STOP_LABEL);

      // 3. Resolving { ok: true } keeps stopping locked while the main process closes the pill.
      stopBtn.dispatch('click');
      resolveStop({ ok: true });
      await flush();
      expect(stopCalls).toBe(3);
      expect(stopBtn.disabled).toBe(true);
      expect(stopBtn.textContent).toBe(PILL_STOPPING_LABEL);

      dispose();
    } finally {
      g.window = prevWindow;
      g.document = prevDocument;
    }
  });

  it('rescues keyboard focus to noteToggleBtn whenever noteBarEl collapses or reverts with focus anywhere inside it', async () => {
    const g = globalThis as Record<string, unknown>;
    const prevWindow = g.window;
    const prevDocument = g.document;
    try {
      const h = createPillHarness({ withContains: true });
      let pushUpdate: (state: PillViewPayload) => void = () => {};
      let expandHandler: (expanded: boolean) => Promise<{ ok: boolean; expanded: boolean }> = async (expanded) => ({
        ok: true,
        expanded,
      });

      g.document = h.doc;
      g.window = h.makeWindow({
        pillInit: async (): Promise<PillViewPayload> => ({
          meetingId: 'm-focus',
          title: 'Họp chốt thiết kế',
          elapsedMs: 15_000,
          warning: null,
          notesExpanded: true,
        }),
        pillStop: async () => undefined,
        pillDetachEvent: async () => ({ ok: true }),
        pillSetExpanded: (expanded: boolean) => expandHandler(expanded),
        onPillUpdate: (cb: (state: PillViewPayload) => void) => {
          pushUpdate = cb;
          return () => undefined;
        },
      });

      const dispose = bootPillUi();
      await flush();

      const noteToggleBtn = h.byId.get('pill-note-toggle')!;
      const noteBarEl = h.byId.get('pill-note-bar')!;
      const noteSaveBtn = h.byId.get('pill-note-save')!;
      const decisionChip = h.byId.get('pill-tag-decision')!;
      const actionChip = h.byId.get('pill-tag-action')!;
      const pauseBtn = h.byId.get('pill-pause')!;

      // 1. Server collapses noteBarEl while focus is on a quick-tag chip -> rescues focus to noteToggleBtn.
      decisionChip.focus();
      expect(h.doc.activeElement).toBe(decisionChip);
      pushUpdate({
        meetingId: 'm-focus',
        title: 'Họp chốt thiết kế',
        elapsedMs: 16_000,
        warning: null,
        notesExpanded: false,
      });
      expect(noteBarEl.classList.contains('hidden')).toBe(true);
      expect(h.doc.activeElement).toBe(noteToggleBtn);

      // 2. Server collapses noteBarEl while focus is on noteSaveBtn -> rescues focus to noteToggleBtn.
      pushUpdate({
        meetingId: 'm-focus',
        title: 'Họp chốt thiết kế',
        elapsedMs: 17_000,
        warning: null,
        notesExpanded: true,
      });
      noteSaveBtn.focus();
      expect(h.doc.activeElement).toBe(noteSaveBtn);
      pushUpdate({
        meetingId: 'm-focus',
        title: 'Họp chốt thiết kế',
        elapsedMs: 18_000,
        warning: null,
        notesExpanded: false,
      });
      expect(h.doc.activeElement).toBe(noteToggleBtn);

      // 3. Reverted expand while focus moved to a quick-tag chip or noteSaveBtn -> rescues focus to noteToggleBtn.
      let resolveExpand!: (res: { ok: boolean; expanded: boolean }) => void;
      expandHandler = () =>
        new Promise<{ ok: boolean; expanded: boolean }>((resolve) => {
          resolveExpand = resolve;
        });
      noteToggleBtn.dispatch('click');
      expect(noteBarEl.classList.contains('hidden')).toBe(false);
      actionChip.focus();
      expect(h.doc.activeElement).toBe(actionChip);
      resolveExpand({ ok: false, expanded: false });
      await flush();
      expect(noteBarEl.classList.contains('hidden')).toBe(true);
      expect(h.doc.activeElement).toBe(noteToggleBtn);

      // 4. Reverted expand on rejection while focus is on noteSaveBtn -> rescues focus to noteToggleBtn.
      let rejectExpand!: (err: Error) => void;
      expandHandler = () =>
        new Promise<{ ok: boolean; expanded: boolean }>((_resolve, reject) => {
          rejectExpand = reject;
        });
      noteToggleBtn.dispatch('click');
      noteSaveBtn.focus();
      rejectExpand(new Error('resize failed'));
      await flush();
      expect(noteBarEl.classList.contains('hidden')).toBe(true);
      expect(h.doc.activeElement).toBe(noteToggleBtn);

      // 5. Pressing Escape while focused on noteSaveBtn collapses noteBarEl and returns focus to noteToggleBtn.
      expandHandler = async (expanded) => ({ ok: true, expanded });
      noteToggleBtn.dispatch('click');
      await flush();
      noteSaveBtn.focus();
      noteSaveBtn.dispatch('keydown', { key: 'Escape' });
      expect(noteBarEl.classList.contains('hidden')).toBe(true);
      expect(h.doc.activeElement).toBe(noteToggleBtn);

      // 6. Collapsing noteBarEl while focus is outside (e.g. pauseBtn) does NOT steal focus.
      noteToggleBtn.dispatch('click');
      await flush();
      pauseBtn.focus();
      pushUpdate({
        meetingId: 'm-focus',
        title: 'Họp chốt thiết kế',
        elapsedMs: 19_000,
        warning: null,
        notesExpanded: false,
      });
      expect(h.doc.activeElement).toBe(pauseBtn);

      dispose();
    } finally {
      g.window = prevWindow;
      g.document = prevDocument;
    }
  });

  it('refuses quick-tag-only submits and guards Enter/Escape during Vietnamese IME composition', async () => {
    const g = globalThis as Record<string, unknown>;
    const prevWindow = g.window;
    const prevDocument = g.document;
    try {
      const h = createPillHarness();
      const submitted: Array<{ text: string; elapsedSeconds?: number }> = [];

      g.document = h.doc;
      g.window = h.makeWindow({
        pillInit: async (): Promise<PillViewPayload> => ({
          meetingId: 'm-ime',
          title: 'Họp sản phẩm',
          elapsedMs: 42_000,
          warning: null,
          notesExpanded: true,
        }),
        pillStop: async () => undefined,
        pillDetachEvent: async () => ({ ok: true }),
        pillQuickNote: async (text: string, elapsedSeconds?: number): Promise<PillNoteResponse> => {
          submitted.push({ text, ...(elapsedSeconds !== undefined ? { elapsedSeconds } : {}) });
          return { ok: true, notesCount: submitted.length };
        },
        pillSetExpanded: async (expanded: boolean) => ({ ok: true, expanded }),
        onPillUpdate: () => () => undefined,
      });

      const dispose = bootPillUi();
      await flush();

      const input = h.byId.get('pill-note-input')!;
      const saveBtn = h.byId.get('pill-note-save')!;
      const noteBar = h.byId.get('pill-note-bar')!;
      const decisionChip = h.byId.get('pill-tag-decision')!;
      const pricingChip = h.byId.get('pill-tag-pricing')!;

      // Manual tag-only drafts submitted via Enter or Save button are refused without calling pillQuickNote.
      for (const prefix of ['[Quyết định] ', '[Giá/Chốt] ', '[Việc cần làm] ', '[Rủi ro] ', '[Câu hỏi] ']) {
        input.value = prefix;
        input.dispatch('input');
        input.dispatch('keydown', { key: 'Enter', repeat: false });
        saveBtn.dispatch('click');
        await flush();
      }
      expect(submitted).toEqual([]);
      expect(input.value).toBe('[Câu hỏi] ');

      // Vietnamese IME compositionstart blocks Enter submit, Escape collapse, marker chip click, and Alt+1..5 shortcuts.
      input.value = '[Câu hỏi] Khi nào bàn giao';
      input.dispatch('input');
      input.dispatch('compositionstart');

      const enterDuringIme = input.dispatch('keydown', { key: 'Enter', isComposing: false, keyCode: 13 });
      const escDuringIme = input.dispatch('keydown', { key: 'Escape', isComposing: false, keyCode: 27 });
      const altDuringIme = h.dispatchWindow('keydown', { altKey: true, key: '1', code: 'Digit1' });
      decisionChip.dispatch('click');
      await flush();

      expect(enterDuringIme.defaultPrevented).toBe(false);
      expect(escDuringIme.defaultPrevented).toBe(false);
      expect(altDuringIme.defaultPrevented).toBe(false);
      expect(submitted).toEqual([]);
      expect(noteBar.classList.contains('hidden')).toBe(false);

      // Once compositionend fires, Enter submits cleanly.
      input.dispatch('compositionend');
      const enterAfterIme = input.dispatch('keydown', { key: 'Enter', isComposing: false, keyCode: 13 });
      await flush();

      expect(enterAfterIme.defaultPrevented).toBe(true);
      expect(submitted).toEqual([{ text: '[Câu hỏi] Khi nào bàn giao', elapsedSeconds: 42 }]);
      expect(input.value).toBe('');

      // 1-click marker chip and Alt+2 shortcut send canonical markers cleanly; key repeat is ignored.
      pricingChip.dispatch('click');
      await flush();
      expect(submitted[1]).toEqual({ text: '[Giá/Chốt]', elapsedSeconds: 42 });

      const repeatAlt = h.dispatchWindow('keydown', { altKey: true, key: '4', code: 'Digit4', repeat: true });
      const validAlt = h.dispatchWindow('keydown', { altKey: true, key: '4', code: 'Digit4', repeat: false });
      await flush();
      expect(repeatAlt.defaultPrevented).toBe(false);
      expect(validAlt.defaultPrevented).toBe(true);
      expect(submitted[2]).toEqual({ text: '[Rủi ro]', elapsedSeconds: 42 });

      // Window blur resets stuck composition state so Escape/Enter remain usable.
      input.dispatch('compositionstart');
      h.dispatchWindow('blur');
      input.dispatch('keydown', { key: 'Escape' });
      expect(noteBar.classList.contains('hidden')).toBe(true);

      // After dispose(), window Alt+1..5 shortcuts are completely detached.
      dispose();
      const afterDisposeAlt = h.dispatchWindow('keydown', { altKey: true, key: '1', code: 'Digit1' });
      await flush();
      expect(afterDisposeAlt.defaultPrevented).toBe(false);
      expect(submitted).toHaveLength(3);
    } finally {
      g.window = prevWindow;
      g.document = prevDocument;
    }
  });

  it('clamps oversized rendered fields/notes and updates noteToggleBtn aria-label dynamically with state and capped count', async () => {
    const g = globalThis as Record<string, unknown>;
    const prevWindow = g.window;
    const prevDocument = g.document;
    try {
      const h = createPillHarness();
      let pushUpdate: (state: PillViewPayload) => void = () => {};
      const submitted: string[] = [];

      g.document = h.doc;
      g.window = h.makeWindow({
        pillInit: async (): Promise<PillViewPayload> => ({
          meetingId: 'm-bounds',
          title: `👨‍💻 ${'T'.repeat(250)}\u202E`,
          elapsedMs: 5_000,
          warning: `${'W'.repeat(300)}\u0007`,
          eventTitle: `${'E'.repeat(260)}\u2066`,
          noteStatus: `${'S'.repeat(260)}\u200F`,
          notesCount: 0,
          notesExpanded: false,
        }),
        pillStop: async () => undefined,
        pillDetachEvent: async () => ({ ok: true }),
        pillBookmark: async (): Promise<PillNoteResponse> => ({ ok: true, notesCount: 3 }),
        pillQuickNote: async (text: string): Promise<PillNoteResponse> => {
          submitted.push(text);
          return { ok: true, notesCount: 1500, statusText: `${'R'.repeat(260)}` };
        },
        pillSetExpanded: async (expanded: boolean) => ({ ok: true, expanded }),
        onPillUpdate: (cb: (state: PillViewPayload) => void) => {
          pushUpdate = cb;
          return () => undefined;
        },
      });

      const dispose = bootPillUi();
      await flush();

      const titleEl = h.byId.get('pill-title')!;
      const warningEl = h.byId.get('pill-warning')!;
      const eventTitleEl = h.byId.get('pill-event-title')!;
      const noteStatusEl = h.byId.get('pill-note-status')!;
      const noteToggleBtn = h.byId.get('pill-note-toggle')!;
      const notesCountEl = h.byId.get('pill-notes-count')!;
      const noteInputEl = h.byId.get('pill-note-input')!;

      // Oversized fields are sanitized and clamped cleanly while preserving leading emoji ZWJ.
      expect(titleEl.textContent.startsWith('👨‍💻 ')).toBe(true);
      expect(Array.from(titleEl.textContent).length).toBeLessThanOrEqual(200);
      expect(titleEl.textContent).not.toContain('\u202E');
      expect(Array.from(warningEl.textContent).length).toBe(240);
      expect(Array.from(eventTitleEl.textContent).length).toBe(200);
      expect(Array.from(noteStatusEl.textContent).length).toBe(200);

      // Initial collapsed aria-label with 0 notes.
      expect(noteToggleBtn.getAttribute('aria-label')).toBe('Mở khung ghi chú nhanh');

      // Bookmark updates count to 3 -> aria-label includes count while collapsed.
      h.byId.get('pill-bookmark')!.dispatch('click');
      await flush();
      expect(notesCountEl.textContent).toBe('3');
      expect(noteToggleBtn.getAttribute('aria-label')).toBe('Mở khung ghi chú nhanh (3 ghi chú)');

      // Expanding updates aria-label to expanded wording with current count.
      noteToggleBtn.dispatch('click');
      await flush();
      expect(noteToggleBtn.getAttribute('aria-label')).toBe('Đóng khung ghi chú nhanh (3 ghi chú)');

      // Submitting an oversized note clamps note text to <= 500 code points and caps count display at 999+.
      noteInputEl.value = `👨‍👩‍👧‍👦 ${'N'.repeat(600)}`;
      noteInputEl.dispatch('input');
      noteInputEl.dispatch('keydown', { key: 'Enter' });
      await flush();

      expect(submitted.length).toBe(1);
      expect(submitted[0]!.startsWith('👨‍👩‍👧‍👦 ')).toBe(true);
      expect(Array.from(submitted[0]!).length).toBeLessThanOrEqual(500);
      expect(Array.from(noteStatusEl.textContent).length).toBe(200);
      expect(notesCountEl.textContent).toBe('999+');
      expect(noteToggleBtn.getAttribute('aria-label')).toBe('Đóng khung ghi chú nhanh (hơn 999 ghi chú)');

      // Collapsing reflects collapsed wording with capped count; meeting switch resets to 0.
      noteToggleBtn.dispatch('click');
      await flush();
      expect(noteToggleBtn.getAttribute('aria-label')).toBe('Mở khung ghi chú nhanh (hơn 999 ghi chú)');

      pushUpdate({
        meetingId: 'm-bounds-2',
        title: 'Cuộc họp tiếp theo',
        elapsedMs: 1_000,
        warning: null,
        notesCount: 0,
        notesExpanded: false,
      });
      expect(notesCountEl.textContent).toBe('');
      expect(notesCountEl.classList.contains('hidden')).toBe(true);
      expect(noteToggleBtn.getAttribute('aria-label')).toBe('Mở khung ghi chú nhanh');

      dispose();
    } finally {
      g.window = prevWindow;
      g.document = prevDocument;
    }
  });
});
