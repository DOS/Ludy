// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Wave 20-5 (issue #12692):
// Executive Accountant Readiness Summary CSV cover sheet inside the 5-folder Supporting Pack /
// Tax-Audit Dossier ZIP (Global EN & VN VI), deterministic ZIP ordering, formula neutralization,
// MANIFEST.sha256.json integrity invariants, and zero VN jargon leaks on Global regimes.
import { describe, expect, it } from 'vitest';
import {
  TAX_AUDIT_DOSSIER_NON_FILING_BANNER_GLOBAL_EN,
  TAX_AUDIT_DOSSIER_NON_FILING_BANNER_VI,
  TAX_AUDIT_DOSSIER_STATUS,
  zTaxAuditDossierManifest,
  type AccountingRegime,
} from '@ludy/kernel-contract';
import { evaluateCitExpenseEvidence } from '../src/domain/cit-expense-evidence.ts';
import { evaluateTbSupportingRollForward } from '../src/domain/tb-supporting-rollforward.ts';
import {
  ACCOUNTANT_READINESS_SUMMARY_HEADER_GLOBAL,
  ACCOUNTANT_READINESS_SUMMARY_HEADER_VI,
  ACCOUNTANT_READINESS_SUMMARY_PATH_GLOBAL,
  ACCOUNTANT_READINESS_SUMMARY_PATH_VI,
  buildAccountantReadinessSummaryCsv,
  buildDeterministicZip,
  buildTaxAuditDossierArchive,
  parseDeterministicZip,
  prepareTaxAuditDossierPlan,
  verifyTaxAuditDossierManifest,
  type TaxAuditDossierBuildInput,
} from '../src/tax-audit-dossier-zip.ts';

const ENTITY_ID = '00000000-0000-4000-8000-0000000000b2';

