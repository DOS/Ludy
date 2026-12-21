// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Supplier Risk & 5M Split-Invoice Scanner (Wave 7A-1A, issue #10814).
// Uses strictly synthetic checksum-invalid MSTs (0100000000, 0100000001, 0300000001, 0300000002).
import { describe, expect, it } from 'vitest';
import {
  isServiceExpenseDocument,
  normalizeSellerKey,
  scanSupplierRisk,
  type SupplierRiskDocumentInput,
} from '../src/domain/supplier-risk.ts';
import {
  attachTaxRiskLegalCitations,
  evaluateTaxRiskAudit,
  legalRefIdForTaxRiskCode,
  type TaxRiskAuditFacts,
} from '../src/domain/tax-risk-audit.ts';

function doc(overrides: Partial<SupplierRiskDocumentInput> & { id: string }): SupplierRiskDocumentInput {
  return {
    invoiceDate: '2026-07-10',
    dueDate: null,
    partyId: '00000000-0000-4000-8000-000000000101',
    sellerTaxCode: '0100000000',
    subtotal: '4000000',
    vatAmount: '400000',
    total: '4400000',
    paymentMethod: 'TM',
    hasVerifiedBankSettlement: false,
    isServiceOrExpense: false,
    hasSupportingEvidence: true,
    hasContractOrPoRef: true,
    ...overrides,
  };
}

