// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Wave 37B Slice 2 (#11749): Mobile Project Field Ops
// (Subcontractor Work Orders, TK 141 Cash Advances, Warehouse/Manual Project Materials),
// pure BigInt decimal-string math, StepUpGate / MFA recovery, encrypted scoped cache & wipe wiring,
// single-flight action locking, and VI/EN i18n/hygiene invariants.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import type { StepUpGate } from '../src/auth/step-up.ts';
import { MESSAGES } from '../src/i18n.ts';
import { disconnectDeviceAndWipe, wipeLocalMobileData } from '../src/screens/account/model.ts';
import {
  MAX_CACHED_FIELD_OPS_PROJECTS,
  MAX_FIELD_OPS_CACHE_CHUNK_BYTES,
  bindFieldOpsCacheSessionWipe,
  createTeamworkFieldOpsCache,
  sanitizeProjectFieldOpsSnapshot,
  type CachedProjectFieldOpsSnapshot,
} from '../src/screens/teamwork/field-ops-cache.ts';
import {
  acceptWorkOrderOnServer,
  auditWorkOrderSubmissionOnServer,
  buildWorkOrderMismatchConfirmationKey,
  canAcceptWorkOrderWithDetailState,
  checkWorkOrderAmountMismatch,
  compareDecimalStrings,
  computeWorkOrderVatAndGross,
  createCashAdvanceOnServer,
  createFieldOpsActionLock,
  createFieldOpsIdempotencyRegistry,
  createScopedFieldOpsIdempotencyStore,
  createWorkOrderDetailSeqFence,
  defaultMaterialSyncStockForReturnKind,
  formatMoneyInputPrefill,
  formatQuantityCompact,
  formatQuantityInputPrefill,
  isWorkOrderDetailAtLeastAsFresh,
  issueProjectMaterialOnServer,
  loadMaterialFinanceCatalogFromServer,
  loadProjectFieldOpsFromServer,
  mergePartialFieldOpsSnapshot,
  multiplyQtyByUnitCost,
  normalizeFieldOpsError,
  parseDecimalToScaledBigInt,
  proposeFinanceCashAdvanceOnServer,
  proposeFinanceCashAdvanceSettlementOnServer,
  purgeFieldOpsCacheOnError,
  reconcileSnapshotWithLoadedWorkOrderDetails,
  recordCashAdvanceReturnOnServer,
  requestWorkOrderRevisionOnServer,
  reseedWorkOrderAcceptFormFromDetail,
  resolveEffectiveWorkOrderClaimedAmount,
  resolveEffectiveWorkOrderRoundNo,
  returnProjectMaterialOnServer,
  settleCashAdvanceExpenseOnServer,
  shouldRetainIdempotencyKeyAfterError,
  subtractDecimalStrings,
  sumDecimalMoneyStrings,
  syncWorkOrderDetailIntoSnapshot,
  validateAccountCodeInput,
  validateFieldOpsExchangeRate,
  validateLocalDateYmd,
  validateMaterialUnitCostInput,
  validatePositiveMoneyInput,
  validatePositiveQuantityInput,
  type FieldOpsClient,
} from '../src/screens/teamwork/field-ops-model.ts';
import { TEAMWORK_MESSAGES_EN, TEAMWORK_MESSAGES_VI } from '../src/screens/teamwork/i18n-teamwork.ts';
import { SERVER, counterCrypto, memoryStore } from './helpers.ts';

const ORG_A_ID = '01950000-0000-7000-8000-00000000000a';
const ORG_B_ID = '01950000-0000-7000-8000-00000000000b';
const USER_1_ID = '01950000-0000-7000-8000-000000000011';
const USER_2_ID = '01950000-0000-7000-8000-000000000022';
const PROJECT_1_ID = '01950000-0000-7000-8000-000000000501';
const WO_1_ID = '01950000-0000-7000-8000-000000000601';
const CA_1_ID = '01950000-0000-7000-8000-000000000701';
const MAT_1_ID = '01950000-0000-7000-8000-000000000801';
const STOCK_1_ID = '01950000-0000-7000-8000-000000000901';
const WH_1_ID = '01950000-0000-7000-8000-000000000951';

const encoder = new TextEncoder();

function makeStepUpGate(
  outcome: 'allow' | 'biometric' | 'kernel-step-up' | 'server-mfa-cancelled' | 'server-mfa-account-mismatch' | 'server-mfa-failed' = 'allow',
): StepUpGate {
  return {
    confirm: vi.fn(async () => outcome === 'allow'),
    run: vi.fn(async (_prompt, action) => {
      if (outcome !== 'allow') {
        return { ok: false, reason: outcome } as const;
      }
      return { ok: true, value: await action() } as const;
    }),
    reset: vi.fn(),
  };
}

function makeProjectSnapshot(
  projectId = PROJECT_1_ID,
  savedAt = 1_770_000_000_000,
): CachedProjectFieldOpsSnapshot {
  return {
    projectId,
    projectName: 'Site Renovation Alpha',
    projectCurrency: 'VND',
    bookCurrency: 'VND',
    savedAt,
    canManage: true,
    canWrite: true,
    canDirectStockWrite: true,
    financeEnabled: true,
    workOrders: [
      {
        id: WO_1_ID,
        projectId,
        vendorName: 'Tran Electrical Co',
        vendorKind: 'company',
        title: 'Main electrical panel wiring',
        agreedAmount: '15000000.0000',
        currency: 'VND',
        vatRate: '10%',
        dueOn: '2026-12-30',
        status: 'submitted',
        acceptedAmount: null,
        acceptedVatAmount: null,
        payableStatus: 'none',
        financeProposalId: null,
        latestRoundNo: 1,
        latestClaimedAmount: '15000000.0000',
        pitReminderRequired: false,
        hasVendorParty: true,
        updatedAt: '2026-12-20T09:00:00Z',
      },
    ],
    workOrdersTotal: 1,
    workOrdersSummary: {
      totalCount: 1,
      openCount: 1,
      submittedCount: 1,
      acceptedCount: 0,
      agreedTotalByCurrency: { VND: '15000000.0000' },
      acceptedTotalByCurrency: {},
    },
    workOrdersTruncated: false,
    cashAdvances: [
      {
        id: CA_1_ID,
        projectId,
        recipientName: 'Nguyen Van An',
        advanceDate: '2026-12-15',
        dueDate: '2026-12-28',
        amount: '5000000.0000',
        settledExpenseAmount: '2000000.0000',
        returnedCashAmount: '0.0000',
        overspendReimbursedAmount: '0.0000',
        openRemainingAmount: '3000000.0000',
        currency: 'VND',
        purpose: 'Site materials phase 1',
        status: 'partially_settled',
        isOverdue: false,
        financeAdvanceId: null,
        financeAdvanceProposalId: null,
        financeAdvanceStatus: null,
        financeAdvanceCurrency: null,
        financeAdvanceProposalStatus: null,
        settlementCount: 1,
        unbridgedReceiptCount: 1,
        unbridgedCashReturnCount: 0,
        hasRecipientParty: true,
        canManage: true,
        updatedAt: '2026-12-20T09:00:00Z',
      },
    ],
    cashAdvancesTotal: 1,
    cashAdvancesSummary: {
      totalAdvancedAmount: '5000000.0000',
      totalSettledExpenseAmount: '2000000.0000',
      totalReturnedCashAmount: '0.0000',
      totalOverspendAmount: '0.0000',
      openAdvanceAmount: '3000000.0000',
      openAdvanceCount: 1,
      overdueOpenCount: 0,
    },
    cashAdvancesTruncated: false,
    materials: [
      {
        id: MAT_1_ID,
        projectId,
        sourceKind: 'manual',
        itemCode: 'CAB-25',
        itemName: 'Cadivi 2.5 Cable',
        unit: 'm',
        issuedOn: '2026-12-18',
        quantity: '100.000000',
        returnedQuantity: '10.000000',
        netQuantity: '90.000000',
        unitCost: '15000.0000',
        unitCostProvisional: false,
        netCostAmount: '1350000.0000',
        currency: 'VND',
        status: 'partially_returned',
        returnCount: 1,
        canManage: true,
        updatedAt: '2026-12-20T09:00:00Z',
      },
    ],
    materialsTotal: 1,
    materialsSummary: {
      totalIssuedCount: 1,
      activeIssueCount: 1,
      totalNetCostAmount: '1350000.0000',
      provisionalCount: 0,
      hasProvisionalCost: false,
      manualCount: 1,
      financeStockCount: 0,
    },
    materialsTruncated: false,
  };
}

