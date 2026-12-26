// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 41B Slice 2 (#12614): Unit tests for decimal.js quantity & money math,
// currency rounding (VND 0dp / USD 2dp, quantity 4dp), BOQ variance helpers,
// archived-BOQ & zero-total recordExpense guard, RBAC/lifecycle helpers, request fencing,
// all 7 typed oRPC wrappers, route view parsing, and 1:1 VI/EN i18n parity.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PROJECT_MATERIAL_RECEIPT_AMOUNT_MAX,
  PROJECT_MATERIAL_RECEIPT_QUANTITY_MAX,
  type ProjectMaterialReceiptDecideResult,
  type ProjectMaterialReceiptDeleteResult,
  type ProjectMaterialReceiptDetail,
  type ProjectMaterialReceiptItem,
  type ProjectMaterialReceiptListResult,
  type ProjectMaterialReceiptMutateResult,
  type ProjectMaterialReceiptSummary,
  type ProjectMaterialReceiptSummaryResult,
} from '@ludy/kernel-contract';
import { describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import {
  boqUtilizationBarPct,
  canAccessMaterialReceiptsTab,
  canDecideMaterialReceipt,
  canDeleteMaterialReceipt,
  canEditMaterialReceipt,
  canMutateMaterialReceipts,
  canRecordExpenseOnMaterialApproval,
  computeMaterialReceiptPreview,
  createMaterialReceiptRequestFence,
  createProjectMaterialReceipt,
  decideProjectMaterialReceipt,
  deleteProjectMaterialReceipt,
  extractMaterialReceiptErrorCode,
  formatMaterialAmount,
  formatMaterialQuantityTrimmed,
  getProjectMaterialReceipt,
  getProjectMaterialReceiptSummary,
  isBoqVarianceNegative,
  isMaterialReceiptArchivedBoqError,
  isMaterialReceiptBudgetLineArchived,
  isMaterialReceiptLocked,
  isMaterialReceiptLockedError,
  isMaterialReceiptStaleError,
  isMaterialReceiptZeroTotal,
  isPositiveDecimalAmount,
  listProjectMaterialReceipts,
  materialReceiptStatusBadgeVariant,
  normalizeMaterialMoneyInput,
  normalizeMaterialQuantityInput,
  parseMaterialMoneyInput,
  parseMaterialQuantityInput,
  resolveMaterialReceiptProjectCurrency,
  toInputMaterialAmountString,
  toInputQuantityString,
  updateProjectMaterialReceipt,
  type ProjectMaterialReceiptsRpcClient,
} from '../src/lib/project-material-receipts.ts';
import { parseProjectViewParam } from '../src/lib/projects.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const PROJECT_ID = '01900000-0000-7000-8000-000000041b01';
const RECEIPT_ID = '01900000-0000-7000-8000-000000041b11';
const BOQ_ID = '01900000-0000-7000-8000-000000041b21';
const USER_ID = '01900000-0000-7000-8000-000000041b51';

function sampleSummary(
  overrides: Partial<ProjectMaterialReceiptSummary> = {},
): ProjectMaterialReceiptSummary {
  return {
    projectId: PROJECT_ID,
    currency: 'VND',
    receiptCount: 1,
    draftCount: 0,
    submittedCount: 1,
    approvedCount: 0,
    rejectedCount: 0,
    approvedSpend: '0.00',
    pendingSpend: '9500000.00',
    rejectedSpend: '0.00',
    unallocatedApprovedSpend: '0.00',
    unallocatedPendingSpend: '0.00',
    overrunBoqLineCount: 0,
    boqBreakdown: [],
    ...overrides,
  };
}

function sampleReceipt(
  overrides: Partial<ProjectMaterialReceiptItem> = {},
): ProjectMaterialReceiptItem {
  return {
    id: RECEIPT_ID,
    projectId: PROJECT_ID,
    budgetLineId: BOQ_ID,
    budgetLineCode: 'MAT-01',
    budgetLineName: 'Xi măng & cát đá',
    budgetLineStatus: 'active',
    siteLogId: null,
    siteLogDate: null,
    siteLogTitle: null,
    siteLogPhotoCount: 0,
    expenseId: null,
    receiptNumber: 'PN-001',
    materialName: 'Xi măng PCB40 Hà Tiên',
    unit: 'bao',
    quantity: '100.0000',
    unitCost: '95000.00',
    totalAmount: '9500000.00',
    currency: 'VND',
    supplierName: 'VLXD Thành Công',
    supplierContact: 'supplier@example.com',
    deliveryDate: '2026-12-22',
    status: 'submitted',
    notes: 'Giao tại cổng chính',
    decidedBy: null,
    decidedByName: null,
    decidedAt: null,
    createdBy: USER_ID,
    createdByName: 'Kỹ sư Minh',
    createdAt: '2026-12-22T08:00:00Z',
    updatedAt: '2026-12-22T09:00:00Z',
    ...overrides,
  };
}

function flattenStrings(obj: unknown, prefix = ''): Record<string, string> {
  const out: Record<string, string> = {};
  if (!obj || typeof obj !== 'object') return out;
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (typeof v === 'string') {
      out[key] = v;
    } else if (v && typeof v === 'object') {
      Object.assign(out, flattenStrings(v, key));
    }
  }
  return out;
}

