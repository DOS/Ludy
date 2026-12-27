// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Ly's deterministic AP disbursement batch advisor (Wave 27-2, Refs #13001).
import { describe, expect, it } from 'vitest';
import {
  suggestDisbursementBatch,
  type DisbursementCandidate,
} from '../src/domain/disbursement-advisor.ts';

const LE_1 = '00000000-0000-4000-8000-000000000001';
const LE_2 = '00000000-0000-4000-8000-000000000002';
const PARTY_A = '10000000-0000-4000-8000-000000000001';
const PARTY_B = '10000000-0000-4000-8000-000000000002';

function makeCandidate(overrides: Partial<DisbursementCandidate> & { paymentId: string }): DisbursementCandidate {
  return {
    legalEntityId: LE_1,
    partyId: PARTY_A,
    supplierName: 'Cong ty TNHH Minh Phat',
    purchaseDocumentId: `20000000-0000-4000-8000-${overrides.paymentId.slice(-12).padStart(12, '0')}`,
    invoiceNumber: `INV-${overrides.paymentId.slice(-4)}`,
    invoiceDate: '2026-12-01',
    dueDate: '2026-12-20',
    amount: '10000000.0000',
    currency: 'VND',
    approvedAt: '2026-12-10T08:00:00.000Z',
    exportCount: 0,
    payableAfter: null,
    payableReady: true,
    accountOk: true,
    bankName: 'Vietcombank',
    last4: '8901',
    voided: false,
    amountMatchesProposal: true,
    inLiveDisbursement: false,
    docInLiveDisbursement: false,
    ...overrides,
  };
}

