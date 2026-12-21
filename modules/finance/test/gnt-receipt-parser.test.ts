// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import type { ExtractClient } from '@ludy/extract-contract';
import { sha256Hex, type BlobStore } from '@ludy/kernel-runtime';
import {
  GNT_MAX_ITEMS,
  GNT_MAX_LINE_CHARS,
  GNT_MAX_LINES,
  GNT_MAX_XML_BYTES,
  lookupGntSubcode,
  normalizeGntTaxPeriod,
  parseGntReceiptPdfText,
  parseGntReceiptXml,
  parseUploadedTaxFilingReceipt,
  type TaxFilingReceiptParseTarget,
} from '../src/index.ts';

function buildGntXml(opts: {
  receiptNumber: string;
  paymentDate: string;
  mst: string;
  taxpayerName: string;
  treasuryName: string;
  bankName: string;
  totalAmount?: string;
  items: Array<{ subcode: string; chapter?: string; taxPeriod: string; amount: string; desc?: string }>;
}): string {
  const itemsXml = opts.items
    .map(
      (item) => `
      <CTietNopTien>
        <maChuong>${item.chapter ?? '754'}</maChuong>
        <tieuMuc>${item.subcode}</tieuMuc>
        <kyThue>${item.taxPeriod}</kyThue>
        <soTien>${item.amount}</soTien>
        <noiDung>${item.desc ?? 'Nop thue NSNN'}</noiDung>
      </CTietNopTien>`,
    )
    .join('');

  return `<?xml version="1.0" encoding="UTF-8"?>
<HSoThueDTu>
  <GiayNopTien>
    <TTinChung>
      <soChungTu>${opts.receiptNumber}</soChungTu>
      <ngayNop>${opts.paymentDate}</ngayNop>
      <mst>${opts.mst}</mst>
      <tenNNT>${opts.taxpayerName}</tenNNT>
      <tenKBNN>${opts.treasuryName}</tenKBNN>
      <tenNganHang>${opts.bankName}</tenNganHang>
      ${opts.totalAmount ? `<tongTien>${opts.totalAmount}</tongTien>` : ''}
    </TTinChung>
    <NDungGNT>${itemsXml}
    </NDungGNT>
  </GiayNopTien>
</HSoThueDTu>`;
}

