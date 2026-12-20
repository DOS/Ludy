// SPDX-License-Identifier: AGPL-3.0-only
// Pure unit tests for hardened meeting-analysis-workbench helpers (#10719):
// Unicode/NFC sanitization (Cc/Cf/tags/line-sep/lone surrogates + valid emoji),
// copyAnalysisText safety, Commitments Vietnamese NFD/NFC speaker dedup & filter matching,
// Open Points NFD-vs-NFC carry-all dedup / invalid max / blank title / throwing formatter resilience,
// Agenda Adherence malformed cites & filter fallback, and Sales Insights numeric bounds & array hardening.
import { describe, expect, it, vi } from 'vitest';
import type {
  AdherenceItem,
  CommitmentsAnswer,
  OpenPointsAnswer,
  SalesInsightAnswer,
} from '@ludy/kernel-contract';
import { focusedSegment } from '../src/lib/transcript-focus.ts';
import {
  copyAnalysisText,
  filterAdherenceItems,
  filterCommitments,
  filterOpenPoints,
  filterSalesInsightSections,
  formatAdherenceReportPlainText,
  formatCommitmentsPlainText,
  formatOpenPointsPlainText,
  formatSalesBriefPlainText,
  formatUncoveredAgendaPlainText,
  openPointKey,
  planCarryAllOpenPoints,
  sanitizeInlineText,
  stripUnsafeChars,
  summarizeAdherence,
  summarizeCommitments,
  summarizeOpenPoints,
  summarizeSalesInsight,
  type AdherenceFilter,
  type CommitmentKindFilter,
  type IndexedOpenPoint,
  type SalesInsightSectionFilter,
} from '../src/lib/meeting-analysis-workbench.ts';

const LEAK_UUID = 'deadbeef-1234-4000-8000-abcdef010719';
const DEAL_ID = '10000000-0000-4000-8000-000000010719';
const LINE_1 = '20000000-0000-4000-8000-000000010719';