describe('suggestDisbursementBatch (Wave 27-2, #13001)', () => {
  it('ranks overdue, due_soon, upcoming, and no_due_date deterministically and fits within caps using decimal strings', () => {
    const result = suggestDisbursementBatch({
      candidates: [
        makeCandidate({
          paymentId: '30000000-0000-4000-8000-000000000004',
          dueDate: null,
          amount: '5000000.0000',
          invoiceNumber: 'INV-NODUE',
        }),
        makeCandidate({
          paymentId: '30000000-0000-4000-8000-000000000003',
          dueDate: '2027-01-15',
          amount: '15000000.0000',
          invoiceNumber: 'INV-UPCOMING',
        }),
        makeCandidate({
          paymentId: '30000000-0000-4000-8000-000000000002',
          dueDate: '2026-12-28',
          amount: '20000000.1234',
          invoiceNumber: 'INV-SOON',
        }),
        makeCandidate({
          paymentId: '30000000-0000-4000-8000-000000000001',
          dueDate: '2026-12-20',
          amount: '24999999.8766',
          invoiceNumber: 'INV-OVERDUE',
        }),
      ],
      legalEntityId: LE_1,
      maxBatchAmountVnd: '50000000.0000',
      maxDailyAmountVnd: '100000000.0000',
      dailySpentVnd: '0.0000',
      todayYmd: '2026-12-25',
      nowIso: '2026-12-25T10:00:00.000Z',
    });

    // Overdue (24,999,999.8766) + due_soon (20,000,000.1234) = 45,000,000.0000
    // Upcoming (15,000,000) exceeds 50,000,000 batch cap -> flagged CAP_EXCEEDED_BATCH
    // No due date (5,000,000) fits cleanly into remaining 5,000,000 -> total 50,000,000.0000!
    expect(result.suggested.map((s) => s.invoiceNumber)).toEqual([
      'INV-OVERDUE',
      'INV-SOON',
      'INV-NODUE',
    ]);
    expect(result.summary.suggestedTotalVnd).toBe('50000000.0000');
    expect(result.summary.overdueSuggestedCount).toBe(1);
    expect(result.summary.dueSoonSuggestedCount).toBe(1);
    expect(result.flagged).toHaveLength(1);
    expect(result.flagged[0]!.invoiceNumber).toBe('INV-UPCOMING');
    expect(result.flagged[0]!.reasons).toEqual(['CAP_EXCEEDED_BATCH']);
    expect(result.summary.capExceededCount).toBe(1);
  });

  it('enforces remaining daily cap when dailySpentVnd leaves less room than per-batch cap', () => {
    const result = suggestDisbursementBatch({
      candidates: [
        makeCandidate({
          paymentId: '30000000-0000-4000-8000-000000000011',
          dueDate: '2026-12-20',
          amount: '25000000.0000',
          invoiceNumber: 'INV-BIG',
        }),
        makeCandidate({
          paymentId: '30000000-0000-4000-8000-000000000012',
          dueDate: '2026-12-21',
          amount: '15000000.0000',
          invoiceNumber: 'INV-SMALL',
        }),
      ],
      legalEntityId: LE_1,
      maxBatchAmountVnd: '50000000.0000',
      maxDailyAmountVnd: '100000000.0000',
      dailySpentVnd: '80000000.0000',
      todayYmd: '2026-12-25',
      nowIso: '2026-12-25T10:00:00.000Z',
    });

    expect(result.remainingDailyVnd).toBe('20000000.0000');
    expect(result.effectiveBatchCapVnd).toBe('20000000.0000');
    expect(result.suggested.map((s) => s.invoiceNumber)).toEqual(['INV-SMALL']);
    expect(result.flagged).toHaveLength(1);
    expect(result.flagged[0]!.invoiceNumber).toBe('INV-BIG');
    expect(result.flagged[0]!.reasons).toEqual(['CAP_EXCEEDED_DAILY']);
  });

  it('separates 24h holds, inactive bank accounts, already-in-disbursement, exported, non-VND, voided, and amount mismatches', () => {
    const result = suggestDisbursementBatch({
      candidates: [
        makeCandidate({
          paymentId: '30000000-0000-4000-8000-000000000021',
          invoiceNumber: 'INV-OK',
          amount: '5000000.0000',
        }),
        makeCandidate({
          paymentId: '30000000-0000-4000-8000-000000000022',
          invoiceNumber: 'INV-HOLD',
          amount: '6000000.0000',
          payableReady: false,
          payableAfter: '2026-12-26T10:00:00.000Z',
        }),
        makeCandidate({
          paymentId: '30000000-0000-4000-8000-000000000023',
          invoiceNumber: 'INV-NOBANK',
          amount: '7000000.0000',
          accountOk: false,
          bankName: null,
          last4: null,
        }),
        makeCandidate({
          paymentId: '30000000-0000-4000-8000-000000000024',
          invoiceNumber: 'INV-LIVE',
          amount: '8000000.0000',
          inLiveDisbursement: true,
        }),
        makeCandidate({
          paymentId: '30000000-0000-4000-8000-000000000025',
          invoiceNumber: 'INV-EXPORTED',
          amount: '9000000.0000',
          exportCount: 1,
        }),
        makeCandidate({
          paymentId: '30000000-0000-4000-8000-000000000026',
          invoiceNumber: 'INV-USD',
          amount: '1100.0000',
          currency: 'USD',
        }),
        makeCandidate({
          paymentId: '30000000-0000-4000-8000-000000000027',
          invoiceNumber: 'INV-VOID',
          amount: '12000000.0000',
          voided: true,
          amountMatchesProposal: false,
        }),
      ],
      legalEntityId: LE_1,
      maxBatchAmountVnd: '50000000.0000',
      maxDailyAmountVnd: '100000000.0000',
      dailySpentVnd: '0.0000',
      todayYmd: '2026-12-25',
      nowIso: '2026-12-25T10:00:00.000Z',
    });

    expect(result.suggested.map((s) => s.invoiceNumber)).toEqual(['INV-OK']);
    const reasonsByInv = new Map(result.flagged.map((f) => [f.invoiceNumber, f.reasons]));
    expect(reasonsByInv.get('INV-HOLD')).toContain('HOLD_24H');
    expect(reasonsByInv.get('INV-NOBANK')).toContain('BANK_ACCOUNT_INACTIVE');
    expect(reasonsByInv.get('INV-LIVE')).toContain('ALREADY_IN_DISBURSEMENT');
    expect(reasonsByInv.get('INV-EXPORTED')).toContain('ALREADY_EXPORTED');
    expect(reasonsByInv.get('INV-USD')).toContain('NON_VND_CURRENCY');
    expect(reasonsByInv.get('INV-VOID')).toEqual(['VOIDED_DOCUMENT', 'AMOUNT_MISMATCH']);
    expect(result.summary.heldCount).toBe(1);
    expect(result.summary.missingBankCount).toBe(1);
    expect(result.summary.alreadyInDisbursementCount).toBe(1);
  });

  it('flags duplicate invoice numbers and duplicate same-supplier amounts within 7 days', () => {
    const result = suggestDisbursementBatch({
      candidates: [
        makeCandidate({
          paymentId: '30000000-0000-4000-8000-000000000031',
          partyId: PARTY_A,
          invoiceNumber: 'HD-001',
          invoiceDate: '2026-12-10',
          amount: '7000000.0000',
        }),
        makeCandidate({
          paymentId: '30000000-0000-4000-8000-000000000032',
          partyId: PARTY_A,
          invoiceNumber: ' hd-001 ',
          invoiceDate: '2026-12-11',
          amount: '8000000.0000',
        }),
        makeCandidate({
          paymentId: '30000000-0000-4000-8000-000000000033',
          partyId: PARTY_B,
          invoiceNumber: 'HD-101',
          invoiceDate: '2026-12-10',
          amount: '12000000.0000',
        }),
        makeCandidate({
          paymentId: '30000000-0000-4000-8000-000000000034',
          partyId: PARTY_B,
          invoiceNumber: 'HD-102',
          invoiceDate: '2026-12-15',
          amount: '12000000.0000',
        }),
        // Same supplier & amount, but 20 days apart -> NOT a duplicate amount risk
        makeCandidate({
          paymentId: '30000000-0000-4000-8000-000000000035',
          partyId: PARTY_B,
          invoiceNumber: 'HD-103',
          invoiceDate: '2026-11-01',
          amount: '12000000.0000',
        }),
      ],
      legalEntityId: LE_1,
      maxBatchAmountVnd: '50000000.0000',
      maxDailyAmountVnd: '100000000.0000',
      dailySpentVnd: '0.0000',
      todayYmd: '2026-12-25',
      nowIso: '2026-12-25T10:00:00.000Z',
    });

    expect(result.suggested.map((s) => s.invoiceNumber)).toEqual(['HD-103']);
    expect(result.summary.duplicateRiskCount).toBe(4);
    const reasonsByInv = new Map(result.flagged.map((f) => [f.invoiceNumber, f.reasons]));
    expect(reasonsByInv.get('HD-001')).toEqual(['DUPLICATE_INVOICE_RISK']);
    expect(reasonsByInv.get(' hd-001 ')).toEqual(['DUPLICATE_INVOICE_RISK']);
    expect(reasonsByInv.get('HD-101')).toEqual(['DUPLICATE_AMOUNT_RISK']);
    expect(reasonsByInv.get('HD-102')).toEqual(['DUPLICATE_AMOUNT_RISK']);
  });

  it('scopes to a single legal entity when legalEntityId is omitted so batchPrepare never fails mixed-entity guard', () => {
    const result = suggestDisbursementBatch({
      candidates: [
        makeCandidate({
          paymentId: '30000000-0000-4000-8000-000000000041',
          legalEntityId: LE_2,
          dueDate: '2026-12-10',
          invoiceNumber: 'INV-LE2',
        }),
        makeCandidate({
          paymentId: '30000000-0000-4000-8000-000000000042',
          legalEntityId: LE_1,
          dueDate: '2026-12-20',
          invoiceNumber: 'INV-LE1',
        }),
      ],
      maxBatchAmountVnd: '50000000.0000',
      maxDailyAmountVnd: '100000000.0000',
      dailySpentVnd: '0.0000',
      todayYmd: '2026-12-25',
      nowIso: '2026-12-25T10:00:00.000Z',
    });

    expect(result.legalEntityId).toBe(LE_2);
    expect(result.suggested.map((s) => s.invoiceNumber)).toEqual(['INV-LE2']);
    expect(result.summary.totalCandidates).toBe(1);
  });
});
