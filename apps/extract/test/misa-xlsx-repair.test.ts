// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for O(n) MISA .xlsx <row r="0"> normalizer and 5-catalog sandboxed parser (#13401).
import { describe, expect, it } from 'vitest';
import { readMisaCatalogBytes, MisaCatalogError } from '../src/misa-catalog.ts';
import { XLSX_LIMITS, XlsxError, normalizeXlsxWorksheetXml, readFirstSheet } from '../src/xlsx.ts';
import { buildXlsx } from './xlsx-fixture.ts';

describe('normalizeXlsxWorksheetXml', () => {
  it('takes zero-copy fast path for valid strictly increasing worksheet XML', () => {
    const valid =
      '<?xml version="1.0" encoding="UTF-8"?><worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>OK</t></is></c></row><row r="2"><c r="A2"><v>42</v></c></row></sheetData></worksheet>';
    const result = normalizeXlsxWorksheetXml(valid);
    expect(result).toBe(valid);
  });

  it('repairs <row r="0">, missing r, duplicate/non-increasing r, and <c r="A0">', () => {
    const broken =
      '<worksheet><sheetData><row r="0"><c r="A0"><v>1</v></c></row><row><c r="A0"><v>2</v></c></row><row r="1"><c r="B1"><v>3</v></c></row></sheetData></worksheet>';
    const fixed = normalizeXlsxWorksheetXml(broken);
    expect(fixed).toContain('<row r="1"><c r="A1"><v>1</v></c></row>');
    expect(fixed).toContain('<row r="2"><c r="A2"><v>2</v></c></row>');
    expect(fixed).toContain('<row r="3"><c r="B1"><v>3</v></c></row>');
  });

  it('finishes 5 MB of unclosed <row> tags in linear time without ReDoS', () => {
    const payload = '<worksheet><sheetData>' + '<row r="0"><c r="A0">'.repeat(250_000);
    expect(payload.length).toBeGreaterThan(5 * 1024 * 1024);
    const start = performance.now();
    const out = normalizeXlsxWorksheetXml(payload);
    const elapsedMs = performance.now() - start;
    expect(elapsedMs).toBeLessThan(2000);
    expect(out.length).toBeGreaterThan(0);
  });
});

describe('readFirstSheet MISA malformed repair and security guards', () => {
  it('parses an .xlsx with <row r="0"> and missing r cleanly after ZIP/XXE guards', () => {
    const base = buildXlsx([
      ['Mã đối tượng', 'Tên đối tượng'],
      ['NCC01', 'Công ty TNHH Á Châu'],
    ]);
    // Override sheet1.xml with malformed <row r="0"> and missing r
    const malformedSheet =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' +
      '<row r="0"><c r="A0" t="inlineStr"><is><t>Mã đối tượng</t></is></c><c r="B0" t="inlineStr"><is><t>Tên đối tượng</t></is></c></row>' +
      '<row><c r="A0" t="inlineStr"><is><t>NCC01</t></is></c><c r="B0" t="inlineStr"><is><t>Công ty Á Châu</t></is></c></row>' +
      '</sheetData></worksheet>';
    const patched = buildXlsx([['placeholder']], { override: { 'xl/worksheets/sheet1.xml': malformedSheet } });
    expect(base.byteLength).toBeGreaterThan(0);
    const sheet = readFirstSheet(patched, { ...XLSX_LIMITS, repairMalformedRows: true });
    expect(sheet.rows).toHaveLength(2);
    expect(sheet.rows[0]?.rowNo).toBe(1);
    expect(sheet.rows[1]?.rowNo).toBe(2);
    expect(sheet.rows[1]?.cells.get(0)?.value).toBe('NCC01');

    // Default reader (bank statements, marketplace reports, portal lists) keeps strict duplicate/decreasing check.
    const decreasingSheet =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' +
      '<row r="2"><c r="A2" t="inlineStr"><is><t>a</t></is></c></row>' +
      '<row r="1"><c r="A1" t="inlineStr"><is><t>b</t></is></c></row>' +
      '</sheetData></worksheet>';
    const decreasing = buildXlsx([['a']], { override: { 'xl/worksheets/sheet1.xml': decreasingSheet } });
    expect(() => readFirstSheet(decreasing)).toThrow(XlsxError);
  });

  it('still rejects DOCTYPE/ENTITY payloads before normalization runs', () => {
    const xxeSheet =
      '<?xml version="1.0"?><!DOCTYPE worksheet [<!ENTITY xxe "boom">]><worksheet><sheetData><row r="0"/></sheetData></worksheet>';
    const xxe = buildXlsx([['a']], { override: { 'xl/worksheets/sheet1.xml': xxeSheet } });
    expect(() => readFirstSheet(xxe)).toThrow(XlsxError);
  });

  it('parses all 5 MISA catalogs and rejects mismatched slot uploads', () => {
    const partners = buildXlsx([
      ['Mã nhà cung cấp', 'Tên nhà cung cấp', 'Mã số thuế', 'Địa chỉ'],
      ['NCC001', 'Công ty Minh Phát', '0312345678', 'Quận 1, TP.HCM'],
    ]);
    const resPartners = readMisaCatalogBytes(partners, 'partners');
    expect(resPartners.slot).toBe('partners');
    expect(resPartners.rows[0]?.code).toBe('NCC001');
    expect(resPartners.rows[0]?.taxCode).toBe('0312345678');

    // Mismatched slot rejected cleanly
    expect(() => readMisaCatalogBytes(partners, 'items')).toThrow(MisaCatalogError);

    const items = buildXlsx([
      ['Mã hàng', 'Tên hàng', 'ĐVT', 'Kho', 'TK kho'],
      ['VT01', 'Bản quyền phần mềm', 'Gói', 'KHO1', '1561'],
    ]);
    const resItems = readMisaCatalogBytes(items, 'items');
    expect(resItems.rows[0]?.code).toBe('VT01');
    expect(resItems.rows[0]?.stockAccount).toBe('1561');

    const units = buildXlsx([
      ['Mã đơn vị tính', 'Tên đơn vị tính'],
      ['KG', 'Ki-lô-gam'],
    ]);
    const resUnits = readMisaCatalogBytes(units, 'units');
    expect(resUnits.rows[0]?.code).toBe('KG');
    expect(resUnits.rows[0]?.name).toBe('Ki-lô-gam');

    const accounts = buildXlsx([
      ['Số tài khoản', 'Tên tài khoản', 'TK tổng hợp'],
      ['6422', 'Chi phí quản lý doanh nghiệp', '642'],
    ]);
    const resAccounts = readMisaCatalogBytes(accounts, 'accounts');
    expect(resAccounts.rows[0]?.code).toBe('6422');
    expect(resAccounts.rows[0]?.parentCode).toBe('642');

    const gl = buildXlsx([
      ['Ngày hạch toán', 'Số chứng từ', 'Diễn giải', 'TK Nợ', 'TK Có', 'Số tiền'],
      ['2026-11-15', 'PKT001', 'Chi thuê văn phòng', '6422', '331', '15.000.000'],
      ['2026-11-16', 'PKT002', 'Phí chuyển khoản', '6422', '1121', '15.000'],
    ]);
    const resGl = readMisaCatalogBytes(gl, 'general_ledger');
    expect(resGl.rows[0]?.debitAccount).toBe('6422');
    expect(resGl.rows[0]?.creditAccount).toBe('331');
    expect(resGl.rows[0]?.amount).toBe('15000000');
    expect(resGl.rows[1]?.amount).toBe('15000');
  });
});