describe('project-material-receipts decimal.js quantity and money math', () => {
  it('parses and normalizes quantities up to 4dp while rejecting ambiguous single-group 3-digit shapes', () => {
    expect(normalizeMaterialQuantityInput('100')).toBe('100.0000');
    expect(normalizeMaterialQuantityInput('12.5')).toBe('12.5000');
    expect(normalizeMaterialQuantityInput('12,5')).toBe('12.5000');
    expect(normalizeMaterialQuantityInput('0.125')).toBe('0.1250');
    expect(normalizeMaterialQuantityInput('1.1250')).toBe('1.1250');
    expect(normalizeMaterialQuantityInput('1,1250')).toBe('1.1250');
    expect(normalizeMaterialQuantityInput('2.3456')).toBe('2.3456');
    // Ambiguous 1-group 3-digit shapes (1.000 / 1,000 / 1.125) MUST be rejected so typed
    // quantities never silently scale by 1000x
    expect(parseMaterialQuantityInput('1.000')).toBeNull();
    expect(parseMaterialQuantityInput('1,000')).toBeNull();
    expect(parseMaterialQuantityInput('1.125')).toBeNull();
    expect(parseMaterialQuantityInput('12.345')).toBeNull();
    // Multi-thousand grouped & mixed grouped decimals (including 3dp grouped decimals)
    expect(normalizeMaterialQuantityInput('1.000.000')).toBe('1000000.0000');
    expect(normalizeMaterialQuantityInput('1,000,000')).toBe('1000000.0000');
    expect(normalizeMaterialQuantityInput('1.250,5')).toBe('1250.5000');
    expect(normalizeMaterialQuantityInput('1,250.25')).toBe('1250.2500');
    expect(normalizeMaterialQuantityInput('1.234,567')).toBe('1234.5670');
    expect(normalizeMaterialQuantityInput('1,234.567')).toBe('1234.5670');
    expect(normalizeMaterialQuantityInput('1.000.000,125')).toBe('1000000.1250');
    expect(normalizeMaterialQuantityInput('1,000,000.125')).toBe('1000000.1250');
    // Reject zero, negative, non-numeric, >4dp, and overflow
    expect(parseMaterialQuantityInput('0')).toBeNull();
    expect(parseMaterialQuantityInput('0.0000')).toBeNull();
    expect(parseMaterialQuantityInput('-5')).toBeNull();
    expect(parseMaterialQuantityInput('abc')).toBeNull();
    expect(parseMaterialQuantityInput('1.12345')).toBeNull();
    expect(normalizeMaterialQuantityInput(PROJECT_MATERIAL_RECEIPT_QUANTITY_MAX)).toBe(
      PROJECT_MATERIAL_RECEIPT_QUANTITY_MAX,
    );
    expect(parseMaterialQuantityInput('10000000000')).toBeNull();
  });

  it('formats quantities trimmed up to 4dp and round-trips 3dp edit inputs via 4dp safely', () => {
    expect(formatMaterialQuantityTrimmed('100.0000')).toBe('100');
    expect(formatMaterialQuantityTrimmed('12.5000')).toBe('12.5');
    expect(formatMaterialQuantityTrimmed('1.1250')).toBe('1.125');
    expect(formatMaterialQuantityTrimmed('0.0001')).toBe('0.0001');
    expect(toInputQuantityString('0.1250')).toBe('0.125');
    // 3dp values with 1-3 integer digits keep 4dp in edit inputs so they pass validation on save
    expect(toInputQuantityString('1.1250')).toBe('1.1250');
    expect(normalizeMaterialQuantityInput(toInputQuantityString('1.1250'))).toBe('1.1250');
    expect(toInputQuantityString('12.3450')).toBe('12.3450');
    expect(normalizeMaterialQuantityInput(toInputQuantityString('12.3450'))).toBe('12.3450');
  });

  it('parses grouped Vietnamese/English money inputs with VND 0dp and USD 2dp HALF_UP', () => {
    expect(normalizeMaterialMoneyInput('95000', { allowZero: true, currency: 'VND' })).toBe(
      '95000.00',
    );
    expect(normalizeMaterialMoneyInput('95.000', { allowZero: true, currency: 'VND' })).toBe(
      '95000.00',
    );
    expect(normalizeMaterialMoneyInput('5.000.000', { allowZero: true, currency: 'VND' })).toBe(
      '5000000.00',
    );
    expect(normalizeMaterialMoneyInput('5,000,000', { allowZero: true, currency: 'VND' })).toBe(
      '5000000.00',
    );
    expect(normalizeMaterialMoneyInput('1,234.56', { allowZero: true, currency: 'USD' })).toBe(
      '1234.56',
    );
    expect(normalizeMaterialMoneyInput('5.000.000,50', { allowZero: true, currency: 'VND' })).toBe(
      '5000001.00',
    );
    expect(normalizeMaterialMoneyInput('0', { allowZero: true, currency: 'VND' })).toBe('0.00');
    expect(normalizeMaterialMoneyInput('0', { allowZero: false, currency: 'VND' })).toBeNull();
    expect(parseMaterialMoneyInput('-100', { allowZero: true, currency: 'VND' })).toBeNull();
    expect(
      normalizeMaterialMoneyInput(PROJECT_MATERIAL_RECEIPT_AMOUNT_MAX, {
        allowZero: false,
        currency: 'USD',
      }),
    ).toBe(PROJECT_MATERIAL_RECEIPT_AMOUNT_MAX);
    expect(
      parseMaterialMoneyInput('100000000000000.00', { allowZero: false, currency: 'USD' }),
    ).toBeNull();
  });

  it('computes live total preview matching server decimal.js ROUND_HALF_UP', () => {
    // Vietnamese grouped unit cost: 120 * 95.000 = 11,400,000 VND
    expect(
      computeMaterialReceiptPreview({
        quantity: '120',
        unitCost: '95.000',
        currency: 'VND',
      }),
    ).toEqual({
      ok: true,
      quantity: '120.0000',
      unitCost: '95000.00',
      totalAmount: '11400000.00',
      isZeroTotal: false,
    });

    // VND HALF_UP rounding on fractional quantity: 1.5 * 33333 = 49999.5 -> 50000
    expect(
      computeMaterialReceiptPreview({
        quantity: '1.5',
        unitCost: '33333',
        currency: 'VND',
      }),
    ).toEqual({
      ok: true,
      quantity: '1.5000',
      unitCost: '33333.00',
      totalAmount: '50000.00',
      isZeroTotal: false,
    });

    // Classic float-drift case in USD: 1.1250 * 19.99 = 22.48875 -> 22.49
    expect(
      computeMaterialReceiptPreview({
        quantity: '1.1250',
        unitCost: '19.99',
        currency: 'USD',
      }),
    ).toEqual({
      ok: true,
      quantity: '1.1250',
      unitCost: '19.99',
      totalAmount: '22.49',
      isZeroTotal: false,
    });

    // Ambiguous single-group 3-digit quantity is rejected
    expect(
      computeMaterialReceiptPreview({ quantity: '1.000', unitCost: '2000', currency: 'VND' }),
    ).toEqual({ ok: false, reason: 'invalidQuantity' });

    // Zero unit cost -> valid preview with isZeroTotal: true
    expect(
      computeMaterialReceiptPreview({
        quantity: '10',
        unitCost: '0',
        currency: 'VND',
      }),
    ).toEqual({
      ok: true,
      quantity: '10.0000',
      unitCost: '0.00',
      totalAmount: '0.00',
      isZeroTotal: true,
    });

    expect(
      computeMaterialReceiptPreview({ quantity: '0', unitCost: '100', currency: 'VND' }),
    ).toEqual({ ok: false, reason: 'invalidQuantity' });
    expect(
      computeMaterialReceiptPreview({ quantity: '5', unitCost: '-1', currency: 'VND' }),
    ).toEqual({ ok: false, reason: 'invalidUnitCost' });
    expect(
      computeMaterialReceiptPreview({
        quantity: '9999999999',
        unitCost: '9999999999',
        currency: 'VND',
      }),
    ).toEqual({ ok: false, reason: 'totalOverflow' });
  });

  it('formats amounts, input strings, and BOQ variance helpers accurately', () => {
    expect(resolveMaterialReceiptProjectCurrency('VND')).toBe('VND');
    expect(resolveMaterialReceiptProjectCurrency('USD')).toBe('USD');
    expect(resolveMaterialReceiptProjectCurrency(undefined)).toBe('VND');
    expect(resolveMaterialReceiptProjectCurrency('EUR')).toBeNull();

    expect(toInputMaterialAmountString('95000.00', 'VND')).toBe('95000');
    expect(toInputMaterialAmountString('19.90', 'USD')).toBe('19.90');
    expect(
      formatMaterialAmount('95000.40', 'VND', (v, cur) => `${v ?? ''} ${cur ?? ''}`),
    ).toBe('95000 VND');
    expect(
      formatMaterialAmount('19.95', 'USD', (v, cur) => `${v ?? ''} ${cur ?? ''}`),
    ).toBe('19.95 USD');
    expect(
      formatMaterialAmount('50000.50', 'EUR', (v, cur) => `${v ?? ''} ${cur ?? ''}`),
    ).toBe('50000.50 EUR');

    expect(boqUtilizationBarPct('-5.00')).toBe('0');
    expect(boqUtilizationBarPct('78.45')).toBe('78.5');
    expect(boqUtilizationBarPct('140.00')).toBe('100');
    expect(isBoqVarianceNegative('-1400000.00')).toBe(true);
    expect(isBoqVarianceNegative('0.00')).toBe(false);
    expect(isMaterialReceiptZeroTotal('0.00')).toBe(true);
    expect(isMaterialReceiptZeroTotal('0.01')).toBe(false);
    expect(isPositiveDecimalAmount('100.00')).toBe(true);
    expect(isPositiveDecimalAmount('0.00')).toBe(false);
  });
});

