// SPDX-License-Identifier: AGPL-3.0-only
// Wave 17C Slice 1 (#8349, #8339): Pomodoro / Focus Timer pure state transitions, wall-clock
// elapsed calculation, per-org localStorage persistence, and MyWorkFocusBar / Overlay SSR checks.
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it } from 'vitest';
import { DEFAULT_TIME_ZONE } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import {
  FOCUS_CUSTOM_MAX_MINUTES,
  FOCUS_CUSTOM_MIN_MINUTES,
  LONG_BREAK_SECONDS,
  SHORT_BREAK_SECONDS,
  advanceFocusPhase,
  clearFocusSession,
  computeRemainingSeconds,
  createFocusSession,
  formatFocusCountdown,
  pauseFocusSession,
  readFocusSession,
  resumeFocusSession,
  writeFocusSession,
  type MyWorkFocusSession,
} from '../src/lib/my-work-focus-timer.ts';
import {
  MyWorkFocusBar,
  MyWorkFocusOverlayBody,
} from '../src/components/my-work/my-work-focus-bar.tsx';

function renderWithIntl(locale: 'vi' | 'en', node: ReactNode): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} timeZone={DEFAULT_TIME_ZONE} messages={catalog(locale)}>
      {node}
    </IntlProvider>,
  );
}

function createMemoryStorage() {
  const map = new Map<string, string>();
  return {
    map,
    getItem(key: string): string | null {
      return map.get(key) ?? null;
    },
    setItem(key: string, value: string): void {
      map.set(key, value);
    },
    removeItem(key: string): void {
      map.delete(key);
    },
  };
}