function simpleClock(seconds: number): string {
  const whole = Math.floor(seconds);
  const m = Math.floor(whole / 60);
  const s = whole % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

const baseSalesLabels = {
  title: 'Nhận định cuộc gọi bán hàng',
  dealLine: (dealTitle: string, stage: string) => `Cơ hội: ${dealTitle} (${stage})`,
  stageFallback: 'Đang mở',
  talkShareMapped: (customer: number, internal: number) =>
    `Tỷ lệ thời gian nói: Khách hàng ${customer}%, Nội bộ ${internal}%.`,
  talkShareSpeakers: (speakers: string, duration: string, total: string) =>
    `Phía khách (${speakers}): ${duration} trên tổng ${total}.`,
  talkShareUnmapped: 'Chưa tính được tỷ lệ nói.',
  sections: {
    needs: 'Nhu cầu',
    concerns: 'Băn khoăn',
    buyingSignals: 'Tín hiệu mua',
    nextSteps: 'Bước tiếp theo',
  },
  ownerLabel: (owner: string) => `Phụ trách: ${owner}`,
};

describe('meeting-analysis-workbench Unicode/NFC sanitization & copyAnalysisText (#10719)', () => {
  it('strips Cc, Cf, Unicode tags, line/paragraph separators, and lone surrogates while normalizing Vietnamese NFC and preserving valid emoji', () => {
    const nfdVietnamese = 'Nguyễn An chốt báo giá đợt 1'.normalize('NFD');
    const obfuscatedUuid = `${LEAK_UUID.slice(0, 9)}\u200B${LEAK_UUID.slice(9, 14)}\u{E0041}${LEAK_UUID.slice(14)}`;
    const dirty =
      `\uFEFF${nfdVietnamese}\u200B\u200C\u200D\u200E\u200F\u061C\u2060\u00AD` +
      `\u202A\u202E\u2066\u2069\u{E0000}\u{E0001}\u{E007F}` +
      `\u0000\u0007\u001B\u007F\u009F` +
      `\u2028ưu đãi\u2029quý\u00854 ` +
      `\uD800lone\uDC00pair\uDC00\uD800split\uD800\u200B\uDC00 (${obfuscatedUuid}) 📌😀`;

    const stripped = stripUnsafeChars(dirty);
    expect(stripped).toBe(stripped.normalize('NFC'));
    expect(stripped).not.toMatch(/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029\u{E0000}-\u{E007F}]/u);
    expect(stripped).toContain('📌😀');

    const cleaned = sanitizeInlineText(dirty);
    expect(cleaned).toBe('Nguyễn An chốt báo giá đợt 1 ưu đãi quý 4 lonepairsplit 📌😀');
    expect(cleaned).toBe(cleaned.normalize('NFC'));
    expect(cleaned).not.toContain(LEAK_UUID);
  });

  it('guards non-string runtime inputs in stripUnsafeChars and sanitizeInlineText without throwing', () => {
    for (const bad of [null, undefined, 123, true, {}, ['x']]) {
      expect(stripUnsafeChars(bad as unknown as string)).toBe('');
      expect(sanitizeInlineText(bad as unknown as string)).toBe('');
    }
    expect(sanitizeInlineText('\u200B\u200C\u200D\uFEFF\u202E\u{E0001}\uDC00\uD800\uD800\u200B\uDC00')).toBe('');
  });

  it('copyAnalysisText guards non-string/blank/invisible input and never rejects when clipboard/fallback or navigator getter fails', async () => {
    expect(await copyAnalysisText(null as unknown as string)).toBe(false);
    expect(await copyAnalysisText(undefined as unknown as string)).toBe(false);
    expect(await copyAnalysisText(42 as unknown as string)).toBe(false);
    expect(await copyAnalysisText('   \t\n  ')).toBe(false);
    expect(await copyAnalysisText('\u200B\u202E\uFEFF')).toBe(false);

    const origNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    const origDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
    try {
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: { clipboard: { writeText: vi.fn().mockRejectedValue(new Error('clipboard denied')) } },
      });
      Object.defineProperty(globalThis, 'document', {
        configurable: true,
        value: {
          createElement: () => {
            throw new Error('dom unavailable');
          },
        },
      });
      expect(await copyAnalysisText('Valid summary')).toBe(false);

      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        get() {
          throw new Error('restricted navigator');
        },
      });
      expect(await copyAnalysisText('Valid summary')).toBe(false);
    } finally {
      if (origNav) Object.defineProperty(globalThis, 'navigator', origNav);
      else Reflect.deleteProperty(globalThis, 'navigator');
      if (origDoc) Object.defineProperty(globalThis, 'document', origDoc);
      else Reflect.deleteProperty(globalThis, 'document');
    }
  });
});