describe('project-material-receipts permissions, expense guard, error codes, and request fence', () => {
  it('enforces RBAC, archived project, and lifecycle lock guards', () => {
    expect(canAccessMaterialReceiptsTab(true)).toBe(true);
    expect(canAccessMaterialReceiptsTab(false)).toBe(false);
    expect(canMutateMaterialReceipts(true, 'active')).toBe(true);
    expect(canMutateMaterialReceipts(true, 'archived')).toBe(false);
    expect(canMutateMaterialReceipts(false, 'active')).toBe(false);

    const draft = sampleReceipt({ status: 'draft' });
    const submitted = sampleReceipt({ status: 'submitted' });
    const approved = sampleReceipt({ status: 'approved', expenseId: '01900000-0000-7000-8000-000000041b99' });
    const rejected = sampleReceipt({ status: 'rejected' });

    expect(isMaterialReceiptLocked(draft)).toBe(false);
    expect(isMaterialReceiptLocked(submitted)).toBe(false);
    expect(isMaterialReceiptLocked(approved)).toBe(true);
    expect(isMaterialReceiptLocked(rejected)).toBe(true);

    expect(canEditMaterialReceipt(draft, true)).toBe(true);
    expect(canEditMaterialReceipt(submitted, true)).toBe(true);
    expect(canEditMaterialReceipt(approved, true)).toBe(false);
    expect(canEditMaterialReceipt(rejected, true)).toBe(false);
    expect(canEditMaterialReceipt(draft, false)).toBe(false);

    expect(canDecideMaterialReceipt(submitted, true)).toBe(true);
    expect(canDecideMaterialReceipt(approved, true)).toBe(false);
    expect(canDecideMaterialReceipt(rejected, true)).toBe(false);

    expect(canDeleteMaterialReceipt(draft, true)).toBe(true);
    expect(canDeleteMaterialReceipt(submitted, true)).toBe(true);
    expect(canDeleteMaterialReceipt(approved, true)).toBe(false);
    expect(canDeleteMaterialReceipt(rejected, true)).toBe(false);

    expect(materialReceiptStatusBadgeVariant('draft')).toBe('outline');
    expect(materialReceiptStatusBadgeVariant('submitted')).toBe('warning');
    expect(materialReceiptStatusBadgeVariant('approved')).toBe('success');
    expect(materialReceiptStatusBadgeVariant('rejected')).toBe('destructive');
  });

  it('guards recordExpense on archived BOQ lines and zero totals matching backend precedence', () => {
    const activePositive = sampleReceipt({ budgetLineStatus: 'active', totalAmount: '500000.00' });
    expect(canRecordExpenseOnMaterialApproval(activePositive)).toEqual({ allowed: true });

    const archivedPositive = sampleReceipt({
      budgetLineStatus: 'archived',
      totalAmount: '500000.00',
    });
    expect(canRecordExpenseOnMaterialApproval(archivedPositive)).toEqual({
      allowed: false,
      reason: 'archivedBudgetLine',
    });

    // Archived BOQ detected via loaded budgetLines list even if receipt snapshot status was active
    expect(
      isMaterialReceiptBudgetLineArchived(activePositive, [{ id: BOQ_ID, status: 'archived' }]),
    ).toBe(true);
    expect(
      canRecordExpenseOnMaterialApproval(activePositive, [{ id: BOQ_ID, status: 'archived' }]),
    ).toEqual({
      allowed: false,
      reason: 'archivedBudgetLine',
    });

    // Archived BOQ takes precedence over zero total (backend checks BOQ even when total == 0)
    const archivedZero = sampleReceipt({ budgetLineStatus: 'archived', totalAmount: '0.00' });
    expect(canRecordExpenseOnMaterialApproval(archivedZero)).toEqual({
      allowed: false,
      reason: 'archivedBudgetLine',
    });

    // Active BOQ + zero total -> zeroTotal
    const activeZero = sampleReceipt({ budgetLineStatus: 'active', totalAmount: '0.00' });
    expect(canRecordExpenseOnMaterialApproval(activeZero)).toEqual({
      allowed: false,
      reason: 'zeroTotal',
    });

    // Unallocated receipt + positive total -> allowed
    const unallocated = sampleReceipt({
      budgetLineId: null,
      budgetLineStatus: null,
      totalAmount: '100000.00',
    });
    expect(canRecordExpenseOnMaterialApproval(unallocated)).toEqual({ allowed: true });
  });

  it('extracts domain error codes and fences stale async generations', () => {
    expect(
      extractMaterialReceiptErrorCode({ data: { code: 'PROJECT_MATERIAL_RECEIPT_STALE' } }),
    ).toBe('PROJECT_MATERIAL_RECEIPT_STALE');
    expect(isMaterialReceiptStaleError({ code: 'PROJECT_MATERIAL_RECEIPT_STALE' })).toBe(true);
    expect(isMaterialReceiptArchivedBoqError({ data: { code: 'PROJECT_BUDGET_LINE_ARCHIVED' } })).toBe(
      true,
    );
    expect(isMaterialReceiptLockedError({ data: { code: 'PROJECT_MATERIAL_RECEIPT_LOCKED' } })).toBe(
      true,
    );
    expect(isMaterialReceiptStaleError(new Error('network'))).toBe(false);

    const fence = createMaterialReceiptRequestFence();
    const t1 = fence.next();
    expect(fence.isCurrent(t1)).toBe(true);
    const t2 = fence.next();
    expect(fence.isCurrent(t1)).toBe(false);
    expect(fence.isCurrent(t2)).toBe(true);
    fence.invalidate();
    expect(fence.isCurrent(t2)).toBe(false);
  });
});