function makeFakeClient(overrides?: {
  workOrders?: Partial<FieldOpsClient['projects']['workOrders']>;
  cashAdvances?: Partial<FieldOpsClient['projects']['cashAdvances']>;
  materials?: Partial<FieldOpsClient['projects']['materials']>;
}): FieldOpsClient {
  const snap = makeProjectSnapshot();
  return {
    projects: {
      workOrders: {
        list: vi.fn(async () => ({
          projectId: PROJECT_1_ID,
          items: snap.workOrders.map((wo) => ({
            ...wo,
            taskId: null,
            milestoneId: null,
            budgetLineId: null,
            vendorPartyId: null,
            vendorContact: 'secret@vendor.test',
            vendorTaxCode: '0109998888',
            scopeMd: 'Detailed private scope',
            acceptedAt: null,
            acceptedBy: null,
            expenseId: null,
            hasActiveLink: true,
            linkExpiresAt: null,
            linkRevokedAt: null,
            createdBy: USER_1_ID,
            createdAt: wo.updatedAt,
          })),
          total: 1,
          summary: snap.workOrdersSummary,
          financeEnabled: true,
        })),
        get: vi.fn(async () => ({
          workOrder: {
            ...snap.workOrders[0]!,
            taskId: null,
            milestoneId: null,
            budgetLineId: null,
            vendorPartyId: null,
            vendorContact: null,
            vendorTaxCode: null,
            scopeMd: null,
            acceptedAt: null,
            acceptedBy: null,
            expenseId: null,
            hasActiveLink: true,
            linkExpiresAt: null,
            linkRevokedAt: null,
            createdBy: USER_1_ID,
            createdAt: '2026-12-20T09:00:00Z',
            submissions: [],
            unattachedAttachments: [],
            financeProposalLive: null,
            financeEnabled: true,
          },
        })),
        accept: vi.fn(async () => ({
          workOrder: {
            ...snap.workOrders[0]!,
            status: 'accepted' as const,
            taskId: null,
            milestoneId: null,
            budgetLineId: null,
            vendorPartyId: null,
            vendorContact: null,
            vendorTaxCode: null,
            scopeMd: null,
            acceptedAmount: '15000000.0000',
            acceptedVatAmount: '1500000.0000',
            acceptedAt: '2026-12-22T10:00:00Z',
            acceptedBy: USER_1_ID,
            expenseId: '01950000-0000-7000-8000-000000000e01',
            financeProposalId: '01950000-0000-7000-8000-000000000f01',
            payableStatus: 'proposal_pending' as const,
            hasActiveLink: false,
            linkExpiresAt: null,
            linkRevokedAt: null,
            createdBy: USER_1_ID,
            createdAt: '2026-12-20T09:00:00Z',
          },
          expenseId: '01950000-0000-7000-8000-000000000e01',
          netAmount: '15000000.0000',
          vatAmount: '1500000.0000',
          grossTotal: '16500000.0000',
          financeProposalId: '01950000-0000-7000-8000-000000000f01',
          payableStatus: 'proposal_pending' as const,
          financeFallbackReason: null,
          pitReminderRequired: false,
        })),
        requestRevision: vi.fn(async () => ({
          workOrder: {
            ...snap.workOrders[0]!,
            status: 'revision_requested' as const,
            taskId: null,
            milestoneId: null,
            budgetLineId: null,
            vendorPartyId: null,
            vendorContact: null,
            vendorTaxCode: null,
            scopeMd: null,
            acceptedAt: null,
            acceptedBy: null,
            expenseId: null,
            hasActiveLink: true,
            linkExpiresAt: null,
            linkRevokedAt: null,
            createdBy: USER_1_ID,
            createdAt: '2026-12-20T09:00:00Z',
          },
        })),
        auditSubmission: vi.fn(async () => ({
          projectId: PROJECT_1_ID,
          workOrderId: WO_1_ID,
          submissionId: '01950000-0000-7000-8000-000000000611',
          roundNo: 1,
          asOfDate: '2026-12-22',
          locale: 'vi' as const,
          agent: 'gm' as const,
          operation: 'projects.work_order_audit' as const,
          overallRisk: 'healthy' as const,
          metrics: {
            currency: 'VND' as const,
            vendorKind: 'company' as const,
            vatRate: '10%' as const,
            agreedAmount: '15000000.0000',
            claimedAmount: '15000000.0000',
            effectiveAmount: '15000000.0000',
            amountDelta: '0.0000',
            amountDeltaDirection: 'exact' as const,
            deliverableUrlCount: 1,
            attachmentCount: 2,
            dueOn: '2026-12-30',
            submittedOn: '2026-12-20',
            daysLate: 0,
            pitReminderRequired: false,
            scopeCharCount: 120,
            summaryCharCount: 40,
            hasBankInfo: true,
          },
          flags: [],
          summary: 'Deterministic check passed with exact claimed amount.',
          highlights: ['Claimed matches agreed amount.'],
          checklistFindings: [],
          source: 'deterministic' as const,
          aiState: 'off' as const,
          aiUnavailable: true,
          fallbackReason: 'off' as const,
          tainted: true as const,
          humanApprovalRequired: true as const,
        })),
        ...overrides?.workOrders,
      },
      cashAdvances: {
        list: vi.fn(async () => ({
          projectId: PROJECT_1_ID,
          projectCurrency: 'VND' as const,
          items: snap.cashAdvances.map((ca) => ({
            ...ca,
            taskId: null,
            milestoneId: null,
            budgetLineId: null,
            recipientUserId: null,
            recipientPartyId: null,
            note: null,
            createdBy: USER_1_ID,
            createdByDisplayName: 'Site Manager',
            createdAt: ca.updatedAt,
          })),
          totalCount: 1,
          hasMore: false,
          summary: snap.cashAdvancesSummary,
          linkedExpenseIds: [],
          canManageProject: true,
          canWrite: true,
          marginSummary: {} as never,
        })),
        liveFinanceStatus: vi.fn(async () => ({
          projectId: PROJECT_1_ID,
          financeEnabled: true,
          items: [
            {
              advanceId: CA_1_ID,
              financeAdvanceId: null,
              financeAdvanceStatus: null,
              financeAdvanceAmount: null,
              financeAdvanceSettledAmount: null,
              financeAdvanceRemainingAmount: null,
              financeAdvanceCurrency: null,
              financeAdvanceProposalId: '01950000-0000-7000-8000-000000000f11',
              financeAdvanceProposalStatus: 'pending' as const,
              financeAdvanceDecisionNote: null,
              financePayoutVoucherId: null,
              financePayoutJournalEntryId: null,
              settlementClaims: [],
            },
          ],
        })),
        create: vi.fn(async (arg) => ({
          advance: {
            ...snap.cashAdvances[0]!,
            recipientName: arg.recipientName ?? 'Recipient',
            amount: arg.amount,
            taskId: null,
            milestoneId: null,
            budgetLineId: null,
            recipientUserId: null,
            recipientPartyId: null,
            note: arg.note ?? null,
            createdBy: USER_1_ID,
            createdByDisplayName: 'Site Manager',
            createdAt: '2026-12-22T10:00:00Z',
          },
          marginSummary: {} as never,
        })),
        settleExpense: vi.fn(async () => ({
          advance: {} as never,
          settlement: {} as never,
          expense: {} as never,
          marginSummary: {} as never,
        })),
        recordCashReturn: vi.fn(async () => ({
          advance: {} as never,
          settlement: {} as never,
          marginSummary: {} as never,
        })),
        proposeFinanceAdvance: vi.fn(async () => ({
          advance: {} as never,
          financeAdvanceId: '01950000-0000-7000-8000-000000000a11',
          proposalId: '01950000-0000-7000-8000-000000000f12',
          bookAmount: '5000000.0000',
          bookCurrency: 'VND' as const,
          exchangeRate: null,
          marginSummary: {} as never,
        })),
        proposeFinanceSettlement: vi.fn(async () => ({
          advance: {} as never,
          settlements: [],
          claimId: '01950000-0000-7000-8000-000000000c11',
          proposalId: '01950000-0000-7000-8000-000000000f13',
          bookAmount: '2000000.0000',
          bookCurrency: 'VND' as const,
          exchangeRate: null,
          marginSummary: {} as never,
        })),
        ...overrides?.cashAdvances,
      },
      materials: {
        list: vi.fn(async () => ({
          projectId: PROJECT_1_ID,
          projectCurrency: 'VND' as const,
          items: snap.materials.map((m) => ({
            ...m,
            taskId: null,
            milestoneId: null,
            budgetLineId: null,
            financeStockItemId: null,
            financeWarehouseId: null,
            financeStockMoveId: null,
            financeProposalId: null,
            note: null,
            createdBy: USER_1_ID,
            createdByDisplayName: 'Site Manager',
            createdAt: m.updatedAt,
          })),
          totalCount: 1,
          hasMore: false,
          summary: snap.materialsSummary,
          canManageProject: true,
          canWrite: true,
          canDirectStockWrite: true,
          marginSummary: {} as never,
        })),
        financeCatalog: vi.fn(async () => ({
          projectId: PROJECT_1_ID,
          projectCurrency: 'VND' as const,
          financeEnabled: true,
          bookCurrency: 'VND' as const,
          canDirectStockWrite: true,
          month: '2026-12',
          items: [
            {
              id: STOCK_1_ID,
              legalEntityId: ORG_A_ID,
              code: 'CEM-01',
              name: 'Portland Cement',
              unit: 'bag',
              stockAccount: '152',
              onHand: '45.000000',
              unitCost: '95000.0000',
              provisional: false,
              costingMethod: 'monthly_weighted_average' as const,
              trackLots: false,
            },
          ],
          warehouses: [
            {
              id: WH_1_ID,
              legalEntityId: ORG_A_ID,
              code: 'MAIN',
              name: 'Main Warehouse',
              isDefault: true,
              active: true,
              persisted: true,
            },
          ],
          outboundMoves: [],
        })),
        issue: vi.fn(async () => ({
          issue: {
            ...snap.materials[0]!,
            taskId: null,
            milestoneId: null,
            budgetLineId: null,
            financeStockItemId: null,
            financeWarehouseId: null,
            financeStockMoveId: null,
            financeProposalId: null,
            note: null,
            createdBy: USER_1_ID,
            createdByDisplayName: 'Site Manager',
            createdAt: '2026-12-22T10:00:00Z',
          },
          marginSummary: {} as never,
        })),
        returnMaterial: vi.fn(async () => ({
          issue: {} as never,
          materialReturn: {} as never,
          financeSynced: true,
          marginSummary: {} as never,
        })),
        ...overrides?.materials,
      },
    },
  };
}