describe('meeting-analysis-workbench Commitments NFC dedup, filter safety, and format resilience (#10719)', () => {
  it('deduplicates NFD and NFC Vietnamese speaker labels in summarizeCommitments and matches across NFD/NFC in filterCommitments', () => {
    const nfcName = 'Nguyễn An'.normalize('NFC');
    const nfdName = 'Nguyễn An'.normalize('NFD');
    expect(nfdName).not.toBe(nfcName);

    const speakers: CommitmentsAnswer['speakers'] = [
      {
        label: ` ${nfdName}\u200B `,
        lines: [{ kind: 'commitment', text: 'Gửi hợp đồng bản mềm.', seconds: 30 }],
      },
      {
        label: `${nfcName}\u202E`,
        lines: [{ kind: 'decision', text: 'Chốt tiến độ quý 4.', seconds: 90 }],
      },
      {
        label: 'Trần Bình'.normalize('NFD'),
        lines: [{ kind: 'commitment', text: 'Kiểm tra kho.', seconds: 150 }],
      },
    ];

    const summary = summarizeCommitments(speakers);
    expect(summary).toEqual({
      all: 3,
      action: 2,
      decision: 1,
      speakers: [
        { label: nfcName, count: 2 },
        { label: 'Trần Bình', count: 1 },
      ],
    });

    const byNfc = filterCommitments(speakers, 'all', nfcName);
    expect(byNfc).toHaveLength(2);
    expect(byNfc.flatMap((group) => group.lines)).toHaveLength(2);

    const byNfd = filterCommitments(speakers, 'all', nfdName);
    expect(byNfd).toEqual(byNfc);

    const actionOnly = filterCommitments(speakers, 'action', nfcName);
    expect(actionOnly).toEqual([
      {
        label: ` ${nfdName}\u200B `,
        lines: [{ kind: 'commitment', text: 'Gửi hợp đồng bản mềm.', seconds: 30 }],
      },
    ]);

    // Preserving the raw transcript label keeps jump-to-transcript speaker disambiguation intact (#3954).
    const sameSecondSegments = [
      { id: 'seg-other', startSeconds: 30, speakerLabel: 'Trần Bình' },
      { id: 'seg-nfd', startSeconds: 30, speakerLabel: `${nfdName}\u200B` },
    ];
    const landed = focusedSegment(sameSecondSegments, {
      second: 30,
      speaker: actionOnly[0]?.label,
      token: 1,
    });
    expect(landed?.id).toBe('seg-nfd');
  });

  it('defaults unknown runtime kindFilter to all instead of decision and guards malformed speaker/line inputs', () => {
    const speakers: CommitmentsAnswer['speakers'] = [
      {
        label: 'Lan',
        lines: [
          { kind: 'commitment', text: 'Gửi báo giá.', seconds: 20 },
          { kind: 'decision', text: 'Giữ nguyên gói.', seconds: 40 },
        ],
      },
    ];

    const filteredUnknown = filterCommitments(speakers, 'unexpected' as CommitmentKindFilter, null);
    expect(filteredUnknown).toEqual(speakers);

    const malformed = [
      null,
      { label: 'Lan', lines: null },
      { label: '\u200B  ', lines: [{ kind: 'commitment', text: 'Việc ẩn tên.', seconds: 10 }] },
      { label: 'Nam', lines: [null, { kind: 'decision', text: 'Đã duyệt.', seconds: 60 }] },
    ] as unknown as CommitmentsAnswer['speakers'];

    expect(summarizeCommitments(null as unknown as CommitmentsAnswer['speakers'])).toEqual({
      all: 0,
      action: 0,
      decision: 0,
      speakers: [],
    });
    expect(summarizeCommitments(malformed)).toEqual({
      all: 2,
      action: 1,
      decision: 1,
      speakers: [
        { label: 'Lan', count: 0 },
        { label: 'Nam', count: 1 },
      ],
    });
    expect(filterCommitments(null as unknown as CommitmentsAnswer['speakers'], 'all', null)).toEqual([]);
    expect(filterCommitments(malformed, 'decision', null)).toEqual([
      { label: 'Nam', lines: [{ kind: 'decision', text: 'Đã duyệt.', seconds: 60 }] },
    ]);
  });

  it('guards invalid seconds and throwing formatTime in formatCommitmentsPlainText', () => {
    const speakers: CommitmentsAnswer['speakers'] = [
      {
        label: 'Nguyễn An'.normalize('NFD'),
        lines: [
          { kind: 'commitment', text: 'Gửi bảng giá.', seconds: Number.NaN },
          { kind: 'decision', text: 'Chốt chiết khấu.', seconds: -15 },
          { kind: 'commitment', text: 'Đặt lịch demo.', seconds: Number.POSITIVE_INFINITY },
          { kind: 'commitment', text: 'Xác nhận ngày ký.', seconds: 65 },
        ],
      },
    ];

    const formatted = formatCommitmentsPlainText(speakers, simpleClock, {
      title: 'Cam kết',
      commitment: 'Sẽ làm',
      decision: 'Đã quyết',
    });
    expect(formatted).toContain('Nguyễn An');
    expect(formatted).toContain('- [Sẽ làm] Gửi bảng giá.');
    expect(formatted).toContain('- [Đã quyết] Chốt chiết khấu.');
    expect(formatted).toContain('- [Sẽ làm] Đặt lịch demo.');
    expect(formatted).toContain('- [Sẽ làm] Xác nhận ngày ký. [1:05]');
    expect(formatted).not.toMatch(/NaN|Infinity|-15/i);

    const throwingFormatted = formatCommitmentsPlainText(
      speakers,
      () => {
        throw new Error('clock exploded');
      },
      { title: 'Cam kết', commitment: 'Sẽ làm', decision: 'Đã quyết' },
    );
    expect(throwingFormatted).toContain('- [Sẽ làm] Xác nhận ngày ký.');
    expect(throwingFormatted).not.toContain('[1:05]');
  });
});

