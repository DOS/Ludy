// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for hardening meeting-analytics-workbench helpers (#11447):
// runtime/null/sparse-element and callback guards, embedded UUID and complete invisible-char
// scrubbing, clipboard invisible gating and SecurityError fallback, strict string ISO-day check,
// bounded TOC timestamps, and safe percentsBySpeaker map normalization.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CatchUpAnswer, CatchUpYourItem, Chapter, SpeakerFigure, SpeakerStyle } from '@ludy/kernel-contract';
import {
  classifyCatchUpUrgency,
  computeChapterSpans,
  copyAnalyticsText,
  filterChapters,
  formatCatchUpChecklist,
  formatChapterSpan,
  formatChaptersToc,
  formatSpeakingStyleSummary,
  formatTalkTimeSummary,
  isValidIsoDay,
  sanitizeInlineText,
  sortSpeakingStyleSpeakers,
  sortTalkTimeSpeakers,
  transcriptDurationSeconds,
} from '../src/lib/meeting-analytics-workbench.ts';

const UUID_1 = '550e8400-e29b-41d4-a716-446655440000';
const UUID_2 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5d';

const originalNavigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
const originalDocumentDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'document');

function restoreGlobals(): void {
  if (originalNavigatorDescriptor) {
    Object.defineProperty(globalThis, 'navigator', originalNavigatorDescriptor);
  } else {
    Reflect.deleteProperty(globalThis, 'navigator');
  }
  if (originalDocumentDescriptor) {
    Object.defineProperty(globalThis, 'document', originalDocumentDescriptor);
  } else {
    Reflect.deleteProperty(globalThis, 'document');
  }
}

function makeChapter(over: Partial<Chapter> = {}): Chapter {
  return {
    id: 'chap-1',
    position: 1,
    title: 'Mở đầu',
    startSeconds: 0,
    tainted: false,
    ...over,
  };
}

function makeSpeakerFigure(over: Partial<SpeakerFigure> = {}): SpeakerFigure {
  return {
    speaker: 'Chị Lan',
    seconds: 120,
    share: 0.4,
    turns: 3,
    longestMonologue: 45,
    questions: 2,
    questionsPer10Min: 10,
    ...over,
  };
}

function makeSpeakerStyle(over: Partial<SpeakerStyle> = {}): SpeakerStyle {
  return {
    speaker: 'Anh Hùng',
    seconds: 120,
    words: 240,
    wordsPerMinute: 120,
    fillerWords: 6,
    fillerShare: 0.05,
    fillerTop: [{ word: 'ờ', count: 4 }],
    longestStretchSeconds: 50,
    ...over,
  };
}

function makeCatchUpItem(over: Partial<CatchUpYourItem> = {}): CatchUpYourItem {
  return {
    itemId: 'item-1',
    title: 'Gửi hợp đồng',
    who: 'Chị Lan',
    when: 'hôm nay',
    whenDate: '2026-12-18',
    status: 'accepted',
    taskId: null,
    matchedBy: 'user_id',
    ...over,
  };
}

