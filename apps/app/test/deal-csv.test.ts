// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Deals CSV parsing, VN/EN/Clarify/Apollo/HubSpot column auto-mapping, amount/date normalization,
// Decimal pipeline total calculation, UTF-8 BOM sample CSV template, and formula-safe rejects CSV (#10560).
import { describe, expect, it } from 'vitest';
import { DEAL_IMPORT_MAX_BYTES, DEAL_IMPORT_MAX_ROWS, type PipelineStage } from '@ludy/kernel-contract';
import {
  buildDealSampleCsv,
  guessDealMapping,
  normalizeDealAmount,
  normalizeDealCloseDate,
  parseDealCsvFile,
  previewDealCsvRows,
  rejectsCsv,
  parseContactCsv,
} from '../src/lib/deal-csv.ts';

const stages: PipelineStage[] = [
  { id: 's-new', name: 'Mới', kind: 'open', position: 1, winProbability: 10 },
  { id: 's-quote', name: 'Báo giá', kind: 'open', position: 2, winProbability: 50 },
  { id: 's-nego', name: 'Thương lượng', kind: 'open', position: 3, winProbability: 75 },
  { id: 's-won', name: 'Thắng', kind: 'won', position: 4, winProbability: 100 },
  { id: 's-lost', name: 'Thua', kind: 'lost', position: 5, winProbability: 0 },
];

describe('guessDealMapping', () => {
  it('auto-maps Vietnamese headers with and without diacritics', () => {
    expect(
      guessDealMapping([
        'Tên deal',
        'Giai đoạn',
        'Giá trị',
        'Ngày dự kiến chốt',
        'Công ty',
        'Người liên hệ',
        'Email',
        'SĐT',
        'Người phụ trách',
        'Ghi chú thêm',
      ]),
    ).toEqual([
      'title',
      'stageName',
      'amount',
      'expectedClose',
      'companyName',
      'contactName',
      'contactEmail',
      'contactPhone',
      'ownerName',
      null,
    ]);
  });

  it('auto-maps English Clarify, Apollo, and HubSpot export headers', () => {
    expect(
      guessDealMapping([
        'Deal Name',
        'Deal Stage',
        'Amount',
        'Close Date',
        'Account Name',
        'Primary Contact',
        'Contact Email',
        'Phone Number',
        'Deal Owner',
      ]),
    ).toEqual([
      'title',
      'stageName',
      'amount',
      'expectedClose',
      'companyName',
      'contactName',
      'contactEmail',
      'contactPhone',
      'ownerName',
    ]);
  });

  it('falls back bare Name header to title only when no explicit deal title header exists', () => {
    expect(guessDealMapping(['Name', 'Company', 'Value'])).toEqual(['title', 'companyName', 'amount']);
    expect(guessDealMapping(['Deal Name', 'Name', 'Company'])).toEqual(['title', null, 'companyName']);
  });
});

describe('normalizeDealAmount', () => {
  it('normalizes Vietnamese and English thousand separators, decimal fractions, and VND suffixes', () => {
    expect(normalizeDealAmount('')).toBe('0');
    expect(normalizeDealAmount('   ')).toBe('0');
    expect(normalizeDealAmount('15.000.000')).toBe('15000000');
    expect(normalizeDealAmount('15,000,000')).toBe('15000000');
    expect(normalizeDealAmount('15000000.50')).toBe('15000000.50');
    expect(normalizeDealAmount('15,000,000.50')).toBe('15000000.50');
    expect(normalizeDealAmount('15.000.000,50')).toBe('15000000.50');
    expect(normalizeDealAmount('15.000 đ')).toBe('15000');
    expect(normalizeDealAmount('15,000 VND')).toBe('15000');
    expect(normalizeDealAmount('₫ 25 000 000')).toBe('25000000');
    expect(normalizeDealAmount('000450.25')).toBe('450.25');
  });

  it('rejects negative values, letters, and malformed decimals', () => {
    expect(normalizeDealAmount('-1000')).toBeNull();
    expect(normalizeDealAmount('abc')).toBeNull();
    expect(normalizeDealAmount('15.1234')).toBeNull();
    expect(normalizeDealAmount('15.00.000')).toBeNull();
  });

  it('strips currency markers matching org baseCurrency and rejects mismatched currencies (#11193)', () => {
    expect(normalizeDealAmount('$1,250.50', 'USD')).toBe('1250.50');
    expect(normalizeDealAmount('US$ 2,500', 'USD')).toBe('2500');
    expect(normalizeDealAmount('USD 1250', 'USD')).toBe('1250');
    expect(normalizeDealAmount('EUR 1250', 'USD')).toBeNull();
    expect(normalizeDealAmount('€1250', 'USD')).toBeNull();
    expect(normalizeDealAmount('$500', 'VND')).toBeNull();
    expect(guessDealMapping(['Deal Name', 'Amount USD'], 'USD')).toEqual(['title', 'amount']);
    expect(guessDealMapping(['Deal Name', 'Amount USD'], 'VND')).toEqual(['title', null]);
  });
});