describe('meeting-analysis-workbench Open Points NFC dedup, invalid max, and formatter resilience (#10719)', () => {
  const openPointsAnswer: OpenPointsAnswer = {
    state: 'listed',
    errorCode: null,
    dropped: 0,
    questions: [
      { text: 'Ai phụ trách nghiệm thu đợt 2?', seconds: 20 },
      { text: 'Bao giờ bàn giao tài khoản?'.normalize('NFD'), seconds: 95 },
    ],
    decisions: [{ text: 'Có hỗ trợ trả góp 3 đợt hay không.', seconds: 180 }],
  };

  const formatNoteTitle = (kind: 'question' | 'decision', text: string) =>
    kind === 'question' ? `Chưa rõ: ${text}` : `Chưa chốt: ${text}`;

  it('deduplicates NFD existing note lines against NFC carry-all lines (and CRLF/invisible chars)', () => {
    const filtered = filterOpenPoints(openPointsAnswer, 'all');
    const entries = [...filtered.questions, ...filtered.decisions];
    const existingNfd =
      `Ghi chú trước\r\n  \uFEFF- Chưa rõ: Ai phụ trách\u200B nghiệm thu đợt 2? (0:20)\r\n`.normalize('NFD');

    const plan = planCarryAllOpenPoints(existingNfd, entries, formatNoteTitle, simpleClock);
    expect(plan.hitLimit).toBe(false);
    expect(plan.alreadyPresentKeys).toEqual(['question:0']);
    expect(plan.addedKeys).toEqual(['question:1', 'decision:0']);
    expect(plan.skippedKeys).toEqual([]);
    expect(plan.nextBody).toContain('- Chưa rõ: Bao giờ bàn giao tài khoản? (1:35)');
    expect(plan.nextBody).toContain('- Chưa chốt: Có hỗ trợ trả góp 3 đợt hay không. (3:00)');

    // Second pass with nested empty parentheses stays idempotent without re-adding.
    const nestedEntry: IndexedOpenPoint[] = [
      { kind: 'question', index: 0, key: 'question:0', point: { text: 'Mục ((()))', seconds: 20 } },
    ];
    const firstNested = planCarryAllOpenPoints('', nestedEntry, formatNoteTitle, simpleClock);
    expect(firstNested.addedKeys).toEqual(['question:0']);
    const secondNested = planCarryAllOpenPoints(firstNested.nextBody, nestedEntry, formatNoteTitle, simpleClock);
    expect(secondNested.addedKeys).toEqual([]);
    expect(secondNested.alreadyPresentKeys).toEqual(['question:0']);
    expect(secondNested.nextBody).toBe(firstNested.nextBody);
  });

  it('rejects non-finite, zero, and negative max safely by returning skipped keys without modifying body', () => {
    const filtered = filterOpenPoints(openPointsAnswer, 'all');
    const entries = [...filtered.questions, ...filtered.decisions];
    const existing = '- Chưa rõ: Ai phụ trách nghiệm thu đợt 2? (0:20)';

    for (const invalidMax of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0, -5, 0.5]) {
      const plan = planCarryAllOpenPoints(existing, entries, formatNoteTitle, simpleClock, invalidMax);
      expect(plan.nextBody).toBe(existing);
      expect(plan.addedLines).toEqual([]);
      expect(plan.addedKeys).toEqual([]);
      expect(plan.alreadyPresentKeys).toEqual(['question:0']);
      expect(plan.skippedKeys).toEqual(['question:1', 'decision:0']);
      expect(plan.hitLimit).toBe(true);
    }
  });

  it('skips entries whose sanitized note title is empty and survives throwing formatNoteTitle/formatTime and invalid seconds', () => {
    const entries: IndexedOpenPoint[] = [
      { kind: 'question', index: 0, key: openPointKey('question', 0), point: { text: 'Mục hợp lệ', seconds: -10 } },
      { kind: 'question', index: 1, key: openPointKey('question', 1), point: { text: 'Mục title rỗng', seconds: 30 } },
      { kind: 'decision', index: 0, key: openPointKey('decision', 0), point: { text: 'Mục title lỗi', seconds: Number.NaN } },
    ];

    const plan = planCarryAllOpenPoints(
      '',
      entries,
      (_kind, text) => {
        if (text === 'Mục title rỗng') return `\u200B (${LEAK_UUID}) `;
        if (text === 'Mục title lỗi') throw new Error('formatter failed');
        return `Cần xử lý: ${text}`;
      },
      () => {
        throw new Error('time failed');
      },
    );

    expect(plan.addedKeys).toEqual(['question:0']);
    expect(plan.addedLines).toEqual(['- Cần xử lý: Mục hợp lệ']);
    expect(plan.nextBody).toBe('- Cần xử lý: Mục hợp lệ');
    expect(plan.nextBody).not.toContain('(0:30)');
  });

  it('guards malformed Open Points answers and throwing formatTime in summarize/filter/format helpers', () => {
    expect(summarizeOpenPoints(null as unknown as OpenPointsAnswer)).toEqual({ all: 0, question: 0, decision: 0 });
    expect(filterOpenPoints(null as unknown as OpenPointsAnswer, 'all')).toEqual({ questions: [], decisions: [] });

    const formatted = formatOpenPointsPlainText(
      {
        questions: [{ kind: 'question', index: 0, key: 'question:0', point: { text: 'Câu hỏi A', seconds: Number.NaN } }],
        decisions: [{ kind: 'decision', index: 0, key: 'decision:0', point: { text: 'Quyết định B', seconds: 50 } }],
      },
      () => {
        throw new Error('boom');
      },
      { title: 'Còn mở', questions: 'Câu hỏi', decisions: 'Quyết định' },
    );
    expect(formatted).toContain('- Câu hỏi A');
    expect(formatted).toContain('- Quyết định B');
    expect(formatted).not.toContain('NaN');
  });
});

