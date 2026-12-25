// SPDX-License-Identifier: AGPL-3.0-only
// Unit and static-contract tests for Mobile Project Site Material Delivery Receipts,
// Persistent Offline Field Queue, and Click-Only @Vy Audit Advisor (issue #12625, Wave 42A S1).

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import type { KeyValue } from '../src/auth/vault.ts';
import { MESSAGES } from '../src/i18n.ts';
import {
  MATERIALS_MESSAGES_EN,
  MATERIALS_MESSAGES_VI,
} from '../src/screens/teamwork/i18n-materials.ts';
import {
  MAX_MATERIAL_IDEMPOTENCY_REPLAY_AGE_MS,
  MAX_MATERIAL_SYNC_ATTEMPTS,
  MAX_OFFLINE_MATERIAL_RECEIPTS,
  applyDecidedReceiptToList,
  applyProjectMaterialReceiptProposalOnServer,
  bindMaterialReceiptsQueueSessionWipe,
  buildMaterialReceiptProposalSignature,
  canDecideMaterialReceipt,
  canDeleteMaterialReceipt,
  canEditMaterialReceipt,
  canLoadMoreMaterialReceipts,
  canMutateMaterialReceipts,
  canRecordExpenseOnMaterialApproval,
  classifyMaterialReceiptError,
  computeBoqUtilizationBarPct,
  computeMaterialReceiptBatchPreview,
  computeMaterialReceiptPreview,
  computeMaterialSyncBackoffMs,
  createDecideMaterialReceiptSnapshot,
  createMaterialReceiptsActionLock,
  createMaterialReceiptsRequestFence,
  createProjectMaterialReceiptOnServer,
  createTeamworkMaterialReceiptsQueue,
  decideProjectMaterialReceiptOnServer,
  deleteProjectMaterialReceiptOnServer,
  flushMaterialReceiptsQueue,
  formatMaterialQuantityTrimmed,
  getProjectMaterialReceiptOnServer,
  getProjectMaterialReceiptSummaryOnServer,
  isBoqNearBudget,
  isBoqVarianceNegative,
  isMaterialReceiptArchivedBoqError,
  isMaterialReceiptBudgetLineArchived,
  isMaterialReceiptLocked,
  isMaterialReceiptLockedError,
  isMaterialReceiptStaleError,
  isMaterialReceiptZeroTotal,
  isMaterialQueueIdempotencyExpired,
  isPositiveDecimalAmount,
  isQueuedMaterialReceiptAutoRetryEligible,
  isValidLocalDateString,
  listProjectMaterialReceiptsOnServer,
  loadMaterialBoqLinesOnServer,
  loadMaterialSiteLogsOnServer,
  materialAdvisorAiStateLabelKey,
  materialAdvisorFlagLabelKey,
  materialAdvisorPriorityLabelKey,
  materialAdvisorProposalKindLabelKey,
  materialAdvisorSeverityLabelKey,
  materialReceiptStatusLabelKey,
  normalizeMaterialMoneyInput,
  normalizeMaterialQuantityInput,
  parseMaterialMoneyToScaled2,
  parseMaterialQuantityToScaled4,
  removeDeletedReceiptFromList,
  resolveMaterialReceiptProjectCurrency,
  runProjectMaterialReceiptsAdvisorOnServer,
  sharedMaterialReceiptsIdempotencyStore,
  shouldReinitDecideMaterialReceiptSnapshot,
  shouldRetainMaterialIdempotencyKeyAfterError,
  toMaterialInputAmountString,
  toMaterialInputQuantityString,
  updateProjectMaterialReceiptOnServer,
  watchMaterialReceiptsQueuePendingCount,
  type MaterialReceiptAdvisorFlagCode,
  type MaterialReceiptAdvisorProposal,
  type MaterialReceiptItem,
  type MaterialReceiptSummary,
  type MaterialReceiptsQueueScope,
  type MaterialReceiptsSessionSource,
  type MaterialsClient,
} from '../src/screens/teamwork/materials-model.ts';

const SRC_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../src');

function fakeCrypto(seed = 1) {
  let n = seed;
  return {
    randomBytes(len: number): Uint8Array {
      n += 1;
      const out = new Uint8Array(len);
      for (let i = 0; i < len; i += 1) {
        out[i] = (n * 41 + i * 23) & 0xff;
      }
      return out;
    },
  };
}

function makeMemoryKv(): KeyValue & {
  dump: () => Map<string, string>;
  setFailGets: (fail: boolean) => void;
} {
  const store = new Map<string, string>();
  let failGets = false;
  return {
    async get(key: string): Promise<string | null> {
      if (failGets) throw new Error('Keychain temporarily unavailable');
      return store.get(key) ?? null;
    },
    async set(key: string, value: string): Promise<void> {
      store.set(key, value);
    },
    async remove(key: string): Promise<void> {
      store.delete(key);
    },
    dump: () => store,
    setFailGets: (fail: boolean) => {
      failGets = fail;
    },
  };
}

function makeKernelError(code: string, status = 409, message = code): Error & {
  code: string;
  status: number;
} {
  return Object.assign(new Error(message), { code, status });
}

function makeReceipt(overrides: Partial<MaterialReceiptItem> = {}): MaterialReceiptItem {
  return {
    id: overrides.id ?? 'mat-1',
    projectId: overrides.projectId ?? 'proj-1',
    budgetLineId: overrides.budgetLineId === undefined ? 'boq-1' : overrides.budgetLineId,
    budgetLineCode: overrides.budgetLineCode === undefined ? 'MAT-01' : overrides.budgetLineCode,
    budgetLineName:
      overrides.budgetLineName === undefined ? 'Xi mang va thep xay dung' : overrides.budgetLineName,
    budgetLineStatus: overrides.budgetLineStatus === undefined ? 'active' : overrides.budgetLineStatus,
    siteLogId: overrides.siteLogId === undefined ? 'log-1' : overrides.siteLogId,
    siteLogDate: overrides.siteLogDate === undefined ? '2026-04-28' : overrides.siteLogDate,
    siteLogTitle:
      overrides.siteLogTitle === undefined ? 'Nhat ky do be tong san tang 2' : overrides.siteLogTitle,
    siteLogPhotoCount: overrides.siteLogPhotoCount ?? 3,
    expenseId: overrides.expenseId === undefined ? null : overrides.expenseId,
    receiptNumber: overrides.receiptNumber ?? 'PNK-2026-001',
    materialName: overrides.materialName ?? 'Xi mang PCB40 Ha Tien',
    unit: overrides.unit ?? 'bao',
    quantity: overrides.quantity ?? '120.0000',
    unitCost: overrides.unitCost ?? '92000.00',
    totalAmount: overrides.totalAmount ?? '11040000.00',
    currency: overrides.currency ?? 'VND',
    supplierName: overrides.supplierName ?? 'VLXD Minh Tam',
    supplierContact: overrides.supplierContact ?? 'vlxd-minh-tam@example.com',
    deliveryDate: overrides.deliveryDate ?? '2026-04-28',
    status: overrides.status ?? 'submitted',
    notes: overrides.notes ?? 'Giao du so luong tai cong truong',
    decidedBy: overrides.decidedBy === undefined ? null : overrides.decidedBy,
    decidedByName: overrides.decidedByName === undefined ? null : overrides.decidedByName,
    decidedAt: overrides.decidedAt === undefined ? null : overrides.decidedAt,
    createdBy: overrides.createdBy ?? 'user-1',
    createdByName: overrides.createdByName === undefined ? 'Tran Van B' : overrides.createdByName,
    createdAt: overrides.createdAt ?? '2026-04-28T07:30:00.000Z',
    updatedAt: overrides.updatedAt ?? '2026-04-28T08:00:00.000Z',
  };
}

function makeSummary(overrides: Partial<MaterialReceiptSummary> = {}): MaterialReceiptSummary {
  return {
    projectId: overrides.projectId ?? 'proj-1',
    currency: overrides.currency ?? 'VND',
    receiptCount: overrides.receiptCount ?? 2,
    draftCount: overrides.draftCount ?? 0,
    submittedCount: overrides.submittedCount ?? 1,
    approvedCount: overrides.approvedCount ?? 1,
    rejectedCount: overrides.rejectedCount ?? 0,
    approvedSpend: overrides.approvedSpend ?? '45000000.00',
    pendingSpend: overrides.pendingSpend ?? '11040000.00',
    rejectedSpend: overrides.rejectedSpend ?? '0.00',
    unallocatedApprovedSpend: overrides.unallocatedApprovedSpend ?? '0.00',
    unallocatedPendingSpend: overrides.unallocatedPendingSpend ?? '0.00',
    overrunBoqLineCount: overrides.overrunBoqLineCount ?? 0,
    boqBreakdown: overrides.boqBreakdown ?? [
      {
        budgetLineId: 'boq-1',
        code: 'MAT-01',
        name: 'Xi mang va thep xay dung',
        category: 'materials',
        status: 'active',
        revisedAmount: '100000000.00',
        approvedSpend: '45000000.00',
        pendingSpend: '11040000.00',
        rejectedSpend: '0.00',
        varianceAmount: '55000000.00',
        utilizationPercent: '45.00',
        overrun: false,
        receiptCount: 2,
        approvedCount: 1,
        pendingCount: 1,
      },
    ],
  };
}

function makeMockClient(): MaterialsClient {
  return {
    projects: {
      materialReceipts: {
        list: vi.fn(),
        get: vi.fn(),
        summary: vi.fn(),
        create: vi.fn(),
        update: vi.fn(),
        decide: vi.fn(),
        delete: vi.fn(),
        advisor: vi.fn(),
        applyProposal: vi.fn(),
      },
      budgetLines: {
        list: vi.fn(),
      },
      siteLogs: {
        list: vi.fn(),
      },
    },
  };
}

function makeScope(overrides: Partial<MaterialReceiptsQueueScope> = {}): MaterialReceiptsQueueScope {
  return {
    serverUrl: overrides.serverUrl ?? 'https://app.ludy.vn',
    orgId: overrides.orgId ?? 'org-1',
    orgSlug: overrides.orgSlug ?? 'cong-ty-a',
    userId: overrides.userId ?? 'user-1',
  };
}

