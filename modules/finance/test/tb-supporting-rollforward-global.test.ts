// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for Wave 17-3 (issue #12513):
// Balance-Sheet Supporting-Docs Roll-Forward Global pack (us_gaap, uk_gaap, ifrs_sme)
// and Vietnam (tt133, tt99) parity, 2400 + 2500 combined loans roll-forward,
// decimal currency precision, and regime-aware explanation/finding helpers.
import { describe, expect, it } from 'vitest';
import {
  TB_SUPPORTING_ACCOUNT_CODES,
  zTaxAuditDossierManifest,
  zTbSupportingRollForwardOut,
  type AccountingRegime,
  type InternationalAccountingRegime,
} from '@ludy/kernel-contract';
import { evaluateCitExpenseEvidence } from '../src/domain/cit-expense-evidence.ts';
import {
  buildTaxAuditDossierArchive,
  prepareTaxAuditDossierPlan,
  verifyTaxAuditDossierManifest,
  type TaxAuditDossierBuildInput,
} from '../src/tax-audit-dossier-zip.ts';
import {
  evaluateTbSupportingRollForward,
  getTrackedAccountForRegime,
  getTrackedAccountsForRegime,
  resolveFolderStatusAndGuidance,
  trackedAccountPrefixesForRegime,
} from '../src/domain/tb-supporting-rollforward.ts';
import {
  collectPeriodMissingSourceFindings,
  detectTrackedAccountsFromExplanation,
} from '../src/tax-audit-dossier.ts';

const ENTITY_ID = '00000000-0000-4000-8000-0000000000b2';
const INTL_REGIMES: readonly InternationalAccountingRegime[] = ['us_gaap', 'uk_gaap', 'ifrs_sme'];
const VN_REGIMES: readonly AccountingRegime[] = ['tt133', 'tt99'];