describe('meeting-analysis-workbench Agenda Adherence hardening (#10719)', () => {
  const items: AdherenceItem[] = [
    {
      n: 1,
      text: 'Chốt tiến độ bàn giao',
      source: 'open_item',
      covered: true,
      cites: [{ n: 1, startSeconds: 125, text: 'Bàn giao ngày thứ Sáu.' }],
    },
    {
      n: 2,
      text: 'Thống nhất phí bảo trì',
      source: 'typed',
      covered: false,
      cites: [],
    },
  ];

  it('defaults unknown runtime filter values in filterAdherenceItems safely to all', () => {
    expect(filterAdherenceItems(items, 'unknown' as AdherenceFilter)).toHaveLength(2);
    expect(filterAdherenceItems(items, '' as AdherenceFilter)).toHaveLength(2);
    expect(filterAdherenceItems(null as unknown as AdherenceItem[], 'all')).toEqual([]);
  });

  it('guards null/non-array items, missing item.cites, invalid startSeconds, and throwing formatTime', () => {
    expect(summarizeAdherence(null as unknown as AdherenceItem[])).toEqual({ total: 0, covered: 0, notHeard: 0 });
    expect(summarizeAdherence([null as unknown as AdherenceItem, ...items])).toEqual({
      total: 2,
      covered: 1,
      notHeard: 1,
    });
    expect(formatUncoveredAgendaPlainText(null as unknown as AdherenceItem[], { title: 'Chưa bàn' })).toBe('');
    expect(
      formatUncoveredAgendaPlainText([null as unknown as AdherenceItem, ...items], { title: 'Chưa bàn' }),
    ).toBe('Chưa bàn\n\n- [ ] Thống nhất phí bảo trì');

    const malformedItems = [
      null,
      {
        n: 1,
        text: 'Kiểm tra tích hợp',
        source: 'typed',
        covered: true,
        cites: null,
      },
      {
        n: 2,
        text: 'Xác nhận SLA',
        source: 'typed',
        covered: true,
        cites: [
          null,
          { n: 1, startSeconds: Number.NaN, text: 'Cam kết 99.9%.' },
          { n: 2, startSeconds: -20, text: 'Phản hồi trong 2 giờ.' },
          { n: 3, startSeconds: Number.POSITIVE_INFINITY, text: '' },
          { n: 4, startSeconds: 95, text: 'Áp dụng từ tháng 1.' },
        ],
      },
    ] as unknown as AdherenceItem[];

    const report = formatAdherenceReportPlainText(malformedItems, simpleClock, {
      title: 'Đối chiếu chương trình họp',
      summary: '2 mục đã bàn',
      covered: 'Đã bàn',
      notHeard: 'Chưa nghe thấy',
    });
    expect(report).toContain('- [Đã bàn] Kiểm tra tích hợp');
    expect(report).toContain('  - Cam kết 99.9%.');
    expect(report).toContain('  - Phản hồi trong 2 giờ.');
    expect(report).toContain('  - [1:35] Áp dụng từ tháng 1.');
    expect(report).not.toMatch(/NaN|Infinity|-20/i);

    const throwingReport = formatAdherenceReportPlainText(
      malformedItems,
      () => {
        throw new Error('formatTime crash');
      },
      {
        title: 'Đối chiếu',
        summary: '',
        covered: 'Đã bàn',
        notHeard: 'Chưa nghe thấy',
      },
    );
    expect(throwingReport).toContain('  - Áp dụng từ tháng 1.');
  });
});

