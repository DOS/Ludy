// SPDX-License-Identifier: AGPL-3.0-only
// Hardening unit tests for Ludy Mobile L30 deterministic transcript filters (issue #10732):
// Gregorian calendar validation, invisible/bidi/surrogate sanitization, prototype-safe lookups,
// runtime array guards, ReDoS bounds, YYYY/MM/DD bare-figure scrubbing, and VN/EN parity.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  filterCounts,
  filterTranscriptSegments,
  hasDate,
  hasFigure,
  LINE_FILTERS,
  lineMatches,
  looksLikeQuestion,
  type LineFilter,
} from '../src/screens/meetings/transcript-filters.ts';

const MOBILE_ROOT = join(import.meta.dirname, '..');

describe('mobile transcript-filters hardening (#10732): invisible, bidi, control, and lone-surrogate sanitization', () => {
  it('strips ZWSP, ZWNJ, ZWJ, soft hyphen, BOM, bidi marks/isolates, Unicode tags, and lone surrogates without splitting tokens', () => {
    // Question detection with embedded invisible/format/surrogate chars and trailing bidi mark
    expect(looksLikeQuestion('Chi phí triển khai ba\u200Bo nhiêu')).toBe(true);
    expect(looksLikeQuestion('Chi phí bao \u200Bnhi\u00ADêu')).toBe(true);
    expect(looksLikeQuestion('Anh gửi báo giá chưa?\u200E')).toBe(true);
    expect(looksLikeQuestion('Chốt phương án?\u200F\u202E\u2066\uFEFF')).toBe(true);
    expect(looksLikeQuestion('Khi\u200C nào\u200D giao hàng\u061C')).toBe(true);
    expect(looksLikeQuestion('\u{E0041}Bao\u2069 nhiêu\ud800 tiền\udc00')).toBe(true);
    expect(looksLikeQuestion('b\u{E0000}a\u{E0005}o nhiêu')).toBe(true);
    // NFD combining mark separated by ZWSP recombines cleanly to NFC
    expect(looksLikeQuestion('Gia\u0301 ba\u200Bo nhie\u200B\u0302u')).toBe(true);

    // Figures with embedded invisible/format/surrogate chars
    expect(hasFigure('Giảm thêm 15\u200B% cho đơn đầu tiên.')).toBe(true);
    expect(hasFigure('Báo giá 2.500\u200B.000\u00ADđ chưa VAT.')).toBe(true);
    expect(hasFigure('Ngân sách hai tri\u00ADệu rưỡi\u200E.')).toBe(true);
    expect(hasFigure('\uFEFF$\u200C500\ud800 cho gói năm.\udc00')).toBe(true);

    // Dates with embedded invisible/format/surrogate chars
    expect(hasDate('Họp lại th\u200Bứ 2 lúc 9h.')).toBe(true);
    expect(hasDate('Họp lại thứ \u200B2 lúc 9h.')).toBe(true);
    expect(hasDate('Chốt trước 15/\u200B12/2026\u200E.')).toBe(true);
    expect(hasDate('Due by Dec\u00ADember 15th\u2066.')).toBe(true);
    expect(hasDate('Hạn ch\u200Do\u0301t tuần sau\ud800.')).toBe(true);
  });

  it('converts whitespace control chars to spaces and strips non-whitespace controls', () => {
    expect(looksLikeQuestion('Anh gửi\nbáo giá\tchưa')).toBe(true);
    expect(looksLikeQuestion('Xong rồi.\r\nKhi nào giao?')).toBe(true);
    expect(looksLikeQuestion('Họp xong.\u2028Bao nhiêu\u2029vậy')).toBe(true);
    expect(hasDate('Họp\tthứ\n2')).toBe(true);
    expect(hasFigure('Chi phí\u0000 15\u0007%')).toBe(true);
    expect(looksLikeQuestion('ba\u0000o nhiêu')).toBe(true);
  });

  it('preserves false-positive guards after sanitization and handles invisible-only or non-string inputs', () => {
    expect(looksLikeQuestion('A\u200BI hỗ trợ tóm tắt nhanh lắm.')).toBe(false);
    expect(looksLikeQuestion('\ud800Ai cũng biết kế hoạch này rồi.\udc00')).toBe(false);
    expect(looksLikeQuestion('Không\u200E ai phản đối đề xuất này.')).toBe(false);
    expect(hasDate('Hỗ trợ khách hàng 24\u200B/7 không nghỉ.')).toBe(false);

    const emptyPoisoned = '\u200B\u200C\u200D\u00AD\uFEFF\u200E\u202E\u2066\u{E0041}\ud800\udc00\u0000\t\n';
    expect(looksLikeQuestion(emptyPoisoned)).toBe(false);
    expect(hasFigure(emptyPoisoned)).toBe(false);
    expect(hasDate(emptyPoisoned)).toBe(false);

    for (const bad of [null, undefined, 123, {}, []]) {
      expect(looksLikeQuestion(bad as unknown as string)).toBe(false);
      expect(hasFigure(bad as unknown as string)).toBe(false);
      expect(hasDate(bad as unknown as string)).toBe(false);
    }
  });
});

