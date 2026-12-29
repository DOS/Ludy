// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for VNACCS customs declaration parser (.xml, .xlsx, .csv, structured) (Refs #13836).
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { CustomsParseError, parseVnaccsCustomsDeclarations, sanitizeCustomsText } from '../src/domain/vnaccs-parser.ts';

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.byteLength; i += 1) {
    crc ^= bytes[i]!;
    for (let j = 0; j < 8; j += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildTestZip(entries: Array<{ name: string; content: string; method?: 0 | 8 }>): Uint8Array {
  const enc = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const cdParts: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = enc.encode(entry.name);
    const data = enc.encode(entry.content);
    const method = entry.method ?? 8;
    const comp = method === 8 ? new Uint8Array(deflateRawSync(data)) : data;
    const sum = crc32(data);

    const lh = new Uint8Array(30 + nameBytes.byteLength);
    const lhv = new DataView(lh.buffer);
    lhv.setUint32(0, 0x04034b50, true);
    lhv.setUint16(4, 20, true);
    lhv.setUint16(6, 0, true);
    lhv.setUint16(8, method, true);
    lhv.setUint32(14, sum, true);
    lhv.setUint32(18, comp.byteLength, true);
    lhv.setUint32(22, data.byteLength, true);
    lhv.setUint16(26, nameBytes.byteLength, true);
    lh.set(nameBytes, 30);
    localParts.push(lh, comp);

    const cd = new Uint8Array(46 + nameBytes.byteLength);
    const cdv = new DataView(cd.buffer);
    cdv.setUint32(0, 0x02014b50, true);
    cdv.setUint16(4, 20, true);
    cdv.setUint16(6, 20, true);
    cdv.setUint16(10, method, true);
    cdv.setUint32(16, sum, true);
    cdv.setUint32(20, comp.byteLength, true);
    cdv.setUint32(24, data.byteLength, true);
    cdv.setUint16(28, nameBytes.byteLength, true);
    cdv.setUint32(42, offset, true);
    cd.set(nameBytes, 46);
    cdParts.push(cd);

    offset += lh.byteLength + comp.byteLength;
  }

  const cdSize = cdParts.reduce((s, p) => s + p.byteLength, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);

  const total = offset + cdSize + eocd.byteLength;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of [...localParts, ...cdParts, eocd]) {
    out.set(p, pos);
    pos += p.byteLength;
  }
  return out;
}

function buildMinimalXlsx(): Uint8Array {
  const workbook = `<?xml version="1.0" encoding="UTF-8"?>
    <workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
      <sheets><sheet name="VNACCS" sheetId="1" r:id="rId1"/></sheets>
    </workbook>`;
  const rels = `<?xml version="1.0" encoding="UTF-8"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Target="worksheets/sheet1.xml"/>
    </Relationships>`;
  const styles = `<?xml version="1.0" encoding="UTF-8"?>
    <styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
      <cellXfs count="3">
        <xf numFmtId="0"/>
        <xf numFmtId="9"/>
        <xf numFmtId="14"/>
      </cellXfs>
    </styleSheet>`;
  const sharedStrings = `<?xml version="1.0" encoding="UTF-8"?>
    <sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
      <si><t>Số tờ khai</t></si>
      <si><t>Loại hình</t></si>
      <si><t>Ngày thông quan</t></si>
      <si><t>Mã HS</t></si>
      <si><t>Trị giá CIF VND</t></si>
      <si><t>Thuế suất NK</t></si>
      <si><t>Thuế suất GTGT</t></si>
      <si><t>105001234560</t></si>
      <si><t>A11</t></si>
      <si><t>84713020</t></si>
      <si><t>2026-09-18</t></si>
    </sst>`;
  const sheet1 = `<?xml version="1.0" encoding="UTF-8"?>
    <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
      <sheetData>
        <row r="1">
          <c r="A1" t="s"><v>0</v></c>
          <c r="B1" t="s"><v>1</v></c>
          <c r="C1" t="s"><v>2</v></c>
          <c r="D1" t="s"><v>3</v></c>
          <c r="E1" t="s"><v>4</v></c>
          <c r="F1" t="s"><v>5</v></c>
          <c r="G1" t="s"><v>6</v></c>
        </row>
        <row r="2">
          <c r="A2" t="s"><v>7</v></c>
          <c r="B2" t="s"><v>8</v></c>
          <c r="C2" t="s"><v>10</v></c>
          <c r="D2" t="s"><v>9</v></c>
          <c r="E2"><v>100000000</v></c>
          <c r="F2" s="1"><v>0.05</v></c>
          <c r="G2" s="1"><v>0.1</v></c>
        </row>
      </sheetData>
    </worksheet>`;
  return buildTestZip([
    { name: 'xl/workbook.xml', content: workbook },
    { name: 'xl/_rels/workbook.xml.rels', content: rels },
    { name: 'xl/styles.xml', content: styles },
    { name: 'xl/sharedStrings.xml', content: sharedStrings },
    { name: 'xl/worksheets/sheet1.xml', content: sheet1 },
  ]);
}