describe('project-material-receipts typed oRPC wrappers, view param, and i18n parity', () => {
  it('wires all 7 projects.materialReceipts.* endpoints with idempotencyKey on mutations', async () => {
    const listRes: ProjectMaterialReceiptListResult = {
      projectId: PROJECT_ID,
      items: [sampleReceipt()],
      nextCursor: null,
      summary: sampleSummary(),
      canManage: true,
    };
    const detailRes: ProjectMaterialReceiptDetail = {
      receipt: sampleReceipt(),
      budgetLine: null,
      siteLog: null,
      canManage: true,
    };
    const summaryRes: ProjectMaterialReceiptSummaryResult = {
      summary: sampleSummary(),
      canManage: true,
    };
    const mutateRes: ProjectMaterialReceiptMutateResult = {
      receipt: sampleReceipt(),
      summary: sampleSummary(),
    };
    const deleteRes: ProjectMaterialReceiptDeleteResult = {
      projectId: PROJECT_ID,
      receiptId: RECEIPT_ID,
      deleted: true,
      summary: sampleSummary({ receiptCount: 0 }),
    };
    const decideRes: ProjectMaterialReceiptDecideResult = {
      receipt: sampleReceipt({ status: 'approved' }),
      expenseId: null,
      summary: sampleSummary({ approvedCount: 1 }),
      marginSummary: null,
    };

    const rpc: ProjectMaterialReceiptsRpcClient = {
      list: vi.fn(async () => listRes),
      get: vi.fn(async () => detailRes),
      summary: vi.fn(async () => summaryRes),
      create: vi.fn(async () => mutateRes),
      update: vi.fn(async () => mutateRes),
      delete: vi.fn(async () => deleteRes),
      decide: vi.fn(async () => decideRes),
    };

    expect(await listProjectMaterialReceipts({ projectId: PROJECT_ID, limit: 50 }, rpc)).toBe(listRes);
    expect(
      await getProjectMaterialReceipt({ projectId: PROJECT_ID, receiptId: RECEIPT_ID }, rpc),
    ).toBe(detailRes);
    expect(await getProjectMaterialReceiptSummary({ projectId: PROJECT_ID }, rpc)).toBe(summaryRes);

    await createProjectMaterialReceipt(
      {
        projectId: PROJECT_ID,
        materialName: 'Cát vàng',
        unit: 'm3',
        quantity: '10.0000',
        unitCost: '450000.00',
        deliveryDate: '2026-12-22',
        status: 'draft',
      },
      rpc,
    );
    expect(rpc.create).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: PROJECT_ID,
        idempotencyKey: expect.any(String),
      }),
    );

    await updateProjectMaterialReceipt(
      {
        projectId: PROJECT_ID,
        receiptId: RECEIPT_ID,
        expectedUpdatedAt: '2026-12-22T09:00:00Z',
        quantity: '12.0000',
      },
      rpc,
    );
    expect(rpc.update).toHaveBeenCalledWith(
      expect.objectContaining({
        receiptId: RECEIPT_ID,
        expectedUpdatedAt: '2026-12-22T09:00:00Z',
        idempotencyKey: expect.any(String),
      }),
    );

    await decideProjectMaterialReceipt(
      {
        projectId: PROJECT_ID,
        receiptId: RECEIPT_ID,
        expectedUpdatedAt: '2026-12-22T09:00:00Z',
        decision: 'approve',
        recordExpense: true,
      },
      rpc,
    );
    expect(rpc.decide).toHaveBeenCalledWith(
      expect.objectContaining({
        decision: 'approve',
        idempotencyKey: expect.any(String),
      }),
    );

    await deleteProjectMaterialReceipt(
      {
        projectId: PROJECT_ID,
        receiptId: RECEIPT_ID,
        expectedUpdatedAt: '2026-12-22T09:00:00Z',
      },
      rpc,
    );
    expect(rpc.delete).toHaveBeenCalledWith(
      expect.objectContaining({
        receiptId: RECEIPT_ID,
        expectedUpdatedAt: '2026-12-22T09:00:00Z',
        idempotencyKey: expect.any(String),
      }),
    );
  });

  it('recognizes material-receipts in parseProjectViewParam', () => {
    expect(parseProjectViewParam('material-receipts')).toBe('material-receipts');
    expect(parseProjectViewParam('subcontracts')).toBe('subcontracts');
    expect(parseProjectViewParam('unknown-tab')).toBeUndefined();
  });

  it('keeps 1:1 VI and EN i18n parity with zero em dashes and zero coworker chat copy', () => {
    const viFlat = flattenStrings(viMessages.projects.materialReceipts);
    const enFlat = flattenStrings(en.projects.materialReceipts);
    expect(Object.keys(viFlat).sort()).toEqual(Object.keys(enFlat).sort());
    expect(Object.keys(viFlat).length).toBeGreaterThan(80);
    expect(viMessages.projects.detail.viewMaterialReceipts).toBeTruthy();
    expect(en.projects.detail.viewMaterialReceipts).toBeTruthy();

    for (const [key, val] of Object.entries(viFlat)) {
      expect(val.trim().length, `empty vi key ${key}`).toBeGreaterThan(0);
      expect(val, `em dash in vi key ${key}`).not.toContain('\u2014');
      expect(val, `coworker chat button in vi key ${key}`).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)/i);
    }
    for (const [key, val] of Object.entries(enFlat)) {
      expect(val.trim().length, `empty en key ${key}`).toBeGreaterThan(0);
      expect(val, `em dash in en key ${key}`).not.toContain('\u2014');
    }

    // Also verify new source files contain no em dashes and have SPDX headers
    const libSrc = readFileSync(resolve(HERE, '../src/lib/project-material-receipts.ts'), 'utf8');
    const panelSrc = readFileSync(
      resolve(HERE, '../src/components/projects/project-material-receipts-panel.tsx'),
      'utf8',
    );
    for (const [name, src] of [
      ['lib', libSrc],
      ['panel', panelSrc],
    ] as const) {
      expect(src.startsWith('// SPDX-License-Identifier: AGPL-3.0-only'), name).toBe(true);
      expect(src, `em dash in ${name}`).not.toContain('\u2014');
      expect(src, `coworker chat in ${name}`).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)/i);
    }
  });
});
