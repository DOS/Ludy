// SPDX-License-Identifier: AGPL-3.0-only
// DOM and style tests for the always-visible recording pill (draggable bar, loading/error recovery, dark-mode focus contrast).
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  PILL_DETACHED_TEXT,
  PILL_DETACH_FAILED_TEXT,
  PILL_DETACHING_LABEL,
  PILL_DETACH_LABEL,
  PILL_NOTE_FAILED_TEXT,
  PILL_NOTE_SAVE_LABEL,
  PILL_PAUSE_LABEL,
  PILL_PAUSING_LABEL,
  PILL_QUICK_TAGS,
  PILL_RESUME_LABEL,
  PILL_RESUMING_LABEL,
  PILL_STOPPING_LABEL,
  PILL_STOP_LABEL,
  applyPillQuickTagPrefix,
  bootPillUi,
  buildPillMarkerPayload,
  detectPillQuickTagId,
  formatPillAudioHealth,
  formatPillClock,
  formatPillFrozenTimestamp,
  matchPillMarkerShortcut,
  sanitizePillText,
  type PillAudioHealth,
  type PillNoteResponse,
  type PillQuickTag,
  type PillViewPayload,
} from '../src/capture/ui/pill-ui.ts';

interface FakeListenerEvent {
  preventDefault(): void;
}

function makeEl() {
  const listeners = new Map<string, Array<(ev: FakeListenerEvent) => void>>();
  const classes = new Set<string>();
  return {
    textContent: '',
    disabled: false,
    classList: {
      add: (c: string) => classes.add(c),
      remove: (c: string) => classes.delete(c),
      contains: (c: string) => classes.has(c),
    },
    addEventListener(type: string, cb: (ev: FakeListenerEvent) => void) {
      const list = listeners.get(type) ?? [];
      list.push(cb);
      listeners.set(type, list);
    },
    dispatch(type: string) {
      for (const cb of listeners.get(type) ?? []) cb({ preventDefault() {} });
    },
  };
}