describe('my-work-focus-timer pure helpers', () => {
  it('creates focus sessions with clamping and project-time gating', () => {
    const todoSession = createFocusSession({
      targetKind: 'todo',
      targetId: 'todo-1',
      projectId: 'proj-ignored',
      title: 'Gửi báo giá khách A',
      nowMs: 1_000_000,
      syncProjectTime: true,
    });
    expect(todoSession.mode).toBe('focus');
    expect(todoSession.durationSeconds).toBe(1500);
    expect(todoSession.remainingSeconds).toBe(1500);
    expect(todoSession.running).toBe(true);
    expect(todoSession.startedAtMs).toBe(1_000_000);
    expect(todoSession.projectId).toBeNull();
    expect(todoSession.syncProjectTime).toBe(false);
    expect(todoSession.activeTimeEntryId).toBeNull();

    const taskSession = createFocusSession({
      targetKind: 'task',
      targetId: 'task-9',
      projectId: 'proj-1',
      title: 'Chốt thiết kế giao diện',
      durationSeconds: 3000,
      nowMs: 2_000_000,
      syncProjectTime: true,
    });
    expect(taskSession.projectId).toBe('proj-1');
    expect(taskSession.syncProjectTime).toBe(true);
    expect(taskSession.durationSeconds).toBe(3000);

    const tooShort = createFocusSession({
      targetKind: 'todo',
      targetId: 'todo-short',
      title: 'Short',
      durationSeconds: 30,
      autoStart: false,
    });
    expect(tooShort.durationSeconds).toBe(FOCUS_CUSTOM_MIN_MINUTES * 60);
    expect(tooShort.running).toBe(false);
    expect(tooShort.startedAtMs).toBeNull();

    const tooLong = createFocusSession({
      targetKind: 'todo',
      targetId: 'todo-long',
      title: 'Long',
      durationSeconds: 99_999,
      autoStart: false,
    });
    expect(tooLong.durationSeconds).toBe(FOCUS_CUSTOM_MAX_MINUTES * 60);
  });

  it('computes accurate wall-clock remaining seconds across tab switches and pause/resume', () => {
    const startMs = 1_700_000_000_000;
    const session = createFocusSession({
      targetKind: 'todo',
      targetId: 'todo-clock',
      title: 'Đối soát công nợ',
      durationSeconds: 1500,
      nowMs: startMs,
    });

    // 5 minutes + 12.9 seconds elapsed -> 1500 - 312 = 1188s
    expect(computeRemainingSeconds(session, startMs + 312_900)).toBe(1188);
    // Clock skew backwards does not exceed duration
    expect(computeRemainingSeconds(session, startMs - 5_000)).toBe(1500);
    // Past duration clamps at 0
    expect(computeRemainingSeconds(session, startMs + 2_000_000)).toBe(0);

    const paused = pauseFocusSession(session, startMs + 600_000);
    expect(paused.running).toBe(false);
    expect(paused.startedAtMs).toBeNull();
    expect(paused.remainingSeconds).toBe(900);
    // Remaining does not tick while paused
    expect(computeRemainingSeconds(paused, startMs + 1_200_000)).toBe(900);

    const resumed = resumeFocusSession(paused, startMs + 1_200_000);
    expect(resumed.running).toBe(true);
    expect(resumed.startedAtMs).toBe(startMs + 1_200_000);
    expect(resumed.remainingSeconds).toBe(900);
    expect(computeRemainingSeconds(resumed, startMs + 1_260_000)).toBe(840);

    // Resuming a depleted session preserves 0 remaining so phase completion runs cleanly
    const depleted = pauseFocusSession(session, startMs + 2_000_000);
    expect(depleted.remainingSeconds).toBe(0);
    const resumedDepleted = resumeFocusSession(depleted, startMs + 2_001_000);
    expect(resumedDepleted.remainingSeconds).toBe(0);
    expect(resumedDepleted.running).toBe(true);
    expect(resumedDepleted.startedAtMs).toBe(startMs + 2_001_000);
    expect(computeRemainingSeconds(resumedDepleted, startMs + 2_001_000)).toBe(0);
  });

  it('formats countdown cleanly in MM:SS', () => {
    expect(formatFocusCountdown(1500)).toBe('25:00');
    expect(formatFocusCountdown(309)).toBe('05:09');
    expect(formatFocusCountdown(0)).toBe('00:00');
    expect(formatFocusCountdown(7200)).toBe('120:00');
    expect(formatFocusCountdown(-12)).toBe('00:00');
    expect(formatFocusCountdown(Number.NaN)).toBe('00:00');
  });

  it('advances phases through short break, long break every 4th pomodoro, and skip without inflating count', () => {
    const base = createFocusSession({
      targetKind: 'todo',
      targetId: 'todo-phase',
      title: 'Hoàn thiện báo cáo tháng',
      durationSeconds: 3000,
      nowMs: 1000,
    });

    // Skip to break without completing does not increment completedPomodoros
    const skipped = advanceFocusPhase(base, { completed: false, nowMs: 2000 });
    expect(skipped.mode).toBe('short_break');
    expect(skipped.durationSeconds).toBe(SHORT_BREAK_SECONDS);
    expect(skipped.completedPomodoros).toBe(0);
    expect(skipped.running).toBe(false);

    // Return to focus preserves custom 50m focus duration when provided
    const backToFocus = advanceFocusPhase(skipped, {
      completed: false,
      nowMs: 3000,
      focusDurationSeconds: 3000,
    });
    expect(backToFocus.mode).toBe('focus');
    expect(backToFocus.durationSeconds).toBe(3000);
    expect(backToFocus.remainingSeconds).toBe(3000);

    // Completing 1st, 2nd, 3rd focus -> short break; 4th -> long break
    const after1 = advanceFocusPhase(base, { completed: true });
    expect(after1.completedPomodoros).toBe(1);
    expect(after1.mode).toBe('short_break');
    expect(after1.durationSeconds).toBe(SHORT_BREAK_SECONDS);

    const fourthFocus: MyWorkFocusSession = { ...base, completedPomodoros: 3 };
    const after4 = advanceFocusPhase(fourthFocus, { completed: true, autoStart: true, nowMs: 5000 });
    expect(after4.completedPomodoros).toBe(4);
    expect(after4.mode).toBe('long_break');
    expect(after4.durationSeconds).toBe(LONG_BREAK_SECONDS);
    expect(after4.running).toBe(true);
    expect(after4.startedAtMs).toBe(5000);

    // Skipping focus #5 (completedPomodoros === 4, completed: false) enters short break, not duplicate long break
    const fifthFocus: MyWorkFocusSession = { ...base, completedPomodoros: 4 };
    const skippedFifth = advanceFocusPhase(fifthFocus, { completed: false });
    expect(skippedFifth.completedPomodoros).toBe(4);
    expect(skippedFifth.mode).toBe('short_break');
    expect(skippedFifth.durationSeconds).toBe(SHORT_BREAK_SECONDS);
  });

  it('persists, isolates per org slug, validates, and clears localStorage sessions', () => {
    const storage = createMemoryStorage();
    const session = createFocusSession({
      targetKind: 'task',
      targetId: 'task-42',
      projectId: 'proj-alpha',
      title: 'Kiểm tra tiến độ Sprint',
      durationSeconds: 1500,
      nowMs: 50_000,
      syncProjectTime: true,
    });
    const withEntry: MyWorkFocusSession = { ...session, activeTimeEntryId: 'entry-77' };

    writeFocusSession('acme', withEntry, storage);
    expect(storage.map.has('ludy:my-work:focus-session:acme')).toBe(true);
    expect(readFocusSession('other-org', storage)).toBeNull();

    const restored = readFocusSession('acme', storage);
    expect(restored).toEqual(withEntry);

    clearFocusSession('acme', storage);
    expect(readFocusSession('acme', storage)).toBeNull();

    // Corrupt payloads fail safely to null
    storage.setItem('ludy:my-work:focus-session:acme', '{not-json');
    expect(readFocusSession('acme', storage)).toBeNull();

    storage.setItem(
      'ludy:my-work:focus-session:acme',
      JSON.stringify({ ...withEntry, targetKind: 'unknown' }),
    );
    expect(readFocusSession('acme', storage)).toBeNull();

    // Running session without startedAtMs is coerced safely to paused
    storage.setItem(
      'ludy:my-work:focus-session:acme',
      JSON.stringify({ ...withEntry, running: true, startedAtMs: null }),
    );
    const coerced = readFocusSession('acme', storage);
    expect(coerced?.running).toBe(false);
    expect(coerced?.startedAtMs).toBeNull();
  });
});