describe('meeting-analysis-workbench Sales Call Insights numeric bounds & array hardening (#10719)', () => {
  it('clamps out-of-range finite talk-share percentages to [0, 100] integers and falls back to unmapped on NaN/Infinity', () => {
    const outOfRangeAnswer: SalesInsightAnswer = {
      state: 'ready',
      errorCode: null,
      deal: { id: DEAL_ID, title: 'Gói SME', stage: 'Đàm phán' },
      customerTalkShare: {
        customerPercent: 145.6,
        internalPercent: -12.4,
        customerSeconds: 180,
        totalSeconds: 300,
        customerSpeakers: ['Anh Minh'.normalize('NFD')],
      },
      needs: [{ text: 'Cần đồng bộ tồn kho.', citations: [{ lineId: LINE_1, seconds: 45, speakerLabel: 'Anh Minh' }] }],
      concerns: [],
      buyingSignals: [],
      nextSteps: [],
      dropped: 0,
    };

    const clampedBrief = formatSalesBriefPlainText(outOfRangeAnswer, 'all', simpleClock, baseSalesLabels);
    expect(clampedBrief).toContain('Khách hàng 100%, Nội bộ 0%.');
    expect(clampedBrief).toContain('Phía khách (Anh Minh): 3:00 trên tổng 5:00.');

    for (const [customerPercent, internalPercent] of [
      [Number.NaN, 40],
      [60, Number.POSITIVE_INFINITY],
      [Number.NEGATIVE_INFINITY, 10],
    ] as const) {
      const badPctAnswer: SalesInsightAnswer = {
        ...outOfRangeAnswer,
        customerTalkShare: {
          customerPercent,
          internalPercent,
          customerSeconds: 120,
          totalSeconds: 200,
          customerSpeakers: ['Anh Minh'],
        },
      };
      const brief = formatSalesBriefPlainText(badPctAnswer, 'all', simpleClock, baseSalesLabels);
      expect(brief).toContain(baseSalesLabels.talkShareUnmapped);
      expect(brief).not.toMatch(/NaN|Infinity/i);
    }
  });

  it('omits invalid customer/total durations and malformed citations while surviving null arrays and throwing callbacks', () => {
    const malformedAnswer = {
      state: 'ready',
      errorCode: null,
      deal: { id: DEAL_ID, title: `Gói kế toán ${LEAK_UUID}`, stage: '' },
      customerTalkShare: {
        customerPercent: 63.6,
        internalPercent: 36.4,
        customerSeconds: -30,
        totalSeconds: Number.NaN,
        customerSpeakers: null,
      },
      needs: [
        null,
        {
          text: 'Cần xuất báo cáo thuế.',
          citations: [
            null,
            { lineId: LINE_1, seconds: Number.NaN, speakerLabel: 'Khách' },
            { lineId: LINE_1, seconds: -5, speakerLabel: 'Khách' },
            { lineId: LINE_1, seconds: Number.POSITIVE_INFINITY, speakerLabel: 'Khách' },
            { lineId: LINE_1, seconds: 75, speakerLabel: 'Khách' },
          ],
        },
      ],
      concerns: null,
      buyingSignals: [{ text: 'Muốn chạy thử tuần sau.', citations: null }],
      nextSteps: [{ text: 'Gửi hợp đồng mẫu.', owner: 'Lan', citations: undefined }],
      dropped: 0,
    } as unknown as SalesInsightAnswer;

    expect(summarizeSalesInsight(malformedAnswer)).toEqual({
      all: 3,
      needs: 1,
      concerns: 0,
      buyingSignals: 1,
      nextSteps: 1,
    });
    expect(filterSalesInsightSections(malformedAnswer, 'unknown' as SalesInsightSectionFilter).needs).toHaveLength(1);

    const brief = formatSalesBriefPlainText(malformedAnswer, 'all', simpleClock, baseSalesLabels);
    expect(brief).toContain('Cơ hội: Gói kế toán (Đang mở)');
    expect(brief).toContain('Khách hàng 64%, Nội bộ 36%.');
    expect(brief).not.toContain('Phía khách');
    expect(brief).toContain('- Cần xuất báo cáo thuế. [1:15]');
    expect(brief).toContain('- Muốn chạy thử tuần sau.');
    expect(brief).toContain('- Gửi hợp đồng mẫu. (Phụ trách: Lan)');
    expect(brief).not.toMatch(/NaN|Infinity|-30|-5/i);
    expect(brief).not.toContain(LEAK_UUID);

    const throwingBrief = formatSalesBriefPlainText(
      malformedAnswer,
      'all',
      () => {
        throw new Error('clock boom');
      },
      {
        ...baseSalesLabels,
        dealLine: () => {
          throw new Error('deal boom');
        },
        talkShareMapped: () => {
          throw new Error('talk boom');
        },
        talkShareSpeakers: () => {
          throw new Error('speakers boom');
        },
        ownerLabel: () => {
          throw new Error('owner boom');
        },
      },
    );
    expect(throwingBrief).toContain('Nhận định cuộc gọi bán hàng');
    expect(throwingBrief).toContain('- Cần xuất báo cáo thuế.');
    expect(throwingBrief).toContain('- Gửi hợp đồng mẫu.');
    expect(throwingBrief).not.toContain('()');
  });
});