describe('materials-model exact scaled-BigInt math and validation', () => {
  it('parses and normalizes up to 4dp quantities and rejects ambiguous/excess/invalid values', () => {
    expect(parseMaterialQuantityToScaled4('12')).toBe(120_000n);
    expect(parseMaterialQuantityToScaled4('12.3456')).toBe(123_456n);
    expect(parseMaterialQuantityToScaled4('12.34565')).toBeNull();
    expect(normalizeMaterialQuantityInput('0.5')).toBe('0.5000');
    expect(normalizeMaterialQuantityInput('2,5')).toBe('2.5000');
    expect(normalizeMaterialQuantityInput('1 250.75')).toBe('1250.7500');
    expect(formatMaterialQuantityTrimmed('120.0000')).toBe('120');
    expect(formatMaterialQuantityTrimmed('12.3400')).toBe('12.34');
    expect(toMaterialInputQuantityString('12.3400')).toBe('12.34');

    // Ambiguous single-group 3-digit fractional vs thousands separator must be rejected
    expect(normalizeMaterialQuantityInput('1.000')).toBeNull();
    expect(normalizeMaterialQuantityInput('1,000')).toBeNull();
    expect(normalizeMaterialQuantityInput('0')).toBeNull();
    expect(normalizeMaterialQuantityInput('-5')).toBeNull();
    expect(normalizeMaterialQuantityInput('abc')).toBeNull();
    expect(normalizeMaterialQuantityInput('1e4')).toBeNull();
  });

  it('parses VND (0dp HALF_UP) and USD (2dp HALF_UP) money inputs without floating-point drift', () => {
    expect(normalizeMaterialMoneyInput('92000', { allowZero: true, currency: 'VND' })).toBe(
      '92000.00',
    );
    expect(normalizeMaterialMoneyInput('92.000', { allowZero: true, currency: 'VND' })).toBe(
      '92000.00',
    );
    expect(normalizeMaterialMoneyInput('92,000', { allowZero: true, currency: 'VND' })).toBe(
      '92000.00',
    );
    expect(normalizeMaterialMoneyInput('0', { allowZero: true, currency: 'VND' })).toBe('0.00');
    expect(normalizeMaterialMoneyInput('0', { allowZero: false, currency: 'VND' })).toBeNull();
    expect(
      normalizeMaterialMoneyInput('92000.50', { allowZero: true, currency: 'VND', locale: 'en' }),
    ).toBe('92001.00');
    expect(normalizeMaterialMoneyInput('-100', { allowZero: true, currency: 'VND' })).toBeNull();

    expect(
      parseMaterialMoneyToScaled2('19.99', { allowZero: true, currency: 'USD', locale: 'en' }),
    ).toBe(1999n);
    expect(
      normalizeMaterialMoneyInput('1,234.565', { allowZero: true, currency: 'USD', locale: 'en' }),
    ).toBe('1234.57');
    expect(
      normalizeMaterialMoneyInput('1,234.564', { allowZero: true, currency: 'USD', locale: 'en' }),
    ).toBe('1234.56');
    expect(
      normalizeMaterialMoneyInput('1.234,56', { allowZero: true, currency: 'USD', locale: 'vi' }),
    ).toBe('1234.56');
    expect(
      normalizeMaterialMoneyInput('0.00', { allowZero: true, currency: 'USD', locale: 'en' }),
    ).toBe('0.00');

    expect(toMaterialInputAmountString('92000.00', 'VND')).toBe('92000');
    expect(toMaterialInputAmountString('19.99', 'USD')).toBe('19.99');
    expect(resolveMaterialReceiptProjectCurrency('USD')).toBe('USD');
    expect(resolveMaterialReceiptProjectCurrency('VND')).toBe('VND');
    expect(resolveMaterialReceiptProjectCurrency('EUR')).toBeNull();
    expect(resolveMaterialReceiptProjectCurrency(null)).toBeNull();
  });

  it('computes single-line and multi-line batch totals with exact BigInt arithmetic', () => {
    // VND rounds total to whole dong (0dp) using ROUND_HALF_UP
    const vndLine = computeMaterialReceiptPreview({
      quantity: '12.5',
      unitCost: '92001',
      currency: 'VND',
    });
    expect(vndLine).toEqual({
      ok: true,
      quantity: '12.5000',
      unitCost: '92001.00',
      totalAmount: '1150013.00',
      isZeroTotal: false,
    });

    // USD preserves 2dp cents using ROUND_HALF_UP
    const usdLine = computeMaterialReceiptPreview({
      quantity: '2.5',
      unitCost: '10.05',
      currency: 'USD',
      locale: 'en',
    });
    expect(usdLine).toEqual({
      ok: true,
      quantity: '2.5000',
      unitCost: '10.05',
      totalAmount: '25.13',
      isZeroTotal: false,
    });

    // Zero unit cost is valid (e.g. warranty replacement delivery)
    const zeroLine = computeMaterialReceiptPreview({
      quantity: '10',
      unitCost: '0',
      currency: 'VND',
    });
    expect(zeroLine).toEqual({
      ok: true,
      quantity: '10.0000',
      unitCost: '0.00',
      totalAmount: '0.00',
      isZeroTotal: true,
    });

    // Multi-line batch preview sums valid lines without float error (0.1 + 0.2 === 0.30 exact)
    const batch = computeMaterialReceiptBatchPreview({
      currency: 'USD',
      locale: 'en',
      lines: [
        { id: 'l1', materialName: 'Steel', unit: 'kg', quantity: '0.1', unitCost: '1.00' },
        { id: 'l2', materialName: 'Wire', unit: 'kg', quantity: '0.2', unitCost: '1.00' },
      ],
    });
    expect(batch.allValid).toBe(true);
    expect(batch.linePreviews).toHaveLength(2);
    expect(batch.totalAmount).toBe('0.30');
    expect(batch.isZeroTotal).toBe(false);

    // Invalid line marks batch invalid while still computing valid lines sum
    const partialBatch = computeMaterialReceiptBatchPreview({
      currency: 'VND',
      lines: [
        { id: 'l1', materialName: 'Cement', unit: 'bag', quantity: '10', unitCost: '90000' },
        { id: 'l2', materialName: 'Sand', unit: 'm3', quantity: '1.000', unitCost: '250000' },
      ],
    });
    expect(partialBatch.allValid).toBe(false);
    expect(partialBatch.linePreviews[0]?.ok).toBe(true);
    expect(partialBatch.linePreviews[1]?.ok).toBe(false);
    expect(partialBatch.totalAmount).toBe('900000.00');
  });

  it('computes BOQ utilization bar bounds, negative variance, near-budget, and local dates', () => {
    expect(computeBoqUtilizationBarPct('0.00')).toBe(0);
    expect(computeBoqUtilizationBarPct('45.60')).toBe(46);
    expect(computeBoqUtilizationBarPct('145.00')).toBe(100);
    expect(computeBoqUtilizationBarPct('-5.00')).toBe(0);

    expect(isBoqVarianceNegative('-1000.00')).toBe(true);
    expect(isBoqVarianceNegative('0.00')).toBe(false);
    expect(isBoqVarianceNegative('5000.00')).toBe(false);

    expect(isBoqNearBudget('84.99', false)).toBe(false);
    expect(isBoqNearBudget('85.00', false)).toBe(true);
    expect(isBoqNearBudget('102.00', true)).toBe(false);

    expect(isMaterialReceiptZeroTotal('0.00')).toBe(true);
    expect(isMaterialReceiptZeroTotal('1.00')).toBe(false);
    expect(isPositiveDecimalAmount('0.01')).toBe(true);
    expect(isPositiveDecimalAmount('0.00')).toBe(false);

    expect(isValidLocalDateString('2026-04-28')).toBe(true);
    expect(isValidLocalDateString('2024-02-29')).toBe(true);
    expect(isValidLocalDateString('2026-02-29')).toBe(false);
    expect(isValidLocalDateString('2026-13-01')).toBe(false);
    expect(isValidLocalDateString('28-04-2026')).toBe(false);
  });
});

describe('materials-model RBAC, lifecycle, expense guardrails, and optimistic concurrency', () => {
  it('enforces manager-only mutations and read-only mode for non-manager members and archived projects', () => {
    expect(canMutateMaterialReceipts(true, 'active')).toBe(true);
    expect(canMutateMaterialReceipts(false, 'active')).toBe(false);
    expect(canMutateMaterialReceipts(true, 'archived')).toBe(false);

    const draft = makeReceipt({ status: 'draft' });
    const submitted = makeReceipt({ status: 'submitted' });
    const approved = makeReceipt({ status: 'approved' });
    const rejected = makeReceipt({ status: 'rejected' });

    expect(isMaterialReceiptLocked(draft)).toBe(false);
    expect(isMaterialReceiptLocked(submitted)).toBe(false);
    expect(isMaterialReceiptLocked(approved)).toBe(true);
    expect(isMaterialReceiptLocked(rejected)).toBe(true);

    // Manager on active project (canMutate = true)
    expect(canEditMaterialReceipt(draft, true)).toBe(true);
    expect(canEditMaterialReceipt(submitted, true)).toBe(true);
    expect(canEditMaterialReceipt(approved, true)).toBe(false);
    expect(canEditMaterialReceipt(rejected, true)).toBe(false);

    // Contract allows deciding both draft and submitted receipts
    expect(canDecideMaterialReceipt(draft, true)).toBe(true);
    expect(canDecideMaterialReceipt(submitted, true)).toBe(true);
    expect(canDecideMaterialReceipt(approved, true)).toBe(false);
    expect(canDecideMaterialReceipt(rejected, true)).toBe(false);

    expect(canDeleteMaterialReceipt(draft, true)).toBe(true);
    expect(canDeleteMaterialReceipt(submitted, true)).toBe(true);
    expect(canDeleteMaterialReceipt(approved, true)).toBe(false);
    expect(canDeleteMaterialReceipt(rejected, true)).toBe(false);

    // Non-manager member or archived project (canMutate = false): strictly read-only
    expect(canEditMaterialReceipt(draft, false)).toBe(false);
    expect(canDecideMaterialReceipt(submitted, false)).toBe(false);
    expect(canDeleteMaterialReceipt(submitted, false)).toBe(false);
  });

  it('disables recordExpense on zero-total receipt or archived BOQ line', () => {
    const activeReceipt = makeReceipt({ totalAmount: '11040000.00', budgetLineStatus: 'active' });
    expect(canRecordExpenseOnMaterialApproval(activeReceipt)).toEqual({ allowed: true });

    const zeroReceipt = makeReceipt({ totalAmount: '0.00', budgetLineStatus: 'active' });
    expect(canRecordExpenseOnMaterialApproval(zeroReceipt)).toEqual({
      allowed: false,
      reason: 'zeroTotal',
    });

    const archivedBoqReceipt = makeReceipt({
      totalAmount: '11040000.00',
      budgetLineId: 'boq-1',
      budgetLineStatus: 'archived',
    });
    expect(isMaterialReceiptBudgetLineArchived(archivedBoqReceipt)).toBe(true);
    expect(canRecordExpenseOnMaterialApproval(archivedBoqReceipt)).toEqual({
      allowed: false,
      reason: 'archivedBudgetLine',
    });

    // Also checks BOQ picker fallback if receipt omits status
    const missingStatusReceipt = makeReceipt({
      budgetLineId: 'boq-2',
      budgetLineStatus: null,
    });
    expect(
      canRecordExpenseOnMaterialApproval(missingStatusReceipt, [
        { id: 'boq-2', status: 'archived' },
      ]),
    ).toEqual({
      allowed: false,
      reason: 'archivedBudgetLine',
    });
  });

  it('pins decide concurrency snapshot and applies synchronous local cache transitions with filter support', () => {
    const receipt = makeReceipt({ id: 'mat-1', updatedAt: '2026-04-28T08:00:00.000Z' });
    const pinned = createDecideMaterialReceiptSnapshot({ receipt, todayIso: '2026-04-28' });
    expect(pinned.expectedUpdatedAt).toBe('2026-04-28T08:00:00.000Z');
    expect(pinned.recordExpense).toBe(true);

    // Background refetch updates receipt.updatedAt, but pinned snapshot MUST NOT silently re-init
    const backgroundUpdated = makeReceipt({ id: 'mat-1', updatedAt: '2026-04-28T08:05:00.000Z' });
    expect(
      shouldReinitDecideMaterialReceiptSnapshot({
        open: true,
        currentSnapshot: pinned,
        receipt: backgroundUpdated,
        waitingReload: false,
      }),
    ).toBe('none');

    // Explicit Reload Latest sets waitingReload=true -> re-init
    expect(
      shouldReinitDecideMaterialReceiptSnapshot({
        open: true,
        currentSnapshot: pinned,
        receipt: backgroundUpdated,
        waitingReload: true,
      }),
    ).toBe('init');

    // If receipt became approved/rejected on server after reload -> close-already-decided
    const lockedReceipt = makeReceipt({
      id: 'mat-1',
      status: 'approved',
      updatedAt: '2026-04-28T08:06:00.000Z',
    });
    expect(
      shouldReinitDecideMaterialReceiptSnapshot({
        open: true,
        currentSnapshot: pinned,
        receipt: lockedReceipt,
        waitingReload: true,
      }),
    ).toBe('close-already-decided');

    // Synchronous local cache lock on decide (keeps under 'all', drops under mismatched 'submitted' filter)
    const list = [
      makeReceipt({ id: 'mat-1', status: 'submitted' }),
      makeReceipt({ id: 'mat-2', status: 'submitted' }),
    ];
    const decided = makeReceipt({
      id: 'mat-1',
      status: 'approved',
      expenseId: 'exp-1',
      decidedAt: '2026-04-28T09:00:00.000Z',
    });
    const afterAll = applyDecidedReceiptToList(list, decided, 'all');
    expect(afterAll[0]?.status).toBe('approved');
    expect(afterAll[0]?.expenseId).toBe('exp-1');
    const afterSubmittedFilter = applyDecidedReceiptToList(list, decided, 'submitted');
    expect(afterSubmittedFilter.map((r) => r.id)).toEqual(['mat-2']);

    // Synchronous local removal on delete
    const afterDelete = removeDeletedReceiptFromList(list, 'mat-1');
    expect(afterDelete.map((r) => r.id)).toEqual(['mat-2']);

    expect(
      canLoadMoreMaterialReceipts({
        hasNextCursor: true,
        loadingMore: false,
        loadingList: false,
        refreshing: false,
        isOfflineOrReadOnly: false,
      }),
    ).toBe(true);
    expect(
      canLoadMoreMaterialReceipts({
        hasNextCursor: true,
        loadingMore: true,
        loadingList: false,
        refreshing: false,
        isOfflineOrReadOnly: false,
      }),
    ).toBe(false);
  });

  it('classifies stale, locked, archived BOQ, auth, mfa, forbidden, and offline errors', () => {
    const staleErr = makeKernelError('PROJECT_MATERIAL_RECEIPT_STALE', 409);
    expect(isMaterialReceiptStaleError(staleErr)).toBe(true);
    expect(classifyMaterialReceiptError(staleErr).kind).toBe('stale');

    const lockedErr = makeKernelError('PROJECT_MATERIAL_RECEIPT_LOCKED', 409);
    expect(isMaterialReceiptLockedError(lockedErr)).toBe(true);
    expect(classifyMaterialReceiptError(lockedErr).kind).toBe('locked');

    const boqErr = makeKernelError('PROJECT_BUDGET_LINE_ARCHIVED', 409);
    expect(isMaterialReceiptArchivedBoqError(boqErr)).toBe(true);
    expect(classifyMaterialReceiptError(boqErr).kind).toBe('boq-archived');

    expect(classifyMaterialReceiptError(makeKernelError('FORBIDDEN', 403)).kind).toBe('forbidden');
    expect(classifyMaterialReceiptError(makeKernelError('NOT_FOUND', 404)).kind).toBe('not-found');
    expect(classifyMaterialReceiptError(makeKernelError('MFA_REQUIRED', 403)).kind).toBe('mfa');
    expect(classifyMaterialReceiptError(new TypeError('Network request failed')).kind).toBe(
      'offline',
    );

    expect(shouldRetainMaterialIdempotencyKeyAfterError('offline')).toBe(true);
    expect(shouldRetainMaterialIdempotencyKeyAfterError('generic')).toBe(true);
    expect(shouldRetainMaterialIdempotencyKeyAfterError('stale')).toBe(false);
    expect(shouldRetainMaterialIdempotencyKeyAfterError('locked')).toBe(false);
  });
});

