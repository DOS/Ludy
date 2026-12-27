// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Wave 8B-1 (issue #11096):
// Deterministic 5-Folder Tax-Audit Dossier ZIP builder, INDEX.csv + MANIFEST.sha256.json,
// verifyTaxAuditDossierManifest(), Zip-Slip & Windows reserved filename guards,
// CSV formula-injection neutralization, and entry/byte hard caps.
import { describe, expect, it } from 'vitest';
import {
  TAX_AUDIT_DOSSIER_STATUS,
  TB_SUPPORTING_ACCOUNT_CODES,
} from '@ludy/kernel-contract';
import { evaluateCitExpenseEvidence } from '../src/domain/cit-expense-evidence.ts';
import { evaluateTbSupportingRollForward } from '../src/domain/tb-supporting-rollforward.ts';
import {
  TAX_AUDIT_DOSSIER_INDEX_HEADER,
  TAX_AUDIT_DOSSIER_MAX_ENTRIES,
  TAX_AUDIT_DOSSIER_MAX_ORIGINAL_FILES,
  TAX_AUDIT_DOSSIER_MAX_RAW_BYTES,
  buildDeterministicZip,
  buildNeutralizedCsvBytes,
  buildTaxAuditDossierArchive,
  canonicalJsonStringify,
  isSafeTaxDossierZipPath,
  neutralizeCsvCell,
  parseDeterministicZip,
  sanitizeTaxDossierZipPath,
  verifyTaxAuditDossierManifest,
  type TaxAuditDossierBuildInput,
} from '../src/tax-audit-dossier-zip.ts';
import {
  activeTaxAuditDossierGrantCount,
  claimTaxAuditDossierOriginalFiles,
  collectPeriodMissingSourceFindings,
  detectTrackedAccountsFromExplanation,
  isAllowedTaxDossierOriginalFileSource,
  normalizeExplanationPeriodYm,
  taxFilingPeriodsForMonths,
  withTaxAuditDossierOriginalFiles,
} from '../src/tax-audit-dossier.ts';

const ENTITY_ID = '00000000-0000-4000-8000-0000000000a1';

function makeSampleInput(): TaxAuditDossierBuildInput {
  const tb = evaluateTbSupportingRollForward({
    month: '2026-07',
    legalEntityId: ENTITY_ID,
    asOfDate: '2026-07-31',
    accounts: [
      {
        accountCode: '131',
        priorCumulativeDebit: '50000000',
        priorCumulativeCredit: '0',
        currentCumulativeDebit: '50000000',
        currentCumulativeCredit: '0',
        evidence: [
          {
            id: 'bcr-1',
            source: 'balance_confirmation_request',
            date: '2026-06-30',
            periodYm: '2026-06',
            reference: 'BCR-131',
            summary: '=CMD("evil")',
            amount: '50000000',
            status: 'confirmed',
            fileId: null,
            filename: null,
          },
        ],
      },
    ],
  });

  const cit = evaluateCitExpenseEvidence([], {
    month: '2026-07',
    legalEntityId: ENTITY_ID,
    asOfDate: '2026-07-31',
    citRate: '0.2',
  });

  return {
    scope: 'month',
    period: '2026-07',
    fiscalYearEndMonth: 12,
    periods: ['2026-07'],
    legalEntityId: ENTITY_ID,
    invoices: [
      {
        documentId: '00000000-0000-4000-8000-000000000101',
        periodYm: '2026-07',
        direction: 'purchase',
        invoiceDate: '2026-07-10',
        entryDate: '2026-07-10',
        invoiceSeries: '1C26TAA',
        invoiceNumber: '0000101',
        partyName: '=HYPERLINK("https://evil.example","Vendor")',
        partyTaxCode: '0109999999',
        currency: 'VND',
        subtotal: '10000000',
        vatAmount: '1000000',
        total: '11000000',
        paymentMethod: 'TM/CK',
        taxAuthorityCode: 'M1-26-00001',
        hasOriginalFile: true,
      },
    ],
    originalFiles: [
      {
        documentId: '00000000-0000-4000-8000-000000000101',
        fileId: '00000000-0000-4000-8000-000000000201',
        periodYm: '2026-07',
        direction: 'purchase',
        invoiceSeries: '1C26TAA',
        invoiceNumber: '0000101',
        filename: '../../CON.xml',
        contentType: 'application/xml',
        sha256: 'a'.repeat(64),
        bytes: Buffer.from('<HDon><TTChung><SHDon>0000101</SHDon></TTChung></HDon>', 'utf8'),
      },
    ],
    originalFilesSkippedCount: 0,
    bankChecks: [
      {
        periodYm: '2026-07',
        check: {
          bankAccount: '1121',
          asOfDate: '2026-07-31',
          statementBalance: '150000000',
          ledgerBalance: '150000000',
          difference: '0',
          matched: true,
          likelyCause: null,
          manualVoucherCount: 0,
          duplicateLineCount: 0,
          balanceBreakCount: 0,
        },
      },
    ],
    tbRollForwards: [tb],
    citChecklists: [cit],
    taxFilingReceipts: [
      {
        id: '00000000-0000-4000-8000-000000000301',
        period: '2026-07',
        returnKind: 'vat_01_gtgt',
        fileName: 'receipt-2026-07.pdf',
        contentType: 'application/pdf',
        fileSha256: 'b'.repeat(64),
        receiptNumber: 'TB-2026-07-001',
        submittedOn: '2026-08-18',
        recordedAt: '2026-08-18T10:00:00.000Z',
      },
    ],
    vatFiledReturns: [],
    vatDraftXmls: [
      {
        period: '2026-07',
        xml: '<?xml version="1.0" encoding="UTF-8"?><HSoThueDTu/>',
      },
    ],
    periodStatuses: [
      {
        periodYm: '2026-07',
        locked: true,
        invoiceCount: 1,
        bankAccountCheckCount: 1,
        bankMismatchedCount: 0,
        tbAttentionCount: 0,
        citFlaggedInvoiceCount: 0,
        citIncompleteInvoiceCount: 0,
        taxFilingReceiptCount: 1,
        hasVatDraftXml: true,
        hasAnyData: true,
      },
    ],
    missingSourcePeriods: [],
    missingSourceFindings: [],
  };
}