describe('gnt-receipt-parser XML', () => {
  it('parses VAT (1701), PIT (1001), CIT (1052), Mon bai (2862/2863/2864), and Late-interest (4911/4917/4931) subcodes', () => {
    const cases = [
      { subcode: '1701', taxPeriod: '00/09/2026', expectedPeriod: '2026-09', taxType: 'vat', returnKind: 'vat_01_gtgt' },
      { subcode: '1001', taxPeriod: 'Q3/2026', expectedPeriod: '2026-Q3', taxType: 'pit', returnKind: 'pit_05_kk' },
      { subcode: '1052', taxPeriod: '00/Q3/2026', expectedPeriod: '2026-Q3', taxType: 'cit', returnKind: 'cit_03_tndn' },
      { subcode: '2862', taxPeriod: '00/CN/2026', expectedPeriod: '2026', taxType: 'business_license', returnKind: null },
      { subcode: '2863', taxPeriod: 'CN/2026', expectedPeriod: '2026', taxType: 'business_license', returnKind: null },
      { subcode: '2864', taxPeriod: '2026', expectedPeriod: '2026', taxType: 'business_license', returnKind: null },
      { subcode: '4911', taxPeriod: '09/2026', expectedPeriod: '2026-09', taxType: 'late_interest', returnKind: null },
      { subcode: '4917', taxPeriod: '09/2026', expectedPeriod: '2026-09', taxType: 'late_interest', returnKind: 'pit_05_kk' },
      { subcode: '4918', taxPeriod: 'Q3/2026', expectedPeriod: '2026-Q3', taxType: 'late_interest', returnKind: 'cit_03_tndn' },
      { subcode: '4931', taxPeriod: '09/2026', expectedPeriod: '2026-09', taxType: 'late_interest', returnKind: 'vat_01_gtgt' },
    ] as const;

    for (const c of cases) {
      const xml = buildGntXml({
        receiptNumber: `GNT-2026-${c.subcode}`,
        paymentDate: '20/10/2026',
        mst: '0100000001',
        taxpayerName: 'CONG TY TNHH THU NGHIEM &amp; DICH VU',
        treasuryName: 'KBNN Quan 1 - TP HCM',
        bankName: 'Vietcombank CN TP HCM',
        totalAmount: '15000000',
        items: [{ subcode: c.subcode, taxPeriod: c.taxPeriod, amount: '15000000' }],
      });

      const res = parseGntReceiptXml(xml);
      expect(res.recognized).toBe(true);
      expect(res.sourceFormat).toBe('xml');
      expect(res.receiptNumber).toBe(`GNT-2026-${c.subcode}`);
      expect(res.paymentDate).toBe('2026-10-20');
      expect(res.amount).toBe('15000000');
      expect(res.taxpayerTaxCode).toBe('0100000001');
      expect(res.taxpayerName).toBe('CONG TY TNHH THU NGHIEM & DICH VU');
      expect(res.treasuryName).toBe('KBNN Quan 1 - TP HCM');
      expect(res.bankName).toBe('Vietcombank CN TP HCM');
      expect(res.subcode).toBe(c.subcode);
      expect(res.taxType).toBe(c.taxType);
      expect(res.suggestedReturnKind).toBe(c.returnKind);
      expect(res.taxPeriod).toBe(c.expectedPeriod);
      expect(res.confidence).toBe('high');
      expect(res.warnings).toEqual([]);
    }
  });

  it('sums multi-subcode GNT XML via strict decimal.js and warns when header total disagrees', () => {
    const multiOk = buildGntXml({
      receiptNumber: 'GNT-MULTI-01',
      paymentDate: '2026-10-20',
      mst: '0300000002',
      taxpayerName: 'CONG TY CP BETA',
      treasuryName: 'KBNN Ha Noi',
      bankName: 'Techcombank',
      items: [
        { subcode: '1701', taxPeriod: '09/2026', amount: '12500000.10' },
        { subcode: '4911', taxPeriod: '09/2026', amount: '150000.20' },
      ],
    });
    const okRes = parseGntReceiptXml(multiOk);
    expect(okRes.recognized).toBe(true);
    expect(okRes.items).toHaveLength(2);
    expect(okRes.amount).toBe('12650000.3');
    expect(okRes.confidence).toBe('high');

    const multiMismatch = buildGntXml({
      receiptNumber: 'GNT-MULTI-02',
      paymentDate: '2026-10-20',
      mst: '0300000002',
      taxpayerName: 'CONG TY CP BETA',
      treasuryName: 'KBNN Ha Noi',
      bankName: 'Techcombank',
      totalAmount: '13000000',
      items: [
        { subcode: '1701', taxPeriod: '09/2026', amount: '12500000' },
        { subcode: '4911', taxPeriod: '09/2026', amount: '150000' },
      ],
    });
    const misRes = parseGntReceiptXml(multiMismatch);
    expect(misRes.recognized).toBe(true);
    expect(misRes.confidence).toBe('medium');
    expect(misRes.warnings.some((w) => w.includes('differs from sum'))).toBe(true);
  });

  it('rejects XXE, DOCTYPE/ENTITY attacks, NUL bytes, oversized XML, deep nesting, and non-GNT e-invoice XML', () => {
    const xxe = `<?xml version="1.0"?>
<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>
<GiayNopTien><soChungTu>&xxe;</soChungTu></GiayNopTien>`;
    const xxeRes = parseGntReceiptXml(xxe);
    expect(xxeRes.recognized).toBe(false);
    expect(xxeRes.warnings[0]).toContain('XXE');

    const billionLaughs = `<!DOCTYPE lolz [<!ENTITY lol "lol"><!ENTITY lol2 "&lol;&lol;">]><GiayNopTien>&lol2;</GiayNopTien>`;
    expect(parseGntReceiptXml(billionLaughs).recognized).toBe(false);

    expect(parseGntReceiptXml('<GiayNopTien>\u0000</GiayNopTien>').recognized).toBe(false);

    const oversized = `<GiayNopTien>${'a'.repeat(GNT_MAX_XML_BYTES + 100)}</GiayNopTien>`;
    expect(parseGntReceiptXml(oversized).recognized).toBe(false);

    const deep = `${'<a>'.repeat(80)}1${'</a>'.repeat(80)}`;
    expect(parseGntReceiptXml(deep).recognized).toBe(false);

    const unclosed = '<GiayNopTien><soChungTu>123</GiayNopTien>';
    expect(parseGntReceiptXml(unclosed).recognized).toBe(false);

    const eInvoice = '<HDon><DLHDon><TTChung><SHDon>0000123</SHDon></TTChung></DLHDon></HDon>';
    expect(parseGntReceiptXml(eInvoice).recognized).toBe(false);

    // HTKK financial statement XML shares HSoThueDTu envelope and must NOT be misread as a GNT receipt.
    const htkkFs = '<HSoThueDTu><HSoKhaiThue><TTinChung><ngayLap>2026-03-31</ngayLap></TTinChung><BCTC><tongCong>500000000</tongCong></BCTC></HSoKhaiThue></HSoThueDTu>';
    expect(parseGntReceiptXml(htkkFs).recognized).toBe(false);
  });

  it('handles nested BKCTiet wrappers without double-counting, separates header totals from item amounts, and bounds oversized subcodes', () => {
    const nestedXml = `<?xml version="1.0" encoding="UTF-8"?>
<HSoThueDTu>
  <GiayNopTien>
    <TTinChung>
      <soChungTu>GNT-NESTED-01</soChungTu>
      <ngayNop>2026-10-20</ngayNop>
      <mst>0100000001</mst>
    </TTinChung>
    <BKCTiet>
      <CTietNopTien>
        <tieuMuc>1701</tieuMuc>
        <kyThue>09/2026</kyThue>
        <soTienNop>100000</soTienNop>
      </CTietNopTien>
      <CTietNopTien>
        <tieuMuc>4931</tieuMuc>
        <kyThue>09/2026</kyThue>
        <soTienNop>200000</soTienNop>
      </CTietNopTien>
    </BKCTiet>
  </GiayNopTien>
</HSoThueDTu>`;
    const nestedRes = parseGntReceiptXml(nestedXml);
    expect(nestedRes.recognized).toBe(true);
    expect(nestedRes.items).toHaveLength(2);
    expect(nestedRes.amount).toBe('300000');
    expect(nestedRes.confidence).toBe('high');

    const longSubcodeXml = `<?xml version="1.0" encoding="UTF-8"?>
<GiayNopTien>
  <soChungTu>GNT-LONG-SUB</soChungTu>
  <ngayNop>2026-10-20</ngayNop>
  <CTietNopTien>
    <tieuMuc>${'1'.repeat(40)}</tieuMuc>
    <soTien>500000</soTien>
  </CTietNopTien>
</GiayNopTien>`;
    const longRes = parseGntReceiptXml(longSubcodeXml);
    expect(longRes.items).toHaveLength(0);
    expect(longRes.warnings.some((w) => w.includes('exceeds 20 digits'))).toBe(true);
  });

  it('downgrades confidence when XML item count exceeds GNT_MAX_ITEMS while keeping exact cap at high (#11043)', () => {
    const exactItems = Array.from({ length: GNT_MAX_ITEMS }, () => ({
      subcode: '1701',
      taxPeriod: '09/2026',
      amount: '10000',
    }));
    const exactRes = parseGntReceiptXml(
      buildGntXml({
        receiptNumber: 'GNT-EXACT-100',
        paymentDate: '2026-10-20',
        mst: '0100000001',
        taxpayerName: 'CONG TY TNHH ALPHA',
        treasuryName: 'KBNN Ha Noi',
        bankName: 'Vietcombank',
        items: exactItems,
      }),
    );
    expect(exactRes.items).toHaveLength(GNT_MAX_ITEMS);
    expect(exactRes.confidence).toBe('high');
    expect(exactRes.warnings).toEqual([]);

    const overflowRes = parseGntReceiptXml(
      buildGntXml({
        receiptNumber: 'GNT-OVER-101',
        paymentDate: '2026-10-20',
        mst: '0100000001',
        taxpayerName: 'CONG TY TNHH ALPHA',
        treasuryName: 'KBNN Ha Noi',
        bankName: 'Vietcombank',
        items: [...exactItems, { subcode: '1701', taxPeriod: '09/2026', amount: '10000' }],
      }),
    );
    expect(overflowRes.items).toHaveLength(GNT_MAX_ITEMS);
    expect(overflowRes.warnings.some((w) => w.includes(`maximum limit of ${GNT_MAX_ITEMS}`))).toBe(true);
    expect(overflowRes.confidence).toBe('medium');
  });
});