describe('mobile transcript-filters hardening (#10732): Gregorian calendar date validation', () => {
  it('rejects impossible DMY and ISO YMD dates including non-leap Feb 29 while allowing valid leap years', () => {
    const impossibleNumeric = [
      'Họp vào 31/02/2026.',
      'Chốt vào 30/02/2026.',
      'Gửi vào 29/02/2025.',
      'Gửi vào 29/02/25.',
      'Lịch sử 29/02/1900.',
      'Dự kiến 29/02/2100.',
      'Kỳ 31/04/2026.',
      'Kỳ 31/06/2026.',
      'Kỳ 31/09/2026.',
      'Kỳ 31/11/2026.',
      'Ngày 31/02/2026 kiểm tra.',
      'Ngày 29/02/2025 kiểm tra.',
      'Ngày 31-02-2026 kiểm tra.',
      'Ngày 31.04.2026 kiểm tra.',
      'Mốc 2026-02-31.',
      'Mốc 2026-02-29.',
      'Mốc 2026/02/31.',
      'Mốc 2026.04.31.',
      'Mốc 00/05/2026.',
      'Mốc 15/00/2026.',
      'Mốc 15/13/2026.',
      'Mốc 15/12/0000.',
      'Mốc 0000-01-01.',
      'Máy chủ 10.12.20.30 đang chạy.',
    ];
    for (const line of impossibleNumeric) {
      expect(hasDate(line), line).toBe(false);
    }

    const validNumeric = [
      'Họp vào 29/02/2024.',
      'Họp vào 29/02/2028.',
      'Họp vào 29/02/24.',
      'Họp vào 29/02/2000.',
      'Họp vào 29/02/00.',
      'Kỳ thanh toán 15/12/2026.',
      'Kỳ thanh toán 15-12-2026.',
      'Kỳ thanh toán 15.12.2026.',
      'Kỳ thanh toán 30/04/2026.',
      'Kỳ thanh toán 31/12/2026.',
      'Mốc 2024-02-29.',
      'Mốc 2026-12-15.',
      'Mốc 2024/02/29.',
      'Mốc 2026/12/15.',
      'Mốc 2026.12.15.',
      'Ngày 29/02/2024 kiểm tra.',
    ];
    for (const line of validNumeric) {
      expect(hasDate(line), line).toBe(true);
    }
  });

  it('rejects impossible slash dates without year while keeping valid slash dates and Feb 29', () => {
    for (const impossible of [
      'Mốc 31/02 nhé.',
      'Mốc 30/02 nhé.',
      'Mốc 31/04 nhé.',
      'Mốc 31/06 nhé.',
      'Mốc 31/09 nhé.',
      'Mốc 31/11 nhé.',
      'Ngày 31/02 kiểm tra.',
      'Mùng 31/02 kiểm tra.',
      'Mồng 31/04 kiểm tra.',
      'Vào 31/04 chốt.',
      'Hỗ trợ 24/7 cho khách.',
      'Tỷ lệ 10/10 người hài lòng.',
      'Mất 1/2 ngày để xử lý.',
    ]) {
      expect(hasDate(impossible), impossible).toBe(false);
    }

    for (const valid of [
      'Mốc 29/02 nhé.',
      'Giao trước 20/10 nhé.',
      'Chốt vào 15/12.',
      'Hẹn ngày 5/12.',
      'Họp mùng 5/12 nhé.',
      'Họp mồng 5/12 nhé.',
      'Hoàn tất 30/04.',
      'Hoàn tất 30/06.',
      'Hoàn tất 30/09.',
      'Hoàn tất 30/11.',
    ]) {
      expect(hasDate(valid), valid).toBe(true);
    }
  });

  it('enforces real ranges on Vietnamese ngày/mùng/mồng, tháng, quý, DD tháng MM, and thứ patterns', () => {
    const impossibleVi = [
      'Họp ngày 0.',
      'Họp ngày 00.',
      'Họp ngày 32.',
      'Họp ngày 39.',
      'Mùng 0 đi lễ.',
      'Mồng 32 khai trương.',
      'Báo cáo tháng 0.',
      'Báo cáo tháng 00.',
      'Báo cáo tháng 13.',
      'Báo cáo tháng 99.',
      'Kế hoạch quý 0.',
      'Kế hoạch quý 00.',
      'Kế hoạch quý 5.',
      'Kế hoạch quý 12.',
      'Kế hoạch quý năm.',
      'Chốt 31 tháng 2.',
      'Chốt ngày 31 tháng 2.',
      'Chốt 39 tháng 19.',
      'Chốt 0 tháng 5.',
      'Chốt 31 tháng 4.',
      'Chốt 31 tháng hai.',
      'Chốt 31 tháng mười một.',
      'Chốt 29 tháng 2 năm 2025.',
      'Chốt ngày 29 tháng 2 năm 2025.',
      'Chốt 29 tháng 2 năm 20250.',
      'Họp ngày 15 tháng 100.',
      'Họp thứ 1.',
      'Họp thứ 8.',
      'Họp thứ 0.',
    ];
    for (const line of impossibleVi) {
      expect(hasDate(line), line).toBe(false);
    }

    const validVi = [
      'Họp ngày 1.',
      'Họp ngày 15.',
      'Họp ngày 31.',
      'Mùng 5 khai xuân.',
      'Mồng 10 gửi hàng.',
      'Triển khai ngày 15-20.',
      'Báo cáo tháng 1.',
      'Báo cáo tháng 12.',
      'Báo cáo tháng một.',
      'Báo cáo tháng mười hai.',
      'Họp lúc 9:30 tháng 2.',
      'Họp lúc 9:45 tháng 6.',
      'Tổng cộng 12.50 tháng 3.',
      'Tỷ lệ 1/50 tháng 2.',
      'Mã 1-45 tháng 2.',
      'Kế hoạch quý 1.',
      'Kế hoạch quý 3.',
      'Kế hoạch quý 4.',
      'Kế hoạch quý tư.',
      'Chốt 15 tháng 12.',
      'Chốt ngày 15 tháng 12.',
      'Chốt 29 tháng 2.',
      'Chốt 29 tháng 2 năm 2024.',
      'Chốt 15 tháng hai.',
      'Chốt 30 tháng mười một.',
      'Họp thứ 2.',
      'Họp thứ 7.',
    ];
    for (const line of validVi) {
      expect(hasDate(line), line).toBe(true);
    }
  });

  it('enforces real day-for-month ranges on English month-day pairs', () => {
    const impossibleEn = [
      'Ship on February 31.',
      'Ship on Feb 29, 2025.',
      'Ship on Feb 29, 20250.',
      'Ship on 29 Feb 2025.',
      'Review Apr 39.',
      'Review Apr 31.',
      'Review 31st Apr.',
      'Launch 0th May.',
      'Launch May 0th.',
      'Launch 32nd May.',
      'Close September 31.',
      'Close June 31.',
      'Close Nov 31.',
    ];
    for (const line of impossibleEn) {
      expect(hasDate(line), line).toBe(false);
    }

    const validEn = [
      'Ship on February 29.',
      'Ship on Feb 29, 2024.',
      'Ship on 29 Feb 2024.',
      'Ship Feb 29 1500 units.',
      'Review Apr 30.',
      'Review 30th April.',
      'Launch 1st May.',
      'Due December 15th.',
      'Kickoff 15 December 2026.',
      'Close 31st Dec.',
    ];
    for (const line of validEn) {
      expect(hasDate(line), line).toBe(true);
    }
  });
});

