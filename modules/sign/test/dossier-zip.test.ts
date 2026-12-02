// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for zero-dependency ZIP builder, entry path sanitization, byte budgets,
// formula-safe CSV export, and deterministic audit readiness checks (#5965, Slice 7c-5).
import { crc32, inflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { SIGN_DOSSIER_MAX_ENTRIES, SIGN_DOSSIER_MAX_RAW_BYTES } from '@ludy/kernel-contract';
import {
  buildDossierZip,
  buildDossierZipWithManifest,
  sanitizeZipEntryPath,
} from '../src/dossier-zip.ts';
import {
  buildAuditDossierCsv,
  buildAuditDossierReadme,
  computeDossierReadiness,
  dossierCsvCell,
  type SignDossierEnvelopeItem,
} from '../src/dossier.ts';

interface ParsedZipEntry {
  readonly name: string;
  readonly method: number;
  readonly crc: number;
  readonly rawData: Uint8Array;
}

function parseZip(zipBytes: Uint8Array): ParsedZipEntry[] {
  const buf = Buffer.from(zipBytes);
  const out: ParsedZipEntry[] = [];
  let pos = 0;

  while (pos + 4 <= buf.length) {
    const sig = buf.readUInt32LE(pos);
    if (sig === 0x02014b50 || sig === 0x06054b50) break;
    expect(sig).toBe(0x04034b50);

    const method = buf.readUInt16LE(pos + 8);
    const crc = buf.readUInt32LE(pos + 14);
    const compSize = buf.readUInt32LE(pos + 18);
    const uncompSize = buf.readUInt32LE(pos + 22);
    const nameLen = buf.readUInt16LE(pos + 26);
    const extraLen = buf.readUInt16LE(pos + 28);

    const nameStart = pos + 30;
    const dataStart = nameStart + nameLen + extraLen;
    const name = buf.subarray(nameStart, nameStart + nameLen).toString('utf8');
    const payload = buf.subarray(dataStart, dataStart + compSize);
    const rawData =
      method === 0
        ? Uint8Array.from(payload)
        : method === 8
          ? Uint8Array.from(inflateRawSync(payload))
          : (() => {
              throw new Error(`Unexpected compression method ${method}`);
            })();

    expect(rawData.byteLength).toBe(uncompSize);
    expect(crc32(rawData) >>> 0).toBe(crc);

    out.push({ name, method, crc, rawData });
    pos = dataStart + compSize;
  }

  // Verify End of Central Directory count matches local headers.
  const eocdPos = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  expect(eocdPos).toBeGreaterThan(0);
  expect(buf.readUInt16LE(eocdPos + 8)).toBe(out.length);
  expect(buf.readUInt16LE(eocdPos + 10)).toBe(out.length);

  return out;
}

describe('buildDossierZip & path sanitization (#5965)', () => {
  it('uses STORE (method 0) for PDF/PNG/JPEG and DEFLATE (method 8) for CSV/JSON/TXT with valid CRC-32', () => {
    const pdfBytes = Buffer.from('%PDF-1.4\n% binary-test\n%%EOF\n', 'utf8');
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const csvBytes = Buffer.from('\uFEFFEnvelope ID,Title\r\n1,Test\r\n'.repeat(10), 'utf8');
    const jsonBytes = Buffer.from(JSON.stringify({ ok: true, items: ['a', 'b', 'c'] }), 'utf8');
    const txtBytes = Buffer.from('SHA-256 verification guide\r\n', 'utf8');

    const result = buildDossierZipWithManifest([
      { name: '01-env/sealed.pdf', data: pdfBytes },
      { name: '01-env/deposit-vietqr.PNG', data: pngBytes },
      { name: '01-env/photo.jpg', data: pngBytes },
      { name: '00-bang-ke-hop-dong.csv', data: csvBytes },
      { name: 'audit-readiness.json', data: jsonBytes },
      { name: 'README-xac-thuc.txt', data: txtBytes },
    ]);

    const parsed = parseZip(result.bytes);
    expect(parsed.map((p) => p.name)).toEqual([
      '01-env/sealed.pdf',
      '01-env/deposit-vietqr.PNG',
      '01-env/photo.jpg',
      '00-bang-ke-hop-dong.csv',
      'audit-readiness.json',
      'README-xac-thuc.txt',
    ]);
    expect(parsed[0]!.method).toBe(0);
    expect(parsed[1]!.method).toBe(0);
    expect(parsed[2]!.method).toBe(0);
    expect(parsed[3]!.method).toBe(8);
    expect(parsed[4]!.method).toBe(8);
    expect(parsed[5]!.method).toBe(8);
    expect(Buffer.from(parsed[0]!.rawData).equals(pdfBytes)).toBe(true);
    expect(Buffer.from(parsed[3]!.rawData).equals(csvBytes)).toBe(true);
  });

  it('strips .. traversal, leading /, backslashes, NUL bytes, and bidi controls, and deduplicates collisions', () => {
    expect(sanitizeZipEntryPath('/../../etc/passwd')).toBe('etc/passwd');
    expect(sanitizeZipEntryPath('C:\\Windows\\System32\\..\\evil\u0000\u202E.pdf')).toBe('Windows/System32/evil.pdf');
    expect(sanitizeZipEntryPath('///...///..///')).toBe('file');

    const zip = buildDossierZip([
      { name: '/../../hop-dong.pdf', data: Buffer.from('one') },
      { name: 'hop-dong.pdf', data: Buffer.from('two') },
      { name: 'HOP-DONG.PDF', data: Buffer.from('three') },
    ]);
    const parsed = parseZip(zip);
    expect(parsed.map((p) => p.name)).toEqual(['hop-dong.pdf', 'hop-dong-2.pdf', 'HOP-DONG-3.PDF']);
    expect(Buffer.from(parsed[1]!.rawData).toString('utf8')).toBe('two');
  });

  it('enforces <= 65,535 entries and <= 150 MiB total raw byte budget', () => {
    const tooMany = Array.from({ length: SIGN_DOSSIER_MAX_ENTRIES + 1 }, () => ({
      name: 'a.txt',
      data: new Uint8Array(0),
    }));
    expect(() => buildDossierZip(tooMany)).toThrowError(/vượt quá giới hạn/);

    const chunk = new Uint8Array(50 * 1024 * 1024);
    expect(() =>
      buildDossierZip([
        { name: '1.pdf', data: chunk },
        { name: '2.pdf', data: chunk },
        { name: '3.pdf', data: chunk },
        { name: '4.txt', data: new Uint8Array(1) },
      ]),
    ).toThrowError(/150 MiB/);
    expect(SIGN_DOSSIER_MAX_RAW_BYTES).toBe(150 * 1024 * 1024);
  });
});

describe('formula-safe CSV & README generation (#5965)', () => {
  it('neutralizes =, +, -, @, tab, CR, and LF formula prefixes with UTF-8 BOM and CRLF rows', () => {
    expect(dossierCsvCell("=cmd|'/C calc'!A0")).toBe("'=cmd|'/C calc'!A0");
    expect(dossierCsvCell('=SUM("1,2")')).toBe(`"'=SUM(""1,2"")"`);
    expect(dossierCsvCell('+1+1')).toBe("'+1+1");
    expect(dossierCsvCell('-1+1')).toBe("'-1+1");
    expect(dossierCsvCell('@SUM(1+1)')).toBe("'@SUM(1+1)");
    expect(dossierCsvCell('\t=1+1')).toBe("'\t=1+1");
    expect(dossierCsvCell('\r=1+1')).toBe(`"'\r=1+1"`);
    expect(dossierCsvCell('\n=1+1')).toBe(`"'\n=1+1"`);
    expect(dossierCsvCell(null)).toBe('');

    const item: SignDossierEnvelopeItem = {
      envelopeId: '01900000-0000-7000-8000-000000000001',
      folderName: '01-CS-ABCD-1234-EFGH-hop-dong',
      sealedSha256: 'a'.repeat(64),
      parentEnvelopeId: '01900000-0000-7000-8000-000000000000',
      relationshipKind: 'addendum',
      files: [],
      readiness: {
        envelopeId: '01900000-0000-7000-8000-000000000001',
        title: '=HYPERLINK("http://evil.invalid","Click")',
        status: 'completed',
        sealStatus: 'sealed',
        certificateCode: 'CS-ABCD-1234-EFGH',
        sourceKind: 'standalone',
        counterpartyName: '+Cong ty TNHH Minh Anh',
        taxCode: '0312345678',
        contractValue: '15000000',
        formulaTotal: '15000000',
        currency: 'VND',
        sentAt: '2026-07-01T08:00:00.000Z',
        completedAt: '2026-07-02T09:00:00.000Z',
        effectiveDate: '2026-07-01',
        expiryDate: '2027-07-01',
        depositMemo: 'CK-AB12CD34',
        depositAmount: '3000000',
        depositCurrency: 'VND',
        hasDepositProof: true,
        kycStatus: 'matched',
        hasChildFollowup: true,
        readinessStatus: 'ready',
        missingItems: [],
        issues: [],
      },
    };

    const csv = buildAuditDossierCsv([item]);
    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv).toContain('\r\n');
    expect(csv).toContain(`"'=HYPERLINK(""http://evil.invalid"",""Click"")"`);
    expect(csv).toContain("'+Cong ty TNHH Minh Anh");
    expect(csv).toContain('0312345678');
    expect(csv).toContain('CK-AB12CD34');

    const readme = buildAuditDossierReadme({
      mode: 'single',
      generatedAt: '2026-07-02T09:00:00.000Z',
      items: [item],
      fileManifest: [
        {
          path: 'sealed.pdf',
          sha256: 'a'.repeat(64),
          sizeBytes: 1234,
          envelopeId: item.envelopeId,
          kind: 'sealed',
        },
      ],
    });
    expect(readme).toContain('shasum -a 256');
    expect(readme).toContain('sha256sum');
    expect(readme).toContain('Get-FileHash');
    expect(readme).toContain('a'.repeat(64));
    expect(readme).not.toMatch(/[\u2013\u2014]/);
  });
});