describe('MyWorkFocusBar & MyWorkFocusOverlayBody SSR', () => {
  it('renders floating focus bar in focus mode and break mode (VI and EN)', () => {
    const focusSession = createFocusSession({
      targetKind: 'todo',
      targetId: 'todo-1',
      title: 'Soạn báo cáo tuần',
      durationSeconds: 1500,
      nowMs: 10_000,
      autoStart: true,
    });

    const barVi = renderWithIntl(
      'vi',
      <MyWorkFocusBar
        session={focusSession}
        remainingSeconds={1425}
        overlayOpen={false}
        onOverlayOpenChange={() => {}}
        onToggleRunning={() => {}}
        onReset={() => {}}
        onSkipPhase={() => {}}
        onSelectFocusMinutes={() => {}}
        onSelectBreakMode={() => {}}
        canCompleteTarget={true}
        onCompleteTarget={() => {}}
        onClose={() => {}}
      />,
    );
    expect(barVi).toContain('data-testid="my-work-focus-bar"');
    expect(barVi).toContain('data-testid="my-work-focus-countdown"');
    expect(barVi).toContain('23:45');
    expect(barVi).toContain('Tập trung');
    expect(barVi).toContain('Soạn báo cáo tuần');
    expect(barVi).toContain('data-testid="my-work-focus-toggle-btn"');
    expect(barVi).toContain('Tạm dừng');
    expect(barVi).toContain('data-testid="my-work-focus-expand-btn"');
    expect(barVi).toContain('data-testid="my-work-focus-complete-btn"');
    expect(barVi).toContain('data-testid="my-work-focus-close-btn"');
    expect(barVi).not.toContain('title=');

    const breakSession = advanceFocusPhase(focusSession, { completed: true });
    const breakEn = renderWithIntl(
      'en',
      <MyWorkFocusBar
        session={breakSession}
        remainingSeconds={SHORT_BREAK_SECONDS}
        overlayOpen={false}
        onOverlayOpenChange={() => {}}
        onToggleRunning={() => {}}
        onReset={() => {}}
        onSkipPhase={() => {}}
        onSelectFocusMinutes={() => {}}
        onSelectBreakMode={() => {}}
        canCompleteTarget={false}
        onClose={() => {}}
      />,
    );
    expect(breakEn).toContain('Short break');
    expect(breakEn).toContain('05:00');
    expect(breakEn).toContain('Resume');
    expect(breakEn).toContain('Back to focus');
    expect(breakEn).not.toContain('data-testid="my-work-focus-complete-btn"');
  });

  it('renders overlay presets, breaks, completed count, and project-time sync toggle only for project tasks', () => {
    const projectTaskSession: MyWorkFocusSession = {
      ...createFocusSession({
        targetKind: 'task',
        targetId: 'task-10',
        projectId: 'proj-99',
        title: 'Triển khai trang khách hàng',
        durationSeconds: 3000,
        nowMs: 10_000,
        syncProjectTime: true,
        completedPomodoros: 2,
      }),
      activeTimeEntryId: 'entry-5',
    };

    const overlayVi = renderWithIntl(
      'vi',
      <MyWorkFocusOverlayBody
        session={projectTaskSession}
        remainingSeconds={2700}
        onToggleRunning={() => {}}
        onReset={() => {}}
        onSkipPhase={() => {}}
        onSelectFocusMinutes={() => {}}
        onSelectBreakMode={() => {}}
        canCompleteTarget={true}
        onCompleteTarget={() => {}}
        canSyncProjectTime={true}
        onToggleSyncProjectTime={() => {}}
      />,
    );
    expect(overlayVi).toContain('data-testid="my-work-focus-overlay-countdown"');
    expect(overlayVi).toContain('45:00');
    expect(overlayVi).toContain('data-testid="my-work-focus-preset-25"');
    expect(overlayVi).toContain('data-testid="my-work-focus-preset-50"');
    expect(overlayVi).toContain('data-testid="my-work-focus-custom-minutes"');
    expect(overlayVi).toContain('data-testid="my-work-focus-short-break-btn"');
    expect(overlayVi).toContain('data-testid="my-work-focus-long-break-btn"');
    expect(overlayVi).toContain('data-testid="my-work-focus-completed-count"');
    expect(overlayVi).toContain('Số phiên đã xong: 2');
    expect(overlayVi).toContain('data-testid="my-work-focus-sync-time"');
    expect(overlayVi).toContain('Tự bấm giờ công Dự án');
    expect(overlayVi).toContain('data-testid="my-work-focus-sync-active"');
    expect(overlayVi).toContain('Đang ghi giờ công Dự án');
    expect(overlayVi).toContain('Mở việc');

    const personalTodoSession = createFocusSession({
      targetKind: 'todo',
      targetId: 'todo-personal',
      projectId: null,
      title: 'Review monthly bills',
      durationSeconds: 1500,
      nowMs: 10_000,
    });
    const overlayTodoEn = renderWithIntl(
      'en',
      <MyWorkFocusOverlayBody
        session={personalTodoSession}
        remainingSeconds={1500}
        onToggleRunning={() => {}}
        onReset={() => {}}
        onSkipPhase={() => {}}
        onSelectFocusMinutes={() => {}}
        onSelectBreakMode={() => {}}
        canCompleteTarget={true}
        onCompleteTarget={() => {}}
        canSyncProjectTime={true}
        onToggleSyncProjectTime={() => {}}
      />,
    );
    expect(overlayTodoEn).toContain('25:00');
    expect(overlayTodoEn).toContain('Completed sessions: 0');
    expect(overlayTodoEn).toContain('Complete');
    expect(overlayTodoEn).not.toContain('data-testid="my-work-focus-sync-time"');
  });
});
