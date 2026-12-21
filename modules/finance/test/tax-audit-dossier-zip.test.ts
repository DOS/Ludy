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
});