function makeBuildInput(
  overrides: Partial<TaxAuditDossierBuildInput> & {
    regime?: AccountingRegime;
    bookCurrency?: string;
  } = {},
): TaxAuditDossierBuildInput {
  const regime: AccountingRegime = overrides.regime ?? 'us_gaap';
  const bookCurrency = overrides.bookCurrency ?? 'USD';
  const tb = evaluateTbSupportingRollForward({
    month: '2026-10',
    legalEntityId: ENTITY_ID,
    asOfDate: '2026-10-31',
    regime,
    bookCurrency,
    accounts: [
      {
        accountCode: '131',
        priorCumulativeDebit: '12500.50',
        priorCumulativeCredit: '0',
        currentCumulativeDebit: '12500.50',
        currentCumulativeCredit: '0',
        evidence: [
          {
            id: 'bcr-global-1',
            source: 'balance_confirmation_request',
            date: '2026-09-30',
            periodYm: '2026-09',
            reference: 'AR-CONF-1100',
            summary: 'Confirmed receivable balance',
            amount: '12500.50',
            status: 'confirmed',
            fileId: null,
            filename: null,
          },
        ],
      },
      {
        accountCode: '331',
        priorCumulativeDebit: '0',
        priorCumulativeCredit: '4200.00',
        currentCumulativeDebit: '0',
        currentCumulativeCredit: '6800.00',
        evidence: [],
      },
    ],
  });

  const cit = evaluateCitExpenseEvidence([], {
    month: '2026-10',
    legalEntityId: ENTITY_ID,
    asOfDate: '2026-10-31',
    citRate: '0.2',
  });

  return {
    scope: 'month',
    period: '2026-10',
    fiscalYearEndMonth: 12,
    periods: ['2026-10'],
    legalEntityId: ENTITY_ID,
    regime,
    bookCurrency,
    invoices: [
      {
        documentId: '00000000-0000-4000-8000-000000000301',
        periodYm: '2026-10',
        direction: 'purchase',
        invoiceDate: '2026-10-08',
        entryDate: '2026-10-08',
        invoiceSeries: 'INV',
        invoiceNumber: '0042',
        partyName: 'Northwind Cloud Services LLC',
        partyTaxCode: 'US-88-1234567',
        currency: bookCurrency,
        subtotal: '1000.00',
        vatAmount: '0.00',
        total: '1000.00',
        paymentMethod: 'Wire',
        taxAuthorityCode: null,
        hasOriginalFile: false,
      },
    ],
    originalFiles: [],
    originalFilesSkippedCount: 0,
    bankChecks: [
      {
        periodYm: '2026-10',
        check: {
          bankAccount: '1010-USD-MAIN',
          asOfDate: '2026-10-31',
          statementBalance: '54200.00',
          ledgerBalance: '54200.00',
          difference: '0.00',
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
    taxFilingReceipts: [],
    vatFiledReturns: [],
    vatDraftXmls: [],
    periodStatuses: [
      {
        periodYm: '2026-10',
        locked: true,
        invoiceCount: 1,
        bankAccountCheckCount: 1,
        bankMismatchedCount: 0,
        tbAttentionCount: 1,
        citFlaggedInvoiceCount: 0,
        citIncompleteInvoiceCount: 0,
        taxFilingReceiptCount: 0,
        hasVatDraftXml: false,
        hasAnyData: true,
      },
    ],
    missingSourcePeriods: [],
    missingSourceFindings: [
      {
        code: 'TB_EVIDENCE_MISSING',
        folder: '03_TB_Supporting_Docs',
        periodYm: '2026-10',
        severity: 'warning',
        messageVi: 'Tài khoản 331 cần bổ sung chứng từ kỳ 2026-10.',
        messageEn: 'Account 2000 requires supporting documentation for 2026-10.',
      },
    ],
    ...overrides,
  };
}

describe('Accountant Readiness Summary cover sheet in 5-folder ZIP (#12692)', () => {
  it.each([
    { regime: 'us_gaap' as const, currency: 'USD', bankCode: '1010' },
    { regime: 'uk_gaap' as const, currency: 'GBP', bankCode: '1010' },
    { regime: 'ifrs_sme' as const, currency: 'EUR', bankCode: '1010' },
  ])(
    'includes deterministic 00_Accountant_Readiness_Summary.csv for Global regime $regime ($currency) with zero VN leaks',
    ({ regime, currency, bankCode }) => {
      const input = makeBuildInput({ regime, bookCurrency: currency });
      const first = buildTaxAuditDossierArchive(input);
      const second = buildTaxAuditDossierArchive(input);

      // Byte-for-byte determinism preserved
      expect(first.zipSha256).toBe(second.zipSha256);
      expect(first.manifestSha256).toBe(second.manifestSha256);
      expect(Buffer.compare(Buffer.from(first.zipBytes), Buffer.from(second.zipBytes))).toBe(0);

      // Manifest verification passes
      const verified = verifyTaxAuditDossierManifest(first.zipBytes);
      expect(verified.ok).toBe(true);
      if (!verified.ok) return;
      expect(zTaxAuditDossierManifest.safeParse(verified.manifest).success).toBe(true);

      const parsed = parseDeterministicZip(first.zipBytes);
      const paths = parsed.map((e) => e.path);

      // Cover sheet sorts first in code-point order
      expect(paths[0]).toBe(ACCOUNTANT_READINESS_SUMMARY_PATH_GLOBAL);
      expect(paths).not.toContain(ACCOUNTANT_READINESS_SUMMARY_PATH_VI);

      // Manifest & INDEX.csv list the cover sheet under folder='root' without perturbing 5-folder counts
      const manifestCover = verified.manifest.entries.find(
        (e) => e.path === ACCOUNTANT_READINESS_SUMMARY_PATH_GLOBAL,
      );
      expect(manifestCover).toBeDefined();
      expect(manifestCover?.folder).toBe('root');
      expect(manifestCover?.group).toBe('Accountant handover & audit readiness summary');

      const indexCsv = parsed.find((e) => e.path === 'INDEX.csv')!.data.toString('utf8');
      expect(indexCsv).toContain(ACCOUNTANT_READINESS_SUMMARY_PATH_GLOBAL);
      expect(indexCsv).toContain(manifestCover!.sha256);

      // Inspect cover sheet contents
      const coverCsv = parsed[0]!.data.toString('utf8');
      expect(coverCsv.startsWith('\uFEFF')).toBe(true);
      expect(coverCsv.split('\n')[0]).toBe(
        `\uFEFF${ACCOUNTANT_READINESS_SUMMARY_HEADER_GLOBAL.join(',')}`,
      );
      expect(coverCsv).toContain(regime);
      expect(coverCsv).toContain(currency);
      expect(coverCsv).toContain('Period lock state,1 of 1,locked');
      expect(coverCsv).toContain('7-account TB roll-forward ratio,6 of 7,attention_required');
      expect(coverCsv).toContain(`Bank account (${bankCode}) reconciliation counts,1 of 1,matched`);
      expect(coverCsv).toContain('TB_EVIDENCE_MISSING');
      expect(coverCsv).toContain('humanSigningRequired=true; autoSigned=false; autoFiled=false');
      expect(coverCsv).toContain(TAX_AUDIT_DOSSIER_STATUS);
      expect(coverCsv).toContain(TAX_AUDIT_DOSSIER_NON_FILING_BANNER_GLOBAL_EN);

      // Zero VN tax/HTKK/TT133 or DOS/An Nhan leaks
      expect(coverCsv).not.toMatch(/HTKK|01\/GTGT|TT133|TT99|TNDN|TK\s*112|\bVND\b|An\s*Nh[aâ]n|\bDOS\b/i);
    },
  );

  it('includes 00_TomTatSanSangKiemToan.csv for VN regimes (tt133/tt99) and preserves 100% VN 5-folder dossier structure', () => {
    const input = makeBuildInput({
      regime: 'tt133',
      bookCurrency: 'VND',
      vatDraftXmls: [{ period: '2026-10', xml: '<HSoThueDTu />' }],
      periodStatuses: [
        {
          periodYm: '2026-10',
          locked: false,
          invoiceCount: 1,
          bankAccountCheckCount: 1,
          bankMismatchedCount: 1,
          tbAttentionCount: 1,
          citFlaggedInvoiceCount: 0,
          citIncompleteInvoiceCount: 0,
          taxFilingReceiptCount: 0,
          hasVatDraftXml: true,
          hasAnyData: true,
        },
      ],
      bankChecks: [
        {
          periodYm: '2026-10',
          check: {
            bankAccount: '1121-VCB',
            asOfDate: '2026-10-31',
            statementBalance: '100000000',
            ledgerBalance: '95000000',
            difference: '5000000',
            matched: false,
            likelyCause: 'unknown',
            manualVoucherCount: 0,
            duplicateLineCount: 0,
            balanceBreakCount: 0,
          },
        },
      ],
    });

    const built = buildTaxAuditDossierArchive(input);
    expect(built.fileName).toBe('Ludy_TaxAuditDossier_2026-10.zip');

    const verified = verifyTaxAuditDossierManifest(built.zipBytes);
    expect(verified.ok).toBe(true);
    if (!verified.ok) return;

    const parsed = parseDeterministicZip(built.zipBytes);
    const paths = parsed.map((e) => e.path);

    expect(paths[0]).toBe(ACCOUNTANT_READINESS_SUMMARY_PATH_VI);
    expect(paths).not.toContain(ACCOUNTANT_READINESS_SUMMARY_PATH_GLOBAL);
    expect(paths).toContain('05_Tax_Filings/HTKK_01GTGT_2026-10.xml');
    expect(paths).toContain('02_Bank_Reconciliation/tk112_reconciliation.csv');
    expect(paths).toContain('01_Invoices/00_DanhMucHoaDon.csv');

    const coverCsv = parsed[0]!.data.toString('utf8');
    expect(coverCsv.startsWith('\uFEFF')).toBe(true);
    expect(coverCsv.split('\n')[0]).toBe(`\uFEFF${ACCOUNTANT_READINESS_SUMMARY_HEADER_VI.join(',')}`);
    expect(coverCsv).toContain('tt133');
    expect(coverCsv).toContain('VND');
    expect(coverCsv).toContain('Trạng thái khóa kỳ,0 trên 1,unlocked');
    expect(coverCsv).toContain('Số lượng đối chiếu TK 112,0 trên 1,mismatch');
    expect(coverCsv).toContain(TAX_AUDIT_DOSSIER_NON_FILING_BANNER_VI);
    expect(coverCsv).toContain('humanSigningRequired=true; autoSigned=false; autoFiled=false');
  });

  it('neutralizes CSV formula injection payloads inside cover sheet cells and fails closed if tampered', () => {
    const input = makeBuildInput({
      regime: 'us_gaap',
      bookCurrency: 'USD',
      missingSourceFindings: [
        {
          code: 'BANK_RECONCILIATION_MISMATCH',
          folder: '02_Bank_Reconciliation',
          periodYm: '2026-10',
          severity: 'warning',
          messageVi: '=HYPERLINK("https://evil.example","Click")',
          messageEn: '=HYPERLINK("https://evil.example","Click")',
        },
        {
          code: 'NO_INVOICES',
          folder: '01_Invoices',
          periodYm: '2026-10',
          severity: 'info',
          messageVi: '\u200B+CMD|\' /C calc\'!A0',
          messageEn: '\u200B+CMD|\' /C calc\'!A0',
        },
        {
          code: 'TB_EVIDENCE_MISSING',
          folder: '03_TB_Supporting_Docs',
          periodYm: '2026-10',
          severity: 'warning',
          messageVi: '\t@SUM(1+1)',
          messageEn: '\t@SUM(1+1)',
        },
      ],
    });

    const standalone = buildAccountantReadinessSummaryCsv(input);
    expect(standalone.path).toBe(ACCOUNTANT_READINESS_SUMMARY_PATH_GLOBAL);
    const csvText = Buffer.from(standalone.bytes).toString('utf8');
    expect(csvText).toContain("'=HYPERLINK");
    expect(csvText).toContain("'\u200B+CMD");
    expect(csvText).toContain("'\t@SUM(1+1)");

    // Tampering with cover sheet inside ZIP must fail verifyTaxAuditDossierManifest()
    const built = buildTaxAuditDossierArchive(input);
    const entries = parseDeterministicZip(built.zipBytes);
    const tampered = entries.map((e) =>
      e.path === ACCOUNTANT_READINESS_SUMMARY_PATH_GLOBAL
        ? { path: e.path, data: Buffer.from('TAMPERED_COVER_SHEET', 'utf8') }
        : { path: e.path, data: e.data },
    );
    const badZip = buildDeterministicZip(tampered);
    const check = verifyTaxAuditDossierManifest(badZip.bytes);
    expect(check.ok).toBe(false);
    if (!check.ok) {
      expect(check.errors.some((err) => err.includes('SHA-256 mismatch'))).toBe(true);
    }
  });

  it('summarizes multi-period fiscal-year partial lock state accurately and keeps folderCounts unchanged', () => {
    const input = makeBuildInput({
      scope: 'fiscal_year',
      period: '2026',
      periods: ['2026-09', '2026-10'],
      periodStatuses: [
        {
          periodYm: '2026-09',
          locked: true,
          invoiceCount: 1,
          bankAccountCheckCount: 1,
          bankMismatchedCount: 0,
          tbAttentionCount: 0,
          citFlaggedInvoiceCount: 0,
          citIncompleteInvoiceCount: 0,
          taxFilingReceiptCount: 0,
          hasVatDraftXml: false,
          hasAnyData: true,
        },
        {
          periodYm: '2026-10',
          locked: false,
          invoiceCount: 1,
          bankAccountCheckCount: 1,
          bankMismatchedCount: 0,
          tbAttentionCount: 1,
          citFlaggedInvoiceCount: 0,
          citIncompleteInvoiceCount: 0,
          taxFilingReceiptCount: 0,
          hasVatDraftXml: false,
          hasAnyData: true,
        },
      ],
      missingSourcePeriods: ['2026-09'],
    });

    const plan = prepareTaxAuditDossierPlan(input);
    expect(plan.fileName).toBe('Ludy_SupportingPack_FY2026.zip');
    expect(plan.folderCounts.invoices).toBe(2);
    expect(plan.folderCounts.bankReconciliation).toBe(3);
    expect(plan.folderCounts.tbSupportingDocs).toBe(16);
    expect(plan.folderCounts.citExpenseEvidence).toBe(2);
    expect(plan.folderCounts.taxFilings).toBe(2);

    const coverEntry = plan.zipEntries.find(
      (e) => e.path === ACCOUNTANT_READINESS_SUMMARY_PATH_GLOBAL,
    );
    expect(coverEntry).toBeDefined();
    const coverText = Buffer.from(coverEntry!.data).toString('utf8');
    expect(coverText).toContain('Period lock state,1 of 2,partially_locked');
    expect(coverText).toContain('Unlocked period(s): 2026-10');
    expect(coverText).toContain('Periods with missing sources: 2026-09');

    // Empty periodStatuses must never falsely claim all covered periods are locked
    const emptyLockCsv = Buffer.from(
      buildAccountantReadinessSummaryCsv(makeBuildInput({ periodStatuses: [] })).bytes,
    ).toString('utf8');
    expect(emptyLockCsv).toContain('Period lock state,0 of 1,unlocked');
    expect(emptyLockCsv).toContain('Period lock status unavailable for this scope.');
    expect(emptyLockCsv).not.toContain('All covered periods are locked.');
  });
});
