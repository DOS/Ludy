// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for pure live moment marker helpers (#12745):
// catalog, Alt+1..5 shortcut matching (macOS e.code fallback & IME guard), astral-safe sanitization/formatting,
// linear-time ReDoS-safe parser, category counts/filters, session append merging, and scoped FIFO queue.
import { describe, expect, it, vi } from 'vitest';
import { NOTES_APPEND_TEXT_MAX } from '@ludy/kernel-contract';
import {
  LIVE_MARKER_CATALOG,
  LIVE_MARKER_COPY,
  LIVE_MARKER_ELAPSED_MAX_SECONDS,
  LIVE_MARKER_IDS,
  appendLineToNotesBody,
  boundTextToMaxUtf16AstralSafe,
  buildLiveMarkerScopeKey,
  clampMarkerElapsedSeconds,
  countLiveMomentMarkers,
  createScopedFifoQueue,
  extractLiveMomentMarkers,
  filterLiveMomentMarkers,
  formatLiveMarkerAppendText,
  formatLiveMarkerNoteLine,
  formatMarkerClock,
  hasLiveMarkerErrorCode,
  matchLiveMarkerShortcut,
  mergeNotesBodyWithSessionAppends,
  resolveLiveMarkerLocale,
  sanitizeLiveMarkerText,
  stripLoneSurrogates,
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

  it('ignores non-Alt, extra modifiers, repeat events, IME composition, and out-of-range keys', () => {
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
    // Must contain zero lone surrogates after truncation.
    expect(stripLoneSurrogates(formatted)).toBe(formatted);
    expect(formatted.startsWith('[Quyết định] ')).toBe(true);

    // Direct UTF-16 boundary check with odd limit on astral characters.
    const bounded = boundTextToMaxUtf16AstralSafe('😀😀😀', 5);
    expect(bounded).toBe('😀😀');
    expect(bounded.length).toBe(4);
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
    // Cache already updated via setQueryData -> zero duplication.
    expect(
      mergeNotesBodyWithSessionAppends(
        { body: `${line1}\n${line2}`, updatedAt: '2026-12-25T10:00:20.000Z' },
        [
          { line: line1, updatedAt: '2026-12-25T10:00:10.000Z' },
          { line: line2, updatedAt: '2026-12-25T10:00:20.000Z' },
        ],
      ),
    ).toBe(`${line1}\n${line2}`);

    // Older initial notesGet resolved late -> newer session append is preserved.
    expect(
      mergeNotesBodyWithSessionAppends(
        { body: '[00:01] [Câu hỏi] Cũ', updatedAt: '2026-12-25T10:00:01.000Z' },
        [{ line: line1, updatedAt: '2026-12-25T10:00:10.000Z' }],
      ),
    ).toBe(`[00:01] [Câu hỏi] Cũ\n${line1}`);

    // notesGet unavailable -> still shows session appends.
    expect(
      mergeNotesBodyWithSessionAppends(undefined, [{ line: line1, updatedAt: '2026-12-25T10:00:10.000Z' }]),
    ).toBe(line1);
  });
});

describe('createScopedFifoQueue & error code helper (#12745)', () => {
  it('serializes rapid writes in strict FIFO order without overlapping or dropping jobs', async () => {
    const d1 = createDeferred<string>();
    const d2 = createDeferred<string>();
    const d3 = createDeferred<string>();
    const started: string[] = [];
    const completed: string[] = [];

    const scope = buildLiveMarkerScopeKey('org-a', 'm-1', 1);
    const queue = createScopedFifoQueue<string, string>({
      initialScopeKey: scope,
      getCurrentScopeKey: () => scope,
      run: async (job) => {
        started.push(job);
        if (job === 'first') return d1.promise;
        if (job === 'second') return d2.promise;
        return d3.promise;
      },
      onSuccess: (result) => completed.push(result),
    });

    queue.enqueue('first');
    queue.enqueue('second');
    queue.enqueue('third');

    await Promise.resolve();
    expect(started).toEqual(['first']);
    expect(queue.getPendingCount()).toBe(3);

    d1.resolve('done-1');
    await Promise.resolve();
    await Promise.resolve();
    expect(completed).toEqual(['done-1']);
    expect(started).toEqual(['first', 'second']);

    d2.resolve('done-2');
    await Promise.resolve();
    await Promise.resolve();
    expect(completed).toEqual(['done-1', 'done-2']);
    expect(started).toEqual(['first', 'second', 'third']);

    d3.resolve('done-3');
    await Promise.resolve();
    await Promise.resolve();
    expect(completed).toEqual(['done-1', 'done-2', 'done-3']);
    expect(queue.getPendingCount()).toBe(0);
    expect(queue.isRunning()).toBe(false);
  });

  it('discards stale in-flight completions on scope switch and drains new scope immediately', async () => {
    let currentScope = buildLiveMarkerScopeKey('org-a', 'm-1', 1);
    const oldReq = createDeferred<string>();
    const newReq = createDeferred<string>();
    const completed: Array<{ result: string; scope: string }> = [];
    const errors: unknown[] = [];

    const queue = createScopedFifoQueue<string, string>({
      initialScopeKey: currentScope,
      getCurrentScopeKey: () => currentScope,
      run: async (job) => (job === 'old' ? oldReq.promise : newReq.promise),
      onSuccess: (result, _job, scope) => completed.push({ result, scope }),
      onError: (err) => {
        errors.push(err);
      },
    });

    queue.enqueue('old');
    queue.enqueue('old-queued');
    await Promise.resolve();

    // Switch org/meeting while 'old' is still pending.
    currentScope = buildLiveMarkerScopeKey('org-b', 'm-2', 2);
    queue.reset(currentScope);
    expect(queue.getPendingCount()).toBe(0);

    // Enqueue work on the new scope BEFORE the old promise resolves -> runs immediately without stalling.
    queue.enqueue('new');
    await Promise.resolve();
    newReq.resolve('new-ok');
    await Promise.resolve();
    await Promise.resolve();
    expect(completed).toEqual([{ result: 'new-ok', scope: currentScope }]);

    // Resolving the abandoned old request must be silently ignored.
    oldReq.resolve('stale-ok');
    await Promise.resolve();
    await Promise.resolve();
    expect(completed).toEqual([{ result: 'new-ok', scope: currentScope }]);
    expect(errors).toEqual([]);
  });

  it('clears remaining queued writes when onError returns clear (e.g. NOTES_TOO_LONG)', async () => {
    const scope = buildLiveMarkerScopeKey('org-a', 'm-1', 1);
    const run = vi.fn(async (job: string) => {
      if (job === 'a') throw Object.assign(new Error('too long'), { code: 'NOTES_TOO_LONG' });
      return 'ok';
    });
    const onError = vi.fn((err: unknown) => (hasLiveMarkerErrorCode(err, 'NOTES_TOO_LONG') ? 'clear' : 'continue'));

    const queue = createScopedFifoQueue<string, string>({
      initialScopeKey: scope,
      getCurrentScopeKey: () => scope,
      run,
      onError,
    });

    queue.enqueue('a');
    queue.enqueue('b');
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(run).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(queue.getPendingCount()).toBe(0);
    expect(hasLiveMarkerErrorCode({ cause: { data: { code: 'NOTES_TOO_LONG' } } }, 'NOTES_TOO_LONG')).toBe(true);
    expect(hasLiveMarkerErrorCode({ code: 'OTHER' }, 'NOTES_TOO_LONG')).toBe(false);
  });
});
