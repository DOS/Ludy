// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Wave 31-3 Vy -> Ly dispatch contracts, deterministic request hashing,
// note sanitization, read-only LY_FINANCE_TOOLS guard, and single-interface checks (#13376).
import { describe, expect, it, vi } from 'vitest';
import {
  LY_OPS_TOOL_NAMES,
  VY_LY_DISPATCH_KINDS,
  VY_LY_READINESS_QUERY,
  zVyLyDispatchInput,
  zVyLyDraftAckPayload,
} from '@ludy/kernel-contract';
import { type UserActor } from '@ludy/kernel-runtime';
import {
  computeVyLyDispatchRequestHash,
  executeVyLyReadTool,
  sanitizeDraftNote,
  type LyFinanceQueryRunner,
} from '../src/index.ts';
import {
  formatCitExpenseActivityMessage,
  formatCitExpenseProposalTitle,
} from '../src/vy-ly-dispatch.ts';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const ENTITY_ID = '22222222-2222-4222-8222-222222222222';
const PARTY_A = '33333333-3333-4333-8333-333333333333';
const PARTY_B = '44444444-4444-4444-8444-444444444444';
const USER_ACTOR: UserActor = {
  type: 'user',
  userId: '55555555-5555-4555-8555-555555555555',
  aal: 'aal1',
};

