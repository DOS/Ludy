// SPDX-License-Identifier: AGPL-3.0-only
// Pure domain unit tests for issue #8645 (RISK-2, Refs #8572):
// Deterministic evidence snapshot canonicalization, SHA-256 fingerprinting, read-time auto-reopen,
// and strict preservation of raw Tax Risk Score and hardBlocker flags.
import { describe, expect, it } from 'vitest';
import {
  attachTaxRiskExplanations,
  buildTaxRiskEvidenceSnapshot,
  canonicalizeTaxRiskEvidenceSnapshot,
  computeTaxRiskEvidenceFingerprint,
  evaluateTaxRiskAudit,
  parseTaxRiskEvidenceSnapshot,
  taxRiskFindingKey,
  type TaxRiskAuditFacts,
  type TaxRiskExplanationLatest,
} from '../src/index.ts';

function sampleFacts(): TaxRiskAuditFacts {
  return {
    month: '2026-11',
    legalEntityId: '00000000-0000-7000-8000-000000000001',
    regime: 'tt99',
    pair1InvoicesVat: {
      portalListUploaded: true,
      missingPortalCount: 2,
      amountMismatchCount: 0,
      supplementarySalesCount: 0,
      salesNumberGapCount: 0,
      rateSplitWarningCount: 0,
    },
    pair2VatLedger: {
      inputDifference: '0',
      outputDifference: '0',
      explainedByMarketplaceOrOpening: false,
    },
    pair3BankCashArAp: {
      bankMismatchCount: 0,
      bankMismatchTotal: '0',
      negativeCashDays: 0,
      balanceBreakCount: 0,
      unbookedBankLines: 3,
      duplicateLineCount: 0,
      unallocatedArApLines: 0,
      openStaffAdvances: 0,
      manualBankVoucherCount: 0,
    },
    pair4PayrollLedger: {
      account334NetDebit: '0',
      account338NetDebit: '0',
      reversedUnreplacedPayrollRuns: 0,
      pendingPayrollProposals: 0,
    },
    pair5StockLedger: {
      hasStockActivity: false,
      stockCloseOpen: false,
      stockPeriodClosed: false,
      negativeClosingItems: 0,
      inventory156Difference: '0',
      waitingShortage1381Applies: false,
      waitingShortage1381Balance: '0',
      cogs632Difference: '0',
    },
    pair6CashThresholdUnusual: {
      unresolvedNonCashInvoices: 0,
      unresolvedNonCashVatAtRisk: '0',
      cashVouchersAboveThreshold: 0,
      cashVouchersAboveThresholdTotal: '0',
      unreviewedDuplicateInvoices: 0,
      unreviewedControlManual: 0,
      unreviewedAmountOutliers: 0,
      unreviewedNewAccounts: 0,
      unreviewedOffDay: 0,
    },
  };
}

