// SPDX-License-Identifier: AGPL-3.0-only
// Pure unit tests for hardened meeting-rollups-workbench helpers (#10704):
// Unicode/NFC sanitization (Cc/Cf/tags/line-sep/lone surrogates + valid emoji),
// NaN/Infinity/negative-safe metric aggregation and sorting, Vietnamese NFD/NFC term
// grouping and filtering, overflow/dropped bounds, and throwing date/null-input resilience.
import { describe, expect, it } from 'vitest';
import type {
  CustomerVoiceAnswer,
  CustomerVoiceTermsRow,
  CustomerVoiceTheme,
  ProjectStatusAnswer,
  ProjectStatusPoint,
  ProjectStatusRow,
} from '@ludy/kernel-contract';
import {
  countProjectStatusRowItems,
  customerVoiceTermSummary,
  customerVoiceTotalHits,
  filterCustomerVoiceTermRows,
  filterCustomerVoiceThemes,
  filterProjectStatusPoints,
  filterProjectStatusRows,
  formatCustomerVoiceReport,
  formatProjectStatusReport,
  projectStatusSearchableCount,
  sanitizeRollupText,
} from '../src/lib/meeting-rollups-workbench.ts';

const MEETING_1 = '00000000-0000-4000-8000-000000010701';
const MEETING_2 = '00000000-0000-4000-8000-000000010702';
const MEETING_3 = '00000000-0000-4000-8000-000000010703';
const LEAK_UUID = 'deadbeef-1234-4000-8000-abcdef010704';

const meetingRef = (id: string, title: string, heldAt = '2026-12-12T02:00:00.000Z') => ({
  meetingId: id,
  title,
  heldAt,
});

const baseCvLabels = {
  title: 'Khách nói gì tháng này',
  heading: 'Tổng hợp cuộc họp khách',
  meetingsRead: '3 cuộc họp khách',
  meetingsCount: (count: number) => `Có trong ${count} cuộc họp`,
  termHit: (term: string, count: number) => `${term}: ${count} lần`,
  cut: 'Chỉ xét phần đầu.',
  dropped: 'Đã bỏ ý không đạt kiểm tra.',
};

const basePsLabels = {
  title: 'Tóm tắt tiến độ dự án',
  heading: 'Tiến độ dự án',
  meetingsRead: '3 cuộc họp',
  decidedHeading: 'Đã quyết',
  riskHeading: 'Có thể rủi ro',
  timelineHeading: 'Quyết định theo cuộc họp',
  openHeading: 'Còn mở',
  meetingsCount: (count: number) => `Có trong ${count} cuộc họp`,
  more: (count: number) => `+${count} mục khác`,
  cut: 'Mới đọc phần đầu.',
  dropped: 'Đã bỏ ý không đạt kiểm tra.',
};

describe('meeting-rollups-workbench Unicode & NFC sanitization (#10704)', () => {
  it('normalizes Vietnamese NFD to NFC, strips Cc/Cf/tags/line-sep/lone surrogates, and preserves valid emoji', () => {
    const nfdVietnamese = 'Báo giá khách hàng Đợt 1'.normalize('NFD');
    const obfuscatedUuid = `${LEAK_UUID.slice(0, 9)}\u200B${LEAK_UUID.slice(9, 14)}\u{E0041}${LEAK_UUID.slice(14)}`;
    const dirty =
      `\uFEFF${nfdVietnamese}\u200B\u200C\u200D\u200E\u200F\u061C\u2060\u00AD` +
      `\u202A\u202E\u2066\u2069\u{E0001}\u{E007F}` +
      `\u0000\u0007\u001B\u007F\u009F` +
      `\u2028ưu đãi\u2029quý\u00851 ` +
      `\uD800lone\uDC00pair\uDC00\uD800split\uD800\u200B\uDC00 (${obfuscatedUuid}) 📌😀`;

    const cleaned = sanitizeRollupText(dirty);
    expect(cleaned).toBe('Báo giá khách hàng Đợt 1 ưu đãi quý 1 lonepairsplit 📌😀');
    expect(cleaned).toBe(cleaned.normalize('NFC'));
    expect(cleaned).not.toMatch(/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029\u{E0000}-\u{E007F}]/u);
    expect(cleaned).not.toContain(LEAK_UUID);
  });

  it('returns empty string for null, undefined, and non-string runtime values without throwing', () => {
    expect(sanitizeRollupText(null)).toBe('');
    expect(sanitizeRollupText(undefined)).toBe('');
    expect(sanitizeRollupText(12345 as unknown as string)).toBe('');
    expect(sanitizeRollupText({ text: 'x' } as unknown as string)).toBe('');
    expect(sanitizeRollupText(['x'] as unknown as string)).toBe('');
    expect(sanitizeRollupText('\u200B\u200C\u202E\uFEFF\u{E0001}\uDC00\uD800\uD800\u200B\uDC00')).toBe('');
  });
});

