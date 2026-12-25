// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for pure live moment marker helpers (#12745):
// catalog, Alt+1..5 shortcut matching (macOS e.code fallback, Windows Numpad guard, & IME guard),
// astral-safe sanitization/formatting, linear-time ReDoS-safe parser, category counts/filters,
// session append merging, and module-level scoped FIFO session manager.
import { describe, expect, it, vi } from 'vitest';
import { NOTES_APPEND_TEXT_MAX, type NotesAppended } from '@ludy/kernel-contract';
import {
  LIVE_MARKER_CATALOG,
  LIVE_MARKER_COPY,
  LIVE_MARKER_ELAPSED_MAX_SECONDS,
  LIVE_MARKER_IDS,
  appendLineToNotesBody,
  applyAppendedMarkerToDraft,
  boundTextToMaxUtf16AstralSafe,
  buildLiveMarkerScopeKey,
  clampMarkerElapsedSeconds,
  countLiveMomentMarkers,
  createLiveMarkerSessionManager,
  extractLiveMomentMarkers,
  filterLiveMomentMarkers,
  formatLiveMarkerAppendText,
  formatLiveMarkerNoteLine,
  formatMarkerClock,
  hasLiveMarkerErrorCode,
  matchLiveMarkerShortcut,
  maxLiveMarkerNoteLength,
  mergeDeferredMarkerLines,
  mergeNotesBodyWithSessionAppends,
  resolveLiveMarkerLocale,
  sanitizeLiveMarkerText,
  stripLoneSurrogates,
  type LiveMarkerAppendJob,
} from '../src/lib/meeting-live-markers.ts';

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeJob(overrides: Partial<LiveMarkerAppendJob> = {}): LiveMarkerAppendJob {
  return {
    slug: 'org-a',
    meetingId: 'm-1',
    cacheEpoch: 1,
    elapsedSeconds: 65,
    markerId: 'decision',
    markerLabel: 'Quyết định',
    timeLabel: '[01:05]',
    appendText: '[Quyết định]',
    ...overrides,
  };
}

describe('meeting-live-markers catalog & localization (#12745)', () => {
  it('defines the 5 canonical markers with Alt+1..5 shortcuts, VI/EN labels, zero em dashes, and zero coworker chat copy', () => {
    expect(LIVE_MARKER_IDS).toEqual(['decision', 'pricing', 'action', 'risk', 'question']);
    expect(LIVE_MARKER_CATALOG.map((m) => [m.id, m.shortcut, m.label.vi, m.label.en])).toEqual([
      ['decision', 'Alt+1', 'Quyết định', 'Decision'],
      ['pricing', 'Alt+2', 'Giá/Chốt', 'Pricing/Deal'],
      ['action', 'Alt+3', 'Việc cần làm', 'Action'],
      ['risk', 'Alt+4', 'Rủi ro', 'Risk'],
      ['question', 'Alt+5', 'Câu hỏi', 'Question'],
    ]);

    expect(resolveLiveMarkerLocale('en-US')).toBe('en');
    expect(resolveLiveMarkerLocale('en')).toBe('en');
    expect(resolveLiveMarkerLocale('vi-VN')).toBe('vi');
    expect(resolveLiveMarkerLocale(undefined)).toBe('vi');

    const serialized = JSON.stringify({
      catalog: LIVE_MARKER_CATALOG,
      vi: LIVE_MARKER_COPY.vi,
      en: LIVE_MARKER_COPY.en,
    });
    expect(serialized).not.toContain('\u2014');
    expect(serialized).not.toMatch(/Hỏi\s+(?:Ly|Uy|Dy|My|Ty|Vy)/i);
  });
});