describe('mobile transcript-filters hardening (#10732): prototype safety and runtime array guards', () => {
  const sampleSegments = [
    { id: 's1', text: 'Chi phí triển khai bao nhiêu?' },
    { id: 's2', text: 'Báo giá 2.500.000đ cho 10 người.' },
    { id: 's3', text: 'Chốt trước ngày 15/12/2026.' },
  ];

  it('fails closed on prototype-chain keys and unknown filters in lineMatches and filterTranscriptSegments', () => {
    const badFilters = [
      'toString',
      'constructor',
      '__proto__',
      'valueOf',
      'hasOwnProperty',
      'isPrototypeOf',
      '',
      'unknown',
      123,
    ];
    for (const key of badFilters) {
      expect(lineMatches(key as LineFilter, 'Bao nhiêu? 15% ngày 15/12/2026'), String(key)).toBe(false);
      expect(filterTranscriptSegments(sampleSegments, key as LineFilter), String(key)).toEqual([]);
    }

    expect(lineMatches(null as unknown as LineFilter, 'Bao nhiêu?')).toBe(false);
    expect(lineMatches(undefined as unknown as LineFilter, 'Bao nhiêu?')).toBe(false);

    // Null or undefined activeFilter still returns a shallow copy of all segments
    expect(filterTranscriptSegments(sampleSegments, null)).toEqual(sampleSegments);
    expect(filterTranscriptSegments(sampleSegments, null)).not.toBe(sampleSegments);
    expect(filterTranscriptSegments(sampleSegments, undefined as unknown as LineFilter | null)).toEqual(
      sampleSegments,
    );
  });

  it('handles null, undefined, non-array inputs, and malformed rows without throwing', () => {
    const emptyCounts = { question: 0, figure: 0, date: 0 };
    for (const nonArray of [null, undefined, {}, 'hello', 42, true]) {
      expect(filterCounts(nonArray as unknown as readonly { text: string }[])).toEqual(emptyCounts);
      expect(filterTranscriptSegments(nonArray as unknown as readonly { text: string }[], 'question')).toEqual([]);
      expect(filterTranscriptSegments(nonArray as unknown as readonly { text: string }[], null)).toEqual([]);
    }

    const mixedRows = [
      null,
      undefined,
      { text: 123 },
      { text: 'Bao nhiêu tiền?' },
      { text: '15/12/2026' },
    ] as unknown as readonly { text: string }[];
    expect(filterCounts(mixedRows)).toEqual({ question: 1, figure: 0, date: 1 });
    expect(filterTranscriptSegments(mixedRows, 'question')).toEqual([{ text: 'Bao nhiêu tiền?' }]);
  });
});