describe('meeting-analytics-workbench hardening (#11447)', () => {
  afterEach(() => {
    restoreGlobals();
  });

  it('scrubs embedded hex-adjacent, urn:uuid:, braced, and split UUIDs plus all invisible ranges while preserving prose and NFC', () => {
    // Hex-adjacent UUIDs (preceded/followed by hex chars like 'd', 'a', 'f').
    expect(sanitizeInlineText(`id${UUID_1}`)).toBe('id');
    expect(sanitizeInlineText(`abc${UUID_1}def`)).toBe('abcdef');

    // urn:uuid: prefix (mixed case) and braced/bracketed/parenthesized variants leave no dangling tokens.
    expect(sanitizeInlineText(`urn:uuid:${UUID_1}`)).toBe('');
    expect(sanitizeInlineText(`Tham chiếu urn:uuid:${UUID_1} đã chốt`)).toBe('Tham chiếu đã chốt');
    expect(sanitizeInlineText(`Tham chiếu URN:UUID:${UUID_1.toUpperCase()} xong`)).toBe('Tham chiếu xong');
    expect(sanitizeInlineText(`Khách hàng {${UUID_1}}`)).toBe('Khách hàng');
    expect(sanitizeInlineText(`Khách hàng { ${UUID_1} }`)).toBe('Khách hàng');
    expect(sanitizeInlineText(`Hồ sơ [${UUID_1}]`)).toBe('Hồ sơ');
    expect(sanitizeInlineText(`Mục (urn:uuid:{${UUID_1}})`)).toBe('Mục');
    expect(sanitizeInlineText(`Nhóm (${UUID_1}, {${UUID_2}})`)).toBe('Nhóm');

    // UUID obfuscated with newly added invisible format chars and nested reconstruction.
    const splitUuid = '550e8400-\u115Fe29b-\u180E41d4-\u206Aa716-\u{1D173}446655440000';
    expect(sanitizeInlineText(`Báo giá ${splitUuid} Q1`)).toBe('Báo giá Q1');
    // Nested reconstructed UUID and long whitespace runs scrub in linear time without backtracking stalls.
    const nestedUuid = `550e8400-e29b-41d4-a716-${UUID_1}446655440000`;
    expect(sanitizeInlineText(`Kế hoạch ${nestedUuid} xong`)).toBe('Kế hoạch xong');
    expect(sanitizeInlineText(`Đầu${' '.repeat(5_000)}(${UUID_1}) cuối`)).toBe('Đầu cuối');

    // Complete invisible/format code point coverage: U+115F, U+1160, U+180B..U+180E, U+2065, U+206A..U+206F, U+1D173..U+1D17A.
    const invisibleBurst =
      '\u115F\u1160\u180B\u180C\u180D\u180E\u2065\u206A\u206B\u206C\u206D\u206E\u206F\u{1D173}\u{1D176}\u{1D17A}';
    expect(sanitizeInlineText(invisibleBurst)).toBe('');
    const nfdWithInvisible = `${'Tiếng Việt'.normalize('NFD')}${invisibleBurst} rõ ràng`;
    const cleaned = sanitizeInlineText(nfdWithInvisible);
    expect(cleaned).toBe('Tiếng Việt rõ ràng');
    expect(cleaned).toBe(cleaned.normalize('NFC'));

    // Normal prose with braces, parens, brackets, and non-UUID urn:uuid: text stays intact.
    const prose = 'Ghi chú (nhóm A), {khách VIP}, [ưu tiên], mẫu {} và urn:uuid: hướng dẫn';
    expect(sanitizeInlineText(prose)).toBe(prose);

    // Non-string values never throw.
    expect(sanitizeInlineText(null)).toBe('');
    expect(sanitizeInlineText(undefined)).toBe('');
    expect(sanitizeInlineText(123 as unknown as string)).toBe('');
    expect(sanitizeInlineText({} as unknown as string)).toBe('');

    // filterChapters also ignores newly added invisible chars in both title and query.
    const chapters = [makeChapter({ id: 'c-inv', title: `Báo\u115F giá\u180E đợt\u206A 1\u{1D173}` })];
    expect(filterChapters(chapters, 'bao\u1160 gia\u2065 dot 1').map((c) => c.id)).toEqual(['c-inv']);
  });

  it('rejects invisible-only text in copyAnalyticsText and falls back cleanly when navigator.clipboard getter throws', async () => {
    const execCommand = vi.fn(() => true);
    const createdAreas: Array<{ value: string; removed: boolean }> = [];
    const clipboardGetter = vi.fn(() => {
      throw new DOMException('Blocked by sandboxed iframe', 'SecurityError');
    });

    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        get clipboard() {
          return clipboardGetter();
        },
      },
    });
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: {
        activeElement: null,
        createElement: () => {
          const area = {
            value: '',
            style: {} as Record<string, string>,
            removed: false,
            setAttribute: vi.fn(),
            focus: vi.fn(),
            select: vi.fn(),
          };
          createdAreas.push(area);
          return area;
        },
        body: {
          appendChild: vi.fn(),
          removeChild: vi.fn((node: { removed?: boolean }) => {
            node.removed = true;
          }),
        },
        execCommand,
      },
    });

    // Invisible-only and non-string inputs return false without touching navigator.clipboard or execCommand.
    expect(await copyAnalyticsText('\u115F\u1160\u180E\u200B\u2065\u206A\uFEFF\u{1D173}\u2800\u3164\uFFA0')).toBe(false);
    expect(await copyAnalyticsText(null as unknown as string)).toBe(false);
    expect(await copyAnalyticsText(42 as unknown as string)).toBe(false);
    expect(clipboardGetter).not.toHaveBeenCalled();
    expect(execCommand).not.toHaveBeenCalled();

    // When navigator.clipboard getter throws SecurityError, falls back cleanly without rejecting.
    expect(await copyAnalyticsText('00:00 Mở đầu')).toBe(true);
    expect(clipboardGetter).toHaveBeenCalled();
    expect(execCommand).toHaveBeenCalledWith('copy');
    expect(createdAreas).toHaveLength(1);
    expect(createdAreas[0]?.value).toBe('00:00 Mở đầu');
    expect(createdAreas[0]?.removed).toBe(true);

    // When execCommand returns false under a throwing clipboard getter, returns false cleanly.
    execCommand.mockReturnValueOnce(false);
    expect(await copyAnalyticsText('00:10 Báo giá')).toBe(false);

    // When document is unavailable under a throwing clipboard getter, returns false cleanly.
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: undefined,
    });
    expect(await copyAnalyticsText('00:20 Tổng kết')).toBe(false);
  });

  it('enforces strict string check in isValidIsoDay, caps huge TOC timestamps, and sanitizes/guards formatChapterSpan', () => {
    // Non-string values must be rejected without coercing or throwing.
    expect(isValidIsoDay(null as unknown as string)).toBe(false);
    expect(isValidIsoDay(undefined as unknown as string)).toBe(false);
    expect(isValidIsoDay(20261218 as unknown as string)).toBe(false);
    expect(isValidIsoDay(['2026-12-18'] as unknown as string)).toBe(false);
    expect(isValidIsoDay({ toString: () => '2026-12-18' } as unknown as string)).toBe(false);
    expect(
      isValidIsoDay({
        toString() {
          throw new Error('must not coerce');
        },
      } as unknown as string),
    ).toBe(false);
    expect(isValidIsoDay(Symbol('2026-12-18') as unknown as string)).toBe(false);

    // Valid Gregorian years >= 1 remain passing.
    expect(isValidIsoDay('0052-02-29')).toBe(true);
    expect(isValidIsoDay('2024-02-29')).toBe(true);
    expect(isValidIsoDay('0000-01-01')).toBe(false);

    // Huge finite timestamps clamp to 359_999 seconds (99:59:59).
    const toc = formatChaptersToc(
      [
        { title: 'Max bound', startSeconds: 359_999, spanSeconds: null },
        { title: 'Huge 1e20', startSeconds: 1e20, spanSeconds: null },
        { title: 'Max value', startSeconds: Number.MAX_VALUE, spanSeconds: null },
      ],
      { formatSpan: () => null },
    );
    expect(toc).toBe(['99:59:59 Max bound', '99:59:59 Huge 1e20', '99:59:59 Max value'].join('\n'));

    // formatChapterSpan guards missing/throwing labels and sanitizes returned strings.
    expect(formatChapterSpan(45, undefined as unknown as Parameters<typeof formatChapterSpan>[1])).toBeNull();
    expect(formatChapterSpan(300, null as unknown as Parameters<typeof formatChapterSpan>[1])).toBeNull();
    expect(
      formatChapterSpan(45, {
        seconds: () => {
          throw new Error('seconds boom');
        },
        minutes: () => 'm',
        hours: () => 'h',
        hoursMinutes: () => 'hm',
      }),
    ).toBeNull();
    expect(
      formatChapterSpan(300, {
        seconds: () => 's',
        minutes: () => `5 phút\u202E {${UUID_1}}`,
        hours: () => 'h',
        hoursMinutes: () => 'hm',
      }),
    ).toBe('5 phút');
    expect(
      formatChapterSpan(3600, {
        seconds: () => 's',
        minutes: () => 'm',
        hours: () => `\u200B${UUID_1}`,
        hoursMinutes: () => 'hm',
      }),
    ).toBeNull();
    expect(
      formatChapterSpan(3725, {
        seconds: () => 's',
        minutes: () => 'm',
        hours: () => 'h',
        hoursMinutes: () => {
          throw new Error('hm boom');
        },
      }),
    ).toBeNull();
  });

  it('guards all exported collection and formatting helpers against null, non-array, sparse elements, missing options, and throwing callbacks', () => {
    // transcriptDurationSeconds
    expect(transcriptDurationSeconds(null as unknown as [])).toBeNull();
    expect(transcriptDurationSeconds({} as unknown as [])).toBeNull();
    const sparseSegments: Array<{ endSeconds: number; stage: 'published' | 'draft' }> = [];
    sparseSegments[1] = null as unknown as { endSeconds: number; stage: 'published' };
    sparseSegments[2] = 'bad' as unknown as { endSeconds: number; stage: 'published' };
    sparseSegments[3] = { endSeconds: 240, stage: 'published' };
    expect(transcriptDurationSeconds(sparseSegments, 'published')).toBe(240);

    // computeChapterSpans
    expect(computeChapterSpans(null as unknown as Chapter[])).toEqual([]);
    expect(computeChapterSpans('not-array' as unknown as Chapter[])).toEqual([]);
    const sparseChapters: Chapter[] = [];
    sparseChapters[0] = null as unknown as Chapter;
    sparseChapters[2] = makeChapter({ id: 'c1', title: 'Mở đầu', startSeconds: 0 });
    sparseChapters[3] = makeChapter({ id: 'c2', title: 'Chốt', startSeconds: 180 });
    expect(computeChapterSpans(sparseChapters, 300).map((c) => [c.id, c.spanSeconds])).toEqual([
      ['c1', 180],
      ['c2', 120],
    ]);

    // filterChapters
    expect(filterChapters(null as unknown as Chapter[], 'test')).toEqual([]);
    expect(filterChapters(sparseChapters, null as unknown as string).map((c) => c.id)).toEqual(['c1', 'c2']);
    expect(filterChapters(sparseChapters, 'chot').map((c) => c.id)).toEqual(['c2']);

    // formatChaptersToc with missing options and throwing formatSpan
    expect(formatChaptersToc(null as unknown as [], undefined as unknown as { formatSpan: () => null })).toBe('');
    expect(
      formatChaptersToc(
        [
          null as unknown as { title: string; startSeconds: number; spanSeconds: number | null },
          { title: 'Mở đầu', startSeconds: 60, spanSeconds: 120 },
        ],
        {
          formatSpan: () => {
            throw new Error('formatSpan boom');
          },
        },
      ),
    ).toBe('01:00 Mở đầu');

    // sortTalkTimeSpeakers and sortSpeakingStyleSpeakers
    expect(sortTalkTimeSpeakers(null as unknown as SpeakerFigure[], 'talkMs')).toEqual([]);
    const sparseTalk: SpeakerFigure[] = [];
    sparseTalk[0] = null as unknown as SpeakerFigure;
    sparseTalk[2] = makeSpeakerFigure({ speaker: 'Chị Lan', seconds: 100 });
    expect(sortTalkTimeSpeakers(sparseTalk, 'questions')).toHaveLength(1);

    expect(sortSpeakingStyleSpeakers(null as unknown as SpeakerStyle[], 'wpm')).toEqual([]);
    const sparseStyle: SpeakerStyle[] = [];
    sparseStyle[1] = 123 as unknown as SpeakerStyle;
    sparseStyle[2] = makeSpeakerStyle({ speaker: 'Anh Hùng' });
    expect(sortSpeakingStyleSpeakers(sparseStyle, 'fillerShare')).toHaveLength(1);

    // formatTalkTimeSummary with missing options/labels, non-iterable map, and throwing callbacks
    expect(formatTalkTimeSummary(null as unknown as SpeakerFigure[], undefined as unknown as Parameters<typeof formatTalkTimeSummary>[1])).toBe('');
    const talkWithThrowingCallbacks = formatTalkTimeSummary(
      [null as unknown as SpeakerFigure, makeSpeakerFigure({ speaker: 'Chị Lan', share: 0.45 })],
      {
        percentsBySpeaker: { notIterable: true } as unknown as ReadonlyMap<string, number>,
        formatTime: () => {
          throw new Error('time boom');
        },
        formatRate: () => {
          throw new Error('rate boom');
        },
        labels: {
          title: 'Ai đã nói',
          speakerFallback: 'Người nói',
          turns: () => {
            throw new Error('turns boom');
          },
          longest: () => {
            throw new Error('longest boom');
          },
          questions: () => {
            throw new Error('questions boom');
          },
          per10Min: () => {
            throw new Error('per10Min boom');
          },
          factualNote: 'Ghi chú',
        },
      },
    );
    expect(talkWithThrowingCallbacks).toBe('Ai đã nói\n- Chị Lan: 45%\n\nGhi chú');

    // formatSpeakingStyleSummary with null/malformed fillerTop entries and throwing callbacks
    expect(formatSpeakingStyleSummary(null as unknown as SpeakerStyle[], undefined as unknown as Parameters<typeof formatSpeakingStyleSummary>[1])).toBe('');
    const styleWithBadFillerTop = formatSpeakingStyleSummary(
      [
        null as unknown as SpeakerStyle,
        makeSpeakerStyle({
          speaker: 'Anh Hùng',
          fillerTop: [
            null as unknown as { word: string; count: number },
            undefined as unknown as { word: string; count: number },
            42 as unknown as { word: string; count: number },
            { word: 'ờ', count: 3 },
          ],
        }),
      ],
      {
        formatPercent: () => {
          throw new Error('pct boom');
        },
        formatTime: () => {
          throw new Error('time boom');
        },
        labels: {
          title: 'Cách nói',
          speakerFallback: 'Người nói',
          pace: () => {
            throw new Error('pace boom');
          },
          paceNone: 'Chưa đủ dữ liệu',
          fillers: () => {
            throw new Error('fillers boom');
          },
          topFillers: (list) => `hay dùng: ${list}`,
          stretch: () => {
            throw new Error('stretch boom');
          },
          factualNote: '',
        },
      },
    );
    expect(styleWithBadFillerTop).toBe('Cách nói\n- Anh Hùng: hay dùng: ờ ×3');

    // classifyCatchUpUrgency with null/non-object item and non-string today
    expect(classifyCatchUpUrgency(null as unknown as Pick<CatchUpYourItem, 'whenDate'>, '2026-12-18')).toBe('none');
    expect(classifyCatchUpUrgency(undefined as unknown as Pick<CatchUpYourItem, 'whenDate'>, '2026-12-18')).toBe('none');
    expect(classifyCatchUpUrgency({ whenDate: '2026-12-17' }, null as unknown as string)).toBe('none');

    // formatCatchUpChecklist with missing options/labels, non-array items, non-array vy.lines, and throwing citeDecision
    expect(formatCatchUpChecklist(null as unknown as CatchUpYourItem[], undefined as unknown as Parameters<typeof formatCatchUpChecklist>[1])).toBe('');
    const checklistWithBadVyLines = formatCatchUpChecklist(
      [null as unknown as CatchUpYourItem, makeCatchUpItem({ title: 'Gửi hợp đồng', whenDate: '2026-12-17' })],
      {
        todayIso: '2026-12-18',
        vyAnswer: {
          state: 'written',
          errorCode: null,
          dropped: 0,
          lines: 'not-an-array' as unknown as CatchUpAnswer['lines'],
        },
        labels: undefined as unknown as Parameters<typeof formatCatchUpChecklist>[1]['labels'],
      },
    );
    expect(checklistWithBadVyLines).toBe('- [ ] Gửi hợp đồng (2026-12-17 | Chị Lan)');

    const checklistWithThrowingCite = formatCatchUpChecklist([], {
      todayIso: '2026-12-18',
      vyAnswer: {
        state: 'written',
        errorCode: null,
        dropped: 0,
        lines: [
          null as unknown as CatchUpAnswer['lines'][number],
          { text: 'Chốt tiến độ giao hàng', cite: { kind: 'decision', index: 1 } },
        ],
      },
      labels: {
        title: 'Cập nhật nhanh',
        yourItemsTitle: 'Việc của bạn',
        overdue: 'Quá hạn',
        today: 'Hôm nay',
        duePrefix: 'Hạn',
        statusAccepted: 'Đã tạo việc',
        statusSuggested: 'Chờ tạo việc',
        vyTitle: 'Tóm tắt từ Vy',
        vyNote: 'Nháp từ Vy',
        citeDecision: () => {
          throw new Error('citeDecision boom');
        },
        citeItem: 'Xem việc',
      },
    });
    expect(checklistWithThrowingCite).toBe('Cập nhật nhanh\n\nTóm tắt từ Vy\nNháp từ Vy\n- Chốt tiến độ giao hàng');
  });

  it('safely skips non-string percentsBySpeaker keys and normalizes whitespace variations on lookup', () => {
    const mixedMap = new Map<unknown, number>([
      [null, 99],
      [undefined, 88],
      [123, 77],
      [{ name: 'Chị Lan' }, 66],
      ['', 95],
      ['   Chị\t\tLan   ', 64],
      ['Anh   Hùng\u180E', 36],
    ]) as unknown as ReadonlyMap<string, number>;

    const summary = formatTalkTimeSummary(
      [
        makeSpeakerFigure({ speaker: 'Chị Lan', share: 0.1 }),
        makeSpeakerFigure({ speaker: '  Anh\tHùng  ', share: 0.2 }),
        makeSpeakerFigure({ speaker: null as unknown as string, share: 0.15 }),
      ],
      {
        percentsBySpeaker: mixedMap,
        formatTime: (sec) => `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`,
        formatRate: (v) => (v === null ? '-' : String(v)),
        labels: {
          title: 'Ai đã nói',
          speakerFallback: 'Người nói',
          turns: (n) => `${n} lượt`,
          longest: (t) => `đoạn dài nhất ${t}`,
          questions: (n) => `${n} câu hỏi`,
          per10Min: (r) => `${r} mỗi 10 phút`,
          factualNote: '',
        },
      },
    );

    const lines = summary.split('\n');
    expect(lines).toContain('- Chị Lan: 64% (2:00), 3 lượt, đoạn dài nhất 0:45, 2 câu hỏi (10 mỗi 10 phút)');
    expect(lines).toContain('- Anh Hùng: 36% (2:00), 3 lượt, đoạn dài nhất 0:45, 2 câu hỏi (10 mỗi 10 phút)');
    // Non-string speaker falls back to speaker.share (15%), not an unrelated '' map entry (95%).
    expect(lines).toContain('- Người nói: 15% (2:00), 3 lượt, đoạn dài nhất 0:45, 2 câu hỏi (10 mỗi 10 phút)');

    // Throwing iterator on percentsBySpeaker falls back cleanly to speaker.share * 100.
    const throwingIterable = {
      [Symbol.iterator]() {
        throw new Error('iterator boom');
      },
      get() {
        throw new Error('get boom');
      },
    } as unknown as ReadonlyMap<string, number>;

    const fallbackSummary = formatTalkTimeSummary(
      [makeSpeakerFigure({ speaker: 'Chị Lan', share: 0.55 })],
      {
        percentsBySpeaker: throwingIterable,
        formatTime: (sec) => `${sec}s`,
        formatRate: () => '10',
        labels: {
          title: '',
          speakerFallback: 'Người nói',
          turns: (n) => `${n} lượt`,
          longest: (t) => `dài ${t}`,
          questions: (n) => `${n} hỏi`,
          per10Min: (r) => `${r}/10p`,
          factualNote: '',
        },
      },
    );
    expect(fallbackSummary).toBe('- Chị Lan: 55% (120s), 3 lượt, dài 45s, 2 hỏi (10/10p)');
  });
});