describe('matchLiveMarkerShortcut (#12745)', () => {
  it('matches Alt+1..5 via e.key and falls back to e.code Digit1..5 for macOS Option-key symbols', () => {
    expect(matchLiveMarkerShortcut({ altKey: true, key: '1', code: 'Digit1' })).toBe('decision');
    expect(matchLiveMarkerShortcut({ altKey: true, key: '2', code: 'Digit2' })).toBe('pricing');
    expect(matchLiveMarkerShortcut({ altKey: true, key: '3', code: 'Digit3' })).toBe('action');
    expect(matchLiveMarkerShortcut({ altKey: true, key: '4', code: 'Digit4' })).toBe('risk');
    expect(matchLiveMarkerShortcut({ altKey: true, key: '5', code: 'Digit5' })).toBe('question');

    // macOS Option+1..5 emits symbols in e.key while e.code remains Digit1..Digit5.
    expect(matchLiveMarkerShortcut({ altKey: true, key: '¡', code: 'Digit1' })).toBe('decision');
    expect(matchLiveMarkerShortcut({ altKey: true, key: '™', code: 'Digit2' })).toBe('pricing');
    expect(matchLiveMarkerShortcut({ altKey: true, key: '£', code: 'Digit3' })).toBe('action');
    expect(matchLiveMarkerShortcut({ altKey: true, key: '¢', code: 'Digit4' })).toBe('risk');
    expect(matchLiveMarkerShortcut({ altKey: true, key: '∞', code: 'Digit5' })).toBe('question');
  });

  it('ignores Windows Numpad Alt-codes, non-Alt, extra modifiers, repeat events, IME composition, and out-of-range keys', () => {
    // Windows Alt+Numpad character entry (e.g. Alt+0225) must never trigger markers.
    expect(matchLiveMarkerShortcut({ altKey: true, key: '1', code: 'Numpad1' })).toBeNull();
    expect(matchLiveMarkerShortcut({ altKey: true, key: '2', code: 'Numpad2' })).toBeNull();
    expect(matchLiveMarkerShortcut({ altKey: true, key: '5', code: 'Numpad5' })).toBeNull();

    expect(matchLiveMarkerShortcut({ altKey: false, key: '1', code: 'Digit1' })).toBeNull();
    expect(matchLiveMarkerShortcut({ altKey: true, ctrlKey: true, key: '1', code: 'Digit1' })).toBeNull();
    expect(matchLiveMarkerShortcut({ altKey: true, metaKey: true, key: '2', code: 'Digit2' })).toBeNull();
    expect(matchLiveMarkerShortcut({ altKey: true, shiftKey: true, key: '3', code: 'Digit3' })).toBeNull();
    expect(matchLiveMarkerShortcut({ altKey: true, repeat: true, key: '1', code: 'Digit1' })).toBeNull();
    expect(matchLiveMarkerShortcut({ altKey: true, isComposing: true, key: '1', code: 'Digit1' })).toBeNull();
    expect(matchLiveMarkerShortcut({ altKey: true, nativeEvent: { isComposing: true }, key: '2', code: 'Digit2' })).toBeNull();
    expect(matchLiveMarkerShortcut({ altKey: true, keyCode: 229, key: '3', code: 'Digit3' })).toBeNull();
    expect(matchLiveMarkerShortcut({ altKey: true, key: '6', code: 'Digit6' })).toBeNull();
    expect(matchLiveMarkerShortcut(null)).toBeNull();
  });
});