describe('gnt-receipt-parser PDF text', () => {
  it('parses extracted PDF text of a Vietnamese GNT receipt across subcodes and formats', () => {
    const pdfText = [
      'GIAY NOP TIEN VAO NGAN SACH NHA NUOC',
      'Mau so: C1-02/NS (Ban hanh kem theo Thong tu 84/2016/TT-BTC)',
      'So chung tu: 1122334455',
      'Ngay 20 thang 10 nam 2026',
      'Nguoi nop thue: CONG TY TNHH MINH HOA',
      'Ma so thue: 0100000001',
      'Ngan hang trich no: Ngan hang TMCP Ngoai thuong Viet Nam (Vietcombank)',
      'Chuyen cho KBNN: Kho bac Nha nuoc Ba Dinh',
      'Ky thue: 09/2026',
      'Chuong 754 | Tieu muc: 1701 | Thue GTGT hang SXKD trong nuoc | 09/2026 | 24.500.000 VND',
      'Tong cong: 24.500.000 VND',
    ].join('\n');

    const res = parseGntReceiptPdfText(pdfText);
    expect(res.recognized).toBe(true);
    expect(res.sourceFormat).toBe('pdf_text');
    expect(res.receiptNumber).toBe('1122334455');
    expect(res.paymentDate).toBe('2026-10-20');
    expect(res.amount).toBe('24500000');
    expect(res.taxpayerTaxCode).toBe('0100000001');
    expect(res.treasuryName).toContain('Kho bac Nha nuoc Ba Dinh');
    expect(res.bankName).toContain('Vietcombank');
    expect(res.subcode).toBe('1701');
    expect(res.taxType).toBe('vat');
    expect(res.suggestedReturnKind).toBe('vat_01_gtgt');
    expect(res.taxPeriod).toBe('2026-09');
    expect(res.confidence).toBe('high');
  });

  it('parses quarterly CIT (1052) and annual Mon bai (2862) PDF text receipts', () => {
    const citPdf = [
      'GIAY NOP TIEN VAO NSNN',
      'Ma tham chieu: ET-2026-998877',
      'Ngay nop: 30/10/2026',
      'MST: 0300000002',
      'Kho bac Nha nuoc: KBNN Cau Giay',
      'Ngan hang: ACB',
      'Ma NDKT: 1052 | Thue TNDN tam nop Quy III/2026 | 35,000,000.00',
      'Tong so tien: 35,000,000.00',
    ].join('\n');
    const citRes = parseGntReceiptPdfText(citPdf);
    expect(citRes.recognized).toBe(true);
    expect(citRes.receiptNumber).toBe('ET-2026-998877');
    expect(citRes.paymentDate).toBe('2026-10-30');
    expect(citRes.subcode).toBe('1052');
    expect(citRes.taxType).toBe('cit');
    expect(citRes.suggestedReturnKind).toBe('cit_03_tndn');
    expect(citRes.taxPeriod).toBe('2026-Q3');
    expect(citRes.amount).toBe('35000000');

    const monBaiPdf = [
      'GIAY NOP TIEN VAO NGAN SACH NHA NUOC',
      'Mau so: C1-02/NS',
      'So GNT: MB-2026-0001',
      'Ngay nop: 15/01/2026',
      'MST: 0100000001',
      'Tieu muc: 2862 | Le phi mon bai bac 1 Nam 2026 | 3.000.000',
      'Tong cong: 3.000.000',
    ].join('\n');
    const mbRes = parseGntReceiptPdfText(monBaiPdf);
    expect(mbRes.recognized).toBe(true);
    expect(mbRes.subcode).toBe('2862');
    expect(mbRes.taxType).toBe('business_license');
    expect(mbRes.taxPeriod).toBe('2026');
    expect(mbRes.amount).toBe('3000000');
  });

  it('normalizes period formats and rejects non-GNT PDF text', () => {
    expect(normalizeGntTaxPeriod('00/09/2026')).toBe('2026-09');
    expect(normalizeGntTaxPeriod('00/00/2026')).toBe('2026');
    expect(normalizeGntTaxPeriod('Quý III/2026')).toBe('2026-Q3');
    expect(normalizeGntTaxPeriod('00/CN/2026')).toBe('2026');
    expect(normalizeGntTaxPeriod('Tháng 2/2026')).toBe('2026-02');
    expect(lookupGntSubcode('9999').taxType).toBe('other');

    const nonGnt = parseGntReceiptPdfText('HOP DONG CUNG CAP DICH VU PHAN MEM\nBen A va Ben B ky ngay 10/10/2026');
    expect(nonGnt.recognized).toBe(false);

    // Free-text line containing "1001" as an address/reference without a label or standalone table cell must not create a phantom item.
    const freeTextGuard = parseGntReceiptPdfText([
      'GIAY NOP TIEN VAO NGAN SACH NHA NUOC',
      'Mau so: C1-02/NS',
      'So chung tu: GNT-GUARD-01',
      'Ngay nop: 20/10/2026',
      'Ghi chu: Phong 1001 tang 10 phi dich vu 50.000 VND',
      'Tieu muc: 1701 | 09/2026 | 10.000.000 VND',
      'Tong cong: 10.000.000 VND',
    ].join('\n'));
    expect(freeTextGuard.recognized).toBe(true);
    expect(freeTextGuard.items).toHaveLength(1);
    expect(freeTextGuard.items[0]?.subcode).toBe('1701');
    expect(freeTextGuard.amount).toBe('10000000');

    // Small unformatted amounts (< 10,000) in delimited table cells and 13-digit unhyphenated branch MST must be preserved.
    const smallAndBranch = parseGntReceiptPdfText([
      'GIAY NOP TIEN VAO NGAN SACH NHA NUOC',
      'Mau so: C1-02/NS',
      'So chung tu: GNT-SMALL-01',
      'Ngay nop: 20/10/2026',
      'Ma so thue: 0100000001123',
      '1701 | 09/2026 | 5000',
      '1001 | 09/2026 | 6000',
      'Tong cong: 11000',
    ].join('\n'));
    expect(smallAndBranch.recognized).toBe(true);
    expect(smallAndBranch.taxpayerTaxCode).toBe('0100000001-123');
    expect(smallAndBranch.items).toHaveLength(2);
    expect(smallAndBranch.items[0]).toMatchObject({ subcode: '1701', amount: '5000' });
    expect(smallAndBranch.items[1]).toMatchObject({ subcode: '1001', amount: '6000' });
    expect(smallAndBranch.amount).toBe('11000');
  });

  it('pushes truncation warning and downgrades confidence on PDF item-cap or line-cap truncation (#11043)', () => {
    const header = [
      'GIAY NOP TIEN VAO NGAN SACH NHA NUOC',
      'Mau so: C1-02/NS',
      'So chung tu: GNT-PDF-CAP',
      'Ngay nop: 20/10/2026',
      'MST: 0100000001',
    ];
    const hundredRows = Array.from({ length: GNT_MAX_ITEMS }, () => '1701 | 09/2026 | 10.000');

    // Exactly GNT_MAX_ITEMS followed by footer total line must remain high confidence without false truncation.
    const exactPdf = parseGntReceiptPdfText([...header, ...hundredRows, 'Tong cong: 1.000.000 VND'].join('\n'));
    expect(exactPdf.items).toHaveLength(GNT_MAX_ITEMS);
    expect(exactPdf.confidence).toBe('high');
    expect(exactPdf.warnings).toEqual([]);

    // 101st item (even without a Tong cong line) must emit truncation warning and never report high confidence.
    const overflowPdf = parseGntReceiptPdfText([...header, ...hundredRows, '1701 | 09/2026 | 10.000'].join('\n'));
    expect(overflowPdf.items).toHaveLength(GNT_MAX_ITEMS);
    expect(overflowPdf.warnings.some((w) => w.includes(`maximum limit of ${GNT_MAX_ITEMS}`))).toBe(true);
    expect(overflowPdf.confidence).toBe('medium');

    // Line-count truncation must also downgrade confidence below high.
    const overLinesPdf = parseGntReceiptPdfText(
      [
        ...header,
        '1701 | 09/2026 | 500.000',
        'Tong cong: 500.000 VND',
        ...Array.from({ length: GNT_MAX_LINES }, () => 'Ghi chu phu'),
      ].join('\n'),
    );
    expect(overLinesPdf.warnings.some((w) => w.includes(`exceeded ${GNT_MAX_LINES} lines`))).toBe(true);
    expect(overLinesPdf.confidence).toBe('medium');

    // Per-line length truncation (> GNT_MAX_LINE_CHARS) must also warn and downgrade confidence below high.
    const overLineLenPdf = parseGntReceiptPdfText(
      [
        ...header,
        `1701 | 09/2026 | 500.000 | ${'x'.repeat(GNT_MAX_LINE_CHARS + 50)}`,
        'Tong cong: 500.000 VND',
      ].join('\n'),
    );
    expect(overLineLenPdf.warnings.some((w) => w.includes(`exceeded ${GNT_MAX_LINE_CHARS} characters`))).toBe(true);
    expect(overLineLenPdf.confidence).toBe('medium');
  });
});

