// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for read-only eTax email receipt match preview (#13900):
// verifies gnt-receipt-parser reuse, XXE blocking, negative-notice priority, decimal.js amount matching,
// duplicate detection, and #8257 upload-only invariant preservation.
import { describe, expect, it } from 'vitest';
import { TAX_FILING_RECEIPT_ALLOWED_FILE_SOURCES } from '../src/domain/tax-filing-receipt.ts';
import { evaluateEtaxReceiptMatch, parseEtaxNoticeTextOrXml } from '../src/tax-filing-receipt-match.ts';

describe('eTax email receipt match preview (#13900)', () => {
  it('strictly preserves #8257 upload-only TAX_FILING_RECEIPT_ALLOWED_FILE_SOURCES', () => {
    expect(TAX_FILING_RECEIPT_ALLOWED_FILE_SOURCES).toEqual(['upload']);
  });

  it('blocks DOCTYPE / ENTITY XML declarations for XXE safety', () => {
    const xxe = `<?xml version="1.0"?>
      <!DOCTYPE foo [ <!ENTITY xxe SYSTEM "file:///etc/passwd"> ]>
      <TBaoThueDTu><maTBao>TB01</maTBao><noiDung>&xxe;</noiDung></TBaoThueDTu>`;
    const parsed = parseEtaxNoticeTextOrXml(xxe, { filename: 'tb01.xml' });
    expect(parsed.xxeBlocked).toBe(true);
    expect(parsed.noticeKind).toBe('unknown');

    const match = evaluateEtaxReceiptMatch({
      legalEntityId: '00000000-0000-4000-8000-000000000001',
      expectedTaxCode: '0312345678',
      rawText: xxe,
      filename: 'tb01.xml',
      existingReceipts: [],
    });
    expect(match.xxeBlocked).toBe(true);
    expect(match.matchStatus).toBe('unmatched');
    expect(match.manualUploadRequired).toBe(true);
    expect(match.allowedFileSources).toEqual(['upload']);
  });

  it('checks negative rejection notices before positive acceptance phrases (including encoded entities)', () => {
    const encodedRejection = `
      <TBaoThueDTu>
        <maTBao>TB01/AC</maTBao>
        <tenTBao>Thông báo &#x6b;hông chấp nhận hồ sơ khai thuế 01/GTGT</tenTBao>
        <mst>0312345678</mst>
        <kyKKhai>09/2026</kyKKhai>
        <soTBao>TB-2026-9991</soTBao>
      </TBaoThueDTu>`;
    const match = evaluateEtaxReceiptMatch({
      legalEntityId: '00000000-0000-4000-8000-000000000001',
      expectedTaxCode: '0312345678',
      expectedPeriod: '2026-09',
      expectedReturnKind: 'vat_01_gtgt',
      rawText: encodedRejection,
      filename: 'notice.xml',
      existingReceipts: [],
    });
    expect(match.noticeKind).toBe('rejected');
    expect(match.matchStatus).toBe('rejected_notice');
    expect(match.manualUploadRequired).toBe(true);
  });

  it('reuses gnt-receipt-parser.ts for GNT XML and compares amounts with decimal.js', () => {
    const gntXml = `<?xml version="1.0" encoding="UTF-8"?>
      <GiayNopTien>
        <soChungTu>GNT-2026-00042</soChungTu>
        <ngayNop>15/10/2026</ngayNop>
        <mst>0312345678</mst>
        <kyThue>00/09/2026</kyThue>
        <tongTien>12500000.50</tongTien>
        <CTietNopTien>
          <tieuMuc>1701</tieuMuc>
          <soTien>12500000.50</soTien>
        </CTietNopTien>
      </GiayNopTien>`;

    const matched = evaluateEtaxReceiptMatch({
      legalEntityId: '00000000-0000-4000-8000-000000000001',
      expectedTaxCode: '0312345678',
      expectedPeriod: '2026-09',
      expectedReturnKind: 'vat_01_gtgt',
      expectedAmount: '12500000.5',
      rawText: gntXml,
      filename: 'gnt.xml',
      existingReceipts: [],
    });
    expect(matched.matchStatus).toBe('matched');
    expect(matched.noticeKind).toBe('gnt_payment');
    expect(matched.checks).toEqual({
      taxCode: 'match',
      period: 'match',
      returnKind: 'match',
      amount: 'match',
      duplicate: 'none',
    });
    expect(matched.amountDelta).toBe('0');
    expect(matched.manualUploadRequired).toBe(true);
    expect(matched.allowedFileSources).toEqual(['upload']);

    const mismatch = evaluateEtaxReceiptMatch({
      legalEntityId: '00000000-0000-4000-8000-000000000001',
      expectedTaxCode: '0312345678',
      expectedPeriod: '2026-09',
      expectedReturnKind: 'vat_01_gtgt',
      expectedAmount: '12500000.40',
      rawText: gntXml,
      filename: 'gnt.xml',
      existingReceipts: [],
    });
    expect(mismatch.matchStatus).toBe('partial_match');
    expect(mismatch.checks.amount).toBe('mismatch');
    expect(mismatch.amountDelta).toBe('0.1');
  });

  it('detects duplicate receipt numbers against already-archived receipts', () => {
    const noticeText = `
      Thông báo chấp nhận hồ sơ khai thuế TB01/AC
      Số thông báo: TB-2026-1234
      MST: 0312345678
      Kỳ tính thuế: Q3/2026
      Tờ khai 03/TNDN`;
    const dup = evaluateEtaxReceiptMatch({
      legalEntityId: '00000000-0000-4000-8000-000000000001',
      expectedTaxCode: '0312345678',
      expectedPeriod: '2026-Q3',
      expectedReturnKind: 'cit_03_tndn',
      rawText: noticeText,
      existingReceipts: [
        {
          id: '00000000-0000-4000-8000-000000000099',
          receiptNumber: 'tb-2026-1234',
          period: '2026-Q3',
          returnKind: 'cit_03_tndn',
        },
      ],
    });
    expect(dup.matchStatus).toBe('duplicate');
    expect(dup.checks.duplicate).toBe('duplicate');
    expect(dup.existingReceiptIds).toEqual(['00000000-0000-4000-8000-000000000099']);
  });

  it('returns honest no_data state on blank or unrelated input', () => {
    const empty = evaluateEtaxReceiptMatch({
      legalEntityId: '00000000-0000-4000-8000-000000000001',
      expectedTaxCode: '0312345678',
      rawText: '   ',
      existingReceipts: [],
    });
    expect(empty.matchStatus).toBe('no_data');
    expect(empty.manualUploadRequired).toBe(true);

    const unrelated = evaluateEtaxReceiptMatch({
      legalEntityId: '00000000-0000-4000-8000-000000000001',
      expectedTaxCode: '0312345678',
      rawText: 'Hello team, please review our weekly marketing slides tomorrow.',
      existingReceipts: [],
    });
    expect(unrelated.matchStatus).toBe('no_data');
  });
});