describe('Pure BigInt decimal-string money & quantity arithmetic (#11749)', () => {
  it('avoids floating-point drift on decimal sums, subtractions, products, and VAT previews', () => {
    expect(sumDecimalMoneyStrings(['0.1', '0.2'])).toBe('0.3');
    expect(sumDecimalMoneyStrings(['999999999999.9999', '0.0001'])).toBe('1000000000000');
    expect(subtractDecimalStrings('5000000.0000', '1999999.7500')).toBe('3000000.25');
    expect(compareDecimalStrings('10.500000', '10.5', 6)).toBe(0);
    expect(compareDecimalStrings('90.000001', '90', 6)).toBe(1);
    expect(multiplyQtyByUnitCost('2.5', '150000.25')).toBe('375000.625');
    expect(multiplyQtyByUnitCost('0.333333', '100')).toBe('33.3333');
    expect(computeWorkOrderVatAndGross('15000000', '8%', 'VND')).toEqual({
      net: '15000000',
      vat: '1200000',
      gross: '16200000',
    });
    // VND rounds VAT to 0 decimals half-up (15,000,005 * 8% = 1,200,000.4 -> 1,200,000; 15,000,007 * 8% = 1,200,000.56 -> 1,200,001)
    expect(computeWorkOrderVatAndGross('15000005', '8%', 'VND')).toEqual({
      net: '15000005',
      vat: '1200000',
      gross: '16200005',
    });
    expect(computeWorkOrderVatAndGross('15000007', '8%', 'VND')).toEqual({
      net: '15000007',
      vat: '1200001',
      gross: '16200008',
    });
    // USD rounds VAT ONCE half-up to 2 decimals matching modules/projects/src/work-orders.ts
    // (1.062 * 8% = 0.08496 -> 0.08, NOT double-rounded 0.08496 -> 0.0850 -> 0.09; 1.0625 * 8% = 0.085 -> 0.09)
    expect(computeWorkOrderVatAndGross('100.15', '8%', 'USD', 'en')).toEqual({
      net: '100.15',
      vat: '8.01',
      gross: '108.16',
    });
    expect(computeWorkOrderVatAndGross('1.062', '8%', 'USD', 'en')).toEqual({
      net: '1.062',
      vat: '0.08',
      gross: '1.142',
    });
    expect(computeWorkOrderVatAndGross('1.0625', '8%', 'USD', 'en')).toEqual({
      net: '1.0625',
      vat: '0.09',
      gross: '1.1525',
    });
    expect(computeWorkOrderVatAndGross('15000000', 'KCT', 'VND')).toEqual({
      net: '15000000',
      vat: '0',
      gross: '15000000',
    });
    expect(formatMoneyInputPrefill('5000000.0000', 'VND', 'vi')).toBe('5000000');
    expect(formatMoneyInputPrefill('125.5000', 'USD', 'en')).toBe('125.5');
    // Vietnamese round-trip prefills for 3-decimal quantities and FX amounts never self-reject
    const viQtyPrefill = formatQuantityInputPrefill('12.125000', 'vi');
    expect(viQtyPrefill).toBe('12,125');
    expect(validatePositiveQuantityInput(viQtyPrefill, 'vi')).toEqual({
      ok: true,
      value: '12.125',
    });
    const viUsdPrefill = formatMoneyInputPrefill('125.1250', 'USD', 'vi');
    expect(viUsdPrefill).toBe('125,125');
    expect(validatePositiveMoneyInput(viUsdPrefill, 'USD', { locale: 'vi' })).toEqual({
      ok: true,
      value: '125.125',
    });
    expect(computeWorkOrderVatAndGross(viUsdPrefill, '10%', 'USD', 'vi')).toEqual({
      net: '125.125',
      vat: '12.51',
      gross: '137.635',
    });
    expect(formatQuantityCompact('12.500000')).toBe('12.5');
    expect(formatQuantityCompact('5.000000')).toBe('5');
    expect(parseDecimalToScaledBigInt('not-a-number', 4)).toBeNull();

    // Regression: vendor claim above agreed amount flags mismatch requiring explicit confirmation
    expect(
      checkWorkOrderAmountMismatch({
        agreedAmount: '15000000.0000',
        claimedAmount: '18000000.0000',
        acceptedAmount: '15000000',
      }).hasMismatch,
    ).toBe(true);
    expect(
      checkWorkOrderAmountMismatch({
        agreedAmount: '15000000.0000',
        claimedAmount: '15000000.0000',
        acceptedAmount: '15000000',
      }).hasMismatch,
    ).toBe(false);
    expect(
      checkWorkOrderAmountMismatch({
        agreedAmount: '15000000.0000',
        claimedAmount: '15000000.0000',
        acceptedAmount: '16000000',
      }).hasMismatch,
    ).toBe(true);
  });

  it('supersedes stale list latestClaimedAmount with freshly fetched detail submissions (#11782)', () => {
    const staleWo = {
      agreedAmount: '15000000.0000',
      latestRoundNo: 1,
      latestClaimedAmount: '15000000.0000',
    };

    // Unloaded detail or empty submissions fall back cleanly to the list snapshot.
    expect(resolveEffectiveWorkOrderClaimedAmount(staleWo, null)).toBe('15000000.0000');
    expect(resolveEffectiveWorkOrderClaimedAmount(staleWo, undefined)).toBe('15000000.0000');
    expect(
      resolveEffectiveWorkOrderClaimedAmount(staleWo, {
        latestRoundNo: 0,
        latestClaimedAmount: null,
        submissions: [],
      }),
    ).toBe('15000000.0000');
    expect(
      resolveEffectiveWorkOrderClaimedAmount(
        { latestRoundNo: 0, latestClaimedAmount: null },
        null,
      ),
    ).toBeNull();

    // Fresh detail with a newer vendor submission (round 2) supersedes stale round 1 list amount
    // regardless of submission array ordering, and surfaces mismatch when accepting agreed amount.
    const freshDetailDesc = {
      latestRoundNo: 2,
      latestClaimedAmount: '18500000.2500',
      submissions: [
        { roundNo: 2, claimedAmount: '18500000.2500' },
        { roundNo: 1, claimedAmount: '15000000.0000' },
      ],
    };
    const freshDetailAsc = {
      latestRoundNo: 2,
      latestClaimedAmount: '18500000.2500',
      submissions: [
        { roundNo: 1, claimedAmount: '15000000.0000' },
        { roundNo: 2, claimedAmount: '18500000.2500' },
      ],
    };
    const effectiveDesc = resolveEffectiveWorkOrderClaimedAmount(staleWo, freshDetailDesc);
    const effectiveAsc = resolveEffectiveWorkOrderClaimedAmount(staleWo, freshDetailAsc);
    expect(effectiveDesc).toBe('18500000.2500');
    expect(effectiveAsc).toBe('18500000.2500');
    expect(
      checkWorkOrderAmountMismatch({
        agreedAmount: staleWo.agreedAmount,
        claimedAmount: effectiveDesc,
        acceptedAmount: '15000000',
      }),
    ).toEqual({
      hasMismatch: true,
      agreedAmount: '15000000.0000',
      claimedAmount: '18500000.2500',
      acceptedAmount: '15000000',
    });

    // Reverse case: vendor revised an inflated round 1 claim down to match agreed amount in round 2.
    const resolvedRevised = resolveEffectiveWorkOrderClaimedAmount(
      { latestRoundNo: 1, latestClaimedAmount: '18000000.0000' },
      {
        latestRoundNo: 2,
        latestClaimedAmount: '15000000.0000',
        submissions: [
          { roundNo: 2, claimedAmount: '15000000.0000' },
          { roundNo: 1, claimedAmount: '18000000.0000' },
        ],
      },
    );
    expect(resolvedRevised).toBe('15000000.0000');
    expect(
      checkWorkOrderAmountMismatch({
        agreedAmount: '15000000.0000',
        claimedAmount: resolvedRevised,
        acceptedAmount: '15000000',
      }).hasMismatch,
    ).toBe(false);

    // First submission arriving after an initial null list snapshot is picked up immediately.
    expect(
      resolveEffectiveWorkOrderClaimedAmount(
        { latestRoundNo: 0, latestClaimedAmount: null },
        {
          latestRoundNo: 1,
          latestClaimedAmount: '16250000.0000',
          submissions: [{ roundNo: 1, claimedAmount: '16250000.0000' }],
        },
      ),
    ).toBe('16250000.0000');

    // Guard against regressing to an older cached detail after pull-to-refresh updates the list.
    expect(
      resolveEffectiveWorkOrderClaimedAmount(
        { latestRoundNo: 2, latestClaimedAmount: '20000000.0000' },
        {
          latestRoundNo: 1,
          latestClaimedAmount: '15000000.0000',
          submissions: [{ roundNo: 1, claimedAmount: '15000000.0000' }],
        },
      ),
    ).toBe('20000000.0000');

    // Syncing fresh detail into the in-memory snapshot updates safe fields only and ignores older details.
    const baseSnapshot = makeProjectSnapshot();
    const freshDetailPayload = {
      id: WO_1_ID,
      projectId: PROJECT_1_ID,
      taskId: null,
      milestoneId: null,
      budgetLineId: null,
      vendorPartyId: '01950000-0000-7000-8000-000000000999',
      vendorName: 'Tran Electrical Co',
      vendorKind: 'company' as const,
      vendorContact: 'private-detail@vendor.test',
      vendorTaxCode: '0109998888',
      title: 'Main electrical panel wiring',
      scopeMd: 'Private scope detail',
      agreedAmount: '15000000.0000',
      currency: 'VND' as const,
      vatRate: '10%' as const,
      dueOn: '2026-12-30',
      status: 'submitted' as const,
      acceptedAmount: null,
      acceptedVatAmount: null,
      acceptedAt: null,
      acceptedBy: null,
      expenseId: null,
      financeProposalId: null,
      payableStatus: 'none' as const,
      hasActiveLink: true,
      linkExpiresAt: null,
      linkRevokedAt: null,
      latestRoundNo: 2,
      latestClaimedAmount: '18500000.0000',
      pitReminderRequired: true,
      createdBy: USER_1_ID,
      createdAt: '2026-12-20T09:00:00Z',
      updatedAt: '2026-12-21T10:00:00Z',
      submissions: [
        {
          id: '01950000-0000-7000-8000-000000000622',
          workOrderId: WO_1_ID,
          roundNo: 2,
          claimedAmount: '18500000.0000',
          deliveryNote: 'Updated round 2 claim',
          deliverableLinks: [],
          bankInfo: { bankName: 'VCB', accountNumber: '9988776655', accountHolder: 'Vendor' },
          invoiceRef: null,
          submitterName: null,
          tainted: true as const,
          decision: 'pending' as const,
          decisionNote: null,
          decidedBy: null,
          decidedAt: null,
          createdAt: '2026-12-21T10:00:00Z',
          attachments: [],
        },
      ],
      unattachedAttachments: [],
      financeProposalLive: null,
      financeEnabled: true,
    };

    const synced = syncWorkOrderDetailIntoSnapshot(baseSnapshot, freshDetailPayload);
    expect(synced?.workOrders[0]?.latestRoundNo).toBe(2);
    expect(synced?.workOrders[0]?.latestClaimedAmount).toBe('18500000.0000');
    expect(synced?.workOrders[0]?.pitReminderRequired).toBe(true);
    expect(synced?.workOrders[0]?.hasVendorParty).toBe(true);
    const serializedSynced = JSON.stringify(synced);
    expect(serializedSynced).not.toContain('9988776655');
    expect(serializedSynced).not.toContain('private-detail@vendor.test');

    // Older detail (round 1) must never overwrite a newer round 2 snapshot entry.
    const olderIgnored = syncWorkOrderDetailIntoSnapshot(synced, {
      ...freshDetailPayload,
      latestRoundNo: 1,
      latestClaimedAmount: '15000000.0000',
      updatedAt: '2026-12-20T09:00:00Z',
      submissions: [{ ...freshDetailPayload.submissions[0]!, roundNo: 1, claimedAmount: '15000000.0000' }],
    });
    expect(olderIgnored).toBe(synced);

    // Same-round older updatedAt and cross-project details must also be ignored.
    const olderSameRoundIgnored = syncWorkOrderDetailIntoSnapshot(synced, {
      ...freshDetailPayload,
      updatedAt: '2026-12-21T09:00:00Z',
    });
    expect(olderSameRoundIgnored).toBe(synced);
    const crossProjectIgnored = syncWorkOrderDetailIntoSnapshot(synced, {
      ...freshDetailPayload,
      projectId: '01950000-0000-7000-8000-000000000599',
    });
    expect(crossProjectIgnored).toBe(synced);

    // Status transition from sent -> submitted updates workOrdersSummary open/submitted counts and agreed total.
    const sentSnapshot: CachedProjectFieldOpsSnapshot = {
      ...baseSnapshot,
      workOrders: [
        {
          ...baseSnapshot.workOrders[0]!,
          status: 'sent',
          agreedAmount: '15000000.0000',
          vatRate: '10%',
          latestRoundNo: 0,
          latestClaimedAmount: null,
          hasVendorParty: false,
        },
      ],
      workOrdersSummary: {
        totalCount: 1,
        openCount: 1,
        submittedCount: 0,
        acceptedCount: 0,
        agreedTotalByCurrency: { VND: '15000000.0000' },
        acceptedTotalByCurrency: {},
      },
    };
    const syncedFromSent = syncWorkOrderDetailIntoSnapshot(sentSnapshot, {
      ...freshDetailPayload,
      agreedAmount: '16000000.0000',
      vatRate: '8%',
      status: 'submitted',
    });
    expect(syncedFromSent?.workOrders[0]?.status).toBe('submitted');
    expect(syncedFromSent?.workOrders[0]?.vatRate).toBe('8%');
    expect(syncedFromSent?.workOrders[0]?.agreedAmount).toBe('16000000.0000');
    expect(syncedFromSent?.workOrdersSummary.openCount).toBe(0);
    expect(syncedFromSent?.workOrdersSummary.submittedCount).toBe(1);
    expect(syncedFromSent?.workOrdersSummary.agreedTotalByCurrency['VND']).toBe('16000000');

    // Re-seeding accept form from fresh detail updates untouched vatRate, agreedAmount, and vendor flags
    // while preserving any field the manager already edited since opening.
    const reseededClean = reseedWorkOrderAcceptFormFromDetail(
      {
        amount: '15000000',
        vatRate: '10%',
        createPayable: true,
        createVendorIfMissing: true,
      },
      {
        amount: false,
        vatRate: false,
        createPayable: false,
        createVendorIfMissing: false,
      },
      {
        agreedAmount: '16000000.0000',
        currency: 'VND',
        vatRate: '8%',
        vendorPartyId: '01950000-0000-7000-8000-000000000999',
      },
      { financeEnabled: true, locale: 'vi' },
    );
    expect(reseededClean).toEqual({
      amount: '16000000',
      vatRate: '8%',
      createPayable: true,
      createVendorIfMissing: false,
    });
    const reseededDirty = reseedWorkOrderAcceptFormFromDetail(
      {
        amount: '15500000',
        vatRate: '5%',
        createPayable: false,
        createVendorIfMissing: true,
      },
      {
        amount: true,
        vatRate: true,
        createPayable: true,
        createVendorIfMissing: false,
      },
      {
        agreedAmount: '16000000.0000',
        currency: 'VND',
        vatRate: '8%',
        vendorPartyId: '01950000-0000-7000-8000-000000000999',
      },
      { financeEnabled: true, locale: 'vi' },
    );
    expect(reseededDirty).toEqual({
      amount: '15500000',
      vatRate: '5%',
      createPayable: false,
      createVendorIfMissing: false,
    });

    // Mismatch confirmation key invalidates automatically whenever round, agreed, claimed, or accepted changes.
    expect(resolveEffectiveWorkOrderRoundNo({ latestRoundNo: 1 }, freshDetailDesc)).toBe(2);
    expect(
      resolveEffectiveWorkOrderRoundNo(
        { latestRoundNo: 2 },
        { latestRoundNo: 1, submissions: [{ roundNo: 1, claimedAmount: '15000000' }] },
      ),
    ).toBe(2);
    const keyBase = buildWorkOrderMismatchConfirmationKey({
      workOrderId: WO_1_ID,
      roundNo: 1,
      agreedAmount: '15000000.0000',
      claimedAmount: '18000000.0000',
      acceptedAmount: '15000000',
    });
    const keyEquivalentDecimal = buildWorkOrderMismatchConfirmationKey({
      workOrderId: WO_1_ID,
      roundNo: 1,
      agreedAmount: '15000000',
      claimedAmount: '18000000',
      acceptedAmount: '15000000.0000',
    });
    expect(keyEquivalentDecimal).toBe(keyBase);
    expect(
      buildWorkOrderMismatchConfirmationKey({
        workOrderId: WO_1_ID,
        roundNo: 2,
        agreedAmount: '15000000.0000',
        claimedAmount: '18000000.0000',
        acceptedAmount: '15000000',
      }),
    ).not.toBe(keyBase);
    expect(
      buildWorkOrderMismatchConfirmationKey({
        workOrderId: WO_1_ID,
        roundNo: 1,
        agreedAmount: '16000000.0000',
        claimedAmount: '18000000.0000',
        acceptedAmount: '15000000',
      }),
    ).not.toBe(keyBase);
    expect(
      buildWorkOrderMismatchConfirmationKey({
        workOrderId: WO_1_ID,
        roundNo: 1,
        agreedAmount: '15000000.0000',
        claimedAmount: '19000000.0000',
        acceptedAmount: '15000000',
      }),
    ).not.toBe(keyBase);

    // Per-work-order detail sequence fence: completing/invalidating A while B's detail is loading
    // must invalidate only A and keep B's in-flight detail token valid; invalidateAll clears both
    // without reusing sequence numbers.
    const fence = createWorkOrderDetailSeqFence();
    const woBId = '01950000-0000-7000-8000-000000000602';
    const seqA = fence.next(WO_1_ID);
    const seqB = fence.next(woBId);
    fence.invalidate(WO_1_ID);
    expect(fence.isCurrent(WO_1_ID, seqA)).toBe(false);
    expect(fence.isCurrent(woBId, seqB)).toBe(true);
    fence.invalidateAll();
    expect(fence.isCurrent(woBId, seqB)).toBe(false);
    const seqBAfterReset = fence.next(woBId);
    expect(seqBAfterReset).toBeGreaterThan(seqB);
    expect(fence.isCurrent(woBId, seqB)).toBe(false);
    expect(fence.isCurrent(woBId, seqBAfterReset)).toBe(true);

    // Detail-load readiness gate blocks Accept when offline, loading, failed, or unloaded.
    expect(
      canAcceptWorkOrderWithDetailState({
        isReadOnly: false,
        isLoadingDetail: false,
        hasDetailLoadError: false,
        hasLoadedDetail: true,
      }),
    ).toBe(true);
    expect(
      canAcceptWorkOrderWithDetailState({
        isReadOnly: false,
        isLoadingDetail: true,
        hasDetailLoadError: false,
        hasLoadedDetail: true,
      }),
    ).toBe(false);
    expect(
      canAcceptWorkOrderWithDetailState({
        isReadOnly: false,
        isLoadingDetail: false,
        hasDetailLoadError: true,
        hasLoadedDetail: true,
      }),
    ).toBe(false);
    expect(
      canAcceptWorkOrderWithDetailState({
        isReadOnly: false,
        isLoadingDetail: false,
        hasDetailLoadError: false,
        hasLoadedDetail: false,
      }),
    ).toBe(false);
    expect(
      canAcceptWorkOrderWithDetailState({
        isReadOnly: true,
        isLoadingDetail: false,
        hasDetailLoadError: false,
        hasLoadedDetail: true,
      }),
    ).toBe(false);

    // Loaded detail followed by a newer list snapshot (higher round or same round with later updatedAt)
    // marks the cached detail stale so Accept stays blocked until detail is refetched.
    const olderLoadedDetail = {
      ...freshDetailPayload,
      status: 'sent' as const,
      vatRate: '10%' as const,
      latestRoundNo: 0,
      latestClaimedAmount: null,
      updatedAt: '2026-12-20T09:00:00Z',
      submissions: [],
    };
    const newerRoundListWo = {
      latestRoundNo: 1,
      updatedAt: '2026-12-21T08:00:00Z',
    };
    expect(isWorkOrderDetailAtLeastAsFresh(newerRoundListWo, olderLoadedDetail)).toBe(false);
    expect(
      canAcceptWorkOrderWithDetailState({
        isReadOnly: false,
        isLoadingDetail: false,
        hasDetailLoadError: false,
        hasLoadedDetail: isWorkOrderDetailAtLeastAsFresh(newerRoundListWo, olderLoadedDetail),
      }),
    ).toBe(false);
    const sameRoundLaterUpdatedWo = {
      latestRoundNo: 2,
      updatedAt: '2026-12-21T12:00:00Z',
    };
    expect(isWorkOrderDetailAtLeastAsFresh(sameRoundLaterUpdatedWo, freshDetailPayload)).toBe(
      false,
    );
    expect(
      canAcceptWorkOrderWithDetailState({
        isReadOnly: false,
        isLoadingDetail: false,
        hasDetailLoadError: false,
        hasLoadedDetail: isWorkOrderDetailAtLeastAsFresh(
          sameRoundLaterUpdatedWo,
          freshDetailPayload,
        ),
      }),
    ).toBe(false);

    // Older in-flight list response arriving after a newer detail fetch cannot undo the synced detail,
    // while a genuinely newer list response is preserved intact.
    const reconciledOlderList = reconcileSnapshotWithLoadedWorkOrderDetails(sentSnapshot, {
      [WO_1_ID]: {
        ...freshDetailPayload,
        agreedAmount: '16000000.0000',
        vatRate: '8%',
        status: 'submitted',
      },
    });
    expect(reconciledOlderList.workOrders[0]?.status).toBe('submitted');
    expect(reconciledOlderList.workOrders[0]?.vatRate).toBe('8%');
    expect(reconciledOlderList.workOrders[0]?.latestClaimedAmount).toBe('18500000.0000');
    expect(reconciledOlderList.workOrdersSummary.openCount).toBe(0);
    expect(reconciledOlderList.workOrdersSummary.submittedCount).toBe(1);

    const reconciledNewerList = reconcileSnapshotWithLoadedWorkOrderDetails(reconciledOlderList, {
      [WO_1_ID]: olderLoadedDetail,
    });
    expect(reconciledNewerList).toBe(reconciledOlderList);
  });

  it('validates Vietnamese VND thousands separators, currency-aware amounts, quantities, exchange rates, dates, and accounting codes strictly', () => {
    // Locale-strict VND thousands separators: dots only in vi, commas only in en
    expect(validatePositiveMoneyInput('500.000', 'VND', { locale: 'vi' })).toEqual({ ok: true, value: '500000' });
    expect(validatePositiveMoneyInput('1.500', 'VND', { locale: 'vi' })).toEqual({ ok: true, value: '1500' });
    expect(validatePositiveMoneyInput('1.500.000', 'VND', { locale: 'vi' })).toEqual({ ok: true, value: '1500000' });
    expect(validatePositiveMoneyInput('500,000', 'VND', { locale: 'vi' }).ok).toBe(false);
    expect(validatePositiveMoneyInput('500,000', 'VND', { locale: 'en' })).toEqual({ ok: true, value: '500000' });
    expect(validatePositiveMoneyInput('1,500,000', 'VND', { locale: 'en' })).toEqual({ ok: true, value: '1500000' });
    expect(validatePositiveMoneyInput('500.000', 'VND', { locale: 'en' }).ok).toBe(false);
    expect(validatePositiveMoneyInput('5000000.0000', 'VND', { locale: 'vi' })).toEqual({ ok: true, value: '5000000' });
    expect(validatePositiveMoneyInput('5000000.0000', 'VND', { locale: 'en' })).toEqual({ ok: true, value: '5000000' });
    expect(validatePositiveMoneyInput('1.5', 'VND', { locale: 'vi' }).ok).toBe(false);
    expect(validatePositiveMoneyInput('500.25', 'VND', { locale: 'en' }).ok).toBe(false);

    // Material unitCost allows 0..4 decimals in all currencies (including VND) matching zProjectMaterialUnitCostInput
    expect(validateMaterialUnitCostInput('0', 'vi')).toEqual({ ok: true, value: '0' });
    expect(validateMaterialUnitCostInput('0,5', 'vi')).toEqual({ ok: true, value: '0.5' });
    expect(validateMaterialUnitCostInput('95000', 'vi')).toEqual({ ok: true, value: '95000' });
    expect(validateMaterialUnitCostInput('1.250', 'vi').ok).toBe(false);
    expect(validateMaterialUnitCostInput('0.5', 'en')).toEqual({ ok: true, value: '0.5' });
    expect(validateMaterialUnitCostInput('0,5', 'en').ok).toBe(false);
    expect(validateMaterialUnitCostInput('1,250', 'en').ok).toBe(false);

    // FX currencies accept up to 4 decimal places; commas are strictly rejected in en
    expect(validatePositiveMoneyInput('1500000.25', 'USD', { locale: 'en' })).toEqual({
      ok: true,
      value: '1500000.25',
    });
    expect(validatePositiveMoneyInput('2,5', 'USD', { locale: 'vi' })).toEqual({
      ok: true,
      value: '2.5',
    });
    expect(validatePositiveMoneyInput('2,5', 'USD', { locale: 'en' }).ok).toBe(false);
    expect(validatePositiveMoneyInput('1,25', 'USD', { locale: 'en' }).ok).toBe(false);
    expect(validatePositiveMoneyInput('0', 'USD').ok).toBe(false);
    expect(validatePositiveMoneyInput('-500', 'USD').ok).toBe(false);

    // Quantities and FX rates accept Vietnamese comma decimals ("2,5"), reject ambiguous "1.500" in vi, and reject commas in en
    expect(validatePositiveQuantityInput('2,5', 'vi')).toEqual({ ok: true, value: '2.5' });
    expect(validatePositiveQuantityInput('2,5', 'en').ok).toBe(false);
    expect(validatePositiveQuantityInput('0,125', 'vi')).toEqual({ ok: true, value: '0.125' });
    expect(validatePositiveQuantityInput('1.500', 'vi').ok).toBe(false);
    expect(validatePositiveQuantityInput('1.5', 'vi')).toEqual({ ok: true, value: '1.5' });
    expect(validatePositiveQuantityInput('0.000001', 'en')).toEqual({ ok: true, value: '0.000001' });
    expect(validatePositiveQuantityInput('0', 'vi').ok).toBe(false);
    expect(validateFieldOpsExchangeRate('25400,5', 'vi')).toEqual({ ok: true, value: '25400.5' });
    expect(validateFieldOpsExchangeRate('25400,5', 'en').ok).toBe(false);
    expect(validateFieldOpsExchangeRate('1.500', 'vi').ok).toBe(false);
    expect(validateFieldOpsExchangeRate('25400.5', 'en')).toEqual({ ok: true, value: '25400.5' });
    expect(validateFieldOpsExchangeRate('0', 'vi').ok).toBe(false);
    expect(validateLocalDateYmd('2026-12-22').ok).toBe(true);
    expect(validateLocalDateYmd('2026-02-30').ok).toBe(false);
    expect(validateAccountCodeInput('1111')).toEqual({ ok: true, value: '1111' });
    expect(validateAccountCodeInput('1121.vcb')).toEqual({ ok: true, value: '1121.VCB' });
    expect(validateAccountCodeInput('1234567890.SUBACCOUNT1234567890').ok).toBe(true);
    expect(validateAccountCodeInput('1121.bad-tag').ok).toBe(false);
    expect(validateAccountCodeInput('bad code!').ok).toBe(false);
  });

  it('reuses idempotencyKey across retry after lost response and mints a new key when payload changes', async () => {
    const crypto = counterCrypto();
    const registry = createFieldOpsIdempotencyRegistry(crypto);
    const key1 = registry.getOrCreate('ca:create', '{"amount":"500000"}');
    const keyRetry = registry.getOrCreate('ca:create', '{"amount":"500000"}');
    expect(keyRetry).toBe(key1);
    expect(shouldRetainIdempotencyKeyAfterError('offline')).toBe(true);
    expect(shouldRetainIdempotencyKeyAfterError('generic')).toBe(true);
    expect(shouldRetainIdempotencyKeyAfterError('validation')).toBe(false);

    // Lost response retry test through createCashAdvanceOnServer
    const createMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('Network request failed'))
      .mockResolvedValueOnce({
        advance: { ...makeProjectSnapshot().cashAdvances[0]! },
        marginSummary: {} as never,
      });
    const client = makeFakeClient({ cashAdvances: { create: createMock } });
    const firstAttempt = await createCashAdvanceOnServer({
      client,
      crypto,
      projectId: PROJECT_1_ID,
      recipientName: 'Nguyen Van An',
      advanceDate: '2026-12-22',
      amount: '500.000',
      currency: 'VND',
      purpose: 'Site supplies',
      idempotencyKey: key1,
    });
    expect(firstAttempt.ok).toBe(false);
    if (!firstAttempt.ok) expect(firstAttempt.kind).toBe('offline');

    const secondAttempt = await createCashAdvanceOnServer({
      client,
      crypto,
      projectId: PROJECT_1_ID,
      recipientName: 'Nguyen Van An',
      advanceDate: '2026-12-22',
      amount: '500.000',
      currency: 'VND',
      purpose: 'Site supplies',
      idempotencyKey: registry.getOrCreate('ca:create', '{"amount":"500000"}'),
    });
    expect(secondAttempt.ok).toBe(true);
    expect(createMock).toHaveBeenCalledTimes(2);
    expect(createMock.mock.calls[0]?.[0]?.idempotencyKey).toBe(key1);
    expect(createMock.mock.calls[1]?.[0]?.idempotencyKey).toBe(key1);
    expect(createMock.mock.calls[1]?.[0]?.amount).toBe('500000');

    // Changing payload mints a fresh key to avoid IDEMPOTENCY_MISMATCH
    const keyChanged = registry.getOrCreate('ca:create', '{"amount":"600000"}');
    expect(keyChanged).not.toBe(key1);
    expect(shouldRetainIdempotencyKeyAfterError('generic', 'IDEMPOTENCY_MISMATCH')).toBe(false);

    // Scoped process store survives sheet remount and clears on org switch / sign-out
    const scoped = createScopedFieldOpsIdempotencyStore();
    const sKey1 = scoped.getOrCreate('s|orgA|u1|p1', 'ca:create', '{"a":1}', crypto);
    expect(scoped.getOrCreate('s|orgA|u1|p1', 'ca:create', '{"a":1}', crypto)).toBe(sKey1);
    scoped.clearAll();
    expect(scoped.getOrCreate('s|orgA|u1|p1', 'ca:create', '{"a":1}', crypto)).not.toBe(sKey1);
  });
});

