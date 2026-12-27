// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 41B Slice 2 (#12614): Typed oRPC wrappers, exact decimal.js money and
// quantity calculations (VND 0dp / USD 2dp, quantity 4dp HALF_UP matching server rules),
// BOQ consumption variance helpers, RBAC/lifecycle guards, and request-generation fencing
// for Project Site Material Delivery Receipts.
import {
  PROJECT_MATERIAL_RECEIPT_AMOUNT_MAX,
  PROJECT_MATERIAL_RECEIPT_QUANTITY_MAX,
  type ProjectBudgetCurrency,
  type ProjectBudgetLine,
  type ProjectMaterialReceiptCreateInput,
  type ProjectMaterialReceiptCurrencyContract,
  type ProjectMaterialReceiptDecideInput,
  type ProjectMaterialReceiptDecideResult,
  type ProjectMaterialReceiptDeleteInput,
  type ProjectMaterialReceiptDeleteResult,
  type ProjectMaterialReceiptDetail,
  type ProjectMaterialReceiptGetInput,
  type ProjectMaterialReceiptItem,
  type ProjectMaterialReceiptListInput,
  type ProjectMaterialReceiptListResult,
  type ProjectMaterialReceiptMutateResult,
  type ProjectMaterialReceiptStatusContract,
  type ProjectMaterialReceiptSummaryInput,
  type ProjectMaterialReceiptSummaryResult,
  type ProjectMaterialReceiptUpdateInput,
  type ProjectStatus,
} from '@ludy/kernel-contract';
import { Decimal, money } from '@ludy/l10n-vn';
import { parseMoneyInput } from './money-input.ts';

const ZERO = new Decimal(0);
const HUNDRED = new Decimal(100);
const QUANTITY_MAX_DEC = new Decimal(PROJECT_MATERIAL_RECEIPT_QUANTITY_MAX);
const AMOUNT_MAX_DEC = new Decimal(PROJECT_MATERIAL_RECEIPT_AMOUNT_MAX);

const DECIMAL_MONEY_CANONICAL_RE = /^\d{1,16}(?:\.\d{1,4})?$/;
const DECIMAL_QTY_CANONICAL_RE = /^\d{1,10}(?:\.\d{1,4})?$/;

// Quantity patterns: supports plain integers, 1-4dp decimal with "." or ",",
// multi-thousand grouped integers ("1.000.000", "1,000,000"), and mixed grouped decimals
// ("1.250,5", "1,250.25", "1.234,567"). Single-separator 3-digit shapes like "1.000" or
// "1,000" are ambiguous between 1000 and 1.000 and are rejected so typed input never
// silently scales by 1000x; 3dp decimals can be written with 4dp ("1.1250") or "0.125".
const QTY_PLAIN_RE = /^\d+$/;
const QTY_MULTI_GROUPED_RE = /^[1-9]\d{0,2}([.,])\d{3}(?:\1\d{3})+$/;
const QTY_VI_GROUPED_DEC_RE = /^[1-9]\d{0,2}(?:\.\d{3})+,\d{1,4}$/;
const QTY_EN_GROUPED_DEC_RE = /^[1-9]\d{0,2}(?:,\d{3})+\.\d{1,4}$/;
const QTY_AMBIGUOUS_SINGLE_GROUP_RE = /^[1-9]\d{0,2}[.,]\d{3}$/;
const QTY_DECIMAL_RE = /^\d+[.,]\d{1,4}$/;

export const PROJECT_MATERIAL_RECEIPT_DEFAULT_LIMIT = 50;

const trimLeadingZeros = (digits: string): string => digits.replace(/^0+(?=\d)/, '');

// ---------------------------------------------------------------------------
// Currency Scale & Decimal.js Math
// ---------------------------------------------------------------------------

export function materialReceiptCurrencyScale(currency: ProjectBudgetCurrency): 0 | 2 {
  return currency === 'VND' ? 0 : 2;
}

export function resolveMaterialReceiptProjectCurrency(
  projectCurrency: ProjectBudgetCurrency | null | undefined,
): ProjectMaterialReceiptCurrencyContract | null {
  if (projectCurrency === 'USD') return 'USD';
  if (projectCurrency === 'VND' || projectCurrency === null || projectCurrency === undefined) {
    return 'VND';
  }
  return null;
}

export function formatMaterialDecimal2(value: InstanceType<typeof Decimal>): string {
  const rounded = value.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  return rounded.isZero() ? '0.00' : rounded.toFixed(2);
}