describe('persistent offline field queue, reconnect flush, deduplication, and session wipe', () => {
  it('persists chunked drafts in encrypted KeyValue, recovers syncing->pending, enforces scope isolation, and never wipes on transient kv.get error', async () => {
    const kv = makeMemoryKv();
    const queue = createTeamworkMaterialReceiptsQueue(kv);
    const scopeA = makeScope({ orgId: 'org-a', userId: 'user-a' });
    const scopeB = makeScope({ orgId: 'org-b', userId: 'user-a' });
    const crypto = fakeCrypto(5);

    const enq = await queue.enqueueBatch(
      scopeA,
      [
        {
          projectId: 'proj-1',
          projectName: 'Nha xuong Binh Duong',
          materialName: 'Thep D16 Hoa Phat',
          unit: 'tan',
          quantity: '5.5000',
          unitCost: '16500000.00',
          currency: 'VND',
          supplierName: 'Dai ly Thep Hoa Phat',
          supplierContact: 'thep-hoa-phat@example.com',
          deliveryDate: '2026-04-28',
          receiptNumber: 'PNK-01',
          budgetLineId: 'boq-1',
          budgetLineLabel: 'MAT-01 - Xi mang va thep',
          siteLogId: 'log-1',
          siteLogLabel: '2026-04-28 - Do be tong',
          status: 'submitted',
          notes: 'Giao ca sang',
        },
      ],
      { crypto, now: () => 1_000_000 },
    );

    expect(enq.ok).toBe(true);
    if (!enq.ok) return;
    expect(enq.added).toHaveLength(1);
    const addedItem = enq.added[0]!;
    expect(addedItem.idempotencyKey).toBeTruthy();
    expect(addedItem.syncStatus).toBe('pending');
    expect(addedItem.attempts).toBe(0);

    // Scope B cannot see Scope A's queued receipts
    expect(await queue.loadProject(scopeB, 'proj-1')).toEqual([]);
    expect(await queue.loadProject(scopeA, 'proj-2')).toEqual([]);
    expect(await queue.loadProject(scopeA, 'proj-1')).toHaveLength(1);

    // Transient Keychain read error during enqueueBatch or update MUST NOT overwrite persisted items
    kv.setFailGets(true);
    const failedEnq = await queue.enqueueBatch(
      scopeA,
      [
        {
          projectId: 'proj-1',
          projectName: 'Nha xuong Binh Duong',
          materialName: 'Cat xay',
          unit: 'm3',
          quantity: '2.0000',
          unitCost: '350000.00',
          currency: 'VND',
          supplierName: '',
          supplierContact: '',
          deliveryDate: '2026-04-28',
          receiptNumber: '',
          budgetLineId: null,
          budgetLineLabel: null,
          siteLogId: null,
          siteLogLabel: null,
          status: 'draft',
          notes: '',
        },
      ],
      { crypto, now: () => 1_000_500 },
    );
    expect(failedEnq).toEqual({ ok: false, reason: 'storage_error' });
    const failedUpd = await queue.update(scopeA, (curr) => ({ items: curr, write: true }));
    expect(failedUpd.saved).toBe(false);
    kv.setFailGets(false);
    expect(await queue.loadProject(scopeA, 'proj-1')).toHaveLength(1);

    // Mark syncing then simulate cold app restart (new queue instance on same KV) -> recovers syncing->pending
    await queue.update(scopeA, (curr) => ({
      items: curr.map((item) =>
        item.id === addedItem.id ? { ...item, syncStatus: 'syncing' as const } : item,
      ),
      write: true,
    }));
    const restartedQueue = createTeamworkMaterialReceiptsQueue(kv);
    const recovered = await restartedQueue.loadProject(scopeA, 'proj-1');
    expect(recovered).toHaveLength(1);
    expect(recovered[0]?.syncStatus).toBe('pending');
    expect(recovered[0]?.idempotencyKey).toBe(addedItem.idempotencyKey);
  });

  it('preserves stable idempotencyKey across transient failure + reconnect flush and enforces MAX_MATERIAL_SYNC_ATTEMPTS', async () => {
    const kv = makeMemoryKv();
    const queue = createTeamworkMaterialReceiptsQueue(kv);
    const scope = makeScope();
    const crypto = fakeCrypto(9);

    const enq = await queue.enqueueBatch(
      scope,
      [
        {
          projectId: 'proj-1',
          projectName: 'Nha xuong',
          materialName: 'Cat vang xay to',
          unit: 'm3',
          quantity: '15.0000',
          unitCost: '380000.00',
          currency: 'VND',
          supplierName: 'VLXD Nam Long',
          supplierContact: '',
          deliveryDate: '2026-04-28',
          receiptNumber: 'PNK-02',
          budgetLineId: null,
          budgetLineLabel: null,
          siteLogId: null,
          siteLogLabel: null,
          status: 'submitted',
          notes: '',
        },
      ],
      { crypto, now: () => 2_000_000 },
    );
    expect(enq.ok).toBe(true);
    if (!enq.ok) return;
    const stableKey = enq.added[0]!.idempotencyKey;

    const client = makeMockClient();
    const createMock = client.projects.materialReceipts.create as ReturnType<typeof vi.fn>;
    const summary = makeSummary();

    // (1) Pure network drops (no HTTP status) NEVER consume `serverAttempts` or exhaust the cap.
    // Mixed sequence: 6 offline failures -> 1 HTTP 500 -> MUST stay pending/retryable -> auto-syncs on recovery!
    for (let attempt = 1; attempt <= MAX_MATERIAL_SYNC_ATTEMPTS + 1; attempt += 1) {
      const attemptNow = 2_000_000 + attempt * 400_000;
      createMock.mockRejectedValueOnce(new TypeError('Network request failed'));
      const res = await flushMaterialReceiptsQueue({
        queue,
        scope,
        projectId: 'proj-1',
        client,
        forceRetry: false,
        now: () => attemptNow,
      });
      expect(res.stoppedReason).toBe('offline');
      expect(res.syncedCount).toBe(0);
      expect(res.remainingCount).toBe(1);
      expect(res.items[0]?.idempotencyKey).toBe(stableKey);
      expect(res.items[0]?.syncStatus).toBe('pending');
      expect(res.items[0]?.retryable).toBe(true);
      expect(res.items[0]?.serverAttempts).toBe(0);
      expect(res.items[0]?.nextRetryAt).not.toBeNull();
      expect(isQueuedMaterialReceiptAutoRetryEligible(res.items[0]!, attemptNow)).toBe(true);
    }

    // One HTTP 500 after 6 offline failures only increments serverAttempts to 1 (< 5), stays pending!
    createMock.mockRejectedValueOnce(
      Object.assign(new Error('Internal Server Error'), { status: 500, code: 'INTERNAL' }),
    );
    const afterMixed500 = await flushMaterialReceiptsQueue({
      queue,
      scope,
      projectId: 'proj-1',
      client,
      forceRetry: false,
      now: () => 5_500_000,
    });
    expect(afterMixed500.items[0]?.syncStatus).toBe('pending');
    expect(afterMixed500.items[0]?.retryable).toBe(true);
    expect(afterMixed500.items[0]?.serverAttempts).toBe(1);
    expect(isQueuedMaterialReceiptAutoRetryEligible(afterMixed500.items[0]!, 5_500_000)).toBe(true);

    // Next automatic flush succeeds once server recovers
    createMock.mockResolvedValueOnce({ receipt: makeReceipt({ id: 'mat-mixed-ok' }), summary });
    const afterMixedOk = await flushMaterialReceiptsQueue({
      queue,
      scope,
      projectId: 'proj-1',
      client,
      forceRetry: false,
      now: () => 6_000_000,
    });
    expect(afterMixedOk.syncedCount).toBe(1);
    expect(afterMixedOk.remainingCount).toBe(0);
    expect(createMock.mock.calls[createMock.mock.calls.length - 1]?.[0]?.idempotencyKey).toBe(
      stableKey,
    );

    // (2) Real HTTP 5xx server errors exhaust MAX_MATERIAL_SYNC_ATTEMPTS -> failed/retryable=false
    const kvServer = makeMemoryKv();
    const queueServer = createTeamworkMaterialReceiptsQueue(kvServer);
    const enqServer = await queueServer.enqueueBatch(
      scope,
      [
        {
          projectId: 'proj-1',
          projectName: 'Nha xuong',
          materialName: 'Da 1x2',
          unit: 'm3',
          quantity: '10.0000',
          unitCost: '420000.00',
          currency: 'VND',
          supplierName: 'VLXD Nam Long',
          supplierContact: '',
          deliveryDate: '2026-04-28',
          receiptNumber: 'PNK-03',
          budgetLineId: null,
          budgetLineLabel: null,
          siteLogId: null,
          siteLogLabel: null,
          status: 'submitted',
          notes: '',
        },
      ],
      { crypto, now: () => 2_500_000 },
    );
    expect(enqServer.ok).toBe(true);
    if (!enqServer.ok) return;
    const serverKey = enqServer.added[0]!.idempotencyKey;
    const serverClient = makeMockClient();
    const serverCreateMock = serverClient.projects.materialReceipts.create as ReturnType<
      typeof vi.fn
    >;

    for (let attempt = 1; attempt <= MAX_MATERIAL_SYNC_ATTEMPTS; attempt += 1) {
      serverCreateMock.mockRejectedValueOnce(
        Object.assign(new Error('Internal Server Error'), { status: 500, code: 'INTERNAL' }),
      );
      const res = await flushMaterialReceiptsQueue({
        queue: queueServer,
        scope,
        projectId: 'proj-1',
        client: serverClient,
        forceRetry: attempt > 1,
        now: () => 2_500_000 + attempt * 1000,
      });
      expect(res.syncedCount).toBe(0);
      expect(res.remainingCount).toBe(1);
      expect(res.items[0]?.idempotencyKey).toBe(serverKey);
      expect(res.items[0]?.attempts).toBe(attempt);
    }

    const afterMax = await queueServer.loadProject(scope, 'proj-1');
    expect(afterMax[0]?.syncStatus).toBe('failed');
    expect(afterMax[0]?.retryable).toBe(false);
    expect(
      isQueuedMaterialReceiptAutoRetryEligible(
        afterMax[0]!,
        2_500_000 + MAX_MATERIAL_SYNC_ATTEMPTS * 1000,
      ),
    ).toBe(false);

    // Non-forced auto-flush MUST NOT call server again once MAX_MATERIAL_SYNC_ATTEMPTS is reached
    const callsBeforeAuto = serverCreateMock.mock.calls.length;
    await flushMaterialReceiptsQueue({
      queue: queueServer,
      scope,
      projectId: 'proj-1',
      client: serverClient,
      forceRetry: false,
      now: () => 9_000_000,
    });
    expect(serverCreateMock.mock.calls.length).toBe(callsBeforeAuto);

    // Manual forced flush sends the EXACT SAME idempotencyKey and clears queue on success
    serverCreateMock.mockResolvedValueOnce({ receipt: makeReceipt({ id: 'mat-new' }), summary });
    const forcedFlush = await flushMaterialReceiptsQueue({
      queue: queueServer,
      scope,
      projectId: 'proj-1',
      client: serverClient,
      forceRetry: true,
      now: () => 9_001_000,
    });
    expect(forcedFlush.syncedCount).toBe(1);
    expect(forcedFlush.remainingCount).toBe(0);
    expect(forcedFlush.items).toEqual([]);
    for (const call of serverCreateMock.mock.calls) {
      expect(call[0]?.idempotencyKey).toBe(serverKey);
    }
    expect(computeMaterialSyncBackoffMs(1)).toBeGreaterThan(0);
    expect(computeMaterialSyncBackoffMs(10)).toBeLessThanOrEqual(300_000);
  });

  it('supports editing queued drafts (currency + key rotation after prior attempt) and discarding drafts', async () => {
    const kv = makeMemoryKv();
    const queue = createTeamworkMaterialReceiptsQueue(kv);
    const scope = makeScope();
    const crypto = fakeCrypto(15);

    const enq = await queue.enqueueBatch(
      scope,
      [
        {
          projectId: 'proj-1',
          projectName: 'Nha xuong',
          materialName: 'Gach ong Tuynel',
          unit: 'vien',
          quantity: '5000.0000',
          unitCost: '1200.00',
          currency: 'VND',
          supplierName: 'Nha may Gach Dong Nai',
          supplierContact: '',
          deliveryDate: '2026-04-28',
          receiptNumber: 'PNK-03',
          budgetLineId: null,
          budgetLineLabel: null,
          siteLogId: null,
          siteLogLabel: null,
          status: 'draft',
          notes: '',
        },
      ],
      { crypto, now: () => 3_000_000 },
    );
    expect(enq.ok).toBe(true);
    if (!enq.ok) return;
    const item = enq.added[0]!;

    // Edit before first attempt preserves original idempotencyKey and allows switching currency cleanly
    const edited1 = await queue.updateDraft(
      scope,
      item.id,
      { quantity: '10.0000', unitCost: '19.99', currency: 'USD', notes: 'Sua lai don gia USD' },
      { crypto, now: () => 3_001_000 },
    );
    expect(edited1.ok).toBe(true);
    expect(edited1.item?.currency).toBe('USD');
    expect(edited1.item?.unitCost).toBe('19.99');
    expect(edited1.item?.totalAmount).toBe('199.90');
    expect(edited1.item?.idempotencyKey).toBe(item.idempotencyKey);

    // Record a definitive server rejection (outcomeUnknown=false), then edit:
    // (a) Unchanged save MUST keep original idempotencyKey
    await queue.update(scope, (curr) => ({
      items: curr.map((entry) =>
        entry.id === item.id
          ? {
              ...entry,
              syncStatus: 'failed' as const,
              attempts: 1,
              retryable: false,
              outcomeUnknown: false,
              lastErrorCode: 'PROJECT_BUDGET_LINE_ARCHIVED',
            }
          : entry,
      ),
      write: true,
    }));
    const noOpEdit = await queue.updateDraft(
      scope,
      item.id,
      { notes: 'Sua lai don gia USD' },
      { crypto, now: () => 3_002_000 },
    );
    expect(noOpEdit.ok).toBe(true);
    expect(noOpEdit.item?.idempotencyKey).toBe(item.idempotencyKey);

    // (b) Actual payload change after definitive rejection rotates idempotencyKey cleanly
    const edited2 = await queue.updateDraft(
      scope,
      item.id,
      { budgetLineId: 'boq-2', budgetLineLabel: 'BOQ 2' },
      { crypto, now: () => 3_003_000 },
    );
    expect(edited2.ok).toBe(true);
    expect(edited2.item?.syncStatus).toBe('pending');
    expect(edited2.item?.attempts).toBe(0);
    expect(edited2.item?.outcomeUnknown).toBe(false);
    expect(edited2.item?.idempotencyKey).not.toBe(item.idempotencyKey);

    // Discard removes draft permanently
    const afterRemove = await queue.remove(scope, item.id);
    expect(afterRemove).toEqual({ ok: true, items: [] });
  });

  it('blocks mutating drafts with unknown network outcome and respects concurrent discard/edit during flush', async () => {
    const kv = makeMemoryKv();
    const queue = createTeamworkMaterialReceiptsQueue(kv);
    const scope = makeScope();
    const crypto = fakeCrypto(19);

    // (1) Online network-failure fallback draft starts with outcomeUnknown=true
    const fallbackEnq = await queue.enqueueBatch(
      scope,
      [
        {
          projectId: 'proj-1',
          projectName: 'USD Site',
          materialName: 'Copper Pipe',
          unit: 'm',
          quantity: '10.0000',
          unitCost: '12.50',
          currency: 'USD',
          supplierName: 'Global Supply',
          supplierContact: '',
          deliveryDate: '2026-04-28',
          receiptNumber: 'USD-01',
          budgetLineId: null,
          budgetLineLabel: null,
          siteLogId: null,
          siteLogLabel: null,
          status: 'submitted',
          notes: '',
          outcomeUnknown: true,
        },
        {
          projectId: 'proj-1',
          projectName: 'USD Site',
          materialName: 'Insulation Tape',
          unit: 'roll',
          quantity: '20.0000',
          unitCost: '2.25',
          currency: 'USD',
          supplierName: 'Global Supply',
          supplierContact: '',
          deliveryDate: '2026-04-28',
          receiptNumber: 'USD-02',
          budgetLineId: null,
          budgetLineLabel: null,
          siteLogId: null,
          siteLogLabel: null,
          status: 'submitted',
          notes: '',
          outcomeUnknown: false,
        },
      ],
      { crypto, now: () => 3_500_000 },
    );
    expect(fallbackEnq.ok).toBe(true);
    if (!fallbackEnq.ok) return;
    const item1 = fallbackEnq.added[0]!;
    const item2 = fallbackEnq.added[1]!;

    // Changing payload on an outcomeUnknown draft MUST be refused so no duplicate can be created
    const blockedEdit = await queue.updateDraft(
      scope,
      item1.id,
      { quantity: '11.0000' },
      { crypto, now: () => 3_500_500 },
    );
    expect(blockedEdit.ok).toBe(false);
    expect(blockedEdit.reason).toBe('outcome_unknown');

    // Unchanged save on outcomeUnknown draft keeps key & outcomeUnknown intact
    const sameEdit = await queue.updateDraft(
      scope,
      item1.id,
      { quantity: '10.0000' },
      { crypto, now: () => 3_500_600 },
    );
    expect(sameEdit.ok).toBe(true);
    expect(sameEdit.item?.idempotencyKey).toBe(item1.idempotencyKey);
    expect(sameEdit.item?.outcomeUnknown).toBe(true);

    // (2) During flush of item1: in-flight edit/discard on item1 is blocked, AND discarding item2
    // while item1 is in-flight prevents item2 from ever being sent to the server!
    const client = makeMockClient();
    const createMock = client.projects.materialReceipts.create as ReturnType<typeof vi.fn>;
    const summary = makeSummary({ currency: 'USD' });

    createMock.mockImplementationOnce(async () => {
      // Attempt to edit and manually discard in-flight item1 -> both must be blocked
      const inFlightEdit = await queue.updateDraft(
        scope,
        item1.id,
        { notes: 'mutated mid-flight' },
        { crypto, now: () => 3_501_100 },
      );
      expect(inFlightEdit.ok).toBe(false);
      expect(inFlightEdit.reason).toBe('in_flight');

      const afterBlockedDiscard = await queue.remove(scope, item1.id);
      expect(afterBlockedDiscard.ok).toBe(false);
      expect(afterBlockedDiscard.items.some((entry) => entry.id === item1.id)).toBe(true);

      // Discard item2 (not yet in-flight) -> succeeds and flush must skip it
      const discarded2 = await queue.remove(scope, item2.id);
      expect(discarded2.ok).toBe(true);

      return {
        receipt: makeReceipt({ id: 'mat-usd-1', currency: 'USD', unitCost: '12.50', totalAmount: '125.00' }),
        summary,
      };
    });

    const flushRes = await flushMaterialReceiptsQueue({
      queue,
      scope,
      projectId: 'proj-1',
      client,
      forceRetry: true,
      now: () => 3_501_000,
    });
    expect(flushRes.syncedCount).toBe(1);
    expect(flushRes.remainingCount).toBe(0);
    expect(createMock).toHaveBeenCalledTimes(1);
    expect(createMock.mock.calls[0]?.[0]?.currency).toBe('USD');
    expect(createMock.mock.calls[0]?.[0]?.unitCost).toBe('12.50');
  });

  it('preserves outcomeUnknown across MFA/auth/409-RETRY refusals and recovers cold-start syncing drafts', async () => {
    const kv = makeMemoryKv();
    const queue = createTeamworkMaterialReceiptsQueue(kv);
    const scope = makeScope();
    const crypto = fakeCrypto(23);

    const enq = await queue.enqueueBatch(
      scope,
      [
        {
          projectId: 'proj-1',
          projectName: 'Site A',
          materialName: 'Rebar D16',
          unit: 'kg',
          quantity: '500.0000',
          unitCost: '18500.00',
          currency: 'VND',
          supplierName: 'Hoa Phat',
          supplierContact: '',
          deliveryDate: '2026-04-28',
          receiptNumber: 'RB-01',
          budgetLineId: 'boq-1',
          budgetLineLabel: 'Steel',
          siteLogId: null,
          siteLogLabel: null,
          status: 'submitted',
          notes: '',
        },
      ],
      { crypto, now: () => 5_000_000 },
    );
    expect(enq.ok).toBe(true);
    if (!enq.ok) return;
    const item = enq.added[0]!;

    const client = makeMockClient();
    const createMock = client.projects.materialReceipts.create as ReturnType<typeof vi.fn>;

    // Attempt 1: Network loss sets outcomeUnknown = true
    createMock.mockRejectedValueOnce(new TypeError('Network request failed'));
    const r1 = await flushMaterialReceiptsQueue({
      queue,
      scope,
      projectId: 'proj-1',
      client,
      forceRetry: true,
      now: () => 5_001_000,
    });
    expect(r1.stoppedReason).toBe('offline');
    expect(r1.items[0]?.outcomeUnknown).toBe(true);

    // Attempt 2: MFA_REQUIRED (pre-idempotency refusal) MUST keep outcomeUnknown = true
    createMock.mockRejectedValueOnce(
      Object.assign(new Error('MFA required'), { status: 403, code: 'MFA_REQUIRED' }),
    );
    const r2 = await flushMaterialReceiptsQueue({
      queue,
      scope,
      projectId: 'proj-1',
      client,
      forceRetry: true,
      now: () => 5_005_000,
    });
    expect(r2.stoppedReason).toBe('mfa');
    expect(r2.items[0]?.outcomeUnknown).toBe(true);
    const blockedAfterMfa = await queue.updateDraft(
      scope,
      item.id,
      { quantity: '501.0000' },
      { crypto, now: () => 5_005_100 },
    );
    expect(blockedAfterMfa.ok).toBe(false);
    expect(blockedAfterMfa.reason).toBe('outcome_unknown');

    // Attempt 3: 409 RETRY (still processing in-flight on server) MUST stay transient + outcomeUnknown = true
    createMock.mockRejectedValueOnce(
      Object.assign(new Error('Still processing'), { status: 409, code: 'RETRY' }),
    );
    const r3 = await flushMaterialReceiptsQueue({
      queue,
      scope,
      projectId: 'proj-1',
      client,
      forceRetry: true,
      now: () => 5_010_000,
    });
    expect(r3.stoppedReason).toBe('done');
    expect(r3.items[0]?.outcomeUnknown).toBe(true);
    expect(r3.items[0]?.retryable).toBe(true);
    expect(r3.items[0]?.syncStatus).toBe('pending');
    expect(r3.items[0]?.idempotencyKey).toBe(item.idempotencyKey);
    expect(shouldRetainMaterialIdempotencyKeyAfterError('generic', 'RETRY')).toBe(true);

    // Attempt 3b: 404 MODULE_OFF (kernel app gate before idempotency lookup) MUST stop flush with
    // stoppedReason === 'module_off' AND keep outcomeUnknown = true so editing stays blocked!
    const enqSecond = await queue.enqueueBatch(
      scope,
      [
        {
          projectId: 'proj-1',
          projectName: 'Site A',
          materialName: 'Second Item',
          unit: 'bag',
          quantity: '5.0000',
          unitCost: '90000.00',
          currency: 'VND',
          supplierName: '',
          supplierContact: '',
          deliveryDate: '2026-04-28',
          receiptNumber: 'RB-02',
          budgetLineId: null,
          budgetLineLabel: null,
          siteLogId: null,
          siteLogLabel: null,
          status: 'submitted',
          notes: '',
        },
      ],
      { crypto, now: () => 5_012_000 },
    );
    expect(enqSecond.ok).toBe(true);
    if (!enqSecond.ok) return;
    const secondItem = enqSecond.added[0]!;

    createMock.mockRejectedValueOnce(
      Object.assign(new Error('Module disabled'), { status: 404, code: 'MODULE_OFF' }),
    );
    const callsBeforeModuleOff = createMock.mock.calls.length;
    const rModuleOff = await flushMaterialReceiptsQueue({
      queue,
      scope,
      projectId: 'proj-1',
      client,
      forceRetry: true,
      now: () => 5_015_000,
    });
    expect(rModuleOff.stoppedReason).toBe('module_off');
    expect(createMock.mock.calls.length).toBe(callsBeforeModuleOff + 1);
    const firstAfterModuleOff = rModuleOff.items.find((e) => e.id === item.id);
    expect(firstAfterModuleOff?.outcomeUnknown).toBe(true);
    const blockedAfterModuleOff = await queue.updateDraft(
      scope,
      item.id,
      { quantity: '502.0000' },
      { crypto, now: () => 5_015_100 },
    );
    expect(blockedAfterModuleOff.ok).toBe(false);
    expect(blockedAfterModuleOff.reason).toBe('outcome_unknown');
    // Clean up second item so remaining assertions check single item cleanly
    await queue.remove(scope, secondItem.id);

    // Attempt 4: Definitive command-handler rejection (PROJECT_BUDGET_LINE_ARCHIVED) clears outcomeUnknown
    createMock.mockRejectedValueOnce(
      Object.assign(new Error('BOQ archived'), {
        status: 409,
        code: 'PROJECT_BUDGET_LINE_ARCHIVED',
      }),
    );
    const r4 = await flushMaterialReceiptsQueue({
      queue,
      scope,
      projectId: 'proj-1',
      client,
      forceRetry: true,
      now: () => 5_020_000,
    });
    expect(r4.items[0]?.outcomeUnknown).toBe(false);
    expect(r4.items[0]?.retryable).toBe(false);
    const unlockedEdit = await queue.updateDraft(
      scope,
      item.id,
      { budgetLineId: null, budgetLineLabel: null },
      { crypto, now: () => 5_021_000 },
    );
    expect(unlockedEdit.ok).toBe(true);
    expect(unlockedEdit.item?.idempotencyKey).not.toBe(item.idempotencyKey);

    // Cold-start recovery: simulate an item persisted as `syncing` before app kill, read by a fresh instance
    await queue.update(scope, (curr) => ({
      items: curr.map((e) => ({ ...e, syncStatus: 'syncing' as const, outcomeUnknown: false })),
      write: true,
    }));
    const restartedQueue = createTeamworkMaterialReceiptsQueue(kv);
    const recovered = await restartedQueue.load(scope);
    expect(recovered).toHaveLength(1);
    expect(recovered[0]?.syncStatus).toBe('pending');
    expect(recovered[0]?.outcomeUnknown).toBe(true);
  });

  it('returns too_large when serialized queue payload exceeds Keychain chunk limit', async () => {
    const kv = makeMemoryKv();
    const queue = createTeamworkMaterialReceiptsQueue(kv);
    const scope = makeScope();
    const crypto = fakeCrypto(29);

    // 40 chunks * 1600 bytes = 64 KB max; 20 items (under 30 cap) * ~4 KB notes exceeds limit
    const hugeNote = 'X'.repeat(3800);
    const hugeBatch = Array.from({ length: 20 }, (_, i) => ({
      projectId: 'proj-1',
      projectName: 'Site Huge',
      materialName: `Material ${i + 1}`,
      unit: 'pcs',
      quantity: '1.0000',
      unitCost: '10000.00',
      currency: 'VND' as const,
      supplierName: 'Long Supplier Name Ltd',
      supplierContact: 'ops@example.com',
      deliveryDate: '2026-04-28',
      receiptNumber: `BIG-${i + 1}`,
      budgetLineId: null,
      budgetLineLabel: null,
      siteLogId: null,
      siteLogLabel: null,
      status: 'draft' as const,
      notes: hugeNote,
    }));
    const res = await queue.enqueueBatch(scope, hugeBatch, { crypto, now: () => 6_000_000 });
    expect(res).toEqual({ ok: false, reason: 'too_large' });
  });

  it('syncs queued receipts across multiple projects with sheet closed, reports remove failures, and watches pending count', async () => {
    const store = new Map<string, string>();
    let failGet = false;
    let failSet = false;
    const kv: KeyValue = {
      async get(k) {
        if (failGet) throw new Error('Keychain read failed');
        return store.get(k) ?? null;
      },
      async set(k, v) {
        if (failSet) throw new Error('Keychain write failed');
        store.set(k, v);
      },
      async remove(k) {
        store.delete(k);
      },
    };
    const queue = createTeamworkMaterialReceiptsQueue(kv);
    const scope = makeScope();
    const crypto = fakeCrypto(37);

    const observedCounts: number[] = [];
    const unwatch = watchMaterialReceiptsQueuePendingCount(
      queue,
      { serverUrl: scope.serverUrl, orgSlug: scope.orgSlug, userId: scope.userId },
      (count) => observedCounts.push(count),
    );

    const enq = await queue.enqueueBatch(
      scope,
      [
        {
          projectId: 'proj-1',
          projectName: 'Site Alpha',
          materialName: 'Cement A',
          unit: 'bag',
          quantity: '10.0000',
          unitCost: '90000.00',
          currency: 'VND',
          supplierName: '',
          supplierContact: '',
          deliveryDate: '2026-04-28',
          receiptNumber: 'A-1',
          budgetLineId: null,
          budgetLineLabel: null,
          siteLogId: null,
          siteLogLabel: null,
          status: 'submitted',
          notes: '',
        },
        {
          projectId: 'proj-2',
          projectName: 'Site Beta',
          materialName: 'Sand B',
          unit: 'm3',
          quantity: '5.0000',
          unitCost: '320000.00',
          currency: 'VND',
          supplierName: '',
          supplierContact: '',
          deliveryDate: '2026-04-28',
          receiptNumber: 'B-1',
          budgetLineId: null,
          budgetLineLabel: null,
          siteLogId: null,
          siteLogLabel: null,
          status: 'submitted',
          notes: '',
        },
      ],
      { crypto, now: () => 6_500_000 },
    );
    expect(enq.ok).toBe(true);
    if (!enq.ok) return;
    await new Promise((r) => setTimeout(r, 10));
    expect(observedCounts[observedCounts.length - 1]).toBe(2);

    // remove() reports { ok: false } cleanly on Keychain read or write failure without wiping UI state
    failGet = true;
    const readFailRemove = await queue.remove(scope, enq.added[0]!.id);
    expect(readFailRemove.ok).toBe(false);
    failGet = false;

    failSet = true;
    const writeFailRemove = await queue.remove(scope, enq.added[0]!.id);
    expect(writeFailRemove.ok).toBe(false);
    expect(writeFailRemove.items).toHaveLength(2);
    failSet = false;

    // Workspace-level flush (omitting projectId -> sheet closed) syncs BOTH proj-1 and proj-2
    const client = makeMockClient();
    const createMock = client.projects.materialReceipts.create as ReturnType<typeof vi.fn>;
    createMock
      .mockResolvedValueOnce({
        receipt: makeReceipt({ id: 'mat-p1', projectId: 'proj-1' }),
        summary: makeSummary(),
      })
      .mockResolvedValueOnce({
        receipt: makeReceipt({ id: 'mat-p2', projectId: 'proj-2' }),
        summary: makeSummary(),
      });

    const crossProjectRes = await flushMaterialReceiptsQueue({
      queue,
      scope,
      client,
      forceRetry: false,
      now: () => 6_501_000,
    });
    expect(crossProjectRes.syncedCount).toBe(2);
    expect(crossProjectRes.remainingCount).toBe(0);
    expect(createMock).toHaveBeenCalledTimes(2);
    expect(createMock.mock.calls[0]?.[0]?.projectId).toBe('proj-1');
    expect(createMock.mock.calls[1]?.[0]?.projectId).toBe('proj-2');

    await new Promise((r) => setTimeout(r, 10));
    expect(observedCounts[observedCounts.length - 1]).toBe(0);
    unwatch();
  });

  it('notifies live mounted sheet subscribers when an external workspace flush completes', async () => {
    const kv = makeMemoryKv();
    const queue = createTeamworkMaterialReceiptsQueue(kv);
    const scope = makeScope();
    const crypto = fakeCrypto(41);

    const enq = await queue.enqueueBatch(
      scope,
      [
        {
          projectId: 'proj-1',
          projectName: 'Site Alpha',
          materialName: 'Paint Bucket',
          unit: 'can',
          quantity: '4.0000',
          unitCost: '450000.00',
          currency: 'VND',
          supplierName: '',
          supplierContact: '',
          deliveryDate: '2026-04-28',
          receiptNumber: 'PT-01',
          budgetLineId: null,
          budgetLineLabel: null,
          siteLogId: null,
          siteLogLabel: null,
          status: 'submitted',
          notes: '',
        },
      ],
      { crypto, now: () => 7_000_000 },
    );
    expect(enq.ok).toBe(true);
    if (!enq.ok) return;

    // Simulate mounted ProjectMaterialReceiptsSheet subscribing to queue events while an external flush runs
    const observedStatuses: string[] = [];
    let reloadCount = 0;
    let prevIds = new Set(enq.added.map((i) => i.id));
    const unsub = queue.subscribe(() => {
      void queue.loadProject(scope, 'proj-1').then((projectItems) => {
        const nextIds = new Set(projectItems.map((i) => i.id));
        observedStatuses.push(projectItems.map((i) => i.syncStatus).join(',') || 'empty');
        if (Array.from(prevIds).some((id) => !nextIds.has(id))) {
          reloadCount += 1;
        }
        prevIds = nextIds;
      });
    });

    const client = makeMockClient();
    const createMock = client.projects.materialReceipts.create as ReturnType<typeof vi.fn>;
    createMock.mockResolvedValueOnce({
      receipt: makeReceipt({ id: 'mat-ext-1' }),
      summary: makeSummary(),
    });

    const res = await flushMaterialReceiptsQueue({
      queue,
      scope,
      client,
      forceRetry: true,
      now: () => 7_001_000,
    });
    expect(res.syncedCount).toBe(1);
    await new Promise((r) => setTimeout(r, 15));

    expect(observedStatuses).toContain('syncing');
    expect(observedStatuses[observedStatuses.length - 1]).toBe('empty');
    expect(reloadCount).toBe(1);
    unsub();
  });

  it('refuses both automatic and forced replay of outcomeUnknown drafts past the 6-day idempotency retention limit', async () => {
    const kv = makeMemoryKv();
    const queue = createTeamworkMaterialReceiptsQueue(kv);
    const scope = makeScope();
    const crypto = fakeCrypto(43);

    const t0 = 1_700_000_000_000;
    const enq = await queue.enqueueBatch(
      scope,
      [
        {
          projectId: 'proj-1',
          projectName: 'Site Retention',
          materialName: 'Steel Beam',
          unit: 'ton',
          quantity: '2.0000',
          unitCost: '19000000.00',
          currency: 'VND',
          supplierName: 'Hoa Phat',
          supplierContact: '',
          deliveryDate: '2026-04-28',
          receiptNumber: 'RET-01',
          budgetLineId: null,
          budgetLineLabel: null,
          siteLogId: null,
          siteLogLabel: null,
          status: 'submitted',
          notes: '',
        },
      ],
      { crypto, now: () => t0 },
    );
    expect(enq.ok).toBe(true);
    if (!enq.ok) return;
    const item = enq.added[0]!;
    expect(item.firstSentAt).toBeNull();

    const client = makeMockClient();
    const createMock = client.projects.materialReceipts.create as ReturnType<typeof vi.fn>;

    // Attempt 1 at t0 + 1000 loses connection -> persists firstSentAt & outcomeUnknown = true
    createMock.mockRejectedValueOnce(new TypeError('Network request failed'));
    const r1 = await flushMaterialReceiptsQueue({
      queue,
      scope,
      projectId: 'proj-1',
      client,
      forceRetry: false,
      now: () => t0 + 1_000,
    });
    expect(r1.stoppedReason).toBe('offline');
    expect(r1.items[0]?.outcomeUnknown).toBe(true);
    expect(r1.items[0]?.firstSentAt).toBe(t0 + 1_000);
    expect(isMaterialQueueIdempotencyExpired(r1.items[0]!, t0 + 10_000)).toBe(false);

    // Jump clock past MAX_MATERIAL_IDEMPOTENCY_REPLAY_AGE_MS (6 days) -> server key may be purged at 7 days
    const pastLimitNow = t0 + 1_000 + MAX_MATERIAL_IDEMPOTENCY_REPLAY_AGE_MS + 60_000;
    expect(isMaterialQueueIdempotencyExpired(r1.items[0]!, pastLimitNow)).toBe(true);
    expect(isQueuedMaterialReceiptAutoRetryEligible(r1.items[0]!, pastLimitNow)).toBe(false);

    const callsBeforeExpired = createMock.mock.calls.length;

    // Automatic flush refuses to send and marks IDEMPOTENCY_EXPIRED / retryable=false
    const rAutoExpired = await flushMaterialReceiptsQueue({
      queue,
      scope,
      projectId: 'proj-1',
      client,
      forceRetry: false,
      now: () => pastLimitNow,
    });
    expect(createMock.mock.calls.length).toBe(callsBeforeExpired);
    expect(rAutoExpired.syncedCount).toBe(0);
    expect(rAutoExpired.items[0]?.syncStatus).toBe('failed');
    expect(rAutoExpired.items[0]?.retryable).toBe(false);
    expect(rAutoExpired.items[0]?.lastErrorCode).toBe('IDEMPOTENCY_EXPIRED');

    // Manual forceRetry ALSO refuses to send (0 RPC calls) so duplicates can never be created
    const rForcedExpired = await flushMaterialReceiptsQueue({
      queue,
      scope,
      projectId: 'proj-1',
      client,
      forceRetry: true,
      now: () => pastLimitNow + 10_000,
    });
    expect(createMock.mock.calls.length).toBe(callsBeforeExpired);
    expect(rForcedExpired.syncedCount).toBe(0);
    expect(rForcedExpired.items[0]?.lastErrorCode).toBe('IDEMPOTENCY_EXPIRED');

    // User can still explicitly discard after inspecting the server list
    const discardRes = await queue.remove(scope, item.id);
    expect(discardRes).toEqual({ ok: true, items: [] });
  });

  it('skips edit-leased drafts during both automatic and forced flushes until edit lease ends', async () => {
    const kv = makeMemoryKv();
    const queue = createTeamworkMaterialReceiptsQueue(kv);
    const scope = makeScope();
    const crypto = fakeCrypto(47);

    const enq = await queue.enqueueBatch(
      scope,
      [
        {
          projectId: 'proj-1',
          projectName: 'Site Edit Lease',
          materialName: 'Wrong Qty Sand',
          unit: 'm3',
          quantity: '999.0000',
          unitCost: '300000.00',
          currency: 'VND',
          supplierName: '',
          supplierContact: '',
          deliveryDate: '2026-04-28',
          receiptNumber: 'EL-01',
          budgetLineId: null,
          budgetLineLabel: null,
          siteLogId: null,
          siteLogLabel: null,
          status: 'submitted',
          notes: '',
        },
      ],
      { crypto, now: () => 8_000_000 },
    );
    expect(enq.ok).toBe(true);
    if (!enq.ok) return;
    const item = enq.added[0]!;

    const client = makeMockClient();
    const createMock = client.projects.materialReceipts.create as ReturnType<typeof vi.fn>;
    createMock.mockResolvedValue({ receipt: makeReceipt({ id: 'mat-el-1' }), summary: makeSummary() });

    // User opens edit modal -> acquires queue-level edit lease
    queue.beginEdit(item.id);
    expect(queue.isEditing(item.id)).toBe(true);

    // Background reconnect / AppState flush AND forced flush MUST skip the leased draft
    const skippedAuto = await flushMaterialReceiptsQueue({
      queue,
      scope,
      client,
      forceRetry: false,
      now: () => 8_001_000,
    });
    const skippedForced = await flushMaterialReceiptsQueue({
      queue,
      scope,
      client,
      forceRetry: true,
      now: () => 8_002_000,
    });
    expect(skippedAuto.syncedCount).toBe(0);
    expect(skippedForced.syncedCount).toBe(0);
    expect(createMock).not.toHaveBeenCalled();

    // User saves corrected quantity and releases edit lease -> flush sends corrected payload!
    const updated = await queue.updateDraft(
      scope,
      item.id,
      { quantity: '9.0000', materialName: 'Corrected Sand' },
      { crypto, now: () => 8_003_000 },
    );
    expect(updated.ok).toBe(true);
    queue.endEdit(item.id);
    expect(queue.isEditing(item.id)).toBe(false);

    const syncedAfterEdit = await flushMaterialReceiptsQueue({
      queue,
      scope,
      client,
      forceRetry: false,
      now: () => 8_004_000,
    });
    expect(syncedAfterEdit.syncedCount).toBe(1);
    expect(createMock).toHaveBeenCalledTimes(1);
    expect(createMock.mock.calls[0]?.[0]?.quantity).toBe('9.0000');
    expect(createMock.mock.calls[0]?.[0]?.materialName).toBe('Corrected Sand');
  });

  it('enforces queue cap and wipes encrypted queue + idempotency store on sign-out or org switch', async () => {
    const kv = makeMemoryKv();
    const queue = createTeamworkMaterialReceiptsQueue(kv);
    const scope = makeScope();
    const crypto = fakeCrypto(21);

    const overflowBatch = Array.from({ length: MAX_OFFLINE_MATERIAL_RECEIPTS + 1 }, (_, i) => ({
      projectId: 'proj-1',
      projectName: 'Nha xuong',
      materialName: `Vat tu ${i + 1}`,
      unit: 'cai',
      quantity: '1.0000',
      unitCost: '10000.00',
      currency: 'VND' as const,
      supplierName: '',
      supplierContact: '',
      deliveryDate: '2026-04-28',
      receiptNumber: '',
      budgetLineId: null,
      budgetLineLabel: null,
      siteLogId: null,
      siteLogLabel: null,
      status: 'draft' as const,
      notes: '',
    }));
    const overflowRes = await queue.enqueueBatch(scope, overflowBatch, {
      crypto,
      now: () => 4_000_000,
    });
    expect(overflowRes).toEqual({ ok: false, reason: 'queue_full' });

    // Enqueue 1 valid item and bind session wipe listener
    await queue.enqueueBatch(scope, [overflowBatch[0]!], { crypto, now: () => 4_001_000 });
    expect(await queue.load(scope)).toHaveLength(1);

    let currentState: SessionState = {
      status: 'active',
      serverUrl: scope.serverUrl,
      orgSlug: scope.orgSlug,
    };
    let currentUser: string | null = scope.userId;
    const listeners = new Set<() => void>();
    const fakeSession: MaterialReceiptsSessionSource = {
      state: () => currentState,
      boundUserId: () => currentUser,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
    let clearedIdempotency = false;
    const unbind = bindMaterialReceiptsQueueSessionWipe(fakeSession, queue, () => {
      clearedIdempotency = true;
    });

    // Simulate sign-out
    currentState = { status: 'signed-out', notice: null };
    currentUser = null;
    for (const l of listeners) l();
    await new Promise((r) => setTimeout(r, 10));

    expect(clearedIdempotency).toBe(true);
    expect(await queue.load(scope)).toEqual([]);
    unbind();
  });
});

describe('materials-model RPC wrappers, fencing, locks, and i18n label keys', () => {
  it('calls all 9 materialReceipts RPCs plus BOQ and site log pickers with contract payloads', async () => {
    const client = makeMockClient();
    const crypto = fakeCrypto(31);
    const receipt = makeReceipt();
    const summary = makeSummary();
    const proposal: MaterialReceiptAdvisorProposal = {
      id: 'prop-1',
      kind: 'create_verification_task',
      priority: 'high',
      receiptId: receipt.id,
      receiptLabel: receipt.receiptNumber,
      budgetLineId: receipt.budgetLineId,
      budgetLineCode: receipt.budgetLineCode,
      title: 'Kiem tra chenh lech don gia xi mang',
      description: 'Xac minh don gia va chung tu giao nhan tai cong truong',
      rationale: 'Don gia vuot 28% so voi trung binh lich su',
      flagCodes: ['UNIT_PRICE_SPIKE'],
      tainted: true,
      humanApprovalRequired: true,
    };

    (client.projects.materialReceipts.list as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      items: [receipt],
      nextCursor: null,
      summary,
      canManage: true,
    });
    (client.projects.materialReceipts.get as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      receipt,
      budgetLine: {
        id: 'boq-1',
        code: 'MAT-01',
        name: 'Xi mang',
        category: 'materials',
        revisedAmount: '100000000.00',
        currency: 'VND',
        status: 'active',
      },
      siteLog: {
        id: 'log-1',
        logDate: '2026-04-28',
        title: 'Do be tong',
        status: 'submitted',
        photoCount: 3,
      },
      canManage: true,
    });
    (client.projects.materialReceipts.summary as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      summary,
    });
    (client.projects.materialReceipts.create as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      receipt,
      summary,
    });
    (client.projects.materialReceipts.update as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      receipt,
      summary,
    });
    (client.projects.materialReceipts.decide as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      receipt: makeReceipt({ status: 'approved', expenseId: 'exp-1' }),
      summary,
      expenseId: 'exp-1',
    });
    (client.projects.materialReceipts.delete as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      id: receipt.id,
      deleted: true,
      summary,
    });
    (client.projects.materialReceipts.advisor as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      projectId: 'proj-1',
      projectName: 'Nha xuong',
      receiptId: receipt.id,
      budgetLineId: null,
      asOfDate: '2026-04-28',
      locale: 'vi',
      mode: 'deterministic',
      aiState: 'off',
      fallbackReason: 'off',
      agent: 'gm',
      operation: 'projects.material_receipt_advisor',
      summary: 'Co 1 phieu vat tu can xac minh.',
      stats: {
        currency: 'VND',
        scannedReceiptCount: 2,
        pendingReceiptCount: 1,
        approvedReceiptCount: 1,
        scannedBoqLineCount: 1,
        totalApprovedSpend: '45000000.00',
        totalPendingSpend: '11040000.00',
        unallocatedPendingSpend: '0.00',
        criticalCount: 0,
        warnCount: 1,
        infoCount: 0,
        boqRiskCount: 0,
        missingEvidenceReceiptCount: 0,
        duplicateRiskCount: 0,
        priceAnomalyCount: 1,
        staleReceiptCount: 0,
      },
      highlights: ['Don gia tang 28%'],
      findings: [
        {
          id: 'find-1',
          severity: 'warn',
          flagCode: 'UNIT_PRICE_SPIKE',
          receiptId: receipt.id,
          receiptLabel: receipt.receiptNumber,
          budgetLineId: receipt.budgetLineId,
          budgetLineCode: receipt.budgetLineCode,
          title: 'Don gia vat tu tang dot bien',
          detail: 'Can doi chieu bao gia nha cung cap.',
          affectedAmount: '11040000.00',
        },
      ],
      clarificationChecklistDraft: '1. Kiem tra phieu giao nhan PNK-2026-001',
      proposals: [proposal],
      verifiedFlagCodes: ['UNIT_PRICE_SPIKE'],
      notice: null,
      tainted: true,
      humanApprovalRequired: true,
    });
    (
      client.projects.materialReceipts.applyProposal as ReturnType<typeof vi.fn>
    ).mockResolvedValueOnce({
      taskId: 'task-1',
      noteId: null,
      receiptId: receipt.id,
      budgetLineId: receipt.budgetLineId,
      kind: 'create_verification_task',
      tainted: true,
    });
    (client.projects.budgetLines!.list as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      projectCurrency: 'VND',
      lines: [
        {
          id: 'boq-1',
          code: 'MAT-01',
          name: 'Xi mang',
          category: 'materials',
          revisedAmount: '100000000.00',
          currency: 'VND',
          status: 'active',
        },
      ],
    });
    (client.projects.siteLogs!.list as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      items: [
        {
          id: 'log-1',
          logDate: '2026-04-28',
          title: 'Do be tong',
          status: 'submitted',
          photos: [{ id: 'p1' }, { id: 'p2' }, { id: 'p3' }],
        },
      ],
    });

    const listRes = await listProjectMaterialReceiptsOnServer({
      client,
      projectId: 'proj-1',
      status: 'submitted',
      search: 'Xi mang',
    });
    expect(listRes.ok).toBe(true);

    const getRes = await getProjectMaterialReceiptOnServer({
      client,
      projectId: 'proj-1',
      receiptId: receipt.id,
    });
    expect(getRes.ok).toBe(true);

    const summaryRes = await getProjectMaterialReceiptSummaryOnServer({
      client,
      projectId: 'proj-1',
    });
    expect(summaryRes.ok).toBe(true);

    const createRes = await createProjectMaterialReceiptOnServer({
      client,
      crypto,
      projectId: 'proj-1',
      materialName: 'Xi mang PCB40',
      unit: 'bao',
      quantity: '120.0000',
      unitCost: '92000.00',
      currency: 'VND',
      deliveryDate: '2026-04-28',
      status: 'submitted',
      idempotencyKey: 'idem-create-1',
    });
    expect(createRes.ok).toBe(true);

    const updateRes = await updateProjectMaterialReceiptOnServer({
      client,
      crypto,
      projectId: 'proj-1',
      receiptId: receipt.id,
      expectedUpdatedAt: receipt.updatedAt,
      quantity: '125.0000',
      idempotencyKey: 'idem-update-1',
    });
    expect(updateRes.ok).toBe(true);

    const decideRes = await decideProjectMaterialReceiptOnServer({
      client,
      crypto,
      projectId: 'proj-1',
      receiptId: receipt.id,
      expectedUpdatedAt: receipt.updatedAt,
      decision: 'approve',
      recordExpense: true,
      billable: true,
      idempotencyKey: 'idem-decide-1',
    });
    expect(decideRes.ok).toBe(true);
    expect(client.projects.materialReceipts.decide).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedUpdatedAt: receipt.updatedAt,
        decision: 'approve',
        recordExpense: true,
        idempotencyKey: 'idem-decide-1',
      }),
    );

    const delRes = await deleteProjectMaterialReceiptOnServer({
      client,
      crypto,
      projectId: 'proj-1',
      receiptId: receipt.id,
      expectedUpdatedAt: receipt.updatedAt,
      idempotencyKey: 'idem-del-1',
    });
    expect(delRes.ok).toBe(true);
    expect(client.projects.materialReceipts.delete).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: 'proj-1',
        receiptId: receipt.id,
        expectedUpdatedAt: receipt.updatedAt,
        idempotencyKey: 'idem-del-1',
      }),
    );

    const advisorRes = await runProjectMaterialReceiptsAdvisorOnServer({
      client,
      projectId: 'proj-1',
      receiptId: receipt.id,
      locale: 'vi',
    });
    expect(advisorRes.ok).toBe(true);
    if (advisorRes.ok) {
      expect(advisorRes.value.tainted).toBe(true);
      expect(advisorRes.value.humanApprovalRequired).toBe(true);
    }

    const applyRes = await applyProjectMaterialReceiptProposalOnServer({
      client,
      crypto,
      projectId: 'proj-1',
      proposal,
      idempotencyKey: 'idem-prop-1',
    });
    expect(applyRes.ok).toBe(true);
    expect(client.projects.materialReceipts.applyProposal).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: 'proj-1',
        receiptId: receipt.id,
        budgetLineId: receipt.budgetLineId,
        kind: 'create_verification_task',
        idempotencyKey: 'idem-prop-1',
      }),
    );

    const boqRes = await loadMaterialBoqLinesOnServer({ client, projectId: 'proj-1' });
    expect(boqRes.projectCurrency).toBe('VND');
    expect(boqRes.lines).toHaveLength(1);

    const logsRes = await loadMaterialSiteLogsOnServer({ client, projectId: 'proj-1' });
    expect(logsRes).toHaveLength(1);
    expect(logsRes[0]?.photoCount).toBe(3);

    // Stable proposal signature + idempotency key preservation across retries
    const sig1 = buildMaterialReceiptProposalSignature(proposal);
    const sig2 = buildMaterialReceiptProposalSignature({ ...proposal });
    expect(sig1).toBe(sig2);
    const k1 = sharedMaterialReceiptsIdempotencyStore.getOrCreate('s1', 'p1', sig1, crypto);
    const k2 = sharedMaterialReceiptsIdempotencyStore.getOrCreate('s1', 'p1', sig2, crypto);
    expect(k1).toBe(k2);
    sharedMaterialReceiptsIdempotencyStore.clearAll();
  });

  it('fences stale async responses and serializes single-flight actions', async () => {
    const fence = createMaterialReceiptsRequestFence();
    const t1 = fence.next('scope-1', 'proj-1');
    const t2 = fence.next('scope-1', 'proj-1');
    expect(fence.isCurrent(t1)).toBe(false);
    expect(fence.isCurrent(t2)).toBe(true);
    fence.invalidate();
    expect(fence.isCurrent(t2)).toBe(false);

    const lock = createMaterialReceiptsActionLock();
    let active = 0;
    let peak = 0;
    const run = async () => {
      if (!lock.tryAcquire('receipt:decide:1')) return 'blocked';
      try {
        active += 1;
        peak = Math.max(peak, active);
        await Promise.resolve();
        return 'ran';
      } finally {
        active -= 1;
        lock.release('receipt:decide:1');
      }
    };
    const [r1, r2] = await Promise.all([run(), run()]);
    expect(peak).toBe(1);
    expect([r1, r2].sort()).toEqual(['blocked', 'ran']);
  });

  it('maps every status, aiState, severity, priority, proposal kind, and flag code to valid VI/EN keys', () => {
    for (const status of ['draft', 'submitted', 'approved', 'rejected'] as const) {
      const key = materialReceiptStatusLabelKey(status);
      expect(MESSAGES.vi[key]).toBeTruthy();
      expect(MESSAGES.en[key]).toBeTruthy();
    }
    expect(materialAdvisorAiStateLabelKey('used')).toBeNull();
    for (const state of [
      'off',
      'paused',
      'forbidden',
      'budget',
      'busy',
      'refused',
      'unavailable',
    ] as const) {
      const key = materialAdvisorAiStateLabelKey(state);
      expect(key).not.toBeNull();
      if (key) {
        expect(MESSAGES.vi[key]).toBeTruthy();
        expect(MESSAGES.en[key]).toBeTruthy();
      }
    }
    for (const sev of ['critical', 'warn', 'info'] as const) {
      const key = materialAdvisorSeverityLabelKey(sev);
      expect(MESSAGES.vi[key]).toBeTruthy();
      expect(MESSAGES.en[key]).toBeTruthy();
    }
    for (const prio of ['high', 'medium', 'low'] as const) {
      const key = materialAdvisorPriorityLabelKey(prio);
      expect(MESSAGES.vi[key]).toBeTruthy();
      expect(MESSAGES.en[key]).toBeTruthy();
    }
    for (const kind of ['create_verification_task', 'create_audit_note'] as const) {
      const key = materialAdvisorProposalKindLabelKey(kind);
      expect(MESSAGES.vi[key]).toBeTruthy();
      expect(MESSAGES.en[key]).toBeTruthy();
    }
    const allFlags: readonly MaterialReceiptAdvisorFlagCode[] = [
      'NO_RECEIPTS',
      'NO_PENDING_RECEIPTS',
      'BOQ_OVER_BUDGET',
      'BOQ_NEAR_BUDGET',
      'BOQ_LINE_ARCHIVED',
      'BOQ_UNALLOCATED',
      'MISSING_SITE_LOG',
      'DRAFT_SITE_LOG',
      'SITE_LOG_NO_PHOTOS',
      'DUPLICATE_RECEIPT_NUMBER',
      'POTENTIAL_DUPLICATE_DELIVERY',
      'UNIT_PRICE_SPIKE',
      'ZERO_TOTAL_RECEIPT',
      'STALE_SUBMITTED_RECEIPT',
      'INCOMPLETE_RECEIPT_REFERENCE',
    ];
    for (const flag of allFlags) {
      const key = materialAdvisorFlagLabelKey(flag);
      expect(MESSAGES.vi[key]).toBeTruthy();
      expect(MESSAGES.en[key]).toBeTruthy();
    }
  });
});

