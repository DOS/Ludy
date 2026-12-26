// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  TAX_FILING_RECEIPT_MAX_BYTES,
  computeSupersededReceiptMap,
  isAllowedReceiptContentType,
  isAllowedReceiptFileSource,
  isCompatibleReceiptContentType,
  isValidIsoDate,
  isValidSha256Hex,
  isValidTaxFilingPeriod,
  isVatReturnPeriod,
  matchesReceiptMagicBytes,
  resolveTaxFilingLifecycle,
} from '../src/domain/tax-filing-receipt.ts';

describe('tax-filing-receipt domain rules', () => {
  it('validates monthly, quarterly, and annual filing periods', () => {
    expect(isValidTaxFilingPeriod('2026-01')).toBe(true);
    expect(isValidTaxFilingPeriod('2026-12')).toBe(true);
    expect(isValidTaxFilingPeriod('2026-Q1')).toBe(true);
    expect(isValidTaxFilingPeriod('2026-Q4')).toBe(true);
    expect(isValidTaxFilingPeriod('2026')).toBe(true);

    expect(isValidTaxFilingPeriod('2026-00')).toBe(false);
    expect(isValidTaxFilingPeriod('2026-13')).toBe(false);
    expect(isValidTaxFilingPeriod('2026-Q5')).toBe(false);
    expect(isValidTaxFilingPeriod('1999-01')).toBe(false);
    expect(isValidTaxFilingPeriod('2026-01-01')).toBe(false);

    expect(isVatReturnPeriod('2026-09')).toBe(true);
    expect(isVatReturnPeriod('2026-Q3')).toBe(true);
    expect(isVatReturnPeriod('2026')).toBe(false);
  });

  it('validates SHA-256 hex, ISO dates, and allowed MIME types', () => {
    expect(isValidSha256Hex('a'.repeat(64))).toBe(true);
    expect(isValidSha256Hex('0123456789abcdef'.repeat(4))).toBe(true);
    expect(isValidSha256Hex('g'.repeat(64))).toBe(false);
    expect(isValidSha256Hex('a'.repeat(63))).toBe(false);

    expect(isValidIsoDate('2026-10-15')).toBe(true);
    expect(isValidIsoDate('2026-13-01')).toBe(false);

    expect(isAllowedReceiptContentType('application/pdf')).toBe(true);
    expect(isAllowedReceiptContentType('application/xml')).toBe(true);
    expect(isAllowedReceiptContentType('text/xml')).toBe(true);
    expect(isAllowedReceiptContentType('text/html')).toBe(false);
    expect(isAllowedReceiptContentType('application/zip')).toBe(false);

    expect(isAllowedReceiptFileSource('upload')).toBe(true);
    expect(isAllowedReceiptFileSource('sign_sealed')).toBe(false);
    expect(isAllowedReceiptFileSource('sign_document')).toBe(false);
    expect(isAllowedReceiptFileSource('sign_certificate')).toBe(false);
    expect(isAllowedReceiptFileSource('sign_attachment')).toBe(false);
    expect(isAllowedReceiptFileSource('meeting_audio')).toBe(false);
    expect(isAllowedReceiptFileSource('email')).toBe(false);
    expect(isAllowedReceiptFileSource('social')).toBe(false);
    expect(isAllowedReceiptFileSource('import')).toBe(false);
    expect(isAllowedReceiptFileSource('agreement')).toBe(false);
    expect(isAllowedReceiptFileSource('expense_receipt')).toBe(false);

    expect(isCompatibleReceiptContentType('application/pdf', 'application/pdf')).toBe(true);
    expect(isCompatibleReceiptContentType('application/xml', 'application/xml')).toBe(true);
    expect(isCompatibleReceiptContentType('application/xml', 'text/xml')).toBe(true);
    expect(isCompatibleReceiptContentType('text/xml', 'application/xml')).toBe(true);
    expect(isCompatibleReceiptContentType('application/pdf', 'application/xml')).toBe(false);
    expect(isCompatibleReceiptContentType('application/xml', 'application/pdf')).toBe(false);
    expect(isCompatibleReceiptContentType('image/png', 'application/pdf')).toBe(false);
  });

  it('enforces PDF and XML magic bytes and 10 MB size cap', () => {
    const pdf = new TextEncoder().encode('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n');
    const xml = new TextEncoder().encode('<?xml version="1.0" encoding="UTF-8"?><TBao/>');
    const xmlWithBom = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode('  <TBao/>')]);
    const fakePdf = new TextEncoder().encode('<html>not a pdf</html>');
    const nulXml = new Uint8Array([0x3c, 0x3f, 0x78, 0x6d, 0x6c, 0x00, 0x3e]);

    expect(matchesReceiptMagicBytes('application/pdf', pdf)).toBe(true);
    expect(matchesReceiptMagicBytes('application/pdf', fakePdf)).toBe(false);
    expect(matchesReceiptMagicBytes('application/pdf', new Uint8Array())).toBe(false);

    expect(matchesReceiptMagicBytes('application/xml', xml)).toBe(true);
    expect(matchesReceiptMagicBytes('text/xml', xmlWithBom)).toBe(true);
    expect(matchesReceiptMagicBytes('application/xml', pdf)).toBe(false);
    expect(matchesReceiptMagicBytes('text/xml', nulXml)).toBe(false);

    const oversized = new Uint8Array(TAX_FILING_RECEIPT_MAX_BYTES + 1);
    oversized.set([0x25, 0x50, 0x44, 0x46, 0x2d]);
    expect(matchesReceiptMagicBytes('application/pdf', oversized)).toBe(false);
  });

  it('resolves the 3-state filing lifecycle deterministically', () => {
    expect(resolveTaxFilingLifecycle({ hasFiledMark: false, hasReceipt: false })).toBe('not_filed');
    expect(resolveTaxFilingLifecycle({ hasFiledMark: true, hasReceipt: false })).toBe('filed');
    expect(resolveTaxFilingLifecycle({ hasFiledMark: true, hasReceipt: true })).toBe('receipt_stored');
    expect(resolveTaxFilingLifecycle({ hasFiledMark: false, hasReceipt: true })).toBe('receipt_stored');
  });

  it('maps superseded receipts in an amendment chain', () => {
    const map = computeSupersededReceiptMap([
      { id: 'r3', supersedesReceiptId: 'r2' },
      { id: 'r2', supersedesReceiptId: 'r1' },
      { id: 'r1', supersedesReceiptId: null },
    ]);
    expect(map.get('r1')).toBe('r2');
    expect(map.get('r2')).toBe('r3');
    expect(map.has('r3')).toBe(false);
  });
});