describe('Wave 31-3 Vy -> Ly dispatch contract & helpers (#13376)', () => {
  it('supports strictly the 14 draft-only dispatch kinds', () => {
    expect(VY_LY_DISPATCH_KINDS).toEqual([
      'month_end_close_pack',
      'ar_reminder_drafts',
      'ap_payout_batch_draft',
      'tax_risk_audit_brief',
      'recurring_expense_draft_pack',
      'vat_tie_audit_brief',
      'bank_unmatched_triage_pack',
      'books_health_and_unusual_entries_pack',
      'bad_debt_and_cash_forecast_pack',
      'cit_evidence_and_expense_variance_pack',
      'working_capital_and_inventory_health_pack',
      'tax_filing_and_purchase_reconcile_pack',
      'close_intelligence_and_cap_guard_pack',
      'reconciliation_requests_and_sync_health_pack',
    ]);
  });

  it('rejects unknown fields, weak idempotency keys, negative amounts, and empty AP candidates', () => {
    expect(
      zVyLyDispatchInput.safeParse({
        kind: 'month_end_close_pack',
        month: '2026-10',
        idempotencyKey: 'short',
      }).success,
    ).toBe(false);

    expect(
      zVyLyDispatchInput.safeParse({
        kind: 'month_end_close_pack',
        month: '2026-10',
        idempotencyKey: 'dispatch-key-0001',
        autoPost: true,
      }).success,
    ).toBe(false);

    expect(
      zVyLyDispatchInput.safeParse({
        kind: 'ar_reminder_drafts',
        stage: 'overdue',
        candidates: [{ partyId: PARTY_A, expectedTotal: '-100' }],
        idempotencyKey: 'dispatch-key-0002',
      }).success,
    ).toBe(false);

    expect(
      zVyLyDispatchInput.safeParse({
        kind: 'ap_payout_batch_draft',
        candidates: [{ expectedAmount: '50000' }],
        idempotencyKey: 'dispatch-key-0003',
      }).success,
    ).toBe(false);
  });

  it('enforces false side-effect flags in zVyLyDraftAckPayload', () => {
    const validAr = zVyLyDraftAckPayload.safeParse({
      source: 'vy_to_ly',
      draftType: 'ar_reminder_drafts',
      legalEntityId: ENTITY_ID,
      dispatchKey: 'dispatch-key-ar-01',
      dispatchRequestHash: 'a'.repeat(64),
      stage: 'overdue',
      asOfDate: '2026-10-15',
      currency: 'VND',
      totalAmount: '1500000',
      itemCount: 1,
      items: [
        {
          partyId: PARTY_A,
          stage: 'overdue',
          level: 1,
          invoiceCount: 1,
          invoiceKey: 'inv-key-1',
          total: '1500000',
          currency: 'VND',
          note: null,
        },
      ],
      taintedAiInput: true,
      requiresHumanApproval: true,
      outboundSendAllowed: false,
      ledgerPostAllowed: false,
    });
    expect(validAr.success).toBe(true);

    const badAr = zVyLyDraftAckPayload.safeParse({
      source: 'vy_to_ly',
      draftType: 'ar_reminder_drafts',
      legalEntityId: ENTITY_ID,
      dispatchKey: 'dispatch-key-ar-01',
      dispatchRequestHash: 'a'.repeat(64),
      stage: 'overdue',
      asOfDate: '2026-10-15',
      currency: 'VND',
      totalAmount: '1500000',
      itemCount: 1,
      items: [
        {
          partyId: PARTY_A,
          stage: 'overdue',
          level: 1,
          invoiceCount: 1,
          invoiceKey: 'inv-key-1',
          total: '1500000',
          currency: 'VND',
          note: null,
        },
      ],
      taintedAiInput: true,
      requiresHumanApproval: true,
      outboundSendAllowed: true,
      ledgerPostAllowed: false,
    });
    expect(badAr.success).toBe(false);

    const validTaxRisk = zVyLyDraftAckPayload.safeParse({
      source: 'vy_to_ly',
      draftType: 'tax_risk_audit_brief',
      legalEntityId: ENTITY_ID,
      dispatchKey: 'dispatch-key-tax-01',
      dispatchRequestHash: 'b'.repeat(64),
      month: '2026-10',
      asOfDate: '2026-10-31',
      currency: 'VND',
      hasData: true,
      score: 75,
      riskBand: 'needs_review',
      highCount: 1,
      mediumCount: 1,
      lowCount: 0,
      hardBlockers: 1,
      totalAmount: '1000000',
      itemCount: 1,
      items: [
        {
          pair: 'invoices_vat',
          code: 'portal_invoice_mismatch',
          severity: 'high',
          hardBlocker: true,
          count: 2,
          amount: '1000000',
          explanationDraft: 'Gợi ý giải trình mẫu.',
          checklist: ['Bảng kê hóa đơn đối chiếu'],
        },
      ],
      taintedAiInput: false,
      requiresHumanApproval: true,
      outboundSendAllowed: false,
      ledgerPostAllowed: false,
    });
    expect(validTaxRisk.success).toBe(true);

    const badTaxRisk = zVyLyDraftAckPayload.safeParse({
      source: 'vy_to_ly',
      draftType: 'tax_risk_audit_brief',
      legalEntityId: ENTITY_ID,
      dispatchKey: 'dispatch-key-tax-01',
      dispatchRequestHash: 'b'.repeat(64),
      month: '2026-10',
      asOfDate: '2026-10-31',
      currency: 'VND',
      hasData: true,
      score: 75,
      riskBand: 'needs_review',
      highCount: 1,
      mediumCount: 1,
      lowCount: 0,
      hardBlockers: 1,
      totalAmount: '1000000',
      itemCount: 0,
      items: [],
      taintedAiInput: false,
      requiresHumanApproval: true,
      outboundSendAllowed: true,
      ledgerPostAllowed: false,
    });
    expect(badTaxRisk.success).toBe(false);

    const validRecurring = zVyLyDraftAckPayload.safeParse({
      source: 'vy_to_ly',
      draftType: 'recurring_expense_draft_pack',
      legalEntityId: ENTITY_ID,
      dispatchKey: 'dispatch-key-rec-01',
      dispatchRequestHash: 'c'.repeat(64),
      month: '2026-10',
      asOfDate: '2026-10-31',
      currency: 'VND',
      totalAmount: '5000000',
      itemCount: 1,
      missingBillCount: 1,
      priceSpikeCount: 0,
      items: [
        {
          templateId: PARTY_A,
          expenseAccount: '6422',
          cashAccount: '1121',
          voucherType: 'bank_debit',
          voucherDate: '2026-10-05',
          expectedAmount: '5000000',
          postedAmount: '0',
          varianceAmount: '-5000000',
          varianceStatus: 'missing_bill',
          generationStatus: 'not_generated',
          currency: 'VND',
        },
      ],
      taintedAiInput: false,
      requiresHumanApproval: true,
      bankTransferAllowed: false,
      ledgerPostAllowed: false,
    });
    expect(validRecurring.success).toBe(true);

    const badRecurring = zVyLyDraftAckPayload.safeParse({
      source: 'vy_to_ly',
      draftType: 'recurring_expense_draft_pack',
      legalEntityId: ENTITY_ID,
      dispatchKey: 'dispatch-key-rec-01',
      dispatchRequestHash: 'c'.repeat(64),
      month: '2026-10',
      asOfDate: '2026-10-31',
      currency: 'VND',
      totalAmount: '5000000',
      itemCount: 1,
      missingBillCount: 1,
      priceSpikeCount: 0,
      items: [
        {
          templateId: PARTY_A,
          expenseAccount: '6422',
          cashAccount: '1121',
          voucherType: 'bank_debit',
          voucherDate: '2026-10-05',
          expectedAmount: '5000000',
          postedAmount: '0',
          varianceAmount: '-5000000',
          varianceStatus: 'missing_bill',
          generationStatus: 'not_generated',
          currency: 'VND',
        },
      ],
      taintedAiInput: false,
      requiresHumanApproval: true,
      bankTransferAllowed: true,
      ledgerPostAllowed: false,
    });
    expect(badRecurring.success).toBe(false);

    const validVatTie = zVyLyDraftAckPayload.safeParse({
      source: 'vy_to_ly',
      draftType: 'vat_tie_audit_brief',
      legalEntityId: ENTITY_ID,
      dispatchKey: 'dispatch-key-vat-01',
      dispatchRequestHash: 'd'.repeat(64),
      period: '2026-10',
      asOfDate: '2026-10-31',
      currency: 'VND',
      hasData: true,
      indicator22: '500000',
      indicator24: '1000000',
      indicator35: '2000000',
      inputTie: { working: '1000000', ledger: '1200000', difference: '200000' },
      outputTie: { working: '2000000', ledger: '2000000', difference: '0' },
      hasMismatch: true,
      inputInvoiceCount: 1,
      outputInvoiceCount: 1,
      flaggedCount: 1,
      lateSalesCount: 0,
      totalAmount: '200000',
      itemCount: 1,
      items: [
        {
          documentId: PARTY_A,
          direction: 'purchase',
          series: 'C26TAA',
          number: '000123',
          issueDate: '2026-10-15',
          vatAmount: '1000000',
          warnings: ['vat_mismatch'],
        },
      ],
      taintedAiInput: false,
      requiresHumanApproval: true,
      outboundSendAllowed: false,
      ledgerPostAllowed: false,
    });
    expect(validVatTie.success).toBe(true);

    const badVatTie = zVyLyDraftAckPayload.safeParse({
      source: 'vy_to_ly',
      draftType: 'vat_tie_audit_brief',
      legalEntityId: ENTITY_ID,
      dispatchKey: 'dispatch-key-vat-01',
      dispatchRequestHash: 'd'.repeat(64),
      period: '2026-10',
      asOfDate: '2026-10-31',
      currency: 'VND',
      hasData: true,
      indicator22: '0',
      indicator24: '0',
      indicator35: '0',
      inputTie: { working: '0', ledger: '0', difference: '0' },
      outputTie: { working: '0', ledger: '0', difference: '0' },
      hasMismatch: false,
      inputInvoiceCount: 0,
      outputInvoiceCount: 0,
      flaggedCount: 0,
      lateSalesCount: 0,
      totalAmount: '0',
      itemCount: 0,
      items: [],
      taintedAiInput: false,
      requiresHumanApproval: true,
      outboundSendAllowed: false,
      ledgerPostAllowed: true,
    });
    expect(badVatTie.success).toBe(false);

    const validBankTriage = zVyLyDraftAckPayload.safeParse({
      source: 'vy_to_ly',
      draftType: 'bank_unmatched_triage_pack',
      legalEntityId: ENTITY_ID,
      dispatchKey: 'dispatch-key-bnk-01',
      dispatchRequestHash: 'e'.repeat(64),
      bankAccount: '1121',
      asOfDate: '2026-10-31',
      currency: 'VND',
      totalAmount: '55000',
      itemCount: 1,
      totalOpenCount: 1,
      suggestedCount: 1,
      ambiguousCount: 0,
      items: [
        {
          bankLineId: PARTY_A,
          bankAccount: '1121',
          date: '2026-10-10',
          direction: 'out',
          amount: '55000',
          currency: 'VND',
          ambiguous: false,
          regime: 'tt133',
          suggestionSource: 'keyword',
          suggestedAccountCode: '6422',
          suggestedAccountName: 'Chi phí quản lý doanh nghiệp',
          confidenceTier: 'medium',
          confidenceScore: '0.75',
        },
      ],
      taintedAiInput: false,
      requiresHumanApproval: true,
      bankTransferAllowed: false,
      ledgerPostAllowed: false,
    });
    expect(validBankTriage.success).toBe(true);

    const badBankTriage = zVyLyDraftAckPayload.safeParse({
      source: 'vy_to_ly',
      draftType: 'bank_unmatched_triage_pack',
      legalEntityId: ENTITY_ID,
      dispatchKey: 'dispatch-key-bnk-01',
      dispatchRequestHash: 'e'.repeat(64),
      bankAccount: '1121',
      asOfDate: '2026-10-31',
      currency: 'VND',
      totalAmount: '55000',
      itemCount: 1,
      totalOpenCount: 1,
      suggestedCount: 1,
      ambiguousCount: 0,
      items: [
        {
          bankLineId: PARTY_A,
          bankAccount: '1121',
          date: '2026-10-10',
          direction: 'out',
          amount: '55000',
          currency: 'VND',
          ambiguous: false,
          regime: 'tt133',
          suggestionSource: 'keyword',
          suggestedAccountCode: '6422',
          suggestedAccountName: 'Chi phí quản lý doanh nghiệp',
          confidenceTier: 'medium',
          confidenceScore: '0.75',
        },
      ],
      taintedAiInput: false,
      requiresHumanApproval: true,
      bankTransferAllowed: true,
      ledgerPostAllowed: false,
    });
    expect(badBankTriage.success).toBe(false);

    const validBooksHealth = zVyLyDraftAckPayload.safeParse({
      source: 'vy_to_ly',
      draftType: 'books_health_and_unusual_entries_pack',
      legalEntityId: ENTITY_ID,
      dispatchKey: 'dispatch-key-bhl-01',
      dispatchRequestHash: 'f'.repeat(64),
      month: '2026-10',
      asOfDate: '2026-11-05',
      currency: 'VND',
      localizationPack: 'vn',
      hasData: true,
      score: 92,
      band: 'healthy',
      priorityHintCode: 'negative_cash_days',
      priorityHintText: 'Cần kiểm tra các ngày quỹ tiền mặt âm.',
      receivedPendingReview: 0,
      overdueCount: 0,
      checks: [
        {
          key: 'negative_cash_days',
          count: 1,
          severity: 'warning',
          weightDeducted: 2,
          maxWeight: 8,
          recoverablePoints: 2,
        },
      ],
      unusualMoreHits: 0,
      unusualReviewedCount: 0,
      totalAmount: '6500000',
      itemCount: 1,
      items: [
        {
          rule: 'off_day',
          entryId: PARTY_A,
          entryDate: '2026-10-17',
          sourceKind: 'cash_bank',
          amount: '6500000',
          accountCode: null,
          accountName: null,
          groupAmount: null,
          usual: null,
          historyCount: null,
          ratio: null,
          direction: null,
          basis: null,
          day: 'weekend',
          control: null,
          otherEntryId: null,
          otherEntryDate: null,
        },
      ],
      taintedAiInput: false,
      requiresHumanApproval: true,
      outboundSendAllowed: false,
      ledgerPostAllowed: false,
      autoReviewMarkAllowed: false,
    });
    expect(validBooksHealth.success).toBe(true);

    const badBooksHealthAutoReview = zVyLyDraftAckPayload.safeParse({
      source: 'vy_to_ly',
      draftType: 'books_health_and_unusual_entries_pack',
      legalEntityId: ENTITY_ID,
      dispatchKey: 'dispatch-key-bhl-01',
      dispatchRequestHash: 'f'.repeat(64),
      month: '2026-10',
      asOfDate: '2026-11-05',
      currency: 'VND',
      localizationPack: 'vn',
      hasData: true,
      score: 92,
      band: 'healthy',
      priorityHintCode: 'healthy',
      priorityHintText: 'Mọi chỉ số đều tốt.',
      receivedPendingReview: 0,
      overdueCount: 0,
      checks: [],
      unusualMoreHits: 0,
      unusualReviewedCount: 0,
      totalAmount: '0',
      itemCount: 0,
      items: [],
      taintedAiInput: false,
      requiresHumanApproval: true,
      outboundSendAllowed: false,
      ledgerPostAllowed: false,
      autoReviewMarkAllowed: true,
    });
    expect(badBooksHealthAutoReview.success).toBe(false);

    const validBadDebtCash = zVyLyDraftAckPayload.safeParse({
      source: 'vy_to_ly',
      draftType: 'bad_debt_and_cash_forecast_pack',
      legalEntityId: ENTITY_ID,
      dispatchKey: 'dispatch-key-bdc-01',
      dispatchRequestHash: '1'.repeat(64),
      asOfDate: '2026-11-30',
      currency: 'USD',
      regime: 'us_gaap',
      badDebt: {
        expenseAccount: '6200',
        provisionAccount: '1110',
        ruleSource: 'Ludy aging reference (US GAAP ASC 326)',
        ruleExpired: false,
        overdueTotal: '1000.50',
        undatedReceivables: '0',
        requiredProvision: '300.15',
        bookedProvision: '500.25',
        provisionDifference: '-200.10',
        provisionKind: 'release',
        truncated: false,
        buckets: [
          {
            band: 'months_6_to_12',
            invoiceCount: 2,
            amountDue: '1000.50',
            referencePercent: '30',
            requiredProvision: '300.15',
          },
        ],
      },
      cashForecast: {
        openingCash: '100.00',
        day30Balance: '-250.50',
        day60Balance: '-250.50',
        day90Balance: '-250.50',
        lowDate: '2026-12-10',
        lowBalance: '-250.50',
        shortfallAmount: '250.50',
        overdueReceiptsNotCounted: '1000.50',
        unlinkedReceivablesNotCounted: '0',
        includeTaxEstimates: true,
        hasDipAlert: true,
        truncated: false,
        shortfallWeeks: [
          {
            week: 2,
            startDate: '2026-12-07',
            endDate: '2026-12-13',
            minBalance: '-250.50',
            minDate: '2026-12-10',
            shortfall: '250.50',
          },
        ],
      },
      reviewBrief: 'US GAAP (1110/6200) brief',
      totalAmount: '450.60',
      itemCount: 2,
      taintedAiInput: false,
      requiresHumanApproval: true,
      outboundSendAllowed: false,
      ledgerPostAllowed: false,
      bankTransferAllowed: false,
    });
    expect(validBadDebtCash.success).toBe(true);

    const badBadDebtCashTransfer = zVyLyDraftAckPayload.safeParse({
      source: 'vy_to_ly',
      draftType: 'bad_debt_and_cash_forecast_pack',
      legalEntityId: ENTITY_ID,
      dispatchKey: 'dispatch-key-bdc-01',
      dispatchRequestHash: '1'.repeat(64),
      asOfDate: '2026-11-30',
      currency: 'VND',
      regime: 'tt133',
      badDebt: {
        expenseAccount: '642',
        provisionAccount: '2293',
        ruleSource: 'TT48/2019/TT-BTC',
        ruleExpired: false,
        overdueTotal: '0',
        undatedReceivables: '0',
        requiredProvision: '0',
        bookedProvision: '0',
        provisionDifference: '0',
        provisionKind: 'none',
        truncated: false,
        buckets: [],
      },
      cashForecast: {
        openingCash: '0',
        day30Balance: '0',
        day60Balance: '0',
        day90Balance: '0',
        lowDate: '2026-11-30',
        lowBalance: '0',
        shortfallAmount: '0',
        overdueReceiptsNotCounted: '0',
        unlinkedReceivablesNotCounted: '0',
        includeTaxEstimates: true,
        hasDipAlert: false,
        truncated: false,
        shortfallWeeks: [],
      },
      reviewBrief: null,
      totalAmount: '0',
      itemCount: 0,
      taintedAiInput: false,
      requiresHumanApproval: true,
      outboundSendAllowed: false,
      ledgerPostAllowed: false,
      bankTransferAllowed: true,
    });
    expect(badBadDebtCashTransfer.success).toBe(false);

    const validCitExpense = zVyLyDraftAckPayload.safeParse({
      source: 'vy_to_ly',
      draftType: 'cit_evidence_and_expense_variance_pack',
      legalEntityId: ENTITY_ID,
      dispatchKey: 'dispatch-key-cit-01',
      dispatchRequestHash: '2'.repeat(64),
      period: '2026-Q3',
      asOfDate: '2026-11-30',
      currency: 'VND',
      regime: 'tt133',
      citEvidence: {
        monthsCovered: ['2026-07', '2026-08', '2026-09'],
        scannedDocumentCount: 12,
        flaggedInvoiceCount: 3,
        completeInvoiceCount: 1,
        pendingReviewInvoiceCount: 0,
        waitingClientInvoiceCount: 0,
        incompleteInvoiceCount: 2,
        totalRequiredItems: 5,
        uploadedItemCount: 2,
        receivedPendingReviewItemCount: 0,
        waitingClientItemCount: 0,
        missingItemCount: 3,
        totalCitExposure: '5000000',
        citRate: '0.2',
        sourceTruncated: false,
        categories: [{ category: 'non_cash_over_threshold', invoiceCount: 2 }],
      },
      expenseVariance: {
        month: '2026-09',
        previousMonth: '2026-08',
        thresholdAmount: '5000000',
        thresholdPercent: '30',
        missingPrevious: false,
        missingAverage: true,
        moreFlagged: 0,
        lines: [
          {
            accountCode: '6422',
            accountName: 'Chi phí quản lý doanh nghiệp',
            amount: '30000000',
            basisAmount: '10000000',
            changeAmount: '20000000',
            percent: '200.0',
            direction: 'up',
            against: 'previous',
            isNew: false,
            vouchers: 2,
          },
        ],
      },
      reviewBrief: 'TT133 (2026-Q3): aggregate CIT evidence and variance brief',
      totalAmount: '25000000',
      itemCount: 4,
      taintedAiInput: false,
      requiresHumanApproval: true,
      outboundSendAllowed: false,
      ledgerPostAllowed: false,
      bankTransferAllowed: false,
    });
    expect(validCitExpense.success).toBe(true);

    const badCitExpense = zVyLyDraftAckPayload.safeParse({
      source: 'vy_to_ly',
      draftType: 'cit_evidence_and_expense_variance_pack',
      legalEntityId: ENTITY_ID,
      dispatchKey: 'dispatch-key-cit-01',
      dispatchRequestHash: '2'.repeat(64),
      period: '2000-01',
      asOfDate: '2000-02-01',
      currency: 'VND',
      regime: 'tt133',
      citEvidence: {
        monthsCovered: ['2000-01'],
        scannedDocumentCount: 0,
        flaggedInvoiceCount: 0,
        completeInvoiceCount: 0,
        pendingReviewInvoiceCount: 0,
        waitingClientInvoiceCount: 0,
        incompleteInvoiceCount: 0,
        totalRequiredItems: 0,
        uploadedItemCount: 0,
        receivedPendingReviewItemCount: 0,
        waitingClientItemCount: 0,
        missingItemCount: 0,
        totalCitExposure: '0',
        citRate: '0.2',
        sourceTruncated: false,
        categories: [],
      },
      expenseVariance: {
        month: '2000-01',
        previousMonth: '1999-12',
        thresholdAmount: '5000000',
        thresholdPercent: '30',
        missingPrevious: true,
        missingAverage: true,
        moreFlagged: 0,
        lines: [],
      },
      reviewBrief: null,
      totalAmount: '0',
      itemCount: 0,
      taintedAiInput: false,
      requiresHumanApproval: true,
      outboundSendAllowed: true,
      ledgerPostAllowed: false,
      bankTransferAllowed: false,
    });
    expect(badCitExpense.success).toBe(false);

    // 2000-01 with previousMonth 1999-12 must parse cleanly when side-effect flags are false.
    const validJan2000 = zVyLyDraftAckPayload.safeParse({
      source: 'vy_to_ly',
      draftType: 'cit_evidence_and_expense_variance_pack',
      legalEntityId: ENTITY_ID,
      dispatchKey: 'dispatch-key-cit-2k',
      dispatchRequestHash: '2'.repeat(64),
      period: '2000-01',
      asOfDate: '2000-02-01',
      currency: 'VND',
      regime: 'tt133',
      citEvidence: {
        monthsCovered: ['2000-01'],
        scannedDocumentCount: 0,
        flaggedInvoiceCount: 0,
        completeInvoiceCount: 0,
        pendingReviewInvoiceCount: 0,
        waitingClientInvoiceCount: 0,
        incompleteInvoiceCount: 0,
        totalRequiredItems: 0,
        uploadedItemCount: 0,
        receivedPendingReviewItemCount: 0,
        waitingClientItemCount: 0,
        missingItemCount: 0,
        totalCitExposure: '0',
        citRate: '0.2',
        sourceTruncated: false,
        categories: [],
      },
      expenseVariance: {
        month: '2000-01',
        previousMonth: '1999-12',
        thresholdAmount: '5000000',
        thresholdPercent: '30',
        missingPrevious: true,
        missingAverage: true,
        moreFlagged: 0,
        lines: [],
      },
      reviewBrief: null,
      totalAmount: '0',
      itemCount: 0,
      taintedAiInput: false,
      requiresHumanApproval: true,
      outboundSendAllowed: false,
      ledgerPostAllowed: false,
      bankTransferAllowed: false,
    });
    expect(validJan2000.success).toBe(true);
  });

  it('computes deterministic order-independent request hashes and detects payload changes', () => {
    const a = zVyLyDispatchInput.parse({
      kind: 'ar_reminder_drafts',
      stage: 'overdue',
      candidates: [
        { partyId: PARTY_B, expectedTotal: '200000' },
        { partyId: PARTY_A, expectedTotal: '100000' },
      ],
      idempotencyKey: 'dispatch-key-hash-1',
    });
    const b = zVyLyDispatchInput.parse({
      kind: 'ar_reminder_drafts',
      stage: 'overdue',
      candidates: [
        { partyId: PARTY_A, expectedTotal: '100000' },
        { partyId: PARTY_B, expectedTotal: '200000' },
      ],
      idempotencyKey: 'dispatch-key-hash-1',
    });
    const c = zVyLyDispatchInput.parse({
      kind: 'ar_reminder_drafts',
      stage: 'overdue',
      candidates: [
        { partyId: PARTY_A, expectedTotal: '100000' },
        { partyId: PARTY_B, expectedTotal: '250000' },
      ],
      idempotencyKey: 'dispatch-key-hash-1',
    });

    expect(computeVyLyDispatchRequestHash(ENTITY_ID, a)).toBe(
      computeVyLyDispatchRequestHash(ENTITY_ID, b),
    );
    expect(computeVyLyDispatchRequestHash(ENTITY_ID, a)).not.toBe(
      computeVyLyDispatchRequestHash(ENTITY_ID, c),
    );

    const taxVi = zVyLyDispatchInput.parse({
      kind: 'tax_risk_audit_brief',
      month: '2026-10',
      lang: 'vi',
      idempotencyKey: 'dispatch-tax-hash-01',
    });
    const taxEn = zVyLyDispatchInput.parse({
      kind: 'tax_risk_audit_brief',
      month: '2026-10',
      lang: 'en',
      idempotencyKey: 'dispatch-tax-hash-01',
    });
    expect(computeVyLyDispatchRequestHash(ENTITY_ID, taxVi)).not.toBe(
      computeVyLyDispatchRequestHash(ENTITY_ID, taxEn),
    );

    const rec10 = zVyLyDispatchInput.parse({
      kind: 'recurring_expense_draft_pack',
      month: '2026-10',
      maxTemplates: 10,
      idempotencyKey: 'dispatch-rec-hash-01',
    });
    const rec20 = zVyLyDispatchInput.parse({
      kind: 'recurring_expense_draft_pack',
      month: '2026-10',
      maxTemplates: 20,
      idempotencyKey: 'dispatch-rec-hash-01',
    });
    expect(computeVyLyDispatchRequestHash(ENTITY_ID, rec10)).not.toBe(
      computeVyLyDispatchRequestHash(ENTITY_ID, rec20),
    );

    const vatM = zVyLyDispatchInput.parse({
      kind: 'vat_tie_audit_brief',
      period: '2026-10',
      lang: 'vi',
      idempotencyKey: 'dispatch-vat-hash-01',
    });
    const vatQ = zVyLyDispatchInput.parse({
      kind: 'vat_tie_audit_brief',
      period: '2026-Q4',
      lang: 'vi',
      idempotencyKey: 'dispatch-vat-hash-01',
    });
    expect(computeVyLyDispatchRequestHash(ENTITY_ID, vatM)).not.toBe(
      computeVyLyDispatchRequestHash(ENTITY_ID, vatQ),
    );

    const bnk10 = zVyLyDispatchInput.parse({
      kind: 'bank_unmatched_triage_pack',
      bankAccount: '1121',
      maxLines: 10,
      idempotencyKey: 'dispatch-bnk-hash-01',
    });
    const bnk25 = zVyLyDispatchInput.parse({
      kind: 'bank_unmatched_triage_pack',
      bankAccount: '1121',
      maxLines: 25,
      idempotencyKey: 'dispatch-bnk-hash-01',
    });
    expect(computeVyLyDispatchRequestHash(ENTITY_ID, bnk10)).not.toBe(
      computeVyLyDispatchRequestHash(ENTITY_ID, bnk25),
    );

    const bhlVi = zVyLyDispatchInput.parse({
      kind: 'books_health_and_unusual_entries_pack',
      month: '2026-10',
      lang: 'vi',
      idempotencyKey: 'dispatch-bhl-hash-01',
    });
    const bhlEn = zVyLyDispatchInput.parse({
      kind: 'books_health_and_unusual_entries_pack',
      month: '2026-10',
      lang: 'en',
      idempotencyKey: 'dispatch-bhl-hash-01',
    });
    const bhlSep = zVyLyDispatchInput.parse({
      kind: 'books_health_and_unusual_entries_pack',
      month: '2026-09',
      lang: 'vi',
      idempotencyKey: 'dispatch-bhl-hash-01',
    });
    expect(computeVyLyDispatchRequestHash(ENTITY_ID, bhlVi)).not.toBe(
      computeVyLyDispatchRequestHash(ENTITY_ID, bhlEn),
    );
    expect(computeVyLyDispatchRequestHash(ENTITY_ID, bhlVi)).not.toBe(
      computeVyLyDispatchRequestHash(ENTITY_ID, bhlSep),
    );

    const bdcA = zVyLyDispatchInput.parse({
      kind: 'bad_debt_and_cash_forecast_pack',
      asOfDate: '2026-11-30',
      includeTaxEstimates: true,
      lang: 'vi',
      idempotencyKey: 'dispatch-bdc-hash-01',
    });
    const bdcB = zVyLyDispatchInput.parse({
      kind: 'bad_debt_and_cash_forecast_pack',
      asOfDate: '2026-11-30',
      includeTaxEstimates: false,
      lang: 'vi',
      idempotencyKey: 'dispatch-bdc-hash-01',
    });
    const bdcC = zVyLyDispatchInput.parse({
      kind: 'bad_debt_and_cash_forecast_pack',
      asOfDate: '2026-12-15',
      includeTaxEstimates: true,
      lang: 'vi',
      idempotencyKey: 'dispatch-bdc-hash-01',
    });
    const bdcEn = zVyLyDispatchInput.parse({
      kind: 'bad_debt_and_cash_forecast_pack',
      asOfDate: '2026-11-30',
      includeTaxEstimates: true,
      lang: 'en',
      idempotencyKey: 'dispatch-bdc-hash-01',
    });
    expect(computeVyLyDispatchRequestHash(ENTITY_ID, bdcA)).not.toBe(
      computeVyLyDispatchRequestHash(ENTITY_ID, bdcB),
    );
    expect(computeVyLyDispatchRequestHash(ENTITY_ID, bdcA)).not.toBe(
      computeVyLyDispatchRequestHash(ENTITY_ID, bdcC),
    );
    expect(computeVyLyDispatchRequestHash(ENTITY_ID, bdcA)).not.toBe(
      computeVyLyDispatchRequestHash(ENTITY_ID, bdcEn),
    );
    expect(
      zVyLyDispatchInput.safeParse({
        kind: 'bad_debt_and_cash_forecast_pack',
        asOfDate: '1999-12-31',
        idempotencyKey: 'dispatch-bdc-hash-02',
      }).success,
    ).toBe(false);

    const citVi = zVyLyDispatchInput.parse({
      kind: 'cit_evidence_and_expense_variance_pack',
      period: '2026-10',
      lang: 'vi',
      idempotencyKey: 'dispatch-cit-hash-01',
    });
    const citEn = zVyLyDispatchInput.parse({
      kind: 'cit_evidence_and_expense_variance_pack',
      period: '2026-10',
      lang: 'en',
      idempotencyKey: 'dispatch-cit-hash-01',
    });
    const citQ3 = zVyLyDispatchInput.parse({
      kind: 'cit_evidence_and_expense_variance_pack',
      period: '2026-Q3',
      lang: 'vi',
      idempotencyKey: 'dispatch-cit-hash-01',
    });
    expect(computeVyLyDispatchRequestHash(ENTITY_ID, citVi)).not.toBe(
      computeVyLyDispatchRequestHash(ENTITY_ID, citEn),
    );
    expect(computeVyLyDispatchRequestHash(ENTITY_ID, citVi)).not.toBe(
      computeVyLyDispatchRequestHash(ENTITY_ID, citQ3),
    );
    expect(
      zVyLyDispatchInput.safeParse({
        kind: 'cit_evidence_and_expense_variance_pack',
        period: '2100-01',
        idempotencyKey: 'dispatch-cit-hash-02',
      }).success,
    ).toBe(false);

    const wcVi = zVyLyDispatchInput.parse({
      kind: 'working_capital_and_inventory_health_pack',
      period: '2026-Q3',
      idempotencyKey: 'dispatch-wc-hash-01',
    });
    const wcEn = zVyLyDispatchInput.parse({
      kind: 'working_capital_and_inventory_health_pack',
      period: '2026-Q3',
      lang: 'en',
      idempotencyKey: 'dispatch-wc-hash-01',
    });
    const wcMonth = zVyLyDispatchInput.parse({
      kind: 'working_capital_and_inventory_health_pack',
      period: '2026-09',
      idempotencyKey: 'dispatch-wc-hash-01',
    });
    expect(computeVyLyDispatchRequestHash(ENTITY_ID, wcVi)).not.toBe(
      computeVyLyDispatchRequestHash(ENTITY_ID, wcEn),
    );
    expect(computeVyLyDispatchRequestHash(ENTITY_ID, wcVi)).not.toBe(
      computeVyLyDispatchRequestHash(ENTITY_ID, wcMonth),
    );
    expect(
      zVyLyDispatchInput.safeParse({
        kind: 'working_capital_and_inventory_health_pack',
        period: '2026',
        idempotencyKey: 'dispatch-wc-year-01',
      }).success,
    ).toBe(true);
    expect(
      zVyLyDispatchInput.safeParse({
        kind: 'working_capital_and_inventory_health_pack',
        period: '2100-01',
        idempotencyKey: 'dispatch-wc-bad-01',
      }).success,
    ).toBe(false);
    expect(
      zVyLyDispatchInput.safeParse({
        kind: 'working_capital_and_inventory_health_pack',
        period: '2026-Q3',
        autoPost: true,
        idempotencyKey: 'dispatch-wc-bad-02',
      }).success,
    ).toBe(false);

    const tfVi = zVyLyDispatchInput.parse({
      kind: 'tax_filing_and_purchase_reconcile_pack',
      period: '2026-Q3',
      idempotencyKey: 'dispatch-tf-hash-01',
    });
    const tfEn = zVyLyDispatchInput.parse({
      kind: 'tax_filing_and_purchase_reconcile_pack',
      period: '2026-Q3',
      lang: 'en',
      idempotencyKey: 'dispatch-tf-hash-01',
    });
    const tfMonth = zVyLyDispatchInput.parse({
      kind: 'tax_filing_and_purchase_reconcile_pack',
      period: '2026-09',
      idempotencyKey: 'dispatch-tf-hash-01',
    });
    expect(computeVyLyDispatchRequestHash(ENTITY_ID, tfVi)).not.toBe(
      computeVyLyDispatchRequestHash(ENTITY_ID, tfEn),
    );
    expect(computeVyLyDispatchRequestHash(ENTITY_ID, tfVi)).not.toBe(
      computeVyLyDispatchRequestHash(ENTITY_ID, tfMonth),
    );
    expect(
      zVyLyDispatchInput.safeParse({
        kind: 'tax_filing_and_purchase_reconcile_pack',
        period: '2026',
        idempotencyKey: 'dispatch-tf-bad-01',
      }).success,
    ).toBe(false);
    expect(
      zVyLyDispatchInput.safeParse({
        kind: 'tax_filing_and_purchase_reconcile_pack',
        period: '2026-Q3',
        autoFile: true,
        idempotencyKey: 'dispatch-tf-bad-02',
      }).success,
    ).toBe(false);
    expect(
      zVyLyDraftAckPayload.safeParse({
        source: 'vy_to_ly',
        draftType: 'tax_filing_and_purchase_reconcile_pack',
        legalEntityId: ENTITY_ID,
        dispatchKey: 'dispatch-tf-hash-01',
        dispatchRequestHash: 'a'.repeat(64),
        period: '2026-Q3',
        citQuarter: '2026-Q3',
        asOfDate: '2026-09-30',
        currency: 'VND',
        localizationPack: 'vn',
        regime: 'tt133',
        vnTaxScanSkipped: false,
        missingInvoices: {
          skippedReason: null,
          periodsScanned: 4,
          periodsSkippedTooLarge: 0,
          listDoneCount: 2,
          missingCount: 1,
          missingTotal: '1100000',
          missingTotalUnknownCount: 0,
        },
        citEstimate: {
          skippedReason: null,
          quarterEnded: true,
          profitYtd: '50000000',
          profitQuarter: '50000000',
          ratePercent: '20',
          estimateYtd: '10000000',
          estimateQuarter: '-500000',
          booked3334YearCredit: '2000000',
          booked3334Balance: '2000000',
          priorYearTrueUps: '0',
          toBook: '8000000',
        },
        fct: {
          skippedReason: null,
          draftCount: 1,
          postedCount: 0,
          voidedCount: 0,
          assessedTaxTotal: '500000',
          assessedCitTotal: '250000',
          assessedVatTotal: '250000',
          unassessedCandidateCount: 1,
          unassessedCandidateTotal: '10000000',
          filingStatus: 'not_filed',
        },
        receipts: {
          storedKindCount: 1,
          totalKindCount: 7,
          statuses: [
            { returnKind: 'vat_01_gtgt', basisPeriod: '2026-Q3', status: 'receipt_stored', receiptCount: 1, latestSubmittedOn: '2026-10-20' },
            { returnKind: 'vat_01_cnkd', basisPeriod: '2026-Q3', status: 'not_filed', receiptCount: 0, latestSubmittedOn: null },
            { returnKind: 'pit_05_kk', basisPeriod: '2026-Q3', status: 'not_filed', receiptCount: 0, latestSubmittedOn: null },
            { returnKind: 'pit_05_qtt', basisPeriod: '2026', status: 'not_filed', receiptCount: 0, latestSubmittedOn: null },
            { returnKind: 'cit_03_tndn', basisPeriod: '2026', status: 'not_filed', receiptCount: 0, latestSubmittedOn: null },
            { returnKind: 'fs_annual', basisPeriod: '2026', status: 'not_filed', receiptCount: 0, latestSubmittedOn: null },
            { returnKind: 'fct_01_ntnn', basisPeriod: '2026-Q3', status: 'not_filed', receiptCount: 0, latestSubmittedOn: null },
          ],
        },
        reviewBrief: null,
        totalAmount: '19600000',
        itemCount: 4,
        taintedAiInput: false,
        requiresHumanApproval: true,
        outboundSendAllowed: false,
        ledgerPostAllowed: false,
        bankTransferAllowed: false,
        autoFilingAllowed: false,
      }).success,
    ).toBe(true);
  });

  it('sanitizes draft notes by stripping HTML, stealth controls, and em dashes', () => {
    expect(sanitizeDraftNote('  <b>Check</b>\u200B  overdue \u2014 today\n')).toBe(
      'Check overdue - today',
    );
    expect(sanitizeDraftNote('   ')).toBeNull();
  });

  it('blocks executeVyLyReadTool fail-closed when Ly is unhired or disabled', async () => {
    const queryUnhired = vi.fn(async (name: string) => {
      if (name === VY_LY_READINESS_QUERY) {
        return {
          coworkerKey: 'finance',
          readiness: 'unhired',
          appEnabled: true,
          billingEntitled: false,
          killSwitched: false,
          actionHintVi: 'Ly chua duoc thue',
          actionHintEn: 'Ly is not hired',
          readTools: [],
        };
      }
      throw new Error(`unexpected query ${name}`);
    });
    await expect(
      executeVyLyReadTool(
        { query: queryUnhired } as unknown as LyFinanceQueryRunner,
        'ly_finance_overview',
        { range: 'last_30_days' },
        { actor: USER_ACTOR, orgId: ORG_ID },
      ),
    ).rejects.toMatchObject({ code: 'LY_NOT_HIRED', status: 403 });
    expect(queryUnhired).toHaveBeenCalledTimes(1);

    const queryDisabled = vi.fn(async (name: string) => {
      if (name === VY_LY_READINESS_QUERY) {
        return {
          coworkerKey: 'finance',
          readiness: 'disabled',
          appEnabled: false,
          billingEntitled: true,
          killSwitched: false,
          actionHintVi: 'Ly dang tam tat',
          actionHintEn: 'Ly is disabled',
          readTools: [],
        };
      }
      throw new Error(`unexpected query ${name}`);
    });
    await expect(
      executeVyLyReadTool(
        { query: queryDisabled } as unknown as LyFinanceQueryRunner,
        'ly_month_close',
        { month: '2026-10' },
        { actor: USER_ACTOR, orgId: ORG_ID },
      ),
    ).rejects.toMatchObject({ code: 'LY_DISABLED', status: 403 });
    expect(queryDisabled).toHaveBeenCalledTimes(1);
  });

  it('allows strictly read-only LY_FINANCE_TOOLS through executeVyLyReadTool when Ly is active', async () => {
    const query = vi.fn(async (name: string) => {
      if (name === VY_LY_READINESS_QUERY) {
        return {
          coworkerKey: 'finance',
          readiness: 'active',
          appEnabled: true,
          billingEntitled: true,
          killSwitched: false,
          actionHintVi: 'ok',
          actionHintEn: 'ok',
          readTools: [...LY_OPS_TOOL_NAMES],
        };
      }
      if (name === 'finance.month_close') {
        return { month: '2026-10', locked: false, items: [] };
      }
      throw new Error(`unexpected query ${name}`);
    });

    const result = await executeVyLyReadTool(
      { query } as unknown as LyFinanceQueryRunner,
      'ly_month_close',
      { month: '2026-10' },
      { actor: USER_ACTOR, orgId: ORG_ID, legalEntityId: ENTITY_ID },
    );
    expect(result.traceChip.tool).toBe('ly_month_close');
    expect(result.traceChip.status).toBe('done');

    await expect(
      executeVyLyReadTool(
        { query } as unknown as LyFinanceQueryRunner,
        'finance.supplier_payment.record',
        {},
        { actor: USER_ACTOR, orgId: ORG_ID },
      ),
    ).rejects.toMatchObject({ code: 'LY_TOOL_NOT_ALLOWED', status: 400 });
  });

  it('Wave 47-6: cites varianceMonth explicitly on quarterly CIT proposal titles and activity logs (#14276)', () => {
    const quarterlyTitle = formatCitExpenseProposalTitle({
      period: '2026-Q3',
      varianceMonth: '2026-09',
      flaggedInvoiceCount: 4,
      totalCitExposure: '12500000',
      currency: 'VND',
      varianceLineCount: 2,
    });
    expect(quarterlyTitle).toContain('kỳ 2026-Q3');
    expect(quarterlyTitle).toContain('biến động chi phí tháng 2026-09');
    expect(quarterlyTitle.length).toBeLessThanOrEqual(300);

    const monthlyTitle = formatCitExpenseProposalTitle({
      period: '2026-10',
      varianceMonth: '2026-10',
      flaggedInvoiceCount: 1,
      totalCitExposure: '500000',
      currency: 'VND',
      varianceLineCount: 1,
    });
    expect(monthlyTitle).toContain('biến động chi phí kỳ 2026-10');
    expect(monthlyTitle).not.toContain('tháng 2026-10');

    expect(formatCitExpenseActivityMessage('2026-Q3', '2026-09')).toContain('kỳ 2026-Q3');
    expect(formatCitExpenseActivityMessage('2026-Q3', '2026-09')).toContain('tháng 2026-09');
    expect(formatCitExpenseActivityMessage('2026-10', '2026-10')).toContain('kỳ 2026-10');
  });

  it('Wave 49-2: validates close_intelligence_and_cap_guard_pack input, request hash, and zero-side-effect payload (#14335)', () => {
    const parsedInput = zVyLyDispatchInput.parse({
      kind: 'close_intelligence_and_cap_guard_pack',
      month: '2026-11',
      lookbackMonths: 3,
      legalEntityId: ENTITY_ID,
      lang: 'vi',
      idempotencyKey: 'ci-pack-0001',
    });
    expect(parsedInput.kind).toBe('close_intelligence_and_cap_guard_pack');

    // Rejects invalid lookbackMonths and quarter-only period.
    expect(
      zVyLyDispatchInput.safeParse({
        kind: 'close_intelligence_and_cap_guard_pack',
        month: '2026-11',
        lookbackMonths: 9,
        idempotencyKey: 'ci-pack-0002',
      }).success,
    ).toBe(false);
    expect(
      zVyLyDispatchInput.safeParse({
        kind: 'close_intelligence_and_cap_guard_pack',
        month: '2026-Q4',
        idempotencyKey: 'ci-pack-0003',
      }).success,
    ).toBe(false);

    // Default lookbackMonths (6) hashes identically to explicit 6.
    const hDefault = computeVyLyDispatchRequestHash(ENTITY_ID, {
      kind: 'close_intelligence_and_cap_guard_pack',
      month: '2026-11',
      idempotencyKey: 'ci-pack-0004',
    });
    const hSix = computeVyLyDispatchRequestHash(ENTITY_ID, {
      kind: 'close_intelligence_and_cap_guard_pack',
      month: '2026-11',
      lookbackMonths: 6,
      lang: 'vi',
      idempotencyKey: 'ci-pack-0004',
    });
    const hThree = computeVyLyDispatchRequestHash(ENTITY_ID, {
      kind: 'close_intelligence_and_cap_guard_pack',
      month: '2026-11',
      lookbackMonths: 3,
      lang: 'vi',
      idempotencyKey: 'ci-pack-0004',
    });
    expect(hDefault).toBe(hSix);
    expect(hSix).not.toBe(hThree);

    const basePayload = {
      source: 'vy_to_ly' as const,
      draftType: 'close_intelligence_and_cap_guard_pack' as const,
      legalEntityId: ENTITY_ID,
      dispatchKey: 'ci-pack-0001',
      dispatchRequestHash: hSix,
      month: '2026-11',
      asOfDate: '2026-11-30',
      currency: 'VND',
      localizationPack: 'vn' as const,
      regime: 'tt99' as const,
      varianceMemo: {
        status: 'ok' as const,
        hasData: true,
        skippedReason: null,
        materialCount: 1,
        moderateCount: 0,
        alignedCount: 2,
        zeroBaselineCount: 0,
        missingSourceCount: 1,
        totalCount: 4,
        maxAbsDeltaAmount: '12000000',
        flaggedItems: [
          {
            lineKey: 'vat_output' as const,
            category: 'vat_output' as const,
            materiality: 'material' as const,
            sourceStatus: 'compared' as const,
            taxOrBaselineAmount: '10000000',
            glOrCurrentAmount: '22000000',
            deltaAmount: '12000000',
            deltaPct: '120',
          },
        ],
      },
      cashflowTaxTrends: {
        status: 'ok' as const,
        hasData: true,
        lookbackMonths: 6 as const,
        windowStartPeriod: '2026-06',
        windowEndPeriod: '2026-11',
        periodsInWindow: 6,
        periodsWithData: 2,
        highCount: 1,
        mediumCount: 0,
        lowCount: 1,
        totalAlertCount: 2,
        maxNegativeNetStreak: 2,
        currentNegativeNetStreak: 1,
        latestEndingCash: '50000000',
        totalNetCashflow: '-15000000',
        totalVatPayable: '10000000',
        latestDsoDays: '45.2',
        latestDpoDays: '30.5',
        alertCodes: ['NEGATIVE_ENDING_CASH' as const],
      },
      closeSummary: {
        dataCompleteness: 'partial' as const,
        skippedReason: null,
        revenueTotal: '100000000',
        otherIncomeTotal: '0',
        cogsOrExpenseTotal: '60000000',
        interimProfitLoss: '40000000',
        vatPayable: '5000000',
        vatCreditCarriedForward: '0',
        pitPayable: '0',
        citPayable: '8000000',
        fctPayable: '0',
        totalTaxPayable: '13000000',
        periodLocked: false,
        riskBand: 'needs_review' as const,
        hardBlockers: 0,
        highCount: 0,
        mediumCount: 1,
        filingStatus: 'not_filed' as const,
        missingSourceCount: 1,
        internalWarningCount: 1,
        draftSha256: 'a'.repeat(64),
      },
      capitalizationGuard: {
        totalCandidates: 1,
        tscdCount: 1,
        prepaidCount: 0,
        totalAtRisk: '45000000',
        tscdExposure: '45000000',
        prepaidExposure: '0',
        tscdThreshold: '30000000',
        prepaidMinThreshold: '10000000',
        truncated: false,
      },
      tbRollForward: {
        trackedAccountCount: 7,
        completeCount: 0,
        carriedForwardCount: 0,
        needsEvidenceCount: 1,
        needsNewEvidenceCount: 0,
        partialSettlementCheckCount: 0,
        settledCount: 0,
        noBalanceCount: 6,
        attentionRequiredCount: 1,
        totalEvidenceCount: 0,
        anyTruncated: false,
        attentionAccounts: [
          {
            accountCode: '131' as const,
            displayAccountCode: '131',
            folderStatus: 'needs_evidence' as const,
            balanceChange: 'new_balance' as const,
            currentClosingNet: '100000000',
            deltaNet: '100000000',
          },
        ],
      },
      stockClose1381: {
        balance1381: '2500000',
        applies: true,
      },
      reviewBrief: 'Period 2026-11 summary',
      totalAmount: '59500000',
      itemCount: 5,
      taintedAiInput: false,
      requiresHumanApproval: true as const,
      outboundSendAllowed: false as const,
      ledgerPostAllowed: false as const,
      bankTransferAllowed: false as const,
      autoFilingAllowed: false as const,
    };
    expect(zVyLyDraftAckPayload.safeParse(basePayload).success).toBe(true);
    expect(zVyLyDraftAckPayload.safeParse({ ...basePayload, ledgerPostAllowed: true }).success).toBe(false);
    expect(zVyLyDraftAckPayload.safeParse({ ...basePayload, outboundSendAllowed: true }).success).toBe(false);
    expect(zVyLyDraftAckPayload.safeParse({ ...basePayload, autoFilingAllowed: true }).success).toBe(false);
  });

  it('Wave 51-4: validates reconciliation_requests_and_sync_health_pack input, request hash, and zero-side-effect payload (#14413)', () => {
    const parsedInput = zVyLyDispatchInput.parse({
      kind: 'reconciliation_requests_and_sync_health_pack',
      legalEntityId: ENTITY_ID,
      lang: 'vi',
      idempotencyKey: 'rs-pack-0001',
    });
    expect(parsedInput.kind).toBe('reconciliation_requests_and_sync_health_pack');

    // Rejects arbitrary past/future asOfDate on live snapshot pack (strictObject).
    expect(
      zVyLyDispatchInput.safeParse({
        kind: 'reconciliation_requests_and_sync_health_pack',
        asOfDate: '2026-11-30',
        idempotencyKey: 'rs-pack-past-date',
      }).success,
    ).toBe(false);

    const hDefault = computeVyLyDispatchRequestHash(ENTITY_ID, {
      kind: 'reconciliation_requests_and_sync_health_pack',
      idempotencyKey: 'rs-pack-hash-01',
    });
    const hExplicitVi = computeVyLyDispatchRequestHash(ENTITY_ID, {
      kind: 'reconciliation_requests_and_sync_health_pack',
      lang: 'vi',
      idempotencyKey: 'rs-pack-hash-01',
    });
    const hEn = computeVyLyDispatchRequestHash(ENTITY_ID, {
      kind: 'reconciliation_requests_and_sync_health_pack',
      lang: 'en',
      idempotencyKey: 'rs-pack-hash-01',
    });
    expect(hDefault).toBe(hExplicitVi);
    expect(hExplicitVi).not.toBe(hEn);

    const basePayload = {
      source: 'vy_to_ly' as const,
      draftType: 'reconciliation_requests_and_sync_health_pack' as const,
      legalEntityId: ENTITY_ID,
      dispatchKey: 'rs-pack-0001',
      dispatchRequestHash: hExplicitVi,
      asOfDate: '2026-12-31',
      currency: 'VND',
      localizationPack: 'vn' as const,
      regime: 'tt99' as const,
      balanceConfirmations: {
        totalCount: 3,
        draftCount: 0,
        sentCount: 1,
        viewedCount: 1,
        confirmedCount: 0,
        disputedCount: 1,
        cancelledCount: 0,
        triageNoneCount: 2,
        triagePendingCount: 1,
        triageCompletedCount: 0,
        triageFailedCount: 0,
        agedOver7dCount: 1,
      },
      documentRequests: {
        totalCount: 2,
        openCount: 1,
        overdueCount: 1,
        reminderDueCount: 1,
        completedCount: 1,
        cancelledCount: 0,
        totalItemCount: 3,
        pendingItemCount: 1,
        receivedPendingReviewCount: 1,
        matchedItemCount: 1,
        waivedItemCount: 0,
      },
      einvoiceNotices: {
        applies: true,
        totalCount: 2,
        pendingAnyCount: 1,
        buyerNoticeTodoCount: 1,
        formTodoCount: 1,
        completedCount: 1,
      },
      misaAmisSync: {
        totalCount: 5,
        queuedCount: 1,
        sendingCount: 0,
        sentCount: 1,
        acceptedCount: 1,
        refusedCount: 1,
        ambiguousCount: 1,
        failedCount: 0,
        agedAmbiguousOver3dCount: 1,
      },
      reviewBrief: 'As of 2026-12-31 review only',
      totalAmount: '0',
      itemCount: 6,
      taintedAiInput: false,
      requiresHumanApproval: true as const,
      outboundSendAllowed: false as const,
      ledgerPostAllowed: false as const,
      bankTransferAllowed: false as const,
      autoFilingAllowed: false as const,
    };
    expect(zVyLyDraftAckPayload.safeParse(basePayload).success).toBe(true);
    expect(zVyLyDraftAckPayload.safeParse({ ...basePayload, ledgerPostAllowed: true }).success).toBe(false);
    expect(zVyLyDraftAckPayload.safeParse({ ...basePayload, outboundSendAllowed: true }).success).toBe(false);
    expect(zVyLyDraftAckPayload.safeParse({ ...basePayload, autoFilingAllowed: true }).success).toBe(false);
    expect(zVyLyDraftAckPayload.safeParse({ ...basePayload, bankTransferAllowed: true }).success).toBe(false);
  });
});