describe('tb-supporting-rollforward Global pack & 5-regime parity (#12513)', () => {
  it('preserves exact VN account codes (131/141/242/244/331/335/341) for both tt133 and tt99', () => {
    for (const regime of VN_REGIMES) {
      const tracked = getTrackedAccountsForRegime(regime);
      expect(tracked.map((a) => a.accountCode), regime).toEqual([...TB_SUPPORTING_ACCOUNT_CODES]);
      expect(tracked.map((a) => a.displayAccountCode), regime).toEqual([
        '131',
        '141',
        '242',
        '244',
        '331',
        '335',
        '341',
      ]);
      expect(trackedAccountPrefixesForRegime(regime), regime).toEqual({
        '131': ['131'],
        '141': ['141'],
        '242': ['242'],
        '244': ['244'],
        '331': ['331'],
        '335': ['335'],
        '341': ['341'],
      });
    }
  });

  it('maps all 7 balance-sheet roles to canonical Global COA codes via accountFor() across us_gaap, uk_gaap, ifrs_sme', () => {
    for (const regime of INTL_REGIMES) {
      const tracked = getTrackedAccountsForRegime(regime);
      expect(tracked.map((a) => [a.accountCode, a.displayAccountCode, a.normalSide]), regime).toEqual([
        ['131', '1100', 'debit'],
        ['141', '1130', 'debit'],
        ['242', '1300', 'debit'],
        ['244', '1350', 'debit'],
        ['331', '2000', 'credit'],
        ['335', '2100', 'credit'],
        ['341', '2400/2500', 'credit'],
      ]);
      expect(trackedAccountPrefixesForRegime(regime), regime).toEqual({
        '131': ['1100'],
        '141': ['1130'],
        '242': ['1300'],
        '244': ['1350'],
        '331': ['2000'],
        '335': ['2100'],
        '341': ['2400', '2500'],
      });
    }

    // Regime-specific international account naming
    expect(getTrackedAccountForRegime('131', 'us_gaap').accountNameEn).toBe('Accounts Receivable');
    expect(getTrackedAccountForRegime('131', 'uk_gaap').accountNameEn).toBe('Trade Debtors');
    expect(getTrackedAccountForRegime('131', 'ifrs_sme').accountNameEn).toBe('Trade Receivables');
    expect(getTrackedAccountForRegime('242', 'uk_gaap').accountNameEn).toBe('Prepayments');
    expect(getTrackedAccountForRegime('331', 'uk_gaap').accountNameEn).toBe('Trade Creditors');
    expect(getTrackedAccountForRegime('335', 'ifrs_sme').accountNameEn).toBe('Accrued Liabilities');
    expect(getTrackedAccountForRegime('341', 'us_gaap').accountNameEn).toBe('Short-Term & Long-Term Debt');
    expect(getTrackedAccountForRegime('341', 'uk_gaap').accountNameEn).toBe(
      'Short-Term & Long-Term Borrowings',
    );
    expect(getTrackedAccountForRegime('341', 'ifrs_sme').accountNameEn).toBe(
      'Current & Non-Current Borrowings',
    );
  });

  it('evaluates full 7-account Global roll-forward including 2400 + 2500 loans and decimal currencies across all 5 regimes', () => {
    const scenarios: ReadonlyArray<{ regime: AccountingRegime; currency: string; isIntl: boolean }> = [
      { regime: 'us_gaap', currency: 'USD', isIntl: true },
      { regime: 'uk_gaap', currency: 'GBP', isIntl: true },
      { regime: 'ifrs_sme', currency: 'EUR', isIntl: true },
      { regime: 'tt133', currency: 'VND', isIntl: false },
      { regime: 'tt99', currency: 'VND', isIntl: false },
    ];

    for (const { regime, currency, isIntl } of scenarios) {
      const out = evaluateTbSupportingRollForward({
        month: '2026-10',
        legalEntityId: ENTITY_ID,
        asOfDate: '2026-10-31',
        regime,
        bookCurrency: currency,
        accounts: [
          {
            // AR (1100 / 131): unchanged with carried balance confirmation
            accountCode: '131',
            priorCumulativeDebit: '12500.40',
            priorCumulativeCredit: '2500.15',
            currentCumulativeDebit: '12500.40',
            currentCumulativeCredit: '2500.15',
            evidence: [
              {
                id: 'bcr-ar-1',
                source: 'balance_confirmation_request',
                date: '2026-09-30',
                periodYm: '2026-09',
                reference: isIntl ? 'BCR-1100-2026-09-30' : 'BCR-131-2026-09-30',
                summary: 'Customer A confirmation',
                amount: '10000.25',
                status: 'confirmed',
                fileId: null,
                filename: null,
              },
            ],
          },
          {
            // Employee advances (1130 / 141): settled to zero
            accountCode: '141',
            priorCumulativeDebit: '1200.50',
            priorCumulativeCredit: '0',
            currentCumulativeDebit: '1200.50',
            currentCumulativeCredit: '1200.50',
            evidence: [],
          },
          {
            // Prepaid expenses (1300 / 242): decreased with current amortization
            accountCode: '242',
            priorCumulativeDebit: '6000.00',
            priorCumulativeCredit: '1000.00',
            currentCumulativeDebit: '6000.00',
            currentCumulativeCredit: '1500.00',
            evidence: [
              {
                id: 'dep-10',
                source: 'depreciation_line',
                date: '2026-10-31',
                periodYm: '2026-10',
                reference: 'ALLOC-2026-10',
                summary: 'Prepaid insurance amortization',
                amount: '500.00',
                status: 'posted',
                fileId: null,
                filename: null,
              },
            ],
          },
          {
            // Security deposits paid (1350 / 244): zero balance
            accountCode: '244',
            priorCumulativeDebit: '0',
            priorCumulativeCredit: '0',
            currentCumulativeDebit: '0',
            currentCumulativeCredit: '0',
            evidence: [],
          },
          {
            // AP (2000 / 331): decreased with carried evidence -> partial_settlement_check
            accountCode: '331',
            priorCumulativeDebit: '0',
            priorCumulativeCredit: '8400.75',
            currentCumulativeDebit: '3400.25',
            currentCumulativeCredit: '8400.75',
            evidence: [
              {
                id: 'bcr-ap-1',
                source: 'balance_confirmation_request',
                date: '2026-08-31',
                periodYm: '2026-08',
                reference: isIntl ? 'BCR-2000-2026-08-31' : 'BCR-331-2026-08-31',
                summary: 'Supplier B confirmation',
                amount: '8400.75',
                status: 'confirmed',
                fileId: null,
                filename: null,
              },
            ],
          },
          {
            // Accrued expenses (2100 / 335): new balance without evidence -> needs_evidence
            accountCode: '335',
            priorCumulativeDebit: '0',
            priorCumulativeCredit: '0',
            currentCumulativeDebit: '0',
            currentCumulativeCredit: '2150.30',
            evidence: [],
          },
          {
            // Short-term + Long-term Loans (2400 + 2500 / 341): combined balance increased from 15000.25 to 27500.75
            accountCode: '341',
            priorCumulativeDebit: '5000.00',
            priorCumulativeCredit: '20000.25',
            currentCumulativeDebit: '5000.00',
            currentCumulativeCredit: '32500.75',
            evidence: [
              {
                id: 'cv-loan-2400',
                source: 'cash_voucher',
                date: '2026-05-15',
                periodYm: '2026-05',
                reference: 'BV-2026-0010',
                summary: 'Short-term credit line drawdown (2400)',
                amount: '15000.25',
                status: 'bank_verified',
                fileId: null,
                filename: null,
              },
            ],
          },
        ],
      });

      expect(zTbSupportingRollForwardOut.safeParse(out).success, regime).toBe(true);
      expect(out.regime, regime).toBe(regime);
      expect(out.bookCurrency, regime).toBe(currency);

      const byCode = new Map(out.accounts.map((r) => [r.accountCode, r]));
      const ar = byCode.get('131')!;
      const loans = byCode.get('341')!;

      expect(ar.currentClosingNet, regime).toBe('10000.25');
      expect(ar.folderStatus, regime).toBe('carried_forward');
      expect(loans.priorClosingNet, regime).toBe('15000.25');
      expect(loans.currentClosingNet, regime).toBe('27500.75');
      expect(loans.deltaNet, regime).toBe('12500.5');
      expect(loans.balanceChange, regime).toBe('increased');
      expect(loans.folderStatus, regime).toBe('needs_new_evidence');

      if (isIntl) {
        expect(ar.displayAccountCode, regime).toBe('1100');
        expect(loans.displayAccountCode, regime).toBe('2400/2500');
        expect(loans.guidanceEn, regime).toContain('Account 2400/2500');
        expect(loans.guidanceVi, regime).toContain('Tài khoản 2400/2500');
        expect(loans.guidanceVi, regime).not.toContain('TK 341');
        expect(byCode.get('141')!.guidanceEn, regime).not.toContain('tax audit');
        expect(byCode.get('141')!.guidanceVi, regime).not.toContain('kiểm tra thuế');
      } else {
        expect(ar.displayAccountCode, regime).toBe('131');
        expect(loans.displayAccountCode, regime).toBe('341');
        expect(loans.guidanceVi, regime).toContain('TK 341');
        expect(byCode.get('141')!.guidanceVi, regime).toContain('kiểm tra thuế');
      }

      for (const row of out.accounts) {
        expect(row.guidanceVi, `${regime}:${row.accountCode}`).not.toContain('\u2014');
        expect(row.guidanceEn, `${regime}:${row.accountCode}`).not.toContain('\u2014');
      }
    }
  });

  it('tracks 2400 + 2500 loan settlement and new drawdown transitions accurately in Global guidance', () => {
    const settled = resolveFolderStatusAndGuidance({
      accountCode: '341',
      regime: 'us_gaap',
      month: '2026-10',
      currentClosingNet: '0',
      balanceChange: 'settled_zero',
      currentPeriodEvidenceCount: 1,
      carriedEvidenceCount: 1,
      originPeriodYm: '2026-01',
      carriedFromPeriodYm: '2026-09',
    });
    expect(settled.folderStatus).toBe('settled');
    expect(settled.guidanceEn).toContain('Account 2400/2500');
    expect(settled.guidanceEn).not.toContain('tax audit');
    expect(settled.guidanceVi).toContain('Tài khoản 2400/2500');
    expect(settled.guidanceVi).not.toContain('TK 341');

    const complete = resolveFolderStatusAndGuidance({
      accountCode: '341',
      regime: 'ifrs_sme',
      month: '2026-10',
      currentClosingNet: '45000.00',
      balanceChange: 'new_balance',
      currentPeriodEvidenceCount: 2,
      carriedEvidenceCount: 0,
      originPeriodYm: '2026-10',
      carriedFromPeriodYm: null,
    });
    expect(complete.folderStatus).toBe('complete');
    expect(complete.guidanceEn).toContain('Account 2400/2500');
  });

  it('detects Global account tokens (1100..2500) in tax_risk_explanation without breaking VN 131..341 detection', () => {
    expect(detectTrackedAccountsFromExplanation('LOAN_NOTE', 'acct-2400-and-2500', 'us_gaap')).toEqual([
      '341',
    ]);
    expect(
      detectTrackedAccountsFromExplanation('TB_CHECK', '1100 1130 1300 1350 2000 2100 2500', 'uk_gaap'),
    ).toEqual(['131', '141', '242', '244', '331', '335', '341']);
    // VN codes do not spuriously match Global regime
    expect(detectTrackedAccountsFromExplanation('TB_CHECK', '131 331 341', 'ifrs_sme')).toEqual([]);
    // VN regime keeps exact VN token matching
    expect(detectTrackedAccountsFromExplanation('TB_CHECK', '131 244 341', 'tt133')).toEqual([
      '131',
      '244',
      '341',
    ]);
    expect(detectTrackedAccountsFromExplanation('TB_CHECK', '131 244 341', 'tt99')).toEqual([
      '131',
      '244',
      '341',
    ]);
  });

  it('formats period missing-source findings with 1010 bank code on Global and TK 112 on VN', () => {
    const globalFindings = collectPeriodMissingSourceFindings({
      periodYm: '2026-10',
      regime: 'us_gaap',
      invoiceCount: 0,
      bankCheckCount: 1,
      bankMismatchedCount: 1,
      tbAttentionCount: 2,
      tbEvidenceTruncated: false,
      citIncompleteInvoiceCount: 1,
      citWaitingClientInvoiceCount: 0,
      citPendingReviewInvoiceCount: 0,
      citSourceTruncated: false,
      receiptCount: 0,
    });
    const bankFinding = globalFindings.find((f) => f.code === 'BANK_RECONCILIATION_MISMATCH');
    expect(bankFinding?.messageEn).toContain('1010');
    expect(bankFinding?.messageEn).not.toContain('TK 112');
    expect(bankFinding?.messageVi).toContain('1010');
    expect(bankFinding?.messageVi).not.toContain('TK 112');

    const citFinding = globalFindings.find((f) => f.code === 'CIT_EVIDENCE_INCOMPLETE');
    expect(citFinding?.messageEn).not.toContain('CIT deductible');
    expect(citFinding?.messageVi).not.toContain('TNDN');

    const vnFindings = collectPeriodMissingSourceFindings({
      periodYm: '2026-10',
      regime: 'tt133',
      invoiceCount: 1,
      bankCheckCount: 0,
      bankMismatchedCount: 0,
      tbAttentionCount: 1,
      tbEvidenceTruncated: false,
      citIncompleteInvoiceCount: 1,
      citWaitingClientInvoiceCount: 0,
      citPendingReviewInvoiceCount: 0,
      citSourceTruncated: false,
      receiptCount: 0,
    });
    expect(vnFindings.find((f) => f.code === 'NO_BANK_RECONCILIATION')?.messageVi).toContain('TK 112');
    expect(vnFindings.find((f) => f.code === 'CIT_EVIDENCE_INCOMPLETE')?.messageVi).toContain('TNDN');
  });

  it('builds Global ZIP export plan with USD currency headers, Account_1100..Account_2400-2500 paths, bank_1010, and zero VN leaks (#12513)', () => {
    const tbGlobal = evaluateTbSupportingRollForward({
      month: '2026-10',
      legalEntityId: ENTITY_ID,
      asOfDate: '2026-10-31',
      regime: 'us_gaap',
      bookCurrency: 'USD',
      accounts: [
        {
          accountCode: '131',
          priorCumulativeDebit: '12500.50',
          priorCumulativeCredit: '0',
          currentCumulativeDebit: '12500.50',
          currentCumulativeCredit: '0',
          evidence: [
            {
              id: 'bcr-1100',
              source: 'balance_confirmation_request',
              date: '2026-09-30',
              periodYm: '2026-09',
              reference: 'BCR-1100-2026-09-30',
              summary: 'Balance confirmation: Acme Corp',
              amount: '12500.50',
              status: 'confirmed',
              fileId: null,
              filename: null,
            },
          ],
        },
        {
          accountCode: '341',
          priorCumulativeDebit: '0',
          priorCumulativeCredit: '15000.00',
          currentCumulativeDebit: '0',
          currentCumulativeCredit: '27500.75',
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

    const buildInput: TaxAuditDossierBuildInput = {
      scope: 'month',
      period: '2026-10',
      fiscalYearEndMonth: 12,
      periods: ['2026-10'],
      legalEntityId: ENTITY_ID,
      regime: 'us_gaap',
      bookCurrency: 'USD',
      invoices: [
        {
          documentId: '00000000-0000-4000-8000-000000000301',
          periodYm: '2026-10',
          direction: 'purchase',
          invoiceDate: '2026-10-12',
          entryDate: '2026-10-12',
          invoiceSeries: 'INV',
          invoiceNumber: '000123',
          partyName: 'Northwind Supplies LLC',
          partyTaxCode: '99-1234567',
          currency: 'USD',
          subtotal: '1000.00',
          vatAmount: '0',
          total: '1000.00',
          paymentMethod: 'ACH',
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
            bankAccount: '1010',
            asOfDate: '2026-10-31',
            statementBalance: '50000.00',
            ledgerBalance: '50000.00',
            difference: '0',
            matched: true,
            likelyCause: null,
            manualVoucherCount: 0,
            duplicateLineCount: 0,
            balanceBreakCount: 0,
          },
        },
      ],
      tbRollForwards: [tbGlobal],
      citChecklists: [cit],
      taxFilingReceipts: [],
      vatFiledReturns: [],
      vatDraftXmls: [],
      periodStatuses: [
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
      missingSourcePeriods: [],
      missingSourceFindings: [],
    };

    const plan = prepareTaxAuditDossierPlan(buildInput);
    expect(plan.fileName).toBe('Ludy_SupportingPack_2026-10.zip');
    expect(plan.manifest.regime).toBe('us_gaap');
    expect(plan.manifest.bookCurrency).toBe('USD');
    expect(zTaxAuditDossierManifest.safeParse(plan.manifest).success).toBe(true);

    const entryMap = new Map(plan.zipEntries.map((e) => [e.path, Buffer.from(e.data).toString('utf8')]));
    const paths = [...entryMap.keys()];

    // Global paths present; zero VN paths
    expect(paths).toContain('01_Invoices/00_Invoices_Register.csv');
    expect(paths).toContain('02_Bank_Reconciliation/bank_1010_reconciliation.csv');
    expect(paths).toContain('03_TB_Supporting_Docs/Account_1100/supporting_docs.csv');
    expect(paths).toContain('03_TB_Supporting_Docs/Account_2400-2500/rollforward.json');
    expect(paths).toContain('04_CIT_Expense_Evidence/expense_evidence.csv');

    for (const p of paths) {
      expect(p, p).not.toContain('TK_');
      expect(p, p).not.toContain('tk112');
      expect(p, p).not.toContain('DanhMucHoaDon');
      expect(p, p).not.toContain('HTKK_01GTGT');
    }

    for (const entry of plan.manifest.entries) {
      expect(entry.group, entry.path).not.toContain('TK ');
      expect(entry.group, entry.path).not.toContain('TNDN');
      expect(entry.group, entry.path).not.toContain('kiểm tra thuế');
    }

    // CSV currency headers use USD, never (VND)
    const invCsv = entryMap.get('01_Invoices/00_Invoices_Register.csv')!;
    const invSummaryCsv = entryMap.get('01_Invoices/invoices_summary.csv')!;
    const bankCsv = entryMap.get('02_Bank_Reconciliation/bank_1010_reconciliation.csv')!;
    const tbIndexCsv = entryMap.get('03_TB_Supporting_Docs/tb_supporting_index.csv')!;
    const expCsv = entryMap.get('04_CIT_Expense_Evidence/expense_evidence.csv')!;
    const expSummaryCsv = entryMap.get('04_CIT_Expense_Evidence/expense_evidence_summary.csv')!;
    const tbSummaryJson = JSON.parse(entryMap.get('03_TB_Supporting_Docs/tb_supporting_summary.json')!) as {
      regime?: string;
      bookCurrency?: string;
      periods: Array<{ accounts: Array<{ accountCode: string }> }>;
    };

    for (const [label, csv] of [
      ['invCsv', invCsv],
      ['invSummaryCsv', invSummaryCsv],
      ['bankCsv', bankCsv],
      ['tbIndexCsv', tbIndexCsv],
    ] as const) {
      expect(csv, label).toContain('(USD)');
      expect(csv, label).not.toContain('(VND)');
      expect(csv, label).not.toContain('TK 112');
      expect(csv, label).not.toContain('TNDN');
    }
    expect(expCsv).toContain('not_evaluated');
    expect(expCsv).not.toContain('Purchase invoices scanned');
    expect(expCsv).not.toContain('Estimated exposure');
    expect(expCsv).not.toContain('(VND)');
    expect(expSummaryCsv).toContain('not_evaluated');
    expect(expSummaryCsv).not.toContain('Purchase invoices scanned');
    expect(expSummaryCsv).not.toContain('Estimated exposure');
    expect(expSummaryCsv).not.toContain('(VND)');
    expect(tbIndexCsv).toContain('1100');
    expect(tbIndexCsv).toContain('2400/2500');
    expect(tbSummaryJson.regime).toBe('us_gaap');
    expect(tbSummaryJson.bookCurrency).toBe('USD');
    expect(tbSummaryJson.periods[0]?.accounts.map((a) => a.accountCode)).toEqual([
      '1100',
      '1130',
      '1300',
      '1350',
      '2000',
      '2100',
      '2400/2500',
    ]);

    const built = buildTaxAuditDossierArchive(buildInput);
    const verified = verifyTaxAuditDossierManifest(built.zipBytes);
    expect(verified.ok).toBe(true);
  });
});