describe('normalizeDealCloseDate', () => {
  it('accepts blank, ISO YYYY-MM-DD, and Vietnamese DD/MM/YYYY calendar dates', () => {
    expect(normalizeDealCloseDate('')).toBe('');
    expect(normalizeDealCloseDate('2026-06-30')).toBe('2026-06-30');
    expect(normalizeDealCloseDate('30/06/2026')).toBe('2026-06-30');
    expect(normalizeDealCloseDate('2026-02-30')).toBeNull();
    expect(normalizeDealCloseDate('31/02/2026')).toBeNull();
    expect(normalizeDealCloseDate('next week')).toBeNull();
  });
});

describe('parseDealCsvFile & buildDealSampleCsv', () => {
  it('round-trips the UTF-8 BOM sample CSV template cleanly with 2 valid rows and zero real domains', () => {
    const sample = buildDealSampleCsv();
    expect(sample.startsWith('\uFEFF')).toBe(true);
    expect(sample).toContain('.example');
    const parsed = parseDealCsvFile(sample, new TextEncoder().encode(sample).byteLength);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.parsed.rows).toHaveLength(2);
    const preview = previewDealCsvRows(parsed.parsed.rows, parsed.mapping, stages);
    expect(preview.validCount).toBe(2);
    expect(preview.errorCount).toBe(0);
    expect(preview.stageFallbackCount).toBe(0);
    expect(preview.totalAmount).toBe('165000000');
  });

  it('rejects files over 1 MB, over 200 rows, empty files, NUL bytes, and unterminated quotes', () => {
    expect(parseDealCsvFile('Tên deal,Công ty\nA,B', DEAL_IMPORT_MAX_BYTES + 1)).toEqual({
      ok: false,
      error: 'FILE_TOO_LARGE',
    });
    expect(parseDealCsvFile('Tên deal,Công ty\nA,\u0000B', 20)).toEqual({
      ok: false,
      error: 'INVALID_FILE',
    });
    expect(parseDealCsvFile('Tên deal,Công ty\n"A,B', 20)).toEqual({
      ok: false,
      error: 'UNTERMINATED_QUOTES',
    });
    expect(parseDealCsvFile('Tên deal,Công ty\n', 20)).toEqual({
      ok: false,
      error: 'EMPTY_FILE',
    });
    const many = ['Tên deal,Công ty', ...Array.from({ length: DEAL_IMPORT_MAX_ROWS + 1 }, (_, i) => `Deal ${i + 1},Cong ty ${i + 1}`)].join('\n');
    expect(parseDealCsvFile(many, many.length)).toEqual({
      ok: false,
      error: 'TOO_MANY_ROWS',
      rowCount: DEAL_IMPORT_MAX_ROWS + 1,
    });
  });
});

describe('previewDealCsvRows & Decimal arithmetic', () => {
  it('sums fractional VND amounts with exact Decimal precision and flags stage fallbacks and row errors', () => {
    const csv = [
      'Deal Name,Stage,Amount,Close Date,Company,Contact,Email',
      'Deal 1,Báo giá,"15.000.000,10",2026-06-30,Công ty A,,',
      'Deal 2,Custom Stage,"20,000,000.20",15/07/2026,,Chị Lan,lan@test.example',
      'Deal 3,Won,5000000,2026-08-01,,,',
      ',Mới,1000000,2026-08-01,Công ty B,,',
      'Deal 5,Mới,-100,2026-08-01,Công ty C,,',
    ].join('\n');
    const res = parseDealCsvFile(csv, csv.length);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const preview = previewDealCsvRows(res.parsed.rows, res.mapping, stages);
    expect(preview.validCount).toBe(2);
    expect(preview.errorCount).toBe(3);
    expect(preview.stageFallbackCount).toBe(1);
    // Exact Decimal sum: 15000000.10 + 20000000.20 = 35000000.3 (no IEEE 754 drift).
    expect(preview.totalAmount).toBe('35000000.3');
    expect(preview.items[0]!.stageFallback).toBe(false);
    expect(preview.items[1]!.stageFallback).toBe(true);
    expect(preview.items[1]!.resolvedStageName).toBe('Mới');
    expect(preview.items[2]!.errorCode).toBe('MISSING_CUSTOMER');
    expect(preview.items[3]!.errorCode).toBe('INVALID_TITLE');
    expect(preview.items[4]!.errorCode).toBe('INVALID_AMOUNT');
  });

  it('escapes formula injection in exported rejects CSV via rejectsCsv', () => {
    const out = rejectsCsv(
      ['Tên deal', 'Công ty'],
      [['=CMD("calc")', '@SUM(A1)'], ['+1-2', 'Công ty Bình Thường']],
      ['Thiếu khách hàng', 'Trùng deal'],
      'Lý do không nhập',
    );
    const reparsed = parseContactCsv(out);
    expect(reparsed.rows[0]).toEqual(["'=CMD(\"calc\")", "'@SUM(A1)", 'Thiếu khách hàng']);
    expect(reparsed.rows[1]).toEqual(["'+1-2", 'Công ty Bình Thường', 'Trùng deal']);
  });
});