export function formatMaterialQuantity4(value: InstanceType<typeof Decimal>): string {
  const rounded = value.toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
  return rounded.toFixed(4);
}

/**
 * Formats a canonical decimal quantity string with up to 4 decimal places,
 * trimming unnecessary trailing fractional zeros (e.g. "12.5000" -> "12.5", "10.0000" -> "10").
 */
export function formatMaterialQuantityTrimmed(value: string): string {
  try {
    const rounded = money(value).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
    if (!rounded.isFinite()) return value;
    const fixed = rounded.toFixed(4);
    return fixed.replace(/\.?0+$/, '');
  } catch {
    return value;
  }
}

export function toInputQuantityString(value: string): string {
  const trimmed = formatMaterialQuantityTrimmed(value);
  if (QTY_AMBIGUOUS_SINGLE_GROUP_RE.test(trimmed)) {
    try {
      return formatMaterialQuantity4(money(value));
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

export function toInputMaterialAmountString(
  value: string,
  currency: ProjectMaterialReceiptCurrencyContract,
): string {
  try {
    const scale = materialReceiptCurrencyScale(currency);
    const dec = money(value).toDecimalPlaces(scale, Decimal.ROUND_HALF_UP);
    return dec.isZero() ? (scale === 0 ? '0' : '0.00') : dec.toFixed(scale);
  } catch {
    return value;
  }
}

function parseCanonicalQuantityString(raw: string): string | null {
  const t = raw.replace(/[\s\u00a0\u202f]/g, '');
  if (t === '') return null;
  if (QTY_PLAIN_RE.test(t)) return trimLeadingZeros(t);
  const multiGrouped = QTY_MULTI_GROUPED_RE.exec(t);
  if (multiGrouped) {
    const mark = multiGrouped[1] as string;
    const parts = t.split(mark);
    if (parts.every((part, i) => (i === 0 ? part.length <= 3 : part.length === 3))) {
      return trimLeadingZeros(parts.join(''));
    }
    return null;
  }
  if (QTY_VI_GROUPED_DEC_RE.test(t)) {
    const [whole = '', frac = ''] = t.split(',');
    return `${trimLeadingZeros(whole.split('.').join(''))}.${frac}`;
  }
  if (QTY_EN_GROUPED_DEC_RE.test(t)) {
    const [whole = '', frac = ''] = t.split('.');
    return `${trimLeadingZeros(whole.split(',').join(''))}.${frac}`;
  }
  if (QTY_AMBIGUOUS_SINGLE_GROUP_RE.test(t)) return null;
  if (QTY_DECIMAL_RE.test(t)) {
    const [whole = '', frac = ''] = t.split(/[.,]/);
    return `${trimLeadingZeros(whole)}.${frac}`;
  }
  return null;
}

export function parseMaterialQuantityInput(raw: string): InstanceType<typeof Decimal> | null {
  const canonical = parseCanonicalQuantityString(raw);
  if (canonical === null || !DECIMAL_QTY_CANONICAL_RE.test(canonical)) return null;
  let parsed: InstanceType<typeof Decimal>;
  try {
    parsed = money(canonical);
  } catch {
    return null;
  }
  if (!parsed.isFinite()) return null;
  const rounded = parsed.toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
  if (rounded.lessThanOrEqualTo(ZERO) || rounded.greaterThan(QUANTITY_MAX_DEC)) return null;
  return rounded;
}

export function normalizeMaterialQuantityInput(raw: string): string | null {
  const dec = parseMaterialQuantityInput(raw);
  if (dec === null) return null;
  return formatMaterialQuantity4(dec);
}

/**
 * Parses and normalizes a non-negative decimal money input matching server rules:
 * runs typed text through `parseMoneyInput` first (so Vietnamese-grouped "500.000", "5.000.000"
 * and English-grouped "5,000,000" parse cleanly), then rounds VND HALF_UP to 0dp and USD HALF_UP
 * to 2dp, capped at PROJECT_MATERIAL_RECEIPT_AMOUNT_MAX.
 */
export function parseMaterialMoneyInput(
  raw: string,
  options: {
    allowZero: boolean;
    currency: ProjectMaterialReceiptCurrencyContract;
  },
): InstanceType<typeof Decimal> | null {
  const canonical = parseMoneyInput(raw.trim());
  if (canonical === null || !DECIMAL_MONEY_CANONICAL_RE.test(canonical)) return null;
  let parsed: InstanceType<typeof Decimal>;
  try {
    parsed = money(canonical);
  } catch {
    return null;
  }
  if (!parsed.isFinite()) return null;
  const scale = materialReceiptCurrencyScale(options.currency);
  const rounded = parsed.toDecimalPlaces(scale, Decimal.ROUND_HALF_UP);
  if (rounded.greaterThan(AMOUNT_MAX_DEC)) return null;
  if (options.allowZero ? rounded.isNegative() : rounded.lessThanOrEqualTo(ZERO)) return null;
  return rounded;
}

export function normalizeMaterialMoneyInput(
  raw: string,
  options: {
    allowZero: boolean;
    currency: ProjectMaterialReceiptCurrencyContract;
  },
): string | null {
  const dec = parseMaterialMoneyInput(raw, options);
  if (dec === null) return null;
  return formatMaterialDecimal2(dec);
}

export type MaterialReceiptPreviewError = 'invalidQuantity' | 'invalidUnitCost' | 'totalOverflow';

export type MaterialReceiptPreviewResult =
  | {
      ok: true;
      quantity: string;
      unitCost: string;
      totalAmount: string;
      isZeroTotal: boolean;
    }
  | {
      ok: false;
      reason: MaterialReceiptPreviewError;
    };

/**
 * Mirrors server `computeMaterialReceiptAmounts` using exact decimal.js arithmetic.
 */
export function computeMaterialReceiptPreview(params: {
  quantity: string;
  unitCost: string;
  currency: ProjectMaterialReceiptCurrencyContract;
}): MaterialReceiptPreviewResult {
  const quantityDec = parseMaterialQuantityInput(params.quantity);
  if (quantityDec === null) {
    return { ok: false, reason: 'invalidQuantity' };
  }
  const unitCostDec = parseMaterialMoneyInput(params.unitCost, {
    allowZero: true,
    currency: params.currency,
  });
  if (unitCostDec === null) {
    return { ok: false, reason: 'invalidUnitCost' };
  }
  const scale = materialReceiptCurrencyScale(params.currency);
  const totalDec = quantityDec.mul(unitCostDec).toDecimalPlaces(scale, Decimal.ROUND_HALF_UP);
  if (!totalDec.isFinite() || totalDec.isNegative() || totalDec.greaterThan(AMOUNT_MAX_DEC)) {
    return { ok: false, reason: 'totalOverflow' };
  }
  return {
    ok: true,
    quantity: formatMaterialQuantity4(quantityDec),
    unitCost: formatMaterialDecimal2(unitCostDec),
    totalAmount: formatMaterialDecimal2(totalDec),
    isZeroTotal: totalDec.lessThanOrEqualTo(ZERO),
  };
}

export function formatMaterialAmount(
  value: string | null | undefined,
  currency: ProjectBudgetCurrency,
  formatMoneyFn: (val: string | null | undefined, cur?: string) => string,
): string {
  if (value === null || value === undefined || value === '') return '';
  try {
    const scale = materialReceiptCurrencyScale(currency);
    const normalized = money(value).toDecimalPlaces(scale, Decimal.ROUND_HALF_UP);
    const displayDecimal = normalized.isZero()
      ? scale === 0
        ? '0'
        : '0.00'
      : normalized.toFixed(scale);
    return formatMoneyFn(displayDecimal, currency);
  } catch {
    return formatMoneyFn(value, currency);
  }
}

export function boqUtilizationBarPct(utilizationPercent: string): string {
  try {
    const dec = money(utilizationPercent);
    if (dec.lessThanOrEqualTo(ZERO)) return '0';
    if (dec.greaterThanOrEqualTo(HUNDRED)) return '100';
    return dec.toDecimalPlaces(1, Decimal.ROUND_HALF_UP).toFixed(1);
  } catch {
    return '0';
  }
}

export function isBoqVarianceNegative(varianceAmount: string): boolean {
  try {
    return money(varianceAmount).isNegative();
  } catch {
    return false;
  }
}

export function isMaterialReceiptZeroTotal(totalAmount: string): boolean {
  try {
    return money(totalAmount).lessThanOrEqualTo(ZERO);
  } catch {
    return true;
  }
}

export function isPositiveDecimalAmount(value: string): boolean {
  try {
    return money(value).greaterThan(ZERO);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Badge Variants, Permissions, Expense Guard & Error Helpers
// ---------------------------------------------------------------------------

export function materialReceiptStatusBadgeVariant(
  status: ProjectMaterialReceiptStatusContract,
): 'outline' | 'warning' | 'success' | 'destructive' {
  if (status === 'submitted') return 'warning';
  if (status === 'approved') return 'success';
  if (status === 'rejected') return 'destructive';
  return 'outline';
}

export function canAccessMaterialReceiptsTab(canManage: boolean): boolean {
  return canManage === true;
}

export function canMutateMaterialReceipts(
  canManage: boolean,
  projectStatus: ProjectStatus,
): boolean {
  return canManage === true && projectStatus !== 'archived';
}

export function isMaterialReceiptLocked(
  receipt: Pick<ProjectMaterialReceiptItem, 'status'>,
): boolean {
  return receipt.status === 'approved' || receipt.status === 'rejected';
}

export function canEditMaterialReceipt(
  receipt: Pick<ProjectMaterialReceiptItem, 'status'>,
  canMutate: boolean,
): boolean {
  return canMutate && (receipt.status === 'draft' || receipt.status === 'submitted');
}

export function canDecideMaterialReceipt(
  receipt: Pick<ProjectMaterialReceiptItem, 'status' | 'expenseId'>,
  canMutate: boolean,
): boolean {
  return (
    canMutate &&
    (receipt.status === 'draft' || receipt.status === 'submitted') &&
    receipt.expenseId === null
  );
}

export function canDeleteMaterialReceipt(
  receipt: Pick<ProjectMaterialReceiptItem, 'status' | 'expenseId'>,
  canMutate: boolean,
): boolean {
  return (
    canMutate &&
    (receipt.status === 'draft' || receipt.status === 'submitted') &&
    receipt.expenseId === null
  );
}

export function isMaterialReceiptBudgetLineArchived(
  receipt: Pick<ProjectMaterialReceiptItem, 'budgetLineId' | 'budgetLineStatus'>,
  budgetLines?: readonly Pick<ProjectBudgetLine, 'id' | 'status'>[],
): boolean {
  if (receipt.budgetLineId === null) return false;
  if (receipt.budgetLineStatus === 'archived') return true;
  if (budgetLines) {
    const matched = budgetLines.find((line) => line.id === receipt.budgetLineId);
    if (matched && matched.status === 'archived') return true;
  }
  return false;
}

export type RecordExpenseGuardResult =
  | { allowed: true }
  | { allowed: false; reason: 'archivedBudgetLine' | 'zeroTotal' };

/**
 * Guards `recordExpense` on approval to mirror backend rules:
 * 1) Archived BOQ line cannot post an expense (backend rejects `recordExpense: true` even at 0).
 * 2) Zero total amount creates no expense.
 */
export function canRecordExpenseOnMaterialApproval(
  receipt: Pick<ProjectMaterialReceiptItem, 'budgetLineId' | 'budgetLineStatus' | 'totalAmount'>,
  budgetLines?: readonly Pick<ProjectBudgetLine, 'id' | 'status'>[],
): RecordExpenseGuardResult {
  if (isMaterialReceiptBudgetLineArchived(receipt, budgetLines)) {
    return { allowed: false, reason: 'archivedBudgetLine' };
  }
  if (isMaterialReceiptZeroTotal(receipt.totalAmount)) {
    return { allowed: false, reason: 'zeroTotal' };
  }
  return { allowed: true };
}

export function extractMaterialReceiptErrorCode(err: unknown): string | null {
  if (!err || typeof err !== 'object') return null;
  const e = err as { code?: unknown; data?: { code?: unknown } };
  if (typeof e.data?.code === 'string' && e.data.code) return e.data.code;
  if (typeof e.code === 'string' && e.code) return e.code;
  return null;
}

export function isMaterialReceiptStaleError(err: unknown): boolean {
  return extractMaterialReceiptErrorCode(err) === 'PROJECT_MATERIAL_RECEIPT_STALE';
}

export function isMaterialReceiptArchivedBoqError(err: unknown): boolean {
  return extractMaterialReceiptErrorCode(err) === 'PROJECT_BUDGET_LINE_ARCHIVED';
}

export function isMaterialReceiptLockedError(err: unknown): boolean {
  return extractMaterialReceiptErrorCode(err) === 'PROJECT_MATERIAL_RECEIPT_LOCKED';
}

// ---------------------------------------------------------------------------
// Request-Generation Fence Utility
// Prevents stale responses from overwriting active project/filter/pagination state.
// ---------------------------------------------------------------------------

export interface MaterialReceiptRequestFence {
  next: () => number;
  isCurrent: (token: number) => boolean;
  invalidate: () => void;
  current: () => number;
}

export function createMaterialReceiptRequestFence(): MaterialReceiptRequestFence {
  let generation = 0;
  return {
    next: () => {
      generation += 1;
      return generation;
    },
    isCurrent: (token: number) => token === generation,
    invalidate: () => {
      generation += 1;
    },
    current: () => generation,
  };
}

// ---------------------------------------------------------------------------
// Typed oRPC Wrappers for all 7 projects.materialReceipts.* endpoints
// ---------------------------------------------------------------------------

export interface ProjectMaterialReceiptsRpcClient {
  list: (input: ProjectMaterialReceiptListInput) => Promise<ProjectMaterialReceiptListResult>;
  get: (input: ProjectMaterialReceiptGetInput) => Promise<ProjectMaterialReceiptDetail>;
  summary: (
    input: ProjectMaterialReceiptSummaryInput,
  ) => Promise<ProjectMaterialReceiptSummaryResult>;
  create: (
    input: ProjectMaterialReceiptCreateInput & { idempotencyKey: string },
  ) => Promise<ProjectMaterialReceiptMutateResult>;
  update: (
    input: ProjectMaterialReceiptUpdateInput & { idempotencyKey: string },
  ) => Promise<ProjectMaterialReceiptMutateResult>;
  delete: (
    input: ProjectMaterialReceiptDeleteInput & { idempotencyKey: string },
  ) => Promise<ProjectMaterialReceiptDeleteResult>;
  decide: (
    input: ProjectMaterialReceiptDecideInput & { idempotencyKey: string },
  ) => Promise<ProjectMaterialReceiptDecideResult>;
}

async function resolveMaterialReceiptsRpc(
  rpc?: ProjectMaterialReceiptsRpcClient,
): Promise<ProjectMaterialReceiptsRpcClient> {
  if (rpc) return rpc;
  const mod = await import('./api.ts');
  return mod.client.projects.materialReceipts as unknown as ProjectMaterialReceiptsRpcClient;
}

export async function listProjectMaterialReceipts(
  input: ProjectMaterialReceiptListInput,
  rpc?: ProjectMaterialReceiptsRpcClient,
): Promise<ProjectMaterialReceiptListResult> {
  return (await resolveMaterialReceiptsRpc(rpc)).list(input);
}

export async function getProjectMaterialReceipt(
  input: ProjectMaterialReceiptGetInput,
  rpc?: ProjectMaterialReceiptsRpcClient,
): Promise<ProjectMaterialReceiptDetail> {
  return (await resolveMaterialReceiptsRpc(rpc)).get(input);
}

export async function getProjectMaterialReceiptSummary(
  input: ProjectMaterialReceiptSummaryInput,
  rpc?: ProjectMaterialReceiptsRpcClient,
): Promise<ProjectMaterialReceiptSummaryResult> {
  return (await resolveMaterialReceiptsRpc(rpc)).summary(input);
}

export async function createProjectMaterialReceipt(
  input: ProjectMaterialReceiptCreateInput & { idempotencyKey?: string | undefined },
  rpc?: ProjectMaterialReceiptsRpcClient,
): Promise<ProjectMaterialReceiptMutateResult> {
  return (await resolveMaterialReceiptsRpc(rpc)).create({
    ...input,
    idempotencyKey: input.idempotencyKey ?? crypto.randomUUID(),
  });
}

export async function updateProjectMaterialReceipt(
  input: ProjectMaterialReceiptUpdateInput & { idempotencyKey?: string | undefined },
  rpc?: ProjectMaterialReceiptsRpcClient,
): Promise<ProjectMaterialReceiptMutateResult> {
  return (await resolveMaterialReceiptsRpc(rpc)).update({
    ...input,
    idempotencyKey: input.idempotencyKey ?? crypto.randomUUID(),
  });
}

export async function deleteProjectMaterialReceipt(
  input: ProjectMaterialReceiptDeleteInput & { idempotencyKey?: string | undefined },
  rpc?: ProjectMaterialReceiptsRpcClient,
): Promise<ProjectMaterialReceiptDeleteResult> {
  return (await resolveMaterialReceiptsRpc(rpc)).delete({
    ...input,
    idempotencyKey: input.idempotencyKey ?? crypto.randomUUID(),
  });
}

export async function decideProjectMaterialReceipt(
  input: ProjectMaterialReceiptDecideInput & { idempotencyKey?: string | undefined },
  rpc?: ProjectMaterialReceiptsRpcClient,
): Promise<ProjectMaterialReceiptDecideResult> {
  return (await resolveMaterialReceiptsRpc(rpc)).decide({
    ...input,
    idempotencyKey: input.idempotencyKey ?? crypto.randomUUID(),
  });
}