class MemoryStore implements BlobStore {
  readonly blobs = new Map<string, Uint8Array>();
  async put(key: string, bytes: Uint8Array) {
    this.blobs.set(key, bytes);
    return `content:${sha256Hex(bytes)}`;
  }
  async get(key: string) {
    const bytes = this.blobs.get(key);
    if (!bytes) throw new Error('missing blob');
    return bytes;
  }
  async delete(key: string) {
    this.blobs.delete(key);
  }
}

describe('parseUploadedTaxFilingReceipt (read-only bridge)', () => {
  const ENTITY = '0190a000-0000-7000-8000-0000000000e1';
  const FILE = '0190a000-0000-7000-8000-0000000000f5';

  it('parses a verified XML GNT receipt from BlobStore without writing anything', async () => {
    const xmlStr = buildGntXml({
      receiptNumber: 'GNT-XML-2026-01',
      paymentDate: '2026-10-18',
      mst: '0100000001',
      taxpayerName: 'CONG TY TNHH ALPHA',
      treasuryName: 'KBNN Dong Da',
      bankName: 'MB Bank',
      totalAmount: '8200000',
      items: [{ subcode: '1001', taxPeriod: '00/09/2026', amount: '8200000' }],
    });
    const bytes = new TextEncoder().encode(xmlStr);
    const store = new MemoryStore();
    store.blobs.set('gnt.xml', bytes);

    const target: TaxFilingReceiptParseTarget = {
      legalEntityId: ENTITY,
      fileId: FILE,
      fileName: 'gnt-tncn.xml',
      contentType: 'application/xml',
      sha256: sha256Hex(bytes),
      storageKey: 'gnt.xml',
      generation: null,
      sizeBytes: bytes.byteLength,
    };

    const out = await parseUploadedTaxFilingReceipt({ store }, target);
    expect(out.fileId).toBe(FILE);
    expect(out.parsed.recognized).toBe(true);
    expect(out.parsed.receiptNumber).toBe('GNT-XML-2026-01');
    expect(out.parsed.subcode).toBe('1001');
    expect(out.parsed.taxType).toBe('pit');
    expect(out.parsed.amount).toBe('8200000');
  });

  it('parses a verified PDF GNT receipt via sandboxed ExtractClient and rejects magic-byte spoofing', async () => {
    const pdfBytes = new TextEncoder().encode('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n');
    const store = new MemoryStore();
    store.blobs.set('gnt.pdf', pdfBytes);

    const target: TaxFilingReceiptParseTarget = {
      legalEntityId: ENTITY,
      fileId: FILE,
      fileName: 'gnt-gtgt.pdf',
      contentType: 'application/pdf',
      sha256: sha256Hex(pdfBytes),
      storageKey: 'gnt.pdf',
      generation: null,
      sizeBytes: pdfBytes.byteLength,
    };

    const extract: ExtractClient = {
      extract: async (kind) => {
        expect(kind).toBe('pdf_text');
        return {
          ok: true,
          kind: 'pdf_text',
          pages: 1,
          text: [
            'GIAY NOP TIEN VAO NGAN SACH NHA NUOC',
            'Mau so: C1-02/NS',
            'So chung tu: PDF-GNT-009',
            'Ngay nop: 19/10/2026',
            'MST: 0100000001',
            'Tieu muc: 1701 | 09/2026 | 11.000.000 VND',
            'Tong cong: 11.000.000 VND',
          ].join('\n'),
        } as never;
      },
    };

    const out = await parseUploadedTaxFilingReceipt({ store, extract }, target);
    expect(out.parsed.recognized).toBe(true);
    expect(out.parsed.sourceFormat).toBe('pdf_text');
    expect(out.parsed.receiptNumber).toBe('PDF-GNT-009');
    expect(out.parsed.subcode).toBe('1701');
    expect(out.parsed.amount).toBe('11000000');

    // Missing ExtractClient fails closed with 503.
    await expect(parseUploadedTaxFilingReceipt({ store }, target)).rejects.toThrow(/trích xuất PDF/);

    // Spoofed PDF bytes (XML claiming to be PDF) are rejected before sandbox call.
    const fakePdf = new TextEncoder().encode('<GiayNopTien/>');
    store.blobs.set('fake.pdf', fakePdf);
    await expect(
      parseUploadedTaxFilingReceipt(
        { store, extract },
        { ...target, storageKey: 'fake.pdf', sha256: sha256Hex(fakePdf), sizeBytes: fakePdf.byteLength },
      ),
    ).rejects.toThrow(/không khớp/);
  });
});
