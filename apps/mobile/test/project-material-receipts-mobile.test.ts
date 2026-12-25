// SPDX-License-Identifier: AGPL-3.0-only
// Unit and static-contract tests for Mobile Project Site Material Delivery Receipts,
// Persistent Offline Field Queue, and Click-Only @Vy Audit Advisor (issue #12625, Wave 42A S1).

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type { KeyValue } from '../src/auth/vault.ts';
import { MESSAGES } from '../src/i18n.ts';
import {
  MATERIALS_MESSAGES_EN,
  MATERIALS_MESSAGES_VI,
} from '../src/screens/teamwork/i18n-materials.ts';
import {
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
  isPositiveDecimalAmount,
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

function makeMemoryKv(): KeyValue & { dump: () => Map<string, string> } {
  const store = new Map<string, string>();
  return {
    async get(key: string): Promise<string | null> {
      return store.get(key) ?? null;
    },
    async set(key: string, value: string): Promise<void> {
      store.set(key, value);
    },
    async del(key: string): Promise<void> {
      store.delete(key);
    },
    dump: () => store,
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
    supplierContact: overrides.supplierContact ?? '0909123456',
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
  it('parses and normalizes 4dp quantities with ROUND_HALF_UP and rejects ambiguous/invalid values', () => {
    expect(parseMaterialQuantityToScaled4('12')).toBe(120_000n);
    expect(parseMaterialQuantityToScaled4('12.34565')).toBe(123_457n);
    expect(parseMaterialQuantityToScaled4('12.34564')).toBe(123_456n);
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

  it('parses VND (0dp integer) and USD (2dp) money inputs without floating-point drift', () => {
    expect(normalizeMaterialMoneyInput('92000', 'VND')).toBe('92000.00');
    expect(normalizeMaterialMoneyInput('92.000', 'VND')).toBe('92000.00');
    expect(normalizeMaterialMoneyInput('92,000', 'VND')).toBe('92000.00');
    expect(normalizeMaterialMoneyInput('0', 'VND')).toBe('0.00');
    expect(normalizeMaterialMoneyInput('92000.50', 'VND')).toBeNull();
    expect(normalizeMaterialMoneyInput('-100', 'VND')).toBeNull();

    expect(parseMaterialMoneyToScaled2('19.99', 'USD')).toBe(1999n);
    expect(normalizeMaterialMoneyInput('1,234.565', 'USD')).toBe('1234.57');
    expect(normalizeMaterialMoneyInput('1,234.564', 'USD')).toBe('1234.56');
    expect(normalizeMaterialMoneyInput('1.234,56', 'USD')).toBe('1234.56');
    expect(normalizeMaterialMoneyInput('0.00', 'USD')).toBe('0.00');

    expect(toMaterialInputAmountString('92000.00', 'VND')).toBe('92000');
    expect(toMaterialInputAmountString('19.99', 'USD')).toBe('19.99');
    expect(resolveMaterialReceiptProjectCurrency('usd')).toBe('USD');
    expect(resolveMaterialReceiptProjectCurrency('VND')).toBe('VND');
    expect(resolveMaterialReceiptProjectCurrency('EUR')).toBe('VND');
    expect(resolveMaterialReceiptProjectCurrency(null)).toBe('VND');
  });

  it('computes single-line and multi-line batch totals with exact BigInt arithmetic', () => {
    // VND rounds total to whole dong (0dp) using ROUND_HALF_UP
    const vndLine = computeMaterialReceiptPreview({
      quantityRaw: '12.5',
      unitCostRaw: '92001',
      currency: 'VND',
    });
    expect(vndLine).toEqual({
      ok: true,
      quantity: '12.5000',
      unitCost: '92001.00',
      totalAmount: '1150013.00',
    });

    // USD preserves 2dp cents using ROUND_HALF_UP
    const usdLine = computeMaterialReceiptPreview({
      quantityRaw: '2.5',
      unitCostRaw: '10.05',
      currency: 'USD',
    });
    expect(usdLine).toEqual({
      ok: true,
      quantity: '2.5000',
      unitCost: '10.05',
      totalAmount: '25.13',
    });

    // Zero unit cost is valid (e.g. warranty replacement delivery)
    const zeroLine = computeMaterialReceiptPreview({
      quantityRaw: '10',
      unitCostRaw: '0',
      currency: 'VND',
    });
    expect(zeroLine).toEqual({
      ok: true,
      quantity: '10.0000',
      unitCost: '0.00',
      totalAmount: '0.00',
    });

    // Multi-line batch preview sums valid lines without float error
    const batch = computeMaterialReceiptBatchPreview({
      currency: 'USD',
      lines: [
        { id: 'l1', materialName: 'Steel', unit: 'kg', quantity: '0.1', unitCost: '1.00' },
        { id: 'l2', materialName: 'Wire', unit: 'kg', quantity: '0.2', unitCost: '1.00' },
      ],
    });
    expect(batch.allValid).toBe(true);
    expect(batch.validCount).toBe(2);
    expect(batch.totalAmount).toBe('0.30');

    // Invalid line marks batch invalid while still computing valid lines sum
    const partialBatch = computeMaterialReceiptBatchPreview({
      currency: 'VND',
      lines: [
        { id: 'l1', materialName: 'Cement', unit: 'bag', quantity: '10', unitCost: '90000' },
        { id: 'l2', materialName: 'Sand', unit: 'm3', quantity: '1.000', unitCost: '250000' },
      ],
    });
    expect(partialBatch.allValid).toBe(false);
    expect(partialBatch.validCount).toBe(1);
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

    expect(isMaterialReceiptLocked('draft')).toBe(false);
    expect(isMaterialReceiptLocked('submitted')).toBe(false);
    expect(isMaterialReceiptLocked('approved')).toBe(true);
    expect(isMaterialReceiptLocked('rejected')).toBe(true);

    // Manager on active project
    expect(canEditMaterialReceipt(true, 'active', draft)).toBe(true);
    expect(canEditMaterialReceipt(true, 'active', submitted)).toBe(true);
    expect(canEditMaterialReceipt(true, 'active', approved)).toBe(false);
    expect(canEditMaterialReceipt(true, 'active', rejected)).toBe(false);

    expect(canDecideMaterialReceipt(true, 'active', submitted)).toBe(true);
    expect(canDecideMaterialReceipt(true, 'active', draft)).toBe(false);
    expect(canDecideMaterialReceipt(true, 'active', approved)).toBe(false);
    expect(canDecideMaterialReceipt(true, 'active', rejected)).toBe(false);

    expect(canDeleteMaterialReceipt(true, 'active', draft)).toBe(true);
    expect(canDeleteMaterialReceipt(true, 'active', submitted)).toBe(true);
    expect(canDeleteMaterialReceipt(true, 'active', approved)).toBe(false);
    expect(canDeleteMaterialReceipt(true, 'active', rejected)).toBe(false);

    // Non-manager member: strictly read-only
    expect(canEditMaterialReceipt(false, 'active', draft)).toBe(false);
    expect(canDecideMaterialReceipt(false, 'active', submitted)).toBe(false);
    expect(canDeleteMaterialReceipt(false, 'active', submitted)).toBe(false);

    // Archived project: strictly read-only even for manager
    expect(canEditMaterialReceipt(true, 'archived', submitted)).toBe(false);
    expect(canDecideMaterialReceipt(true, 'archived', submitted)).toBe(false);
    expect(canDeleteMaterialReceipt(true, 'archived', submitted)).toBe(false);
  });

  it('disables recordExpense on zero-total receipt or archived BOQ line', () => {
    const activeReceipt = makeReceipt({ totalAmount: '11040000.00', budgetLineStatus: 'active' });
    expect(canRecordExpenseOnMaterialApproval(activeReceipt)).toEqual({ allowed: true });

    const zeroReceipt = makeReceipt({ totalAmount: '0.00', budgetLineStatus: 'active' });
    expect(canRecordExpenseOnMaterialApproval(zeroReceipt)).toEqual({
      allowed: false,
      reason: 'zero_total',
    });

    const archivedBoqReceipt = makeReceipt({
      totalAmount: '11040000.00',
      budgetLineId: 'boq-1',
      budgetLineStatus: 'archived',
    });
    expect(isMaterialReceiptBudgetLineArchived(archivedBoqReceipt)).toBe(true);
    expect(canRecordExpenseOnMaterialApproval(archivedBoqReceipt)).toEqual({
      allowed: false,
      reason: 'archived_boq',
    });

    // Also checks BOQ picker fallback if receipt omits status
    const missingStatusReceipt = makeReceipt({
      budgetLineId: 'boq-2',
      budgetLineStatus: null,
    });
    expect(
      canRecordExpenseOnMaterialApproval(missingStatusReceipt, [
        {
          id: 'boq-2',
          code: 'MAT-02',
          name: 'Old BOQ',
          category: 'materials',
          revisedAmount: '5000000.00',
          currency: 'VND',
          status: 'archived',
        },
      ]),
    ).toEqual({
      allowed: false,
      reason: 'archived_boq',
    });
  });

  it('pins decide concurrency snapshot and applies synchronous local cache transitions', () => {
    const receipt = makeReceipt({ id: 'mat-1', updatedAt: '2026-04-28T08:00:00.000Z' });
    const pinned = createDecideMaterialReceiptSnapshot({ receipt, openToken: 1 });
    expect(pinned.expectedUpdatedAt).toBe('2026-04-28T08:00:00.000Z');
    expect(pinned.recordExpenseDefault).toBe(true);

    // Background refetch updates receipt.updatedAt, but pinned snapshot MUST NOT silently re-init
    const backgroundUpdated = makeReceipt({ id: 'mat-1', updatedAt: '2026-04-28T08:05:00.000Z' });
    expect(
      shouldReinitDecideMaterialReceiptSnapshot({
        current: pinned,
        nextReceipt: backgroundUpdated,
        openToken: 1,
      }),
    ).toBe('keep');

    // Explicit Reload Latest bumps openToken -> re-init
    expect(
      shouldReinitDecideMaterialReceiptSnapshot({
        current: pinned,
        nextReceipt: backgroundUpdated,
        openToken: 2,
      }),
    ).toBe('reinit');

    // If receipt became approved/rejected on server -> close modal
    const lockedReceipt = makeReceipt({ id: 'mat-1', status: 'approved' });
    expect(
      shouldReinitDecideMaterialReceiptSnapshot({
        current: pinned,
        nextReceipt: lockedReceipt,
        openToken: 1,
      }),
    ).toBe('close');

    // Synchronous local cache lock on decide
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
        nextCursor: { deliveryDate: '2026-04-28', id: 'mat-2' },
        loading: false,
        loadingMore: false,
        isOfflineOrReadOnly: false,
      }),
    ).toBe(true);
    expect(
      canLoadMoreMaterialReceipts({
        nextCursor: { deliveryDate: '2026-04-28', id: 'mat-2' },
        loading: false,
        loadingMore: true,
        isOfflineOrReadOnly: false,
      }),
    ).toBe(false);
  });

  it('classifies conflict, locked, archived BOQ, auth, mfa, forbidden, and offline errors', () => {
    const staleErr = makeKernelError('PROJECT_MATERIAL_RECEIPT_STALE', 409);
    expect(isMaterialReceiptStaleError(staleErr)).toBe(true);
    expect(classifyMaterialReceiptError(staleErr).kind).toBe('conflict');

    const lockedErr = makeKernelError('PROJECT_MATERIAL_RECEIPT_LOCKED', 409);
    expect(isMaterialReceiptLockedError(lockedErr)).toBe(true);
    expect(classifyMaterialReceiptError(lockedErr).kind).toBe('locked');

    const boqErr = makeKernelError('PROJECT_BUDGET_LINE_ARCHIVED', 409);
    expect(isMaterialReceiptArchivedBoqError(boqErr)).toBe(true);
    expect(classifyMaterialReceiptError(boqErr).kind).toBe('conflict');

    expect(classifyMaterialReceiptError(makeKernelError('FORBIDDEN', 403)).kind).toBe('forbidden');
    expect(classifyMaterialReceiptError(makeKernelError('NOT_FOUND', 404)).kind).toBe('not-found');
    expect(classifyMaterialReceiptError(makeKernelError('MFA_REQUIRED', 403)).kind).toBe('mfa');
    expect(classifyMaterialReceiptError(new TypeError('Network request failed')).kind).toBe(
      'offline',
    );

    expect(shouldRetainMaterialIdempotencyKeyAfterError('offline')).toBe(true);
    expect(shouldRetainMaterialIdempotencyKeyAfterError('unknown')).toBe(true);
    expect(shouldRetainMaterialIdempotencyKeyAfterError('conflict')).toBe(false);
    expect(shouldRetainMaterialIdempotencyKeyAfterError('locked')).toBe(false);
  });
});