describe('Single-flight action lock (#11749)', () => {
  it('blocks duplicate concurrent keys while allowing distinct actions', () => {
    const lock = createFieldOpsActionLock();
    expect(lock.tryAcquire('wo:accept:1')).toBe(true);
    expect(lock.tryAcquire('wo:accept:1')).toBe(false);
    expect(lock.isBusy('wo:accept:1')).toBe(true);
    expect(lock.tryAcquire('ca:create')).toBe(true);
    expect(lock.hasAnyBusy()).toBe(true);
    lock.release('wo:accept:1');
    expect(lock.isBusy('wo:accept:1')).toBe(false);
    expect(lock.tryAcquire('wo:accept:1')).toBe(true);
  });
});

describe('Encrypted Keychain-chunked Field Ops Cache & Session Wipe (#11749)', () => {
  it('enforces strict (serverUrl, orgId, userId) scoping, chunks within Keychain byte limit, and strips sensitive fields', async () => {
    const store = memoryStore();
    const cache = createTeamworkFieldOpsCache(store);
    const snap = makeProjectSnapshot();

    // Inject sensitive fields onto raw object to verify sanitizer strips them.
    const dirty = {
      ...snap,
      workOrders: [
        {
          ...snap.workOrders[0]!,
          bankInfo: { bankName: 'VCB', accountNumber: '0123456789', accountHolder: 'Vendor' },
          vendorContact: 'private@vendor.example.com',
          vendorTaxCode: '0101234567',
          magicUrl: 'https://app.ludy.vn/-/work-order#secret',
        },
      ],
    };
    const sanitized = sanitizeProjectFieldOpsSnapshot(dirty);
    expect(sanitized).not.toBeNull();
    const serializedSanitized = JSON.stringify(sanitized);
    expect(serializedSanitized).not.toContain('0123456789');
    expect(serializedSanitized).not.toContain('private@vendor.example.com');
    expect(serializedSanitized).not.toContain('0101234567');
    expect(serializedSanitized).not.toContain('work-order#secret');

    const saved = await cache.saveProject(
      { serverUrl: SERVER, orgId: ORG_A_ID, orgSlug: 'org-a', userId: USER_1_ID },
      snap,
    );
    expect(saved?.projects).toHaveLength(1);

    for (const value of store.data.values()) {
      expect(encoder.encode(value).length).toBeLessThanOrEqual(MAX_FIELD_OPS_CACHE_CHUNK_BYTES);
    }

    // Matching scope loads cleanly
    const loaded = await cache.loadProject(
      { serverUrl: SERVER, orgId: ORG_A_ID, userId: USER_1_ID },
      PROJECT_1_ID,
    );
    expect(loaded?.projectId).toBe(PROJECT_1_ID);

    // Wrong org, wrong user, wrong server all return null
    expect(
      await cache.loadProject({ serverUrl: SERVER, orgId: ORG_B_ID, userId: USER_1_ID }, PROJECT_1_ID),
    ).toBeNull();
    expect(
      await cache.loadProject({ serverUrl: SERVER, orgId: ORG_A_ID, userId: USER_2_ID }, PROJECT_1_ID),
    ).toBeNull();
    expect(
      await cache.loadProject(
        { serverUrl: 'https://other.ludy.vn', orgId: ORG_A_ID, userId: USER_1_ID },
        PROJECT_1_ID,
      ),
    ).toBeNull();

    // Verified slug lookup works only for matching user/slug
    const bySlug = await cache.loadByVerifiedSlug(SERVER, 'org-a', USER_1_ID);
    expect(bySlug?.orgId).toBe(ORG_A_ID);
    expect(await cache.loadByVerifiedSlug(SERVER, 'org-b', USER_1_ID)).toBeNull();
    expect(await cache.loadByVerifiedSlug(SERVER, 'org-a', USER_2_ID)).toBeNull();
  });

  it('enforces bounded LRU retention and epoch fencing against stale writes after clear()', async () => {
    const store = memoryStore();
    const cache = createTeamworkFieldOpsCache(store);
    const scope = { serverUrl: SERVER, orgId: ORG_A_ID, orgSlug: 'org-a', userId: USER_1_ID };

    for (let i = 1; i <= MAX_CACHED_FIELD_OPS_PROJECTS + 2; i += 1) {
      const pid = `01950000-0000-7000-8000-00000000050${i}`;
      await cache.saveProject(scope, makeProjectSnapshot(pid, 1_770_000_000_000 + i * 1000));
    }
    const full = await cache.load(scope);
    expect(full?.projects).toHaveLength(MAX_CACHED_FIELD_OPS_PROJECTS);

    const epochBeforeClear = cache.epoch();
    await cache.clear();
    expect(store.data.size).toBe(0);

    // Stale write with old epoch must be dropped
    const staleRes = await cache.saveProject(scope, makeProjectSnapshot(), {
      expectedEpoch: epochBeforeClear,
    });
    expect(staleRes).toBeNull();
    expect(store.data.size).toBe(0);
  });

  it('preserves cache across silent bindUser + lock -> offline unlock, and wipes on org switch, user switch, and sign-out', async () => {
    let currentState: SessionState = {
      status: 'active',
      serverUrl: SERVER,
      orgSlug: 'org-a',
    };
    let currentUserId: string | null = null;
    const listeners = new Set<() => void>();
    const fakeSession = {
      state: () => currentState,
      boundUserId: () => currentUserId,
      subscribe: (fn: () => void) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    };
    const clearSpy = vi.fn(async () => undefined);
    const unsub = bindFieldOpsCacheSessionWipe(fakeSession, { clear: clearSpy });

    // Silent bindUser followed by lock -> offline unlock MUST NOT falsely wipe offline cache
    currentUserId = USER_1_ID;
    currentState = { status: 'locked', serverUrl: SERVER };
    listeners.forEach((fn) => fn());
    currentState = { status: 'active', serverUrl: SERVER, orgSlug: 'org-a', readOnly: true };
    listeners.forEach((fn) => fn());
    expect(clearSpy).toHaveBeenCalledTimes(0);

    // Org switch wipes cache
    currentState = { status: 'active', serverUrl: SERVER, orgSlug: 'org-b' };
    listeners.forEach((fn) => fn());
    expect(clearSpy).toHaveBeenCalledTimes(1);

    // Sign out wipes cache
    currentState = { status: 'signed-out', notice: null };
    currentUserId = null;
    listeners.forEach((fn) => fn());
    expect(clearSpy).toHaveBeenCalledTimes(2);

    unsub();
  });

  it('removes fixed cache keys in clear() even when Keychain readMeta/readStage throws', async () => {
    const removed: string[] = [];
    const brokenStore = {
      get: vi.fn(async () => {
        throw new Error('Keychain unavailable');
      }),
      set: vi.fn(async () => undefined),
      remove: vi.fn(async (key: string) => {
        removed.push(key);
      }),
    };
    const cache = createTeamworkFieldOpsCache(brokenStore);
    await expect(cache.clear()).resolves.toBeUndefined();
    expect(removed).toContain('ludy.teamwork.fieldOps.meta.v1');
    expect(removed).toContain('ludy.teamwork.fieldOps.stage.v1');
    expect(removed).toContain('ludy.teamwork.fieldOps.org.v1');
  });

  it('merges partial server loads with previous valid snapshot instead of overwriting failed sections with empty lists', () => {
    const previous = makeProjectSnapshot();
    const partialIncoming: CachedProjectFieldOpsSnapshot = {
      ...previous,
      savedAt: previous.savedAt + 10_000,
      cashAdvances: [],
      cashAdvancesTotal: 0,
      cashAdvancesSummary: {
        totalAdvancedAmount: '0',
        totalSettledExpenseAmount: '0',
        totalReturnedCashAmount: '0',
        totalOverspendAmount: '0',
        openAdvanceAmount: '0',
        openAdvanceCount: 0,
        overdueOpenCount: 0,
      },
    };
    const merged = mergePartialFieldOpsSnapshot(previous, partialIncoming, {
      workOrders: false,
      cashAdvances: true,
      materials: false,
    });
    expect(merged.cashAdvances).toHaveLength(1);
    expect(merged.cashAdvancesSummary.totalAdvancedAmount).toBe('5000000.0000');

    // When materials fails, previous canDirectStockWrite & bookCurrency are preserved;
    // when both cashAdvances and materials fail, previous projectCurrency/canManage/canWrite are preserved.
    const usdPrev: CachedProjectFieldOpsSnapshot = {
      ...previous,
      projectCurrency: 'USD',
      bookCurrency: 'USD',
      canManage: true,
      canWrite: true,
      canDirectStockWrite: true,
    };
    const bothFailedIncoming: CachedProjectFieldOpsSnapshot = {
      ...previous,
      projectCurrency: 'VND',
      bookCurrency: null,
      canManage: false,
      canWrite: false,
      canDirectStockWrite: false,
      cashAdvances: [],
      materials: [],
    };
    const mergedBoth = mergePartialFieldOpsSnapshot(usdPrev, bothFailedIncoming, {
      workOrders: false,
      cashAdvances: true,
      materials: true,
    });
    expect(mergedBoth.projectCurrency).toBe('USD');
    expect(mergedBoth.bookCurrency).toBe('USD');
    expect(mergedBoth.canManage).toBe(true);
    expect(mergedBoth.canWrite).toBe(true);
    expect(mergedBoth.canDirectStockWrite).toBe(true);
  });

  it('sends explicit syncFinanceStock: false on void after a materials-only partial failure', async () => {
    const client = makeFakeClient();
    const crypto = counterCrypto();
    const stepUp = makeStepUpGate('allow');
    const canDirectStockWrite = false;
    const matSyncStock = defaultMaterialSyncStockForReturnKind('void', 'finance_stock', canDirectStockWrite);
    expect(matSyncStock).toBe(false);

    const res = await returnProjectMaterialOnServer({
      client,
      stepUp,
      crypto,
      projectId: PROJECT_1_ID,
      issueId: MAT_1_ID,
      returnKind: 'void',
      returnedOn: '2026-12-22',
      syncFinanceStock: canDirectStockWrite && matSyncStock,
      stepUpPrompt: 'Verify void',
    });
    expect(res.ok).toBe(true);
    expect(client.projects.materials.returnMaterial).toHaveBeenCalledWith(
      expect.objectContaining({
        returnKind: 'void',
        syncFinanceStock: false,
      }),
    );
  });

  it('purges cached project on forbidden/not-found, clears scope on auth/module-disabled, and swallows rejecting store errors', async () => {
    const store = memoryStore();
    const cache = createTeamworkFieldOpsCache(store);
    const scope = { serverUrl: SERVER, orgId: ORG_A_ID, userId: USER_1_ID };

    await cache.saveProject({ ...scope, orgSlug: 'org-a' }, makeProjectSnapshot(PROJECT_1_ID));
    expect(await cache.loadProject(scope, PROJECT_1_ID)).not.toBeNull();

    // Forbidden removes project snapshot from Keychain
    expect(
      await purgeFieldOpsCacheOnError({
        kind: 'forbidden',
        cache,
        scope,
        projectId: PROJECT_1_ID,
      }),
    ).toBe('project');
    expect(await cache.loadProject(scope, PROJECT_1_ID)).toBeNull();

    // Auth error clears full scope
    await cache.saveProject({ ...scope, orgSlug: 'org-a' }, makeProjectSnapshot(PROJECT_1_ID));
    expect(
      await purgeFieldOpsCacheOnError({
        kind: 'auth',
        cache,
        scope,
        projectId: PROJECT_1_ID,
      }),
    ).toBe('scope');
    expect(await cache.load(scope)).toBeNull();

    // Rejecting Keychain store never throws out of purgeFieldOpsCacheOnError
    const rejectingCache = {
      removeProject: vi.fn(async () => {
        throw new Error('Keychain locked');
      }),
      clearScope: vi.fn(async () => {
        throw new Error('Keychain locked');
      }),
    };
    await expect(
      purgeFieldOpsCacheOnError({
        kind: 'forbidden',
        cache: rejectingCache,
        scope,
        projectId: PROJECT_1_ID,
      }),
    ).resolves.toBe('none');
  });

  it('defaults material void stock reversal to false while keeping returns synced for direct-stock managers', () => {
    expect(defaultMaterialSyncStockForReturnKind('partial_return', 'finance_stock', true)).toBe(true);
    expect(defaultMaterialSyncStockForReturnKind('full_return', 'finance_stock', true)).toBe(true);
    expect(defaultMaterialSyncStockForReturnKind('void', 'finance_stock', true)).toBe(false);
    expect(defaultMaterialSyncStockForReturnKind('partial_return', 'finance_stock', false)).toBe(false);
    expect(defaultMaterialSyncStockForReturnKind('partial_return', 'manual', true)).toBe(false);
  });
});

