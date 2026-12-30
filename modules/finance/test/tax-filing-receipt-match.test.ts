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

  it('handles encoded < rejection text, CDATA rejections, KCN addresses, and comment-prefixed DOCTYPE', () => {
    const encodedTagSmuggle = `
      <TBaoThueDTu>
        <maTBao>TB01/AC</maTBao>
        <chiTietLoi>So tien &lt; 0, khong chap nhan</chiTietLoi>
        <ghiChu>ok &gt; 0</ghiChu>
      </TBaoThueDTu>`;
    const smuggled = parseEtaxNoticeTextOrXml(encodedTagSmuggle, { filename: 'n.xml' });
    expect(smuggled.noticeKind).toBe('rejected');

    const cdataReject = `
      <TBaoThueDTu>
        <maTBao>TB01/AC</maTBao>
        <tenTBao>Thông báo thuế điện tử</tenTBao>
        <ketQua><![CDATA[Không chấp nhận hồ sơ do sai chữ ký]]></ketQua>
      </TBaoThueDTu>`;
    expect(parseEtaxNoticeTextOrXml(cdataReject, { filename: 'c.xml' }).noticeKind).toBe('rejected');

    const industrialParkAccepted = `
      Thông báo chấp nhận hồ sơ khai thuế TB01/AC
      Địa chỉ: Lô B2 KCN Tân Bình, TP.HCM
      Số thông báo: TB-2026-4321
      Mã số thuế: 0312345678
      Kỳ tính thuế: 09/2026`;
    const okPark = parseEtaxNoticeTextOrXml(industrialParkAccepted);
    expect(okPark.noticeKind).toBe('ac_accepted');
    expect(okPark.receiptNumber).toBe('TB-2026-4321');
    expect(okPark.taxpayerTaxCode).toBe('0312345678');
    expect(okPark.taxPeriod).toBe('2026-09');

    const commentDtd = `<!-- leading comment --><!DOCTYPE foo []><TBaoThueDTu><maTBao>TB01</maTBao></TBaoThueDTu>`;
    expect(parseEtaxNoticeTextOrXml(commentDtd).xxeBlocked).toBe(true);
  });

  it('supports 12-digit personal tax codes, checks multi-item GNT line filtering, and blocks non-VND amount match', () => {
    const personalNotice = `
      Thông báo chấp nhận hồ sơ khai thuế TB01/AC
      MST: 079123456789
      Kỳ tính thuế: Q3/2026
      Tờ khai 01/CNKD`;
    const personal = evaluateEtaxReceiptMatch({
      legalEntityId: '00000000-0000-4000-8000-000000000001',
      expectedTaxCode: '079123456789',
      expectedPeriod: '2026-Q3',
      expectedReturnKind: 'vat_01_cnkd',
      rawText: personalNotice,
      existingReceipts: [],
    });
    expect(personal.checks.taxCode).toBe('match');
    expect(personal.matchStatus).toBe('matched');

    const multiGnt = `<?xml version="1.0" encoding="UTF-8"?>
      <GiayNopTien>
        <soChungTu>GNT-MULTI-1</soChungTu>
        <ngayNop>15/10/2026</ngayNop>
        <mst>0312345678</mst>
        <tongTien>10000000</tongTien>
        <CTietNopTien><tieuMuc>1052</tieuMuc><kyThue>2026</kyThue><soTien>6000000</soTien></CTietNopTien>
        <CTietNopTien><tieuMuc>1701</tieuMuc><kyThue>09/2026</kyThue><soTien>4000000</soTien></CTietNopTien>
      </GiayNopTien>`;
    const citPart = evaluateEtaxReceiptMatch({
      legalEntityId: '00000000-0000-4000-8000-000000000001',
      expectedTaxCode: '0312345678',
      expectedPeriod: '2026',
      expectedReturnKind: 'cit_03_tndn',
      expectedAmount: '6000000',
      rawText: multiGnt,
      filename: 'multi.xml',
      existingReceipts: [],
    });
    expect(citPart.parsedAmount).toBe('6000000');
    expect(citPart.checks.amount).toBe('match');

    const usdGnt = `<?xml version="1.0" encoding="UTF-8"?>
      <GiayNopTien>
        <soChungTu>GNT-USD-1</soChungTu>
        <ngayNop>15/10/2026</ngayNop>
        <mst>0312345678</mst>
        <loaiTien>USD</loaiTien>
        <kyThue>09/2026</kyThue>
        <tongTien>1000</tongTien>
        <CTietNopTien><tieuMuc>1701</tieuMuc><soTien>1000</soTien></CTietNopTien>
      </GiayNopTien>`;
    const nonVnd = evaluateEtaxReceiptMatch({
      legalEntityId: '00000000-0000-4000-8000-000000000001',
      expectedTaxCode: '0312345678',
      expectedPeriod: '2026-09',
      expectedReturnKind: 'vat_01_gtgt',
      expectedAmount: '1000',
      rawText: usdGnt,
      filename: 'usd.xml',
      existingReceipts: [],
    });
    expect(nonVnd.parsedCurrency).toBe('USD');
    expect(nonVnd.checks.amount).toBe('mismatch');
  });

  it('matches household 01/CNKD GNT with subcode 1701 + 12-digit MST and detects null-kind mixed GNT lines', () => {
    const hkdGnt = `<?xml version="1.0" encoding="UTF-8"?>
      <GiayNopTien>
        <soChungTu>GNT-HKD-1</soChungTu>
        <ngayNop>15/10/2026</ngayNop>
        <mst>079123456789</mst>
        <kyThue>Q3/2026</kyThue>
        <tongTien>2500000</tongTien>
        <CTietNopTien><tieuMuc>1701</tieuMuc><soTien>2500000</soTien></CTietNopTien>
      </GiayNopTien>`;
    const hkdMatch = evaluateEtaxReceiptMatch({
      legalEntityId: '00000000-0000-4000-8000-000000000001',
      expectedTaxCode: '079123456789',
      expectedPeriod: '2026-Q3',
      expectedReturnKind: 'vat_01_cnkd',
      expectedAmount: '2500000',
      rawText: hkdGnt,
      filename: 'hkd-gnt.xml',
      existingReceipts: [],
    });
    expect(hkdMatch.matchStatus).toBe('matched');
    expect(hkdMatch.checks.taxCode).toBe('match');
    expect(hkdMatch.checks.returnKind).toBe('match');
    expect(hkdMatch.checks.amount).toBe('match');

    // 1052 (CIT) + 2862 (business license fee, suggestedReturnKind: null) MUST be treated as mixed.
    const citPlusLicense = `<?xml version="1.0" encoding="UTF-8"?>
      <GiayNopTien>
        <soChungTu>GNT-MIX-2</soChungTu>
        <ngayNop>15/01/2026</ngayNop>
        <mst>0312345678</mst>
        <tongTien>8000000</tongTien>
        <CTietNopTien><tieuMuc>1052</tieuMuc><kyThue>2026</kyThue><soTien>6000000</soTien></CTietNopTien>
        <CTietNopTien><tieuMuc>2862</tieuMuc><kyThue>2026</kyThue><soTien>2000000</soTien></CTietNopTien>
      </GiayNopTien>`;
    const mixed = evaluateEtaxReceiptMatch({
      legalEntityId: '00000000-0000-4000-8000-000000000001',
      expectedTaxCode: '0312345678',
      expectedPeriod: '2026',
      expectedReturnKind: 'cit_03_tndn',
      expectedAmount: '6000000',
      rawText: citPlusLicense,
      filename: 'mix2.xml',
      existingReceipts: [],
    });
    expect(mixed.parsedAmount).toBe('6000000');
    expect(mixed.checks.amount).toBe('match');
  });

  it('handles adversarial whitespace and malformed repeated XML tags in linear time', () => {
    const start = Date.now();
    const spacesPayload = `tb01 mst${' '.repeat(120_000)}x`;
    parseEtaxNoticeTextOrXml(spacesPayload);

    const repeatedOpen = '<maTBao '.repeat(16_000);
    parseEtaxNoticeTextOrXml(repeatedOpen, { format: 'xml' });

    const repeatedCdata = '<maTBao><![CDATA['.repeat(4_000);
    parseEtaxNoticeTextOrXml(repeatedCdata, { format: 'xml' });

    const unclosedLessThan = '<'.repeat(128_000);
    parseEtaxNoticeTextOrXml(unclosedLessThan, { format: 'auto' });

    const manyLtOneGt = `${'<'.repeat(127_999)}>`;
    parseEtaxNoticeTextOrXml(manyLtOneGt, { format: 'auto' });

    expect(Date.now() - start).toBeLessThan(1_000);
  });

  it('detects Vietnamese rejection variants including khong duoc tiep nhan and khong du dieu kien tiep nhan', () => {
    for (const phrase of [
      'TB01: Hồ sơ không được tiếp nhận do sai MST',
      'TB01: Hồ sơ chưa được tiếp nhận',
      'TB01: Hồ sơ không đủ điều kiện tiếp nhận',
      'TB01/AC: hồ sơ không được cơ quan thuế chấp nhận',
      'Th&ocirc;ng b&aacute;o kh&ocirc;ng ch&#7845;p nh&#7853;n hồ sơ khai thuế TB01/AC',
      'TB01/AC: hồ sơ không&nbsp;chấp nhận',
    ]) {
      const parsed = parseEtaxNoticeTextOrXml(phrase);
      expect(parsed.noticeKind, phrase).toBe('rejected');
    }

    // Fail closed on unresolved HTML named entities in non-XML notices.
    const unresolved = parseEtaxNoticeTextOrXml('TB01/AC: hồ sơ &customreject; chấp nhận');
    expect(unresolved.noticeKind).toBe('unknown');
  });

  it('excludes late-payment interest from principal tax amount and suppresses false GNT warnings on TB01/AC', () => {
    const citWithInterest = `<?xml version="1.0" encoding="UTF-8"?>
      <GiayNopTien>
        <soChungTu>GNT-INT-1</soChungTu>
        <ngayNop>15/10/2026</ngayNop>
        <mst>0312345678</mst>
        <tongTien>6200000</tongTien>
        <CTietNopTien><tieuMuc>1052</tieuMuc><kyThue>2026</kyThue><soTien>6000000</soTien></CTietNopTien>
        <CTietNopTien><tieuMuc>4918</tieuMuc><kyThue>2026</kyThue><soTien>200000</soTien></CTietNopTien>
      </GiayNopTien>`;
    const res = evaluateEtaxReceiptMatch({
      legalEntityId: '00000000-0000-4000-8000-000000000001',
      expectedTaxCode: '0312345678',
      expectedPeriod: '2026',
      expectedReturnKind: 'cit_03_tndn',
      expectedAmount: '6000000',
      rawText: citWithInterest,
      filename: 'int.xml',
      existingReceipts: [],
    });
    expect(res.parsedAmount).toBe('6000000');
    expect(res.checks.amount).toBe('match');
    expect(res.matchStatus).toBe('matched');

    // Recognized TB01/AC with expectedAmount set must reach 'matched' with amount='not_applicable' and zero GNT failure warning.
    const tb01Ac = `
      Thông báo chấp nhận hồ sơ khai thuế TB01/AC
      Số thông báo: TB-2026-5555
      MST: 0312345678
      Kỳ tính thuế: Q3/2026
      Tờ khai 01/CNKD`;
    const acRes = evaluateEtaxReceiptMatch({
      legalEntityId: '00000000-0000-4000-8000-000000000001',
      expectedTaxCode: '0312345678',
      expectedPeriod: '2026-Q3',
      expectedReturnKind: 'vat_01_cnkd',
      expectedAmount: '2500000',
      rawText: tb01Ac,
      existingReceipts: [],
    });
    expect(acRes.matchStatus).toBe('matched');
    expect(acRes.checks.amount).toBe('not_applicable');
    expect(acRes.warnings.some((w) => w.includes('does not match Vietnamese GNT'))).toBe(false);

    // Late-interest-only GNT must NOT return 'matched'.
    const interestOnly = `<?xml version="1.0" encoding="UTF-8"?>
      <GiayNopTien>
        <soChungTu>GNT-INT-ONLY</soChungTu>
        <ngayNop>15/10/2026</ngayNop>
        <mst>0312345678</mst>
        <tongTien>200000</tongTien>
        <CTietNopTien><tieuMuc>4918</tieuMuc><kyThue>2026</kyThue><soTien>200000</soTien></CTietNopTien>
      </GiayNopTien>`;
    const interestOnlyRes = evaluateEtaxReceiptMatch({
      legalEntityId: '00000000-0000-4000-8000-000000000001',
      expectedTaxCode: '0312345678',
      expectedPeriod: '2026',
      expectedReturnKind: 'cit_03_tndn',
      rawText: interestOnly,
      filename: 'int-only.xml',
      existingReceipts: [],
    });
    expect(interestOnlyRes.matchStatus).toBe('partial_match');
    expect(interestOnlyRes.parsedAmount).toBe('0');
  });
});
