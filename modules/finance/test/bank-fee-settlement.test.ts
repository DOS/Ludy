// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Net-of-Fee Bank Settlement domain module and autonomous Ly helper (issue #10432, Wave 6B-1).
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_BANK_FEE_ACCOUNT,
  buildBankFeeSettlementPlan,
  computeBankFeeDelta,
  defaultBankFeeTolerance,
  detectBankFeeGatewayHint,
  isAllowedBankFeeAccount,
  isWithinDefaultFeeTolerance,
  scoreFeeSettlementCandidate,
} from '../src/domain/bank-fee-settlement.ts';
import { proposeBankFeeSettlementsWithLy } from '../src/bank-fee-settlement.ts';
import type { BankFeeSettlementCandidate } from '@ludy/kernel-contract';

describe('bank-fee-settlement domain (#10432)', () => {
  it('computes zero-setup default tolerance as max(50,000 VND, 2% of invoiceOpenAmount)', () => {
    // 2% of 1,000,000 = 20,000 < 50,000 -> floor 50,000 applies
    expect(defaultBankFeeTolerance('1000000')).toBe('50000');
    expect(isWithinDefaultFeeTolerance('1000000', '50000')).toBe(true);
    expect(isWithinDefaultFeeTolerance('1000000', '50001')).toBe(false);

    // 2% of 10,000,000 = 200,000 > 50,000 -> 2% applies
    expect(defaultBankFeeTolerance('10000000')).toBe('200000');
    expect(isWithinDefaultFeeTolerance('10000000', '200000')).toBe(true);
    expect(isWithinDefaultFeeTolerance('10000000', '200001')).toBe(false);

    // Zero or negative fees are always rejected
    expect(isWithinDefaultFeeTolerance('10000000', '0')).toBe(false);
    expect(isWithinDefaultFeeTolerance('10000000', '-11000')).toBe(false);
  });

  it('builds balanced AR net-of-fee receipt entry (10,000,000 invoice vs 9,989,000 bank receipt)', () => {
    const res = buildBankFeeSettlementPlan({
      direction: 'sale',
      currency: 'VND',
      bankLineDate: '2026-10-15',
      lockedThrough: null,
      bankLineAmount: '9989000',
      invoiceOpenAmount: '10000000',
      cashAccount: '1121',
      invoiceSeries: '1C26TAA',
      invoiceNumber: '00000123',
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.plan.direction).toBe('ar_net_of_fee');
    expect(res.plan.voucherType).toBe('bank_credit');
    expect(res.plan.feeAccount).toBe(DEFAULT_BANK_FEE_ACCOUNT);
    expect(res.plan.bankAmount).toBe('9989000');
    expect(res.plan.feeAmount).toBe('11000');
    expect(res.plan.invoiceOpenAmount).toBe('10000000');
    expect(res.plan.remainingOpenAmount).toBe('0');
    expect(res.plan.journalLines).toEqual([
      expect.objectContaining({ lineNo: 1, accountCode: '1121', debit: '9989000', credit: '0', partyLine: false }),
      expect.objectContaining({ lineNo: 2, accountCode: '6425', debit: '11000', credit: '0', partyLine: false }),
      expect.objectContaining({ lineNo: 3, accountCode: '131', debit: '0', credit: '10000000', partyLine: true }),
    ]);
  });

  it('builds balanced AP gross-of-fee payment entry (10,000,000 invoice vs -10,011,000 bank outflow)', () => {
    const res = buildBankFeeSettlementPlan({
      direction: 'purchase',
      currency: 'VND',
      bankLineDate: '2026-10-15',
      lockedThrough: null,
      bankLineAmount: '-10011000',
      invoiceOpenAmount: '10000000',
      cashAccount: '1121',
      feeAccount: '6422',
      invoiceSeries: '1C26TBB',
      invoiceNumber: '00000456',
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.plan.direction).toBe('ap_plus_fee');
    expect(res.plan.voucherType).toBe('bank_debit');
    expect(res.plan.feeAccount).toBe('6422');
    expect(res.plan.bankAmount).toBe('10011000');
    expect(res.plan.feeAmount).toBe('11000');
    expect(res.plan.invoiceOpenAmount).toBe('10000000');
    expect(res.plan.remainingOpenAmount).toBe('0');
    expect(res.plan.journalLines).toEqual([
      expect.objectContaining({ lineNo: 1, accountCode: '331', debit: '10000000', credit: '0', partyLine: true }),
      expect.objectContaining({ lineNo: 2, accountCode: '6422', debit: '11000', credit: '0', partyLine: false }),
      expect.objectContaining({ lineNo: 3, accountCode: '1121', debit: '0', credit: '10011000', partyLine: false }),
    ]);
  });

  it('rejects negative/zero fees, out-of-tolerance variances, non-VND, locked periods, and invalid accounts', () => {
    const zeroFee = buildBankFeeSettlementPlan({
      direction: 'sale',
      currency: 'VND',
      bankLineDate: '2026-10-15',
      lockedThrough: null,
      bankLineAmount: '10000000',
      invoiceOpenAmount: '10000000',
      cashAccount: '1121',
      invoiceSeries: 'C26T',
      invoiceNumber: '1',
    });
    expect(zeroFee.ok).toBe(false);
    if (!zeroFee.ok) expect(zeroFee.problems).toContain('NEGATIVE_OR_ZERO_FEE');

    const negFee = buildBankFeeSettlementPlan({
      direction: 'sale',
      currency: 'VND',
      bankLineDate: '2026-10-15',
      lockedThrough: null,
      bankLineAmount: '10010000',
      invoiceOpenAmount: '10000000',
      cashAccount: '1121',
      invoiceSeries: 'C26T',
      invoiceNumber: '1',
    });
    expect(negFee.ok).toBe(false);
    if (!negFee.ok) expect(negFee.problems).toContain('NEGATIVE_OR_ZERO_FEE');

    const overTolerance = buildBankFeeSettlementPlan({
      direction: 'sale',
      currency: 'VND',
      bankLineDate: '2026-10-15',
      lockedThrough: null,
      bankLineAmount: '9799999',
      invoiceOpenAmount: '10000000',
      cashAccount: '1121',
      invoiceSeries: 'C26T',
      invoiceNumber: '1',
    });
    expect(overTolerance.ok).toBe(false);
    if (!overTolerance.ok) expect(overTolerance.problems).toContain('FEE_OUT_OF_TOLERANCE');

    const nonVnd = buildBankFeeSettlementPlan({
      direction: 'sale',
      currency: 'USD',
      bankLineDate: '2026-10-15',
      lockedThrough: null,
      bankLineAmount: '9989000',
      invoiceOpenAmount: '10000000',
      cashAccount: '1121',
      invoiceSeries: 'C26T',
      invoiceNumber: '1',
    });
    expect(nonVnd.ok).toBe(false);
    if (!nonVnd.ok) expect(nonVnd.problems).toContain('NON_VND_CURRENCY');

    const locked = buildBankFeeSettlementPlan({
      direction: 'sale',
      currency: 'VND',
      bankLineDate: '2026-09-30',
      lockedThrough: '2026-09-30',
      bankLineAmount: '9989000',
      invoiceOpenAmount: '10000000',
      cashAccount: '1121',
      invoiceSeries: 'C26T',
      invoiceNumber: '1',
    });
    expect(locked.ok).toBe(false);
    if (!locked.ok) expect(locked.problems).toContain('PERIOD_LOCKED');

    const badDirection = buildBankFeeSettlementPlan({
      direction: 'purchase',
      currency: 'VND',
      bankLineDate: '2026-10-15',
      lockedThrough: null,
      bankLineAmount: '10011000',
      invoiceOpenAmount: '10000000',
      cashAccount: '1121',
      invoiceSeries: 'C26T',
      invoiceNumber: '1',
    });
    expect(badDirection.ok).toBe(false);
    if (!badDirection.ok) expect(badDirection.problems).toContain('DIRECTION_MISMATCH');

    const badFeeAcct = buildBankFeeSettlementPlan({
      direction: 'sale',
      currency: 'VND',
      bankLineDate: '2026-10-15',
      lockedThrough: null,
      bankLineAmount: '9989000',
      invoiceOpenAmount: '10000000',
      cashAccount: '1121',
      feeAccount: '511',
      invoiceSeries: 'C26T',
      invoiceNumber: '1',
    });
    expect(badFeeAcct.ok).toBe(false);
    if (!badFeeAcct.ok) expect(badFeeAcct.problems).toContain('FEE_ACCOUNT_INVALID');

    expect(isAllowedBankFeeAccount('6425')).toBe(true);
    expect(isAllowedBankFeeAccount('6425.VNPAY')).toBe(true);
    expect(isAllowedBankFeeAccount('6422')).toBe(true);
    expect(isAllowedBankFeeAccount('511')).toBe(false);
    expect(isAllowedBankFeeAccount('3331')).toBe(false);
    expect(isAllowedBankFeeAccount('4211')).toBe(false);

    expect(computeBankFeeDelta('sale', '9989000.5', '10000000')).toBeNull();
  });

  it('scores candidate confidence deterministically, downgrades multi-line invoices, and derives PII-free gateway hints', () => {
    const high = scoreFeeSettlementCandidate({
      bankDescription: 'VNPAY SETTLEMENT HD 00000123 MST 0312345678',
      invoiceNumber: '00000123',
      invoiceSeries: '1C26TAA',
      partyTaxCode: '0312345678',
      partyName: 'Cong ty ABC',
      feeRatePct: '0.11',
      candidateCountForLine: 1,
      candidateCountForDocument: 1,
      hasLdyTagMatch: false,
    });
    expect(high.confidence).toBe('high');
    expect(high.reasons).toContain('invoice_number_match');
    expect(high.reasons).toContain('unique_open_invoice_in_tolerance');

    const duplicatedDoc = scoreFeeSettlementCandidate({
      bankDescription: 'VNPAY SETTLEMENT HD 00000123 MST 0312345678',
      invoiceNumber: '00000123',
      invoiceSeries: '1C26TAA',
      partyTaxCode: '0312345678',
      partyName: 'Cong ty ABC',
      feeRatePct: '0.11',
      candidateCountForLine: 1,
      candidateCountForDocument: 2,
      hasLdyTagMatch: false,
    });
    expect(duplicatedDoc.confidence).toBe('medium');
    expect(duplicatedDoc.reasons).toContain('multiple_bank_lines_for_invoice');

    expect(detectBankFeeGatewayHint('VNPAY NGUYEN VAN AN 090 123 4567')).toBe('vnpay');
    expect(detectBankFeeGatewayHint('MOMO SETTLEMENT 0123456789012')).toBe('momo');
    expect(detectBankFeeGatewayHint('CHI CHUYEN KHOAN IBFT')).toBe('wire');
    expect(detectBankFeeGatewayHint('RANDOM MEMO')).toBe('other');
  });

  it('works 100% deterministically with AI off and falls back cleanly on AI budget exhaustion', async () => {
    const sampleCandidate: BankFeeSettlementCandidate = {
      bankLineId: '01900000-0000-7000-8000-000000000001',
      bankAccount: '1121',
      date: '2026-10-15',
      bankDescription: 'VNPAY HD 00000123 012345678901',
      bankAmount: '9989000',
      direction: 'ar_net_of_fee',
      documentId: '01900000-0000-7000-8000-000000000002',
      invoiceSeries: '1C26TAA',
      invoiceNumber: '00000123',
      invoiceDate: '2026-10-10',
      partyId: '01900000-0000-7000-8000-000000000003',
      partyName: 'Khach hang A',
      invoiceOpenAmount: '10000000',
      feeAmount: '11000',
      feeRatePct: '0.11',
      toleranceMax: '200000',
      suggestedFeeAccount: '6425',
      feeAccountSource: 'learned',
      controlAccount: '131',
      confidence: 'high',
      confidenceReasons: ['invoice_number_match', 'unique_open_invoice_in_tolerance'],
      journalPreview: [
        { lineNo: 1, accountCode: '1121', debit: '9989000', credit: '0', partyLine: false, memo: 'Thu' },
        { lineNo: 2, accountCode: '6425', debit: '11000', credit: '0', partyLine: false, memo: 'Phi' },
        { lineNo: 3, accountCode: '131', debit: '0', credit: '10000000', partyLine: true, memo: 'Cong no' },
      ],
    };

    const duplicateDocCandidate: BankFeeSettlementCandidate = {
      ...sampleCandidate,
      bankLineId: '01900000-0000-7000-8000-000000000009',
    };

    const queued: string[] = [];
    const aiOff = await proposeBankFeeSettlementsWithLy({
      candidates: [sampleCandidate, duplicateDocCandidate],
      aiReader: null,
      queueProposal: async (c) => {
        queued.push(c.bankLineId);
        return { proposalId: '01900000-0000-7000-8000-000000000099' };
      },
    });
    expect(aiOff.ai).toBe('off');
    // Deduplicated per documentId: at most one proposal queued for the same invoice!
    expect(aiOff.flagged).toHaveLength(1);
    expect(aiOff.queuedProposalIds).toEqual(['01900000-0000-7000-8000-000000000099']);
    expect(queued).toEqual([sampleCandidate.bankLineId]);

    const seenHints: string[] = [];
    const aiBudgetExhausted = await proposeBankFeeSettlementsWithLy({
      candidates: [sampleCandidate],
      aiReader: {
        confirmFeeSettlement: async (facts) => {
          seenHints.push(facts.gatewayHint);
          const err = new Error('budget');
          err.name = 'AiBudgetExhaustedError';
          throw err;
        },
      },
    });
    expect(aiBudgetExhausted.ai).toBe('budget');
    expect(aiBudgetExhausted.flagged).toHaveLength(1);
    expect(seenHints).toEqual(['vnpay']);
  });
});