describe('click-only @Vy compliance, no post-delete get, runtime/account wipe, and VI/EN parity', () => {
  it('verifies MaterialReceiptsAdvisorCard is strictly click-only with zero coworker chat UI', () => {
    const advisorSrc = readFileSync(
      join(SRC_ROOT, 'screens/teamwork/MaterialReceiptsAdvisorCard.tsx'),
      'utf8',
    );
    const sheetSrc = readFileSync(
      join(SRC_ROOT, 'screens/teamwork/ProjectMaterialReceiptsSheet.tsx'),
      'utf8',
    );

    // Must not call runProjectMaterialReceiptsAdvisorOnServer or handleRunAdvisor inside any useEffect block
    const useEffectBlocks: string[] = [];
    for (const match of advisorSrc.matchAll(/\buseEffect\s*\(/g)) {
      const start = match.index ?? 0;
      let depth = 0;
      let end = start;
      for (let i = start; i < advisorSrc.length; i += 1) {
        const ch = advisorSrc[i];
        if (ch === '(') depth += 1;
        else if (ch === ')') {
          depth -= 1;
          if (depth === 0) {
            end = i + 1;
            break;
          }
        }
      }
      useEffectBlocks.push(advisorSrc.slice(start, end));
    }
    expect(useEffectBlocks.length).toBeGreaterThan(0);
    for (const block of useEffectBlocks) {
      expect(block).not.toContain('runProjectMaterialReceiptsAdvisorOnServer');
      expect(block).not.toContain('handleRunAdvisor');
    }
    expect(advisorSrc.match(/runProjectMaterialReceiptsAdvisorOnServer\s*\(/g)).toHaveLength(1);
    expect(sheetSrc).not.toContain('runProjectMaterialReceiptsAdvisorOnServer');
    expect(advisorSrc).toContain('sharePort.copyText(');

    // Never add "Hoi <coworker>" or coworker chat drawer/switcher
    for (const src of [advisorSrc, sheetSrc]) {
      expect(src).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty|Vy)/i);
      expect(src).not.toMatch(/Ask\s+(Ly|Uy|Dy|My|Ty)/i);
      expect(src).not.toMatch(/coworkerChat|chatDrawer|chatSwitcher/i);
    }
  });

  it('verifies delete handler never refetches deleted receipt on success and refreshes detail on stale/locked conflict', () => {
    const sheetSrc = readFileSync(
      join(SRC_ROOT, 'screens/teamwork/ProjectMaterialReceiptsSheet.tsx'),
      'utf8',
    );
    const delMatch = /const executeDeleteReceipt = async[\s\S]*?\n  \};/.exec(sheetSrc);
    expect(delMatch).not.toBeNull();
    if (delMatch) {
      const body = delMatch[0];
      expect(body).not.toContain('getProjectMaterialReceiptOnServer');
      expect(body).toContain('removeDeletedReceiptFromList');
      // Success path (after `if (!outcome.ok) { ... return; }`) must never call loadDetail
      const afterErrorBranch = body.split('removeDeletedReceiptFromList')[1] ?? '';
      expect(afterErrorBranch).not.toContain('loadDetail');
      // Stale/locked error path refreshes the still-existing detail so user is never stuck
      expect(body).toContain("outcome.kind === 'stale' || outcome.kind === 'locked'");
      expect(body).toContain('void loadDetail(receipt.id)');
    }
  });

  it('wipes teamworkMaterialsQueue and sharedMaterialReceiptsIdempotencyStore across runtime, App, and AccountPrivacyScreen', () => {
    const runtimeSrc = readFileSync(join(SRC_ROOT, 'runtime.ts'), 'utf8');
    const appSrc = readFileSync(join(SRC_ROOT, 'App.tsx'), 'utf8');
    const accountSrc = readFileSync(join(SRC_ROOT, 'screens/account/AccountPrivacyScreen.tsx'), 'utf8');
    const accountModelSrc = readFileSync(join(SRC_ROOT, 'screens/account/model.ts'), 'utf8');

    expect(runtimeSrc).toContain('teamworkMaterialsQueue');
    expect(runtimeSrc).toContain('bindMaterialReceiptsQueueSessionWipe');
    expect(runtimeSrc).toContain('sharedMaterialReceiptsIdempotencyStore.clearAll()');

    expect(accountModelSrc).toContain('clearTeamworkMaterialsQueue');
    expect(appSrc).toContain('teamworkMaterialsQueue.clear()');
    expect(appSrc).toContain('clearTeamworkMaterialsQueue');
    expect(accountSrc).toContain('clearTeamworkMaterialsQueue');
    expect(accountSrc).toContain('teamworkMaterialsQueue.clear()');
    expect(accountSrc).toContain('watchMaterialReceiptsQueuePendingCount');
    expect(accountSrc).toContain('teamwork.materials.queue.disconnectWarning');
  });

  it('wires workspace-level background flush, sheet queue subscription, and list invalidation on decide/delete', () => {
    const screenSrc = readFileSync(
      join(SRC_ROOT, 'screens/teamwork/TeamworkWorkspaceScreen.tsx'),
      'utf8',
    );
    const sheetSrc = readFileSync(
      join(SRC_ROOT, 'screens/teamwork/ProjectMaterialReceiptsSheet.tsx'),
      'utf8',
    );
    expect(screenSrc).toContain('teamworkMaterialsQueue.load(');
    expect(screenSrc).toContain('teamworkMaterialsQueue.subscribe(');
    expect(screenSrc).toContain('queuedMaterialReceipts.length');
    expect(screenSrc).toContain('flushMaterialReceiptsQueue({');
    expect(screenSrc).toContain('runMaterialReceiptsQueueFlush');
    expect(sheetSrc).toContain('materialsQueue.subscribe(');
    expect(sheetSrc).toContain('listFenceRef.current.invalidate()');
  });

  it('gates material receipts entry points and API calls on manager permissions to match server assertCanManage', () => {
    const pulseSrc = readFileSync(
      join(SRC_ROOT, 'screens/teamwork/ProjectsPulseView.tsx'),
      'utf8',
    );
    const screenSrc = readFileSync(
      join(SRC_ROOT, 'screens/teamwork/TeamworkWorkspaceScreen.tsx'),
      'utf8',
    );
    const sheetSrc = readFileSync(
      join(SRC_ROOT, 'screens/teamwork/ProjectMaterialReceiptsSheet.tsx'),
      'utf8',
    );
    expect(pulseSrc).toContain('onOpenMaterialReceipts && project.canManage');
    expect(pulseSrc).toContain('onOpenMaterialReceipts && headerName && headerCanManage');
    expect(screenSrc).toContain('<ProjectMaterialReceiptsSheet');
    expect(sheetSrc).toContain('if (!canManage)');
    expect(sheetSrc).toContain('if (isOfflineOrReadOnly || !canMutate) return;');
  });

  it('enforces mobile hygiene (SPDX, zero console.*, zero hardcoded UUIDs, zero em dashes, zero float money parsing)', () => {
    const files = [
      'screens/teamwork/i18n-materials.ts',
      'screens/teamwork/materials-model.ts',
      'screens/teamwork/MaterialReceiptsAdvisorCard.tsx',
      'screens/teamwork/ProjectMaterialReceiptsSheet.tsx',
    ];
    const uuidRegex = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

    for (const rel of files) {
      const src = readFileSync(join(SRC_ROOT, rel), 'utf8');
      const firstFive = src.split('\n').slice(0, 5).join('\n');
      expect(firstFive).toContain('SPDX-License-Identifier: AGPL-3.0-only');
      expect(src).not.toMatch(/\bconsole\.(log|warn|error|info|debug)\s*\(/);
      expect(src).not.toMatch(uuidRegex);
      expect(src).not.toMatch(/[—–]/);
      expect(src).not.toMatch(/\bparseFloat\s*\(/);
    }
  });

  it('maintains 1:1 VI/EN key and placeholder parity with zero em/en dashes', () => {
    const viKeys = Object.keys(MATERIALS_MESSAGES_VI).sort();
    const enKeys = Object.keys(MATERIALS_MESSAGES_EN).sort();
    expect(viKeys).toEqual(enKeys);

    const placeholderRegex = /\{([a-zA-Z0-9_]+)\}/g;
    for (const key of viKeys) {
      const k = key as keyof typeof MATERIALS_MESSAGES_VI;
      const viText = MATERIALS_MESSAGES_VI[k];
      const enText = MATERIALS_MESSAGES_EN[k];
      expect(viText.trim().length).toBeGreaterThan(0);
      expect(enText.trim().length).toBeGreaterThan(0);
      expect(viText).not.toMatch(/[—–]/);
      expect(enText).not.toMatch(/[—–]/);

      const viVars = Array.from(viText.matchAll(placeholderRegex), (m) => m[1]).sort();
      const enVars = Array.from(enText.matchAll(placeholderRegex), (m) => m[1]).sort();
      expect(viVars).toEqual(enVars);
      expect(MESSAGES.vi[k]).toBe(viText);
      expect(MESSAGES.en[k]).toBe(enText);
    }
  });
});