describe('sanitization, clock formatting, and astral-safe NOTES_APPEND_TEXT_MAX bounding (#12745)', () => {
  it('strips control chars, bidi overrides, Unicode tag block chars, and lone surrogates while composing NFC', () => {
    const nfdVi = 'Chốt giá \u0065\u0302\u0301'.normalize('NFD');
    const hostile = `\u0000\u202E${nfdVi}\u{E0041}\u{E007F}\ud800\n\t\udfff  20tr\u200B`;
    const cleaned = sanitizeLiveMarkerText(hostile);
    expect(cleaned).toBe('Chốt giá ế 20tr');
    expect(stripLoneSurrogates('ok\ud800bad\udfff😀')).toBe('okbad😀');
  });

  it('bounds marker append text astral-safely to NOTES_APPEND_TEXT_MAX without splitting surrogate pairs', () => {
    expect(formatLiveMarkerAppendText('decision', 'vi')).toBe('[Quyết định]');
    expect(formatLiveMarkerAppendText('pricing', 'en', '  20% discount \n approved ')).toBe('[Pricing/Deal] 20% discount approved');

    // Fill with 2-unit astral emojis past NOTES_APPEND_TEXT_MAX (500 UTF-16 units).
    const emojiNote = '😀'.repeat(300);
    const formatted = formatLiveMarkerAppendText('decision', 'vi', emojiNote);
    expect(formatted.length).toBeLessThanOrEqual(NOTES_APPEND_TEXT_MAX);
    expect(stripLoneSurrogates(formatted)).toBe(formatted);
    expect(formatted.startsWith('[Quyết định] ')).toBe(true);

    const bounded = boundTextToMaxUtf16AstralSafe('😀😀😀', 5);
    expect(bounded).toBe('😀😀');
    expect(bounded.length).toBe(4);

    // maxLiveMarkerNoteLength leaves exact room for the longest localized prefix so typed notes are never cut silently.
    const maxVi = maxLiveMarkerNoteLength('vi');
    const maxEn = maxLiveMarkerNoteLength('en');
    expect(maxVi).toBe(NOTES_APPEND_TEXT_MAX - '[Việc cần làm] '.length);
    expect(maxEn).toBe(NOTES_APPEND_TEXT_MAX - '[Pricing/Deal] '.length);
    const fullNoteVi = 'a'.repeat(maxVi);
    for (const marker of LIVE_MARKER_CATALOG) {
      const result = formatLiveMarkerAppendText(marker.id, 'vi', fullNoteVi);
      expect(result.length).toBeLessThanOrEqual(NOTES_APPEND_TEXT_MAX);
      expect(result.endsWith(fullNoteVi)).toBe(true);
    }
  });

  it('clamps elapsed milliseconds and formats timestamps matching server meetings.notes.append', () => {
    expect(clampMarkerElapsedSeconds(-500)).toBe(0);
    expect(clampMarkerElapsedSeconds(Number.NaN)).toBe(0);
    expect(clampMarkerElapsedSeconds(65_900)).toBe(65);
    expect(clampMarkerElapsedSeconds((LIVE_MARKER_ELAPSED_MAX_SECONDS + 500) * 1000)).toBe(LIVE_MARKER_ELAPSED_MAX_SECONDS);

    expect(formatMarkerClock(0)).toBe('[00:00]');
    expect(formatMarkerClock(65)).toBe('[01:05]');
    expect(formatMarkerClock(3725)).toBe('[1:02:05]');
    expect(formatLiveMarkerNoteLine(65, '[Quyết định] Chốt gói Pro')).toBe('[01:05] [Quyết định] Chốt gói Pro');
    expect(appendLineToNotesBody('', '[00:05] [Risk]')).toBe('[00:05] [Risk]');
    expect(appendLineToNotesBody('Dòng 1', '[00:05] [Risk]')).toBe('Dòng 1\n[00:05] [Risk]');
  });
});

describe('extractLiveMomentMarkers, counting, filtering, and merge (#12745)', () => {
  it('parses canonical VI/EN tags, NFD Vietnamese tags, legacy Important/Quan trọng, and rejects invalid lines', () => {
    const nfdDecision = 'Quyết định'.normalize('NFD');
    const body = [
      `[00:15] [${nfdDecision}] Chọn gói 12 tháng`,
      '[01:05] [Pricing/Deal] Giảm 10% cho thanh toán năm',
      '[02:30] [Việc cần làm] Nam gửi hợp đồng trước thứ 6',
      '[05:00] [Risk] <img src=x onerror=alert(1)> phụ thuộc tích hợp ERP',
      '[1:02:05] [Câu hỏi] Có cần xuất hoá đơn tách không?',
      '[1:05:10] [Quan trọng] Khách chốt lịch đào tạo',
      '[1:06:00] [Important] Key sponsor joins next call',
      '[00:45] Ghi chú thường không gắn thẻ',
      '[00:60] [Decision] Invalid seconds',
      '[24:00:01] [Decision] Past 24h limit',
      '[01:10] [UnknownTag] Ignored',
    ].join('\n');

    const markers = extractLiveMomentMarkers(body);
    expect(markers).toHaveLength(7);
    expect(markers.map((m) => [m.timeLabel, m.seconds, m.category])).toEqual([
      ['[00:15]', 15, 'decision'],
      ['[01:05]', 65, 'pricing'],
      ['[02:30]', 150, 'action'],
      ['[05:00]', 300, 'risk'],
      ['[1:02:05]', 3725, 'question'],
      ['[1:05:10]', 3910, 'important'],
      ['[1:06:00]', 3960, 'important'],
    ]);
    expect(markers[0]?.note).toBe('Chọn gói 12 tháng');
    expect(markers[3]?.note).toBe('<img src=x onerror=alert(1)> phụ thuộc tích hợp ERP');

    const counts = countLiveMomentMarkers(markers);
    expect(counts).toEqual({
      all: 7,
      decision: 1,
      pricing: 1,
      action: 1,
      risk: 1,
      question: 1,
      important: 2,
    });

    expect(filterLiveMomentMarkers(markers, 'all')).toHaveLength(7);
    expect(filterLiveMomentMarkers(markers, 'important')).toHaveLength(2);
    expect(filterLiveMomentMarkers(markers, 'risk').map((m) => m.seconds)).toEqual([300]);
  });

  it('stays linear-time (ReDoS-safe) on adversarial bracket-heavy multi-line inputs', () => {
    const adversarial = `${'[a\n'.repeat(40_000)}${'['.repeat(40_000)}\n[00:10] [Decision] Safe`;
    const started = performance.now();
    const markers = extractLiveMomentMarkers(adversarial);
    const elapsedMs = performance.now() - started;
    expect(markers).toHaveLength(1);
    expect(markers[0]?.category).toBe('decision');
    expect(elapsedMs).toBeLessThan(250);
  });

  it('merges session appends cleanly without duplicating lines already reflected in notesGet cache', () => {
    const line1 = '[00:10] [Quyết định] A';
    const line2 = '[00:20] [Rủi ro] B';
    expect(
      mergeNotesBodyWithSessionAppends(
        { body: `${line1}\n${line2}`, updatedAt: '2026-12-25T10:00:20.000Z' },
        [
          { line: line1, updatedAt: '2026-12-25T10:00:10.000Z' },
          { line: line2, updatedAt: '2026-12-25T10:00:20.000Z' },
        ],
      ),
    ).toBe(`${line1}\n${line2}`);

    expect(
      mergeNotesBodyWithSessionAppends(
        { body: '[00:01] [Câu hỏi] Cũ', updatedAt: '2026-12-25T10:00:01.000Z' },
        [{ line: line1, updatedAt: '2026-12-25T10:00:10.000Z' }],
      ),
    ).toBe(`[00:01] [Câu hỏi] Cũ\n${line1}`);

    expect(
      mergeNotesBodyWithSessionAppends(undefined, [{ line: line1, updatedAt: '2026-12-25T10:00:10.000Z' }]),
    ).toBe(line1);
  });
});