describe('Field Ops RPC Loaders, Idempotency Keys, AI-Off Safety, & Step-Up MFA (#11749)', () => {
  it('loads Work Orders, Cash Advances (+ liveFinanceStatus), and Materials with zero AI auto-spend', async () => {
    const client = makeFakeClient();
    const res = await loadProjectFieldOpsFromServer({
      client,
      projectId: PROJECT_1_ID,
      projectName: 'Site Renovation Alpha',
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.partial).toBe(false);
    expect(res.value.workOrders).toHaveLength(1);
    expect(res.value.cashAdvances).toHaveLength(1);
    expect(res.value.cashAdvances[0]?.financeAdvanceProposalStatus).toBe('pending');
    expect(res.value.materials).toHaveLength(1);
    expect(client.projects.workOrders.auditSubmission).not.toHaveBeenCalled();
  });

  it('runs on-demand auditSubmission only when explicitly invoked and works when AI is off', async () => {
    const client = makeFakeClient();
    const res = await auditWorkOrderSubmissionOnServer({
      client,
      projectId: PROJECT_1_ID,
      workOrderId: WO_1_ID,
      locale: 'vi',
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.source).toBe('deterministic');
    expect(res.value.aiState).toBe('off');
    expect(res.value.humanApprovalRequired).toBe(true);
  });

  it('guards Finance handoffs and R2 material writes with StepUpGate and always sends idempotencyKey', async () => {
    const client = makeFakeClient();
    const crypto = counterCrypto();
    const stepUpAllow = makeStepUpGate('allow');
    const stepUpCancel = makeStepUpGate('biometric');
    const stepUpKernelMfa = makeStepUpGate('kernel-step-up');

    // Work Order accept with Finance payable proposal uses StepUpGate + idempotencyKey
    const woAccept = await acceptWorkOrderOnServer({
      client,
      stepUp: stepUpAllow,
      crypto,
      projectId: PROJECT_1_ID,
      workOrderId: WO_1_ID,
      acceptedAmount: '15000000',
      vatRate: '10%',
      createFinancePayableProposal: true,
      stepUpPrompt: 'Verify accept',
    });
    expect(woAccept.ok).toBe(true);
    expect(stepUpAllow.run).toHaveBeenCalledTimes(1);
    expect(client.projects.workOrders.accept).toHaveBeenCalledWith(
      expect.objectContaining({
        idempotencyKey: expect.stringMatching(/^[0-9a-f-]{36}$/i),
      }),
    );

    // Request revision requires note and sends idempotencyKey
    expect(
      (
        await requestWorkOrderRevisionOnServer({
          client,
          crypto,
          projectId: PROJECT_1_ID,
          workOrderId: WO_1_ID,
          decisionNote: '   ',
        })
      ).ok,
    ).toBe(false);
    const revOk = await requestWorkOrderRevisionOnServer({
      client,
      crypto,
      projectId: PROJECT_1_ID,
      workOrderId: WO_1_ID,
      decisionNote: 'Missing test report photo',
    });
    expect(revOk.ok).toBe(true);
    expect(client.projects.workOrders.requestRevision).toHaveBeenCalledWith(
      expect.objectContaining({
        decisionNote: 'Missing test report photo',
        idempotencyKey: expect.stringMatching(/^[0-9a-f-]{36}$/i),
      }),
    );

    // Cash advance create, settleExpense, recordCashReturn all send idempotencyKey
    const caCreate = await createCashAdvanceOnServer({
      client,
      crypto,
      projectId: PROJECT_1_ID,
      recipientName: 'Le Minh',
      advanceDate: '2026-12-22',
      amount: '3000000',
      currency: 'VND',
      purpose: 'Site consumables',
    });
    expect(caCreate.ok).toBe(true);
    expect(client.projects.cashAdvances.create).toHaveBeenCalledWith(
      expect.objectContaining({
        idempotencyKey: expect.stringMatching(/^[0-9a-f-]{36}$/i),
      }),
    );

    const caSettle = await settleCashAdvanceExpenseOnServer({
      client,
      crypto,
      projectId: PROJECT_1_ID,
      advanceId: CA_1_ID,
      category: 'equipment',
      title: 'Drill bits',
      incurredOn: '2026-12-22',
      amount: '450000',
    });
    expect(caSettle.ok).toBe(true);
    expect(client.projects.cashAdvances.settleExpense).toHaveBeenCalledWith(
      expect.objectContaining({
        idempotencyKey: expect.stringMatching(/^[0-9a-f-]{36}$/i),
      }),
    );

    const caReturn = await recordCashAdvanceReturnOnServer({
      client,
      crypto,
      projectId: PROJECT_1_ID,
      advanceId: CA_1_ID,
      returnedOn: '2026-12-22',
      amount: '550000',
    });
    expect(caReturn.ok).toBe(true);
    expect(client.projects.cashAdvances.recordCashReturn).toHaveBeenCalledWith(
      expect.objectContaining({
        idempotencyKey: expect.stringMatching(/^[0-9a-f-]{36}$/i),
      }),
    );

    // Cash advance Finance handoffs go through StepUpGate
    const propAdvCancelled = await proposeFinanceCashAdvanceOnServer({
      client,
      stepUp: stepUpCancel,
      crypto,
      projectId: PROJECT_1_ID,
      advanceId: CA_1_ID,
      stepUpPrompt: 'Verify advance',
    });
    expect(propAdvCancelled).toEqual({
      ok: false,
      kind: 'step-up-cancelled',
      code: 'biometric',
      message: null,
    });
    expect(client.projects.cashAdvances.proposeFinanceAdvance).not.toHaveBeenCalled();

    const propSettleMfa = await proposeFinanceCashAdvanceSettlementOnServer({
      client,
      stepUp: stepUpKernelMfa,
      crypto,
      projectId: PROJECT_1_ID,
      advanceId: CA_1_ID,
      stepUpPrompt: 'Verify settlement',
    });
    expect(propSettleMfa).toEqual({
      ok: false,
      kind: 'mfa',
      code: 'STEP_UP_REQUIRED',
      message: null,
    });

    // R2 Material issue (manual + finance_stock) & returnMaterial require StepUpGate + idempotencyKey
    const matCatalog = await loadMaterialFinanceCatalogFromServer({
      client,
      projectId: PROJECT_1_ID,
    });
    expect(matCatalog.ok).toBe(true);

    const matIssueManual = await issueProjectMaterialOnServer({
      client,
      stepUp: stepUpAllow,
      crypto,
      projectId: PROJECT_1_ID,
      sourceKind: 'manual',
      issuedOn: '2026-12-22',
      quantity: '12.5',
      currency: 'VND',
      itemName: 'PVC Pipe',
      unit: 'm',
      unitCost: '22000',
      locale: 'vi',
      stepUpPrompt: 'Verify issue',
    });
    expect(matIssueManual.ok).toBe(true);
    expect(client.projects.materials.issue).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceKind: 'manual',
        unitCost: '22000',
        idempotencyKey: expect.stringMatching(/^[0-9a-f-]{36}$/i),
      }),
    );

    // Fractional unitCost in VND (e.g. bulk screws priced at 0.5 VND each) is allowed up to 4 decimals
    const matIssueFractionalVnd = await issueProjectMaterialOnServer({
      client,
      stepUp: stepUpAllow,
      crypto,
      projectId: PROJECT_1_ID,
      sourceKind: 'manual',
      issuedOn: '2026-12-22',
      quantity: '1000',
      currency: 'VND',
      itemName: 'M4 Screw',
      unit: 'pcs',
      unitCost: '0,5',
      locale: 'vi',
      stepUpPrompt: 'Verify fractional issue',
    });
    expect(matIssueFractionalVnd.ok).toBe(true);
    expect(client.projects.materials.issue).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sourceKind: 'manual',
        currency: 'VND',
        unitCost: '0.5',
      }),
    );

    const matIssueStock = await issueProjectMaterialOnServer({
      client,
      stepUp: stepUpAllow,
      crypto,
      projectId: PROJECT_1_ID,
      sourceKind: 'finance_stock',
      issuedOn: '2026-12-22',
      quantity: '5',
      financeStockItemId: STOCK_1_ID,
      financeWarehouseId: WH_1_ID,
      stepUpPrompt: 'Verify stock issue',
    });
    expect(matIssueStock.ok).toBe(true);

    // Partial return exceeding net quantity is rejected client-side using BigInt comparison
    const matReturnTooMuch = await returnProjectMaterialOnServer({
      client,
      stepUp: stepUpAllow,
      crypto,
      projectId: PROJECT_1_ID,
      issueId: MAT_1_ID,
      returnKind: 'partial_return',
      returnedOn: '2026-12-22',
      quantity: '91',
      maxNetQuantity: '90.000000',
      stepUpPrompt: 'Verify return',
    });
    expect(matReturnTooMuch).toEqual({
      ok: false,
      kind: 'validation',
      code: 'QUANTITY_EXCEEDS_NET',
      message: null,
    });
    expect(client.projects.materials.returnMaterial).not.toHaveBeenCalled();

    const matReturnOk = await returnProjectMaterialOnServer({
      client,
      stepUp: stepUpAllow,
      crypto,
      projectId: PROJECT_1_ID,
      issueId: MAT_1_ID,
      returnKind: 'partial_return',
      returnedOn: '2026-12-22',
      quantity: '15.5',
      maxNetQuantity: '90.000000',
      stepUpPrompt: 'Verify return',
    });
    expect(matReturnOk.ok).toBe(true);
    expect(client.projects.materials.returnMaterial).toHaveBeenCalledWith(
      expect.objectContaining({
        returnKind: 'partial_return',
        quantity: '15.5',
        idempotencyKey: expect.stringMatching(/^[0-9a-f-]{36}$/i),
      }),
    );
  });

  it('blocks all mutations cleanly when offline and maps MFA / StepUp errors', async () => {
    const client = makeFakeClient();
    const crypto = counterCrypto();
    const stepUp = makeStepUpGate('allow');

    const offlineIssue = await issueProjectMaterialOnServer({
      client,
      stepUp,
      crypto,
      projectId: PROJECT_1_ID,
      sourceKind: 'manual',
      issuedOn: '2026-12-22',
      quantity: '1',
      itemName: 'Tape',
      unit: 'roll',
      unitCost: '10000',
      stepUpPrompt: 'Verify',
      isOffline: true,
    });
    expect(offlineIssue.ok).toBe(false);
    if (!offlineIssue.ok) expect(offlineIssue.kind).toBe('offline');
    expect(client.projects.materials.issue).not.toHaveBeenCalled();

    const onKernelError = vi.fn();
    const mfaErr = Object.assign(new Error('step up required'), {
      code: 'STEP_UP_REQUIRED',
      status: 403,
    });
    const norm = normalizeFieldOpsError(mfaErr, onKernelError);
    expect(norm.kind).toBe('mfa');
    expect(onKernelError).toHaveBeenCalledWith(mfaErr);
  });
});