describe('meeting-rollups-workbench Customer Voice term summary, total hits, and Vietnamese filtering (#10704)', () => {
  it('merges NFD and NFC Vietnamese terms across and within rows and skips blank/invisible-only terms', () => {
    const nfdGia = 'giá'.normalize('NFD');
    const nfcGia = 'giá'.normalize('NFC');
    expect(nfdGia).not.toBe(nfcGia);

    const rows: CustomerVoiceTermsRow[] = [
      {
        ...meetingRef(MEETING_1, 'Họp khách Minh Anh'),
        hits: [
          { term: ` ${nfdGia}\u200B `, count: 2 },
          { term: `${nfcGia}\u202E`, count: 1 },
          { term: '\u200B\u200C\uFEFF\u{E0001}   ', count: 9 },
          { term: `(${LEAK_UUID})`, count: 4 },
        ],
      },
      {
        ...meetingRef(MEETING_2, 'Họp khách Đại Phát'),
        hits: [
          { term: nfcGia, count: 3 },
          { term: 'tiến độ'.normalize('NFD'), count: 2 },
        ],
      },
    ];

    const summary = customerVoiceTermSummary(rows);
    expect(summary).toEqual([
      { term: 'giá', totalHits: 6, meetingCount: 2 },
      { term: 'tiến độ', totalHits: 2, meetingCount: 1 },
    ]);
    expect(summary[0]?.term).toBe('giá'.normalize('NFC'));
    expect(summary[1]?.term).toBe('tiến độ'.normalize('NFC'));
    expect(customerVoiceTotalHits(rows)).toBe(8);
    expect(summary.reduce((sum, entry) => sum + entry.totalHits, 0)).toBe(customerVoiceTotalHits(rows));
  });

  it('guards NaN, Infinity, negative, fractional, and overflowing counts with deterministic sorting', () => {
    const rows: CustomerVoiceTermsRow[] = [
      {
        ...meetingRef(MEETING_1, 'Họp 1'),
        hits: [
          { term: 'alpha', count: Number.NaN },
          { term: 'beta', count: Number.POSITIVE_INFINITY },
          { term: 'gamma', count: -7 },
          { term: 'delta', count: 2.9 },
          { term: 'epsilon', count: Number.NEGATIVE_INFINITY },
        ],
      },
      {
        ...meetingRef(MEETING_2, 'Họp 2'),
        hits: [
          { term: 'alpha', count: Number.NaN },
          { term: 'delta', count: 1.8 },
          { term: 'gamma', count: 2 },
        ],
      },
    ];

    const summary = customerVoiceTermSummary(rows);
    expect(summary).toEqual([
      { term: 'delta', totalHits: 3, meetingCount: 2 },
      { term: 'gamma', totalHits: 2, meetingCount: 2 },
      { term: 'alpha', totalHits: 0, meetingCount: 2 },
      { term: 'beta', totalHits: 0, meetingCount: 1 },
      { term: 'epsilon', totalHits: 0, meetingCount: 1 },
    ]);
    expect(customerVoiceTotalHits(rows)).toBe(5);

    const overflowRows: CustomerVoiceTermsRow[] = [
      {
        ...meetingRef(MEETING_1, 'Họp tràn'),
        hits: [
          { term: 'lớn', count: Number.MAX_SAFE_INTEGER },
          { term: 'lớn', count: 10 },
        ],
      },
    ];
    expect(customerVoiceTermSummary(overflowRows)).toEqual([
      { term: 'lớn', totalHits: Number.MAX_SAFE_INTEGER, meetingCount: 1 },
    ]);
    expect(customerVoiceTotalHits(overflowRows)).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('matches NFD rows against NFC selectedTerm and vice versa, and falls back when selectedTerm sanitizes to empty', () => {
    const nfdGia = 'giá'.normalize('NFD');
    const nfcGia = 'giá'.normalize('NFC');
    const rows: CustomerVoiceTermsRow[] = [
      {
        ...meetingRef(MEETING_1, 'Họp khách Minh Anh'.normalize('NFD')),
        hits: [{ term: nfdGia, count: 2 }],
      },
      {
        ...meetingRef(MEETING_2, 'Họp khách Đại Phát'),
        hits: [{ term: nfcGia, count: 1 }],
      },
      {
        ...meetingRef(MEETING_3, 'Họp khách Hưng Thịnh'),
        hits: [{ term: 'giao hàng', count: 3 }],
      },
    ];

    // NFC chip matches both NFD and NFC rows.
    const matchedByNfc = filterCustomerVoiceTermRows(rows, '', nfcGia);
    expect(matchedByNfc.map((row) => row.meetingId)).toEqual([MEETING_1, MEETING_2]);

    // NFD chip with surrounding invisible chars matches both rows too.
    const matchedByNfd = filterCustomerVoiceTermRows(rows, '', ` ${nfdGia}\u200B\u202E `);
    expect(matchedByNfd.map((row) => row.meetingId)).toEqual([MEETING_1, MEETING_2]);

    // Combined with diacritic-insensitive query.
    const combined = filterCustomerVoiceTermRows(rows, 'minh\u200B anh', nfcGia);
    expect(combined.map((row) => row.meetingId)).toEqual([MEETING_1]);

    // Blank / invisible-only selectedTerm falls back cleanly to unscoped rows.
    expect(filterCustomerVoiceTermRows(rows, '', '   \u200B\u202E   ')).toHaveLength(3);
    expect(filterCustomerVoiceTermRows(rows, 'giao hang', '\uFEFF')).toHaveLength(1);
    expect(filterCustomerVoiceTermRows(rows, '', 'không có')).toEqual([]);
  });
});

describe('meeting-rollups-workbench counts & report formatters resilience (#10704)', () => {
  it('guards NaN, Infinity, negative, and overflowing more counts in countProjectStatusRowItems', () => {
    const rows: ProjectStatusRow[] = [
      { ...meetingRef(MEETING_1, 'Họp 1'), texts: ['Việc 1', 'Việc 2'], more: Number.NaN },
      { ...meetingRef(MEETING_2, 'Họp 2'), texts: ['Việc 3'], more: Number.POSITIVE_INFINITY },
      { ...meetingRef(MEETING_3, 'Họp 3'), texts: ['Việc 4'], more: -10 },
      { ...meetingRef(MEETING_1, 'Họp 4'), texts: [], more: 3.9 },
    ];
    expect(countProjectStatusRowItems(rows)).toBe(7);

    const saturated: ProjectStatusRow[] = [
      { ...meetingRef(MEETING_1, 'Họp lớn'), texts: ['Việc 1', 'Việc 2'], more: Number.MAX_SAFE_INTEGER },
    ];
    expect(countProjectStatusRowItems(saturated)).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('never prints NaN/Infinity and recovers from throwing or invalid formatDate in Customer Voice reports (Vy & Rules)', () => {
    const throwingDate = (iso: string): string => {
      if (iso === 'bad-date') throw new RangeError('Invalid time value');
      if (iso === 'invalid-output') return 'Invalid Date';
      if (iso === 'nan-output') return 'NaN';
      return iso.slice(0, 10);
    };

    const vyReport = formatCustomerVoiceReport(
      { by: 'vy', cut: true, dropped: Number.POSITIVE_INFINITY },
      {
        visibleThemes: [
          {
            text: 'Khách hỏi chiết khấu'.normalize('NFD') + '\u200B\uD800',
            meetings: [meetingRef(MEETING_1, `Họp Minh Anh ${LEAK_UUID}`)],
            count: Number.NaN,
          },
        ],
        visibleTerms: [],
        formatDate: throwingDate,
        labels: baseCvLabels,
      },
    );
    expect(vyReport).toContain('1. Khách hỏi chiết khấu');
    expect(vyReport).toContain('Có trong 0 cuộc họp (Họp Minh Anh)');
    expect(vyReport).toContain('Chỉ xét phần đầu.');
    expect(vyReport).not.toContain('Đã bỏ ý không đạt kiểm tra.');
    expect(vyReport).not.toContain('NaN');
    expect(vyReport).not.toContain('Infinity');
    expect(vyReport).toBe(vyReport.normalize('NFC'));

    // Rules mode (AI off): throwing date falls back to sanitized raw date, Infinity/negative counts become 0.
    const rulesReport = formatCustomerVoiceReport(
      { by: 'rules', cut: false, dropped: Number.NaN },
      {
        visibleThemes: [],
        visibleTerms: [
          {
            ...meetingRef(MEETING_1, 'Họp khách A', 'bad-date'),
            hits: [
              { term: 'gia\u0301', count: Number.POSITIVE_INFINITY },
              { term: '\u200B\u202E', count: 5 },
              { term: 'tiến độ', count: -3 },
            ],
          },
          {
            ...meetingRef(MEETING_2, 'Họp khách B', 'invalid-output'),
            hits: [{ term: 'hợp đồng', count: 2.7 }],
          },
          {
            ...meetingRef(MEETING_2, 'Họp khách D', 'nan-output'),
            hits: [{ term: 'hợp đồng', count: 1 }],
          },
          {
            ...meetingRef(MEETING_3, 'Họp khách E', 'Invalid Date'),
            hits: [{ term: 'bảo hành', count: 1 }],
          },
          {
            ...meetingRef(MEETING_3, 'Họp khách F', 'NaN'),
            hits: [{ term: 'chiết khấu', count: 1 }],
          },
          {
            ...meetingRef(MEETING_3, 'Họp khách C', `(${LEAK_UUID})\u202E`),
            hits: [{ term: 'giao hàng', count: 1 }],
          },
        ],
        formatDate: throwingDate,
        labels: baseCvLabels,
      },
    );
    expect(rulesReport).toContain('- Họp khách A (bad-date): giá: 0 lần; tiến độ: 0 lần');
    expect(rulesReport).toContain('- Họp khách B (invalid-output): hợp đồng: 2 lần');
    expect(rulesReport).toContain('- Họp khách D (nan-output): hợp đồng: 1 lần');
    expect(rulesReport).toContain('- Họp khách E: bảo hành: 1 lần');
    expect(rulesReport).toContain('- Họp khách F: chiết khấu: 1 lần');
    expect(rulesReport).toContain('- Họp khách C: giao hàng: 1 lần');
    expect(rulesReport).not.toContain('Invalid Date');
    expect(rulesReport).not.toContain('NaN');
    expect(rulesReport).not.toContain('Infinity');
    expect(rulesReport).not.toContain(LEAK_UUID);
    expect(rulesReport).not.toContain('Đã bỏ ý không đạt kiểm tra.');
  });

  it('never prints NaN/Infinity for more/dropped/count and recovers from throwing formatDate in Project Status reports', () => {
    const throwingDate = (iso: string): string => {
      if (iso === 'bad-iso') throw new RangeError('bad date');
      if (iso === 'returns-null') return null as unknown as string;
      return iso.slice(0, 10);
    };

    const vyReport = formatProjectStatusReport(
      { by: 'vy', cut: true, dropped: -4 },
      {
        visibleDecided: [
          {
            text: 'Chốt mốc bàn giao'.normalize('NFD') + '\u{E0001}\uDC00',
            meetings: [meetingRef(MEETING_1, 'Họp khởi động', 'bad-iso')],
            count: Number.POSITIVE_INFINITY,
          },
        ],
        visibleRisks: [
          {
            text: 'Thiếu nhân sự kiểm thử',
            meetings: [meetingRef(MEETING_2, 'Họp tuần 2', 'returns-null')],
            count: -2,
          },
        ],
        visibleTimeline: [],
        visibleOpen: [
          {
            ...meetingRef(MEETING_1, 'Họp khởi động', 'bad-iso'),
            texts: ['Gửi tài liệu\u2028mới'],
            more: Number.POSITIVE_INFINITY,
          },
        ],
        formatDate: throwingDate,
        labels: basePsLabels,
      },
    );
    expect(vyReport).toContain('1. Chốt mốc bàn giao\n  Có trong 0 cuộc họp (Họp khởi động (bad-iso))');
    expect(vyReport).toContain('1. Thiếu nhân sự kiểm thử\n  Có trong 0 cuộc họp (Họp tuần 2 (returns-null))');
    expect(vyReport).toContain('- Họp khởi động (bad-iso)\n  * Gửi tài liệu mới');
    expect(vyReport).not.toContain('mục khác');
    expect(vyReport).not.toContain('Đã bỏ ý không đạt kiểm tra.');
    expect(vyReport).not.toContain('NaN');
    expect(vyReport).not.toContain('Infinity');
    expect(vyReport).toBe(vyReport.normalize('NFC'));

    // Rules mode (AI off): positive finite fractional more floors cleanly; NaN/negative more omitted.
    const rulesReport = formatProjectStatusReport(
      { by: 'rules', cut: false, dropped: 2 },
      {
        visibleDecided: [],
        visibleRisks: [],
        visibleTimeline: [
          {
            ...meetingRef(MEETING_1, 'Họp nghiệm thu', '2026-12-12T02:00:00.000Z'),
            texts: ['Chốt thiết kế'],
            more: 3.8,
          },
          {
            ...meetingRef(MEETING_2, 'Họp rà soát', 'bad-iso'),
            texts: ['Cập nhật báo giá'],
            more: Number.NaN,
          },
        ],
        visibleOpen: [],
        formatDate: throwingDate,
        labels: basePsLabels,
      },
    );
    expect(rulesReport).toContain('- Họp nghiệm thu (2026-12-12)\n  * Chốt thiết kế\n  * +3 mục khác');
    expect(rulesReport).toContain('- Họp rà soát (bad-iso)\n  * Cập nhật báo giá');
    expect(rulesReport).toContain('Đã bỏ ý không đạt kiểm tra.');
    expect(rulesReport).not.toContain('NaN');
    expect(rulesReport).not.toContain('Infinity');
  });

  it('guards null, undefined, and malformed non-array runtime inputs across all exported helpers', () => {
    const badArray = null as unknown as never[];
    const badQuery = null as unknown as string;

    expect(filterCustomerVoiceThemes(badArray, badQuery)).toEqual([]);
    expect(
      filterCustomerVoiceThemes(
        [
          null as unknown as CustomerVoiceTheme,
          { text: 'Báo giá', meetings: null as unknown as CustomerVoiceTheme['meetings'], count: 1 },
        ],
        'bao gia',
      ),
    ).toHaveLength(1);

    expect(customerVoiceTermSummary(badArray)).toEqual([]);
    expect(
      customerVoiceTermSummary([
        null as unknown as CustomerVoiceTermsRow,
        {
          ...meetingRef(MEETING_1, 'Họp lỗi'),
          hits: null as unknown as CustomerVoiceTermsRow['hits'],
        },
        {
          ...meetingRef(MEETING_2, 'Họp hợp lệ'),
          hits: [null as unknown as CustomerVoiceTermsRow['hits'][number], { term: 'giá', count: 2 }],
        },
      ]),
    ).toEqual([{ term: 'giá', totalHits: 2, meetingCount: 1 }]);

    expect(filterCustomerVoiceTermRows(badArray, badQuery, null)).toEqual([]);
    expect(
      filterCustomerVoiceTermRows(
        [
          null as unknown as CustomerVoiceTermsRow,
          { ...meetingRef(MEETING_1, 'Họp A'), hits: null as unknown as CustomerVoiceTermsRow['hits'] },
        ],
        'hop a',
        null,
      ),
    ).toHaveLength(1);

    expect(customerVoiceTotalHits(badArray)).toBe(0);
    expect(countProjectStatusRowItems(badArray)).toBe(0);
    expect(
      countProjectStatusRowItems([
        null as unknown as ProjectStatusRow,
        { ...meetingRef(MEETING_1, 'Họp'), texts: null as unknown as string[], more: 2 },
        { ...meetingRef(MEETING_2, 'Họp 2'), texts: [null as unknown as string, 'Gửi hợp đồng'], more: 1 },
      ]),
    ).toBe(4);

    expect(projectStatusSearchableCount(null as unknown as ProjectStatusAnswer)).toBe(0);
    expect(
      projectStatusSearchableCount({
        by: 'vy',
        why: null,
        decided: null as unknown as ProjectStatusPoint[],
        risks: [null as unknown as ProjectStatusPoint],
        timeline: [],
        open: [
          null as unknown as ProjectStatusRow,
          { ...meetingRef(MEETING_1, 'Họp'), texts: null as unknown as string[], more: 0 },
        ],
        meetings: 1,
        facts: 1,
        offered: 1,
        cut: false,
        dropped: 0,
      }),
    ).toBe(1);

    expect(filterProjectStatusPoints(badArray, badQuery)).toEqual([]);
    expect(
      filterProjectStatusPoints(
        [
          null as unknown as ProjectStatusPoint,
          { text: 'Chốt gói', meetings: null as unknown as ProjectStatusPoint['meetings'], count: 1 },
        ],
        'chot goi',
      ),
    ).toHaveLength(1);

    expect(filterProjectStatusRows(badArray, badQuery)).toEqual([]);
    expect(
      filterProjectStatusRows(
        [
          null as unknown as ProjectStatusRow,
          {
            ...meetingRef(MEETING_1, 'Họp khác'),
            texts: [null as unknown as string, 'Gửi hợp đồng'],
            more: 2,
          },
        ],
        'hop dong',
      ),
    ).toEqual([{ ...meetingRef(MEETING_1, 'Họp khác'), texts: ['Gửi hợp đồng'], more: 0 }]);

    expect(
      formatCustomerVoiceReport(null as unknown as CustomerVoiceAnswer, {
        visibleThemes: badArray,
        visibleTerms: badArray,
        formatDate: undefined as unknown as (iso: string) => string,
        labels: baseCvLabels,
      }),
    ).toBe('');

    expect(
      formatCustomerVoiceReport(
        { by: 'vy', cut: false, dropped: 0 },
        {
          visibleThemes: [{ text: 'Giá', meetings: [], count: 1 }],
          visibleTerms: [],
          formatDate: (iso) => iso,
          labels: null as unknown as typeof baseCvLabels,
        },
      ),
    ).toBe('');

    expect(
      formatProjectStatusReport(
        { by: 'rules', cut: false, dropped: 0 },
        {
          visibleDecided: [],
          visibleRisks: [],
          visibleTimeline: [],
          visibleOpen: [{ ...meetingRef(MEETING_1, 'Họp'), texts: ['Việc 1'], more: 1 }],
          formatDate: (iso) => iso,
          labels: null as unknown as typeof basePsLabels,
        },
      ),
    ).toBe('');

    const recoveredProjectReport = formatProjectStatusReport(
      { by: 'rules', cut: false, dropped: 0 },
      {
        visibleDecided: badArray,
        visibleRisks: badArray,
        visibleTimeline: badArray,
        visibleOpen: [{ ...meetingRef(MEETING_1, 'Họp mở'), texts: ['Gửi báo giá'], more: 2 }],
        formatDate: undefined as unknown as (iso: string) => string,
        labels: {
          ...basePsLabels,
          more: (() => {
            throw new Error('label failed');
          }) as unknown as (count: number) => string,
        },
      },
    );
    expect(recoveredProjectReport).toContain('- Họp mở (2026-12-12T02:00:00.000Z)\n  * Gửi báo giá');
    expect(recoveredProjectReport).not.toContain('label failed');
  });
});