describe('createLiveMarkerSessionManager & error code helper (#12745)', () => {
  it('serializes rapid writes in strict FIFO order and triggers onDrainComplete once per burst', async () => {
    const d1 = createDeferred<NotesAppended>();
    const d2 = createDeferred<NotesAppended>();
    const d3 = createDeferred<NotesAppended>();
    const started: string[] = [];
    const appended: string[] = [];
    const onDrainComplete = vi.fn();

    const scopeKey = buildLiveMarkerScopeKey('org-a', 'm-1', 1);
    const manager = createLiveMarkerSessionManager({
      isScopeValid: () => true,
      runAppend: async (job) => {
        started.push(job.appendText);
        if (job.appendText === '[Quyết định] 1') return d1.promise;
        if (job.appendText === '[Giá/Chốt] 2') return d2.promise;
        return d3.promise;
      },
      onAppended: (detail) => appended.push(detail.line),
      onDrainComplete,
    });

    const flushMicrotasks = async (ticks = 8) => {
      for (let i = 0; i < ticks; i += 1) {
        await Promise.resolve();
      }
    };

    manager.enqueue(makeJob({ elapsedSeconds: 10, timeLabel: '[00:10]', appendText: '[Quyết định] 1' }));
    manager.enqueue(makeJob({ elapsedSeconds: 20, timeLabel: '[00:20]', markerId: 'pricing', appendText: '[Giá/Chốt] 2' }));
    manager.enqueue(makeJob({ elapsedSeconds: 30, timeLabel: '[00:30]', markerId: 'action', appendText: '[Việc cần làm] 3' }));

    await flushMicrotasks();
    expect(started).toEqual(['[Quyết định] 1']);
    expect(manager.getSnapshot(scopeKey).pendingCount).toBe(3);

    d1.resolve({ meetingId: 'm-1', saved: true, updatedAt: '2026-12-25T10:00:10.000Z' });
    await flushMicrotasks();
    expect(started).toEqual(['[Quyết định] 1', '[Giá/Chốt] 2']);
    expect(onDrainComplete).not.toHaveBeenCalled();

    d2.resolve({ meetingId: 'm-1', saved: true, updatedAt: '2026-12-25T10:00:20.000Z' });
    await flushMicrotasks();
    expect(started).toEqual(['[Quyết định] 1', '[Giá/Chốt] 2', '[Việc cần làm] 3']);

    d3.resolve({ meetingId: 'm-1', saved: true, updatedAt: '2026-12-25T10:00:30.000Z' });
    await flushMicrotasks();
    expect(appended).toEqual([
      '[00:10] [Quyết định] 1',
      '[00:20] [Giá/Chốt] 2',
      '[00:30] [Việc cần làm] 3',
    ]);
    expect(manager.getSnapshot(scopeKey).pendingCount).toBe(0);
    expect(onDrainComplete).toHaveBeenCalledTimes(1);
  });

  it('retains failed jobs across subsequent successes and preserves original timestamp/text on retry', async () => {
    let failFirst = true;
    const calls: Array<{ elapsedSeconds: number; appendText: string }> = [];
    const scopeKey = buildLiveMarkerScopeKey('org-a', 'm-1', 1);
    const manager = createLiveMarkerSessionManager({
      isScopeValid: () => true,
      runAppend: async (job) => {
        calls.push({ elapsedSeconds: job.elapsedSeconds, appendText: job.appendText });
        if (failFirst && job.elapsedSeconds === 15) {
          failFirst = false;
          throw new Error('503 temporary');
        }
        return { meetingId: job.meetingId, saved: true, updatedAt: '2026-12-25T10:01:00.000Z' };
      },
    });

    manager.enqueue(makeJob({ elapsedSeconds: 15, timeLabel: '[00:15]', appendText: '[Rủi ro] Chậm giao hàng' }));
    manager.enqueue(makeJob({ elapsedSeconds: 40, timeLabel: '[00:40]', appendText: '[Quyết định] Duyệt' }));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    // Subsequent success must NOT erase the earlier failed marker.
    const snap = manager.getSnapshot(scopeKey);
    expect(snap.sessionAppends).toHaveLength(1);
    expect(snap.failedJobs).toHaveLength(1);
    expect(snap.failedJobs[0]?.job.elapsedSeconds).toBe(15);
    expect(snap.failedJobs[0]?.job.appendText).toBe('[Rủi ro] Chậm giao hàng');

    // Retry re-sends with original timestamp & note text and clears failedJobs on success.
    manager.retryFailed(scopeKey);
    await Promise.resolve();
    await Promise.resolve();
    expect(calls[2]).toEqual({ elapsedSeconds: 15, appendText: '[Rủi ro] Chậm giao hàng' });
    expect(manager.getSnapshot(scopeKey).failedJobs).toHaveLength(0);
    expect(manager.getSnapshot(scopeKey).sessionAppends).toHaveLength(2);
  });

  it('discards stale completions on org/epoch invalidation and preserves queued notes on NOTES_TOO_LONG', async () => {
    let validSlug = 'org-a';
    const oldReq = createDeferred<NotesAppended>();
    const appended: string[] = [];

    const manager = createLiveMarkerSessionManager({
      isScopeValid: (scope) => scope.slug === validSlug,
      runAppend: async (job) => {
        if (job.slug === 'org-a') return oldReq.promise;
        throw Object.assign(new Error('too long'), { code: 'NOTES_TOO_LONG' });
      },
      onAppended: (detail) => appended.push(detail.line),
    });

    manager.enqueue(makeJob({ slug: 'org-a', meetingId: 'm-1' }));
    await Promise.resolve();

    validSlug = 'org-b';
    manager.enqueue(makeJob({ slug: 'org-b', meetingId: 'm-2', appendText: '[Quyết định] A' }));
    manager.enqueue(makeJob({ slug: 'org-b', meetingId: 'm-2', appendText: '[Rủi ro] B' }));

    oldReq.resolve({ meetingId: 'm-1', saved: true, updatedAt: '2026-12-25T10:00:00.000Z' });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    // Old org-a completion silently discarded; org-b NOTES_TOO_LONG preserves BOTH failed & queued notes for Retry/Dismiss.
    expect(appended).toEqual([]);
    const scopeB = buildLiveMarkerScopeKey('org-b', 'm-2', 1);
    expect(manager.getSnapshot(scopeB).failedJobs.map((f) => f.job.appendText)).toEqual([
      '[Quyết định] A',
      '[Rủi ro] B',
    ]);
    expect(hasLiveMarkerErrorCode({ cause: { data: { code: 'NOTES_TOO_LONG' } } }, 'NOTES_TOO_LONG')).toBe(true);
    expect(hasLiveMarkerErrorCode({ code: 'OTHER' }, 'NOTES_TOO_LONG')).toBe(false);
  });

  it('deduplicates ambiguous retry when server already committed the line and emits onBackgroundFailure when no UI listener is mounted', async () => {
    let runCount = 0;
    let probeCount = 0;
    const backgroundFailures: Array<{ scopeKey: string; failedCount: number }> = [];
    const scopeKey = buildLiveMarkerScopeKey('org-a', 'm-1', 1);
    const manager = createLiveMarkerSessionManager({
      isScopeValid: () => true,
      runAppend: async () => {
        runCount += 1;
        throw new Error('network dropped after commit');
      },
      checkAlreadyPersisted: async (_job, expectedLine) => {
        probeCount += 1;
        if (probeCount === 1) {
          throw new Error('still offline during immediate probe');
        }
        return {
          persisted: expectedLine === '[01:05] [Quyết định] Chốt',
          updatedAt: '2026-12-25T10:05:00.000Z',
        };
      },
      onBackgroundFailure: ({ scopeKey: sk, failedCount }) => {
        backgroundFailures.push({ scopeKey: sk, failedCount });
      },
    });

    manager.enqueue(makeJob({ elapsedSeconds: 65, timeLabel: '[01:05]', appendText: '[Quyết định] Chốt' }));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(runCount).toBe(1);
    expect(probeCount).toBe(1);
    expect(backgroundFailures).toEqual([{ scopeKey, failedCount: 1 }]);
    expect(manager.getSnapshot(scopeKey).failedJobs).toHaveLength(1);

    // Retry detects server already persisted the line -> succeeds without duplicating runAppend.
    manager.retryFailed(scopeKey);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(runCount).toBe(1);
    expect(probeCount).toBe(2);
    expect(manager.getSnapshot(scopeKey).failedJobs).toHaveLength(0);
    expect(manager.getSnapshot(scopeKey).sessionAppends).toEqual([
      { line: '[01:05] [Quyết định] Chốt', updatedAt: '2026-12-25T10:05:00.000Z' },
    ]);
  });

  it('auto-recovers immediately on ambiguous append failure when server already committed the line', async () => {
    let runCount = 0;
    const appended: Array<{ line: string; updatedAt: string }> = [];
    const backgroundFailures: Array<{ scopeKey: string; failedCount: number }> = [];
    const scopeKey = buildLiveMarkerScopeKey('org-a', 'm-1', 1);
    const manager = createLiveMarkerSessionManager({
      isScopeValid: () => true,
      runAppend: async () => {
        runCount += 1;
        throw new Error('connection reset after server commit');
      },
      checkAlreadyPersisted: async (_job, expectedLine) => ({
        persisted: expectedLine === '[01:05] [Quyết định] Đã lưu',
        updatedAt: '2026-12-25T10:06:00.000Z',
      }),
      onAppended: ({ line, updatedAt }) => {
        appended.push({ line, updatedAt });
      },
      onBackgroundFailure: ({ scopeKey: sk, failedCount }) => {
        backgroundFailures.push({ scopeKey: sk, failedCount });
      },
    });

    manager.enqueue(makeJob({ elapsedSeconds: 65, timeLabel: '[01:05]', appendText: '[Quyết định] Đã lưu' }));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(runCount).toBe(1);
    expect(backgroundFailures).toEqual([]);
    expect(manager.getSnapshot(scopeKey).failedJobs).toHaveLength(0);
    expect(appended).toEqual([{ line: '[01:05] [Quyết định] Đã lưu', updatedAt: '2026-12-25T10:06:00.000Z' }]);
  });

  it('retries verifyAppendedBody once on transient read error and clears acknowledged appends when notes are deleted', async () => {
    let verifyAttempts = 0;
    const details: Array<{ line: string; updatedAt: string; previousUpdatedAt?: string | null | undefined }> = [];
    const scopeKey = buildLiveMarkerScopeKey('org-a', 'm-1', 1);
    const manager = createLiveMarkerSessionManager({
      isScopeValid: () => true,
      beforeAppend: async () => ({
        previousUpdatedAt: '2026-12-25T10:00:00.000Z',
        expectedBaseBody: 'Ghi chú ban đầu',
        release: () => undefined,
      }),
      runAppend: async () => ({ meetingId: 'm-1', saved: true, updatedAt: '2026-12-25T10:01:05.000Z' }),
      verifyAppendedBody: async (_job, expectedBody) => {
        verifyAttempts += 1;
        if (verifyAttempts === 1) {
          throw new Error('503 transient read error');
        }
        return expectedBody === 'Ghi chú ban đầu\n[01:05] [Quyết định] Chốt';
      },
      onAppended: (detail) => {
        details.push(detail);
      },
    });

    manager.enqueue(makeJob({ elapsedSeconds: 65, timeLabel: '[01:05]', appendText: '[Quyết định] Chốt' }));
    for (let i = 0; i < 10; i += 1) {
      await Promise.resolve();
    }

    expect(verifyAttempts).toBe(2);
    expect(details).toEqual([
      {
        meetingId: 'm-1',
        line: '[01:05] [Quyết định] Chốt',
        updatedAt: '2026-12-25T10:01:05.000Z',
        previousUpdatedAt: '2026-12-25T10:00:00.000Z',
      },
    ]);
    expect(manager.getSnapshot(scopeKey).sessionAppends).toHaveLength(1);

    // Server confirms T1 -> sessionAppends pruned so a later note deletion (updatedAt: null) leaves zero ghost markers.
    manager.acknowledgeServerUpdatedAt(scopeKey, '2026-12-25T10:01:05.000Z');
    expect(manager.getSnapshot(scopeKey).sessionAppends).toEqual([]);
    expect(
      mergeNotesBodyWithSessionAppends({ body: '', updatedAt: null }, manager.getSnapshot(scopeKey).sessionAppends),
    ).toBe('');

    // Explicit clear also drops unacknowledged session appends for that meeting.
    manager.enqueue(makeJob({ elapsedSeconds: 70, timeLabel: '[01:10]', appendText: '[Rủi ro] Chậm' }));
    for (let i = 0; i < 10; i += 1) {
      await Promise.resolve();
    }
    expect(manager.getSnapshot(scopeKey).sessionAppends).toHaveLength(1);
    manager.clearSessionAppendsForMeeting('m-1');
    expect(manager.getSnapshot(scopeKey).sessionAppends).toEqual([]);
  });

  it('rebases LiveScratchpad draft on marker append ONLY when previousUpdatedAt matches draft.basedOn (never overwrites another tab)', () => {
    expect(
      applyAppendedMarkerToDraft(
        { text: 'Ghi chú đang gõ', basedOn: '2026-12-25T10:00:00.000Z' },
        {
          meetingId: 'm-1',
          line: '[01:05] [Quyết định]',
          updatedAt: '2026-12-25T10:01:05.000Z',
          previousUpdatedAt: '2026-12-25T10:00:00.000Z',
        },
      ),
    ).toEqual({
      text: 'Ghi chú đang gõ\n[01:05] [Quyết định]',
      basedOn: '2026-12-25T10:01:05.000Z',
    });

    // Mismatched basedOn (another tab edited concurrently) -> keeps original basedOn and text untouched.
    expect(
      applyAppendedMarkerToDraft(
        { text: 'Bản nháp cũ', basedOn: '2026-12-25T09:50:00.000Z' },
        {
          meetingId: 'm-1',
          line: '[01:05] [Quyết định]',
          updatedAt: '2026-12-25T10:01:05.000Z',
          previousUpdatedAt: '2026-12-25T10:00:00.000Z',
        },
      ),
    ).toEqual({
      text: 'Bản nháp cũ',
      basedOn: '2026-12-25T09:50:00.000Z',
    });

    // Missing previousUpdatedAt (unknown server version) -> refuses to rebase blindly.
    expect(
      applyAppendedMarkerToDraft(
        { text: 'Bản nháp', basedOn: null },
        {
          meetingId: 'm-1',
          line: '[01:05] [Quyết định]',
          updatedAt: '2026-12-25T10:01:05.000Z',
        },
      ),
    ).toEqual({
      text: 'Bản nháp',
      basedOn: null,
    });

    // mergeDeferredMarkerLines is strictly idempotent even when merging 2+ lines twice.
    const lines = ['[01:05] [Quyết định]', '[01:30] [Giá/Chốt]'];
    const once = mergeDeferredMarkerLines('Ghi chú ', lines);
    expect(once).toBe('Ghi chú \n[01:05] [Quyết định]\n[01:30] [Giá/Chốt]');
    expect(mergeDeferredMarkerLines(once, lines)).toBe(once);
    expect(mergeDeferredMarkerLines('Ghi chú\n[01:05] [Quyết định]', lines)).toBe(
      'Ghi chú\n[01:05] [Quyết định]\n[01:30] [Giá/Chốt]',
    );
  });
});