describe('computeDossierReadiness deterministic checks (#5965)', () => {
  it('flags formula total mismatch via Decimal, KYC mismatch, and missing deposit proof', () => {
    const res = computeDossierReadiness({
      envelopeId: '01900000-0000-7000-8000-000000000010',
      title: 'Hop dong cung cap',
      status: 'completed',
      sealStatus: 'sealed',
      certificateCode: 'CS-1111-2222-3333',
      sourceKind: 'standalone',
      parentEnvelopeId: null,
      sentAt: '2026-07-01T00:00:00.000Z',
      completedAt: '2026-07-02T00:00:00.000Z',
      obligation: {
        status: 'confirmed',
        counterpartyName: 'Cong ty B',
        contractValue: '10000000.0000',
        currency: 'VND',
        effectiveDate: '2026-07-01',
        expiryDate: '2026-12-31',
      },
      formulaFields: [
        { fieldKey: 'tam_tinh', label: 'Tam tinh', valueText: '9000000' },
        { fieldKey: 'tong_cong', label: 'Tong cong thanh toan', valueText: '11000000' },
      ],
      taxCodeFields: [],
      kycChecks: [
        {
          status: 'mismatch',
          findingsJson: { expectedTaxCode: '0312345678' },
        },
      ],
      hasChildFollowup: false,
      deposit: {
        memoToken: 'CK-MEMO1234',
        amount: '2000000',
        currency: 'VND',
        signerProofFileId: null,
      },
    });

    expect(res.readinessStatus).toBe('attention');
    expect(res.taxCode).toBe('0312345678');
    expect(res.formulaTotal).toBe('11000000');
    expect(res.issues.map((i) => i.code)).toEqual([
      'formula_value_mismatch',
      'kyc_mismatch',
      'missing_followup_termination',
      'deposit_missing_proof',
    ]);
  });

  it('ignores subtotal/VAT-only formula fields, keeps pending KYC distinct from matched, and separates depositCurrency from USD contract currency', () => {
    const res = computeDossierReadiness({
      envelopeId: '01900000-0000-7000-8000-000000000012',
      title: 'USD service contract with VAT-only formula',
      status: 'completed',
      sealStatus: 'sealed',
      certificateCode: 'CS-2222-3333-4444',
      sourceKind: 'standalone',
      parentEnvelopeId: null,
      sentAt: '2026-07-01T00:00:00.000Z',
      completedAt: '2026-07-02T00:00:00.000Z',
      obligation: {
        status: 'confirmed',
        counterpartyName: 'Acme Corp',
        contractValue: '1000.00',
        currency: 'USD',
        effectiveDate: '2026-07-01',
        expiryDate: '2026-12-31',
      },
      formulaFields: [
        { fieldKey: 'subtotal', label: 'Subtotal', valueText: '900.00' },
        { fieldKey: 'vat_10', label: 'Thue VAT 10%', valueText: '100.00' },
      ],
      taxCodeFields: [],
      kycChecks: [
        { status: 'matched', findingsJson: { expectedTaxCode: '0312345678' } },
        { status: 'pending', findingsJson: {} },
      ],
      hasChildFollowup: true,
      deposit: {
        memoToken: 'CK-USDVND01',
        amount: '5000000',
        currency: 'VND',
        signerProofFileId: '01900000-0000-7000-8000-000000000088',
      },
      restrictedCoreFiles: true,
    });

    expect(res.currency).toBe('USD');
    expect(res.depositCurrency).toBe('VND');
    expect(res.formulaTotal).toBeNull();
    expect(res.kycStatus).toBe('pending');
    expect(res.readinessStatus).toBe('incomplete');
    expect(res.issues.map((i) => i.code)).toEqual(['kyc_pending', 'core_evidence_restricted']);
  });

  it('marks completed sealed envelope with matching Decimal formula, KYC, child link, and deposit proof as ready', () => {
    const res = computeDossierReadiness({
      envelopeId: '01900000-0000-7000-8000-000000000011',
      title: 'Hop dong hoan chinh',
      status: 'completed',
      sealStatus: 'sealed',
      certificateCode: 'CS-1111-2222-4444',
      sourceKind: 'standalone',
      parentEnvelopeId: null,
      sentAt: '2026-07-01T00:00:00.000Z',
      completedAt: '2026-07-02T00:00:00.000Z',
      obligation: {
        status: 'confirmed',
        counterpartyName: 'Cong ty C',
        contractValue: '10800000.0000',
        currency: 'VND',
        effectiveDate: '2026-07-01',
        expiryDate: '2026-12-31',
      },
      formulaFields: [{ fieldKey: 'tong_thanh_toan', label: 'Tong thanh toan', valueText: '10800000' }],
      taxCodeFields: [],
      kycChecks: [
        {
          status: 'matched',
          findingsJson: {
            documentKind: 'dkkd',
            extractedTaxCodes: ['0109998887'],
            deterministicChecks: [{ category: 'tax_code', status: 'matched' }],
          },
        },
      ],
      hasChildFollowup: true,
      deposit: {
        memoToken: 'CK-MEMO9999',
        amount: '1000000',
        currency: 'VND',
        signerProofFileId: '01900000-0000-7000-8000-000000000099',
      },
    });

    expect(res.readinessStatus).toBe('ready');
    expect(res.issues).toEqual([]);
    expect(res.missingItems).toEqual([]);
    expect(res.taxCode).toBe('0109998887');
  });

  it('requires corporate DKKD/tax_code verification (not CCCD alone) and extracts Vietnamese "Mã số thuế" labels', () => {
    const res = computeDossierReadiness({
      envelopeId: '01900000-0000-7000-8000-000000000013',
      title: 'Hop dong chi moi xac minh CCCD',
      status: 'completed',
      sealStatus: 'sealed',
      certificateCode: 'CS-3333-4444-5555',
      sourceKind: 'standalone',
      parentEnvelopeId: null,
      sentAt: '2026-07-01T00:00:00.000Z',
      completedAt: '2026-07-02T00:00:00.000Z',
      obligation: {
        status: 'confirmed',
        counterpartyName: 'Cong ty D',
        contractValue: '5000000',
        currency: 'VND',
        effectiveDate: '2026-07-01',
        expiryDate: '2026-12-31',
      },
      formulaFields: [],
      taxCodeFields: [{ fieldKey: null, label: 'Mã số thuế', valueText: '0301234567' }],
      kycChecks: [
        {
          status: 'matched',
          findingsJson: {
            documentKind: 'cccd',
            deterministicChecks: [{ category: 'national_id', status: 'matched' }],
          },
        },
      ],
      hasChildFollowup: true,
      deposit: null,
    });

    expect(res.taxCode).toBe('0301234567');
    expect(res.kycStatus).toBeNull();
    expect(res.readinessStatus).toBe('incomplete');
    expect(res.issues.map((i) => i.code)).toEqual(['kyc_missing']);
  });

  it('keeps depositAmount null (never literal "null") when unresolved formula deposit has amount = null (#5964)', () => {
    const res = computeDossierReadiness({
      envelopeId: '01900000-0000-7000-8000-000000000014',
      title: 'Hop dong dat coc cong thuc dang cho dien',
      status: 'sent',
      sealStatus: null,
      certificateCode: null,
      sourceKind: 'standalone',
      parentEnvelopeId: null,
      sentAt: '2026-07-01T00:00:00.000Z',
      completedAt: null,
      obligation: null,
      formulaFields: [{ fieldKey: 'tong_coc', label: 'Tong cong', valueText: null }],
      taxCodeFields: [],
      kycChecks: [],
      hasChildFollowup: false,
      deposit: {
        memoToken: 'CK-FORM0001',
        amount: null,
        currency: 'VND',
        signerProofFileId: null,
      },
    });

    expect(res.depositMemo).toBe('CK-FORM0001');
    expect(res.depositAmount).toBeNull();
    expect(res.depositCurrency).toBe('VND');
    expect(res.hasDepositProof).toBe(false);

    const csv = buildAuditDossierCsv([
      {
        envelopeId: res.envelopeId,
        folderName: '01-env-hop-dong',
        sealedSha256: null,
        parentEnvelopeId: null,
        relationshipKind: null,
        files: [],
        readiness: res,
      },
    ]);
    expect(csv).toContain('CK-FORM0001,,VND');
    expect(csv).not.toContain(',null,');
  });
});