describe('mobile transcript-filters hardening (#10732): ReDoS bounds, YYYY/MM/DD figure scrubbing, and parity', () => {
  it('runs 4000-character repeated Vietnamese number-word inputs in linear time without backtracking', () => {
    const stressRepeated = 'một '.repeat(1000);
    const stressMixed = 'một hai ba bốn năm sáu bảy tám '.repeat(130);

    const start = performance.now();
    expect(hasFigure(stressRepeated)).toBe(false);
    expect(hasFigure(stressMixed)).toBe(false);
    expect(hasFigure(`${stressRepeated}triệu`)).toBe(true);
    const elapsedMs = performance.now() - start;

    expect(elapsedMs).toBeLessThan(1000);
    expect(hasFigure('Ngân sách hai triệu rưỡi.')).toBe(true);
    expect(hasFigure('Tổng dự toán năm trăm hai mươi nghìn.')).toBe(true);
  });

  it('scrubs YYYY/MM/DD and YYYY.MM.DD dates in bareFigure while keeping real bare figures', () => {
    expect(hasFigure('Hạn nộp hồ sơ là 2026/12/15.')).toBe(false);
    expect(hasFigure('Hạn nộp hồ sơ là 2026.12.15.')).toBe(false);
    expect(hasFigure('Hạn nộp hồ sơ là 2026-12-15.')).toBe(false);
    expect(hasFigure('Cuộc họp lúc 9:30 ngày 15/12/2026.')).toBe(false);
    expect(hasFigure('Kế hoạch mở rộng trong năm 2026.')).toBe(false);

    // Real figures remain detected even alongside ISO-slash or ISO-dot dates
    expect(hasFigure('Báo giá 2.500.000đ vào 2026/12/15.')).toBe(true);
    expect(hasFigure('Đơn hàng 1500 suất vào 2026.12.15.')).toBe(true);
    expect(hasFigure('Tổng chi phí 2026.50 cho đợt này.')).toBe(true);
    expect(hasFigure('Mã định mức là 1500 vào 2026/12/15.')).toBe(true);
  });

  it('preserves VN/EN behaviors and contains zero JS numeric coercion calls or em/en dashes in source', () => {
    expect([...LINE_FILTERS]).toEqual(['question', 'figure', 'date']);
    expect(looksLikeQuestion('AI hỗ trợ tóm tắt nhanh lắm.')).toBe(false);
    expect(looksLikeQuestion('Không ai phản đối kế hoạch này.')).toBe(false);
    expect(looksLikeQuestion('Bao nhiêu cũng được hết.')).toBe(false);
    expect(looksLikeQuestion('Dạ không.')).toBe(false);
    expect(hasDate('Trực tổng đài 24/7 cả cuối tuần?')).toBe(true);
    expect(hasDate('Trực tổng đài 24/7 cho khách VIP.')).toBe(false);

    const src = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/transcript-filters.ts'),
      'utf8',
    );
    expect(src.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
    expect(src).not.toMatch(/[\u2014\u2013]/);
    expect(src).not.toMatch(/\bNumber\s*\(/);
    expect(src).not.toMatch(/\bparseFloat\s*\(/);
    expect(src).not.toMatch(/\bparseInt\s*\(/);
  });
});

describe('mobile transcript-filters & transcript-search Hermes regex safety (#11151)', () => {
  it('contains zero ES2018 Unicode property escapes and zero regex lookbehinds in both source files', () => {
    for (const rel of [
      'src/screens/meetings/transcript-filters.ts',
      'src/screens/meetings/transcript-search.ts',
    ] as const) {
      const src = readFileSync(join(MOBILE_ROOT, rel), 'utf8');
      expect(src.startsWith('// SPDX-License-Identifier: AGPL-3.0-only'), rel).toBe(true);
      expect(src, `${rel} Unicode property escape`).not.toMatch(/\\[pP]\{/);
      expect(src, `${rel} regex lookbehind`).not.toMatch(/\(\?<[=!]/);
      expect(src, `${rel} em/en dash`).not.toMatch(/[\u2014\u2013]/);
    }
  });

  it('preserves sentence splitting, AI boundary checks, and 24/7 boundary checks without lookbehinds', () => {
    // Sentence splitting keeps decimals and times intact while splitting on . ! ? … + whitespace
    expect(looksLikeQuestion('Giá là 3.5 triệu. Anh có chốt không')).toBe(true);
    expect(looksLikeQuestion('Họp lúc 9:30...   Khi nào bắt đầu')).toBe(true);
    expect(looksLikeQuestion('Anh nói "chốt giá rồi đúng không?"')).toBe(true);
    expect(looksLikeQuestion('Tổng là 3.5 tỷ đồng.')).toBe(false);

    // AI boundary checks (uppercase standalone AI stripped, lowercase "ai" and attached tokens preserved)
    expect(looksLikeQuestion('AI của mình chạy nhanh lắm.')).toBe(false);
    expect(looksLikeQuestion('Dùng AI để tóm tắt biên bản.')).toBe(false);
    expect(looksLikeQuestion('AI hỗ trợ những gì?')).toBe(true);
    expect(looksLikeQuestion('AI, ai phụ trách việc này')).toBe(true);
    expect(looksLikeQuestion('Ai phụ trách hạng mục này')).toBe(true);
    expect(looksLikeQuestion('😀AI😀 rất tiện.')).toBe(false);
    expect(looksLikeQuestion('AI2 đang chạy ổn.')).toBe(false);

    // 24/7 boundary checks (standalone 24/7 ignored, full dates like 24/7/2026 kept)
    expect(hasDate('Trực tổng đài 24/7 nhé.')).toBe(false);
    expect(hasDate('Chốt hợp đồng vào 24/7/2026.')).toBe(true);
    expect(hasDate('Trực 24/7 từ thứ 2 nhé.')).toBe(true);
    expect(hasDate('😀24/7😀 hỗ trợ liên tục.')).toBe(false);
  });

  it('preserves currency, magnitude, quantity, and bare-figure boundary edge cases', () => {
    // Currency longest-first and right-boundary checks
    expect(hasFigure('Chi phí là 500 đồng.')).toBe(true);
    expect(hasFigure('Báo giá 500 đô la Mỹ.')).toBe(true);
    expect(hasFigure('Báo giá 500 đô.')).toBe(true);
    expect(hasFigure('Giá 500đ.')).toBe(true);
    expect(hasFigure('Giá 500₫.')).toBe(true);
    expect(hasFigure('Phí 500 euros.')).toBe(true);
    expect(hasFigure('Phí 500 eur.')).toBe(true);
    expect(hasFigure('100đ500đ')).toBe(true);
    expect(hasFigure('Góc nghiêng 50độ thôi.')).toBe(false);
    expect(hasFigure('Mua 50đôi giày.')).toBe(false);
    expect(hasFigure('Mã 50đx.')).toBe(false);
    expect(hasFigure('Mã 50₫abc.')).toBe(false);
    expect(hasFigure('Mã 50eurox.')).toBe(false);

    // Magnitude and Vietnamese word-magnitude boundaries (including NFD input)
    expect(hasFigure('Giá 2tr5 nhé.')).toBe(true);
    expect(hasFigure('Mã 2tra nhé.')).toBe(false);
    expect(hasFigure('Ngân sách một triệu5.')).toBe(true);
    expect(hasFigure('Mã một triệuabc.')).toBe(false);
    expect(hasFigure('Mã abamột triệu.')).toBe(false);
    expect(hasFigure('Ngân sách hai triệu rưỡi.'.normalize('NFD'))).toBe(true);
    expect(hasFigure('Chiết khấu mười phần trăm.'.normalize('NFD'))).toBe(true);
    expect(hasFigure('Mã amười phần trăm.')).toBe(false);
    expect(hasFigure('Diện tích 50 m².')).toBe(true);

    // Bare figure boundary trimming, long decimals, and 16-digit / ISO-date scrubbing
    expect(hasFigure('Mã a1.234 xong.')).toBe(true);
    expect(hasFigure('Mã 100.234a xong.')).toBe(true);
    expect(hasFigure('Hệ số 0.1234567890123456.')).toBe(true);
    expect(hasFigure('Tỷ giá 12.3456789012345678.')).toBe(true);
    expect(hasFigure('Mã a100b xong.')).toBe(false);
    expect(hasFigure('Số seri 1234567890123456 xong.')).toBe(false);
    expect(hasFigure('Mã 12026-12-15 xong.')).toBe(true);
    expect(hasFigure('Kế hoạch năm   2026 xong.')).toBe(false);
    expect(hasFigure('1 2 3 4 5 '.repeat(400))).toBe(false);
    expect(hasDate('1/2 '.repeat(1000))).toBe(false);
  });

  it('preserves Vietnamese and English date boundary and fallback edge cases', () => {
    expect(hasDate('Chốt 15 THÁNG MƯỜI MỘT NĂM 2024.')).toBe(true);
    expect(hasDate('Chốt 15 tháng 12 năm 2026.'.normalize('NFD'))).toBe(true);
    expect(hasDate('Họp 15 tháng 12 năm 2026a.')).toBe(true);
    expect(hasDate('Họp 15 tháng mười mộtabc.')).toBe(true);
    expect(hasDate('Chốt a39 December 15.')).toBe(true);
    expect(hasDate('Ship on Feb 29, 2025a.')).toBe(true);
    expect(hasDate('Họp athứ 2 thứ 3.')).toBe(true);
    expect(hasDate('Doanh số 100 tháng 2.')).toBe(true);
    expect(hasDate('Họp ngày 15 tháng 12a.')).toBe(true);
    expect(hasDate('😀15/12/2026😀')).toBe(true);
    expect(hasDate('Chốt 15/\u{1D173}12/2026')).toBe(true);
    expect(hasDate('Đơn hàng\u{1D173}15/12/2026')).toBe(false);
  });
});
