// SPDX-License-Identifier: AGPL-3.0-only
// Hardening regression tests for Web deterministic transcript filters (#10854):
// Gregorian calendar validation, Vietnamese day/month/quarter ranges, invisible/bidi/control/surrogate sanitization,
// ReDoS linear-time bounds, per-line & filterCounts caps, prototype-safe DETECTORS dispatch, and bareFigure year/ISO scrubbing.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  filterCounts,
  hasDate,
  hasFigure,
  LINE_FILTERS,
  lineMatches,
  looksLikeQuestion,
  MAX_FILTER_LINES,
  MAX_LINE_CHARS,
  type LineFilter,
} from '../src/lib/transcript-filters.ts';

const APP_ROOT = join(import.meta.dirname, '..');

describe('web transcript-filters hardening (#10854): Gregorian calendar & Vietnamese ranges', () => {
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
      'Mùng 15/12/2026 kiểm tra.',
      'Mồng 11-12-2026 kiểm tra.',
      'Mốc 2026-02-30.',
      'Mốc 2026-02-31.',
      'Mốc 2026-02-29.',
      'Mốc 2026/02/31.',
      'Mốc 2026.04.31.',
      'Mốc 00/05/2026.',
      'Mốc 15/00/2026.',
      'Mốc 15/13/2026.',
      'Mốc 15/12/0000.',
      'Mốc 0000-01-01.',
      'Mốc 15/12-2026.',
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
      'Mùng 10/12/2026 kiểm tra.',
      'Mồng 5-12-2026 kiểm tra.',
    ];
    for (const line of validNumeric) {
      expect(hasDate(line), line).toBe(true);
    }
  });

  it('rejects impossible slash dates without year while allowing valid slash dates and yearless Feb 29', () => {
    for (const impossible of [
      'Mốc 31/02 nhé.',
      'Mốc 30/02 nhé.',
      'Mốc 31/04 nhé.',
      'Mốc 31/06 nhé.',
      'Mốc 31/09 nhé.',
      'Mốc 31/11 nhé.',
      'Ngày 31/02 kiểm tra.',
      'Mùng 11/12 kiểm tra.',
      'Mùng 15/12 kiểm tra.',
      'Mồng 12/12 kiểm tra.',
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
      'Họp mồng 10/12 nhé.',
      'Hoàn tất 30/04.',
      'Hoàn tất 30/06.',
      'Hoàn tất 30/09.',
      'Hoàn tất 30/11.',
    ]) {
      expect(hasDate(valid), valid).toBe(true);
    }
  });

  it('enforces real Vietnamese ranges for ngày (1..31), mùng/mồng (1..10), tháng (1..12), quý (1..4 / một..bốn / I..IV), and D tháng M [năm YYYY]', () => {
    const impossibleVi = [
      'Họp ngày 0.',
      'Họp ngày 00.',
      'Họp ngày 32.',
      'Họp ngày 39.',
      'Mùng 0 đi lễ.',
      'Mùng 11 khai xuân.',
      'Mùng 15 khai trương.',
      'Mồng 0 đi lễ.',
      'Mồng 11 khai trương.',
      'Mồng 32 khai trương.',
      'Mùng 11 tháng 1.',
      'Mồng 15 tháng 2.',
      'Báo cáo tháng 0.',
      'Báo cáo tháng 00.',
      'Báo cáo tháng 13.',
      'Báo cáo tháng 99.',
      'Kế hoạch quý 0.',
      'Kế hoạch quý 00.',
      'Kế hoạch quý 5.',
      'Kế hoạch quý 12.',
      'Kế hoạch quý năm.',
      'Kế hoạch quý V.',
      'Kế hoạch quý VI.',
      'Kế hoạch quý IX.',
      'Kế hoạch quý X.',
      'Kế hoạch quý IIII.',
      'Cảm ơn quý vị.',
      'Chào quý khách.',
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
      'Chốt 29 tháng 2 năm 0000.',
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
      'Mùng 1 khai xuân.',
      'Mùng 5 khai xuân.',
      'Mồng 10 gửi hàng.',
      'Mùng 5 tháng 1.',
      'Mồng 10 tháng 2.',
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
      'Kế hoạch quý một.',
      'Kế hoạch quý bốn.',
      'Kế hoạch quý tư.',
      'Kế hoạch quý I.',
      'Kế hoạch quý II.',
      'Kế hoạch quý III.',
      'Kế hoạch quý IV.',
      'Kế hoạch quý iv.',
      'Chốt 15 tháng 12.',
      'Chốt ngày 15 tháng 12.',
      'Chốt 29 tháng 2.',
      'Chốt 29 tháng 2 năm 2024.',
      'Chốt 29 tháng 2 năm 2028.',
      'Chốt 15 tháng hai.',
      'Chốt 30 tháng mười một.',
      'Họp thứ 2.',
      'Họp thứ 7.',
    ];
    for (const line of validVi) {
      expect(hasDate(line), line).toBe(true);
    }
  });

  it('enforces real day-for-month ranges on English month-day forms', () => {
    const impossibleEn = [
      'Ship on Feb 31.',
      'Ship on February 31.',
      'Ship on April 31.',
      'Ship on Feb 29, 2025.',
      'Ship on Feb 29, 20250.',
      'Ship on 29 Feb 2025.',
      'Ship on Feb 29 2025.',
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

describe('web transcript-filters hardening (#10854): Unicode sanitization and non-string guards', () => {
  it('strips ZWSP, ZWNJ, ZWJ, soft hyphen, BOM, bidi marks/isolates, Unicode Tags, and lone surrogates', () => {
    // Question detection with mid-token invisible/format/surrogate chars and trailing ZWSP/bidi
    expect(looksLikeQuestion('Chi phí triển khai ba\u200Bo nhiêu')).toBe(true);
    expect(looksLikeQuestion('Chi phí bao \u200Bnhi\u00ADêu')).toBe(true);
    expect(looksLikeQuestion('Anh gửi báo giá chưa?\u200B')).toBe(true);
    expect(looksLikeQuestion('Anh gửi báo giá chưa?\u200E')).toBe(true);
    expect(looksLikeQuestion('Chốt phương án?\u200F\u202E\u2066\uFEFF')).toBe(true);
    expect(looksLikeQuestion('Khi\u200C nào\u200D giao hàng\u061C')).toBe(true);
    expect(looksLikeQuestion('\u{E0041}Bao\u2069 nhiêu\ud800 tiền\udc00')).toBe(true);
    expect(looksLikeQuestion('b\u{E0000}a\u{E007F}o nhiêu')).toBe(true);
    // NFD combining mark separated by ZWSP recombines cleanly to NFC
    expect(looksLikeQuestion('Gia\u0301 ba\u200Bo nhie\u200B\u0302u')).toBe(true);

    // Figures with mid-token invisible/format/surrogate chars
    expect(hasFigure('Giảm thêm 15\u200B% cho đơn đầu tiên.')).toBe(true);
    expect(hasFigure('Báo giá 2.500\u200B.000đ chưa VAT.')).toBe(true);
    expect(hasFigure('Báo giá 2.500\u200B.000\u00ADđ chưa VAT.')).toBe(true);
    expect(hasFigure('Ngân sách hai tri\u00ADệu rưỡi\u200E.')).toBe(true);
    expect(hasFigure('\uFEFF$\u200C500\ud800 cho gói năm.\udc00')).toBe(true);

    // Dates with mid-token invisible/format/surrogate chars
    expect(hasDate('Họp lại th\u200Bứ 2 lúc 9h.')).toBe(true);
    expect(hasDate('Họp lại thứ \u200B2 lúc 9h.')).toBe(true);
    expect(hasDate('Chốt trước 15/\u200B12/2026\u200E.')).toBe(true);
    expect(hasDate('Due by Dec\u00ADember 15th\u2066.')).toBe(true);
    expect(hasDate('Kế hoạch qu\u200Bý IV năm nay.')).toBe(true);
    expect(hasDate('Hạn ch\u200Do\u0301t tuần sau\ud800.')).toBe(true);
  });

  it('converts whitespace controls to spaces and strips non-whitespace C0/C1 controls', () => {
    expect(looksLikeQuestion('Anh gửi\nbáo giá\tchưa')).toBe(true);
    expect(looksLikeQuestion('Xong rồi.\r\nKhi nào giao?')).toBe(true);
    expect(looksLikeQuestion('Họp xong.\u2028Bao nhiêu\u2029vậy')).toBe(true);
    expect(hasDate('Họp\tthứ\n2')).toBe(true);
    expect(hasFigure('Chi phí\u0000 15\u0007%')).toBe(true);
    expect(looksLikeQuestion('ba\u0000o nhiêu\u007f\u009f')).toBe(true);
  });

  it('preserves false-positive guards and fails closed on invisible-only or non-string runtime inputs', () => {
    expect(looksLikeQuestion('A\u200BI hỗ trợ tóm tắt nhanh lắm.')).toBe(false);
    expect(looksLikeQuestion('\ud800Ai cũng biết kế hoạch này rồi.\udc00')).toBe(false);
    expect(looksLikeQuestion('Không\u200E ai phản đối đề xuất này.')).toBe(false);
    expect(hasDate('Hỗ trợ khách hàng 24\u200B/7 không nghỉ.')).toBe(false);

    const emptyPoisoned = '\u200B\u200C\u200D\u00AD\uFEFF\u200E\u202E\u2066\u{E0041}\ud800\udc00\u0000\t\n\r';
    expect(looksLikeQuestion(emptyPoisoned)).toBe(false);
    expect(hasFigure(emptyPoisoned)).toBe(false);
    expect(hasDate(emptyPoisoned)).toBe(false);

    for (const bad of [null, undefined, 123, {}, [], true]) {
      expect(looksLikeQuestion(bad as unknown as string)).toBe(false);
      expect(hasFigure(bad as unknown as string)).toBe(false);
      expect(hasDate(bad as unknown as string)).toBe(false);
      expect(lineMatches('question', bad as unknown as string)).toBe(false);
    }
  });
});

describe('web transcript-filters hardening (#10854): ReDoS safety, prototype safety, bounds, and bareFigure year/ISO scrubbing', () => {
  it('runs 4000+ character ReDoS and quadratic-slice stress inputs in linear time', () => {
    const stressRepeated = 'một '.repeat(1000);
    const stressMixed = 'một hai ba bốn năm sáu bảy tám '.repeat(130);
    const stressGroupedDigits = `${'000.'.repeat(2000)}x`;
    const stressSlashPairs = '1/2 '.repeat(2000);

    const start = performance.now();
    expect(hasFigure(stressRepeated)).toBe(false);
    expect(hasFigure(stressMixed)).toBe(false);
    expect(hasFigure(`${stressRepeated}triệu`)).toBe(true);
    expect(hasFigure(stressGroupedDigits)).toBe(true);
    expect(hasDate(stressSlashPairs)).toBe(false);
    const elapsedMs = performance.now() - start;

    expect(elapsedMs).toBeLessThan(1000);
    expect(hasFigure('Ngân sách hai triệu rưỡi.')).toBe(true);
    expect(hasFigure('Tổng dự toán năm trăm hai mươi nghìn.')).toBe(true);
  });

  it('caps per-line inspection at MAX_LINE_CHARS and safely strips surrogate pairs split at the boundary', () => {
    const padding = 'a '.repeat(MAX_LINE_CHARS);
    expect(looksLikeQuestion(`${padding}Bao nhiêu?`)).toBe(false);
    expect(hasFigure(`${padding}15%`)).toBe(false);
    expect(hasDate(`${padding}15/12/2026`)).toBe(false);

    // Place a valid surrogate pair (U+1F600 = 0xD83D 0xDE00) straddling MAX_LINE_CHARS without throwing
    const splitEmoji = `${'a'.repeat(MAX_LINE_CHARS - 1)}\u{1F600} Bao nhiêu?`;
    expect(looksLikeQuestion(splitEmoji)).toBe(false);
  });

  it('fails closed on prototype keys and unknown filters in lineMatches', () => {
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
      null,
      undefined,
    ];
    for (const key of badFilters) {
      expect(lineMatches(key as LineFilter, 'Bao nhiêu? 15% ngày 15/12/2026'), String(key)).toBe(false);
    }
  });

  it('guards filterCounts against non-arrays, null/malformed entries, and enforces MAX_FILTER_LINES cap', () => {
    const emptyCounts = { question: 0, figure: 0, date: 0 };
    for (const nonArray of [null, undefined, {}, { length: 3 }, 'hello', 42, true]) {
      expect(filterCounts(nonArray as unknown as readonly { text: string }[])).toEqual(emptyCounts);
    }

    const mixedRows = [
      null,
      undefined,
      42,
      'raw string',
      {},
      { text: 123 },
      { text: null },
      { text: 'Bao nhiêu tiền?' },
      { text: 'Báo giá 500k.' },
      { text: 'Chốt ngày 15/12/2026.' },
    ] as unknown as readonly { text: string }[];
    expect(filterCounts(mixedRows)).toEqual({ question: 1, figure: 1, date: 1 });

    // Oversized input array is capped at MAX_FILTER_LINES
    const oversized = Array.from({ length: MAX_FILTER_LINES + 25 }, () => ({ text: 'Bao nhiêu?' }));
    expect(filterCounts(oversized)).toEqual({ question: MAX_FILTER_LINES, figure: 0, date: 0 });
  });

  it('extends bareFigure isYear prepositions (including with stripped invisible chars) and scrubs YYYY/MM/DD and YYYY.MM.DD dates', () => {
    const nonFigures = [
      'Target year 2026.',
      'Ship by 2026.',
      'Finish before 2027.',
      'Audit after 2025.',
      'Kế hoạch tới 2027.',
      'Hoàn tất trước 2026.',
      'Triển khai sau 2026.',
      'Target ye\u200Bar 2026.',
      'Ship b\u200By 2026.',
      'Finish be\u200Bfore 2027.',
      'Audit af\u200Bter 2025.',
      'Kế hoạch t\u200Bới 2027.',
      'Hoàn tất trư\u200Bớc 2026.',
      'Triển khai s\u200Bau 2026.',
      'Kế hoạch năm\u200B 2026.',
      'Hạn nộp hồ sơ là 2026/12/15.',
      'Hạn nộp hồ sơ là 2026.12.15.',
      'Hạn nộp hồ sơ là 2026-12-15.',
      'Cuộc họp lúc 9:30 ngày 15/12/2026.',
    ];
    for (const line of nonFigures) {
      expect(hasFigure(line), line).toBe(false);
    }

    const realFigures = [
      'Báo giá 2.500.000đ vào 2026/12/15.',
      'Đơn hàng 1500 suất vào 2026.12.15.',
      'Tổng chi phí 2026.50 cho đợt này.',
      'Mã định mức là 1500 vào 2026/12/15.',
      'Ship by 2026, budget 5000.',
      'Giảm giá tới 5000.',
      'Ngân sách trước 1500.',
      'Ngân sách trước 2.000.',
      'Giảm tới 2000đ.',
      'Mã hồ sơ 2026/12/150.',
    ];
    for (const line of realFigures) {
      expect(hasFigure(line), line).toBe(true);
    }
  });

  it('keeps source free of per-call RegExp compilation in bareFigure, JS numeric coercion, and em/en dashes', () => {
    expect([...LINE_FILTERS]).toEqual(['question', 'figure', 'date']);
    const src = readFileSync(join(APP_ROOT, 'src/lib/transcript-filters.ts'), 'utf8');
    expect(src.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
    expect(src).not.toMatch(/[\u2014\u2013]/);
    expect(src).not.toMatch(/\bNumber\s*\(/);
    expect(src).not.toMatch(/\bparseFloat\s*\(/);
    expect(src).not.toMatch(/\bparseInt\s*\(/);

    const bareFigureIdx = src.indexOf('function bareFigure(');
    const hasFigureIdx = src.indexOf('function hasFigureClean(');
    expect(bareFigureIdx).toBeGreaterThan(-1);
    expect(hasFigureIdx).toBeGreaterThan(bareFigureIdx);
    expect(src.slice(bareFigureIdx, hasFigureIdx)).not.toContain('new RegExp');
  });
});