describe('Wipe wiring, hygiene, touch targets, and VI/EN i18n parity (#11749)', () => {
  it('wipes teamworkFieldOpsCache in wipeLocalMobileData and disconnectDeviceAndWipe', async () => {
    const clearTeamworkFieldOpsCache = vi.fn(async () => undefined);
    const deps = {
      clearQueryCache: vi.fn(),
      clearApprovalsCache: vi.fn(async () => undefined),
      clearContactsCache: vi.fn(async () => undefined),
      clearConversationsCache: vi.fn(async () => undefined),
      clearMeetingsCache: vi.fn(async () => undefined),
      clearCaptureQueue: vi.fn(async () => undefined),
      clearTeamworkFieldOpsCache,
      clearDeploymentAi: vi.fn(),
    };
    await wipeLocalMobileData(deps);
    expect(clearTeamworkFieldOpsCache).toHaveBeenCalledTimes(1);

    await disconnectDeviceAndWipe({
      ...deps,
      signOut: vi.fn(async () => undefined),
    });
    expect(clearTeamworkFieldOpsCache).toHaveBeenCalledTimes(2);
  });

  it('wires teamworkFieldOpsCache, ProjectFieldOpsSheet, and obeys all mobile hygiene & touch-target rules', () => {
    const root = join(import.meta.dirname, '..', 'src');
    const runtimeSrc = readFileSync(join(root, 'runtime.ts'), 'utf8');
    const appSrc = readFileSync(join(root, 'App.tsx'), 'utf8');
    const privacySrc = readFileSync(join(root, 'screens', 'account', 'AccountPrivacyScreen.tsx'), 'utf8');
    const pulseSrc = readFileSync(join(root, 'screens', 'teamwork', 'ProjectsPulseView.tsx'), 'utf8');
    const workspaceSrc = readFileSync(join(root, 'screens', 'teamwork', 'TeamworkWorkspaceScreen.tsx'), 'utf8');
    const cacheSrc = readFileSync(join(root, 'screens', 'teamwork', 'field-ops-cache.ts'), 'utf8');
    const modelSrc = readFileSync(join(root, 'screens', 'teamwork', 'field-ops-model.ts'), 'utf8');
    const sheetSrc = readFileSync(join(root, 'screens', 'teamwork', 'ProjectFieldOpsSheet.tsx'), 'utf8');

    expect(runtimeSrc).toContain('createTeamworkFieldOpsCache(secureKeyValue)');
    expect(runtimeSrc).toContain('bindFieldOpsCacheSessionWipe(session, teamworkFieldOpsCache,');
    expect(runtimeSrc).toContain('sharedFieldOpsIdempotencyStore.clearAll()');
    expect(appSrc).toContain('void teamworkFieldOpsCache.clear()');
    expect(appSrc).toContain('clearTeamworkFieldOpsCache: () => teamworkFieldOpsCache.clear()');
    expect(privacySrc).toContain('clearTeamworkFieldOpsCache: () => teamworkFieldOpsCache.clear()');
    expect(pulseSrc).toContain('onOpenFieldOps');
    expect(workspaceSrc).toContain('<ProjectFieldOpsSheet');
    expect(sheetSrc).toContain('minHeight: 48');
    expect(sheetSrc).toContain('resolveEffectiveWorkOrderClaimedAmount');
    expect(sheetSrc).toContain('syncWorkOrderDetailIntoSnapshot');
    expect(sheetSrc).toContain('reseedWorkOrderAcceptFormFromDetail');
    expect(sheetSrc).toContain('buildWorkOrderMismatchConfirmationKey');
    expect(sheetSrc).not.toContain('wo.latestClaimedAmount');

    for (const src of [cacheSrc, modelSrc, sheetSrc]) {
      expect(src).not.toMatch(/\bconsole\.(log|info|debug|warn|error|trace)\b/);
      expect(src).not.toMatch(/AsyncStorage|async-storage|MMKV|WebView|Linking\.openURL/);
      expect(src).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
      expect(src).not.toMatch(/[\u2014\u2013]/);
      expect(src).not.toMatch(/parseFloat\s*\(|Number\s*\(/);
      expect(src).not.toMatch(/trợ lý|assistant/i);
    }
  });

  it('maintains strict VI/EN i18n parity for teamwork.fieldOps.* with zero em/en dashes and zero assistant wording', () => {
    const viKeys = Object.keys(TEAMWORK_MESSAGES_VI).filter((k) =>
      k.startsWith('teamwork.fieldOps.'),
    );
    const enKeys = Object.keys(TEAMWORK_MESSAGES_EN).filter((k) =>
      k.startsWith('teamwork.fieldOps.'),
    );
    expect(viKeys.length).toBeGreaterThanOrEqual(80);
    expect(enKeys).toEqual(viKeys);

    const placeholders = (text: string) =>
      [...text.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]).sort();
    for (const key of viKeys) {
      const viText = MESSAGES.vi[key as keyof typeof MESSAGES.vi];
      const enText = MESSAGES.en[key as keyof typeof MESSAGES.en];
      expect(viText.trim().length, `empty vi ${key}`).toBeGreaterThan(0);
      expect(enText.trim().length, `empty en ${key}`).toBeGreaterThan(0);
      expect(placeholders(viText), `placeholders ${key}`).toEqual(placeholders(enText));
      expect(viText, `em/en dash vi ${key}`).not.toMatch(/[\u2014\u2013]/);
      expect(enText, `em/en dash en ${key}`).not.toMatch(/[\u2014\u2013]/);
      expect(viText, `assistant wording vi ${key}`).not.toMatch(/trợ lý|assistant/i);
      expect(enText, `assistant wording en ${key}`).not.toMatch(/trợ lý|assistant/i);
      expect(viText, `coworker chat vi ${key}`).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)/i);
      expect(enText, `coworker chat en ${key}`).not.toMatch(/Ask\s+(Ly|Uy|Dy|My|Ty)/i);
    }
  });
});