describe('vnaccs-parser', () => {
  it('parses VNACCS XML declarations with HS lines using strict decimal.js math', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
      <VNACCS>
        <ToKhai>
          <SoToKhai>105009998880</SoToKhai>
          <MaLoaiHinh>A11</MaLoaiHinh>
          <NgayThongQuan>20260915</NgayThongQuan>
          <MST>0101234564</MST>
          <TenDoiTac>=SUM(A1:A2) Global Supplier</TenDoiTac>
          <LoaiTien>USD</LoaiTien>
          <TyGia>25.000</TyGia>
          <HangHoa>
            <Item>
              <MaHS>85176299</MaHS>
              <TenHang>Network switch</TenHang>
              <TriGiaNT>1000.50</TriGiaNT>
              <ThueSuatNK>5%</ThueSuatNK>
              <ThueSuatGTGT>10%</ThueSuatGTGT>
            </Item>
          </HangHoa>
        </ToKhai>
      </VNACCS>`;

    const result = parseVnaccsCustomsDeclarations(
      { kind: 'file', filename: 'customs.xml', content: xml },
      { orgId: 'org-1', legalEntityId: 'le-1', period: '2026-09', clientTaxCode: '0101234564' },
    );

    expect(result.declarations).toHaveLength(1);
    const decl = result.declarations[0]!;
    expect(decl.declarationNo).toBe('105009998880');
    expect(decl.direction).toBe('import');
    expect(decl.declarationTypeCode).toBe('A11');
    expect(decl.clearanceDate).toBe('2026-09-15');
    // Formula injection neutralized
    expect(decl.supplierName?.startsWith("'=SUM")).toBe(true);
    // 1000.50 * 25000 = 25012500
    expect(decl.cifVnd).toBe('25012500');
    // Duty 5% = 1250625
    expect(decl.importDutyVnd).toBe('1250625');
    // VAT 10% of (25012500 + 1250625) = 2626312.5 -> 2626313 (ROUND_HALF_UP)
    expect(decl.importVatVnd).toBe('2626313');
    expect(decl.totalTaxesVnd).toBe('3876938');
    // Nested <HangHoa><Item> wrapper did not double-count HS line
    expect(decl.hsLines).toHaveLength(1);
  });

  it('parses real XLSX bytes safely and normalizes Excel percentage cells', () => {
    const xlsxBytes = buildMinimalXlsx();
    const result = parseVnaccsCustomsDeclarations(
      { kind: 'file', filename: 'vnaccs-sep.xlsx', content: xlsxBytes },
      { orgId: 'org-1', period: '2026-09', inflateRaw: inflateRawSync },
    );

    expect(result.declarations).toHaveLength(1);
    const decl = result.declarations[0]!;
    expect(decl.sourceFormat).toBe('xlsx');
    expect(decl.cifVnd).toBe('100000000');
    expect(decl.importDutyVnd).toBe('5000000');
    expect(decl.importVatVnd).toBe('10500000');
    expect(decl.hsLines[0]?.importDutyRatePct).toBe('5');
    expect(decl.hsLines[0]?.vatRatePct).toBe('10');
  });

  it('rejects XXE/DOCTYPE XML, path-traversal XLSX, invalid MST, and out-of-period declarations', () => {
    expect(() =>
      parseVnaccsCustomsDeclarations(
        { kind: 'file', filename: 'xxe.xml', content: '<!DOCTYPE foo [<!ENTITY x SYSTEM "file:///etc/passwd">]><VNACCS/>' },
        { orgId: 'org-1', period: '2026-09' },
      ),
    ).toThrow(expect.objectContaining({ code: 'XXE_FORBIDDEN' }));

    const traversalZip = buildTestZip([{ name: '../evil.xml', content: '<x/>' }]);
    expect(() =>
      parseVnaccsCustomsDeclarations(
        { kind: 'file', filename: 'bad.xlsx', content: traversalZip },
        { orgId: 'org-1', period: '2026-09', inflateRaw: inflateRawSync },
      ),
    ).toThrow(expect.objectContaining({ code: 'ZIP_SECURITY_VIOLATION' }));

    expect(() =>
      parseVnaccsCustomsDeclarations(
        {
          kind: 'structured',
          declarations: [
            {
              declarationNo: '105001',
              direction: 'A11',
              clearanceDate: '2026-09-10',
              importerTaxCode: '0301234567',
              cifVnd: '1000000',
            },
          ],
        },
        { orgId: 'org-1', period: '2026-09', clientTaxCode: '0101234564' },
      ),
    ).toThrow(expect.objectContaining({ code: 'TENANT_TAX_CODE_MISMATCH' }));

    expect(() =>
      parseVnaccsCustomsDeclarations(
        {
          kind: 'structured',
          declarations: [
            { declarationNo: '105002', direction: 'A11', clearanceDate: '2026-08-31', cifVnd: '1000000' },
          ],
        },
        { orgId: 'org-1', period: '2026-09', outOfPeriodPolicy: 'reject' },
      ),
    ).toThrow(expect.objectContaining({ code: 'OUT_OF_PERIOD' }));

    const skipped = parseVnaccsCustomsDeclarations(
      {
        kind: 'structured',
        declarations: [
          { declarationNo: '105002', direction: 'A11', clearanceDate: '2026-08-31', cifVnd: '1000000' },
          { declarationNo: '105003', direction: 'B11', clearanceDate: '2026-09-10', cifVnd: '500000' },
        ],
      },
      { orgId: 'org-1', period: '2026-09', outOfPeriodPolicy: 'skip' },
    );
    expect(skipped.skippedOutOfPeriodCount).toBe(1);
    expect(skipped.totals.exportCount).toBe(1);
    expect(skipped.totals.importCount).toBe(0);
    expect(skipped.totals.cifVnd).toBe('0');
  });

  it('parses semicolon CSV with Vietnamese decimal comma and rejects conflicting duplicate declarations', () => {
    const semiCsv = [
      'declarationNo;direction;clearanceDate;currencyCode;customsExchangeRate;cifForeign;cifVnd;importVatVnd',
      '105005;A11;2026-09-21;USD;25.000;1000,50;25012500;2501250',
    ].join('\n');
    const parsed = parseVnaccsCustomsDeclarations(
      { kind: 'file', filename: 'import-vi.csv', content: semiCsv },
      { orgId: 'org-1', period: '2026-09', numberLocale: 'vi' },
    );
    expect(parsed.declarations[0]?.cifForeign).toBe('1000.5');
    expect(parsed.declarations[0]?.cifVnd).toBe('25012500');

    const dupCsv = [
      'declarationNo,direction,clearanceDate,cifVnd',
      '105006,A11,2026-09-21,1000000',
      '105006,A11,2026-09-22,2000000',
    ].join('\n');
    expect(() =>
      parseVnaccsCustomsDeclarations(
        { kind: 'file', filename: 'dup.csv', content: dupCsv },
        { orgId: 'org-1', period: '2026-09' },
      ),
    ).toThrow(expect.objectContaining({ code: 'DUPLICATE_DECLARATION' }));
  });

  it('attaches merged blank-declarationNo HS lines to preceding declaration and preserves VN text cells in XLSX', () => {
    const mergedCsv = [
      'declarationNo,direction,clearanceDate,hsCode,cifVnd,importVatVnd',
      '105010,A11,2026-09-12,84713020,10000000,1000000',
      ',,,85176299,5000000,500000',
    ].join('\n');
    const merged = parseVnaccsCustomsDeclarations(
      { kind: 'file', filename: 'merged.csv', content: mergedCsv },
      { orgId: 'org-1', period: '2026-09' },
    );
    expect(merged.declarations).toHaveLength(1);
    expect(merged.declarations[0]?.hsLines).toHaveLength(2);
    expect(merged.declarations[0]?.cifVnd).toBe('15000000');
    expect(merged.declarations[0]?.importVatVnd).toBe('1500000');

    const wb = `<?xml version="1.0" encoding="UTF-8"?>
      <workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
        <sheets><sheet name="VN" sheetId="1" r:id="rId1"/></sheets>
      </workbook>`;
    const rels = `<?xml version="1.0" encoding="UTF-8"?>
      <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
        <Relationship Id="rId1" Target="worksheets/sheet1.xml"/>
      </Relationships>`;
    const sst = `<?xml version="1.0" encoding="UTF-8"?>
      <sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
        <si><t>declarationNo</t></si>
        <si><t>direction</t></si>
        <si><t>clearanceDate</t></si>
        <si><t>currencyCode</t></si>
        <si><t>customsExchangeRate</t></si>
        <si><t>cifForeign</t></si>
        <si><t>importVatVnd</t></si>
        <si><t>105011</t></si>
        <si><t>A11</t></si>
        <si><t>2026-09-12</t></si>
        <si><t>USD</t></si>
        <si><t>25.450</t></si>
        <si><t>100</t></si>
        <si><t>500.000</t></si>
      </sst>`;
    const sheet = `<?xml version="1.0" encoding="UTF-8"?>
      <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
        <sheetData>
          <row r="1">
            <c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c>
            <c r="D1" t="s"><v>3</v></c><c r="E1" t="s"><v>4</v></c><c r="F1" t="s"><v>5</v></c><c r="G1" t="s"><v>6</v></c>
          </row>
          <row r="2">
            <c r="A2" t="s"><v>7</v></c><c r="B2" t="s"><v>8</v></c><c r="C2" t="s"><v>9</v></c>
            <c r="D2" t="s"><v>10</v></c><c r="E2" t="s"><v>11</v></c><c r="F2" t="s"><v>12</v></c><c r="G2" t="s"><v>13</v></c>
          </row>
        </sheetData>
      </worksheet>`;
    const vnXlsx = buildTestZip([
      { name: 'xl/workbook.xml', content: wb },
      { name: 'xl/_rels/workbook.xml.rels', content: rels },
      { name: 'xl/sharedStrings.xml', content: sst },
      { name: 'xl/worksheets/sheet1.xml', content: sheet },
    ]);
    const parsedVn = parseVnaccsCustomsDeclarations(
      { kind: 'file', filename: 'vn-text.xlsx', content: vnXlsx },
      { orgId: 'org-1', period: '2026-09', numberLocale: 'auto', inflateRaw: inflateRawSync },
    );
    expect(parsedVn.declarations[0]?.customsExchangeRate).toBe('25450');
    expect(parsedVn.declarations[0]?.importVatVnd).toBe('500000');
  });

  it('rejects ReDoS-like XML attribute bombs quickly, accepts Tien thue GTGT, preserves KRW rate, and warns on omitted direction/VAT', () => {
    const bomb = `<VNACCS ${'a'.repeat(50_000)}></VNACCS>`;
    const started = Date.now();
    expect(() =>
      parseVnaccsCustomsDeclarations(
        { kind: 'file', filename: 'bomb.xml', content: bomb },
        { orgId: 'org-1', period: '2026-09' },
      ),
    ).toThrow(expect.objectContaining({ code: 'INVALID_XML' }));
    expect(Date.now() - started).toBeLessThan(1000);

    // Regression: ~680 KB CSV header cell repeating "d " must never trigger quadratic regex backtracking.
    const redosCsv = `${'d '.repeat(340_000)}x,clearanceDate\n105099,2026-09-12\n`;
    const redosStart = Date.now();
    expect(() =>
      parseVnaccsCustomsDeclarations(
        { kind: 'file', filename: 'redos-header.csv', content: redosCsv },
        { orgId: 'org-1', period: '2026-09' },
      ),
    ).toThrow(expect.objectContaining({ code: 'MISSING_REQUIRED_FIELD' }));
    expect(Date.now() - redosStart).toBeLessThan(1000);

    // Regression: oversized XLSX shared string (<si> with multiple <t> nodes) referenced across many cells
    // must be capped during load and skipped in isTotalRow before foldLabel.
    const bigWb = `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>`;
    const bigRels = `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`;
    const bigChunk = 'x'.repeat(5_000);
    const bigSst = `<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>declarationNo</t></si><si><t>clearanceDate</t></si><si><t>${bigChunk}</t><t>${bigChunk}</t><t>${bigChunk}</t></si></sst>`;
    const dataRows = Array.from(
      { length: 1_500 },
      (_, i) => `<row r="${i + 2}">${Array.from({ length: 10 }, (__, c) => `<c r="${String.fromCharCode(67 + c)}${i + 2}" t="s"><v>2</v></c>`).join('')}</row>`,
    ).join('');
    const bigSheet = `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>${dataRows}</sheetData></worksheet>`;
    const bigXlsx = buildTestZip([
      { name: 'xl/workbook.xml', content: bigWb },
      { name: 'xl/_rels/workbook.xml.rels', content: bigRels },
      { name: 'xl/sharedStrings.xml', content: bigSst },
      { name: 'xl/worksheets/sheet1.xml', content: bigSheet },
    ]);
    const bigStart = Date.now();
    expect(() =>
      parseVnaccsCustomsDeclarations(
        { kind: 'file', filename: 'big-sst.xlsx', content: bigXlsx },
        { orgId: 'org-1', period: '2026-09', inflateRaw: inflateRawSync },
      ),
    ).toThrow(expect.objectContaining({ code: 'EMPTY_DECLARATION' }));
    expect(Date.now() - bigStart).toBeLessThan(1500);

    const vnCsv = [
      'Số tờ khai,Ngày thông quan,Loại tiền,Tỷ giá,Trị giá nguyên tệ,Tiền thuế GTGT',
      '105008,2026-09-12,KRW,18.123,100000,181230',
    ].join('\n');
    const parsed = parseVnaccsCustomsDeclarations(
      { kind: 'file', filename: 'krw.csv', content: vnCsv },
      { orgId: 'org-1', period: '2026-09' },
    );
    const lowUnitCsv = [
      'Số tờ khai,Loại hình,Ngày thông quan,Loại tiền,Tỷ giá,Trị giá nguyên tệ,Tiền thuế GTGT',
      '105017,A11,2026-09-12,KRW,"18,235",1000,1824',
      '105018,A11,2026-09-13,JPY,"162,735",1000,16274',
    ].join('\n');
    const lowUnit = parseVnaccsCustomsDeclarations(
      { kind: 'file', filename: 'low-unit.csv', content: lowUnitCsv },
      { orgId: 'org-1', period: '2026-09' },
    );
    expect(lowUnit.declarations[0]?.customsExchangeRate).toBe('18.235');
    expect(lowUnit.declarations[0]?.cifVnd).toBe('18235');
    expect(lowUnit.declarations[1]?.customsExchangeRate).toBe('162.735');
    expect(lowUnit.declarations[1]?.cifVnd).toBe('162735');

    expect(parsed.declarations[0]?.customsExchangeRate).toBe('18.123');
    expect(parsed.declarations[0]?.cifVnd).toBe('1812300');
    expect(parsed.declarations[0]?.importVatVnd).toBe('181230');
    expect(parsed.warnings.some((w) => w.includes('omitted declaration direction'))).toBe(true);

    const missingVat = parseVnaccsCustomsDeclarations(
      {
        kind: 'structured',
        declarations: [{ declarationNo: '105009', direction: 'A11', clearanceDate: '2026-09-12', cifVnd: '1000000' }],
      },
      { orgId: 'org-1', period: '2026-09' },
    );
    expect(missingVat.declarations[0]?.importVatVnd).toBe('0');
    expect(missingVat.warnings.some((w) => w.includes('no import VAT amount or VAT rate'))).toBe(true);
  });

  it('warns on ambiguous HS-line cifForeign in auto mode and rejects amount rows missing both declarationNo and hsCode', () => {
    const ambigCsv = [
      'declarationNo,direction,clearanceDate,currencyCode,customsExchangeRate,hsCode,cifForeign',
      '105013,A11,2026-09-12,USD,25000,84713020,10.000',
    ].join('\n');
    const parsed = parseVnaccsCustomsDeclarations(
      { kind: 'file', filename: 'ambig.csv', content: ambigCsv },
      { orgId: 'org-1', period: '2026-09' },
    );
    expect(parsed.warnings.some((w) => w.includes('ambiguous USD amount'))).toBe(true);

    const orphanMoneyCsv = [
      'declarationNo,direction,clearanceDate,supplierName,description,hsCode,cifVnd',
      '105014,A11,2026-09-12,Công ty A,Thiết bị,84713020,1000000',
      ',,,,,,500000',
    ].join('\n');
    expect(() =>
      parseVnaccsCustomsDeclarations(
        { kind: 'file', filename: 'orphan.csv', content: orphanMoneyCsv },
        { orgId: 'org-1', period: '2026-09' },
      ),
    ).toThrow(expect.objectContaining({ code: 'MISSING_REQUIRED_FIELD' }));

    const congTyOrphanCsv = [
      'declarationNo,direction,clearanceDate,supplierName,description,hsCode,cifVnd',
      '105015,A11,2026-09-12,Công ty A,Máy,84713020,1000000',
      ',,,Công ty TNHH ABC,Máy công nghiệp,,500000',
    ].join('\n');
    const suffixedCsv = [
      'Số tờ khai,Loại hình,Ngày thông quan,Trị giá tính thuế (VND),Thuế NK (VND),Thuế TTĐB (VND),Thuế BVMT (đ),Thuế GTGT (VNĐ)',
      '105016,A11,2026-09-12,100000000,5000000,1000000,200000,10620000',
      'Tổng cộng,,,100000000,5000000,1000000,200000,10620000',
    ].join('\n');
    const suffixed = parseVnaccsCustomsDeclarations(
      { kind: 'file', filename: 'suffixed.csv', content: suffixedCsv },
      { orgId: 'org-1', period: '2026-09' },
    );
    expect(suffixed.declarations).toHaveLength(1);
    expect(suffixed.declarations[0]?.importDutyVnd).toBe('5000000');
    expect(suffixed.declarations[0]?.sctVnd).toBe('1000000');
    expect(suffixed.declarations[0]?.envTaxVnd).toBe('200000');
    expect(suffixed.declarations[0]?.importVatVnd).toBe('10620000');

    expect(() =>
      parseVnaccsCustomsDeclarations(
        { kind: 'file', filename: 'congty-orphan.csv', content: congTyOrphanCsv },
        { orgId: 'org-1', period: '2026-09' },
      ),
    ).toThrow(expect.objectContaining({ code: 'MISSING_REQUIRED_FIELD' }));
  });

  it('handles nested XML declaration wrappers with multiple inner declarations without losing any', () => {
    const xml = `<Root><ToKhaiHQ><ToKhai><SoToKhai>105007</SoToKhai><MaLoaiHinh>A11</MaLoaiHinh><NgayThongQuan>2026-09-10</NgayThongQuan><TongTriGiaTinhThue>50000000</TongTriGiaTinhThue><TongThueGTGT>5000000</TongThueGTGT></ToKhai><ToKhai><SoToKhai>105012</SoToKhai><MaLoaiHinh>A11</MaLoaiHinh><NgayThongQuan>2026-09-15</NgayThongQuan><TongTriGiaTinhThue>30000000</TongTriGiaTinhThue><TongThueGTGT>3000000</TongThueGTGT></ToKhai></ToKhaiHQ></Root>`;
    const parsed = parseVnaccsCustomsDeclarations(
      { kind: 'file', filename: 'nested.xml', content: xml },
      { orgId: 'org-1', period: '2026-09' },
    );
    expect(parsed.declarations).toHaveLength(2);
    expect(parsed.totals.cifVnd).toBe('80000000');
    expect(parsed.totals.importVatVnd).toBe('8000000');

    // 12-digit VNACCS amended pair (same 11-digit base, different 12th counter digit) must fail closed.
    const amendedPairXml = `<Root><ToKhai><SoToKhai>105008887770</SoToKhai><MaLoaiHinh>A11</MaLoaiHinh><NgayThongQuan>2026-09-10</NgayThongQuan><TongTriGiaTinhThue>50000000</TongTriGiaTinhThue><TongThueGTGT>5000000</TongThueGTGT></ToKhai><ToKhai><SoToKhai>105008887771</SoToKhai><MaLoaiHinh>A11</MaLoaiHinh><NgayThongQuan>2026-09-11</NgayThongQuan><TongTriGiaTinhThue>52000000</TongTriGiaTinhThue><TongThueGTGT>5200000</TongThueGTGT></ToKhai></Root>`;
    expect(() =>
      parseVnaccsCustomsDeclarations(
        { kind: 'file', filename: 'amended.xml', content: amendedPairXml },
        { orgId: 'org-1', period: '2026-09' },
      ),
    ).toThrow(expect.objectContaining({ code: 'DUPLICATE_DECLARATION' }));
  });

  it('parses CSV declarations and preserves USD decimal values without mangling single-dot decimals', () => {
    const csv = [
      'declarationNo,direction,clearanceDate,currencyCode,customsExchangeRate,cifForeign,cifVnd,importVatVnd',
      '105004,A11,2026-09-20,USD,25000,1.234,30850,3085',
    ].join('\n');
    const result = parseVnaccsCustomsDeclarations(
      { kind: 'file', filename: 'import.csv', content: csv },
      { orgId: 'org-1', period: '2026-09' },
    );
    expect(result.declarations[0]?.cifForeign).toBe('1.234');
    expect(result.declarations[0]?.cifVnd).toBe('30850');
    expect(sanitizeCustomsText('  +1+1')).toBe("'+1+1");
    expect(() =>
      parseVnaccsCustomsDeclarations(
        { kind: 'file', filename: 'bad.pdf', content: 'not supported' },
        { orgId: 'org-1', period: '2026-09' },
      ),
    ).toThrow(CustomsParseError);
  });
});