describe('Supplier Risk & 5M Split-Invoice Pattern Scanner (#10814)', () => {
  describe('Pattern 1: split_5m_cluster', () => {
    it('flags 2+ invoices in [4,000,000, 4,999,999] within a rolling 7-day window without bank settlement', () => {
      const result = scanSupplierRisk(
        [
          doc({ id: 'd1', invoiceDate: '2026-07-01', subtotal: '3636364', vatAmount: '363636', total: '4000000' }),
          doc({ id: 'd2', invoiceDate: '2026-07-07', subtotal: '4545454', vatAmount: '454545', total: '4999999' }),
        ],
        { asOfDate: '2026-07-31', periodFrom: '2026-07-01', periodTo: '2026-07-31' },
      );

      expect(result.findings).toHaveLength(1);
      const f = result.findings[0]!;
      expect(f.code).toBe('split_5m_cluster');
      expect(f.severity).toBe('high');
      expect(f.legalRefId).toBe('vn/nd/181-2025-nd-cp/art-26');
      expect(f.affectedDocumentIds).toEqual(['d1', 'd2']);
      // VAT = 363636 + 454545 = 818181
      expect(f.vatExposure).toBe('818181');
      // CIT = round(3636364 * 0.2) + round(4545454 * 0.2) = 727273 + 909091 = 1636364
      expect(f.citExposure).toBe('1636364');
      expect(f.totalExposure).toBe('2454545');
      expect(f.metrics['clusterTotal']).toBe('8999999');
    });

    it('enforces exact boundary amounts (3,999,999 excluded, 5,000,000 excluded from split band) and 7-day edge (day 8 excluded)', () => {
      const result = scanSupplierRisk(
        [
          // 3,999,999 -> below 4M lower bound
          doc({ id: 'below1', invoiceDate: '2026-07-01', total: '3999999', subtotal: '3636363', vatAmount: '363636' }),
          doc({ id: 'below2', invoiceDate: '2026-07-02', total: '4500000', subtotal: '4090909', vatAmount: '409091' }),
          // 5,000,000 -> at threshold, not in [4,000,000, 4,999,999]
          doc({ id: 'at5m', sellerTaxCode: '0100000001', invoiceDate: '2026-07-03', total: '5000000', subtotal: '4545455', vatAmount: '454545' }),
          doc({ id: 'near5m', sellerTaxCode: '0100000001', invoiceDate: '2026-07-04', total: '4999999', subtotal: '4545454', vatAmount: '454545' }),
          // 8 calendar days apart (2026-07-01 and 2026-07-08 => delta = 7 > 6)
          doc({ id: 'gap1', sellerTaxCode: '0300000001', invoiceDate: '2026-07-01', total: '4500000', subtotal: '4090909', vatAmount: '409091' }),
          doc({ id: 'gap2', sellerTaxCode: '0300000001', invoiceDate: '2026-07-08', total: '4500000', subtotal: '4090909', vatAmount: '409091' }),
        ],
        { asOfDate: '2026-07-31', periodFrom: '2026-07-01', periodTo: '2026-07-31' },
      );

      expect(result.findings.filter((f) => f.code === 'split_5m_cluster')).toHaveLength(0);
    });

    it('closes the fractional (4,999,999, 5,000,000) boundary gap while excluding exact 5,000,000', () => {
      const result = scanSupplierRisk(
        [
          doc({
            id: 'frac1',
            invoiceDate: '2026-07-02',
            subtotal: '4545454.09',
            vatAmount: '454545.41',
            total: '4999999.50',
          }),
          doc({
            id: 'frac2',
            invoiceDate: '2026-07-04',
            subtotal: '4545454.54',
            vatAmount: '454545.45',
            total: '4999999.99',
          }),
          doc({
            id: 'exact5m',
            invoiceDate: '2026-07-05',
            subtotal: '4545455',
            vatAmount: '454545',
            total: '5000000',
          }),
        ],
        { asOfDate: '2026-07-31', periodFrom: '2026-07-01', periodTo: '2026-07-31' },
      );

      const splitFindings = result.findings.filter((f) => f.code === 'split_5m_cluster');
      expect(splitFindings).toHaveLength(1);
      expect(splitFindings[0]?.affectedDocumentIds).toEqual(['frac1', 'frac2']);
      expect(splitFindings[0]?.metrics['clusterTotal']).toBe('9999999.49');
    });

    it('catches cross-month 7-day clusters with lookback doc, skips voided or bank-settled docs, and skips pre-2025-07-01 docs', () => {
      const result = scanSupplierRisk(
        [
          // Cross-month cluster: June 29 + July 2 (delta = 3 <= 6)
          doc({ id: 'cm1', invoiceDate: '2026-06-29', total: '4500000', subtotal: '4090909', vatAmount: '409091' }),
          doc({ id: 'cm2', invoiceDate: '2026-07-02', total: '4500000', subtotal: '4090909', vatAmount: '409091' }),
          // Voided doc excluded
          doc({ id: 'v1', sellerTaxCode: '0100000001', invoiceDate: '2026-07-05', total: '4500000', voided: true }),
          doc({ id: 'v2', sellerTaxCode: '0100000001', invoiceDate: '2026-07-06', total: '4500000' }),
          // Bank-settled docs excluded
          doc({ id: 'b1', sellerTaxCode: '0300000001', invoiceDate: '2026-07-05', total: '4500000', hasVerifiedBankSettlement: true }),
          doc({ id: 'b2', sellerTaxCode: '0300000001', invoiceDate: '2026-07-06', total: '4500000', hasVerifiedBankSettlement: true }),
          // Pre-2025-07-01 docs (20M threshold regime) excluded from 5M split scanner
          doc({ id: 'old1', sellerTaxCode: '0300000002', invoiceDate: '2025-06-25', total: '4500000' }),
          doc({ id: 'old2', sellerTaxCode: '0300000002', invoiceDate: '2025-06-28', total: '4500000' }),
        ],
        { asOfDate: '2026-07-31', periodFrom: '2026-07-01', periodTo: '2026-07-31' },
      );

      expect(result.findings).toHaveLength(1);
      expect(result.findings[0]?.affectedDocumentIds).toEqual(['cm1', 'cm2']);
    });

    it('merges overlapping 7-day clusters (day 1, day 7, day 8) without dropping day 8 or double-counting exposure', () => {
      const result = scanSupplierRisk(
        [
          doc({ id: 'o1', invoiceDate: '2026-07-01', subtotal: '4000000', vatAmount: '400000', total: '4400000' }),
          doc({ id: 'o2', invoiceDate: '2026-07-07', subtotal: '4000000', vatAmount: '400000', total: '4400000' }),
          doc({ id: 'o3', invoiceDate: '2026-07-08', subtotal: '4000000', vatAmount: '400000', total: '4400000' }),
        ],
        { asOfDate: '2026-07-31', periodFrom: '2026-07-01', periodTo: '2026-07-31' },
      );

      expect(result.findings).toHaveLength(1);
      expect(result.findings[0]?.affectedDocumentIds).toEqual(['o1', 'o2', 'o3']);
      expect(result.findings[0]?.vatExposure).toBe('1200000');
      expect(result.findings[0]?.citExposure).toBe('2400000');
      expect(result.summary.totalExposure).toBe('3600000');
    });

    it('groups by partyId fallback when sellerTaxCode is blank', () => {
      const result = scanSupplierRisk(
        [
          doc({ id: 'p1', sellerTaxCode: null, partyId: 'party-abc', invoiceDate: '2026-07-10', total: '4200000' }),
          doc({ id: 'p2', sellerTaxCode: '  ', partyId: 'PARTY-ABC', invoiceDate: '2026-07-12', total: '4300000' }),
        ],
        { asOfDate: '2026-07-31' },
      );
      expect(result.findings).toHaveLength(1);
      expect(result.findings[0]?.sellerKey).toBe('party:party-abc');
    });
  });

  describe('Pattern 2: round_service_undocumented', () => {
    it('flags >= 10M single round-million undocumented service invoice as medium and >= 50M monthly as high', () => {
      const result = scanSupplierRisk(
        [
          // Single 10M round-million undocumented service invoice -> medium
          doc({
            id: 's1',
            sellerTaxCode: '0100000000',
            invoiceDate: '2026-07-10',
            subtotal: '9090909',
            vatAmount: '909091',
            total: '10000000',
            hasVerifiedBankSettlement: true,
            isServiceOrExpense: true,
            hasSupportingEvidence: false,
          }),
          // Non-round 10,000,001 -> ignored
          doc({
            id: 's-nonround',
            sellerTaxCode: '0100000000',
            invoiceDate: '2026-07-11',
            subtotal: '9090910',
            vatAmount: '909091',
            total: '10000001',
            hasVerifiedBankSettlement: true,
            isServiceOrExpense: true,
            hasSupportingEvidence: false,
          }),
          // Documented 20M round-million service -> ignored
          doc({
            id: 's-documented',
            sellerTaxCode: '0100000000',
            invoiceDate: '2026-07-12',
            total: '20000000',
            hasVerifiedBankSettlement: true,
            isServiceOrExpense: true,
            hasSupportingEvidence: true,
          }),
          // Monthly aggregate >= 50M across multiple 9M round-million undocumented service invoices -> high
          ...Array.from({ length: 6 }, (_, idx) =>
            doc({
              id: `m${idx + 1}`,
              sellerTaxCode: '0100000001',
              invoiceDate: `2026-07-${String(idx + 10).padStart(2, '0')}`,
              subtotal: '8181818',
              vatAmount: '818182',
              total: '9000000',
              hasVerifiedBankSettlement: true,
              isServiceOrExpense: true,
              hasSupportingEvidence: false,
            }),
          ),
        ],
        { asOfDate: '2026-07-31', periodFrom: '2026-07-01', periodTo: '2026-07-31' },
      );

      expect(result.findings).toHaveLength(2);
      const high = result.findings.find((f) => f.sellerKey === 'mst:0100000001');
      const med = result.findings.find((f) => f.sellerKey === 'mst:0100000000');

      expect(high?.code).toBe('round_service_undocumented');
      expect(high?.severity).toBe('high');
      expect(high?.legalRefId).toBe('vn/tt/96-2015-btc/art-4');
      expect(high?.affectedDocumentIds).toHaveLength(6);
      expect(high?.metrics['monthlyTotal']).toBe('54000000');

      expect(med?.code).toBe('round_service_undocumented');
      expect(med?.severity).toBe('medium');
      expect(med?.affectedDocumentIds).toEqual(['s1']);
    });
  });

  describe('Pattern 3: deferred_5m_overdue_or_no_contract', () => {
    it('flags overdue >= 5M deferred invoice (post-2025-07-01) as high and missing-contract deferred invoice as medium', () => {
      const result = scanSupplierRisk(
        [
          // Overdue >= 5M without bank settlement -> high (ND 181/2025)
          doc({
            id: 'def-overdue',
            sellerTaxCode: '0100000000',
            invoiceDate: '2026-07-01',
            dueDate: '2026-07-15',
            subtotal: '5000000',
            vatAmount: '500000',
            total: '5500000',
            paymentMethod: 'CK',
            hasVerifiedBankSettlement: false,
            nonCashSettledAmount: '0',
            hasContractOrPoRef: true,
          }),
          // Not yet due, missing contract/PO -> medium
          doc({
            id: 'def-nocontract',
            sellerTaxCode: '0100000001',
            invoiceDate: '2026-07-20',
            dueDate: '2026-08-20',
            subtotal: '4545455',
            vatAmount: '454545',
            total: '5000000',
            paymentMethod: 'CK',
            hasVerifiedBankSettlement: false,
            nonCashSettledAmount: '0',
            hasContractOrPoRef: false,
          }),
          // Not yet due AND contract attached -> clean!
          doc({
            id: 'def-ok',
            sellerTaxCode: '0300000001',
            invoiceDate: '2026-07-20',
            dueDate: '2026-08-20',
            subtotal: '9090909',
            vatAmount: '909091',
            total: '10000000',
            paymentMethod: 'CK',
            hasVerifiedBankSettlement: false,
            hasContractOrPoRef: true,
          }),
          // Fully settled via bank -> clean!
          doc({
            id: 'def-paid',
            sellerTaxCode: '0300000002',
            invoiceDate: '2026-07-01',
            dueDate: '2026-07-10',
            total: '8000000',
            paymentMethod: 'CK',
            hasVerifiedBankSettlement: true,
            nonCashSettledAmount: '8000000',
            hasContractOrPoRef: false,
          }),
        ],
        { asOfDate: '2026-07-31', periodFrom: '2026-07-01', periodTo: '2026-07-31' },
      );

      expect(result.findings).toHaveLength(2);
      const overdue = result.findings.find((f) => f.affectedDocumentIds.includes('def-overdue'));
      const noContract = result.findings.find((f) => f.affectedDocumentIds.includes('def-nocontract'));

      expect(overdue?.severity).toBe('high');
      expect(overdue?.legalRefId).toBe('vn/nd/181-2025-nd-cp/art-26');
      expect(overdue?.vatExposure).toBe('500000');
      expect(overdue?.citExposure).toBe('1000000');
      expect(overdue?.metrics['maxDaysOverdue']).toBe(16);

      expect(noContract?.severity).toBe('medium');
      expect(noContract?.legalRefId).toBe('vn/nd/181-2025-nd-cp/art-26');
    });

    it('uses 20M threshold and TT 219/2013/TT-BTC Art. 15 for pre-2025-07-01 invoices', () => {
      const result = scanSupplierRisk(
        [
          // 15M pre-2025-07-01 -> under 20M threshold, clean
          doc({
            id: 'pre-15m',
            invoiceDate: '2025-06-15',
            dueDate: '2025-06-20',
            subtotal: '13636364',
            vatAmount: '1363636',
            total: '15000000',
            paymentMethod: 'CK',
            hasVerifiedBankSettlement: false,
            hasContractOrPoRef: false,
          }),
          // 20M pre-2025-07-01 -> overdue, cites TT219
          doc({
            id: 'pre-20m',
            sellerTaxCode: '0100000001',
            invoiceDate: '2025-06-15',
            dueDate: '2025-06-25',
            subtotal: '18181818',
            vatAmount: '1818182',
            total: '20000000',
            paymentMethod: 'CK',
            hasVerifiedBankSettlement: false,
            hasContractOrPoRef: true,
          }),
        ],
        { asOfDate: '2025-06-30', periodFrom: '2025-06-01', periodTo: '2025-06-30' },
      );

      expect(result.findings).toHaveLength(1);
      expect(result.findings[0]?.affectedDocumentIds).toEqual(['pre-20m']);
      expect(result.findings[0]?.legalRefId).toBe('vn/tt/219-2013-btc/art-15');
      expect(result.findings[0]?.asOfDate).toBe('2025-06-15');
      expect(result.findings[0]?.metrics['evaluatedAsOfDate']).toBe('2025-06-30');
    });

    it('keeps summary totals consistent across full findings when limit truncates returned rows', () => {
      const result = scanSupplierRisk(
        [
          doc({
            id: 'lim-1',
            sellerTaxCode: '0100000000',
            invoiceDate: '2026-07-01',
            dueDate: '2026-07-10',
            subtotal: '5000000',
            vatAmount: '500000',
            total: '5500000',
            paymentMethod: 'CK',
            hasVerifiedBankSettlement: false,
            hasContractOrPoRef: true,
          }),
          doc({
            id: 'lim-2',
            sellerTaxCode: '0100000001',
            invoiceDate: '2026-07-02',
            dueDate: '2026-07-11',
            subtotal: '6000000',
            vatAmount: '600000',
            total: '6600000',
            paymentMethod: 'CK',
            hasVerifiedBankSettlement: false,
            hasContractOrPoRef: true,
          }),
        ],
        { asOfDate: '2026-07-31', periodFrom: '2026-07-01', periodTo: '2026-07-31', limit: 1 },
      );

      expect(result.findings).toHaveLength(1);
      expect(result.summary.truncated).toBe(true);
      expect(result.summary.totalFindings).toBe(2);
      expect(result.summary.highCount).toBe(2);
      expect(result.summary.byCode.deferred_5m_overdue_or_no_contract).toBe(2);
      expect(result.summary.totalVatExposure).toBe('1100000');
      expect(result.summary.totalCitExposure).toBe('2200000');
    });
  });

  describe('Pattern 4: risky_seller_mst & exposure deduplication', () => {
    it('flags inactive, absconded, suspended, or not-found seller MSTs and deduplicates cross-pattern exposure per doc', () => {
      const result = scanSupplierRisk(
        [
          doc({
            id: 'r1',
            sellerTaxCode: '0100000000',
            invoiceDate: '2026-07-10',
            subtotal: '10000000',
            vatAmount: '1000000',
            total: '11000000',
            hasVerifiedBankSettlement: true,
            isServiceOrExpense: true,
            hasSupportingEvidence: false,
            sellerMstStatusText: 'Người nộp thuế không hoạt động tại địa chỉ đã đăng ký',
          }),
          // Active seller -> clean
          doc({
            id: 'ok1',
            sellerTaxCode: '0100000001',
            invoiceDate: '2026-07-10',
            subtotal: '2000000',
            vatAmount: '200000',
            total: '2200000',
            hasVerifiedBankSettlement: true,
            sellerMstStatusText: 'Đang hoạt động',
          }),
        ],
        { asOfDate: '2026-07-31', periodFrom: '2026-07-01', periodTo: '2026-07-31' },
      );

      // r1 hits BOTH risky_seller_mst and round_service_undocumented (11M is exact round million >= 10M)
      expect(result.findings).toHaveLength(2);
      const mstFinding = result.findings.find((f) => f.code === 'risky_seller_mst');
      expect(mstFinding?.severity).toBe('high');
      expect(mstFinding?.legalRefId).toBe('vn/nd/123-2020-cp/art-10');
      expect(mstFinding?.metrics['mstStatus']).toBe('abandoned');

      // Summary deduplicates per document ID so r1's 1,000,000 VAT and 2,000,000 CIT are counted once, not twice
      expect(result.summary.affectedDocumentCount).toBe(1);
      expect(result.summary.totalVatExposure).toBe('1000000');
      expect(result.summary.totalCitExposure).toBe('2000000');
      expect(result.summary.totalExposure).toBe('3000000');
    });
  });

  describe('Helpers', () => {
    it('classifies service/expense debit accounts accurately vs inventory/fixed assets', () => {
      expect(isServiceExpenseDocument(['6422', '1331'], false)).toBe(true);
      expect(isServiceExpenseDocument(['6417'], false)).toBe(true);
      expect(isServiceExpenseDocument(['1561'], false)).toBe(false);
      expect(isServiceExpenseDocument(['2113'], false)).toBe(false);
      expect(isServiceExpenseDocument(['6422'], true)).toBe(false);
    });

    it('normalizes seller key with MST priority and partyId fallback', () => {
      expect(normalizeSellerKey(' 0100000000 ', 'p1')).toEqual({
        key: 'mst:0100000000',
        normalizedTaxCode: '0100000000',
      });
      expect(normalizeSellerKey(null, 'Party-1')).toEqual({
        key: 'party:party-1',
        normalizedTaxCode: null,
      });
      expect(normalizeSellerKey(null, null)).toBeNull();
    });
  });

  describe('Canonical legalRefId wiring on existing tax-risk-audit findings (#10814)', () => {
    function sampleFacts(month: string, regime: 'tt133' | 'tt99' = 'tt133'): TaxRiskAuditFacts {
      return {
        month,
        legalEntityId: '00000000-0000-4000-8000-000000000001',
        regime,
        pair1InvoicesVat: {
          portalListUploaded: true,
          missingPortalCount: 1,
          amountMismatchCount: 0,
          supplementarySalesCount: 0,
          salesNumberGapCount: 0,
          rateSplitWarningCount: 0,
        },
        pair2VatLedger: {
          inputDifference: '100000',
          outputDifference: '0',
          explainedByMarketplaceOrOpening: false,
        },
        pair3BankCashArAp: {
          bankMismatchCount: 0,
          bankMismatchTotal: '0',
          negativeCashDays: 0,
          balanceBreakCount: 0,
          unbookedBankLines: 0,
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
          hasStockActivity: true,
          stockCloseOpen: false,
          stockPeriodClosed: true,
          negativeClosingItems: 1,
          inventory156Difference: '0',
          waitingShortage1381Applies: false,
          waitingShortage1381Balance: '0',
          cogs632Difference: '0',
        },
        pair6CashThresholdUnusual: {
          unresolvedNonCashInvoices: 2,
          unresolvedNonCashVatAtRisk: '900000',
          cashVouchersAboveThreshold: 1,
          cashVouchersAboveThresholdTotal: '6000000',
          unreviewedDuplicateInvoices: 0,
          unreviewedControlManual: 0,
          unreviewedAmountOutliers: 0,
          unreviewedNewAccounts: 0,
          unreviewedOffDay: 0,
        },
      };
    }

    it('attaches pre-2025-07-01 TT219 citations vs post-2025-07-01 Law 48 / ND 181 citations', () => {
      const pre = attachTaxRiskLegalCitations(evaluateTaxRiskAudit(sampleFacts('2025-06')), '2025-06-30');
      const post = attachTaxRiskLegalCitations(evaluateTaxRiskAudit(sampleFacts('2025-07')), '2025-07-31');

      expect(pre.findings.find((f) => f.code === 'non_cash_invoice_unchecked')?.legalRefId).toBe('vn/tt/219-2013-btc/art-15');
      expect(pre.findings.find((f) => f.code === 'input_vat_133_mismatch')?.legalRefId).toBe('vn/tt/219-2013-btc/art-15');
      expect(post.findings.find((f) => f.code === 'non_cash_invoice_unchecked')?.legalRefId).toBe('vn/nd/181-2025-nd-cp/art-26');
      expect(post.findings.find((f) => f.code === 'input_vat_133_mismatch')?.legalRefId).toBe('vn/luat/gtgt-48-2024-qh15/art-14');
      expect(post.findings.find((f) => f.code === 'stock_negative_closing')?.legalRefId).toBe('vn/tt/48-2019-btc/art-4');
      expect(post.findings.find((f) => f.code === 'portal_invoice_mismatch')?.legalRefId).toBe('vn/nd/123-2020-cp/art-10');

      expect(legalRefIdForTaxRiskCode('cit_decree132_interest_cap', '2026-07-31', 'tt133')).toBe('vn/nd/132-2020-cp/art-16');
      expect(legalRefIdForTaxRiskCode('cit_tt96_tk811_penalties', '2026-07-31', 'tt133')).toBe('vn/tt/96-2015-btc/art-4');
      expect(legalRefIdForTaxRiskCode('negative_cash_111_days', '2026-07-31', 'tt99')).toBe('vn/tt/99-2025-btc/art-1');
    });
  });
});