describe('tax risk explanation domain engine (#8645)', () => {
  it('produces deterministic SHA-256 fingerprints independent of metric key order and decimal formatting', () => {
    const snapA = {
      code: 'input_vat_133_mismatch',
      count: 1,
      amount: '5000000',
      metrics: { severity: 'high', pair: 'vat_ledger', hardBlocker: true },
    };
    const snapB = {
      code: 'input_vat_133_mismatch',
      count: 1,
      amount: '5000000',
      metrics: { hardBlocker: true, pair: 'vat_ledger', severity: 'high' },
    };
    expect(canonicalizeTaxRiskEvidenceSnapshot(snapA)).toBe(canonicalizeTaxRiskEvidenceSnapshot(snapB));
    const fpA = computeTaxRiskEvidenceFingerprint(snapA);
    const fpB = computeTaxRiskEvidenceFingerprint(snapB);
    expect(fpA).toBe(fpB);
    expect(fpA).toMatch(/^[0-9a-f]{64}$/);

    const built = buildTaxRiskEvidenceSnapshot({
      pair: 'vat_ledger',
      code: 'input_vat_133_mismatch',
      severity: 'high',
      hardBlocker: true,
      count: 1,
      amount: '5000000.00',
    });
    expect(built.amount).toBe('5000000');
    expect(computeTaxRiskEvidenceFingerprint(built)).toBe(fpA);

    const changed = computeTaxRiskEvidenceFingerprint({ ...snapA, amount: '5000001' });
    expect(changed).not.toBe(fpA);
  });

  it('resolves unexplained, explained, and reopened states without suppressing hardBlocker or inflating raw score', () => {
    const base = evaluateTaxRiskAudit(sampleFacts());
    expect(base.score).toBe(75);
    expect(base.riskBand).toBe('needs_review');
    expect(base.counts).toEqual({ high: 1, medium: 1, low: 0, hardBlockers: 1 });

    const portalFinding = base.findings.find((f) => f.code === 'portal_invoice_mismatch')!;
    const bankFinding = base.findings.find((f) => f.code === 'unbooked_bank_lines')!;
    const portalKey = taxRiskFindingKey(portalFinding);
    const bankKey = taxRiskFindingKey(bankFinding);

    const portalSnap = buildTaxRiskEvidenceSnapshot(portalFinding);
    const portalFp = computeTaxRiskEvidenceFingerprint(portalSnap);
    const staleBankSnap = {
      code: bankFinding.code,
      count: 1,
      amount: null,
      metrics: { hardBlocker: false, pair: 'bank_cash_arap', severity: 'medium' },
    };
    const staleBankFp = computeTaxRiskEvidenceFingerprint(staleBankSnap);

    const latestByKey = new Map<string, TaxRiskExplanationLatest>([
      [
        portalKey,
        {
          findingKey: portalKey,
          version: 1,
          disposition: 'explained',
          evidenceFingerprint: portalFp,
          evidenceSnapshot: portalSnap,
          createdAt: '2026-11-30T10:00:00.000Z',
        },
      ],
      [
        bankKey,
        {
          findingKey: bankKey,
          version: 2,
          disposition: 'remediation_planned',
          evidenceFingerprint: staleBankFp,
          evidenceSnapshot: staleBankSnap,
          createdAt: '2026-11-30T11:00:00.000Z',
        },
      ],
    ]);

    const enriched = attachTaxRiskExplanations(base, latestByKey);
    // Score, riskBand, counts, and hardBlocker MUST stay identical.
    expect(enriched.score).toBe(base.score);
    expect(enriched.riskBand).toBe(base.riskBand);
    expect(enriched.counts).toEqual(base.counts);
    expect(enriched.explainedCount).toBe(1);
    expect(enriched.reopenedCount).toBe(1);

    const enrichedPortal = enriched.findings.find((f) => f.code === 'portal_invoice_mismatch')!;
    expect(enrichedPortal.hardBlocker).toBe(true);
    expect(enrichedPortal.explanationState).toBe('explained');
    expect(enrichedPortal.latestVersion).toBe(1);
    expect(enrichedPortal.latestDisposition).toBe('explained');
    expect(enrichedPortal.previousSnapshot).toEqual(portalSnap);
    expect(enrichedPortal.currentSnapshot).toEqual(portalSnap);

    const enrichedBank = enriched.findings.find((f) => f.code === 'unbooked_bank_lines')!;
    expect(enrichedBank.explanationState).toBe('reopened');
    expect(enrichedBank.latestVersion).toBe(2);
    expect(enrichedBank.previousSnapshot).toEqual(staleBankSnap);
    expect(enrichedBank.currentSnapshot?.count).toBe(3);
  });

  it('parses jsonb snapshots safely from both objects and JSON strings', () => {
    const raw = JSON.stringify({
      code: 'cit_tt96_tk811_penalties',
      count: 2,
      amount: '15000000',
      metrics: { hardBlocker: false, pair: 'cit_deductibility_provisional', severity: 'high' },
    });
    expect(parseTaxRiskEvidenceSnapshot(raw)).toEqual({
      code: 'cit_tt96_tk811_penalties',
      count: 2,
      amount: '15000000',
      metrics: { hardBlocker: false, pair: 'cit_deductibility_provisional', severity: 'high' },
    });
  });
});