describe('persistent offline field queue, reconnect flush, deduplication, and session wipe', () => {
  it('persists chunked drafts in encrypted KeyValue, recovers syncing->pending, and enforces scope isolation', async () => {
    const kv = makeMemoryKv();
    const queue = createTeamworkMaterialReceiptsQueue(kv);
    const scopeA = makeScope({ orgId: 'org-a', userId: 'user-a' });
    const scopeB = makeScope({ orgId: 'org-b', userId: 'user-a' });
    const crypto = fakeCrypto(5);

    const enq = await queue.enqueue(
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
          supplierContact: '0912000111',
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
      { crypto, now: 1_000_000 },
    );

    expect(enq.ok).toBe(true);
    if (!enq.ok) return;
    expect(enq.added).toHaveLength(1);
    const addedItem = enq.added[0]!;
    expect(addedItem.idempotencyKey).toBeTruthy();
    expect(addedItem.status).toBe('pending');
    expect(addedItem.attempts).toBe(0);

    // Scope B cannot see Scope A's queued receipts
    expect(await queue.list(scopeB, 'proj-1')).toEqual([]);
    expect(await queue.list(scopeA, 'proj-2')).toEqual([]);
    expect(await queue.list(scopeA, 'proj-1')).toHaveLength(1);

    // Mark syncing then simulate app restart (new queue instance on same KV) -> recovers to pending
    await queue.markSyncing(scopeA, addedItem.localId, 1_001_000);
    const restartedQueue = createTeamworkMaterialReceiptsQueue(kv);
    const recovered = await restartedQueue.recoverInFlight(scopeA, 1_002_000);
    expect(recovered).toHaveLength(1);
    expect(recovered[0]?.status).toBe('pending');
    expect(recovered[0]?.idempotencyKey).toBe(addedItem.idempotencyKey);
  });

  it('preserves stable idempotencyKey across transient failure + reconnect flush without duplicates', async () => {
    const kv = makeMemoryKv();
    const queue = createTeamworkMaterialReceiptsQueue(kv);
    const scope = makeScope();
    const crypto = fakeCrypto(9);

    const enq = await queue.enqueue(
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
      { crypto, now: 2_000_000 },
    );
    expect(enq.ok).toBe(true);
    if (!enq.ok) return;
    const stableKey = enq.added[0]!.idempotencyKey;

    const client = makeMockClient();
    const createMock = client.projects.materialReceipts.create as ReturnType<typeof vi.fn>;
    // First attempt fails with transient network error
    createMock.mockRejectedValueOnce(new TypeError('Network request failed'));

    const firstFlush = await flushMaterialReceiptsQueue({
      queue,
      scope,
      projectId: 'proj-1',
      client,
      crypto,
      now: () => 2_001_000,
    });
    expect(firstFlush.syncedCount).toBe(0);
    expect(firstFlush.deferredCount).toBe(1);
    expect(firstFlush.remaining).toHaveLength(1);
    expect(firstFlush.remaining[0]?.idempotencyKey).toBe(stableKey);
    expect(firstFlush.remaining[0]?.attempts).toBe(1);

    // Before backoff elapses, non-forced flush defers without calling server again
    const deferredFlush = await flushMaterialReceiptsQueue({
      queue,
      scope,
      projectId: 'proj-1',
      client,
      crypto,
      now: () => 2_002_000,
    });
    expect(deferredFlush.syncedCount).toBe(0);
    expect(createMock).toHaveBeenCalledTimes(1);

    // Reconnect / forced flush sends the EXACT SAME idempotencyKey and clears queue
    createMock.mockResolvedValueOnce({ receipt: makeReceipt({ id: 'mat-new' }) });
    const secondFlush = await flushMaterialReceiptsQueue({
      queue,
      scope,
      projectId: 'proj-1',
      client,
      crypto,
      forceRetry: true,
      now: () => 2_003_000,
    });
    expect(secondFlush.syncedCount).toBe(1);
    expect(secondFlush.remaining).toEqual([]);
    expect(createMock).toHaveBeenCalledTimes(2);
    expect(createMock.mock.calls[0]?.[0]?.idempotencyKey).toBe(stableKey);
    expect(createMock.mock.calls[1]?.[0]?.idempotencyKey).toBe(stableKey);
    expect(computeMaterialSyncBackoffMs(1)).toBeGreaterThan(0);
    expect(computeMaterialSyncBackoffMs(10)).toBeLessThanOrEqual(300_000);
  });

  it('supports editing queued drafts (rotates key after prior attempt) and discarding drafts', async () => {
    const kv = makeMemoryKv();
    const queue = createTeamworkMaterialReceiptsQueue(kv);
    const scope = makeScope();
    const crypto = fakeCrypto(15);

    const enq = await queue.enqueue(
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
      { crypto, now: 3_000_000 },
    );
    expect(enq.ok).toBe(true);
    if (!enq.ok) return;
    const item = enq.added[0]!;

    // Edit before first attempt preserves original idempotencyKey
    const edited1 = await queue.updateDraft(
      scope,
      item.localId,
      { quantity: '5500.0000', notes: 'Sua lai so luong' },
      { crypto, now: 3_001_000 },
    );
    expect(edited1?.quantity).toBe('5500.0000');
    expect(edited1?.idempotencyKey).toBe(item.idempotencyKey);

    // Record a failed attempt, then edit -> rotates idempotencyKey so new payload is not swallowed by stale server cache
    await queue.markFailed(scope, item.localId, {
      permanent: true,
      errorCode: 'PROJECT_BUDGET_LINE_ARCHIVED',
      errorMessage: 'Archived BOQ',
      now: 3_002_000,
    });
    const edited2 = await queue.updateDraft(
      scope,
      item.localId,
      { budgetLineId: null, budgetLineLabel: null },
      { crypto, now: 3_003_000 },
    );
    expect(edited2?.status).toBe('pending');
    expect(edited2?.attempts).toBe(0);
    expect(edited2?.idempotencyKey).not.toBe(item.idempotencyKey);

    // Discard removes draft permanently
    const afterRemove = await queue.remove(scope, item.localId);
    expect(afterRemove).toEqual([]);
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
    const overflowRes = await queue.enqueue(scope, overflowBatch, { crypto, now: 4_000_000 });
    expect(overflowRes).toEqual({ ok: false, reason: 'queue_full' });

    // Enqueue 1 valid item and bind session wipe listener
    await queue.enqueue(scope, [overflowBatch[0]!], { crypto, now: 4_001_000 });
    expect(await queue.list(scope)).toHaveLength(1);

    let currentState:
      | { status: 'active'; serverUrl: string; orgSlug: string }
      | { status: 'signed-out' } = {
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
    currentState = { status: 'signed-out' };
    currentUser = null;
    for (const l of listeners) l();
    await new Promise((r) => setTimeout(r, 10));

    expect(clearedIdempotency).toBe(true);
    expect(await queue.list(scope)).toEqual([]);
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
    });
    (client.projects.materialReceipts.summary as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      summary,
    });
    (client.projects.materialReceipts.create as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      receipt,
    });
    (client.projects.materialReceipts.update as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      receipt,
    });
    (client.projects.materialReceipts.decide as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      receipt: makeReceipt({ status: 'approved', expenseId: 'exp-1' }),
      expenseId: 'exp-1',
    });
    (client.projects.materialReceipts.delete as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      id: receipt.id,
      deleted: true,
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
      summary: { currency: 'VND' },
    });
    (client.projects.siteLogs!.list as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      items: [
        {
          id: 'log-1',
          logDate: '2026-04-28',
          title: 'Do be tong',
          status: 'submitted',
          photoCount: 3,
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

describe('click-only @Vy compliance, no post-delete get, runtime wipe, and VI/EN parity', () => {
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

  it('verifies delete handler never refetches deleted receipt via get', () => {
    const sheetSrc = readFileSync(
      join(SRC_ROOT, 'screens/teamwork/ProjectMaterialReceiptsSheet.tsx'),
      'utf8',
    );
    const delMatch = /async function executeDeleteReceipt[\s\S]*?\n  \}/.exec(sheetSrc);
    expect(delMatch).not.toBeNull();
    if (delMatch) {
      expect(delMatch[0]).not.toContain('getProjectMaterialReceiptOnServer');
      expect(delMatch[0]).not.toContain('loadReceiptDetail');
      expect(delMatch[0]).toContain('removeDeletedReceiptFromList');
    }
  });

  it('wipes teamworkMaterialsQueue and sharedMaterialReceiptsIdempotencyStore on session wipe in runtime.ts', () => {
    const runtimeSrc = readFileSync(join(SRC_ROOT, 'runtime.ts'), 'utf8');
    expect(runtimeSrc).toContain('teamworkMaterialsQueue');
    expect(runtimeSrc).toContain('bindMaterialReceiptsQueueSessionWipe');
    expect(runtimeSrc).toContain('sharedMaterialReceiptsIdempotencyStore.clearAll()');
  });

  it('exposes material receipts entry points to both members and managers (clean read-only view)', () => {
    const pulseSrc = readFileSync(
      join(SRC_ROOT, 'screens/teamwork/ProjectsPulseView.tsx'),
      'utf8',
    );
    const screenSrc = readFileSync(
      join(SRC_ROOT, 'screens/teamwork/TeamworkWorkspaceScreen.tsx'),
      'utf8',
    );
    expect(pulseSrc).toContain('onOpenMaterialReceipts');
    expect(screenSrc).toContain('<ProjectMaterialReceiptsSheet');
    expect(screenSrc).not.toContain('materialReceiptsTarget && materialReceiptsTarget.canManage');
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