describe('tax-audit-dossier-zip domain (#11096)', () => {
  it('neutralizes CSV formula injection while preserving ISO dates, months, and signed numbers', () => {
    expect(neutralizeCsvCell('=1+1')).toBe("'=1+1");
    expect(neutralizeCsvCell('+SUM(A1:A2)')).toBe("'+SUM(A1:A2)");
    expect(neutralizeCsvCell('-CMD()')).toBe("'-CMD()");
    expect(neutralizeCsvCell('@IMPORTXML()')).toBe("'@IMPORTXML()");
    expect(neutralizeCsvCell('\t=1+1')).toBe("'\t=1+1");
    expect(neutralizeCsvCell('\r=1+1')).toBe("'\r=1+1");
    expect(neutralizeCsvCell('   =2+2')).toBe("'   =2+2");

    // Safe values preserved untouched
    expect(neutralizeCsvCell('2026-07-15')).toBe('2026-07-15');
    expect(neutralizeCsvCell('2026-07')).toBe('2026-07');
    expect(neutralizeCsvCell('-1500000.50')).toBe('-1500000.50');
    expect(neutralizeCsvCell('+250000')).toBe('+250000');
    expect(neutralizeCsvCell('0')).toBe('0');

    const csvBytes = buildNeutralizedCsvBytes(['Col'], [['=HYPERLINK("x")'], ['-5000']]);
    const csvText = Buffer.from(csvBytes).toString('utf8');
    expect(csvText.startsWith('\uFEFF')).toBe(true);
    expect(csvText).toContain('"\'=HYPERLINK(""x"")"');
    expect(csvText).toContain('\n-5000\n');
  });

  it('blocks Zip-Slip traversal and guards Windows reserved filenames', () => {
    expect(sanitizeTaxDossierZipPath('../../etc/passwd')).toBe('etc/passwd');
    expect(sanitizeTaxDossierZipPath('C:\\Windows\\System32\\evil.xml')).toBe(
      'Windows/System32/evil.xml',
    );
    expect(sanitizeTaxDossierZipPath('01_Invoices/CON.txt')).toBe('01_Invoices/_CON.txt');
    expect(sanitizeTaxDossierZipPath('01_Invoices/nul.csv')).toBe('01_Invoices/_nul.csv');
    expect(sanitizeTaxDossierZipPath('01_Invoices/PRN')).toBe('01_Invoices/_PRN');
    expect(sanitizeTaxDossierZipPath('01_Invoices/AUX.pdf')).toBe('01_Invoices/_AUX.pdf');
    expect(sanitizeTaxDossierZipPath('01_Invoices/COM1.xml')).toBe('01_Invoices/_COM1.xml');
    expect(sanitizeTaxDossierZipPath('01_Invoices/LPT9.json')).toBe('01_Invoices/_LPT9.json');

    // Regression: isSafeTaxDossierZipPath must not use a stateful /g regex whose lastIndex leaks
    // across consecutive calls when the second unsafe char appears earlier than the first's offset.
    expect(isSafeTaxDossierZipPath('01_Invoices/very_long_segment_with_bad_char?.csv')).toBe(false);
    expect(isSafeTaxDossierZipPath('01_Invoices/a?b.csv')).toBe(false);
    expect(isSafeTaxDossierZipPath('01_Invoices/bell\x07.csv')).toBe(false);
    expect(isSafeTaxDossierZipPath('01_Invoices/del\x7f.csv')).toBe(false);
    expect(isSafeTaxDossierZipPath('01_Invoices/nl\n.csv')).toBe(false);
    expect(isSafeTaxDossierZipPath('01_Invoices/clean.csv')).toBe(true);
  });

  it('enforces maxEntries and maxRawBytes hard caps cleanly', () => {
    expect(() =>
      buildDeterministicZip(
        [
          { path: 'a.txt', data: Buffer.from('a') },
          { path: 'b.txt', data: Buffer.from('b') },
          { path: 'c.txt', data: Buffer.from('c') },
        ],
        { maxEntries: 2 },
      ),
    ).toThrow(/giới hạn 2/);

    expect(() =>
      buildDeterministicZip(
        [{ path: 'big.bin', data: Buffer.alloc(1024, 1) }],
        { maxRawBytes: 512 },
      ),
    ).toThrow(/20 MiB/);
  });

  it('builds a byte-for-byte deterministic 5-folder ZIP passing verifyTaxAuditDossierManifest()', () => {
    const first = buildTaxAuditDossierArchive(makeSampleInput());
    const second = buildTaxAuditDossierArchive(makeSampleInput());

    expect(first.zipSha256).toBe(second.zipSha256);
    expect(first.manifestSha256).toBe(second.manifestSha256);
    expect(Buffer.compare(Buffer.from(first.zipBytes), Buffer.from(second.zipBytes))).toBe(0);
    expect(first.fileName).toBe('Ludy_TaxAuditDossier_2026-07.zip');

    // Verify manifest & all entry SHA-256 digests
    const verified = verifyTaxAuditDossierManifest(first.zipBytes);
    expect(verified.ok).toBe(true);
    if (!verified.ok) return;

    expect(verified.manifest.status).toBe(TAX_AUDIT_DOSSIER_STATUS);
    expect(verified.manifest.humanSigningRequired).toBe(true);
    expect(verified.manifest.autoSigned).toBe(false);
    expect(verified.manifest.autoFiled).toBe(false);
    expect(verified.manifest.nonFilingBannerVi).toContain('không tự động ký số');

    const parsed = parseDeterministicZip(first.zipBytes);
    const paths = parsed.map((e) => e.path);

    // Exact 5 folders + 7 TK subfolders + root INDEX.csv + root MANIFEST.sha256.json
    expect(paths).toContain('01_Invoices/00_DanhMucHoaDon.csv');
    expect(paths).toContain('01_Invoices/invoices_summary.csv');
    expect(paths).toContain('02_Bank_Reconciliation/tk112_reconciliation.csv');
    expect(paths).toContain('02_Bank_Reconciliation/tk112_reconciliation.json');
    expect(paths).toContain('02_Bank_Reconciliation/tk112_summary.csv');
    expect(paths).toContain('03_TB_Supporting_Docs/tb_supporting_index.csv');
    expect(paths).toContain('03_TB_Supporting_Docs/tb_supporting_summary.json');
    for (const code of TB_SUPPORTING_ACCOUNT_CODES) {
      expect(paths).toContain(`03_TB_Supporting_Docs/TK_${code}/supporting_docs.csv`);
      expect(paths).toContain(`03_TB_Supporting_Docs/TK_${code}/rollforward.json`);
    }
    expect(paths).toContain('04_CIT_Expense_Evidence/cit_expense_evidence.csv');
    expect(paths).toContain('04_CIT_Expense_Evidence/cit_expense_evidence_summary.csv');
    expect(paths).toContain('05_Tax_Filings/filing_records.json');
    expect(paths).toContain('05_Tax_Filings/tax_filings_summary.csv');
    expect(paths).toContain('05_Tax_Filings/HTKK_01GTGT_2026-07.xml');
    expect(paths).toContain('INDEX.csv');
    expect(paths).toContain('MANIFEST.sha256.json');

    // Verify original invoice filename was sanitized against Zip-Slip & Windows reserved CON
    const origEntry = parsed.find((e) => e.path.startsWith('01_Invoices/originals/'));
    expect(origEntry).toBeDefined();
    expect(origEntry!.path).not.toContain('..');

    // Verify INDEX.csv header & UTF-8 BOM
    const indexEntry = parsed.find((e) => e.path === 'INDEX.csv')!;
    const indexText = indexEntry.data.toString('utf8');
    expect(indexText.startsWith('\uFEFF')).toBe(true);
    expect(indexText.split('\n')[0]).toBe(`\uFEFF${TAX_AUDIT_DOSSIER_INDEX_HEADER.join(',')}`);

    // Verify CSV formula injection was neutralized inside 00_DanhMucHoaDon.csv
    const invCsv = parsed.find((e) => e.path === '01_Invoices/00_DanhMucHoaDon.csv')!;
    expect(invCsv.data.toString('utf8')).toContain("'=HYPERLINK");
  });

  it('fails closed in verifyTaxAuditDossierManifest() when any entry or manifest is tampered', () => {
    const built = buildTaxAuditDossierArchive(makeSampleInput());
    const entries = parseDeterministicZip(built.zipBytes);

    // 1. Tamper with a content file without updating manifest
    const tamperedContent = entries.map((e) =>
      e.path === '01_Invoices/invoices_summary.csv'
        ? { path: e.path, data: Buffer.from('TAMPERED', 'utf8') }
        : { path: e.path, data: e.data },
    );
    const badZip1 = buildDeterministicZip(tamperedContent);
    const res1 = verifyTaxAuditDossierManifest(badZip1.bytes);
    expect(res1.ok).toBe(false);
    if (!res1.ok) {
      expect(res1.errors.some((err) => err.includes('SHA-256 mismatch'))).toBe(true);
    }

    // 2. Add an extra unmanifested entry
    const extraEntryZip = buildDeterministicZip([
      ...entries.map((e) => ({ path: e.path, data: e.data })),
      { path: '01_Invoices/sneaky.txt', data: Buffer.from('extra', 'utf8') },
    ]);
    const res2 = verifyTaxAuditDossierManifest(extraEntryZip.bytes);
    expect(res2.ok).toBe(false);
    if (!res2.ok) {
      expect(res2.errors.some((err) => err.includes('Unmanifested extra entry'))).toBe(true);
    }

    // 3. Tamper with manifest status (breaking DECLARATION_NOT_SENT invariant)
    const tamperedStatus = entries.map((e) => {
      if (e.path !== 'MANIFEST.sha256.json') return { path: e.path, data: e.data };
      const parsed = JSON.parse(e.data.toString('utf8')) as Record<string, unknown>;
      parsed.status = 'FILED';
      return { path: e.path, data: Buffer.from(JSON.stringify(parsed), 'utf8') };
    });
    const badZip3 = buildDeterministicZip(tamperedStatus);
    const res3 = verifyTaxAuditDossierManifest(badZip3.bytes);
    expect(res3.ok).toBe(false);
  });

  it('preserves custom .toJSON() values in canonicalJsonStringify and rejects out-of-bounds central directory entries', () => {
    const serialized = canonicalJsonStringify({
      b: new Date('2026-07-31T00:00:00.000Z'),
      a: { toJSON: () => 'custom-json-value' },
    });
    expect(JSON.parse(serialized)).toEqual({
      a: 'custom-json-value',
      b: '2026-07-31T00:00:00.000Z',
    });

    // Craft a ZIP whose central directory header claims nameLen extending past cdOffset + cdSize
    const valid = buildDeterministicZip([{ path: 'a.txt', data: Buffer.from('ok', 'utf8') }]);
    const malformed = Buffer.from(valid.bytes);
    const eocdOffset = malformed.length - 22;
    const cdOffset = malformed.readUInt32LE(eocdOffset + 16);
    malformed.writeUInt16LE(0xffff, cdOffset + 28); // nameLen > remaining central directory
    expect(() => parseDeterministicZip(malformed)).toThrow(/Central directory entry out of bounds/);
  });

  it('prevents concurrent grant clobbering and memory leaks when overlapping exports finish out of order', async () => {
    expect(activeTaxAuditDossierGrantCount()).toBe(0);
    let releaseA!: () => void;
    let releaseB!: () => void;
    const gateA = new Promise<void>((r) => {
      releaseA = r;
    });
    const gateB = new Promise<void>((r) => {
      releaseB = r;
    });

    const orgId = '00000000-0000-4000-8000-000000000001';
    const userId = '00000000-0000-4000-8000-000000000002';

    // Two overlapping requests for the same (org, entity, user, scope, period) finishing out of order (A before B)
    const reqA = withTaxAuditDossierOriginalFiles(
      {
        orgId,
        legalEntityId: ENTITY_ID,
        userId,
        scope: 'month',
        period: '2026-07',
        files: [],
        skippedCount: 1,
      },
      async () => {
        const claimed = claimTaxAuditDossierOriginalFiles(orgId, ENTITY_ID, userId, 'month', '2026-07');
        await gateA;
        return claimed?.skippedCount ?? -1;
      },
    );

    const reqB = withTaxAuditDossierOriginalFiles(
      {
        orgId,
        legalEntityId: ENTITY_ID,
        userId,
        scope: 'month',
        period: '2026-07',
        files: [],
        skippedCount: 2,
      },
      async () => {
        await gateB;
        const claimed = claimTaxAuditDossierOriginalFiles(orgId, ENTITY_ID, userId, 'month', '2026-07');
        return claimed?.skippedCount ?? -1;
      },
    );

    // Concurrent request for a different period is strictly isolated by (scope, period)
    const reqC = withTaxAuditDossierOriginalFiles(
      {
        orgId,
        legalEntityId: ENTITY_ID,
        userId,
        scope: 'month',
        period: '2026-08',
        files: [],
        skippedCount: 3,
      },
      async () => {
        const claimed = claimTaxAuditDossierOriginalFiles(orgId, ENTITY_ID, userId, 'month', '2026-08');
        return claimed?.skippedCount ?? -1;
      },
    );

    expect(activeTaxAuditDossierGrantCount()).toBeGreaterThanOrEqual(2);
    // Finish A BEFORE B (the exact order that previously leaked stateA via prev restoration)
    releaseA();
    const resA = await reqA;
    releaseB();
    const [resB, resC] = await Promise.all([reqB, reqC]);

    expect(resA).toBe(1);
    expect(resB).toBe(2);
    expect(resC).toBe(3);
    expect(activeTaxAuditDossierGrantCount()).toBe(0);
  });

  it('matches standalone tracked account codes in explanation keys without matching UUID hex substrings', () => {
    expect(
      detectTrackedAccountsFromExplanation('GENERAL_NOTE', '00000000-0000-4000-8000-000000a331f9'),
    ).toEqual([]);
    expect(
      detectTrackedAccountsFromExplanation('GENERAL_NOTE', 'abc141def-x242y-z341w'),
    ).toEqual([]);
    expect(detectTrackedAccountsFromExplanation('TK_331_AGING', 'account-141/2026-07')).toEqual([
      '141',
      '331',
    ]);
  });

  it('emits BANK_RECONCILIATION_MISMATCH for Folder 02 and SOURCE_TRUNCATED for Folder 04', () => {
    const findings = collectPeriodMissingSourceFindings({
      periodYm: '2026-07',
      invoiceCount: 12,
      bankCheckCount: 2,
      bankMismatchedCount: 1,
      tbAttentionCount: 0,
      tbEvidenceTruncated: false,
      citIncompleteInvoiceCount: 0,
      citWaitingClientInvoiceCount: 1,
      citPendingReviewInvoiceCount: 0,
      citSourceTruncated: true,
      receiptCount: 1,
    });

    expect(
      findings.some(
        (f) => f.code === 'BANK_RECONCILIATION_MISMATCH' && f.folder === '02_Bank_Reconciliation',
      ),
    ).toBe(true);
    expect(
      findings.some(
        (f) => f.code === 'SOURCE_TRUNCATED' && f.folder === '04_CIT_Expense_Evidence',
      ),
    ).toBe(true);
    expect(
      findings.some(
        (f) => f.code === 'CIT_EVIDENCE_INCOMPLETE' && f.folder === '04_CIT_Expense_Evidence',
      ),
    ).toBe(true);
    expect(findings.some((f) => f.code === 'NO_BANK_RECONCILIATION')).toBe(false);
  });

  it('rejects EOCD tampering, multi-disk archives, entry-count overflow, zip bombs, overlapping ranges, and LFH/CD desync (#11232)', () => {
    // 0-byte deflated file parses cleanly without Node zlib maxOutputLength=0 RangeError
    const emptyDeflate = buildDeterministicZip([
      { path: 'empty.txt', data: Buffer.alloc(0), compression: 'deflate' },
    ]);
    const parsedEmpty = parseDeterministicZip(emptyDeflate.bytes);
    expect(parsedEmpty).toHaveLength(1);
    expect(parsedEmpty[0]?.data.byteLength).toBe(0);

    const valid = buildDeterministicZip([
      { path: 'a.txt', data: Buffer.from('hello world', 'utf8'), compression: 'deflate' },
      { path: 'b.txt', data: Buffer.from('second file', 'utf8'), compression: 'deflate' },
    ]);

    // 1. EOCD trailing garbage / commentLen mismatch
    const withTrailing = Buffer.concat([Buffer.from(valid.bytes), Buffer.from('TRAILING')]);
    expect(() => parseDeterministicZip(withTrailing)).toThrow(/EOCD comment length invalid/);

    // 2. Multi-disk EOCD rejected
    const multiDisk = Buffer.from(valid.bytes);
    multiDisk.writeUInt16LE(1, multiDisk.length - 22 + 4);
    expect(() => parseDeterministicZip(multiDisk)).toThrow(/Multi-disk/);

    // 3. diskEntries !== totalEntries rejected
    const diskMismatch = Buffer.from(valid.bytes);
    diskMismatch.writeUInt16LE(1, diskMismatch.length - 22 + 8);
    expect(() => parseDeterministicZip(diskMismatch)).toThrow(/entry count mismatch/);

    // 4. totalEntries > TAX_AUDIT_DOSSIER_MAX_ENTRIES rejected
    const tooManyEntries = Buffer.from(valid.bytes);
    tooManyEntries.writeUInt16LE(TAX_AUDIT_DOSSIER_MAX_ENTRIES + 1, tooManyEntries.length - 22 + 8);
    tooManyEntries.writeUInt16LE(TAX_AUDIT_DOSSIER_MAX_ENTRIES + 1, tooManyEntries.length - 22 + 10);
    expect(() => parseDeterministicZip(tooManyEntries)).toThrow(/entry count exceeds maximum/);

    // 5. Cumulative raw bytes > TAX_AUDIT_DOSSIER_MAX_RAW_BYTES (21 x 1 MiB highly compressible zeros)
    const oneMiB = Buffer.alloc(1024 * 1024, 0);
    const bombEntries = Array.from({ length: 21 }, (_, idx) => ({
      path: `bomb_${String(idx).padStart(2, '0')}.txt`,
      data: oneMiB,
      compression: 'deflate' as const,
    }));
    const bombZip = buildDeterministicZip(bombEntries, {
      maxRawBytes: TAX_AUDIT_DOSSIER_MAX_RAW_BYTES + 2 * 1024 * 1024,
    });
    expect(() => parseDeterministicZip(bombZip.bytes)).toThrow(/maximum uncompressed size/);

    // 6. Overlapping [localOffset, dataEnd) ranges rejected
    const overlapping = Buffer.from(valid.bytes);
    const eocdPos = overlapping.length - 22;
    const cdOffset = overlapping.readUInt32LE(eocdPos + 16);
    const firstNameLen = overlapping.readUInt16LE(cdOffset + 28);
    const firstExtraLen = overlapping.readUInt16LE(cdOffset + 30);
    const firstCommentLen = overlapping.readUInt16LE(cdOffset + 32);
    const secondCdPos = cdOffset + 46 + firstNameLen + firstExtraLen + firstCommentLen;
    // Clone first CD header into second slot so both point to localOffset 0 with matching LFH fields
    overlapping.copy(overlapping, secondCdPos, cdOffset, secondCdPos);
    expect(() => parseDeterministicZip(overlapping)).toThrow(/Overlapping ZIP entry data range/);

    // 7. LFH / CD desync rejected (tamper LFH flags, method, crc32, name)
    const desyncFlags = Buffer.from(valid.bytes);
    desyncFlags.writeUInt16LE(0x0000, 6); // LFH flags != CD flags (0x0800)
    expect(() => parseDeterministicZip(desyncFlags)).toThrow(/Local file header mismatch/);

    const desyncCrc = Buffer.from(valid.bytes);
    desyncCrc.writeUInt32LE(0xdeadbeef, 14); // LFH crc != CD crc
    expect(() => parseDeterministicZip(desyncCrc)).toThrow(/Local file header mismatch/);

    const desyncName = Buffer.from(valid.bytes);
    desyncName[30] = 'x'.charCodeAt(0); // LFH filename 'x.txt' != CD filename 'a.txt'
    expect(() => parseDeterministicZip(desyncName)).toThrow(/Local file header mismatch/);
  });

  it('hardens Windows reserved space-before-dot, Bidi/overlength/trailing-dot paths, prefix tail truncation, and masked CSV formulas (#11232)', () => {
    // Windows reserved with whitespace before extension
    expect(sanitizeTaxDossierZipPath('01_Invoices/CON .pdf')).toBe('01_Invoices/_CON .pdf');
    expect(isSafeTaxDossierZipPath('01_Invoices/CON .pdf')).toBe(false);
    expect(isSafeTaxDossierZipPath('01_Invoices/nul .csv')).toBe(false);
    expect(isSafeTaxDossierZipPath('01_Invoices/COM1 .xml')).toBe(false);

    // Bidi RLO / zero-width invisible chars, over-length paths, leading/trailing spaces & trailing dots
    expect(isSafeTaxDossierZipPath('01_Invoices/inv\u202Efdp.exe')).toBe(false);
    expect(isSafeTaxDossierZipPath('01_Invoices/inv\u200B.csv')).toBe(false);
    expect(isSafeTaxDossierZipPath(`01_Invoices/${'a'.repeat(175)}.csv`)).toBe(false);
    expect(isSafeTaxDossierZipPath('01_Invoices/ trailing.csv')).toBe(false);
    expect(isSafeTaxDossierZipPath('01_Invoices/trailing.csv ')).toBe(false);
    expect(isSafeTaxDossierZipPath('01_Invoices/sub /file.csv')).toBe(false);
    expect(isSafeTaxDossierZipPath('01_Invoices/trailing-dot.')).toBe(false);
    expect(isSafeTaxDossierZipPath('01_Invoices/sub./file.csv')).toBe(false);

    // Prefix truncation landing on a Windows reserved dir name ("CON") or trailing dot gets re-sanitized
    const longDir = `${'a'.repeat(70)}/${'b'.repeat(60)}/CONSOLIDATED_DIR_NAME`;
    const sanitizedLong = sanitizeTaxDossierZipPath(`${longDir}/${'leaf_invoice_file_name_'.repeat(3)}.xml`);
    expect(Array.from(sanitizedLong).length).toBeLessThanOrEqual(180);
    expect(isSafeTaxDossierZipPath(sanitizedLong)).toBe(true);

    // Colliding 180-char paths stay <= 180 chars after dedupe and pass isSafeTaxDossierZipPath
    const maxLenPath = `${'d'.repeat(60)}/${'e'.repeat(59)}/${'f'.repeat(55)}.xml`;
    expect(Array.from(maxLenPath).length).toBe(180);
    const collidingZip = buildDeterministicZip([
      { path: maxLenPath, data: Buffer.from('one', 'utf8') },
      { path: maxLenPath, data: Buffer.from('two', 'utf8') },
    ]);
    const parsedColliding = parseDeterministicZip(collidingZip.bytes);
    expect(parsedColliding).toHaveLength(2);
    for (const entry of parsedColliding) {
      expect(Array.from(entry.path).length).toBeLessThanOrEqual(180);
      expect(isSafeTaxDossierZipPath(entry.path)).toBe(true);
    }

    // Extreme dirLen near MAX_PATH_CHARS still preserves unique -N suffixes cleanly
    const deepMaxLenPath = `${'d'.repeat(60)}/${'e'.repeat(60)}/${'g'.repeat(52)}/a.xml`;
    expect(Array.from(deepMaxLenPath).length).toBe(180);
    const deepCollidingZip = buildDeterministicZip([
      { path: deepMaxLenPath, data: Buffer.from('1', 'utf8') },
      { path: deepMaxLenPath, data: Buffer.from('2', 'utf8') },
      { path: deepMaxLenPath, data: Buffer.from('3', 'utf8') },
    ]);
    const parsedDeep = parseDeterministicZip(deepCollidingZip.bytes);
    expect(parsedDeep).toHaveLength(3);
    for (const entry of parsedDeep) {
      expect(Array.from(entry.path).length).toBeLessThanOrEqual(180);
      expect(isSafeTaxDossierZipPath(entry.path)).toBe(true);
    }

    // CSV formula neutralization after leading control chars and invisible Unicode chars
    expect(neutralizeCsvCell('\x00=1+1')).toBe("'\x00=1+1");
    expect(neutralizeCsvCell('\u200B=HYPERLINK("https://evil.example")')).toBe(
      "'\u200B=HYPERLINK(\"https://evil.example\")",
    );
    expect(neutralizeCsvCell('\x01\u202E +SUM(A1:A2)')).toBe("'\x01\u202E +SUM(A1:A2)");
    expect(neutralizeCsvCell('\x00-1500')).toBe("'\x00-1500");

    // Max original-file cap reserves 100 slots below TAX_AUDIT_DOSSIER_MAX_ENTRIES
    expect(TAX_AUDIT_DOSSIER_MAX_ORIGINAL_FILES).toBe(TAX_AUDIT_DOSSIER_MAX_ENTRIES - 100);
  });

  it('computes non-calendar FY annual periods and deduplicates cross-period Folder 04 TOTAL invoices by documentId (#11232)', () => {
    // Non-calendar FY2027 (fiscalYearEndMonth = 3 => 2026-04..2027-03)
    const fy2027Periods = taxFilingPeriodsForMonths(['2026-04', '2026-07', '2027-03'], 3);
    expect(fy2027Periods).toContain('2027');
    expect(fy2027Periods).not.toContain('2026');
    expect(normalizeExplanationPeriodYm('2027', 3)).toBe('2027-03');
    expect(normalizeExplanationPeriodYm('2026', 12)).toBe('2026-12');
    expect(normalizeExplanationPeriodYm('2026-Q2', 3)).toBe('2026-06');

    // Cross-period Folder 04 TOTAL deduplication by documentId
    const sharedDocId = '00000000-0000-4000-8000-000000000901';
    const secondDocId = '00000000-0000-4000-8000-000000000902';
    const makeDocInput = (id: string, invoiceDate: string, subtotal: string) => ({
      id,
      partyId: null,
      sellerName: 'Cong ty Tu van ABC',
      sellerTaxCode: '0101234567',
      invoiceSeries: '1C26TAA',
      invoiceNumber: id.slice(-4),
      invoiceDate,
      entryDate: invoiceDate,
      dueDate: null,
      currency: 'VND',
      subtotal,
      vatAmount: '0',
      total: subtotal,
      paymentMethod: 'CK',
      debitAccounts: ['6422'],
      lineDescriptions: ['Dich vu tu van chien luoc'],
      paidByInputVatCheck: true,
      supplierPaymentSettledVnd: subtotal,
      bankVoucherSettledVnd: '0',
      hasFixedAssetRecord: false,
      hasPurchaseLineSourceLink: false,
      bankLineId: null,
      bankLineMatchKind: 'none' as const,
      documentRequest: null,
      candidateFiles: [],
    });

    const clJune = evaluateCitExpenseEvidence([makeDocInput(sharedDocId, '2026-06-28', '10000000')], {
      month: '2026-06',
      legalEntityId: ENTITY_ID,
      asOfDate: '2026-06-30',
      citRate: '0.2',
    });
    const clJuly = evaluateCitExpenseEvidence(
      [
        makeDocInput(sharedDocId, '2026-06-28', '10000000'),
        makeDocInput(secondDocId, '2026-07-10', '20000000'),
      ],
      {
        month: '2026-07',
        legalEntityId: ENTITY_ID,
        asOfDate: '2026-07-31',
        citRate: '0.2',
      },
    );

    const sample = makeSampleInput();
    const archive = buildTaxAuditDossierArchive({
      ...sample,
      scope: 'fiscal_year',
      period: '2026',
      periods: ['2026-06', '2026-07'],
      citChecklists: [clJune, clJuly],
    });
    const entries = parseDeterministicZip(archive.zipBytes);
    const summaryCsv = entries
      .find((e) => e.path === '04_CIT_Expense_Evidence/cit_expense_evidence_summary.csv')!
      .data.toString('utf8');
    const totalLine = summaryCsv
      .trim()
      .split('\n')
      .find((l) => l.startsWith('TOTAL,'))!;
    const cols = totalLine.split(',');
    // Unique flagged invoices = 2 (sharedDocId + secondDocId), NOT 3;
    // total CIT exposure = 20% * (10M + 20M) = 6,000,000, NOT 8,000,000!
    expect(cols[2]).toBe('2');
    expect(cols[10]).toBe('6000000');
  });

  it('includes promoted expense_receipt files in tax-audit dossier original file source allowlist while blocking isolated sources (#13193)', () => {
    for (const allowed of ['upload', 'email', 'import', 'expense_receipt']) {
      expect(isAllowedTaxDossierOriginalFileSource(allowed)).toBe(true);
    }
    for (const blocked of ['agreement', 'sign_document', 'sign_sealed', 'sign_certificate', 'social', 'meeting_audio', 'meeting_video']) {
      expect(isAllowedTaxDossierOriginalFileSource(blocked)).toBe(false);
    }
  });
});
