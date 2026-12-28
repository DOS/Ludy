// SPDX-License-Identifier: AGPL-3.0-only
// Pure unit tests for Wave 31-1 Ly Auto-Close Autopilot domain logic (#13374):
// decimal arithmetic, idempotency keys, pagination, locked/closed preview flags,
// TT133/TT99/Global COA parity, and zero auto-post invariants.
import { describe, expect, it } from 'vitest';
import {
  CLOSE_AUTOPILOT_PACK_VERSION,
  CLOSE_AUTOPILOT_STEP_KEYS,
  closeAutopilotPackKey,
} from '@ludy/kernel-contract';
import {
  accountCodesForCloseStep,
  bankReconciliationTotalByAccount,
  buildCloseAutopilotPreview,
  isPositiveDecimal,
  isVnOnlyCloseAutopilotStep,
  normalizeCloseDecimal,
  paginateCloseAutopilotSteps,
  sumDecimalAmounts,
} from '../src/domain/close-autopilot.ts';

const ENTITY = '11111111-1111-4111-8111-111111111111';

describe('close autopilot domain helpers (#13374)', () => {
  it('sums decimal amounts with decimal.js without floating-point drift', () => {
    expect(sumDecimalAmounts(['0.1', '0.2'])).toBe('0.3');
    expect(sumDecimalAmounts(['123456789012345.12', '0.88', null, undefined, 'invalid'])).toBe(
      '123456789012346',
    );
    expect(normalizeCloseDecimal('0.0000')).toBe('0');
    expect(normalizeCloseDecimal('  1500000.50 ')).toBe('1500000.5');
    expect(normalizeCloseDecimal('')).toBe('0');
    expect(isPositiveDecimal('0.0001')).toBe(true);
    expect(isPositiveDecimal('0')).toBe(false);
    expect(isPositiveDecimal('-10')).toBe(false);
    // Same account: max(|open|, |diff|) avoids double-counting an unbooked line causing its own mismatch.
    expect(
      bankReconciliationTotalByAccount(
        [{ bankAccount: '1121', total: '100000' }],
        [{ bankAccount: '1121', matched: false, difference: '999000' }],
      ),
    ).toBe('999000');
    expect(
      bankReconciliationTotalByAccount(
        [{ bankAccount: '1121', total: '750000' }],
        [{ bankAccount: '1121', matched: false, difference: '-750000' }],
      ),
    ).toBe('750000');
    expect(
      bankReconciliationTotalByAccount(
        [{ bankAccount: '1121', total: '500000.25' }],
        [{ bankAccount: '1121', matched: false, difference: '120000.50' }],
      ),
    ).toBe('500000.25');
    // Distinct accounts: independent open lines and mismatches sum instead of dropping the smaller account.
    expect(
      bankReconciliationTotalByAccount(
        [{ bankAccount: '1121', total: '100000' }],
        [
          { bankAccount: '1121', matched: true, difference: '0' },
          { bankAccount: '1122', matched: false, difference: '999000' },
        ],
      ),
    ).toBe('1099000');
    expect(
      bankReconciliationTotalByAccount(
        [],
        [{ bankAccount: '1121', matched: false, difference: '250000' }],
      ),
    ).toBe('250000');
    expect(
      bankReconciliationTotalByAccount([{ bankAccount: '1121', total: '100000' }], []),
    ).toBe('100000');
    expect(bankReconciliationTotalByAccount([], [])).toBe('0');
  });

  it('builds stable idempotency pack keys per (legalEntityId, month, version)', () => {
    expect(closeAutopilotPackKey(ENTITY, '2026-10')).toBe(
      `close-autopilot:${CLOSE_AUTOPILOT_PACK_VERSION}:${ENTITY}:2026-10`,
    );
    expect(closeAutopilotPackKey(ENTITY, '2026-10', 'v2')).toBe(
      `close-autopilot:v2:${ENTITY}:2026-10`,
    );
  });

  it('maps regime-aware account codes across TT133, TT99, and global COA regimes', () => {
    expect(accountCodesForCloseStep('tt133', 'pending_overhead_allocation')).toEqual([
      '6421',
      '6422',
      '642',
    ]);
    expect(accountCodesForCloseStep('tt99', 'pending_overhead_allocation')).toEqual(['641', '642']);
    expect(accountCodesForCloseStep('us_gaap', 'pending_overhead_allocation')).toEqual([
      '6100',
      '6200',
      '6300',
    ]);
    expect(accountCodesForCloseStep('uk_gaap', 'cit_proposal')).toEqual(['8000', '2210']);
    expect(accountCodesForCloseStep('ifrs_sme', 'depreciation_allocation')).toEqual([
      '1510',
      '1300',
    ]);
    expect(accountCodesForCloseStep('tt133', 'vat_offset')).toEqual(['1331', '33311']);
    expect(isVnOnlyCloseAutopilotStep('missing_invoices')).toBe(true);
    expect(isVnOnlyCloseAutopilotStep('vat_offset')).toBe(true);
    expect(isVnOnlyCloseAutopilotStep('depreciation_allocation')).toBe(false);
  });

  it('marks VN-only steps not_applicable under global regimes and computes readyToLock accurately', () => {
    const cleanGlobal = buildCloseAutopilotPreview({
      month: '2026-10',
      legalEntityId: ENTITY,
      regime: 'ifrs_sme',
      currency: 'USD',
      periodLocked: false,
      yearClosed: false,
      lockedThrough: null,
      monthOver: true,
      stepsByKey: {},
    });
    expect(cleanGlobal.totalSteps).toBe(CLOSE_AUTOPILOT_STEP_KEYS.length);
    expect(cleanGlobal.readyToLock).toBe(true);
    expect(cleanGlobal.steps.find((s) => s.key === 'missing_invoices')?.status).toBe(
      'not_applicable',
    );
    expect(cleanGlobal.steps.find((s) => s.key === 'vat_offset')?.status).toBe('not_applicable');
    expect(cleanGlobal.summary.totalEstimatedAmount).toBe('0');

    const lockedPreview = buildCloseAutopilotPreview({
      month: '2026-10',
      legalEntityId: ENTITY,
      regime: 'tt133',
      currency: 'VND',
      periodLocked: true,
      yearClosed: false,
      lockedThrough: '2026-10-31',
      monthOver: true,
      stepsByKey: {},
    });
    expect(lockedPreview.readyToLock).toBe(false);
  });

  it('paginates deterministically and preserves full summary totals across pages', () => {
    const preview = buildCloseAutopilotPreview({
      month: '2026-10',
      legalEntityId: ENTITY,
      regime: 'tt99',
      currency: 'VND',
      periodLocked: false,
      yearClosed: false,
      lockedThrough: null,
      monthOver: true,
      limit: 3,
      offset: 2,
      stepsByKey: {
        bank_reconciliation: {
          key: 'bank_reconciliation',
          status: 'action_needed',
          count: 2,
          totalAmount: '1000000.25',
          currency: 'VND',
          accountCodes: ['112'],
          eligibleForDraft: false,
          alreadyPreparedCount: 0,
          pendingProposalIds: [],
          blockerCode: null,
          details: 'Open bank lines.',
        },
        depreciation_allocation: {
          key: 'depreciation_allocation',
          status: 'action_needed',
          count: 1,
          totalAmount: '500000.75',
          currency: 'VND',
          accountCodes: ['214', '242'],
          eligibleForDraft: true,
          alreadyPreparedCount: 0,
          pendingProposalIds: [],
          blockerCode: null,
          details: 'Due depreciation.',
        },
      },
    });
    expect(preview.steps).toHaveLength(3);
    expect(preview.hasMore).toBe(true);
    expect(preview.summary.actionNeededCount).toBe(2);
    expect(preview.summary.draftEligibleCount).toBe(1);
    expect(preview.summary.totalOpenItems).toBe(3);
    expect(preview.summary.totalEstimatedAmount).toBe('1500001');

    const lastPage = paginateCloseAutopilotSteps(
      CLOSE_AUTOPILOT_STEP_KEYS.map((key) => ({
        key,
        status: 'ready' as const,
        count: 0,
        totalAmount: '0',
        currency: 'VND',
        accountCodes: ['642'],
        eligibleForDraft: false,
        alreadyPreparedCount: 0,
        pendingProposalIds: [],
        blockerCode: null,
        details: 'ok',
      })),
      4,
      8,
    );
    expect(lastPage.steps).toHaveLength(2);
    expect(lastPage.hasMore).toBe(false);
  });

  it('does not double-count pendingApprovalCount across overlapping accrual_proposals summary', () => {
    const preview = buildCloseAutopilotPreview({
      month: '2026-10',
      legalEntityId: ENTITY,
      regime: 'tt133',
      currency: 'VND',
      periodLocked: false,
      yearClosed: false,
      lockedThrough: null,
      monthOver: true,
      stepsByKey: {
        depreciation_allocation: {
          key: 'depreciation_allocation',
          status: 'draft_prepared',
          count: 1,
          totalAmount: '1000000',
          currency: 'VND',
          accountCodes: ['214', '242'],
          eligibleForDraft: false,
          alreadyPreparedCount: 1,
          pendingProposalIds: ['22222222-2222-4222-8222-222222222222'],
          blockerCode: null,
          details: 'Pending depreciation.',
        },
        recurring_expenses: {
          key: 'recurring_expenses',
          status: 'draft_prepared',
          count: 1,
          totalAmount: '2000000',
          currency: 'VND',
          accountCodes: ['642', '111', '112'],
          eligibleForDraft: false,
          alreadyPreparedCount: 1,
          pendingProposalIds: ['33333333-3333-4333-8333-333333333333'],
          blockerCode: null,
          details: 'Pending recurring.',
        },
        accrual_proposals: {
          key: 'accrual_proposals',
          status: 'draft_prepared',
          count: 2,
          totalAmount: '3000000',
          currency: 'VND',
          accountCodes: ['335', '642'],
          eligibleForDraft: false,
          alreadyPreparedCount: 2,
          pendingProposalIds: [
            '22222222-2222-4222-8222-222222222222',
            '33333333-3333-4333-8333-333333333333',
          ],
          blockerCode: null,
          details: 'All pending proposals.',
        },
      },
    });
    expect(preview.summary.pendingApprovalCount).toBe(2);

    // Cross-dated proposal in depreciation_allocation not listed in accrual_proposals is counted once distinctly.
    const crossDated = buildCloseAutopilotPreview({
      month: '2026-10',
      legalEntityId: ENTITY,
      regime: 'tt133',
      currency: 'VND',
      periodLocked: false,
      yearClosed: false,
      lockedThrough: null,
      monthOver: true,
      stepsByKey: {
        depreciation_allocation: {
          key: 'depreciation_allocation',
          status: 'draft_prepared',
          count: 1,
          totalAmount: '1000000',
          currency: 'VND',
          accountCodes: ['214', '242'],
          eligibleForDraft: false,
          alreadyPreparedCount: 1,
          pendingProposalIds: ['44444444-4444-4444-8444-444444444444'],
          blockerCode: null,
          details: 'Cross-dated pending depreciation.',
        },
        accrual_proposals: {
          key: 'accrual_proposals',
          status: 'draft_prepared',
          count: 1,
          totalAmount: '2000000',
          currency: 'VND',
          accountCodes: ['335', '642'],
          eligibleForDraft: false,
          alreadyPreparedCount: 1,
          pendingProposalIds: ['33333333-3333-4333-8333-333333333333'],
          blockerCode: null,
          details: 'Month-dated pending proposal.',
        },
      },
    });
    expect(crossDated.summary.pendingApprovalCount).toBe(2);

    const stockBlocked = buildCloseAutopilotPreview({
      month: '2026-07',
      legalEntityId: ENTITY,
      regime: 'tt133',
      currency: 'VND',
      periodLocked: false,
      yearClosed: false,
      lockedThrough: null,
      monthOver: true,
      stepsByKey: {
        lock_blockers: {
          key: 'lock_blockers',
          status: 'blocked',
          count: 1,
          totalAmount: '0',
          currency: 'VND',
          accountCodes: ['911'],
          eligibleForDraft: false,
          alreadyPreparedCount: 0,
          pendingProposalIds: [],
          blockerCode: 'STOCK_CLOSE_OPEN',
          details: 'Run the stock close for this month before locking the period.',
        },
      },
    });
    expect(stockBlocked.readyToLock).toBe(false);

    const bankBlocked = buildCloseAutopilotPreview({
      month: '2026-06',
      legalEntityId: ENTITY,
      regime: 'tt133',
      currency: 'VND',
      periodLocked: false,
      yearClosed: false,
      lockedThrough: null,
      monthOver: true,
      stepsByKey: {
        bank_reconciliation: {
          key: 'bank_reconciliation',
          status: 'blocked',
          count: 1,
          totalAmount: '250000',
          currency: 'VND',
          accountCodes: ['112'],
          eligibleForDraft: false,
          alreadyPreparedCount: 0,
          pendingProposalIds: [],
          blockerCode: 'BANK_BALANCE_MISMATCH',
          details: '1 bank account balance mismatch(es) vs statement (250000 VND) require reconciliation.',
        },
        lock_blockers: {
          key: 'lock_blockers',
          status: 'blocked',
          count: 1,
          totalAmount: '0',
          currency: 'VND',
          accountCodes: ['911'],
          eligibleForDraft: false,
          alreadyPreparedCount: 0,
          pendingProposalIds: [],
          blockerCode: 'BANK_BALANCE_MISMATCH',
          details: 'Reconcile bank ledger vs statement balance mismatches before locking.',
        },
      },
    });
    expect(bankBlocked.readyToLock).toBe(false);

    const vatUnfiled = buildCloseAutopilotPreview({
      month: '2026-03',
      legalEntityId: ENTITY,
      regime: 'tt133',
      currency: 'VND',
      periodLocked: false,
      yearClosed: false,
      lockedThrough: null,
      monthOver: true,
      stepsByKey: {
        vat_offset: {
          key: 'vat_offset',
          status: 'ready',
          count: 0,
          totalAmount: '0',
          currency: 'VND',
          accountCodes: ['133', '3331'],
          eligibleForDraft: false,
          alreadyPreparedCount: 0,
          pendingProposalIds: [],
          blockerCode: null,
          details: 'No input/output VAT balance available to offset.',
        },
        lock_blockers: {
          key: 'lock_blockers',
          status: 'blocked',
          count: 1,
          totalAmount: '0',
          currency: 'VND',
          accountCodes: ['911'],
          eligibleForDraft: false,
          alreadyPreparedCount: 0,
          pendingProposalIds: [],
          blockerCode: 'VAT_RETURN_NOT_FILED',
          details: 'Mark the VAT return as filed for this period before locking.',
        },
      },
    });
    expect(vatUnfiled.readyToLock).toBe(false);

    const marketplaceBlocked = buildCloseAutopilotPreview({
      month: '2026-05',
      legalEntityId: ENTITY,
      regime: 'tt133',
      currency: 'VND',
      periodLocked: false,
      yearClosed: false,
      lockedThrough: null,
      monthOver: true,
      stepsByKey: {
        lock_blockers: {
          key: 'lock_blockers',
          status: 'blocked',
          count: 1,
          totalAmount: '0',
          currency: 'VND',
          accountCodes: ['911'],
          eligibleForDraft: false,
          alreadyPreparedCount: 0,
          pendingProposalIds: [],
          blockerCode: 'MARKETPLACE_SETTLEMENT_OPEN',
          details: 'Post pending marketplace settlements and payouts before locking the period.',
        },
      },
    });
    expect(marketplaceBlocked.readyToLock).toBe(false);
  });

  it('preserves bank mismatch gap and blocks CIT draft readiness when stock close is open', () => {
    const bankWithBoth = buildCloseAutopilotPreview({
      month: '2026-06',
      legalEntityId: ENTITY,
      regime: 'tt133',
      currency: 'VND',
      periodLocked: false,
      yearClosed: false,
      lockedThrough: null,
      monthOver: true,
      stepsByKey: {
        bank_reconciliation: {
          key: 'bank_reconciliation',
          status: 'blocked',
          count: 1,
          totalAmount: bankReconciliationTotalByAccount(
            [{ bankAccount: '1121', total: '100000' }],
            [{ bankAccount: '1121', matched: false, difference: '999000' }],
          ),
          currency: 'VND',
          accountCodes: ['112'],
          eligibleForDraft: false,
          alreadyPreparedCount: 0,
          pendingProposalIds: [],
          blockerCode: 'BANK_BALANCE_MISMATCH',
          details:
            'Open bank lines (100000 VND) and 1 account balance mismatch(es) (999000 VND) require reconciliation.',
        },
      },
    });
    expect(bankWithBoth.summary.totalEstimatedAmount).toBe('999000');
    expect(bankWithBoth.readyToLock).toBe(false);

    const citBlockedByStock = buildCloseAutopilotPreview({
      month: '2025-12',
      legalEntityId: ENTITY,
      regime: 'tt133',
      currency: 'VND',
      periodLocked: false,
      yearClosed: false,
      lockedThrough: null,
      monthOver: true,
      stepsByKey: {
        cit_proposal: {
          key: 'cit_proposal',
          status: 'blocked',
          count: 1,
          totalAmount: '120000000',
          currency: 'VND',
          accountCodes: ['821', '3334'],
          eligibleForDraft: false,
          alreadyPreparedCount: 0,
          pendingProposalIds: [],
          blockerCode: 'STOCK_CLOSE_OPEN',
          details:
            'Run the stock close to post COGS (632) before preparing the year-end CIT accrual proposal.',
        },
      },
    });
    expect(citBlockedByStock.summary.draftEligibleCount).toBe(0);
    expect(citBlockedByStock.readyToLock).toBe(false);
    expect(citBlockedByStock.canPrepare).toBe(false);
  });

  it('defaults canPrepare to false and preserves explicit entity-scoped value (#13541)', () => {
    const defaultPreview = buildCloseAutopilotPreview({
      month: '2026-11',
      legalEntityId: ENTITY,
      regime: 'tt133',
      currency: 'VND',
      periodLocked: false,
      yearClosed: false,
      lockedThrough: null,
      monthOver: true,
      stepsByKey: {},
    });
    expect(defaultPreview.canPrepare).toBe(false);

    const allowedPreview = buildCloseAutopilotPreview({
      month: '2026-11',
      legalEntityId: ENTITY,
      regime: 'tt133',
      currency: 'VND',
      periodLocked: false,
      yearClosed: false,
      lockedThrough: null,
      monthOver: true,
      canPrepare: true,
      stepsByKey: {},
    });
    expect(allowedPreview.canPrepare).toBe(true);
  });
});
