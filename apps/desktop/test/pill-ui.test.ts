// SPDX-License-Identifier: AGPL-3.0-only
// DOM and style tests for the always-visible recording pill (draggable bar, loading/error recovery, dark-mode focus contrast).
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  PILL_DETACHED_TEXT,
  PILL_DETACH_FAILED_TEXT,
  PILL_DETACHING_LABEL,
  PILL_DETACH_LABEL,
  PILL_STOPPING_LABEL,
  PILL_STOP_LABEL,
  bootPillUi,
  formatPillClock,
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
});