describe('pill-ui DOM and styles', () => {
  it('formats elapsed clocks and verifies draggable pill + high-contrast dark focus styles', () => {
    expect(formatPillClock(0)).toBe('00:00');
    expect(formatPillClock(65_000)).toBe('01:05');
    expect(formatPillClock(3_661_000)).toBe('1:01:01');

    const css = readFileSync(fileURLToPath(new URL('../src/capture/ui/styles.css', import.meta.url)), 'utf8');
    expect(css).toMatch(/\.pill-shell\s*\{[^}]*-webkit-app-region:\s*drag;/s);
    expect(css).toMatch(/\.pill-shell button\s*\{[^}]*-webkit-app-region:\s*no-drag;/s);
    expect(css).toContain('--focus-ring: oklch(0.55 0.2 290);');
    expect(css).toContain('--focus-ring: oklch(0.75 0.13 293);');
    expect(css).toMatch(/:focus-visible\s*\{[^}]*var\(--focus-ring\)/s);
    expect(css).toMatch(/\.suggest-box\s*\{[^}]*var\(--focus-ring\)/s);
    expect(css).toContain("[role='alert']:empty");
    expect(css).toMatch(/\.pill-clock\s*\{[^}]*var\(--danger-bg\)/s);
    expect(css).toMatch(/\.rec-dot\s*\{[^}]*var\(--danger-bg\)/s);

    const pillHtml = readFileSync(fileURLToPath(new URL('../src/capture/ui/pill.html', import.meta.url)), 'utf8');
    expect(pillHtml).not.toMatch(/\sstyle=/);
    expect(pillHtml).not.toContain('aria-live="polite" role="alert"');
  });

  it('shows loading labels on stop/detach and recovers stop button state on IPC failure', async () => {
    const byId = new Map<string, ReturnType<typeof makeEl>>();
    for (const id of ['pill-title', 'pill-clock', 'pill-warning', 'pill-stop', 'pill-event', 'pill-event-title', 'pill-detach', 'pill-detach-status']) {
      byId.set(id, makeEl());
    }

    let pushUpdate: (state: PillViewPayload) => void = () => {};
    let rejectStop: (err: Error) => void = () => {};
    let resolveDetach: (res: { ok: boolean }) => void = () => {};

    const g = globalThis as Record<string, unknown>;
    const prevWindow = g.window;
    const prevDocument = g.document;
    try {
      g.document = { getElementById: (id: string) => byId.get(id) ?? null };
      g.window = {
        ludyDesktopBridge: {
          pillInit: async (): Promise<PillViewPayload> => ({
            meetingId: 'm-1',
            title: 'Weekly Sync',
            elapsedMs: 12_000,
            warning: null,
            eventTitle: 'Weekly Sync',
            eventDetached: false,
          }),
          pillStop: () =>
            new Promise<void>((_resolve, reject) => {
              rejectStop = reject;
            }),
          pillDetachEvent: () =>
            new Promise<{ ok: boolean }>((resolve) => {
              resolveDetach = resolve;
            }),
          onPillUpdate: (cb: (state: PillViewPayload) => void) => {
            pushUpdate = cb;
            return () => undefined;
          },
        },
      };

      bootPillUi();
      await new Promise((resolve) => setTimeout(resolve, 10));

      const stopBtn = byId.get('pill-stop')!;
      const detachBtn = byId.get('pill-detach')!;
      const eventRow = byId.get('pill-event')!;
      const eventTitle = byId.get('pill-event-title')!;
      const detachStatus = byId.get('pill-detach-status')!;

      expect(byId.get('pill-title')!.textContent).toBe('Weekly Sync');
      expect(byId.get('pill-clock')!.textContent).toBe('00:12');
      expect(eventRow.classList.contains('hidden')).toBe(false);

      // Clicking Stop shows loading state and recovers if IPC rejects.
      stopBtn.dispatch('click');
      expect(stopBtn.disabled).toBe(true);
      expect(stopBtn.textContent).toBe(PILL_STOPPING_LABEL);
      rejectStop(new Error('ipc failed'));
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(stopBtn.disabled).toBe(false);
      expect(stopBtn.textContent).toBe(PILL_STOP_LABEL);

      // Clicking Detach shows loading state, handles failure, then succeeds cleanly.
      detachBtn.dispatch('click');
      expect(detachBtn.disabled).toBe(true);
      expect(detachBtn.textContent).toBe(PILL_DETACHING_LABEL);
      resolveDetach({ ok: false });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(detachBtn.disabled).toBe(false);
      expect(detachBtn.textContent).toBe(PILL_DETACH_LABEL);
      expect(detachStatus.textContent).toBe(PILL_DETACH_FAILED_TEXT);

      detachBtn.dispatch('click');
      resolveDetach({ ok: true });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(detachBtn.classList.contains('hidden')).toBe(true);
      expect(eventRow.classList.contains('detached')).toBe(true);
      expect(eventTitle.textContent).toBe('');
      expect(detachStatus.textContent).toBe(PILL_DETACHED_TEXT);

      // Subsequent updates keep the compact detached state.
      pushUpdate({
        meetingId: 'm-1',
        title: 'Weekly Sync',
        elapsedMs: 15_000,
        warning: 'Micro đang im lặng',
        eventTitle: 'Weekly Sync',
        eventDetached: true,
      });
      expect(byId.get('pill-clock')!.textContent).toBe('00:15');
      expect(byId.get('pill-warning')!.classList.contains('hidden')).toBe(false);
      expect(eventRow.classList.contains('detached')).toBe(true);
    } finally {
      g.window = prevWindow;
      g.document = prevDocument;
    }
  });

  it('supports all 5 canonical markers, non-stacking prefixes, Alt+1..5 shortcuts, and frozen timestamps (#9702, #12818)', () => {
    expect(PILL_QUICK_TAGS.map((t) => t.label)).toEqual([
      'Quyết định',
      'Giá/Chốt',
      'Việc cần làm',
      'Rủi ro',
      'Câu hỏi',
    ]);
    expect(PILL_QUICK_TAGS.map((t) => t.digit)).toEqual(['1', '2', '3', '4', '5']);

    expect(applyPillQuickTagPrefix('', '[Quyết định] ')).toBe('[Quyết định] ');
    expect(applyPillQuickTagPrefix('   ', '[Giá/Chốt] ')).toBe('[Giá/Chốt] ');
    expect(applyPillQuickTagPrefix('Chốt giá 15tr', '[Quyết định] ')).toBe('[Quyết định] Chốt giá 15tr');
    expect(applyPillQuickTagPrefix('[Quyết định] Chốt giá 15tr', '[Giá/Chốt] ')).toBe('[Giá/Chốt] Chốt giá 15tr');
    expect(applyPillQuickTagPrefix('[Giá/Chốt] Chốt giá 15tr', '[Rủi ro] ')).toBe('[Rủi ro] Chốt giá 15tr');
    expect(applyPillQuickTagPrefix('[Quyết định] Chốt giá 15tr', '[Việc cần làm] ')).toBe('[Việc cần làm] Chốt giá 15tr');
    expect(applyPillQuickTagPrefix('[Quyết định] Chốt giá 15tr', '[Quyết định] ')).toBe('[Quyết định] Chốt giá 15tr');
    expect(applyPillQuickTagPrefix('[Quyết định]', '[Câu hỏi] ')).toBe('[Câu hỏi] ');
    expect(applyPillQuickTagPrefix('  [Việc cần làm]   Gửi báo giá', '[Câu hỏi] ')).toBe('[Câu hỏi] Gửi báo giá');
    // Unrelated bracket text is preserved, not stripped.
    expect(applyPillQuickTagPrefix('[Q4] Chốt kế hoạch', '[Quyết định] ')).toBe('[Quyết định] [Q4] Chốt kế hoạch');

    expect(detectPillQuickTagId('[Quyết định] Chốt giá')).toBe('decision');
    expect(detectPillQuickTagId('[Giá/Chốt] 15 triệu')).toBe('pricing');
    expect(detectPillQuickTagId('[Việc cần làm] ')).toBe('action');
    expect(detectPillQuickTagId('[Rủi ro] Trễ tiến độ')).toBe('risk');
    expect(detectPillQuickTagId('[Câu hỏi] Khi nào giao?')).toBe('question');
    expect(detectPillQuickTagId('[Q4] Không phải thẻ nhanh')).toBeNull();
    expect(detectPillQuickTagId('')).toBeNull();

    // 1-click marker payload helper sends canonical [Tag] on empty/tag-only draft and prefixes typed text cleanly.
    expect(buildPillMarkerPayload('', PILL_QUICK_TAGS[0]!)).toBe('[Quyết định]');
    expect(buildPillMarkerPayload('[Câu hỏi]  ', PILL_QUICK_TAGS[1]!)).toBe('[Giá/Chốt]');
    expect(buildPillMarkerPayload('Giảm 10%', PILL_QUICK_TAGS[1]!)).toBe('[Giá/Chốt] Giảm 10%');
    expect(buildPillMarkerPayload('[Quyết định] Chậm giao hàng', PILL_QUICK_TAGS[3]!)).toBe('[Rủi ro] Chậm giao hàng');

    // Alt+1..5 shortcut matcher handles Windows/Linux keys and macOS Option Digit1..Digit5, rejecting Numpad/IME/repeat/modifiers.
    expect(matchPillMarkerShortcut({ altKey: true, key: '1' })?.id).toBe('decision');
    expect(matchPillMarkerShortcut({ altKey: true, key: '™', code: 'Digit2' })?.id).toBe('pricing');
    expect(matchPillMarkerShortcut({ altKey: true, key: '3', code: 'Digit3' })?.id).toBe('action');
    expect(matchPillMarkerShortcut({ altKey: true, key: '¢', code: 'Digit4' })?.id).toBe('risk');
    expect(matchPillMarkerShortcut({ altKey: true, key: '5' })?.id).toBe('question');
    expect(matchPillMarkerShortcut({ altKey: true, key: '1', code: 'Numpad1' })).toBeNull();
    expect(matchPillMarkerShortcut({ altKey: true, ctrlKey: true, key: '1' })).toBeNull();
    expect(matchPillMarkerShortcut({ altKey: true, metaKey: true, key: '2' })).toBeNull();
    expect(matchPillMarkerShortcut({ altKey: true, shiftKey: true, key: '3' })).toBeNull();
    expect(matchPillMarkerShortcut({ altKey: true, key: '1', repeat: true })).toBeNull();
    expect(matchPillMarkerShortcut({ altKey: true, key: '1', isComposing: true })).toBeNull();
    expect(matchPillMarkerShortcut({ altKey: true, key: '1', keyCode: 229 })).toBeNull();
    expect(matchPillMarkerShortcut({ altKey: false, key: '1' })).toBeNull();

    expect(formatPillFrozenTimestamp(0)).toBe('[00:00]');
    expect(formatPillFrozenTimestamp(65)).toBe('[01:05]');
    expect(formatPillFrozenTimestamp(65.9)).toBe('[01:05]');
    expect(formatPillFrozenTimestamp(3661)).toBe('[1:01:01]');
    expect(formatPillFrozenTimestamp(-10)).toBe('[00:00]');
    expect(formatPillFrozenTimestamp(Number.NaN)).toBe('[00:00]');
  });

  it('wires 1-click 5-marker chips, Alt+1..5 shortcuts, recent markers strip, sync badge, and frozen [mm:ss] badge (#9702, #12818)', async () => {
    const focusState: { active: string | null } = { active: null };
    interface FakeChildNode {
      tag: string;
      className: string;
      textContent: string;
      attrs: Map<string, string>;
      children: FakeChildNode[];
      setAttribute(k: string, v: string): void;
      appendChild(c: FakeChildNode): FakeChildNode;
    }
    const makeDomNode = (tag: string): FakeChildNode => {
      const attrs = new Map<string, string>();
      const children: FakeChildNode[] = [];
      return {
        tag,
        className: '',
        textContent: '',
        attrs,
        children,
        setAttribute: (k, v) => {
          attrs.set(k, v);
        },
        appendChild: (c) => {
          children.push(c);
          return c;
        },
      };
    };
    const makeInteractiveEl = (id: string) => {
      const listeners = new Map<string, Array<(ev: { key?: string; preventDefault(): void }) => void>>();
      const classes = new Set<string>();
      const attrs = new Map<string, string>();
      const children: FakeChildNode[] = [];
      let textVal = '';
      return {
        id,
        get textContent() {
          return textVal;
        },
        set textContent(v: string) {
          textVal = v;
          if (v === '') children.length = 0;
        },
        children,
        appendChild: (c: FakeChildNode) => {
          children.push(c);
          return c;
        },
        value: '',
        disabled: false,
        dataset: {} as Record<string, string | undefined>,
        classList: {
          add: (c: string) => classes.add(c),
          remove: (c: string) => classes.delete(c),
          contains: (c: string) => classes.has(c),
        },
        setAttribute: (k: string, v: string) => attrs.set(k, v),
        getAttribute: (k: string) => attrs.get(k) ?? null,
        focus: () => {
          focusState.active = id;
        },
        setSelectionRange: () => undefined,
        addEventListener(type: string, cb: (ev: { key?: string; preventDefault(): void }) => void) {
          const list = listeners.get(type) ?? [];
          list.push(cb);
          listeners.set(type, list);
        },
        dispatch(type: string, key?: string) {
          for (const cb of listeners.get(type) ?? []) cb({ ...(key !== undefined ? { key } : {}), preventDefault() {} });
        },
      };
    };

    const ids = [
      'pill-title',
      'pill-clock',
      'pill-warning',
      'pill-stop',
      'pill-event',
      'pill-event-title',
      'pill-detach',
      'pill-detach-status',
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
      'pill-tag-decision',
      'pill-tag-pricing',
      'pill-tag-action',
      'pill-tag-risk',
      'pill-tag-question',
    ];
    const byId = new Map(ids.map((id) => [id, makeInteractiveEl(id)]));
    byId.get('pill-note-bar')!.classList.add('hidden');
    byId.get('pill-sync-badge')!.classList.add('hidden');
    byId.get('pill-recent-markers')!.classList.add('hidden');

    const winListeners = new Map<string, Set<(ev: Record<string, unknown>) => void>>();
    let pushUpdate: (state: PillViewPayload) => void = () => {};
    const submitted: Array<{ text: string; elapsedSeconds?: number }> = [];
    let resolveNote!: (res: PillNoteResponse) => void;

    const g = globalThis as Record<string, unknown>;
    const prevWindow = g.window;
    const prevDocument = g.document;
    try {
      g.document = {
        getElementById: (id: string) => byId.get(id) ?? null,
        createElement: (tag: string) => makeDomNode(tag),
      };
      g.window = {
        addEventListener: (type: string, cb: (ev: Record<string, unknown>) => void) => {
          const set = winListeners.get(type) ?? new Set();
          set.add(cb);
          winListeners.set(type, set);
        },
        removeEventListener: (type: string, cb: (ev: Record<string, unknown>) => void) => {
          winListeners.get(type)?.delete(cb);
        },
        ludyDesktopBridge: {
          pillInit: async (): Promise<PillViewPayload> => ({
            meetingId: 'm-9702',
            title: 'Họp chốt kế hoạch',
            elapsedMs: 65_000,
            warning: null,
          }),
          pillStop: async () => undefined,
          pillDetachEvent: async () => ({ ok: true }),
          pillQuickNote: (text: string, elapsedSeconds?: number) => {
            submitted.push({ text, ...(elapsedSeconds !== undefined ? { elapsedSeconds } : {}) });
            return new Promise<PillNoteResponse>((resolve) => {
              resolveNote = resolve;
            });
          },
          pillSetExpanded: async (expanded: boolean) => ({ ok: true, expanded }),
          onPillUpdate: (cb: (state: PillViewPayload) => void) => {
            pushUpdate = cb;
            return () => undefined;
          },
        },
      };

      bootPillUi();
      await new Promise((resolve) => setTimeout(resolve, 10));

      const tsBadge = byId.get('pill-note-timestamp')!;
      const input = byId.get('pill-note-input')!;
      const syncBadge = byId.get('pill-sync-badge')!;
      const recentStrip = byId.get('pill-recent-markers')!;
      const recentList = byId.get('pill-recent-markers-list')!;
      const decisionChip = byId.get('pill-tag-decision')!;
      const pricingChip = byId.get('pill-tag-pricing')!;
      const actionChip = byId.get('pill-tag-action')!;
      const riskChip = byId.get('pill-tag-risk')!;
      const questionChip = byId.get('pill-tag-question')!;

      // Expand note bar at 01:05 -> badge freezes at [01:05].
      byId.get('pill-note-toggle')!.dispatch('click');
      expect(tsBadge.textContent).toBe('[01:05]');
      expect(tsBadge.dataset.frozen).toBe('true');

      // Clock advances to 01:35 while user composes -> badge stays frozen at [01:05].
      pushUpdate({ meetingId: 'm-9702', title: 'Họp chốt kế hoạch', elapsedMs: 95_000, warning: null, notesExpanded: true });
      expect(tsBadge.textContent).toBe('[01:05]');
      expect(tsBadge.dataset.frozen).toBe('true');

      // 1-click marker chip on empty input stamps the live 95s timestamp (01:35), never a stale bar-open timestamp.
      decisionChip.dispatch('click');
      expect(submitted).toEqual([{ text: '[Quyết định]', elapsedSeconds: 95 }]);
      expect(decisionChip.disabled).toBe(true);
      expect(pricingChip.disabled).toBe(true);
      expect(actionChip.disabled).toBe(true);
      expect(riskChip.disabled).toBe(true);
      expect(questionChip.disabled).toBe(true);

      resolveNote({
        ok: true,
        elapsedSeconds: 95,
        notesCount: 1,
        statusText: 'Đã gắn mốc Quyết định 01:35',
        recentMarkers: [{ id: 'm-1', elapsedSeconds: 95, tagId: 'decision', label: 'Quyết định', preview: '', status: 'saved' }],
        pendingNotesCount: 0,
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(decisionChip.disabled).toBe(false);
      expect(tsBadge.textContent).toBe('[01:35]');
      expect(tsBadge.dataset.frozen).toBe('false');
      expect(syncBadge.classList.contains('hidden')).toBe(false);
      expect(syncBadge.textContent).toBe('Đã lưu (1)');
      expect(recentStrip.classList.contains('hidden')).toBe(false);
      expect(recentList.children).toHaveLength(1);
      expect(recentList.children[0]?.attrs.get('data-tag-id')).toBe('decision');

      // User types text, then clicks Việc cần làm -> prefixes & sends immediately at frozen [01:35].
      input.value = 'Gửi báo giá thứ 6';
      input.dispatch('input');
      pushUpdate({ meetingId: 'm-9702', title: 'Họp chốt kế hoạch', elapsedMs: 110_000, warning: null, notesExpanded: true, notesCount: 1 });
      expect(tsBadge.textContent).toBe('[01:35]');
      actionChip.dispatch('click');
      expect(submitted[1]).toEqual({ text: '[Việc cần làm] Gửi báo giá thứ 6', elapsedSeconds: 95 });

      // Queued response clears input and updates sync badge to queued state.
      resolveNote({
        ok: false,
        queued: true,
        elapsedSeconds: 95,
        notesCount: 2,
        statusText: 'Đang chờ mạng để gửi lại ghi chú.',
        recentMarkers: [
          { id: 'm-1', elapsedSeconds: 65, tagId: 'decision', label: 'Quyết định', preview: '', status: 'saved' },
          { id: 'm-2', elapsedSeconds: 95, tagId: 'action', label: 'Việc cần làm', preview: 'Gửi báo giá thứ 6', status: 'queued' },
        ],
        pendingNotesCount: 1,
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(input.value).toBe('');
      expect(syncBadge.textContent).toBe('Chờ đồng bộ (1)');
      expect(syncBadge.dataset.state).toBe('queued');
      expect(recentList.children).toHaveLength(2);

      // Alt+2 (macOS Option+2 Digit2) sends 1-click [Giá/Chốt] marker cleanly.
      let shortcutPrevented = false;
      for (const cb of winListeners.get('keydown') ?? []) {
        cb({
          altKey: true,
          key: '™',
          code: 'Digit2',
          preventDefault: () => {
            shortcutPrevented = true;
          },
        });
      }
      expect(shortcutPrevented).toBe(true);
      expect(submitted[2]).toEqual({ text: '[Giá/Chốt]', elapsedSeconds: 110 });

      // Failed save preserves draft/frozen anchor and clears cleanly once user edits.
      input.value = '[Câu hỏi] Khi nào nghiệm thu?';
      resolveNote({ ok: false, statusText: 'Chưa lưu được ghi chú, thử lại sau.' });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(input.value).toBe('[Câu hỏi] Khi nào nghiệm thu?');

      // Switching meetingId wipes recent markers strip and sync badge completely.
      pushUpdate({ meetingId: 'm-next-9702', title: 'Cuộc họp mới', elapsedMs: 5_000, warning: null, notesExpanded: true });
      expect(recentStrip.classList.contains('hidden')).toBe(true);
      expect(recentList.children).toHaveLength(0);
      expect(syncBadge.classList.contains('hidden')).toBe(true);

      // Pressing Escape on a quick-tag chip collapses the note bar and returns focus to toggle.
      decisionChip.dispatch('keydown', 'Escape');
      expect(byId.get('pill-note-bar')!.classList.contains('hidden')).toBe(true);
      expect(focusState.active).toBe('pill-note-toggle');
    } finally {
      g.window = prevWindow;
      g.document = prevDocument;
    }

    const pillHtml = readFileSync(fileURLToPath(new URL('../src/capture/ui/pill.html', import.meta.url)), 'utf8');
    const pillSrc = readFileSync(fileURLToPath(new URL('../src/capture/ui/pill-ui.ts', import.meta.url)), 'utf8');
    const css = readFileSync(fileURLToPath(new URL('../src/capture/ui/styles.css', import.meta.url)), 'utf8');
    expect(pillHtml).toContain('id="pill-tag-decision"');
    expect(pillHtml).toContain('id="pill-tag-pricing"');
    expect(pillHtml).toContain('id="pill-tag-action"');
    expect(pillHtml).toContain('id="pill-tag-risk"');
    expect(pillHtml).toContain('id="pill-tag-question"');
    expect(pillHtml).toContain('id="pill-sync-badge"');
    expect(pillHtml).toContain('id="pill-recent-markers"');
    expect(pillHtml).toContain('id="pill-recent-markers-list"');
    expect(pillHtml).toContain('id="pill-note-timestamp"');
    expect(pillHtml).toContain('aria-describedby="pill-note-timestamp"');
    expect(pillHtml).not.toMatch(/\sstyle=/);
    expect(pillHtml).not.toContain('\u2014');
    expect(pillSrc).not.toContain('\u2014');
    expect(stripTypeScriptTypes(pillSrc, { mode: 'strip' })).not.toMatch(/\bimport\s+[^'"]*['"]\.\//);
    expect(css).toContain('.pill-tag-chip');
    expect(css).toContain('.pill-sync-badge');
    expect(css).toContain('.pill-recent-markers');
    expect(css).toContain('.pill-note-timestamp');
    expect(css).toMatch(/input\[type='text'\]\.pill-note-input\s*\{[^}]*min-height:\s*24px;/s);
  });

  it('renders live audio health badges across active, silent, recovered, mic-only, micMissing, paused, and legacy states (#9839)', async () => {
    expect(formatPillAudioHealth(null, false).visible).toBe(false);
    expect(formatPillAudioHealth({ app: 'active', mic: 'active' }, false)).toMatchObject({
      visible: true,
      app: { visible: true, state: 'active', text: 'Ứng dụng: Đang thu' },
      mic: { visible: true, state: 'active', text: 'Micro: Đang thu' },
      containerAriaLabel: 'Trạng thái âm thanh: Ứng dụng: Đang thu, Micro: Đang thu',
    });
    expect(formatPillAudioHealth({ app: 'off', mic: 'silent' }, false)).toMatchObject({
      visible: true,
      app: { visible: false, state: 'off', text: '' },
      mic: { visible: true, state: 'silent', text: 'Micro: Im lặng' },
      containerAriaLabel: 'Trạng thái âm thanh: Micro: Im lặng',
    });
    expect(formatPillAudioHealth({ app: 'active', mic: 'off' }, false)).toMatchObject({
      visible: true,
      app: { visible: true, state: 'active', text: 'Ứng dụng: Đang thu' },
      mic: { visible: false, state: 'off', text: '' },
      containerAriaLabel: 'Trạng thái âm thanh: Ứng dụng: Đang thu',
    });
    expect(formatPillAudioHealth({ app: 'off', mic: 'off' }, false).visible).toBe(false);
    expect(formatPillAudioHealth({ app: 'active', mic: 'missing' }, true)).toMatchObject({
      visible: true,
      app: { visible: true, state: 'paused', text: 'Ứng dụng: Tạm dừng' },
      mic: { visible: true, state: 'missing', text: 'Micro: Chưa cấp quyền' },
    });

    const makeHealthEl = () => {
      const classes = new Set<string>();
      const attrs = new Map<string, string>();
      const listeners = new Map<string, Array<(ev: FakeListenerEvent) => void>>();
      let setAttrCalls = 0;
      return {
        textContent: '',
        disabled: false,
        dataset: {} as Record<string, string | undefined>,
        classList: {
          add: (c: string) => classes.add(c),
          remove: (c: string) => classes.delete(c),
          contains: (c: string) => classes.has(c),
        },
        setAttribute: (k: string, v: string) => {
          setAttrCalls += 1;
          attrs.set(k, v);
        },
        removeAttribute: (k: string) => attrs.delete(k),
        getAttribute: (k: string) => attrs.get(k) ?? null,
        setAttributeCount: () => setAttrCalls,
        addEventListener(type: string, cb: (ev: FakeListenerEvent) => void) {
          const list = listeners.get(type) ?? [];
          list.push(cb);
          listeners.set(type, list);
        },
      };
    };

    const byId = new Map(
      [
        'pill-title',
        'pill-clock',
        'pill-warning',
        'pill-stop',
        'pill-event',
        'pill-event-title',
        'pill-detach',
        'pill-detach-status',
        'pill-audio-health',
        'pill-health-app',
        'pill-health-mic',
      ].map((id) => [id, makeHealthEl()]),
    );
    byId.get('pill-audio-health')!.classList.add('hidden');

    let pushUpdate: (state: PillViewPayload) => void = () => {};
    const g = globalThis as Record<string, unknown>;
    const prevWindow = g.window;
    const prevDocument = g.document;
    try {
      g.document = { getElementById: (id: string) => byId.get(id) ?? null };
      g.window = {
        ludyDesktopBridge: {
          pillInit: async (): Promise<PillViewPayload> => ({
            meetingId: 'm-health',
            title: 'Họp giao ban',
            elapsedMs: 5_000,
            warning: null,
            audioHealth: { app: 'active', mic: 'active' },
          }),
          pillStop: async () => undefined,
          pillDetachEvent: async () => ({ ok: true }),
          onPillUpdate: (cb: (state: PillViewPayload) => void) => {
            pushUpdate = cb;
            return () => undefined;
          },
        },
      };

      bootPillUi();
      await new Promise((resolve) => setTimeout(resolve, 10));

      const row = byId.get('pill-audio-health')!;
      const appBadge = byId.get('pill-health-app')!;
      const micBadge = byId.get('pill-health-mic')!;

      expect(row.classList.contains('hidden')).toBe(false);
      expect(appBadge.textContent).toBe('Ứng dụng: Đang thu');
      expect(appBadge.getAttribute('data-state')).toBe('active');
      expect(micBadge.textContent).toBe('Micro: Đang thu');
      expect(micBadge.getAttribute('data-state')).toBe('active');

      // Repeated 1s clock ticks with identical audioHealth do not mutate ARIA/DOM attributes.
      const attrCallsBeforeTick = row.setAttributeCount() + appBadge.setAttributeCount() + micBadge.setAttributeCount();
      pushUpdate({ meetingId: 'm-health', title: 'Họp giao ban', elapsedMs: 6_000, warning: null, audioHealth: { app: 'active', mic: 'active' } });
      expect(row.setAttributeCount() + appBadge.setAttributeCount() + micBadge.setAttributeCount()).toBe(attrCallsBeforeTick);

      // App goes silent -> badge turns silent; then recovers -> active.
      const silentHealth: PillAudioHealth = { app: 'silent', mic: 'active' };
      pushUpdate({ meetingId: 'm-health', title: 'Họp giao ban', elapsedMs: 9_000, warning: 'Im lặng', audioHealth: silentHealth });
      expect(appBadge.textContent).toBe('Ứng dụng: Im lặng');
      expect(appBadge.getAttribute('data-state')).toBe('silent');

      pushUpdate({ meetingId: 'm-health', title: 'Họp giao ban', elapsedMs: 10_000, warning: null, audioHealth: { app: 'active', mic: 'active' } });
      expect(appBadge.textContent).toBe('Ứng dụng: Đang thu');
      expect(appBadge.getAttribute('data-state')).toBe('active');

      // Mic-only hides app badge and keeps mic badge visible.
      pushUpdate({ meetingId: 'm-health', title: 'Họp giao ban', elapsedMs: 12_000, warning: null, audioHealth: { app: 'off', mic: 'active' } });
      expect(appBadge.classList.contains('hidden')).toBe(true);
      expect(micBadge.classList.contains('hidden')).toBe(false);
      expect(micBadge.textContent).toBe('Micro: Đang thu');

      // System-audio-only hides mic badge so pill never claims microphone is recording when off.
      pushUpdate({ meetingId: 'm-health', title: 'Họp giao ban', elapsedMs: 13_000, warning: null, audioHealth: { app: 'active', mic: 'off' } });
      expect(appBadge.classList.contains('hidden')).toBe(false);
      expect(appBadge.textContent).toBe('Ứng dụng: Đang thu');
      expect(micBadge.classList.contains('hidden')).toBe(true);
      expect(micBadge.textContent).toBe('');

      // Paused preserves permanent micMissing while showing app as Tạm dừng.
      pushUpdate({
        meetingId: 'm-health',
        title: 'Họp giao ban',
        elapsedMs: 15_000,
        paused: true,
        warning: 'Micro',
        audioHealth: { app: 'active', mic: 'missing' },
      });
      expect(appBadge.classList.contains('hidden')).toBe(false);
      expect(appBadge.textContent).toBe('Ứng dụng: Tạm dừng');
      expect(appBadge.getAttribute('data-state')).toBe('paused');
      expect(micBadge.textContent).toBe('Micro: Chưa cấp quyền');
      expect(micBadge.getAttribute('data-state')).toBe('missing');

      // Legacy payload without audioHealth hides the health row cleanly.
      pushUpdate({ meetingId: 'm-health', title: 'Họp giao ban', elapsedMs: 16_000, warning: null });
      expect(row.classList.contains('hidden')).toBe(true);
    } finally {
      g.window = prevWindow;
      g.document = prevDocument;
    }

    const pillHtml = readFileSync(fileURLToPath(new URL('../src/capture/ui/pill.html', import.meta.url)), 'utf8');
    const css = readFileSync(fileURLToPath(new URL('../src/capture/ui/styles.css', import.meta.url)), 'utf8');
    expect(pillHtml).toContain('id="pill-audio-health"');
    expect(pillHtml).toContain('role="status"');
    expect(pillHtml).toContain('aria-live="polite"');
    expect(pillHtml).toContain('id="pill-health-app"');
    expect(pillHtml).toContain('id="pill-health-mic"');
    expect(css).toContain('.pill-audio-health');
    expect(css).toContain('.pill-health-badge');
    expect(css).toMatch(/@media \(prefers-reduced-motion: no-preference\)[\s\S]*\.pill-health-badge\[data-state='active'\]::before/);
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)[\s\S]*\.pill-health-badge/);
  });

  it('ignores Enter/Cmd+Enter/Escape during Vietnamese IME composition and styles queued offline notes without is-error (#9935)', async () => {
    interface ImeKeyEvent {
      key?: string;
      keyCode?: number;
      isComposing?: boolean;
      metaKey?: boolean;
      ctrlKey?: boolean;
      preventDefault(): void;
    }
    const makeImeEl = () => {
      const listeners = new Map<string, Array<(ev: ImeKeyEvent) => void>>();
      const classes = new Set<string>();
      const attrs = new Map<string, string>();
      return {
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
        getAttribute: (k: string) => attrs.get(k) ?? null,
        focus: () => undefined,
        addEventListener(type: string, cb: (ev: ImeKeyEvent) => void) {
          const list = listeners.get(type) ?? [];
          list.push(cb);
          listeners.set(type, list);
        },
        dispatch(type: string, init: Partial<ImeKeyEvent> = {}) {
          let prevented = false;
          const ev: ImeKeyEvent = {
            ...init,
            preventDefault() {
              prevented = true;
            },
          };
          for (const cb of listeners.get(type) ?? []) cb(ev);
          return prevented;
        },
      };
    };

    const byId = new Map(
      [
        'pill-title',
        'pill-clock',
        'pill-warning',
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
        'pill-tag-decision',
      ].map((id) => [id, makeImeEl()]),
    );
    byId.get('pill-note-bar')!.classList.add('hidden');
    byId.get('pill-note-status')!.classList.add('hidden');

    let pushUpdate: (state: PillViewPayload) => void = () => {};
    const submitted: string[] = [];
    let nextNoteResponse: PillNoteResponse = {
      ok: false,
      queued: true,
      statusText: 'Đang chờ mạng để gửi lại ghi chú.',
    };
    let nextBookmarkResponse: PillNoteResponse = {
      ok: false,
      queued: true,
      statusText: 'Đang chờ mạng để gửi lại ghi chú.',
    };

    const g = globalThis as Record<string, unknown>;
    const prevWindow = g.window;
    const prevDocument = g.document;
    try {
      g.document = { getElementById: (id: string) => byId.get(id) ?? null };
      g.window = {
        ludyDesktopBridge: {
          pillInit: async (): Promise<PillViewPayload> => ({
            meetingId: 'm-ime',
            title: 'Họp khách hàng',
            elapsedMs: 12_000,
            warning: null,
          }),
          pillStop: async () => undefined,
          pillDetachEvent: async () => ({ ok: true }),
          pillBookmark: async () => nextBookmarkResponse,
          pillQuickNote: async (text: string) => {
            submitted.push(text);
            return nextNoteResponse;
          },
          pillSetExpanded: async (expanded: boolean) => ({ ok: true, expanded }),
          onPillUpdate: (cb: (state: PillViewPayload) => void) => {
            pushUpdate = cb;
            return () => undefined;
          },
        },
      };

      bootPillUi();
      await new Promise((resolve) => setTimeout(resolve, 10));

      const noteBar = byId.get('pill-note-bar')!;
      const input = byId.get('pill-note-input')!;
      const statusEl = byId.get('pill-note-status')!;
      const decisionChip = byId.get('pill-tag-decision')!;

      byId.get('pill-note-toggle')!.dispatch('click');
      expect(noteBar.classList.contains('hidden')).toBe(false);

      // Composing Enter / Cmd+Enter / Escape must be ignored without preventDefault.
      input.value = 'Tiếng Vi';
      expect(input.dispatch('keydown', { key: 'Enter', isComposing: true })).toBe(false);
      expect(input.dispatch('keydown', { key: 'Enter', keyCode: 229 })).toBe(false);
      expect(input.dispatch('keydown', { key: 'Enter', metaKey: true, isComposing: true })).toBe(false);
      expect(input.dispatch('keydown', { key: 'Enter', ctrlKey: true, keyCode: 229 })).toBe(false);
      expect(submitted).toEqual([]);

      expect(input.dispatch('keydown', { key: 'Escape', isComposing: true })).toBe(false);
      expect(input.dispatch('keydown', { key: 'Escape', keyCode: 229 })).toBe(false);
      expect(decisionChip.dispatch('keydown', { key: 'Escape', isComposing: true })).toBe(false);
      expect(decisionChip.dispatch('keydown', { key: 'Escape', keyCode: 229 })).toBe(false);
      expect(noteBar.classList.contains('hidden')).toBe(false);

      // Non-composing Enter submits; queued: true clears draft and renders non-destructive retry feedback (no is-error).
      input.value = 'Tiếng Việt hoàn chỉnh';
      expect(input.dispatch('keydown', { key: 'Enter', isComposing: false, keyCode: 13 })).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(submitted).toEqual(['Tiếng Việt hoàn chỉnh']);
      expect(input.value).toBe('');
      expect(statusEl.textContent).toBe('Đang chờ mạng để gửi lại ghi chú.');
      expect(statusEl.classList.contains('hidden')).toBe(false);
      expect(statusEl.classList.contains('is-error')).toBe(false);

      // Queued bookmark also renders without is-error.
      byId.get('pill-bookmark')!.dispatch('click');
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(statusEl.textContent).toBe('Đang chờ mạng để gửi lại ghi chú.');
      expect(statusEl.classList.contains('is-error')).toBe(false);

      // Permanent quick-note failure keeps draft and applies destructive is-error styling.
      nextNoteResponse = { ok: false, statusText: 'Chưa lưu được ghi chú, thử lại sau.' };
      input.value = 'Ghi chú lỗi vĩnh viễn';
      input.dispatch('keydown', { key: 'Enter' });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(input.value).toBe('Ghi chú lỗi vĩnh viễn');
      expect(statusEl.textContent).toBe('Chưa lưu được ghi chú, thử lại sau.');
      expect(statusEl.classList.contains('is-error')).toBe(true);

      // Subsequent onPillUpdate without noteStatusError clears is-error cleanly.
      pushUpdate({
        meetingId: 'm-ime',
        title: 'Họp khách hàng',
        elapsedMs: 13_000,
        warning: null,
        notesExpanded: true,
        noteStatus: 'Đang chờ mạng để gửi lại ghi chú.',
      });
      expect(statusEl.classList.contains('is-error')).toBe(false);

      // Non-composing Escape still collapses the note bar.
      expect(input.dispatch('keydown', { key: 'Escape', isComposing: false, keyCode: 27 })).toBe(true);
      expect(noteBar.classList.contains('hidden')).toBe(true);
    } finally {
      g.window = prevWindow;
      g.document = prevDocument;
    }
  });

  it('preserves local quick-note and bookmark error/status across 1s null onPillUpdate ticks until next edit, submit, server status, or meeting switch (#9997)', async () => {
    const makeResilienceEl = (id: string) => {
      const listeners = new Map<string, Array<(ev: { key?: string; preventDefault(): void }) => void>>();
      const classes = new Set<string>();
      const attrs = new Map<string, string>();
      return {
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
        getAttribute: (k: string) => attrs.get(k) ?? null,
        focus: () => undefined,
        setSelectionRange: () => undefined,
        addEventListener(type: string, cb: (ev: { key?: string; preventDefault(): void }) => void) {
          const list = listeners.get(type) ?? [];
          list.push(cb);
          listeners.set(type, list);
        },
        dispatch(type: string, key?: string) {
          for (const cb of listeners.get(type) ?? []) cb({ ...(key !== undefined ? { key } : {}), preventDefault() {} });
        },
      };
    };

    const byId = new Map(
      [
        'pill-title',
        'pill-clock',
        'pill-warning',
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
        'pill-tag-decision',
      ].map((id) => [id, makeResilienceEl(id)]),
    );
    byId.get('pill-note-bar')!.classList.add('hidden');
    byId.get('pill-note-status')!.classList.add('hidden');

    let pushUpdate: (state: PillViewPayload) => void = () => {};
    let failQuickNote = true;
    let failBookmark = true;
    const flush = () => new Promise((resolve) => setTimeout(resolve, 10));

    const g = globalThis as Record<string, unknown>;
    const prevWindow = g.window;
    const prevDocument = g.document;
    try {
      g.document = { getElementById: (id: string) => byId.get(id) ?? null };
      g.window = {
        ludyDesktopBridge: {
          pillInit: async (): Promise<PillViewPayload> => ({
            meetingId: 'm-status-1',
            title: 'Họp dự án',
            elapsedMs: 10_000,
            warning: null,
          }),
          pillStop: async () => undefined,
          pillDetachEvent: async () => ({ ok: true }),
          pillQuickNote: async (): Promise<PillNoteResponse> => {
            if (failQuickNote) throw new Error('ipc timeout');
            return { ok: true, notesCount: 1, statusText: 'Đã lưu ghi chú 00:12' };
          },
          pillBookmark: async (): Promise<PillNoteResponse> => {
            if (failBookmark) return { ok: false, statusText: 'Không thể đánh dấu lúc này.' };
            return { ok: true, notesCount: 2, statusText: 'Đã đánh dấu 00:15' };
          },
          pillSetExpanded: async (expanded: boolean) => ({ ok: true, expanded }),
          onPillUpdate: (cb: (state: PillViewPayload) => void) => {
            pushUpdate = cb;
            return () => undefined;
          },
        },
      };

      bootPillUi();
      await flush();

      const input = byId.get('pill-note-input')!;
      const statusEl = byId.get('pill-note-status')!;
      const bookmarkBtn = byId.get('pill-bookmark')!;

      // Failing pillQuickNote (IPC rejection) shows PILL_NOTE_FAILED_TEXT and survives 1s noteStatus: null ticks.
      byId.get('pill-note-toggle')!.dispatch('click');
      input.value = 'Kiểm tra tiến độ';
      input.dispatch('input');
      input.dispatch('keydown', 'Enter');
      await flush();
      expect(statusEl.textContent).toBe(PILL_NOTE_FAILED_TEXT);
      expect(statusEl.classList.contains('hidden')).toBe(false);
      expect(statusEl.classList.contains('is-error')).toBe(true);

      pushUpdate({
        meetingId: 'm-status-1',
        title: 'Họp dự án',
        elapsedMs: 11_000,
        warning: null,
        notesExpanded: true,
        noteStatus: null,
      });
      expect(statusEl.textContent).toBe(PILL_NOTE_FAILED_TEXT);
      expect(statusEl.classList.contains('hidden')).toBe(false);
      expect(statusEl.classList.contains('is-error')).toBe(true);

      // Next edit clears the local error status cleanly.
      input.value = 'Kiểm tra tiến độ tuần này';
      input.dispatch('input');
      expect(statusEl.textContent).toBe('');
      expect(statusEl.classList.contains('hidden')).toBe(true);
      expect(statusEl.classList.contains('is-error')).toBe(false);

      // Failing pillBookmark shows res.statusText and survives 1s noteStatus: null ticks.
      bookmarkBtn.dispatch('click');
      await flush();
      expect(statusEl.textContent).toBe('Không thể đánh dấu lúc này.');
      expect(statusEl.classList.contains('is-error')).toBe(true);

      pushUpdate({
        meetingId: 'm-status-1',
        title: 'Họp dự án',
        elapsedMs: 12_000,
        warning: null,
        notesExpanded: true,
        noteStatus: null,
      });
      expect(statusEl.textContent).toBe('Không thể đánh dấu lúc này.');
      expect(statusEl.classList.contains('is-error')).toBe(true);

      // Next submit clears old error and preserves saved statusText across a null tick.
      failQuickNote = false;
      input.dispatch('keydown', 'Enter');
      await flush();
      expect(statusEl.textContent).toBe('Đã lưu ghi chú 00:12');
      expect(statusEl.classList.contains('is-error')).toBe(false);

      pushUpdate({
        meetingId: 'm-status-1',
        title: 'Họp dự án',
        elapsedMs: 13_000,
        warning: null,
        notesExpanded: true,
        noteStatus: null,
      });
      expect(statusEl.textContent).toBe('Đã lưu ghi chú 00:12');

      // Explicit server status replaces local status, and a later null tick clears it normally.
      pushUpdate({
        meetingId: 'm-status-1',
        title: 'Họp dự án',
        elapsedMs: 14_000,
        warning: null,
        notesExpanded: true,
        noteStatus: 'Đồng bộ từ máy chủ',
      });
      expect(statusEl.textContent).toBe('Đồng bộ từ máy chủ');
      pushUpdate({
        meetingId: 'm-status-1',
        title: 'Họp dự án',
        elapsedMs: 15_000,
        warning: null,
        notesExpanded: true,
        noteStatus: null,
      });
      expect(statusEl.textContent).toBe('');
      expect(statusEl.classList.contains('hidden')).toBe(true);

      // Meeting switch clears any active local error status.
      failBookmark = true;
      bookmarkBtn.dispatch('click');
      await flush();
      expect(statusEl.textContent).toBe('Không thể đánh dấu lúc này.');
      pushUpdate({
        meetingId: 'm-status-2',
        title: 'Cuộc họp mới',
        elapsedMs: 1_000,
        warning: null,
        noteStatus: null,
      });
      expect(statusEl.textContent).toBe('');
      expect(statusEl.classList.contains('hidden')).toBe(true);
    } finally {
      g.window = prevWindow;
      g.document = prevDocument;
    }
  });

  it('allows server TTL expiry to dismiss server-pushed note status while paused without latching localNoteStatus (#9997)', async () => {
    let statusWrites = 0;
    const makePausedEl = (id: string) => {
      const listeners = new Map<string, Array<(ev: { key?: string; preventDefault(): void }) => void>>();
      const classes = new Set<string>();
      const attrs = new Map<string, string>();
      let text = '';
      return {
        id,
        get textContent() {
          return text;
        },
        set textContent(next: string) {
          if (id === 'pill-note-status') statusWrites += 1;
          text = next;
        },
        value: '',
        disabled: false,
        dataset: {} as Record<string, string | undefined>,
        classList: {
          add: (c: string) => classes.add(c),
          remove: (c: string) => classes.delete(c),
          contains: (c: string) => classes.has(c),
        },
        setAttribute: (k: string, v: string) => attrs.set(k, v),
        getAttribute: (k: string) => attrs.get(k) ?? null,
        focus: () => undefined,
        addEventListener(type: string, cb: (ev: { key?: string; preventDefault(): void }) => void) {
          const list = listeners.get(type) ?? [];
          list.push(cb);
          listeners.set(type, list);
        },
        dispatch(type: string, key?: string) {
          for (const cb of listeners.get(type) ?? []) cb({ ...(key !== undefined ? { key } : {}), preventDefault() {} });
        },
      };
    };

    const byId = new Map(
      [
        'pill-title',
        'pill-clock',
        'pill-warning',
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
      ].map((id) => [id, makePausedEl(id)]),
    );
    byId.get('pill-note-bar')!.classList.add('hidden');
    byId.get('pill-note-status')!.classList.add('hidden');

    let pushUpdate: (state: PillViewPayload) => void = () => {};
    const flush = () => new Promise((resolve) => setTimeout(resolve, 10));
    const g = globalThis as Record<string, unknown>;
    const prevWindow = g.window;
    const prevDocument = g.document;
    try {
      g.document = { getElementById: (id: string) => byId.get(id) ?? null };
      g.window = {
        ludyDesktopBridge: {
          pillInit: async (): Promise<PillViewPayload> => ({
            meetingId: 'm-paused-ttl',
            title: 'Họp tạm dừng',
            elapsedMs: 20_000,
            paused: true,
            warning: null,
          }),
          pillStop: async () => undefined,
          pillDetachEvent: async () => ({ ok: true }),
          pillBookmark: async (): Promise<PillNoteResponse> => {
            // Mirror controller.ts: updatePill pushes server noteStatus before IPC promise resolves.
            pushUpdate({
              meetingId: 'm-paused-ttl',
              title: 'Họp tạm dừng',
              elapsedMs: 20_000,
              paused: true,
              warning: null,
              notesCount: 1,
              noteStatus: 'Đã đánh dấu 00:20',
            });
            return { ok: true, notesCount: 1, statusText: 'Đã đánh dấu 00:20' };
          },
          onPillUpdate: (cb: (state: PillViewPayload) => void) => {
            pushUpdate = cb;
            return () => undefined;
          },
        },
      };

      bootPillUi();
      await flush();

      const statusEl = byId.get('pill-note-status')!;
      byId.get('pill-bookmark')!.dispatch('click');
      await flush();
      expect(statusEl.textContent).toBe('Đã đánh dấu 00:20');
      expect(statusEl.classList.contains('hidden')).toBe(false);

      // Repeating identical status does not rewrite textContent on the live region.
      const writesAfterShow = statusWrites;
      pushUpdate({
        meetingId: 'm-paused-ttl',
        title: 'Họp tạm dừng',
        elapsedMs: 20_000,
        paused: true,
        warning: null,
        notesCount: 1,
        noteStatus: 'Đã đánh dấu 00:20',
      });
      expect(statusWrites).toBe(writesAfterShow);

      // When server 4s TTL expires while paused (noteStatus omitted/null), status clears cleanly.
      pushUpdate({
        meetingId: 'm-paused-ttl',
        title: 'Họp tạm dừng',
        elapsedMs: 20_000,
        paused: true,
        warning: null,
        notesCount: 1,
        noteStatus: null,
      });
      expect(statusEl.textContent).toBe('');
      expect(statusEl.classList.contains('hidden')).toBe(true);
    } finally {
      g.window = prevWindow;
      g.document = prevDocument;
    }
  });

  it('routes onPillFocusNote through requestExpand so 1s ticks do not collapse mid-typing and missing pillSetExpanded never wedges pendingExpandTarget (#9997)', async () => {
    const focusState: { active: string | null } = { active: null };
    const makeExpandEl = (id: string) => {
      const listeners = new Map<string, Array<(ev: { key?: string; preventDefault(): void }) => void>>();
      const classes = new Set<string>();
      const attrs = new Map<string, string>();
      return {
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
        getAttribute: (k: string) => attrs.get(k) ?? null,
        focus: () => {
          focusState.active = id;
        },
        addEventListener(type: string, cb: (ev: { key?: string; preventDefault(): void }) => void) {
          const list = listeners.get(type) ?? [];
          list.push(cb);
          listeners.set(type, list);
        },
        dispatch(type: string, key?: string) {
          for (const cb of listeners.get(type) ?? []) cb({ ...(key !== undefined ? { key } : {}), preventDefault() {} });
        },
      };
    };

    const makeDom = () => {
      const map = new Map(
        [
          'pill-title',
          'pill-clock',
          'pill-warning',
          'pill-stop',
          'pill-event',
          'pill-event-title',
          'pill-detach',
          'pill-detach-status',
          'pill-note-toggle',
          'pill-notes-count',
          'pill-note-bar',
          'pill-note-timestamp',
          'pill-note-input',
          'pill-note-save',
          'pill-note-status',
        ].map((id) => [id, makeExpandEl(id)]),
      );
      map.get('pill-note-bar')!.classList.add('hidden');
      return map;
    };

    const flush = () => new Promise((resolve) => setTimeout(resolve, 10));
    const g = globalThis as Record<string, unknown>;
    const prevWindow = g.window;
    const prevDocument = g.document;

    try {
      // Case 1: onPillFocusNote invokes pillSetExpanded(true) and guards against in-flight onPillUpdate({ notesExpanded: false }).
      const byId1 = makeDom();
      let pushUpdate1: (state: PillViewPayload) => void = () => {};
      let triggerFocusNote1: () => void = () => {};
      const expandedCalls: boolean[] = [];
      let resolveExpand!: (res: { ok: boolean; expanded: boolean }) => void;

      g.document = { getElementById: (id: string) => byId1.get(id) ?? null };
      g.window = {
        ludyDesktopBridge: {
          pillInit: async (): Promise<PillViewPayload> => ({
            meetingId: 'm-hotkey',
            title: 'Họp nhanh',
            elapsedMs: 5_000,
            warning: null,
            notesExpanded: false,
          }),
          pillStop: async () => undefined,
          pillDetachEvent: async () => ({ ok: true }),
          pillSetExpanded: (expanded: boolean) => {
            expandedCalls.push(expanded);
            return new Promise<{ ok: boolean; expanded: boolean }>((resolve) => {
              resolveExpand = resolve;
            });
          },
          onPillUpdate: (cb: (state: PillViewPayload) => void) => {
            pushUpdate1 = cb;
            return () => undefined;
          },
          onPillFocusNote: (cb: () => void) => {
            triggerFocusNote1 = cb;
            return () => undefined;
          },
        },
      };

      bootPillUi();
      await flush();

      triggerFocusNote1();
      expect(expandedCalls).toEqual([true]);
      expect(byId1.get('pill-note-bar')!.classList.contains('hidden')).toBe(false);
      expect(focusState.active).toBe('pill-note-input');

      // An in-flight 1s timer tick carrying stale notesExpanded: false must NOT collapse the drawer.
      pushUpdate1({
        meetingId: 'm-hotkey',
        title: 'Họp nhanh',
        elapsedMs: 6_000,
        warning: null,
        notesExpanded: false,
      });
      expect(byId1.get('pill-note-bar')!.classList.contains('hidden')).toBe(false);

      resolveExpand({ ok: true, expanded: true });
      await flush();
      pushUpdate1({
        meetingId: 'm-hotkey',
        title: 'Họp nhanh',
        elapsedMs: 7_000,
        warning: null,
        notesExpanded: true,
      });
      expect(byId1.get('pill-note-bar')!.classList.contains('hidden')).toBe(false);

      // Case 2: missing bridge.pillSetExpanded must not wedge pendingExpandTarget.
      const byId2 = makeDom();
      let pushUpdate2: (state: PillViewPayload) => void = () => {};
      let triggerFocusNote2: () => void = () => {};

      g.document = { getElementById: (id: string) => byId2.get(id) ?? null };
      g.window = {
        ludyDesktopBridge: {
          pillInit: async (): Promise<PillViewPayload> => ({
            meetingId: 'm-no-expand-ipc',
            title: 'Họp cũ',
            elapsedMs: 5_000,
            warning: null,
            notesExpanded: false,
          }),
          pillStop: async () => undefined,
          pillDetachEvent: async () => ({ ok: true }),
          onPillUpdate: (cb: (state: PillViewPayload) => void) => {
            pushUpdate2 = cb;
            return () => undefined;
          },
          onPillFocusNote: (cb: () => void) => {
            triggerFocusNote2 = cb;
            return () => undefined;
          },
        },
      };

      bootPillUi();
      await flush();

      triggerFocusNote2();
      expect(byId2.get('pill-note-bar')!.classList.contains('hidden')).toBe(false);

      // Because pendingExpandTarget was not wedged, server state sync still works cleanly.
      pushUpdate2({
        meetingId: 'm-no-expand-ipc',
        title: 'Họp cũ',
        elapsedMs: 6_000,
        warning: null,
        notesExpanded: false,
      });
      expect(byId2.get('pill-note-bar')!.classList.contains('hidden')).toBe(true);
    } finally {
      g.window = prevWindow;
      g.document = prevDocument;
    }
  });

  it('preserves frozen [mm:ss] draft timestamp across Escape/toggle collapse and re-open until submit or empty input (#9997)', async () => {
    const makeDraftEl = (id: string) => {
      const listeners = new Map<string, Array<(ev: { key?: string; preventDefault(): void }) => void>>();
      const classes = new Set<string>();
      const attrs = new Map<string, string>();
      return {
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
        getAttribute: (k: string) => attrs.get(k) ?? null,
        focus: () => undefined,
        addEventListener(type: string, cb: (ev: { key?: string; preventDefault(): void }) => void) {
          const list = listeners.get(type) ?? [];
          list.push(cb);
          listeners.set(type, list);
        },
        dispatch(type: string, key?: string) {
          for (const cb of listeners.get(type) ?? []) cb({ ...(key !== undefined ? { key } : {}), preventDefault() {} });
        },
      };
    };

    const byId = new Map(
      [
        'pill-title',
        'pill-clock',
        'pill-warning',
        'pill-stop',
        'pill-event',
        'pill-event-title',
        'pill-detach',
        'pill-detach-status',
        'pill-note-toggle',
        'pill-notes-count',
        'pill-note-bar',
        'pill-note-timestamp',
        'pill-note-input',
        'pill-note-save',
        'pill-note-status',
      ].map((id) => [id, makeDraftEl(id)]),
    );
    byId.get('pill-note-bar')!.classList.add('hidden');

    let pushUpdate: (state: PillViewPayload) => void = () => {};
    const submitted: Array<{ text: string; elapsedSeconds?: number }> = [];
    const flush = () => new Promise((resolve) => setTimeout(resolve, 10));

    const g = globalThis as Record<string, unknown>;
    const prevWindow = g.window;
    const prevDocument = g.document;
    try {
      g.document = { getElementById: (id: string) => byId.get(id) ?? null };
      g.window = {
        ludyDesktopBridge: {
          pillInit: async (): Promise<PillViewPayload> => ({
            meetingId: 'm-draft',
            title: 'Trình bày slide',
            elapsedMs: 42_000,
            warning: null,
          }),
          pillStop: async () => undefined,
          pillDetachEvent: async () => ({ ok: true }),
          pillQuickNote: async (text: string, elapsedSeconds?: number): Promise<PillNoteResponse> => {
            submitted.push({ text, ...(elapsedSeconds !== undefined ? { elapsedSeconds } : {}) });
            return { ok: true, notesCount: submitted.length, statusText: 'Đã lưu ghi chú' };
          },
          pillSetExpanded: async (expanded: boolean) => ({ ok: true, expanded }),
          onPillUpdate: (cb: (state: PillViewPayload) => void) => {
            pushUpdate = cb;
            return () => undefined;
          },
        },
      };

      bootPillUi();
      await flush();

      const toggleBtn = byId.get('pill-note-toggle')!;
      const noteBar = byId.get('pill-note-bar')!;
      const tsBadge = byId.get('pill-note-timestamp')!;
      const input = byId.get('pill-note-input')!;

      // Open drawer at t = 42s and type a draft.
      toggleBtn.dispatch('click');
      input.value = 'Chốt phương án slide 4';
      input.dispatch('input');
      expect(tsBadge.textContent).toBe('[00:42]');
      expect(tsBadge.dataset.frozen).toBe('true');

      // Collapse with Escape to inspect slide; frozen timestamp must remain intact.
      input.dispatch('keydown', 'Escape');
      await flush();
      expect(noteBar.classList.contains('hidden')).toBe(true);
      expect(tsBadge.textContent).toBe('[00:42]');
      expect(tsBadge.dataset.frozen).toBe('true');

      // Clock advances to t = 120s while collapsed.
      pushUpdate({
        meetingId: 'm-draft',
        title: 'Trình bày slide',
        elapsedMs: 120_000,
        warning: null,
        notesExpanded: false,
      });
      expect(tsBadge.textContent).toBe('[00:42]');
      expect(tsBadge.dataset.frozen).toBe('true');

      // Re-open at t = 120s and submit -> sends original frozen second 42.
      toggleBtn.dispatch('click');
      await flush();
      expect(noteBar.classList.contains('hidden')).toBe(false);
      expect(tsBadge.textContent).toBe('[00:42]');
      expect(tsBadge.dataset.frozen).toBe('true');

      input.dispatch('keydown', 'Enter');
      await flush();
      expect(submitted).toEqual([{ text: 'Chốt phương án slide 4', elapsedSeconds: 42 }]);
      expect(input.value).toBe('');
      expect(tsBadge.textContent).toBe('[02:00]');
      expect(tsBadge.dataset.frozen).toBe('false');

      // Collapsing with an empty draft clears capturedNoteSeconds so re-opening captures the new time.
      input.dispatch('keydown', 'Escape');
      await flush();
      pushUpdate({
        meetingId: 'm-draft',
        title: 'Trình bày slide',
        elapsedMs: 150_000,
        warning: null,
        notesExpanded: false,
      });
      toggleBtn.dispatch('click');
      await flush();
      expect(tsBadge.textContent).toBe('[02:30]');
      expect(tsBadge.dataset.frozen).toBe('true');
    } finally {
      g.window = prevWindow;
      g.document = prevDocument;
    }
  });

  it('locks controls during stopping, ignores delayed pillInit after onPillUpdate, and resets per-meeting state on meetingId change (#9997)', async () => {
    const focusState: { active: string | null } = { active: null };
    const makeControlEl = (id: string) => {
      const listeners = new Map<string, Array<(ev: { key?: string; preventDefault(): void }) => void>>();
      const classes = new Set<string>();
      const attrs = new Map<string, string>();
      return {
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
        getAttribute: (k: string) => attrs.get(k) ?? null,
        focus: () => {
          focusState.active = id;
        },
        addEventListener(type: string, cb: (ev: { key?: string; preventDefault(): void }) => void) {
          const list = listeners.get(type) ?? [];
          list.push(cb);
          listeners.set(type, list);
        },
        dispatch(type: string, key?: string) {
          for (const cb of listeners.get(type) ?? []) cb({ ...(key !== undefined ? { key } : {}), preventDefault() {} });
        },
      };
    };

    const byId = new Map(
      [
        'pill-shell',
        'pill-paused-badge',
        'pill-pause',
        'pill-title',
        'pill-clock',
        'pill-warning',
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
        'pill-tag-decision',
      ].map((id) => [id, makeControlEl(id)]),
    );
    byId.get('pill-note-bar')!.classList.add('hidden');
    byId.get('pill-note-status')!.classList.add('hidden');

    let pushUpdate: (state: PillViewPayload) => void = () => {};
    let resolveInit!: (payload: PillViewPayload | null) => void;
    let resolveQuickNote!: (res: PillNoteResponse) => void;
    let resolveBookmark!: (res: PillNoteResponse) => void;
    let resolveDetach!: (res: { ok: boolean }) => void;
    let rejectStop!: (err: Error) => void;
    const flush = () => new Promise((resolve) => setTimeout(resolve, 10));

    const g = globalThis as Record<string, unknown>;
    const prevWindow = g.window;
    const prevDocument = g.document;
    try {
      g.document = { getElementById: (id: string) => byId.get(id) ?? null };
      g.window = {
        ludyDesktopBridge: {
          pillInit: () =>
            new Promise<PillViewPayload | null>((resolve) => {
              resolveInit = resolve;
            }),
          pillStop: () =>
            new Promise<void>((_resolve, reject) => {
              rejectStop = reject;
            }),
          pillDetachEvent: () =>
            new Promise<{ ok: boolean }>((resolve) => {
              resolveDetach = resolve;
            }),
          pillQuickNote: () =>
            new Promise<PillNoteResponse>((resolve) => {
              resolveQuickNote = resolve;
            }),
          pillBookmark: () =>
            new Promise<PillNoteResponse>((resolve) => {
              resolveBookmark = resolve;
            }),
          pillSetExpanded: async (expanded: boolean) => ({ ok: true, expanded }),
          onPillUpdate: (cb: (state: PillViewPayload) => void) => {
            pushUpdate = cb;
            return () => undefined;
          },
        },
      };

      bootPillUi();

      const titleEl = byId.get('pill-title')!;
      const clockEl = byId.get('pill-clock')!;
      const stopBtn = byId.get('pill-stop')!;
      const pauseBtn = byId.get('pill-pause')!;
      const detachBtn = byId.get('pill-detach')!;
      const detachStatus = byId.get('pill-detach-status')!;
      const bookmarkBtn = byId.get('pill-bookmark')!;
      const noteToggleBtn = byId.get('pill-note-toggle')!;
      const noteInputEl = byId.get('pill-note-input')!;
      const noteSaveBtn = byId.get('pill-note-save')!;
      const noteStatusEl = byId.get('pill-note-status')!;
      const tsBadge = byId.get('pill-note-timestamp')!;
      const decisionChip = byId.get('pill-tag-decision')!;

      // 1. onPillUpdate arriving before delayed pillInit must win.
      pushUpdate({
        meetingId: 'm-1',
        title: 'Cuộc họp hiện tại',
        elapsedMs: 30_000,
        warning: null,
        eventTitle: 'Weekly Sync',
        eventDetached: false,
      });
      resolveInit({
        meetingId: 'm-0-stale',
        title: 'Ảnh chụp cũ',
        elapsedMs: 2_000,
        warning: null,
      });
      await flush();
      expect(titleEl.textContent).toBe('Cuộc họp hiện tại');
      expect(clockEl.textContent).toBe('00:30');

      // 2. Start in-flight quick-note, bookmark, and detach; then click Stop.
      noteToggleBtn.dispatch('click');
      await flush();
      noteInputEl.value = 'Ghi chú đang gửi';
      noteInputEl.dispatch('input');
      noteInputEl.dispatch('keydown', 'Enter');
      bookmarkBtn.dispatch('click');
      detachBtn.dispatch('click');

      focusState.active = null;
      stopBtn.dispatch('click');
      expect(stopBtn.disabled).toBe(true);
      expect(stopBtn.textContent).toBe(PILL_STOPPING_LABEL);
      expect(pauseBtn.disabled).toBe(true);
      expect(noteInputEl.disabled).toBe(true);
      expect(noteSaveBtn.disabled).toBe(true);
      expect(bookmarkBtn.disabled).toBe(true);
      expect(noteToggleBtn.disabled).toBe(true);
      expect(detachBtn.disabled).toBe(true);
      expect(decisionChip.disabled).toBe(true);

      // Resolving in-flight quick-note, bookmark, detach, and a 1s tick during stopping keeps ALL controls disabled.
      resolveQuickNote({ ok: false, statusText: PILL_NOTE_FAILED_TEXT });
      resolveBookmark({ ok: true, notesCount: 1, statusText: 'Đã đánh dấu 00:30' });
      resolveDetach({ ok: false });
      await flush();
      expect(noteInputEl.disabled).toBe(true);
      expect(noteSaveBtn.disabled).toBe(true);
      expect(noteSaveBtn.textContent).toBe(PILL_NOTE_SAVE_LABEL);
      expect(bookmarkBtn.disabled).toBe(true);
      expect(noteToggleBtn.disabled).toBe(true);
      expect(detachBtn.disabled).toBe(true);
      expect(decisionChip.disabled).toBe(true);
      expect(focusState.active).toBeNull();

      pushUpdate({
        meetingId: 'm-1',
        title: 'Cuộc họp hiện tại',
        elapsedMs: 31_000,
        warning: null,
        eventTitle: 'Weekly Sync',
        eventDetached: false,
        notesExpanded: true,
      });
      expect(detachBtn.disabled).toBe(true);
      expect(noteInputEl.disabled).toBe(true);
      expect(noteToggleBtn.disabled).toBe(true);

      // 3. Switching state.meetingId resets stopping, detaching, draft text, capturedNoteSeconds, and local noteStatus.
      pushUpdate({
        meetingId: 'm-2',
        title: 'Cuộc họp tiếp theo',
        elapsedMs: 5_000,
        warning: null,
        eventTitle: 'Design Review',
        eventDetached: false,
        notesExpanded: false,
      });
      expect(titleEl.textContent).toBe('Cuộc họp tiếp theo');
      expect(stopBtn.disabled).toBe(false);
      expect(stopBtn.textContent).toBe(PILL_STOP_LABEL);
      expect(pauseBtn.disabled).toBe(false);
      expect(noteInputEl.disabled).toBe(false);
      expect(noteInputEl.value).toBe('');
      expect(noteSaveBtn.disabled).toBe(false);
      expect(bookmarkBtn.disabled).toBe(false);
      expect(noteToggleBtn.disabled).toBe(false);
      expect(detachBtn.disabled).toBe(false);
      expect(detachBtn.textContent).toBe(PILL_DETACH_LABEL);
      expect(detachStatus.textContent).toBe('');
      expect(decisionChip.disabled).toBe(false);
      expect(noteStatusEl.textContent).toBe('');
      expect(noteStatusEl.classList.contains('hidden')).toBe(true);
      expect(tsBadge.textContent).toBe('[00:05]');
      expect(tsBadge.dataset.frozen).toBe('false');

      // Late rejection of old meeting's pillStop must not disturb the new meeting.
      rejectStop(new Error('old stop aborted'));
      await flush();
      expect(stopBtn.disabled).toBe(false);
      expect(stopBtn.textContent).toBe(PILL_STOP_LABEL);
    } finally {
      g.window = prevWindow;
      g.document = prevDocument;
    }
  });

  it('recovers all pill controls and surfaces errors when IPC bridge methods throw synchronously (#10060)', async () => {
    const makeHardenedEl = (id: string) => {
      const listeners = new Map<string, Array<(ev: { key?: string; preventDefault(): void }) => void>>();
      const classes = new Set<string>();
      const attrs = new Map<string, string>();
      return {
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
        focus: () => undefined,
        setSelectionRange: () => undefined,
        addEventListener(type: string, cb: (ev: { key?: string; preventDefault(): void }) => void) {
          const list = listeners.get(type) ?? [];
          list.push(cb);
          listeners.set(type, list);
        },
        dispatch(type: string, key?: string) {
          for (const cb of listeners.get(type) ?? []) cb({ ...(key !== undefined ? { key } : {}), preventDefault() {} });
        },
      };
    };

    const byId = new Map(
      [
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
        'pill-tag-decision',
      ].map((id) => [id, makeHardenedEl(id)]),
    );
    byId.get('pill-note-bar')!.classList.add('hidden');
    byId.get('pill-note-status')!.classList.add('hidden');

    let pushUpdate: (state: PillViewPayload) => void = () => {};
    let throwQuickNote = true;
    let throwMacSettingsSync = true;
    const flush = () => new Promise((resolve) => setTimeout(resolve, 10));

    const g = globalThis as Record<string, unknown>;
    const prevWindow = g.window;
    const prevDocument = g.document;
    try {
      g.document = { getElementById: (id: string) => byId.get(id) ?? null };
      g.window = {
        ludyDesktopBridge: {
          pillInit: () => {
            throw new Error('sync init failure');
          },
          pillStop: () => {
            throw new Error('sync stop failure');
          },
          pillPause: () => {
            throw new Error('sync pause failure');
          },
          pillResume: () => {
            throw new Error('sync resume failure');
          },
          pillDetachEvent: () => {
            throw new Error('sync detach failure');
          },
          pillBookmark: () => {
            throw new Error('sync bookmark failure');
          },
          pillQuickNote: () => {
            if (throwQuickNote) throw new Error('sync quick-note failure');
            return Promise.resolve({ ok: true, notesCount: 1, statusText: 'Đã lưu ghi chú' });
          },
          pillSetExpanded: async (expanded: boolean) => ({ ok: true, expanded }),
          openMacAudioSettings: () => {
            if (throwMacSettingsSync) throw new Error('sync settings failure');
            return Promise.reject(new Error('async settings failure'));
          },
          onPillUpdate: (cb: (state: PillViewPayload) => void) => {
            pushUpdate = cb;
            return () => undefined;
          },
        },
      };

      // Synchronous pillInit throw must not crash bootPillUi; subsequent updates still render.
      expect(() => bootPillUi()).not.toThrow();
      await flush();

      pushUpdate({
        meetingId: 'm-sync-throw',
        title: 'Họp kiểm thử',
        elapsedMs: 45_000,
        warning: 'Thiếu quyền âm thanh',
        macAudioSettingsAvailable: true,
        eventTitle: 'Weekly Sync',
        eventDetached: false,
      });

      const stopBtn = byId.get('pill-stop')!;
      const pauseBtn = byId.get('pill-pause')!;
      const bookmarkBtn = byId.get('pill-bookmark')!;
      const detachBtn = byId.get('pill-detach')!;
      const detachStatus = byId.get('pill-detach-status')!;
      const noteToggleBtn = byId.get('pill-note-toggle')!;
      const noteInputEl = byId.get('pill-note-input')!;
      const noteSaveBtn = byId.get('pill-note-save')!;
      const noteStatusEl = byId.get('pill-note-status')!;
      const tsBadge = byId.get('pill-note-timestamp')!;
      const decisionChip = byId.get('pill-tag-decision')!;
      const macSettingsBtn = byId.get('pill-mac-settings')!;

      expect(byId.get('pill-title')!.textContent).toBe('Họp kiểm thử');

      // Synchronous pillStop throw recovers all controls instead of permanently deadlocking the pill.
      expect(() => stopBtn.dispatch('click')).not.toThrow();
      await flush();
      expect(stopBtn.disabled).toBe(false);
      expect(stopBtn.textContent).toBe(PILL_STOP_LABEL);
      expect(pauseBtn.disabled).toBe(false);
      expect(bookmarkBtn.disabled).toBe(false);
      expect(noteToggleBtn.disabled).toBe(false);
      expect(detachBtn.disabled).toBe(false);
      expect(decisionChip.disabled).toBe(false);

      // Synchronous pillQuickNote throw unlocks composer, preserves draft + frozen timestamp, and shows error.
      noteToggleBtn.dispatch('click');
      await flush();
      noteInputEl.value = 'Ghi chú quan trọng';
      noteInputEl.dispatch('input');
      expect(() => noteInputEl.dispatch('keydown', 'Enter')).not.toThrow();
      await flush();
      expect(noteInputEl.disabled).toBe(false);
      expect(noteSaveBtn.disabled).toBe(false);
      expect(noteSaveBtn.textContent).toBe(PILL_NOTE_SAVE_LABEL);
      expect(decisionChip.disabled).toBe(false);
      expect(noteInputEl.value).toBe('Ghi chú quan trọng');
      expect(tsBadge.textContent).toBe('[00:45]');
      expect(tsBadge.dataset.frozen).toBe('true');
      expect(noteStatusEl.textContent).toBe(PILL_NOTE_FAILED_TEXT);
      expect(noteStatusEl.classList.contains('is-error')).toBe(true);

      // Retrying quick-note after recovery works cleanly.
      throwQuickNote = false;
      noteSaveBtn.dispatch('click');
      await flush();
      expect(noteInputEl.value).toBe('');
      expect(noteStatusEl.textContent).toBe('Đã lưu ghi chú');
      expect(noteStatusEl.classList.contains('is-error')).toBe(false);

      // Synchronous pillBookmark throw unlocks bookmark button and shows error feedback.
      expect(() => bookmarkBtn.dispatch('click')).not.toThrow();
      await flush();
      expect(bookmarkBtn.disabled).toBe(false);
      expect(noteStatusEl.textContent).toBe(PILL_NOTE_FAILED_TEXT);
      expect(noteStatusEl.classList.contains('is-error')).toBe(true);

      // Synchronous pillDetachEvent throw unlocks detach button and shows retry message.
      expect(() => detachBtn.dispatch('click')).not.toThrow();
      await flush();
      expect(detachBtn.disabled).toBe(false);
      expect(detachBtn.textContent).toBe(PILL_DETACH_LABEL);
      expect(detachStatus.textContent).toBe(PILL_DETACH_FAILED_TEXT);

      // Synchronous pillPause throw unlocks pause button and restores label.
      expect(() => pauseBtn.dispatch('click')).not.toThrow();
      await flush();
      expect(pauseBtn.disabled).toBe(false);
      expect(pauseBtn.textContent).toBe(PILL_PAUSE_LABEL);
      expect(pauseBtn.getAttribute('aria-pressed')).toBe('false');

      // Synchronous pillResume throw while paused unlocks resume button and preserves paused state.
      pushUpdate({
        meetingId: 'm-sync-throw',
        title: 'Họp kiểm thử',
        elapsedMs: 46_000,
        paused: true,
        warning: null,
      });
      expect(() => pauseBtn.dispatch('click')).not.toThrow();
      await flush();
      expect(pauseBtn.disabled).toBe(false);
      expect(pauseBtn.textContent).toBe(PILL_RESUME_LABEL);
      expect(pauseBtn.getAttribute('aria-pressed')).toBe('true');

      // Synchronous throw and async rejection from openMacAudioSettings do not escape.
      expect(() => macSettingsBtn.dispatch('click')).not.toThrow();
      throwMacSettingsSync = false;
      expect(() => macSettingsBtn.dispatch('click')).not.toThrow();
      await flush();
    } finally {
      g.window = prevWindow;
      g.document = prevDocument;
    }
  });

  it('reconciles notesExpanded with pillSetExpanded throws, rejections, ok:false, mismatched expanded, and superseding toggles (#10060)', async () => {
    const makeExpandEl = (id: string) => {
      const listeners = new Map<string, Array<(ev: { key?: string; preventDefault(): void }) => void>>();
      const classes = new Set<string>();
      const attrs = new Map<string, string>();
      return {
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
        getAttribute: (k: string) => attrs.get(k) ?? null,
        focus: () => undefined,
        addEventListener(type: string, cb: (ev: { key?: string; preventDefault(): void }) => void) {
          const list = listeners.get(type) ?? [];
          list.push(cb);
          listeners.set(type, list);
        },
        dispatch(type: string, key?: string) {
          for (const cb of listeners.get(type) ?? []) cb({ ...(key !== undefined ? { key } : {}), preventDefault() {} });
        },
      };
    };

    const byId = new Map(
      [
        'pill-title',
        'pill-clock',
        'pill-warning',
        'pill-stop',
        'pill-event',
        'pill-event-title',
        'pill-detach',
        'pill-detach-status',
        'pill-note-toggle',
        'pill-notes-count',
        'pill-note-bar',
        'pill-note-timestamp',
        'pill-note-input',
        'pill-note-save',
        'pill-note-status',
      ].map((id) => [id, makeExpandEl(id)]),
    );
    byId.get('pill-note-bar')!.classList.add('hidden');

    type ExpandBehavior = (expanded: boolean) => Promise<{ ok: boolean; expanded: boolean }>;
    let expandHandler: ExpandBehavior = async (expanded) => ({ ok: true, expanded });
    let pushUpdate: (state: PillViewPayload) => void = () => {};
    const flush = () => new Promise((resolve) => setTimeout(resolve, 10));

    const g = globalThis as Record<string, unknown>;
    const prevWindow = g.window;
    const prevDocument = g.document;
    try {
      g.document = { getElementById: (id: string) => byId.get(id) ?? null };
      g.window = {
        ludyDesktopBridge: {
          pillInit: async (): Promise<PillViewPayload> => ({
            meetingId: 'm-expand-reconcile',
            title: 'Họp giao ban',
            elapsedMs: 10_000,
            warning: null,
            notesExpanded: false,
          }),
          pillStop: async () => undefined,
          pillDetachEvent: async () => ({ ok: true }),
          pillSetExpanded: (expanded: boolean) => expandHandler(expanded),
          onPillUpdate: (cb: (state: PillViewPayload) => void) => {
            pushUpdate = cb;
            return () => undefined;
          },
        },
      };

      bootPillUi();
      await flush();

      const toggleBtn = byId.get('pill-note-toggle')!;
      const noteBar = byId.get('pill-note-bar')!;
      const tsBadge = byId.get('pill-note-timestamp')!;

      // 1. Synchronous throw from pillSetExpanded reconciles back to collapsed immediately.
      expandHandler = () => {
        throw new Error('resize threw synchronously');
      };
      expect(() => toggleBtn.dispatch('click')).not.toThrow();
      expect(noteBar.classList.contains('hidden')).toBe(true);
      expect(toggleBtn.getAttribute('aria-expanded')).toBe('false');
      expect(tsBadge.dataset.frozen).toBe('false');

      // 2. Rejected Promise from pillSetExpanded reconciles back to collapsed.
      expandHandler = () => Promise.reject(new Error('resize ipc failed'));
      toggleBtn.dispatch('click');
      expect(noteBar.classList.contains('hidden')).toBe(false);
      await flush();
      expect(noteBar.classList.contains('hidden')).toBe(true);
      expect(toggleBtn.getAttribute('aria-expanded')).toBe('false');

      // 3. { ok: false, expanded: false } reconciles back to collapsed.
      expandHandler = async () => ({ ok: false, expanded: false });
      toggleBtn.dispatch('click');
      await flush();
      expect(noteBar.classList.contains('hidden')).toBe(true);
      expect(toggleBtn.getAttribute('aria-expanded')).toBe('false');

      // 4. { ok: true, expanded: false } (mismatched expanded) reconciles to actual window state (false).
      expandHandler = async () => ({ ok: true, expanded: false });
      toggleBtn.dispatch('click');
      await flush();
      expect(noteBar.classList.contains('hidden')).toBe(true);
      expect(toggleBtn.getAttribute('aria-expanded')).toBe('false');

      // 4b. { ok: false } without an expanded field falls back to lastConfirmedExpanded (false).
      expandHandler = async () => ({ ok: false }) as { ok: boolean; expanded: boolean };
      toggleBtn.dispatch('click');
      await flush();
      expect(noteBar.classList.contains('hidden')).toBe(true);
      expect(toggleBtn.getAttribute('aria-expanded')).toBe('false');

      // 5. After a successful expand, a failed collapse reconciles back to expanded.
      expandHandler = async (expanded) => ({ ok: true, expanded });
      toggleBtn.dispatch('click');
      await flush();
      expect(noteBar.classList.contains('hidden')).toBe(false);
      expect(toggleBtn.getAttribute('aria-expanded')).toBe('true');

      expandHandler = () => Promise.reject(new Error('collapse failed'));
      toggleBtn.dispatch('click');
      await flush();
      expect(noteBar.classList.contains('hidden')).toBe(false);
      expect(toggleBtn.getAttribute('aria-expanded')).toBe('true');

      // 6. Stale response from a superseded toggle must not clobber the newer toggle.
      const pending: Array<{
        resolve: (res: { ok: boolean; expanded: boolean }) => void;
        reject: (err: Error) => void;
      }> = [];
      expandHandler = () =>
        new Promise<{ ok: boolean; expanded: boolean }>((resolve, reject) => {
          pending.push({ resolve, reject });
        });

      // Collapse (#1), then immediately re-expand (#2) before #1 settles.
      toggleBtn.dispatch('click');
      expect(noteBar.classList.contains('hidden')).toBe(true);
      toggleBtn.dispatch('click');
      expect(noteBar.classList.contains('hidden')).toBe(false);

      // #1 resolves collapsed after #2 was already issued -> must NOT collapse #2.
      pending[0]!.resolve({ ok: false, expanded: false });
      await flush();
      expect(noteBar.classList.contains('hidden')).toBe(false);
      expect(toggleBtn.getAttribute('aria-expanded')).toBe('true');

      // #2 resolves expanded -> stays expanded and pendingExpandTarget clears cleanly.
      pending[1]!.resolve({ ok: true, expanded: true });
      await flush();
      expect(noteBar.classList.contains('hidden')).toBe(false);

      // Server updates continue syncing normally once settled.
      pushUpdate({
        meetingId: 'm-expand-reconcile',
        title: 'Họp giao ban',
        elapsedMs: 12_000,
        warning: null,
        notesExpanded: false,
      });
      expect(noteBar.classList.contains('hidden')).toBe(true);
      expect(toggleBtn.getAttribute('aria-expanded')).toBe('false');

      // 7. Out-of-order settlement: #2 settles collapsed before stale #1 resolves expanded, then #3 rejects -> still collapses.
      const outOfOrder: Array<{
        resolve: (res: { ok: boolean; expanded: boolean }) => void;
        reject: (err: Error) => void;
      }> = [];
      expandHandler = () =>
        new Promise<{ ok: boolean; expanded: boolean }>((resolve, reject) => {
          outOfOrder.push({ resolve, reject });
        });

      toggleBtn.dispatch('click'); // #1 expand
      toggleBtn.dispatch('click'); // #2 collapse
      outOfOrder[1]!.resolve({ ok: true, expanded: false });
      await flush();
      outOfOrder[0]!.resolve({ ok: true, expanded: true });
      await flush();
      expect(noteBar.classList.contains('hidden')).toBe(true);

      toggleBtn.dispatch('click'); // #3 expand -> rejects
      outOfOrder[2]!.reject(new Error('expand #3 failed'));
      await flush();
      expect(noteBar.classList.contains('hidden')).toBe(true);
      expect(toggleBtn.getAttribute('aria-expanded')).toBe('false');
    } finally {
      g.window = prevWindow;
      g.document = prevDocument;
    }
  });

  it('prevents 1s onPillUpdate ticks from overwriting pause UI mid-toggle until IPC settles or meeting changes (#10060)', async () => {
    const makePauseEl = (id: string) => {
      const listeners = new Map<string, Array<(ev: { key?: string; preventDefault(): void }) => void>>();
      const classes = new Set<string>();
      const attrs = new Map<string, string>();
      return {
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
        addEventListener(type: string, cb: (ev: { key?: string; preventDefault(): void }) => void) {
          const list = listeners.get(type) ?? [];
          list.push(cb);
          listeners.set(type, list);
        },
        dispatch(type: string, key?: string) {
          for (const cb of listeners.get(type) ?? []) cb({ ...(key !== undefined ? { key } : {}), preventDefault() {} });
        },
      };
    };

    const byId = new Map(
      [
        'pill-shell',
        'pill-paused-badge',
        'pill-pause',
        'pill-title',
        'pill-clock',
        'pill-warning',
        'pill-stop',
        'pill-event',
        'pill-event-title',
        'pill-detach',
        'pill-detach-status',
        'pill-audio-health',
        'pill-health-app',
        'pill-health-mic',
      ].map((id) => [id, makePauseEl(id)]),
    );
    byId.get('pill-paused-badge')!.classList.add('hidden');
    byId.get('pill-audio-health')!.classList.add('hidden');

    let pushUpdate: (state: PillViewPayload) => void = () => {};
    let resolvePause!: (res: { ok: boolean }) => void;
    let resolveResume!: (res: { ok: boolean }) => void;
    const flush = () => new Promise((resolve) => setTimeout(resolve, 10));

    const g = globalThis as Record<string, unknown>;
    const prevWindow = g.window;
    const prevDocument = g.document;
    try {
      g.document = { getElementById: (id: string) => byId.get(id) ?? null };
      g.window = {
        ludyDesktopBridge: {
          pillInit: async (): Promise<PillViewPayload> => ({
            meetingId: 'm-pause-1',
            title: 'Họp sản phẩm',
            elapsedMs: 14_000,
            paused: false,
            warning: null,
            audioHealth: { app: 'active', mic: 'active' },
          }),
          pillPause: () =>
            new Promise<{ ok: boolean }>((resolve) => {
              resolvePause = resolve;
            }),
          pillResume: () =>
            new Promise<{ ok: boolean }>((resolve) => {
              resolveResume = resolve;
            }),
          pillStop: async () => undefined,
          pillDetachEvent: async () => ({ ok: true }),
          onPillUpdate: (cb: (state: PillViewPayload) => void) => {
            pushUpdate = cb;
            return () => undefined;
          },
        },
      };

      bootPillUi();
      await flush();

      const shellEl = byId.get('pill-shell')!;
      const pausedBadgeEl = byId.get('pill-paused-badge')!;
      const pauseBtn = byId.get('pill-pause')!;
      const clockEl = byId.get('pill-clock')!;
      const healthAppEl = byId.get('pill-health-app')!;

      expect(shellEl.classList.contains('is-paused')).toBe(false);
      expect(pausedBadgeEl.classList.contains('hidden')).toBe(true);
      expect(pauseBtn.getAttribute('aria-pressed')).toBe('false');
      expect(healthAppEl.getAttribute('data-state')).toBe('active');

      // Start pause toggle -> mid-toggle 1s tick with paused: true must NOT flip pause visuals early.
      pauseBtn.dispatch('click');
      expect(pauseBtn.disabled).toBe(true);
      expect(pauseBtn.textContent).toBe(PILL_PAUSING_LABEL);

      pushUpdate({
        meetingId: 'm-pause-1',
        title: 'Họp sản phẩm',
        elapsedMs: 15_000,
        paused: true,
        warning: null,
        audioHealth: { app: 'active', mic: 'active' },
      });
      expect(clockEl.textContent).toBe('00:15');
      expect(shellEl.classList.contains('is-paused')).toBe(false);
      expect(pausedBadgeEl.classList.contains('hidden')).toBe(true);
      expect(pauseBtn.getAttribute('aria-pressed')).toBe('false');
      expect(pauseBtn.getAttribute('aria-label')).toBe('Tạm dừng ghi âm');
      expect(pauseBtn.disabled).toBe(true);
      expect(pauseBtn.textContent).toBe(PILL_PAUSING_LABEL);
      expect(healthAppEl.getAttribute('data-state')).toBe('active');

      // Settling pillPause transitions all pause visuals cleanly at once.
      resolvePause({ ok: true });
      await flush();
      expect(shellEl.classList.contains('is-paused')).toBe(true);
      expect(pausedBadgeEl.classList.contains('hidden')).toBe(false);
      expect(pauseBtn.disabled).toBe(false);
      expect(pauseBtn.textContent).toBe(PILL_RESUME_LABEL);
      expect(pauseBtn.getAttribute('aria-pressed')).toBe('true');
      expect(pauseBtn.getAttribute('aria-label')).toBe('Tiếp tục ghi âm');
      expect(healthAppEl.getAttribute('data-state')).toBe('paused');

      // Start resume toggle -> mid-toggle 1s tick with paused: false must NOT overwrite pause state early.
      pauseBtn.dispatch('click');
      expect(pauseBtn.disabled).toBe(true);
      expect(pauseBtn.textContent).toBe(PILL_RESUMING_LABEL);

      pushUpdate({
        meetingId: 'm-pause-1',
        title: 'Họp sản phẩm',
        elapsedMs: 16_000,
        paused: false,
        warning: null,
        audioHealth: { app: 'active', mic: 'active' },
      });
      expect(shellEl.classList.contains('is-paused')).toBe(true);
      expect(pausedBadgeEl.classList.contains('hidden')).toBe(false);
      expect(pauseBtn.getAttribute('aria-pressed')).toBe('true');
      expect(pauseBtn.getAttribute('aria-label')).toBe('Tiếp tục ghi âm');
      expect(pauseBtn.disabled).toBe(true);
      expect(pauseBtn.textContent).toBe(PILL_RESUMING_LABEL);
      expect(healthAppEl.getAttribute('data-state')).toBe('paused');

      // Failed resume restores Resume button and keeps paused state.
      resolveResume({ ok: false });
      await flush();
      expect(shellEl.classList.contains('is-paused')).toBe(true);
      expect(pauseBtn.disabled).toBe(false);
      expect(pauseBtn.textContent).toBe(PILL_RESUME_LABEL);
      expect(pauseBtn.getAttribute('aria-pressed')).toBe('true');

      // Meeting switch while resume is pending resets togglingPause and syncs the new meeting's pause state.
      pauseBtn.dispatch('click');
      expect(pauseBtn.disabled).toBe(true);
      expect(pauseBtn.textContent).toBe(PILL_RESUMING_LABEL);

      pushUpdate({
        meetingId: 'm-pause-2',
        title: 'Cuộc họp mới',
        elapsedMs: 1_000,
        paused: false,
        warning: null,
        audioHealth: { app: 'active', mic: 'active' },
      });
      expect(shellEl.classList.contains('is-paused')).toBe(false);
      expect(pausedBadgeEl.classList.contains('hidden')).toBe(true);
      expect(pauseBtn.disabled).toBe(false);
      expect(pauseBtn.textContent).toBe(PILL_PAUSE_LABEL);
      expect(pauseBtn.getAttribute('aria-pressed')).toBe('false');
      expect(healthAppEl.getAttribute('data-state')).toBe('active');

      // Late settlement of old meeting's pillResume does not affect the new meeting.
      resolveResume({ ok: true });
      await flush();
      expect(shellEl.classList.contains('is-paused')).toBe(false);
      expect(pauseBtn.textContent).toBe(PILL_PAUSE_LABEL);
    } finally {
      g.window = prevWindow;
      g.document = prevDocument;
    }
  });

  it('clamps non-finite and negative elapsedMs in formatPillClock, DOM clock, and quick-note elapsedSeconds (#10189)', async () => {
    expect(formatPillClock(Number.NaN)).toBe('00:00');
    expect(formatPillClock(Number.POSITIVE_INFINITY)).toBe('00:00');
    expect(formatPillClock(Number.NEGATIVE_INFINITY)).toBe('00:00');
    expect(formatPillClock(-5_000)).toBe('00:00');
    expect(formatPillClock(-0)).toBe('00:00');
    expect(formatPillClock(65_900)).toBe('01:05');

    const makeClockEl = (id: string) => {
      const listeners = new Map<string, Array<(ev: { key?: string; preventDefault(): void }) => void>>();
      const classes = new Set<string>();
      const attrs = new Map<string, string>();
      return {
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
        getAttribute: (k: string) => attrs.get(k) ?? null,
        focus: () => undefined,
        addEventListener(type: string, cb: (ev: { key?: string; preventDefault(): void }) => void) {
          const list = listeners.get(type) ?? [];
          list.push(cb);
          listeners.set(type, list);
        },
        dispatch(type: string, key?: string) {
          for (const cb of listeners.get(type) ?? []) cb({ ...(key !== undefined ? { key } : {}), preventDefault() {} });
        },
      };
    };

    const byId = new Map(
      [
        'pill-title',
        'pill-clock',
        'pill-warning',
        'pill-stop',
        'pill-event',
        'pill-event-title',
        'pill-detach',
        'pill-detach-status',
        'pill-note-toggle',
        'pill-notes-count',
        'pill-note-bar',
        'pill-note-timestamp',
        'pill-note-input',
        'pill-note-save',
        'pill-note-status',
      ].map((id) => [id, makeClockEl(id)]),
    );
    byId.get('pill-note-bar')!.classList.add('hidden');

    let pushUpdate: (state: PillViewPayload) => void = () => {};
    const submitted: Array<{ text: string; elapsedSeconds?: number }> = [];
    const flush = () => new Promise((resolve) => setTimeout(resolve, 10));

    const g = globalThis as Record<string, unknown>;
    const prevWindow = g.window;
    const prevDocument = g.document;
    try {
      g.document = { getElementById: (id: string) => byId.get(id) ?? null };
      g.window = {
        ludyDesktopBridge: {
          pillInit: async (): Promise<PillViewPayload> => ({
            meetingId: 'm-clock',
            title: 'Họp kiểm tra đồng hồ',
            elapsedMs: Number.NaN,
            warning: null,
          }),
          pillStop: async () => undefined,
          pillDetachEvent: async () => ({ ok: true }),
          pillQuickNote: async (text: string, elapsedSeconds?: number) => {
            submitted.push({ text, ...(elapsedSeconds !== undefined ? { elapsedSeconds } : {}) });
            return { ok: true, notesCount: submitted.length };
          },
          pillSetExpanded: async (expanded: boolean) => ({ ok: true, expanded }),
          onPillUpdate: (cb: (state: PillViewPayload) => void) => {
            pushUpdate = cb;
            return () => undefined;
          },
        },
      };

      bootPillUi();
      await flush();

      const clockEl = byId.get('pill-clock')!;
      const noteInput = byId.get('pill-note-input')!;
      const noteSave = byId.get('pill-note-save')!;
      const tsBadge = byId.get('pill-note-timestamp')!;

      expect(clockEl.textContent).toBe('00:00');
      expect(tsBadge.textContent).toBe('[00:00]');

      for (const badMs of [Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -12_000, Number.NaN]) {
        pushUpdate({
          meetingId: 'm-clock',
          title: 'Họp kiểm tra đồng hồ',
          elapsedMs: badMs,
          warning: null,
        });
        expect(clockEl.textContent).toBe('00:00');
        expect(tsBadge.textContent).toBe('[00:00]');
      }

      byId.get('pill-note-toggle')!.dispatch('click');
      noteInput.value = 'Ghi chú đồng hồ an toàn';
      noteInput.dispatch('input');
      noteSave.dispatch('click');
      await flush();

      expect(submitted).toEqual([{ text: 'Ghi chú đồng hồ an toàn', elapsedSeconds: 0 }]);
    } finally {
      g.window = prevWindow;
      g.document = prevDocument;
    }
  });

  it('disposes IPC listeners once on pagehide/beforeunload, suppresses late async callbacks, and survives listener registration throws (#10189)', async () => {
    const makeLifecycleEl = (id: string) => {
      const listeners = new Map<string, Array<(ev: { key?: string; preventDefault(): void }) => void>>();
      const classes = new Set<string>();
      const attrs = new Map<string, string>();
      return {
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
        focus: () => undefined,
        addEventListener(type: string, cb: (ev: { key?: string; preventDefault(): void }) => void) {
          const list = listeners.get(type) ?? [];
          list.push(cb);
          listeners.set(type, list);
        },
        dispatch(type: string, key?: string) {
          for (const cb of listeners.get(type) ?? []) cb({ ...(key !== undefined ? { key } : {}), preventDefault() {} });
        },
      };
    };

    const makeAllEls = () => {
      const map = new Map(
        [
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
        ].map((id) => [id, makeLifecycleEl(id)]),
      );
      map.get('pill-note-bar')!.classList.add('hidden');
      map.get('pill-note-status')!.classList.add('hidden');
      return map;
    };

    const flush = () => new Promise((resolve) => setTimeout(resolve, 10));
    const g = globalThis as Record<string, unknown>;
    const prevWindow = g.window;
    const prevDocument = g.document;
    try {
      // 1. Capture unsubscribers, run once across pagehide + beforeunload, and ignore late async/push mutations after dispose.
      const byId = makeAllEls();
      const winListeners = new Map<string, Set<() => void>>();
      let unsubUpdateCount = 0;
      let unsubFocusCount = 0;
      let pushUpdate: (state: PillViewPayload) => void = () => {};
      let pushFocus: () => void = () => {};
      let resolveInit!: (state: PillViewPayload | null) => void;
      let resolveNote!: (res: PillNoteResponse) => void;
      let resolveBookmark!: (res: PillNoteResponse) => void;
      let resolvePause!: (res: { ok: boolean }) => void;
      let resolveDetach!: (res: { ok: boolean }) => void;
      let rejectStop!: (err: Error) => void;
      let resolveExpand!: (res: { ok: boolean; expanded: boolean }) => void;
      let resolveMacSettings!: () => void;

      g.document = { getElementById: (id: string) => byId.get(id) ?? null };
      g.window = {
        addEventListener: (type: string, cb: () => void) => {
          const set = winListeners.get(type) ?? new Set<() => void>();
          set.add(cb);
          winListeners.set(type, set);
        },
        removeEventListener: (type: string, cb: () => void) => {
          winListeners.get(type)?.delete(cb);
        },
        ludyDesktopBridge: {
          pillInit: () =>
            new Promise<PillViewPayload | null>((resolve) => {
              resolveInit = resolve;
            }),
          pillStop: () =>
            new Promise<void>((_resolve, reject) => {
              rejectStop = reject;
            }),
          pillPause: () =>
            new Promise<{ ok: boolean }>((resolve) => {
              resolvePause = resolve;
            }),
          pillDetachEvent: () =>
            new Promise<{ ok: boolean }>((resolve) => {
              resolveDetach = resolve;
            }),
          pillBookmark: () =>
            new Promise<PillNoteResponse>((resolve) => {
              resolveBookmark = resolve;
            }),
          pillQuickNote: () =>
            new Promise<PillNoteResponse>((resolve) => {
              resolveNote = resolve;
            }),
          pillSetExpanded: () =>
            new Promise<{ ok: boolean; expanded: boolean }>((resolve) => {
              resolveExpand = resolve;
            }),
          openMacAudioSettings: () =>
            new Promise<void>((resolve) => {
              resolveMacSettings = resolve;
            }),
          onPillUpdate: (cb: (state: PillViewPayload) => void) => {
            pushUpdate = cb;
            return () => {
              unsubUpdateCount += 1;
              throw new Error('unsub error should not block sibling unsub');
            };
          },
          onPillFocusNote: (cb: () => void) => {
            pushFocus = cb;
            return () => {
              unsubFocusCount += 1;
            };
          },
        },
      };

      bootPillUi();

      pushUpdate({
        meetingId: 'm-life',
        title: 'Cuộc họp ban đầu',
        elapsedMs: 10_000,
        warning: 'Thiếu quyền âm thanh',
        macAudioSettingsAvailable: true,
        eventTitle: 'Weekly Sync',
        eventDetached: false,
      });

      const titleEl = byId.get('pill-title')!;
      const noteBar = byId.get('pill-note-bar')!;
      const noteInput = byId.get('pill-note-input')!;
      const noteStatus = byId.get('pill-note-status')!;
      const pauseBtn = byId.get('pill-pause')!;
      const detachBtn = byId.get('pill-detach')!;
      const detachStatus = byId.get('pill-detach-status')!;
      const stopBtn = byId.get('pill-stop')!;
      const macSettingsBtn = byId.get('pill-mac-settings')!;

      // Kick off in-flight operations before teardown.
      byId.get('pill-note-toggle')!.dispatch('click');
      noteInput.value = 'Ghi chú trước khi đóng';
      byId.get('pill-note-save')!.dispatch('click');
      byId.get('pill-bookmark')!.dispatch('click');
      pauseBtn.dispatch('click');
      detachBtn.dispatch('click');
      macSettingsBtn.dispatch('click');
      stopBtn.dispatch('click');

      const snapshotTitle = titleEl.textContent;
      const snapshotStopDisabled = stopBtn.disabled;
      const snapshotMacDisabled = macSettingsBtn.disabled;

      // Fire pagehide then beforeunload (using captured listeners too) -> each unsubscriber runs exactly once.
      const pagehideListeners = Array.from(winListeners.get('pagehide') ?? []);
      const beforeunloadListeners = Array.from(winListeners.get('beforeunload') ?? []);
      expect(pagehideListeners.length).toBe(1);
      expect(beforeunloadListeners.length).toBe(1);
      for (const cb of pagehideListeners) cb();
      expect(winListeners.get('pagehide')?.size ?? 0).toBe(0);
      expect(winListeners.get('beforeunload')?.size ?? 0).toBe(0);
      for (const cb of beforeunloadListeners) cb();
      expect(unsubUpdateCount).toBe(1);
      expect(unsubFocusCount).toBe(1);

      // Late async settlements and stray push callbacks after dispose must be no-ops.
      resolveInit({ meetingId: 'm-init-late', title: 'Đè sau dispose', elapsedMs: 99_000, warning: null });
      resolveNote({ ok: true, notesCount: 9, statusText: 'Không được hiển thị' });
      resolveBookmark({ ok: true, notesCount: 8, statusText: 'Không được hiển thị' });
      resolvePause({ ok: true });
      resolveDetach({ ok: true });
      resolveExpand({ ok: false, expanded: false });
      resolveMacSettings();
      rejectStop(new Error('late stop failure'));
      pushUpdate({ meetingId: 'm-late', title: 'Push sau dispose', elapsedMs: 50_000, warning: 'Cảnh báo trễ' });
      pushFocus();
      await flush();

      expect(titleEl.textContent).toBe(snapshotTitle);
      expect(stopBtn.disabled).toBe(snapshotStopDisabled);
      expect(macSettingsBtn.disabled).toBe(snapshotMacDisabled);
      expect(noteStatus.textContent).toBe('');
      expect(detachStatus.textContent).toBe('');
      expect(noteBar.classList.contains('hidden')).toBe(false);

      // 2. Synchronous throws from onPillUpdate / onPillFocusNote must not prevent pillInit() from rendering.
      const byId2 = makeAllEls();
      let initCalls = 0;
      g.document = { getElementById: (id: string) => byId2.get(id) ?? null };
      g.window = {
        ludyDesktopBridge: {
          pillInit: async (): Promise<PillViewPayload> => {
            initCalls += 1;
            return {
              meetingId: 'm-fallback-init',
              title: 'Khởi tạo thành công',
              elapsedMs: 4_000,
              warning: null,
            };
          },
          pillStop: async () => undefined,
          pillDetachEvent: async () => ({ ok: true }),
          onPillUpdate: () => {
            throw new Error('broken update listener');
          },
          onPillFocusNote: () => {
            throw new Error('broken focus listener');
          },
        },
      };

      expect(() => bootPillUi()).not.toThrow();
      await flush();
      expect(initCalls).toBe(1);
      expect(byId2.get('pill-title')!.textContent).toBe('Khởi tạo thành công');
      expect(byId2.get('pill-clock')!.textContent).toBe('00:04');

      // 3. Void-returning onPillUpdate / onPillFocusNote do not crash dispose().
      const byId3 = makeAllEls();
      const winListeners3 = new Map<string, Set<() => void>>();
      g.document = { getElementById: (id: string) => byId3.get(id) ?? null };
      g.window = {
        addEventListener: (type: string, cb: () => void) => {
          const set = winListeners3.get(type) ?? new Set<() => void>();
          set.add(cb);
          winListeners3.set(type, set);
        },
        removeEventListener: (type: string, cb: () => void) => {
          winListeners3.get(type)?.delete(cb);
        },
        ludyDesktopBridge: {
          pillInit: async () => null,
          pillStop: async () => undefined,
          pillDetachEvent: async () => ({ ok: true }),
          onPillUpdate: () => undefined,
          onPillFocusNote: () => undefined,
        },
      };
      expect(() => bootPillUi()).not.toThrow();
      expect(() => {
        const beforeunloadListeners3 = Array.from(winListeners3.get('beforeunload') ?? []);
        for (const cb of beforeunloadListeners3) cb();
      }).not.toThrow();
    } finally {
      g.window = prevWindow;
      g.document = prevDocument;
    }
  });

  it('resets meeting-switch state completely, clears stale warning/event DOM text, floors note counts, and strips control/bidi characters (#10189)', async () => {
    expect(sanitizePillText('  \u0000\u001f\u007f\u202A\u202E\u2066\u2069\u200E\u200F\u061C  ')).toBe('');
    expect(sanitizePillText('Họp\u0007 \u202Echốt\u2066 giá\u007f 15tr\u200F')).toBe('Họp chốt giá 15tr');
    expect(sanitizePillText(null)).toBe('');
    expect(sanitizePillText(123)).toBe('');

    const makeStateEl = (id: string) => {
      const listeners = new Map<string, Array<(ev: { key?: string; preventDefault(): void }) => void>>();
      const classes = new Set<string>();
      const attrs = new Map<string, string>();
      let setAttrCalls = 0;
      return {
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
        setAttribute: (k: string, v: string) => {
          setAttrCalls += 1;
          attrs.set(k, v);
        },
        removeAttribute: (k: string) => attrs.delete(k),
        getAttribute: (k: string) => attrs.get(k) ?? null,
        setAttributeCount: () => setAttrCalls,
        focus: () => undefined,
        addEventListener(type: string, cb: (ev: { key?: string; preventDefault(): void }) => void) {
          const list = listeners.get(type) ?? [];
          list.push(cb);
          listeners.set(type, list);
        },
        dispatch(type: string, key?: string) {
          for (const cb of listeners.get(type) ?? []) cb({ ...(key !== undefined ? { key } : {}), preventDefault() {} });
        },
      };
    };

    const byId = new Map(
      [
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
        'pill-note-toggle',
        'pill-notes-count',
        'pill-note-bar',
        'pill-note-timestamp',
        'pill-note-input',
        'pill-note-save',
        'pill-note-status',
        'pill-audio-health',
        'pill-health-app',
        'pill-health-mic',
      ].map((id) => [id, makeStateEl(id)]),
    );
    byId.get('pill-note-bar')!.classList.add('hidden');
    byId.get('pill-note-status')!.classList.add('hidden');
    byId.get('pill-audio-health')!.classList.add('hidden');

    let pushUpdate: (state: PillViewPayload) => void = () => {};
    let rejectNextExpand = false;
    const flush = () => new Promise((resolve) => setTimeout(resolve, 10));

    const g = globalThis as Record<string, unknown>;
    const prevWindow = g.window;
    const prevDocument = g.document;
    try {
      g.document = { getElementById: (id: string) => byId.get(id) ?? null };
      g.window = {
        ludyDesktopBridge: {
          pillInit: async (): Promise<PillViewPayload> => ({
            meetingId: 'm-1',
            title: '\u202EHọp\u0007 tuần\u2066 1\u2069',
            elapsedMs: 10_000,
            paused: true,
            warning: '\u200FThiếu\u0000 quyền micro\u007f',
            macAudioSettingsAvailable: true,
            eventTitle: '\u061CWeekly\u202A Sync\u202C',
            eventDetached: false,
            audioHealth: { app: 'active', mic: 'active' },
            notesCount: 1.9,
            notesExpanded: true,
            noteStatus: '\u200EĐã lưu\u001f ghi chú',
          }),
          pillStop: async () => undefined,
          pillDetachEvent: async () => ({ ok: true }),
          pillSetExpanded: async (expanded: boolean) => {
            if (rejectNextExpand) throw new Error('expand rejected');
            return { ok: true, expanded };
          },
          onPillUpdate: (cb: (state: PillViewPayload) => void) => {
            pushUpdate = cb;
            return () => undefined;
          },
        },
      };

      bootPillUi();
      await flush();

      const titleEl = byId.get('pill-title')!;
      const warningEl = byId.get('pill-warning')!;
      const eventRow = byId.get('pill-event')!;
      const eventTitleEl = byId.get('pill-event-title')!;
      const detachStatus = byId.get('pill-detach-status')!;
      const notesCountEl = byId.get('pill-notes-count')!;
      const noteStatusEl = byId.get('pill-note-status')!;
      const noteBar = byId.get('pill-note-bar')!;
      const noteToggleBtn = byId.get('pill-note-toggle')!;
      const shellEl = byId.get('pill-shell')!;
      const healthAppEl = byId.get('pill-health-app')!;

      // Control/bidi characters stripped across rendered fields and fractional notesCount floored.
      expect(titleEl.textContent).toBe('Họp tuần 1');
      expect(warningEl.textContent).toBe('Thiếu quyền micro');
      expect(eventTitleEl.textContent).toBe('Weekly Sync');
      expect(noteStatusEl.textContent).toBe('Đã lưu ghi chú');
      expect(notesCountEl.textContent).toBe('1');
      expect(notesCountEl.classList.contains('hidden')).toBe(false);
      expect(shellEl.classList.contains('is-paused')).toBe(true);
      expect(noteBar.classList.contains('hidden')).toBe(false);

      // Non-object payloads pushed into onPillUpdate are ignored safely.
      expect(() => pushUpdate('bad-payload' as unknown as PillViewPayload)).not.toThrow();
      expect(() => pushUpdate(42 as unknown as PillViewPayload)).not.toThrow();
      expect(titleEl.textContent).toBe('Họp tuần 1');

      // Non-finite and sub-1 counts hide badge cleanly; clearing warning/eventTitle clears stale DOM text.
      pushUpdate({
        meetingId: 'm-1',
        title: '\u202E\u0000   ',
        elapsedMs: 11_000,
        warning: null,
        eventTitle: 'Weekly Sync',
        eventDetached: true,
        notesCount: Number.POSITIVE_INFINITY,
      });
      expect(titleEl.textContent).toBe('Đang ghi cuộc họp');
      expect(warningEl.textContent).toBe('');
      expect(warningEl.classList.contains('hidden')).toBe(true);
      expect(notesCountEl.textContent).toBe('');
      expect(notesCountEl.classList.contains('hidden')).toBe(true);
      expect(detachStatus.textContent).toBe(PILL_DETACHED_TEXT);

      pushUpdate({
        meetingId: 'm-1',
        title: 'Họp tuần 1',
        elapsedMs: 12_000,
        paused: false,
        warning: '\u202E\u0007',
        eventTitle: null,
        audioHealth: { app: 'active', mic: 'active' },
        notesCount: 0.9,
      });
      expect(warningEl.textContent).toBe('');
      expect(warningEl.classList.contains('hidden')).toBe(true);
      expect(eventRow.classList.contains('hidden')).toBe(true);
      expect(eventTitleEl.textContent).toBe('');
      expect(detachStatus.textContent).toBe('');
      expect(notesCountEl.textContent).toBe('');
      expect(notesCountEl.classList.contains('hidden')).toBe(true);

      // Switch to m-2 with identical audioHealth key ('1:active:active'): resets lastConfirmedExpanded, lastConfirmedExpandSeq, lastAudioHealth/Key, isPaused, and serverNoteStatusGen.
      const healthAttrCountBeforeSwitch = healthAppEl.setAttributeCount();
      pushUpdate({
        meetingId: 'm-2',
        title: 'Họp tuần 2',
        elapsedMs: 1_000,
        paused: false,
        warning: null,
        audioHealth: { app: 'active', mic: 'active' },
        notesExpanded: false,
      });
      expect(shellEl.classList.contains('is-paused')).toBe(false);
      expect(noteBar.classList.contains('hidden')).toBe(true);
      expect(healthAppEl.getAttribute('data-state')).toBe('active');
      // Audio-health cache key was reset on meetingChanged so badges re-synced cleanly.
      expect(healthAppEl.setAttributeCount()).toBeGreaterThan(healthAttrCountBeforeSwitch);

      // Failed expand in m-2 reverts to m-2's collapsed state (false), NOT m-1's prior expanded state (true).
      rejectNextExpand = true;
      noteToggleBtn.dispatch('click');
      await flush();
      expect(noteBar.classList.contains('hidden')).toBe(true);
      expect(noteToggleBtn.getAttribute('aria-expanded')).toBe('false');

      // Pause m-2 then switch to m-3 without paused field: isPaused resets cleanly to false.
      pushUpdate({
        meetingId: 'm-2',
        title: 'Họp tuần 2',
        elapsedMs: 2_000,
        paused: true,
        warning: null,
      });
      expect(shellEl.classList.contains('is-paused')).toBe(true);
      pushUpdate({
        meetingId: 'm-3',
        title: 'Họp tuần 3',
        elapsedMs: 500,
        warning: null,
      });
      expect(shellEl.classList.contains('is-paused')).toBe(false);
    } finally {
      g.window = prevWindow;
      g.document = prevDocument;
    }
  });

  it('prevents Stop-vs-Pause/Detach resolution races and enforces single-flight lock on macSettingsBtn (#10189)', async () => {
    const makeRaceEl = (id: string) => {
      const listeners = new Map<string, Array<(ev: { key?: string; preventDefault(): void }) => void>>();
      const classes = new Set<string>();
      const attrs = new Map<string, string>();
      return {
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
        addEventListener(type: string, cb: (ev: { key?: string; preventDefault(): void }) => void) {
          const list = listeners.get(type) ?? [];
          list.push(cb);
          listeners.set(type, list);
        },
        dispatch(type: string, key?: string) {
          for (const cb of listeners.get(type) ?? []) cb({ ...(key !== undefined ? { key } : {}), preventDefault() {} });
        },
      };
    };

    const byId = new Map(
      [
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
      ].map((id) => [id, makeRaceEl(id)]),
    );
    byId.get('pill-paused-badge')!.classList.add('hidden');

    let pushUpdate: (state: PillViewPayload) => void = () => {};
    let resolvePause!: (res: { ok: boolean }) => void;
    let resolveDetach!: (res: { ok: boolean }) => void;
    let rejectStop!: (err: Error) => void;
    let macSettingsCalls = 0;
    const macSettingsResolvers: Array<() => void> = [];
    const flush = () => new Promise((resolve) => setTimeout(resolve, 10));

    const g = globalThis as Record<string, unknown>;
    const prevWindow = g.window;
    const prevDocument = g.document;
    try {
      g.document = { getElementById: (id: string) => byId.get(id) ?? null };
      g.window = {
        ludyDesktopBridge: {
          pillInit: async (): Promise<PillViewPayload> => ({
            meetingId: 'm-race-1',
            title: 'Họp chống race',
            elapsedMs: 20_000,
            paused: false,
            warning: 'Thiếu quyền âm thanh',
            macAudioSettingsAvailable: true,
            eventTitle: 'Weekly Sync',
            eventDetached: false,
          }),
          pillPause: () =>
            new Promise<{ ok: boolean }>((resolve) => {
              resolvePause = resolve;
            }),
          pillDetachEvent: () =>
            new Promise<{ ok: boolean }>((resolve) => {
              resolveDetach = resolve;
            }),
          pillStop: () =>
            new Promise<void>((_resolve, reject) => {
              rejectStop = reject;
            }),
          openMacAudioSettings: () => {
            macSettingsCalls += 1;
            return new Promise<void>((resolve) => {
              macSettingsResolvers.push(resolve);
            });
          },
          onPillUpdate: (cb: (state: PillViewPayload) => void) => {
            pushUpdate = cb;
            return () => undefined;
          },
        },
      };

      bootPillUi();
      await flush();

      const shellEl = byId.get('pill-shell')!;
      const pauseBtn = byId.get('pill-pause')!;
      const stopBtn = byId.get('pill-stop')!;
      const eventRow = byId.get('pill-event')!;
      const eventTitleEl = byId.get('pill-event-title')!;
      const detachBtn = byId.get('pill-detach')!;
      const detachStatus = byId.get('pill-detach-status')!;
      const macSettingsBtn = byId.get('pill-mac-settings')!;

      // 1. macSettingsBtn single-flight lock blocks rapid duplicate clicks until settled.
      macSettingsBtn.dispatch('click');
      expect(macSettingsBtn.disabled).toBe(true);
      macSettingsBtn.dispatch('click');
      macSettingsBtn.dispatch('click');
      expect(macSettingsCalls).toBe(1);

      macSettingsResolvers[0]!();
      await flush();
      expect(macSettingsBtn.disabled).toBe(false);

      // Meeting switch resets openingMacSettings and ignores late settlement from prior meeting.
      macSettingsBtn.dispatch('click');
      expect(macSettingsBtn.disabled).toBe(true);
      expect(macSettingsCalls).toBe(2);
      pushUpdate({
        meetingId: 'm-race-2',
        title: 'Họp chống race 2',
        elapsedMs: 1_000,
        paused: false,
        warning: 'Thiếu quyền âm thanh',
        macAudioSettingsAvailable: true,
        eventTitle: 'Weekly Sync 2',
        eventDetached: false,
      });
      expect(macSettingsBtn.disabled).toBe(false);
      macSettingsBtn.dispatch('click');
      expect(macSettingsBtn.disabled).toBe(true);
      expect(macSettingsCalls).toBe(3);
      macSettingsResolvers[1]!();
      await flush();
      expect(macSettingsBtn.disabled).toBe(true);
      macSettingsResolvers[2]!();
      await flush();
      expect(macSettingsBtn.disabled).toBe(false);

      // 2. Start Pause and Detach, then click Stop before either settles.
      pauseBtn.dispatch('click');
      detachBtn.dispatch('click');
      stopBtn.dispatch('click');
      expect(stopBtn.disabled).toBe(true);
      expect(pauseBtn.disabled).toBe(true);
      expect(detachBtn.disabled).toBe(true);
      expect(macSettingsBtn.disabled).toBe(true);

      // Late Pause and Detach resolutions must NOT flip isPaused or mutate eventRow/detachStatus while stopping.
      resolvePause({ ok: true });
      resolveDetach({ ok: true });
      await flush();
      expect(shellEl.classList.contains('is-paused')).toBe(false);
      expect(pauseBtn.getAttribute('aria-pressed')).toBe('false');
      expect(pauseBtn.disabled).toBe(true);
      expect(eventRow.classList.contains('detached')).toBe(false);
      expect(eventTitleEl.textContent).toBe('Weekly Sync 2');
      expect(detachBtn.classList.contains('hidden')).toBe(false);
      expect(detachStatus.textContent).toBe('');
      expect(detachBtn.disabled).toBe(true);

      // If Stop subsequently fails, both Pause and Detach flags were reset so controls recover cleanly.
      rejectStop(new Error('stop failed'));
      await flush();
      expect(stopBtn.disabled).toBe(false);
      expect(pauseBtn.disabled).toBe(false);
      expect(pauseBtn.textContent).toBe(PILL_PAUSE_LABEL);
      expect(detachBtn.disabled).toBe(false);
      expect(detachBtn.textContent).toBe(PILL_DETACH_LABEL);
      expect(macSettingsBtn.disabled).toBe(false);
    } finally {
      g.window = prevWindow;
      g.document = prevDocument;
    }
  });

  it('ignores key-repeat Enter and rejects control/bidi-only quick notes while stripping control/bidi before submit (#10189)', async () => {
    interface RepeatKeyEvent {
      key?: string;
      repeat?: boolean;
      isComposing?: boolean;
      keyCode?: number;
      preventDefault(): void;
    }
    const makeKeyEl = (id: string) => {
      const listeners = new Map<string, Array<(ev: RepeatKeyEvent) => void>>();
      const classes = new Set<string>();
      const attrs = new Map<string, string>();
      return {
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
        getAttribute: (k: string) => attrs.get(k) ?? null,
        focus: () => undefined,
        addEventListener(type: string, cb: (ev: RepeatKeyEvent) => void) {
          const list = listeners.get(type) ?? [];
          list.push(cb);
          listeners.set(type, list);
        },
        dispatch(type: string, init: Partial<RepeatKeyEvent> = {}) {
          let prevented = false;
          const ev: RepeatKeyEvent = {
            ...init,
            preventDefault() {
              prevented = true;
            },
          };
          for (const cb of listeners.get(type) ?? []) cb(ev);
          return prevented;
        },
      };
    };

    const byId = new Map(
      [
        'pill-title',
        'pill-clock',
        'pill-warning',
        'pill-stop',
        'pill-event',
        'pill-event-title',
        'pill-detach',
        'pill-detach-status',
        'pill-note-toggle',
        'pill-notes-count',
        'pill-note-bar',
        'pill-note-timestamp',
        'pill-note-input',
        'pill-note-save',
        'pill-note-status',
      ].map((id) => [id, makeKeyEl(id)]),
    );
    byId.get('pill-note-bar')!.classList.add('hidden');

    const submitted: Array<{ text: string; elapsedSeconds?: number }> = [];
    const flush = () => new Promise((resolve) => setTimeout(resolve, 10));

    const g = globalThis as Record<string, unknown>;
    const prevWindow = g.window;
    const prevDocument = g.document;
    try {
      g.document = { getElementById: (id: string) => byId.get(id) ?? null };
      g.window = {
        ludyDesktopBridge: {
          pillInit: async (): Promise<PillViewPayload> => ({
            meetingId: 'm-key-repeat',
            title: 'Họp ghi chú nhanh',
            elapsedMs: 30_000,
            warning: null,
          }),
          pillStop: async () => undefined,
          pillDetachEvent: async () => ({ ok: true }),
          pillQuickNote: async (text: string, elapsedSeconds?: number) => {
            submitted.push({ text, ...(elapsedSeconds !== undefined ? { elapsedSeconds } : {}) });
            return { ok: true, notesCount: submitted.length, statusText: '\u202EĐã lưu\u0007' };
          },
          pillSetExpanded: async (expanded: boolean) => ({ ok: true, expanded }),
          onPillUpdate: () => () => undefined,
        },
      };

      bootPillUi();
      await flush();

      const input = byId.get('pill-note-input')!;
      const noteStatus = byId.get('pill-note-status')!;

      byId.get('pill-note-toggle')!.dispatch('click');

      // Key-repeat Enter is ignored without submitting.
      input.value = 'Ghi chú giữ phím Enter';
      expect(input.dispatch('keydown', { key: 'Enter', repeat: true })).toBe(true);
      await flush();
      expect(submitted).toEqual([]);

      // Control/bidi-only input is rejected without calling bridge.pillQuickNote.
      input.value = ' \u0000\u0007\u001f\u007f\u202A\u202E\u2066\u2069\u200E\u200F\u061C ';
      input.dispatch('keydown', { key: 'Enter', repeat: false });
      byId.get('pill-note-save')!.dispatch('click');
      await flush();
      expect(submitted).toEqual([]);

      // Non-repeat Enter strips control/bidi characters before trimming and submits clean text.
      input.value = '  \u202EChốt\u0007 hợp đồng\u2066 Q4\u007f  ';
      input.dispatch('keydown', { key: 'Enter', repeat: false });
      await flush();
      expect(submitted).toEqual([{ text: 'Chốt hợp đồng Q4', elapsedSeconds: 30 }]);
      expect(input.value).toBe('');
      expect(noteStatus.textContent).toBe('Đã lưu');
    } finally {
      g.window = prevWindow;
      g.document = prevDocument;
    }
  });

  it('hardens sanitizePillText, Vietnamese NFD quick-tags, fail-closed audio health, clock bounds, and frozen PILL_QUICK_TAGS (#10665)', () => {
    // 1. Deep-frozen PILL_QUICK_TAGS.
    expect(Object.isFrozen(PILL_QUICK_TAGS)).toBe(true);
    for (const tag of PILL_QUICK_TAGS) {
      expect(Object.isFrozen(tag)).toBe(true);
    }
    expect(() => {
      (PILL_QUICK_TAGS as PillQuickTag[]).push({
        id: 'decision',
        elementId: 'x',
        label: 'x',
        prefix: '[x] ',
        shortcut: 'Alt+1',
        digit: '1',
        code: 'Digit1',
      });
    }).toThrow(TypeError);
    expect(() => {
      (PILL_QUICK_TAGS[0] as { label: string }).label = 'Mutated';
    }).toThrow(TypeError);

    // 2. sanitizePillText: non-string, line separators -> spaces, invisible/tag/lone-surrogate stripping, NFC.
    expect(sanitizePillText(undefined)).toBe('');
    expect(sanitizePillText({})).toBe('');
    expect(sanitizePillText(['a'])).toBe('');
    expect(sanitizePillText('Chốt\r\ngiá\t15tr\u2028hôm\u2029nay')).toBe('Chốt giá 15tr hôm nay');
    expect(sanitizePillText('  Họp\n\n  tuần\t\t3  ')).toBe('Họp tuần 3');
    expect(
      sanitizePillText(
        ' \u200B\u200C\u200D\u2060\uFEFF\u00AD\u034F\u115F\u1160\u180E\u2800\u3164\uFFA0\u{E0001}\u{E0061}\uDC01\uD800 ',
      ),
    ).toBe('');
    expect(sanitizePillText('Họp\uD800 chốt\uDC00 giá\u{E0061}\u200B 🎯')).toBe('Họp chốt giá 🎯');
    expect(sanitizePillText('\uDC00\uD800')).toBe('');
    const nfdTitle = 'Họp quyết định kế hoạch'.normalize('NFD');
    expect(sanitizePillText(nfdTitle)).toBe('Họp quyết định kế hoạch');

    // 3. Vietnamese NFD + invisible quick-tag detection & non-stacking prefix replacement.
    const nfdDecision = '[Quyết định] Chốt giá 15tr'.normalize('NFD');
    const nfdAction = '[Việc cần làm] Gửi báo giá'.normalize('NFD');
    const nfdQuestion = '[Câu hỏi] Khi nào giao?'.normalize('NFD');
    expect(detectPillQuickTagId(nfdDecision)).toBe('decision');
    expect(detectPillQuickTagId(nfdAction)).toBe('action');
    expect(detectPillQuickTagId(nfdQuestion)).toBe('question');
    expect(detectPillQuickTagId(`\u200B\u202E${nfdDecision}`)).toBe('decision');
    expect(detectPillQuickTagId(null as unknown as string)).toBeNull();
    expect(detectPillQuickTagId(42 as unknown as string)).toBeNull();

    expect(applyPillQuickTagPrefix(nfdDecision, '[Việc cần làm] ')).toBe('[Việc cần làm] Chốt giá 15tr');
    expect(applyPillQuickTagPrefix(nfdDecision, '[Quyết định] ')).toBe('[Quyết định] Chốt giá 15tr');
    expect(applyPillQuickTagPrefix(`\u200B\u202E  ${nfdAction}`, '[Câu hỏi] ')).toBe('[Câu hỏi] Gửi báo giá');
    expect(applyPillQuickTagPrefix(null as unknown as string, '[Quyết định] ')).toBe('[Quyết định] ');
    expect(applyPillQuickTagPrefix('Chốt giá', null as unknown as string)).toBe('Chốt giá');

    // 4. Fail-closed formatPillAudioHealth.
    for (const badHealth of [
      null,
      undefined,
      'active',
      123,
      true,
      [],
      {},
      { app: 'unknown', mic: 'bogus' },
      { app: undefined, mic: null },
    ]) {
      for (const paused of [false, true]) {
        expect(formatPillAudioHealth(badHealth as unknown as PillAudioHealth, paused)).toEqual({
          visible: false,
          app: { visible: false, state: 'off', text: '', ariaLabel: '' },
          mic: { visible: false, state: 'off', text: '', ariaLabel: '' },
          containerAriaLabel: 'Trạng thái âm thanh trực tiếp',
        });
      }
    }
    expect(
      formatPillAudioHealth({ app: 'active', mic: 'unknown' as unknown as PillAudioHealth['mic'] }, false),
    ).toEqual({
      visible: true,
      app: { visible: true, state: 'active', text: 'Ứng dụng: Đang thu', ariaLabel: 'Âm thanh ứng dụng: Đang thu' },
      mic: { visible: false, state: 'off', text: '', ariaLabel: '' },
      containerAriaLabel: 'Trạng thái âm thanh: Ứng dụng: Đang thu',
    });

    // 5. Elapsed / frozen timestamp overflow bounds.
    expect(formatPillClock(359_999_000)).toBe('99:59:59');
    expect(formatPillClock(360_000_000)).toBe('99:59:59');
    expect(formatPillClock(Number.MAX_VALUE)).toBe('99:59:59');
    expect(formatPillClock(1e308)).toBe('99:59:59');
    expect(formatPillFrozenTimestamp(359_999)).toBe('[99:59:59]');
    expect(formatPillFrozenTimestamp(360_000)).toBe('[99:59:59]');
    expect(formatPillFrozenTimestamp(Number.MAX_VALUE)).toBe('[99:59:59]');
    expect(formatPillFrozenTimestamp(1e306)).toBe('[99:59:59]');
    expect(formatPillFrozenTimestamp(Number.POSITIVE_INFINITY)).toBe('[00:00]');
    expect(formatPillFrozenTimestamp(Number.NEGATIVE_INFINITY)).toBe('[00:00]');
    expect(formatPillFrozenTimestamp('65' as unknown as number)).toBe('[00:00]');
  });

  it('normalizes meetingId transitions, clamps huge elapsedMs in DOM, rejects invisible notes, and detaches all DOM listeners idempotently on dispose() (#10665)', async () => {
    interface TrackedEvent {
      key?: string;
      repeat?: boolean;
      isComposing?: boolean;
      keyCode?: number;
      preventDefault(): void;
    }
    const makeTrackedEl = (id: string) => {
      const listeners = new Map<string, Set<(ev: TrackedEvent) => void>>();
      const classes = new Set<string>();
      const attrs = new Map<string, string>();
      let addedCount = 0;
      let removedCount = 0;
      return {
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
        focus: () => undefined,
        setSelectionRange: () => undefined,
        addEventListener(type: string, cb: (ev: TrackedEvent) => void) {
          const set = listeners.get(type) ?? new Set<(ev: TrackedEvent) => void>();
          set.add(cb);
          listeners.set(type, set);
          addedCount += 1;
        },
        removeEventListener(type: string, cb: (ev: TrackedEvent) => void) {
          if (listeners.get(type)?.delete(cb)) {
            removedCount += 1;
          }
        },
        listenerCount() {
          let total = 0;
          for (const set of listeners.values()) total += set.size;
          return total;
        },
        counts: () => ({ addedCount, removedCount }),
        dispatch(type: string, init: Partial<TrackedEvent> = {}) {
          for (const cb of Array.from(listeners.get(type) ?? [])) {
            cb({ ...init, preventDefault() {} });
          }
        },
      };
    };

    const allIds = [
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
      'pill-audio-health',
      'pill-health-app',
      'pill-health-mic',
      'pill-tag-decision',
      'pill-tag-action',
      'pill-tag-question',
    ];
    const interactiveIds = [
      'pill-bookmark',
      'pill-note-toggle',
      'pill-note-input',
      'pill-note-save',
      'pill-tag-decision',
      'pill-tag-action',
      'pill-tag-question',
      'pill-pause',
      'pill-stop',
      'pill-detach',
      'pill-mac-settings',
    ];
    const byId = new Map(allIds.map((id) => [id, makeTrackedEl(id)]));
    byId.get('pill-note-bar')!.classList.add('hidden');
    byId.get('pill-audio-health')!.classList.add('hidden');

    const winListeners = new Map<string, Set<() => void>>();
    let pushUpdate: (state: PillViewPayload) => void = () => {};
    const actionCounts = {
      stop: 0,
      pause: 0,
      resume: 0,
      detach: 0,
      bookmark: 0,
      quickNote: 0,
      expand: 0,
      macSettings: 0,
    };
    const submittedNotes: Array<{ text: string; elapsedSeconds?: number }> = [];
    const flush = () => new Promise((resolve) => setTimeout(resolve, 10));

    const g = globalThis as Record<string, unknown>;
    const prevWindow = g.window;
    const prevDocument = g.document;
    try {
      g.document = { getElementById: (id: string) => byId.get(id) ?? null };
      g.window = {
        addEventListener: (type: string, cb: () => void) => {
          const set = winListeners.get(type) ?? new Set<() => void>();
          set.add(cb);
          winListeners.set(type, set);
        },
        removeEventListener: (type: string, cb: () => void) => {
          winListeners.get(type)?.delete(cb);
        },
        ludyDesktopBridge: {
          pillInit: async (): Promise<PillViewPayload> => ({
            meetingId: 'm-norm',
            title: 'Họp chuẩn hóa',
            elapsedMs: 40_000,
            paused: true,
            warning: 'Cảnh báo',
            macAudioSettingsAvailable: true,
            eventTitle: 'Weekly Sync',
            eventDetached: false,
            audioHealth: { app: 'unknown' as unknown as PillAudioHealth['app'], mic: 'bogus' as unknown as PillAudioHealth['mic'] },
          }),
          pillStop: async () => {
            actionCounts.stop += 1;
          },
          pillPause: async () => {
            actionCounts.pause += 1;
            return { ok: true };
          },
          pillResume: async () => {
            actionCounts.resume += 1;
            return { ok: true };
          },
          pillDetachEvent: async () => {
            actionCounts.detach += 1;
            return { ok: true };
          },
          pillBookmark: async () => {
            actionCounts.bookmark += 1;
            return { ok: true };
          },
          pillQuickNote: async (text: string, elapsedSeconds?: number) => {
            actionCounts.quickNote += 1;
            submittedNotes.push({ text, ...(elapsedSeconds !== undefined ? { elapsedSeconds } : {}) });
            return { ok: true, notesCount: submittedNotes.length };
          },
          pillSetExpanded: async (expanded: boolean) => {
            actionCounts.expand += 1;
            return { ok: true, expanded };
          },
          openMacAudioSettings: async () => {
            actionCounts.macSettings += 1;
          },
          onPillUpdate: (cb: (state: PillViewPayload) => void) => {
            pushUpdate = cb;
            return () => undefined;
          },
          onPillFocusNote: () => () => undefined,
        },
      };

      bootPillUi();
      await flush();

      const input = byId.get('pill-note-input')!;
      const tsBadge = byId.get('pill-note-timestamp')!;
      const clockEl = byId.get('pill-clock')!;
      const shellEl = byId.get('pill-shell')!;
      const audioHealthEl = byId.get('pill-audio-health')!;
      const decisionChip = byId.get('pill-tag-decision')!;
      const actionChip = byId.get('pill-tag-action')!;

      // Unknown audioHealth failed closed so the health row stays hidden.
      expect(audioHealthEl.classList.contains('hidden')).toBe(true);

      // Expand composer, compose NFD draft, verify aria-pressed and 1-click non-stacking marker dispatch.
      byId.get('pill-note-toggle')!.dispatch('click');
      input.value = '[Quyết định] Chốt hạn'.normalize('NFD');
      input.dispatch('input');
      expect(decisionChip.getAttribute('aria-pressed')).toBe('true');
      actionChip.dispatch('click');
      await flush();
      expect(submittedNotes).toEqual([{ text: '[Việc cần làm] Chốt hạn', elapsedSeconds: 40 }]);
      expect(input.value).toBe('');
      submittedNotes.length = 0;

      // Compose a new draft at 00:40 and verify whitespace/invisible-wrapped same meetingId does NOT reset draft or pause state.
      input.value = '[Việc cần làm] Chốt hạn';
      input.dispatch('input');
      expect(actionChip.getAttribute('aria-pressed')).toBe('true');

      // Whitespace/invisible-wrapped same meetingId or blank meetingId must NOT reset draft or pause state.
      pushUpdate({
        meetingId: '  m-norm\u200B  ',
        title: 'Họp chuẩn hóa',
        elapsedMs: 50_000,
        paused: true,
        warning: null,
        notesExpanded: true,
      });
      pushUpdate({
        meetingId: '  \u200B\uFEFF  ',
        title: 'Họp chuẩn hóa',
        elapsedMs: 55_000,
        paused: true,
        warning: null,
        notesExpanded: true,
      });
      expect(input.value).toBe('[Việc cần làm] Chốt hạn');
      expect(tsBadge.textContent).toBe('[00:40]');
      expect(shellEl.classList.contains('is-paused')).toBe(true);

      // Real meetingId switch (even with surrounding whitespace) resets once; canonical ID does not reset again.
      pushUpdate({
        meetingId: '  m-next  ',
        title: 'Cuộc họp mới',
        elapsedMs: Number.MAX_VALUE,
        paused: false,
        warning: null,
        notesExpanded: true,
      });
      expect(input.value).toBe('');
      expect(shellEl.classList.contains('is-paused')).toBe(false);
      expect(clockEl.textContent).toBe('99:59:59');
      expect(tsBadge.textContent).toBe('[99:59:59]');

      input.value = 'Giữ nguyên draft';
      pushUpdate({
        meetingId: 'm-next',
        title: 'Cuộc họp mới',
        elapsedMs: Number.MAX_VALUE,
        paused: false,
        warning: null,
        notesExpanded: true,
      });
      expect(input.value).toBe('Giữ nguyên draft');

      // Invisible-only quick note is rejected without calling bridge.pillQuickNote.
      input.value = '\u200B\uFEFF\u{E0061}\uD800\u3164\u2800';
      input.dispatch('keydown', { key: 'Enter', repeat: false });
      await flush();
      expect(submittedNotes).toEqual([]);

      // Submitting a note at clamped huge elapsedMs sends clamped 359_999 seconds and clean NFC text.
      input.value = 'Ghi chú\nđầu tiên'.normalize('NFD');
      input.dispatch('keydown', { key: 'Enter', repeat: false });
      await flush();
      expect(submittedNotes).toEqual([{ text: 'Ghi chú đầu tiên', elapsedSeconds: 359_999 }]);

      // Verify every interactive element currently has at least one attached DOM listener.
      for (const id of interactiveIds) {
        expect(byId.get(id)!.listenerCount()).toBeGreaterThan(0);
      }

      // Trigger dispose() twice via pagehide + beforeunload -> all DOM listeners detached idempotently.
      const pagehideCbs = Array.from(winListeners.get('pagehide') ?? []);
      const beforeunloadCbs = Array.from(winListeners.get('beforeunload') ?? []);
      for (const cb of pagehideCbs) cb();
      for (const cb of beforeunloadCbs) cb();

      for (const id of interactiveIds) {
        const el = byId.get(id)!;
        expect(el.listenerCount()).toBe(0);
        expect(el.counts().removedCount).toBe(el.counts().addedCount);
      }

      // Post-dispose events on every interactive element trigger zero bridge actions.
      const beforeDisposeActions = { ...actionCounts };
      byId.get('pill-bookmark')!.dispatch('click');
      byId.get('pill-note-toggle')!.dispatch('click');
      input.value = 'Sau khi dispose';
      input.dispatch('input');
      input.dispatch('keydown', { key: 'Enter' });
      byId.get('pill-note-save')!.dispatch('click');
      decisionChip.dispatch('click');
      decisionChip.dispatch('keydown', { key: 'Escape' });
      actionChip.dispatch('click');
      byId.get('pill-tag-question')!.dispatch('click');
      byId.get('pill-pause')!.dispatch('click');
      byId.get('pill-stop')!.dispatch('click');
      byId.get('pill-detach')!.dispatch('click');
      byId.get('pill-mac-settings')!.dispatch('click');
      await flush();

      expect(actionCounts).toEqual(beforeDisposeActions);
    } finally {
      g.window = prevWindow;
      g.document = prevDocument;
    }
  });
});
