// SPDX-License-Identifier: AGPL-3.0-only
// Pure domain model, exact scaled-BigInt decimal-string financial & quantity math (zero JS floats),
// persistent encrypted offline field queue with stable client idempotency keys and idempotent flush,
// optimistic-concurrency snapshot pinning, synchronous local decide/delete cache transitions,
// RBAC guardrails, staleness fencing, single-flight action lock, and strongly-typed LudyClient RPC
// helpers for Mobile Project Site Material Delivery Receipts & Click-Only @Vy Audit Advisor
// (Wave 42A Slice 1, issue #12625).

import {
  isMfaRequired,
  isOrgAccessRevoked,
  isStepUpRequired,
  isUnauthenticated,
  type LudyClient,
} from '@ludy/client';
import type { SessionState } from '../../auth/session.ts';
import type { KeyValue } from '../../auth/vault.ts';
import type { MessageKey } from '../../i18n.ts';
import { createIdempotencyKey, type Locale, type RandomBytesPort } from '../approvals/format.ts';
import { isLikelyNetworkError, readErrorCodeAndStatus } from '../approvals/model.ts';
import {
  createScopedFieldOpsIdempotencyStore,
  parseDecimalToScaledBigInt,
  type ScopedFieldOpsIdempotencyStore,
} from './field-ops-model.ts';
import type { TeamworkErrorKind } from './model.ts';
import type { CachedProjectStatus } from './projects-cache.ts';

// ---------------------------------------------------------------------------
// Contract-Aligned Types & Constants (derived directly from LudyClient)
// ---------------------------------------------------------------------------

export type MaterialReceiptListApiResult = Awaited<
  ReturnType<LudyClient['projects']['materialReceipts']['list']>
>;
export type MaterialReceiptDetailApiResult = Awaited<
  ReturnType<LudyClient['projects']['materialReceipts']['get']>
>;
export type MaterialReceiptSummaryApiResult = Awaited<
  ReturnType<LudyClient['projects']['materialReceipts']['summary']>
>;
export type MaterialReceiptMutateApiResult = Awaited<
  ReturnType<LudyClient['projects']['materialReceipts']['create']>
>;
export type MaterialReceiptDeleteApiResult = Awaited<
  ReturnType<LudyClient['projects']['materialReceipts']['delete']>
>;
export type MaterialReceiptDecideApiResult = Awaited<
  ReturnType<LudyClient['projects']['materialReceipts']['decide']>
>;
export type MaterialReceiptAdvisorApiResult = Awaited<
  ReturnType<LudyClient['projects']['materialReceipts']['advisor']>
>;
export type MaterialReceiptApplyProposalApiResult = Awaited<
  ReturnType<LudyClient['projects']['materialReceipts']['applyProposal']>
>;

export type MaterialReceiptItem = MaterialReceiptListApiResult['items'][number];
export type MaterialReceiptSummary = MaterialReceiptListApiResult['summary'];
export type MaterialReceiptBoqVarianceItem = MaterialReceiptSummary['boqBreakdown'][number];
export type MaterialReceiptListCursor = NonNullable<MaterialReceiptListApiResult['nextCursor']>;
export type MaterialReceiptBudgetLineBrief = NonNullable<
  MaterialReceiptDetailApiResult['budgetLine']
>;
export type MaterialReceiptSiteLogBrief = NonNullable<MaterialReceiptDetailApiResult['siteLog']>;
export type MaterialReceiptStatus = MaterialReceiptItem['status'];
export type MaterialReceiptEditableStatus = 'draft' | 'submitted';
export type MaterialReceiptCurrency = MaterialReceiptItem['currency'];
export type MaterialReceiptDecision = 'approve' | 'reject';
export type MaterialReceiptStatusFilter = 'all' | MaterialReceiptStatus;

export type MaterialReceiptAdvisorAiState = MaterialReceiptAdvisorApiResult['aiState'];
export type MaterialReceiptAdvisorFinding = MaterialReceiptAdvisorApiResult['findings'][number];
export type MaterialReceiptAdvisorProposal = MaterialReceiptAdvisorApiResult['proposals'][number];
export type MaterialReceiptAdvisorSeverity = MaterialReceiptAdvisorFinding['severity'];
export type MaterialReceiptAdvisorPriority = MaterialReceiptAdvisorProposal['priority'];
export type MaterialReceiptAdvisorProposalKind = MaterialReceiptAdvisorProposal['kind'];
export type MaterialReceiptAdvisorFlagCode = MaterialReceiptAdvisorFinding['flagCode'];

export interface MaterialReceiptBoqPickerLine {
  id: string;
  code: string;
  name: string;
  status: string;
  revisedAmount: string;
  currency: string;
}

export interface MaterialReceiptSiteLogPickerItem {
  id: string;
  logDate: string;
  title: string;
  photoCount: number;
}

export interface MaterialsClient {
  projects: {
    materialReceipts: Pick<
      LudyClient['projects']['materialReceipts'],
      | 'list'
      | 'get'
      | 'summary'
      | 'create'
      | 'update'
      | 'delete'
      | 'decide'
      | 'advisor'
      | 'applyProposal'
    >;
    budgetLines?: Pick<LudyClient['projects']['budgetLines'], 'list'> | undefined;
    siteLogs?: Pick<LudyClient['projects']['siteLogs'], 'list'> | undefined;
  };
}

export const MATERIAL_RECEIPT_STATUSES: readonly MaterialReceiptStatus[] = [
  'draft',
  'submitted',
  'approved',
  'rejected',
];
export const MATERIAL_RECEIPT_STATUS_FILTERS: readonly MaterialReceiptStatusFilter[] = [
  'all',
  ...MATERIAL_RECEIPT_STATUSES,
];
export const MATERIAL_RECEIPT_EDITABLE_STATUSES: readonly MaterialReceiptEditableStatus[] = [
  'draft',
  'submitted',
];
export const MATERIAL_RECEIPT_DEFAULT_LIMIT = 50;
export const MATERIAL_RECEIPT_SITE_LOG_LIMIT = 50;
export const MATERIAL_RECEIPT_NUMBER_MAX = 64;
export const MATERIAL_RECEIPT_MATERIAL_NAME_MAX = 200;
export const MATERIAL_RECEIPT_UNIT_MAX = 40;
export const MATERIAL_RECEIPT_SUPPLIER_NAME_MAX = 200;
export const MATERIAL_RECEIPT_SUPPLIER_CONTACT_MAX = 300;
export const MATERIAL_RECEIPT_NOTES_MAX = 4000;
export const MATERIAL_RECEIPT_SEARCH_MAX = 120;

export const MAX_OFFLINE_MATERIAL_RECEIPTS = 30;
export const MAX_MATERIAL_QUEUE_CHUNK_BYTES = 1600;
export const MAX_MATERIAL_SYNC_ATTEMPTS = 5;
export const BASE_MATERIAL_SYNC_BACKOFF_MS = 5_000;
export const MAX_MATERIAL_SYNC_BACKOFF_MS = 300_000;
/**
 * Server purges idempotency keys 7 days after creation. Refuse replaying an `outcomeUnknown`
 * draft once 6 days have elapsed since `firstSentAt` (24-hour safety margin) so stale replays
 * can never create duplicate material receipts or double-counted expenses.
 */
export const MAX_MATERIAL_IDEMPOTENCY_REPLAY_AGE_MS = 6 * 24 * 60 * 60 * 1000;

const YMD_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const QUANTITY_MAX_SCALED_4 = 99_999_999_999_999n; // 9999999999.9999 * 10^4
const AMOUNT_MAX_SCALED_2 = 9_999_999_999_999_999n; // 99999999999999.99 * 10^2
const NEAR_BUDGET_PCT_SCALED_2 = 8500n; // 85.00%

const QTY_PLAIN_RE = /^\d+$/;
const QTY_MULTI_GROUPED_RE = /^[1-9]\d{0,2}([.,])\d{3}(?:\1\d{3})+$/;
const QTY_VI_GROUPED_DEC_RE = /^[1-9]\d{0,2}(?:\.\d{3})+,\d{1,4}$/;
const QTY_EN_GROUPED_DEC_RE = /^[1-9]\d{0,2}(?:,\d{3})+\.\d{1,4}$/;
const QTY_AMBIGUOUS_SINGLE_GROUP_RE = /^[1-9]\d{0,2}[.,]\d{3}$/;
const QTY_DECIMAL_RE = /^\d+[.,]\d{1,4}$/;
const VND_DOT_GROUPED_RE = /^[1-9]\d{0,2}(?:\.\d{3})+$/;
const VND_COMMA_GROUPED_RE = /^[1-9]\d{0,2}(?:,\d{3})+$/;

export type MaterialsErrorKind =
  | TeamworkErrorKind
  | 'stale'
  | 'locked'
  | 'boq-archived'
  | 'validation';

export type MaterialsActionOutcome<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      kind: MaterialsErrorKind;
      code: string | null;
      message: string | null;
    };

export const sharedMaterialReceiptsIdempotencyStore: ScopedFieldOpsIdempotencyStore =
  createScopedFieldOpsIdempotencyStore();

export function shouldRetainMaterialIdempotencyKeyAfterError(
  kind: MaterialsErrorKind,
  code?: string | null,
): boolean {
  if (code === 'IDEMPOTENCY_MISMATCH') return false;
  if (code === 'RETRY') return true;
  return kind === 'offline' || kind === 'generic' || kind === 'mfa';
}

// ---------------------------------------------------------------------------
// Exact Scaled-BigInt Decimal Financial & Quantity Math (ZERO JS floats)
// ---------------------------------------------------------------------------

export function resolveMaterialReceiptProjectCurrency(
  projectCurrency: string | null | undefined,
): MaterialReceiptCurrency | null {
  if (projectCurrency === 'USD') return 'USD';
  if (projectCurrency === 'VND') return 'VND';
  return null;
}

function divRoundHalfUp(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n) return 0n;
  const negative = numerator < 0n;
  const absNum = negative ? -numerator : numerator;
  const rounded = (absNum + denominator / 2n) / denominator;
  return negative ? -rounded : rounded;
}

function formatScaledBigInt2dp(scaled2: bigint): string {
  if (scaled2 === 0n) return '0.00';
  const negative = scaled2 < 0n;
  const abs = negative ? -scaled2 : scaled2;
  const intPart = abs / 100n;
  const fracPart = abs % 100n;
  const sign = negative ? '-' : '';
  return `${sign}${intPart.toString()}.${fracPart.toString().padStart(2, '0')}`;
}

function formatScaledBigInt4dp(scaled4: bigint): string {
  if (scaled4 === 0n) return '0.0000';
  const negative = scaled4 < 0n;
  const abs = negative ? -scaled4 : scaled4;
  const intPart = abs / 10_000n;
  const fracPart = abs % 10_000n;
  const sign = negative ? '-' : '';
  return `${sign}${intPart.toString()}.${fracPart.toString().padStart(4, '0')}`;
}

function roundScaled4ToCurrencyScaled2(
  scaled4: bigint,
  currency: MaterialReceiptCurrency,
): bigint {
  if (currency === 'VND') {
    const whole = divRoundHalfUp(scaled4, 10_000n);
    return whole * 100n;
  }
  return divRoundHalfUp(scaled4, 100n);
}

const trimLeadingZeros = (digits: string): string => digits.replace(/^0+(?=\d)/, '');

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

/**
 * Parses a positive quantity input into exact scaled-4dp BigInt (`qty * 10000`).
 * Rejects zero/negative, overflow (> 9999999999.9999), and ambiguous single-group 3-digit shapes
 * ("1.000", "1,000") matching web studio rules.
 */
export function parseMaterialQuantityToScaled4(raw: string): bigint | null {
  const canonical = parseCanonicalQuantityString(raw);
  if (canonical === null) return null;
  if (!/^\d{1,10}(?:\.\d{1,4})?$/.test(canonical)) return null;
  const scaled4 = parseDecimalToScaledBigInt(canonical, 4);
  if (scaled4 === null || scaled4 <= 0n || scaled4 > QUANTITY_MAX_SCALED_4) return null;
  return scaled4;
}

export function normalizeMaterialQuantityInput(raw: string): string | null {
  const scaled4 = parseMaterialQuantityToScaled4(raw);
  if (scaled4 === null) return null;
  return formatScaledBigInt4dp(scaled4);
}

export function formatMaterialQuantityTrimmed(value: string): string {
  const scaled4 = parseDecimalToScaledBigInt(value.trim(), 4);
  if (scaled4 === null) return value;
  const fixed = formatScaledBigInt4dp(scaled4);
  return fixed.replace(/\.?0+$/, '');
}

export function toMaterialInputQuantityString(value: string): string {
  const trimmed = formatMaterialQuantityTrimmed(value);
  if (QTY_AMBIGUOUS_SINGLE_GROUP_RE.test(trimmed)) {
    const scaled4 = parseDecimalToScaledBigInt(value.trim(), 4);
    if (scaled4 !== null) return formatScaledBigInt4dp(scaled4);
  }
  return trimmed;
}

/**
 * Normalizes localized user money input (e.g. VI "95.000", "5.000.000", EN "5,000,000",
 * USD "1,250.50", "1.250,50", or plain canonical "95000" / "0") into a canonical dot-decimal string.
 */
function normalizeLocalizedMoneyInput(
  raw: string,
  currency: MaterialReceiptCurrency,
  locale: Locale,
): string | null {
  const compact = raw.trim().replace(/[\s\u00a0\u202f]+/g, '');
  if (!compact) return null;

  if (currency === 'VND') {
    if (VND_DOT_GROUPED_RE.test(compact)) {
      return compact.replace(/\./g, '');
    }
    if (VND_COMMA_GROUPED_RE.test(compact)) {
      return compact.replace(/,/g, '');
    }
    if (/^\d{1,16}(?:\.\d{1,4})?$/.test(compact)) {
      return compact;
    }
    if (/^\d{1,16},\d{1,4}$/.test(compact)) {
      return compact.replace(',', '.');
    }
    return null;
  }

  const hasDot = compact.includes('.');
  const hasComma = compact.includes(',');
  if (hasDot && hasComma) {
    const lastDot = compact.lastIndexOf('.');
    const lastComma = compact.lastIndexOf(',');
    if (lastComma > lastDot) {
      if (!/^\d{1,3}(?:\.\d{3})+(?:,\d{1,4})?$/.test(compact)) return null;
      return compact.replace(/\./g, '').replace(',', '.');
    }
    if (!/^\d{1,3}(?:,\d{3})+(?:\.\d{1,4})?$/.test(compact)) return null;
    return compact.replace(/,/g, '');
  }
  if (hasComma && !hasDot) {
    if (locale === 'en' && VND_COMMA_GROUPED_RE.test(compact)) {
      return compact.replace(/,/g, '');
    }
    if (/^\d{1,16},\d{1,4}$/.test(compact)) {
      return compact.replace(',', '.');
    }
    if (VND_COMMA_GROUPED_RE.test(compact)) {
      return compact.replace(/,/g, '');
    }
    return null;
  }
  if (hasDot && !hasComma) {
    if (locale === 'vi' && VND_DOT_GROUPED_RE.test(compact)) {
      return compact.replace(/\./g, '');
    }
    if (/^\d{1,16}\.\d{1,4}$/.test(compact)) {
      return compact;
    }
    return null;
  }
  return /^\d{1,16}$/.test(compact) ? compact : null;
}

/**
 * Parses money input into scaled-2dp BigInt (`amount * 100`) matching server rules:
 * VND rounds HALF_UP to whole units (0dp), USD rounds HALF_UP to 2dp, capped at AMOUNT_MAX.
 */
export function parseMaterialMoneyToScaled2(
  raw: string,
  options: {
    allowZero: boolean;
    currency: MaterialReceiptCurrency;
    locale?: Locale | undefined;
  },
): bigint | null {
  const canonical = normalizeLocalizedMoneyInput(raw, options.currency, options.locale ?? 'vi');
  if (!canonical) return null;
  const scaled4 = parseDecimalToScaledBigInt(canonical, 4);
  if (scaled4 === null || scaled4 < 0n) return null;
  const rounded2 = roundScaled4ToCurrencyScaled2(scaled4, options.currency);
  if (rounded2 > AMOUNT_MAX_SCALED_2) return null;
  if (options.allowZero ? rounded2 < 0n : rounded2 <= 0n) return null;
  return rounded2;
}

export function normalizeMaterialMoneyInput(
  raw: string,
  options: {
    allowZero: boolean;
    currency: MaterialReceiptCurrency;
    locale?: Locale | undefined;
  },
): string | null {
  const scaled2 = parseMaterialMoneyToScaled2(raw, options);
  if (scaled2 === null) return null;
  return formatScaledBigInt2dp(scaled2);
}

export function toMaterialInputAmountString(
  value: string,
  currency: MaterialReceiptCurrency,
): string {
  const scaled4 = parseDecimalToScaledBigInt(value.trim(), 4);
  if (scaled4 === null) return value;
  const scaled2 = roundScaled4ToCurrencyScaled2(scaled4, currency);
  if (currency === 'VND') {
    return (scaled2 / 100n).toString();
  }
  return formatScaledBigInt2dp(scaled2);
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
 * Exact scaled-BigInt calculation mirroring server `computeMaterialReceiptAmounts`:
 * `quantity (4dp) * unitCost (0dp VND / 2dp USD)` rounded HALF_UP to currency scale.
 */
export function computeMaterialReceiptPreview(params: {
  quantity: string;
  unitCost: string;
  currency: MaterialReceiptCurrency;
  locale?: Locale | undefined;
}): MaterialReceiptPreviewResult {
  const qtyScaled4 = parseMaterialQuantityToScaled4(params.quantity);
  if (qtyScaled4 === null) {
    return { ok: false, reason: 'invalidQuantity' };
  }
  const unitCostScaled2 = parseMaterialMoneyToScaled2(params.unitCost, {
    allowZero: true,
    currency: params.currency,
    locale: params.locale ?? 'vi',
  });
  if (unitCostScaled2 === null) {
    return { ok: false, reason: 'invalidUnitCost' };
  }
  // Product is scaled by 10^6 (10^4 * 10^2).
  // For VND (0dp): round to whole units (/ 10^6), then * 100 for 2dp canonical string.
  // For USD (2dp): round to cents (/ 10^4).
  const productScaled6 = qtyScaled4 * unitCostScaled2;
  const totalScaled2 =
    params.currency === 'VND'
      ? divRoundHalfUp(productScaled6, 1_000_000n) * 100n
      : divRoundHalfUp(productScaled6, 10_000n);
  if (totalScaled2 < 0n || totalScaled2 > AMOUNT_MAX_SCALED_2) {
    return { ok: false, reason: 'totalOverflow' };
  }
  return {
    ok: true,
    quantity: formatScaledBigInt4dp(qtyScaled4),
    unitCost: formatScaledBigInt2dp(unitCostScaled2),
    totalAmount: formatScaledBigInt2dp(totalScaled2),
    isZeroTotal: totalScaled2 <= 0n,
  };
}

export interface MaterialReceiptBatchLineDraft {
  id: string;
  materialName: string;
  unit: string;
  quantity: string;
  unitCost: string;
}

export interface MaterialReceiptBatchPreview {
  linePreviews: MaterialReceiptPreviewResult[];
  allValid: boolean;
  totalAmount: string;
  hasOverflow: boolean;
  isZeroTotal: boolean;
}

/**
 * Computes exact BigInt previews for a multi-line material delivery form and sums line totals.
 */
export function computeMaterialReceiptBatchPreview(params: {
  lines: readonly MaterialReceiptBatchLineDraft[];
  currency: MaterialReceiptCurrency;
  locale?: Locale | undefined;
}): MaterialReceiptBatchPreview {
  const linePreviews: MaterialReceiptPreviewResult[] = [];
  let sumScaled2 = 0n;
  let allValid = params.lines.length > 0;
  let hasOverflow = false;

  for (const line of params.lines) {
    const preview = computeMaterialReceiptPreview({
      quantity: line.quantity,
      unitCost: line.unitCost,
      currency: params.currency,
      locale: params.locale,
    });
    linePreviews.push(preview);
    if (!preview.ok) {
      allValid = false;
      if (preview.reason === 'totalOverflow') hasOverflow = true;
    } else {
      const lineScaled2 = parseDecimalToScaledBigInt(preview.totalAmount, 2) ?? 0n;
      sumScaled2 += lineScaled2;
      if (sumScaled2 > AMOUNT_MAX_SCALED_2) {
        hasOverflow = true;
      }
    }
  }

  return {
    linePreviews,
    allValid: allValid && !hasOverflow,
    totalAmount: formatScaledBigInt2dp(sumScaled2 > AMOUNT_MAX_SCALED_2 ? AMOUNT_MAX_SCALED_2 : sumScaled2),
    hasOverflow,
    isZeroTotal: sumScaled2 <= 0n,
  };
}

export function computeBoqUtilizationBarPct(utilizationPercent: string): number {
  const scaled2 = parseDecimalToScaledBigInt(utilizationPercent, 2);
  if (scaled2 === null || scaled2 <= 0n) return 0;
  if (scaled2 >= 10_000n) return 100;
  const roundedWhole = divRoundHalfUp(scaled2, 100n);
  const intPct = parseInt(roundedWhole.toString(), 10);
  if (Number.isNaN(intPct) || intPct <= 0) return 0;
  return intPct >= 100 ? 100 : intPct;
}

export function isBoqVarianceNegative(varianceAmount: string): boolean {
  const scaled = parseDecimalToScaledBigInt(varianceAmount, 4);
  return scaled !== null && scaled < 0n;
}

export function isBoqNearBudget(utilizationPercent: string, overrun: boolean): boolean {
  if (overrun) return false;
  const scaled2 = parseDecimalToScaledBigInt(utilizationPercent, 2);
  return scaled2 !== null && scaled2 >= NEAR_BUDGET_PCT_SCALED_2;
}

export function isMaterialReceiptZeroTotal(totalAmount: string): boolean {
  const scaled = parseDecimalToScaledBigInt(totalAmount, 4);
  return scaled === null || scaled <= 0n;
}

export function isPositiveDecimalAmount(value: string): boolean {
  const scaled = parseDecimalToScaledBigInt(value, 4);
  return scaled !== null && scaled > 0n;
}

// ---------------------------------------------------------------------------
// Input Validation & Date Helpers
// ---------------------------------------------------------------------------

export function isValidLocalDateString(raw: string): boolean {
  const trimmed = raw.trim();
  if (!YMD_DATE_RE.test(trimmed)) return false;
  const parts = trimmed.split('-');
  const year = parseInt(parts[0] ?? '', 10);
  const month = parseInt(parts[1] ?? '', 10);
  const day = parseInt(parts[2] ?? '', 10);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const check = new Date(Date.UTC(year, month - 1, day));
  return (
    check.getUTCFullYear() === year &&
    check.getUTCMonth() === month - 1 &&
    check.getUTCDate() === day
  );
}

// ---------------------------------------------------------------------------
// Permissions, RBAC Guardrails & Synchronous Local Cache Transitions
// ---------------------------------------------------------------------------

export function canMutateMaterialReceipts(
  canManage: boolean,
  projectStatus: CachedProjectStatus | string,
): boolean {
  return canManage === true && projectStatus !== 'archived';
}

export function isMaterialReceiptLocked(
  receipt: Pick<MaterialReceiptItem, 'status'>,
): boolean {
  return receipt.status === 'approved' || receipt.status === 'rejected';
}

export function canEditMaterialReceipt(
  receipt: Pick<MaterialReceiptItem, 'status'>,
  canMutate: boolean,
): boolean {
  return canMutate && (receipt.status === 'draft' || receipt.status === 'submitted');
}

export function canDecideMaterialReceipt(
  receipt: Pick<MaterialReceiptItem, 'status' | 'expenseId'>,
  canMutate: boolean,
): boolean {
  return (
    canMutate &&
    (receipt.status === 'draft' || receipt.status === 'submitted') &&
    receipt.expenseId === null
  );
}

export function canDeleteMaterialReceipt(
  receipt: Pick<MaterialReceiptItem, 'status' | 'expenseId'>,
  canMutate: boolean,
): boolean {
  return (
    canMutate &&
    (receipt.status === 'draft' || receipt.status === 'submitted') &&
    receipt.expenseId === null
  );
}

export function canLoadMoreMaterialReceipts(params: {
  hasNextCursor: boolean;
  loadingMore: boolean;
  loadingList: boolean;
  refreshing: boolean;
  isOfflineOrReadOnly: boolean;
}): boolean {
  return (
    params.hasNextCursor &&
    !params.loadingMore &&
    !params.loadingList &&
    !params.refreshing &&
    !params.isOfflineOrReadOnly
  );
}

export function isMaterialReceiptBudgetLineArchived(
  receipt: Pick<MaterialReceiptItem, 'budgetLineId' | 'budgetLineStatus'>,
  budgetLines?: readonly Pick<MaterialReceiptBoqPickerLine, 'id' | 'status'>[],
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

export function canRecordExpenseOnMaterialApproval(
  receipt: Pick<MaterialReceiptItem, 'budgetLineId' | 'budgetLineStatus' | 'totalAmount'>,
  budgetLines?: readonly Pick<MaterialReceiptBoqPickerLine, 'id' | 'status'>[],
): RecordExpenseGuardResult {
  if (isMaterialReceiptBudgetLineArchived(receipt, budgetLines)) {
    return { allowed: false, reason: 'archivedBudgetLine' };
  }
  if (isMaterialReceiptZeroTotal(receipt.totalAmount)) {
    return { allowed: false, reason: 'zeroTotal' };
  }
  return { allowed: true };
}

/**
 * Synchronously locks a decided receipt inside local list state so edit/delete/decide buttons
 * disappear immediately without waiting for an asynchronous refetch.
 * When an active status filter is provided and the decided status no longer matches, removes it.
 */
export function applyDecidedReceiptToList(
  items: readonly MaterialReceiptItem[],
  decidedReceipt: MaterialReceiptItem,
  statusFilter?: MaterialReceiptStatusFilter,
): MaterialReceiptItem[] {
  const index = items.findIndex((item) => item.id === decidedReceipt.id);
  if (index === -1) return [...items];
  if (statusFilter && statusFilter !== 'all' && decidedReceipt.status !== statusFilter) {
    return items.filter((item) => item.id !== decidedReceipt.id);
  }
  const next = [...items];
  next[index] = decidedReceipt;
  return next;
}

/**
 * Synchronously removes a deleted receipt from local list state (no post-delete `get` refetch).
 */
export function removeDeletedReceiptFromList(
  items: readonly MaterialReceiptItem[],
  receiptId: string,
): MaterialReceiptItem[] {
  return items.filter((item) => item.id !== receiptId);
}

// ---------------------------------------------------------------------------
// Decide Receipt Pinned Concurrency Snapshot State Machine
// ---------------------------------------------------------------------------

export interface DecideMaterialReceiptPinnedSnapshot {
  receiptId: string;
  versionKey: string;
  expectedUpdatedAt: string;
  decision: MaterialReceiptDecision;
  recordExpense: boolean;
  billable: boolean;
  incurredOn: string;
  notes: string;
}

export function createDecideMaterialReceiptSnapshot(params: {
  receipt: MaterialReceiptItem;
  budgetLines?: readonly Pick<MaterialReceiptBoqPickerLine, 'id' | 'status'>[];
  todayIso: string;
}): DecideMaterialReceiptPinnedSnapshot {
  const { receipt, budgetLines, todayIso } = params;
  const guard = canRecordExpenseOnMaterialApproval(receipt, budgetLines);
  return {
    receiptId: receipt.id,
    versionKey: `${receipt.id}|${receipt.updatedAt}`,
    expectedUpdatedAt: receipt.updatedAt,
    decision: 'approve',
    recordExpense: guard.allowed,
    billable: false,
    incurredOn: receipt.deliveryDate || todayIso,
    notes: receipt.notes,
  };
}

export function shouldReinitDecideMaterialReceiptSnapshot(params: {
  open: boolean;
  currentSnapshot: DecideMaterialReceiptPinnedSnapshot | null;
  receipt: MaterialReceiptItem | null;
  waitingReload: boolean;
}): 'none' | 'init' | 'close-already-decided' {
  const { open, currentSnapshot, receipt, waitingReload } = params;
  if (!open || !receipt) return 'none';
  const nextVersionKey = `${receipt.id}|${receipt.updatedAt}`;
  if (!currentSnapshot || currentSnapshot.receiptId !== receipt.id) {
    return isMaterialReceiptLocked(receipt) ? 'close-already-decided' : 'init';
  }
  if (waitingReload && nextVersionKey !== currentSnapshot.versionKey) {
    if (isMaterialReceiptLocked(receipt)) {
      return 'close-already-decided';
    }
    return 'init';
  }
  return 'none';
}

// ---------------------------------------------------------------------------
// Error Extraction, Staleness Detection & Classification
// ---------------------------------------------------------------------------

export function extractMaterialReceiptErrorCode(err: unknown): string | null {
  if (!err || typeof err !== 'object') return null;
  const info = readErrorCodeAndStatus(err);
  if (info.code) return info.code;
  const e = err as { code?: unknown; data?: { code?: unknown } };
  if (typeof e.data?.code === 'string' && e.data.code) return e.data.code;
  if (typeof e.code === 'string' && e.code) return e.code;
  return null;
}

export function isMaterialReceiptStaleError(err: unknown): boolean {
  return extractMaterialReceiptErrorCode(err) === 'PROJECT_MATERIAL_RECEIPT_STALE';
}

export function isMaterialReceiptLockedError(err: unknown): boolean {
  return extractMaterialReceiptErrorCode(err) === 'PROJECT_MATERIAL_RECEIPT_LOCKED';
}

export function isMaterialReceiptArchivedBoqError(err: unknown): boolean {
  return extractMaterialReceiptErrorCode(err) === 'PROJECT_BUDGET_LINE_ARCHIVED';
}

export function classifyMaterialReceiptError(
  err: unknown,
  onKernelError?: (error: unknown) => void,
): { kind: MaterialsErrorKind; code: string | null; message: string | null } {
  const code = extractMaterialReceiptErrorCode(err);
  const info = readErrorCodeAndStatus(err);
  const message = err instanceof Error ? err.message : null;

  if (isUnauthenticated(err)) {
    onKernelError?.(err);
    return { kind: 'auth', code, message };
  }
  if (isOrgAccessRevoked(err)) {
    onKernelError?.(err);
    return { kind: 'forbidden', code, message };
  }
  if (isMfaRequired(err) || isStepUpRequired(err)) {
    return { kind: 'mfa', code, message };
  }
  if (isMaterialReceiptStaleError(err)) {
    return { kind: 'stale', code, message };
  }
  if (isMaterialReceiptLockedError(err)) {
    return { kind: 'locked', code, message };
  }
  if (isMaterialReceiptArchivedBoqError(err)) {
    return { kind: 'boq-archived', code, message };
  }
  if (code === 'MODULE_OFF' || code === 'MODULE_DISABLED' || code === 'MODULE_NOT_ENABLED') {
    return { kind: 'module-disabled', code, message };
  }
  if (info.status === 403 || code === 'FORBIDDEN' || code === 'PROJECT_MANAGER_REQUIRED') {
    return { kind: 'forbidden', code, message };
  }
  if (
    info.status === 404 ||
    code === 'NOT_FOUND' ||
    code === 'PROJECT_NOT_FOUND' ||
    code === 'PROJECT_MATERIAL_RECEIPT_NOT_FOUND'
  ) {
    return { kind: 'not-found', code, message };
  }
  if (code === 'RETRY') {
    return { kind: 'generic', code, message };
  }
  if (info.status === 409 || code === 'IDEMPOTENCY_MISMATCH') {
    return { kind: 'conflict', code, message };
  }
  if (info.status === 400 || info.status === 422) {
    return { kind: 'validation', code, message };
  }
  if (info.status === null && isLikelyNetworkError(err)) {
    return { kind: 'offline', code: code ?? 'NETWORK', message };
  }
  return { kind: 'generic', code, message };
}

// ---------------------------------------------------------------------------
// Staleness Fencing, Single-Flight Action Lock & Proposal Signature
// ---------------------------------------------------------------------------

export interface MaterialReceiptsRequestToken {
  scopeKey: string;
  projectId: string;
  seq: number;
}

export interface MaterialReceiptsRequestFence {
  next(scopeKey: string, projectId: string): MaterialReceiptsRequestToken;
  invalidate(): void;
  isCurrent(token: MaterialReceiptsRequestToken): boolean;
}

export function createMaterialReceiptsRequestFence(): MaterialReceiptsRequestFence {
  let activeScope = '';
  let activeProjectId = '';
  let counter = 0;
  return {
    next(scopeKey: string, projectId: string): MaterialReceiptsRequestToken {
      counter += 1;
      activeScope = scopeKey;
      activeProjectId = projectId;
      return { scopeKey, projectId, seq: counter };
    },
    invalidate(): void {
      counter += 1;
      activeScope = '';
      activeProjectId = '';
    },
    isCurrent(token: MaterialReceiptsRequestToken): boolean {
      return (
        token.seq === counter &&
        token.scopeKey === activeScope &&
        token.projectId === activeProjectId
      );
    },
  };
}

export interface MaterialReceiptsActionLock {
  isBusy(key: string): boolean;
  tryAcquire(key: string): boolean;
  release(key: string): void;
  lockedKeys(): ReadonlySet<string>;
}

export function createMaterialReceiptsActionLock(): MaterialReceiptsActionLock {
  const active = new Set<string>();
  return {
    isBusy(key: string): boolean {
      return active.has(key);
    },
    tryAcquire(key: string): boolean {
      const k = key.trim();
      if (!k || active.has(k)) return false;
      active.add(k);
      return true;
    },
    release(key: string): void {
      active.delete(key.trim());
    },
    lockedKeys(): ReadonlySet<string> {
      return new Set(active);
    },
  };
}

export function buildMaterialReceiptProposalSignature(
  proposal: Pick<
    MaterialReceiptAdvisorProposal,
    'kind' | 'receiptId' | 'budgetLineId' | 'title' | 'description'
  >,
): string {
  const normTitle = proposal.title.trim().replace(/\s+/g, ' ').toLowerCase();
  const normDesc = proposal.description.trim().replace(/\s+/g, ' ').toLowerCase();
  return `${proposal.kind}:${proposal.receiptId ?? ''}:${proposal.budgetLineId ?? ''}:${normTitle}:${normDesc}`;
}

// ---------------------------------------------------------------------------
// Label & Tone Helpers
// ---------------------------------------------------------------------------

export function materialReceiptStatusLabelKey(status: MaterialReceiptStatus): MessageKey {
  switch (status) {
    case 'submitted':
      return 'teamwork.materials.status.submitted';
    case 'approved':
      return 'teamwork.materials.status.approved';
    case 'rejected':
      return 'teamwork.materials.status.rejected';
    default:
      return 'teamwork.materials.status.draft';
  }
}

export function materialReceiptStatusTone(
  status: MaterialReceiptStatus,
): 'info' | 'warn' | 'danger' | 'success' {
  if (status === 'approved') return 'success';
  if (status === 'rejected') return 'danger';
  if (status === 'submitted') return 'warn';
  return 'info';
}

export function materialAdvisorAiStateLabelKey(
  aiState: MaterialReceiptAdvisorAiState,
): MessageKey | null {
  switch (aiState) {
    case 'off':
      return 'teamwork.materials.vy.aiState.off';
    case 'paused':
      return 'teamwork.materials.vy.aiState.paused';
    case 'budget':
      return 'teamwork.materials.vy.aiState.budget';
    case 'forbidden':
      return 'teamwork.materials.vy.aiState.forbidden';
    case 'busy':
      return 'teamwork.materials.vy.aiState.busy';
    case 'refused':
      return 'teamwork.materials.vy.aiState.refused';
    case 'unavailable':
      return 'teamwork.materials.vy.aiState.unavailable';
    default:
      return null;
  }
}

export function materialAdvisorSeverityLabelKey(
  severity: MaterialReceiptAdvisorSeverity,
): MessageKey {
  switch (severity) {
    case 'critical':
      return 'teamwork.materials.vy.severity.critical';
    case 'warn':
      return 'teamwork.materials.vy.severity.warn';
    default:
      return 'teamwork.materials.vy.severity.info';
  }
}

export function materialAdvisorSeverityTone(
  severity: MaterialReceiptAdvisorSeverity,
): 'danger' | 'warn' | 'info' {
  if (severity === 'critical') return 'danger';
  if (severity === 'warn') return 'warn';
  return 'info';
}

export function materialAdvisorPriorityLabelKey(
  priority: MaterialReceiptAdvisorPriority,
): MessageKey {
  switch (priority) {
    case 'high':
      return 'teamwork.materials.vy.priority.high';
    case 'medium':
      return 'teamwork.materials.vy.priority.medium';
    default:
      return 'teamwork.materials.vy.priority.low';
  }
}

export function materialAdvisorPriorityTone(
  priority: MaterialReceiptAdvisorPriority,
): 'danger' | 'warn' | 'info' {
  if (priority === 'high') return 'danger';
  if (priority === 'medium') return 'warn';
  return 'info';
}

export function materialAdvisorProposalKindLabelKey(
  kind: MaterialReceiptAdvisorProposalKind,
): MessageKey {
  return kind === 'create_audit_note'
    ? 'teamwork.materials.vy.kind.create_audit_note'
    : 'teamwork.materials.vy.kind.create_verification_task';
}

export function materialAdvisorFlagLabelKey(code: MaterialReceiptAdvisorFlagCode): MessageKey {
  switch (code) {
    case 'NO_RECEIPTS':
      return 'teamwork.materials.vy.flag.NO_RECEIPTS';
    case 'NO_PENDING_RECEIPTS':
      return 'teamwork.materials.vy.flag.NO_PENDING_RECEIPTS';
    case 'BOQ_OVER_BUDGET':
      return 'teamwork.materials.vy.flag.BOQ_OVER_BUDGET';
    case 'BOQ_NEAR_BUDGET':
      return 'teamwork.materials.vy.flag.BOQ_NEAR_BUDGET';
    case 'BOQ_LINE_ARCHIVED':
      return 'teamwork.materials.vy.flag.BOQ_LINE_ARCHIVED';
    case 'BOQ_UNALLOCATED':
      return 'teamwork.materials.vy.flag.BOQ_UNALLOCATED';
    case 'MISSING_SITE_LOG':
      return 'teamwork.materials.vy.flag.MISSING_SITE_LOG';
    case 'DRAFT_SITE_LOG':
      return 'teamwork.materials.vy.flag.DRAFT_SITE_LOG';
    case 'SITE_LOG_NO_PHOTOS':
      return 'teamwork.materials.vy.flag.SITE_LOG_NO_PHOTOS';
    case 'DUPLICATE_RECEIPT_NUMBER':
      return 'teamwork.materials.vy.flag.DUPLICATE_RECEIPT_NUMBER';
    case 'POTENTIAL_DUPLICATE_DELIVERY':
      return 'teamwork.materials.vy.flag.POTENTIAL_DUPLICATE_DELIVERY';
    case 'UNIT_PRICE_SPIKE':
      return 'teamwork.materials.vy.flag.UNIT_PRICE_SPIKE';
    case 'ZERO_TOTAL_RECEIPT':
      return 'teamwork.materials.vy.flag.ZERO_TOTAL_RECEIPT';
    case 'STALE_SUBMITTED_RECEIPT':
      return 'teamwork.materials.vy.flag.STALE_SUBMITTED_RECEIPT';
    case 'INCOMPLETE_RECEIPT_REFERENCE':
      return 'teamwork.materials.vy.flag.INCOMPLETE_RECEIPT_REFERENCE';
    default:
      return 'teamwork.materials.error.generic';
  }
}

export function materialAdvisorFlagTone(
  code: MaterialReceiptAdvisorFlagCode,
): 'danger' | 'warn' | 'info' {
  if (
    code === 'BOQ_OVER_BUDGET' ||
    code === 'BOQ_LINE_ARCHIVED' ||
    code === 'DUPLICATE_RECEIPT_NUMBER' ||
    code === 'POTENTIAL_DUPLICATE_DELIVERY'
  ) {
    return 'danger';
  }
  if (
    code === 'BOQ_NEAR_BUDGET' ||
    code === 'BOQ_UNALLOCATED' ||
    code === 'MISSING_SITE_LOG' ||
    code === 'DRAFT_SITE_LOG' ||
    code === 'SITE_LOG_NO_PHOTOS' ||
    code === 'UNIT_PRICE_SPIKE' ||
    code === 'ZERO_TOTAL_RECEIPT' ||
    code === 'STALE_SUBMITTED_RECEIPT' ||
    code === 'INCOMPLETE_RECEIPT_REFERENCE'
  ) {
    return 'warn';
  }
  return 'info';
}

// ---------------------------------------------------------------------------
// Persistent Encrypted Offline Field Queue (Keychain-Safe Chunked Storage)
// ---------------------------------------------------------------------------

const QUEUE_META_KEY = 'ludy.teamwork.materials.queue.meta.v1';
const QUEUE_STAGE_KEY = 'ludy.teamwork.materials.queue.stage.v1';
const QUEUE_CHUNK_PREFIX = 'ludy.teamwork.materials.queue.v1.';
const QUEUE_VERSION = 1;
const QUEUE_MAX_CHUNKS = 40;
const encoder = new TextEncoder();

export type OfflineMaterialQueueStatus = 'pending' | 'syncing' | 'failed';

export interface MaterialReceiptsQueueScope {
  serverUrl: string;
  orgId: string;
  orgSlug: string;
  userId: string;
}

export interface QueuedMaterialReceiptItem {
  id: string;
  /** Stable RFC 4122 v4 UUID preserved across retries and app restarts for idempotent sync. */
  idempotencyKey: string;
  projectId: string;
  projectName: string;
  budgetLineId: string | null;
  budgetLineLabel: string | null;
  siteLogId: string | null;
  siteLogLabel: string | null;
  receiptNumber: string;
  materialName: string;
  unit: string;
  quantity: string;
  unitCost: string;
  totalAmount: string;
  currency: MaterialReceiptCurrency;
  supplierName: string;
  supplierContact: string;
  deliveryDate: string;
  status: MaterialReceiptEditableStatus;
  notes: string;
  syncStatus: OfflineMaterialQueueStatus;
  attempts: number;
  /** Count of non-offline transient server failures (5xx/429/RETRY/MFA) capped by MAX_MATERIAL_SYNC_ATTEMPTS. */
  serverAttempts: number;
  nextRetryAt: number | null;
  retryable: boolean;
  /** True when this idempotencyKey was already sent over the wire and server outcome is unknown (network/5xx). */
  outcomeUnknown: boolean;
  /** Epoch ms when the current idempotencyKey was first sent over the wire; reset only on key rotation. */
  firstSentAt: number | null;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface EnqueueMaterialReceiptInput {
  projectId: string;
  projectName: string;
  budgetLineId?: string | null;
  budgetLineLabel?: string | null;
  siteLogId?: string | null;
  siteLogLabel?: string | null;
  receiptNumber?: string;
  materialName: string;
  unit: string;
  quantity: string;
  unitCost: string;
  currency: MaterialReceiptCurrency;
  supplierName?: string;
  supplierContact?: string;
  deliveryDate: string;
  status?: MaterialReceiptEditableStatus;
  notes?: string;
  /** Optional pre-assigned idempotencyKey (e.g. preserving key from a failed network submit). */
  idempotencyKey?: string;
  /** True when the pre-assigned idempotencyKey was already transmitted with unknown server outcome. */
  outcomeUnknown?: boolean;
}

export interface UpdateQueuedMaterialReceiptPatch {
  budgetLineId?: string | null;
  budgetLineLabel?: string | null;
  siteLogId?: string | null;
  siteLogLabel?: string | null;
  receiptNumber?: string;
  materialName?: string;
  unit?: string;
  quantity?: string;
  unitCost?: string;
  currency?: MaterialReceiptCurrency;
  supplierName?: string;
  supplierContact?: string;
  deliveryDate?: string;
  status?: MaterialReceiptEditableStatus;
  notes?: string;
}

export interface MaterialQueueWriteGuard {
  expectedEpoch?: number;
  isScopeStillActive?: () => boolean;
}

export type EnqueueMaterialReceiptsResult =
  | { ok: true; added: QueuedMaterialReceiptItem[]; items: QueuedMaterialReceiptItem[] }
  | {
      ok: false;
      reason: 'invalid_scope' | 'invalid_input' | 'queue_full' | 'too_large' | 'stale_epoch' | 'storage_error';
    };

export interface TeamworkMaterialReceiptsQueue {
  epoch(): number;
  subscribe(listener: () => void): () => void;
  /** Acquires an in-memory edit lease so background/forced flushes skip this draft while editing. */
  beginEdit(itemId: string): void;
  /** Releases the in-memory edit lease once editing closes or saves. */
  endEdit(itemId: string): void;
  /** Returns true while a draft is leased for local editing. */
  isEditing(itemId: string): boolean;
  load(scope: MaterialReceiptsQueueScope): Promise<QueuedMaterialReceiptItem[]>;
  loadProject(
    scope: MaterialReceiptsQueueScope,
    projectId: string,
  ): Promise<QueuedMaterialReceiptItem[]>;
  countPendingByOrgSlug(scope: {
    serverUrl: string;
    orgSlug: string;
    userId: string;
  }): Promise<number>;
  enqueueBatch(
    scope: MaterialReceiptsQueueScope,
    inputs: readonly EnqueueMaterialReceiptInput[],
    deps: { crypto: RandomBytesPort; now?: () => number },
    guard?: MaterialQueueWriteGuard,
  ): Promise<EnqueueMaterialReceiptsResult>;
  updateDraft(
    scope: MaterialReceiptsQueueScope,
    itemId: string,
    patch: UpdateQueuedMaterialReceiptPatch,
    deps: { crypto: RandomBytesPort; now?: () => number },
    guard?: MaterialQueueWriteGuard,
  ): Promise<{
    ok: boolean;
    reason?:
      | 'invalid_scope'
      | 'not_found'
      | 'in_flight'
      | 'outcome_unknown'
      | 'invalid_input'
      | 'too_large'
      | 'storage_error';
    item: QueuedMaterialReceiptItem | null;
    items: QueuedMaterialReceiptItem[];
  }>;
  remove(
    scope: MaterialReceiptsQueueScope,
    itemId: string,
    guard?: MaterialQueueWriteGuard,
    expected?: { idempotencyKey: string; updatedAt: number },
  ): Promise<{ ok: boolean; items: QueuedMaterialReceiptItem[] }>;
  update(
    scope: MaterialReceiptsQueueScope,
    updater: (current: QueuedMaterialReceiptItem[]) => {
      items: QueuedMaterialReceiptItem[];
      write: boolean;
    },
    guard?: MaterialQueueWriteGuard,
  ): Promise<{ saved: boolean; items: QueuedMaterialReceiptItem[] }>;
  clearScope(scope: { serverUrl: string; orgId: string; userId: string }): Promise<void>;
  clear(): Promise<void>;
}

interface MaterialQueueMeta {
  v: number;
  gen: number;
  serverUrl: string;
  orgId: string;
  orgSlug: string;
  userId: string;
  chunks: number;
  updatedAt: number;
}

interface MaterialQueueStage {
  v: number;
  gen: number;
  chunks: number;
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function clipText(value: string | null | undefined, max: number): string {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, max);
}

function clipNullableText(value: string | null | undefined, max: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

function splitUtf8Chunks(text: string, maxBytes: number): string[] {
  if (!text) return [''];
  const chunks: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(text.length, start + maxBytes);
    while (end > start && encoder.encode(text.slice(start, end)).length > maxBytes) {
      const span = end - start;
      const nextSpan = span <= 1 ? 1 : Math.trunc((span * 3) / 4);
      end = start + Math.max(1, nextSpan);
    }
    if (end < text.length) {
      const code = text.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) end -= 1;
    }
    if (end <= start) end = start + 1;
    chunks.push(text.slice(start, end));
    start = end;
  }
  return chunks;
}

export function computeMaterialSyncBackoffMs(attempt: number): number {
  const safeAttempt = Math.max(1, Math.min(10, Math.trunc(attempt)));
  const factor = 1 << (safeAttempt - 1);
  return Math.min(MAX_MATERIAL_SYNC_BACKOFF_MS, BASE_MATERIAL_SYNC_BACKOFF_MS * factor);
}

/**
 * Returns true if an `outcomeUnknown` draft's idempotencyKey has exceeded the 6-day safe replay
 * window (server purges idempotency keys after 7 days). Both auto-sync and manual forceRetry
 * must refuse sending such drafts to prevent duplicate material receipts.
 */
export function isMaterialQueueIdempotencyExpired(
  item: Pick<QueuedMaterialReceiptItem, 'outcomeUnknown' | 'firstSentAt' | 'createdAt'>,
  nowMs: number = Date.now(),
): boolean {
  if (!item.outcomeUnknown) return false;
  const originMs = item.firstSentAt ?? item.createdAt;
  return nowMs - originMs >= MAX_MATERIAL_IDEMPOTENCY_REPLAY_AGE_MS;
}

/**
 * Returns true if a queued material receipt is eligible for automatic background sync.
 * Connectivity losses keep `syncStatus === 'pending'` and `retryable === true` with capped
 * exponential backoff so drafts auto-sync whenever the network returns; real server 5xx/429
 * errors stop auto-retrying once `MAX_MATERIAL_SYNC_ATTEMPTS` is exhausted, and expired
 * `outcomeUnknown` drafts (>6 days) are never auto-replayed.
 */
export function isQueuedMaterialReceiptAutoRetryEligible(
  item: Pick<QueuedMaterialReceiptItem, 'syncStatus' | 'retryable' | 'outcomeUnknown' | 'firstSentAt' | 'createdAt'>,
  nowMs: number = Date.now(),
): boolean {
  if (item.syncStatus !== 'pending' || !item.retryable) return false;
  return !isMaterialQueueIdempotencyExpired(item, nowMs);
}

function isMaterialQueueMeta(raw: unknown): raw is MaterialQueueMeta {
  if (!raw || typeof raw !== 'object') return false;
  const m = raw as Record<string, unknown>;
  return (
    m.v === QUEUE_VERSION &&
    typeof m.gen === 'number' &&
    Number.isInteger(m.gen) &&
    m.gen >= 1 &&
    isNonEmptyString(m.serverUrl) &&
    isNonEmptyString(m.orgId) &&
    isNonEmptyString(m.orgSlug) &&
    isNonEmptyString(m.userId) &&
    typeof m.chunks === 'number' &&
    Number.isInteger(m.chunks) &&
    m.chunks >= 1 &&
    m.chunks <= QUEUE_MAX_CHUNKS &&
    typeof m.updatedAt === 'number' &&
    Number.isFinite(m.updatedAt)
  );
}

function isMaterialQueueStage(raw: unknown): raw is MaterialQueueStage {
  if (!raw || typeof raw !== 'object') return false;
  const s = raw as Record<string, unknown>;
  return (
    s.v === QUEUE_VERSION &&
    typeof s.gen === 'number' &&
    Number.isInteger(s.gen) &&
    s.gen >= 1 &&
    typeof s.chunks === 'number' &&
    Number.isInteger(s.chunks) &&
    s.chunks >= 1 &&
    s.chunks <= QUEUE_MAX_CHUNKS
  );
}

function parseQueuedMaterialReceiptItem(
  raw: unknown,
  activeInFlightIds?: ReadonlySet<string>,
): QueuedMaterialReceiptItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (
    !isNonEmptyString(r.id) ||
    !isNonEmptyString(r.idempotencyKey) ||
    !UUID_RE.test(r.idempotencyKey.trim()) ||
    !isNonEmptyString(r.projectId) ||
    !isNonEmptyString(r.materialName) ||
    !isNonEmptyString(r.unit) ||
    !isNonEmptyString(r.quantity) ||
    !isNonEmptyString(r.unitCost) ||
    !isNonEmptyString(r.totalAmount) ||
    (r.currency !== 'VND' && r.currency !== 'USD') ||
    !isNonEmptyString(r.deliveryDate) ||
    !isValidLocalDateString(r.deliveryDate) ||
    (r.status !== 'draft' && r.status !== 'submitted') ||
    (r.syncStatus !== 'pending' && r.syncStatus !== 'syncing' && r.syncStatus !== 'failed') ||
    typeof r.attempts !== 'number' ||
    !Number.isInteger(r.attempts) ||
    r.attempts < 0 ||
    typeof r.createdAt !== 'number' ||
    !Number.isFinite(r.createdAt) ||
    typeof r.updatedAt !== 'number' ||
    !Number.isFinite(r.updatedAt)
  ) {
    return null;
  }
  const id = r.id.trim();
  const nextRetryAt =
    typeof r.nextRetryAt === 'number' && Number.isFinite(r.nextRetryAt) ? r.nextRetryAt : null;
  // Cold-start recovery: only recover `syncing` -> `pending` (with `outcomeUnknown: true`) when
  // the item is NOT actively in-flight in this live queue instance (e.g. after app restart/kill).
  const isLiveInFlight = r.syncStatus === 'syncing' && Boolean(activeInFlightIds?.has(id));
  const isColdStartRecovered = r.syncStatus === 'syncing' && !isLiveInFlight;
  const resolvedOutcomeUnknown = isColdStartRecovered ? true : r.outcomeUnknown === true;
  const parsedFirstSentAt =
    typeof r.firstSentAt === 'number' && Number.isFinite(r.firstSentAt)
      ? r.firstSentAt
      : resolvedOutcomeUnknown
        ? r.createdAt
        : null;
  return {
    id,
    idempotencyKey: r.idempotencyKey.trim(),
    projectId: r.projectId.trim(),
    projectName: typeof r.projectName === 'string' ? r.projectName.trim().slice(0, 200) : '',
    budgetLineId: clipNullableText(r.budgetLineId as string | null | undefined, 80),
    budgetLineLabel: clipNullableText(r.budgetLineLabel as string | null | undefined, 160),
    siteLogId: clipNullableText(r.siteLogId as string | null | undefined, 80),
    siteLogLabel: clipNullableText(r.siteLogLabel as string | null | undefined, 160),
    receiptNumber: clipText(r.receiptNumber as string | undefined, MATERIAL_RECEIPT_NUMBER_MAX),
    materialName: clipText(r.materialName, MATERIAL_RECEIPT_MATERIAL_NAME_MAX),
    unit: clipText(r.unit, MATERIAL_RECEIPT_UNIT_MAX),
    quantity: r.quantity.trim(),
    unitCost: r.unitCost.trim(),
    totalAmount: r.totalAmount.trim(),
    currency: r.currency,
    supplierName: clipText(r.supplierName as string | undefined, MATERIAL_RECEIPT_SUPPLIER_NAME_MAX),
    supplierContact: clipText(
      r.supplierContact as string | undefined,
      MATERIAL_RECEIPT_SUPPLIER_CONTACT_MAX,
    ),
    deliveryDate: r.deliveryDate.trim(),
    status: r.status,
    notes: clipText(r.notes as string | undefined, MATERIAL_RECEIPT_NOTES_MAX),
    syncStatus: isColdStartRecovered ? 'pending' : r.syncStatus,
    attempts: r.attempts,
    serverAttempts:
      typeof r.serverAttempts === 'number' &&
      Number.isInteger(r.serverAttempts) &&
      r.serverAttempts >= 0
        ? r.serverAttempts
        : 0,
    nextRetryAt,
    retryable: r.retryable !== false,
    outcomeUnknown: resolvedOutcomeUnknown,
    firstSentAt: parsedFirstSentAt,
    lastErrorCode: clipNullableText(r.lastErrorCode as string | null | undefined, 80),
    lastErrorMessage: clipNullableText(r.lastErrorMessage as string | null | undefined, 240),
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

function isScopeValid(scope: MaterialReceiptsQueueScope): boolean {
  return (
    isNonEmptyString(scope.serverUrl) &&
    isNonEmptyString(scope.orgId) &&
    isNonEmptyString(scope.orgSlug) &&
    isNonEmptyString(scope.userId)
  );
}

function metaMatchesScope(meta: MaterialQueueMeta, scope: MaterialReceiptsQueueScope): boolean {
  return (
    meta.serverUrl === scope.serverUrl.trim() &&
    meta.orgId === scope.orgId.trim() &&
    meta.orgSlug === scope.orgSlug.trim() &&
    meta.userId === scope.userId.trim()
  );
}

const queueInFlightRegistry = new WeakMap<TeamworkMaterialReceiptsQueue, Set<string>>();

export function createTeamworkMaterialReceiptsQueue(kv: KeyValue): TeamworkMaterialReceiptsQueue {
  let queueEpoch = 1;
  let opChain: Promise<unknown> = Promise.resolve();
  const inFlightIds = new Set<string>();
  const editLeasedIds = new Set<string>();
  const listeners = new Set<() => void>();

  const notifyListeners = () => {
    for (const listener of listeners) {
      try {
        listener();
      } catch {
        // Ignore subscriber errors so queue persistence never breaks.
      }
    }
  };

  const serialize = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = opChain.then(fn, fn);
    opChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const chunkKey = (gen: number, idx: number) => `${QUEUE_CHUNK_PREFIX}${gen}.${idx}`;

  // Propagates kv.get storage errors so write paths never mistake a transient Keychain failure
  // for an empty queue and overwrite persisted drafts. Corrupt JSON still recovers cleanly to null.
  async function readJsonStrict(key: string): Promise<unknown> {
    const raw = await kv.get(key);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      return null;
    }
  }

  async function readJsonBestEffort(key: string): Promise<unknown> {
    try {
      return await readJsonStrict(key);
    } catch {
      return null;
    }
  }

  async function deleteChunks(gen: number, count: number): Promise<void> {
    for (let i = 0; i < count; i += 1) {
      await kv.remove(chunkKey(gen, i)).catch(() => undefined);
    }
  }

  async function readMetaUnlocked(): Promise<MaterialQueueMeta | null> {
    const raw = await readJsonStrict(QUEUE_META_KEY);
    return isMaterialQueueMeta(raw) ? raw : null;
  }

  async function cleanupStaleStageUnlocked(activeMeta: MaterialQueueMeta | null): Promise<void> {
    const rawStage = await readJsonBestEffort(QUEUE_STAGE_KEY);
    if (!isMaterialQueueStage(rawStage)) return;
    if (!activeMeta || rawStage.gen !== activeMeta.gen) {
      await deleteChunks(rawStage.gen, rawStage.chunks);
    }
    await kv.remove(QUEUE_STAGE_KEY).catch(() => undefined);
  }

  async function loadUnlocked(
    scope: MaterialReceiptsQueueScope,
  ): Promise<QueuedMaterialReceiptItem[]> {
    if (!isScopeValid(scope)) return [];
    const meta = await readMetaUnlocked();
    await cleanupStaleStageUnlocked(meta);
    if (!meta || !metaMatchesScope(meta, scope)) return [];
    let joined = '';
    for (let i = 0; i < meta.chunks; i += 1) {
      const part = await kv.get(chunkKey(meta.gen, i));
      if (part === null) return [];
      joined += part;
    }
    try {
      const parsed = JSON.parse(joined) as unknown;
      if (!Array.isArray(parsed)) return [];
      const out: QueuedMaterialReceiptItem[] = [];
      for (const entry of parsed) {
        const item = parseQueuedMaterialReceiptItem(entry, inFlightIds);
        if (item) out.push(item);
      }
      return out;
    } catch {
      return [];
    }
  }

  async function writeUnlocked(
    scope: MaterialReceiptsQueueScope,
    items: readonly QueuedMaterialReceiptItem[],
    nowMs: number,
  ): Promise<'ok' | 'too_large' | 'storage_error'> {
    const prevMeta = await readMetaUnlocked();
    await cleanupStaleStageUnlocked(prevMeta);

    if (items.length === 0) {
      await kv.remove(QUEUE_META_KEY).catch(() => undefined);
      if (prevMeta) {
        await deleteChunks(prevMeta.gen, prevMeta.chunks);
      }
      return 'ok';
    }

    const serialized = JSON.stringify(items);
    const chunks = splitUtf8Chunks(serialized, MAX_MATERIAL_QUEUE_CHUNK_BYTES);
    if (chunks.length > QUEUE_MAX_CHUNKS) {
      return 'too_large';
    }
    const nextGen = (prevMeta?.gen ?? 0) + 1;
    const stage: MaterialQueueStage = {
      v: QUEUE_VERSION,
      gen: nextGen,
      chunks: chunks.length,
    };

    try {
      await kv.set(QUEUE_STAGE_KEY, JSON.stringify(stage));
      for (let i = 0; i < chunks.length; i += 1) {
        await kv.set(chunkKey(nextGen, i), chunks[i] ?? '');
      }
      const nextMeta: MaterialQueueMeta = {
        v: QUEUE_VERSION,
        gen: nextGen,
        serverUrl: scope.serverUrl.trim(),
        orgId: scope.orgId.trim(),
        orgSlug: scope.orgSlug.trim(),
        userId: scope.userId.trim(),
        chunks: chunks.length,
        updatedAt: nowMs,
      };
      await kv.set(QUEUE_META_KEY, JSON.stringify(nextMeta));
      await kv.remove(QUEUE_STAGE_KEY).catch(() => undefined);
      if (prevMeta && prevMeta.gen !== nextGen) {
        await deleteChunks(prevMeta.gen, prevMeta.chunks);
      }
      return 'ok';
    } catch {
      await deleteChunks(nextGen, chunks.length);
      await kv.remove(QUEUE_STAGE_KEY).catch(() => undefined);
      return 'storage_error';
    }
  }

  async function clearUnlocked(): Promise<void> {
    inFlightIds.clear();
    editLeasedIds.clear();
    const rawMeta = await readJsonBestEffort(QUEUE_META_KEY);
    const meta = isMaterialQueueMeta(rawMeta) ? rawMeta : null;
    const rawStage = await readJsonBestEffort(QUEUE_STAGE_KEY);
    await kv.remove(QUEUE_META_KEY).catch(() => undefined);
    await kv.remove(QUEUE_STAGE_KEY).catch(() => undefined);
    if (meta) {
      await deleteChunks(meta.gen, meta.chunks);
    }
    if (isMaterialQueueStage(rawStage)) {
      await deleteChunks(rawStage.gen, rawStage.chunks);
    }
  }

  const guardAllows = (guard?: MaterialQueueWriteGuard): boolean => {
    if (guard?.expectedEpoch !== undefined && guard.expectedEpoch !== queueEpoch) {
      return false;
    }
    if (guard?.isScopeStillActive && !guard.isScopeStillActive()) {
      return false;
    }
    return true;
  };

  const api: TeamworkMaterialReceiptsQueue = {
    epoch() {
      return queueEpoch;
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    beginEdit(itemId) {
      const trimmed = itemId.trim();
      if (trimmed) editLeasedIds.add(trimmed);
    },

    endEdit(itemId) {
      editLeasedIds.delete(itemId.trim());
    },

    isEditing(itemId) {
      return editLeasedIds.has(itemId.trim());
    },

    load(scope) {
      return serialize(async () => {
        try {
          return await loadUnlocked(scope);
        } catch {
          return [];
        }
      });
    },

    loadProject(scope, projectId) {
      return serialize(async () => {
        try {
          const all = await loadUnlocked(scope);
          return all.filter((item) => item.projectId === projectId);
        } catch {
          return [];
        }
      });
    },

    countPendingByOrgSlug(scope) {
      return serialize(async () => {
        if (
          !isNonEmptyString(scope.serverUrl) ||
          !isNonEmptyString(scope.orgSlug) ||
          !isNonEmptyString(scope.userId)
        ) {
          return 0;
        }
        try {
          const meta = await readMetaUnlocked();
          await cleanupStaleStageUnlocked(meta);
          if (
            !meta ||
            meta.serverUrl !== scope.serverUrl.trim() ||
            meta.orgSlug !== scope.orgSlug.trim() ||
            meta.userId !== scope.userId.trim()
          ) {
            return 0;
          }
          let joined = '';
          for (let i = 0; i < meta.chunks; i += 1) {
            const part = await kv.get(chunkKey(meta.gen, i));
            if (part === null) return 0;
            joined += part;
          }
          const parsed = JSON.parse(joined) as unknown;
          if (!Array.isArray(parsed)) return 0;
          let count = 0;
          for (const entry of parsed) {
            if (parseQueuedMaterialReceiptItem(entry, inFlightIds)) count += 1;
          }
          return count;
        } catch {
          return 0;
        }
      });
    },

    enqueueBatch(scope, inputs, deps, guard) {
      return serialize(async () => {
        if (!isScopeValid(scope)) {
          return { ok: false, reason: 'invalid_scope' };
        }
        if (!guardAllows(guard)) {
          return { ok: false, reason: 'stale_epoch' };
        }
        if (inputs.length === 0) {
          return { ok: false, reason: 'invalid_input' };
        }
        let current: QueuedMaterialReceiptItem[];
        try {
          current = await loadUnlocked(scope);
        } catch {
          return { ok: false, reason: 'storage_error' };
        }
        if (current.length + inputs.length > MAX_OFFLINE_MATERIAL_RECEIPTS) {
          return { ok: false, reason: 'queue_full' };
        }
        const nowMs = (deps.now ?? Date.now)();
        const added: QueuedMaterialReceiptItem[] = [];

        for (const input of inputs) {
          const materialName = clipText(input.materialName, MATERIAL_RECEIPT_MATERIAL_NAME_MAX);
          const unit = clipText(input.unit, MATERIAL_RECEIPT_UNIT_MAX);
          if (!isNonEmptyString(input.projectId) || !materialName || !unit) {
            return { ok: false, reason: 'invalid_input' };
          }
          if (!isValidLocalDateString(input.deliveryDate)) {
            return { ok: false, reason: 'invalid_input' };
          }
          const preview = computeMaterialReceiptPreview({
            quantity: input.quantity,
            unitCost: input.unitCost,
            currency: input.currency,
          });
          if (!preview.ok) {
            return { ok: false, reason: 'invalid_input' };
          }
          const rawKey = input.idempotencyKey?.trim();
          const idempotencyKey =
            rawKey && UUID_RE.test(rawKey) ? rawKey : createIdempotencyKey(deps.crypto);
          const id = createIdempotencyKey(deps.crypto);
          added.push({
            id,
            idempotencyKey,
            projectId: input.projectId.trim(),
            projectName: clipText(input.projectName, 200),
            budgetLineId: clipNullableText(input.budgetLineId, 80),
            budgetLineLabel: clipNullableText(input.budgetLineLabel, 160),
            siteLogId: clipNullableText(input.siteLogId, 80),
            siteLogLabel: clipNullableText(input.siteLogLabel, 160),
            receiptNumber: clipText(input.receiptNumber, MATERIAL_RECEIPT_NUMBER_MAX),
            materialName,
            unit,
            quantity: preview.quantity,
            unitCost: preview.unitCost,
            totalAmount: preview.totalAmount,
            currency: input.currency,
            supplierName: clipText(input.supplierName, MATERIAL_RECEIPT_SUPPLIER_NAME_MAX),
            supplierContact: clipText(input.supplierContact, MATERIAL_RECEIPT_SUPPLIER_CONTACT_MAX),
            deliveryDate: input.deliveryDate.trim(),
            status: input.status === 'draft' ? 'draft' : 'submitted',
            notes: clipText(input.notes, MATERIAL_RECEIPT_NOTES_MAX),
            syncStatus: 'pending',
            attempts: 0,
            serverAttempts: 0,
            nextRetryAt: null,
            retryable: true,
            outcomeUnknown: input.outcomeUnknown === true,
            firstSentAt: input.outcomeUnknown === true ? nowMs : null,
            lastErrorCode: null,
            lastErrorMessage: null,
            createdAt: nowMs,
            updatedAt: nowMs,
          });
        }

        const nextItems = [...current, ...added];
        const writeOutcome = await writeUnlocked(scope, nextItems, nowMs);
        if (writeOutcome !== 'ok') {
          return { ok: false, reason: writeOutcome };
        }
        notifyListeners();
        return { ok: true, added, items: nextItems };
      });
    },

    updateDraft(scope, itemId, patch, deps, guard) {
      return serialize(async () => {
        if (!isScopeValid(scope) || !guardAllows(guard)) {
          return { ok: false, reason: 'invalid_scope', item: null, items: [] };
        }
        let current: QueuedMaterialReceiptItem[];
        try {
          current = await loadUnlocked(scope);
        } catch {
          return { ok: false, reason: 'storage_error', item: null, items: [] };
        }
        const idx = current.findIndex((i) => i.id === itemId);
        if (idx === -1) {
          return { ok: false, reason: 'not_found', item: null, items: current };
        }
        const existing = current[idx]!;
        if (existing.syncStatus === 'syncing') {
          return { ok: false, reason: 'in_flight', item: null, items: current };
        }
        const nextCurrency = patch.currency ?? existing.currency;
        const nextMaterialName =
          patch.materialName !== undefined
            ? clipText(patch.materialName, MATERIAL_RECEIPT_MATERIAL_NAME_MAX)
            : existing.materialName;
        const nextUnit =
          patch.unit !== undefined
            ? clipText(patch.unit, MATERIAL_RECEIPT_UNIT_MAX)
            : existing.unit;
        const nextDeliveryDate =
          patch.deliveryDate !== undefined ? patch.deliveryDate.trim() : existing.deliveryDate;
        if (!nextMaterialName || !nextUnit || !isValidLocalDateString(nextDeliveryDate)) {
          return { ok: false, reason: 'invalid_input', item: null, items: current };
        }

        const preview = computeMaterialReceiptPreview({
          quantity: patch.quantity ?? existing.quantity,
          unitCost: patch.unitCost ?? existing.unitCost,
          currency: nextCurrency,
        });
        if (!preview.ok) {
          return { ok: false, reason: 'invalid_input', item: null, items: current };
        }

        const nextBudgetLineId =
          patch.budgetLineId !== undefined
            ? clipNullableText(patch.budgetLineId, 80)
            : existing.budgetLineId;
        const nextBudgetLineLabel =
          patch.budgetLineLabel !== undefined
            ? clipNullableText(patch.budgetLineLabel, 160)
            : existing.budgetLineLabel;
        const nextSiteLogId =
          patch.siteLogId !== undefined
            ? clipNullableText(patch.siteLogId, 80)
            : existing.siteLogId;
        const nextSiteLogLabel =
          patch.siteLogLabel !== undefined
            ? clipNullableText(patch.siteLogLabel, 160)
            : existing.siteLogLabel;
        const nextReceiptNumber =
          patch.receiptNumber !== undefined
            ? clipText(patch.receiptNumber, MATERIAL_RECEIPT_NUMBER_MAX)
            : existing.receiptNumber;
        const nextSupplierName =
          patch.supplierName !== undefined
            ? clipText(patch.supplierName, MATERIAL_RECEIPT_SUPPLIER_NAME_MAX)
            : existing.supplierName;
        const nextSupplierContact =
          patch.supplierContact !== undefined
            ? clipText(patch.supplierContact, MATERIAL_RECEIPT_SUPPLIER_CONTACT_MAX)
            : existing.supplierContact;
        const nextStatus = patch.status ?? existing.status;
        const nextNotes =
          patch.notes !== undefined
            ? clipText(patch.notes, MATERIAL_RECEIPT_NOTES_MAX)
            : existing.notes;

        const payloadChanged =
          nextBudgetLineId !== existing.budgetLineId ||
          nextSiteLogId !== existing.siteLogId ||
          nextReceiptNumber !== existing.receiptNumber ||
          nextMaterialName !== existing.materialName ||
          nextUnit !== existing.unit ||
          preview.quantity !== existing.quantity ||
          preview.unitCost !== existing.unitCost ||
          nextCurrency !== existing.currency ||
          nextSupplierName !== existing.supplierName ||
          nextSupplierContact !== existing.supplierContact ||
          nextDeliveryDate !== existing.deliveryDate ||
          nextStatus !== existing.status ||
          nextNotes !== existing.notes;

        // If the previous transmission outcome is unknown (lost network / 5xx), refuse payload
        // mutation until Sync replays the original idempotencyKey cleanly (prevents duplicate receipts).
        if (payloadChanged && existing.outcomeUnknown) {
          return { ok: false, reason: 'outcome_unknown', item: null, items: current };
        }

        const nowMs = (deps.now ?? Date.now)();
        // Keep idempotencyKey when payload is unchanged or never sent; rotate ONLY when payload
        // actually changed after a definitive server rejection (`attempts > 0 && !outcomeUnknown`).
        const keyRotated = payloadChanged && existing.attempts > 0 && !existing.outcomeUnknown;
        const nextIdempotencyKey = keyRotated
          ? createIdempotencyKey(deps.crypto)
          : existing.idempotencyKey;

        const updatedItem: QueuedMaterialReceiptItem = {
          ...existing,
          idempotencyKey: nextIdempotencyKey,
          currency: nextCurrency,
          budgetLineId: nextBudgetLineId,
          budgetLineLabel: nextBudgetLineLabel,
          siteLogId: nextSiteLogId,
          siteLogLabel: nextSiteLogLabel,
          receiptNumber: nextReceiptNumber,
          materialName: nextMaterialName,
          unit: nextUnit,
          quantity: preview.quantity,
          unitCost: preview.unitCost,
          totalAmount: preview.totalAmount,
          supplierName: nextSupplierName,
          supplierContact: nextSupplierContact,
          deliveryDate: nextDeliveryDate,
          status: nextStatus,
          notes: nextNotes,
          syncStatus: 'pending',
          attempts: payloadChanged ? 0 : existing.attempts,
          serverAttempts: payloadChanged ? 0 : existing.serverAttempts,
          nextRetryAt: null,
          retryable: true,
          outcomeUnknown: payloadChanged ? false : existing.outcomeUnknown,
          firstSentAt: keyRotated ? null : existing.firstSentAt,
          lastErrorCode: null,
          lastErrorMessage: null,
          updatedAt: nowMs,
        };

        const nextItems = [...current];
        nextItems[idx] = updatedItem;
        const writeOutcome = await writeUnlocked(scope, nextItems, nowMs);
        if (writeOutcome !== 'ok') {
          return {
            ok: false,
            reason: writeOutcome === 'too_large' ? 'too_large' : 'storage_error',
            item: null,
            items: current,
          };
        }
        notifyListeners();
        return { ok: true, item: updatedItem, items: nextItems };
      });
    },

    remove(scope, itemId, guard, expected) {
      return serialize(async () => {
        if (!isScopeValid(scope) || !guardAllows(guard)) {
          return { ok: false, items: [] };
        }
        let current: QueuedMaterialReceiptItem[];
        try {
          current = await loadUnlocked(scope);
        } catch {
          return { ok: false, items: [] };
        }
        const target = current.find((item) => item.id === itemId);
        if (!target) return { ok: true, items: current };
        if (expected) {
          // Conditional removal (used by flush): remove only if exact sent revision still matches.
          if (
            target.idempotencyKey !== expected.idempotencyKey ||
            target.updatedAt !== expected.updatedAt
          ) {
            return { ok: false, items: current };
          }
        } else if (target.syncStatus === 'syncing') {
          // Manual discard must not delete an in-flight item while create is on the wire.
          return { ok: false, items: current };
        }
        const nextItems = current.filter((item) => item.id !== itemId);
        const writeOutcome = await writeUnlocked(scope, nextItems, Date.now());
        if (writeOutcome !== 'ok') return { ok: false, items: current };
        inFlightIds.delete(itemId);
        editLeasedIds.delete(itemId);
        notifyListeners();
        return { ok: true, items: nextItems };
      });
    },

    update(scope, updater, guard) {
      return serialize(async () => {
        if (!isScopeValid(scope) || !guardAllows(guard)) {
          return { saved: false, items: [] };
        }
        let current: QueuedMaterialReceiptItem[];
        try {
          current = await loadUnlocked(scope);
        } catch {
          return { saved: false, items: [] };
        }
        const result = updater(current);
        if (!result.write) {
          return { saved: false, items: result.items };
        }
        const writeOutcome = await writeUnlocked(scope, result.items, Date.now());
        if (writeOutcome === 'ok') {
          const nextIds = new Set<string>();
          for (const entry of result.items) {
            nextIds.add(entry.id);
            if (entry.syncStatus === 'syncing') {
              inFlightIds.add(entry.id);
            } else {
              inFlightIds.delete(entry.id);
            }
          }
          for (const entry of current) {
            if (!nextIds.has(entry.id)) {
              inFlightIds.delete(entry.id);
            }
          }
          notifyListeners();
        }
        return {
          saved: writeOutcome === 'ok',
          items: writeOutcome === 'ok' ? result.items : current,
        };
      });
    },

    clearScope(scope) {
      return serialize(async () => {
        const rawMeta = await readJsonBestEffort(QUEUE_META_KEY);
        const meta = isMaterialQueueMeta(rawMeta) ? rawMeta : null;
        if (
          meta &&
          meta.serverUrl === scope.serverUrl.trim() &&
          meta.orgId === scope.orgId.trim() &&
          meta.userId === scope.userId.trim()
        ) {
          queueEpoch += 1;
          await clearUnlocked();
          notifyListeners();
        }
      });
    },

    clear() {
      queueEpoch += 1;
      return serialize(async () => {
        await clearUnlocked();
        notifyListeners();
      });
    },
  };
  queueInFlightRegistry.set(api, inFlightIds);
  return api;
}

export interface FlushMaterialReceiptsQueueParams {
  queue: TeamworkMaterialReceiptsQueue;
  scope: MaterialReceiptsQueueScope;
  projectId?: string | undefined;
  client: MaterialsClient;
  now?: () => number;
  forceRetry?: boolean;
  isScopeStillActive?: () => boolean;
  onKernelError?: (error: unknown) => void;
}

export interface FlushMaterialReceiptsQueueResult {
  syncedCount: number;
  syncedReceipts: MaterialReceiptItem[];
  lastSummary: MaterialReceiptSummary | null;
  remainingCount: number;
  stoppedReason: 'done' | 'empty' | 'busy' | 'offline' | 'auth' | 'mfa' | 'stale' | 'module_off';
  items: QueuedMaterialReceiptItem[];
}

const activeQueueFlushes = new WeakMap<TeamworkMaterialReceiptsQueue, Set<string>>();

/**
 * Single-flight idempotent FIFO flush for queued offline material receipts.
 * Preserves each item's `idempotencyKey` across retries so reconnects never create duplicates.
 */
export async function flushMaterialReceiptsQueue(
  params: FlushMaterialReceiptsQueueParams,
): Promise<FlushMaterialReceiptsQueueResult> {
  const {
    queue,
    scope,
    projectId,
    client,
    now = Date.now,
    forceRetry = false,
    isScopeStillActive,
    onKernelError,
  } = params;

  const scopeLockKey = `${scope.serverUrl}|${scope.orgId}|${scope.userId}`;
  let activeSet = activeQueueFlushes.get(queue);
  if (!activeSet) {
    activeSet = new Set();
    activeQueueFlushes.set(queue, activeSet);
  }
  if (activeSet.has(scopeLockKey)) {
    const current = await queue.load(scope);
    return {
      syncedCount: 0,
      syncedReceipts: [],
      lastSummary: null,
      remainingCount: projectId
        ? current.filter((i) => i.projectId === projectId).length
        : current.length,
      stoppedReason: 'busy',
      items: current,
    };
  }

  activeSet.add(scopeLockKey);
  const startEpoch = queue.epoch();
  const guard: MaterialQueueWriteGuard = {
    expectedEpoch: startEpoch,
    ...(isScopeStillActive ? { isScopeStillActive } : {}),
  };

  const syncedReceipts: MaterialReceiptItem[] = [];
  let lastSummary: MaterialReceiptSummary | null = null;
  let stoppedReason: FlushMaterialReceiptsQueueResult['stoppedReason'] = 'done';

  try {
    let items = await queue.load(scope);
    const matchingInitial = projectId
      ? items.filter((i) => i.projectId === projectId)
      : items;
    if (matchingInitial.length === 0) {
      return {
        syncedCount: 0,
        syncedReceipts: [],
        lastSummary: null,
        remainingCount: 0,
        stoppedReason: 'empty',
        items,
      };
    }

    const currentNow = now();
    const candidateIds = matchingInitial
      .filter((item) => {
        // Never send a draft that is actively leased for local editing, even on forced flush.
        if (queue.isEditing(item.id)) return false;
        // Include pending items whose idempotency replay window just expired so the claim step
        // transitions them cleanly to `failed` / `IDEMPOTENCY_EXPIRED` without sending any request.
        if (
          item.syncStatus === 'pending' &&
          item.retryable &&
          isMaterialQueueIdempotencyExpired(item, currentNow)
        ) {
          return true;
        }
        if (!forceRetry && !isQueuedMaterialReceiptAutoRetryEligible(item, currentNow)) return false;
        if (!forceRetry && item.nextRetryAt !== null && item.nextRetryAt > currentNow) return false;
        return true;
      })
      .map((item) => item.id);

    for (const itemId of candidateIds) {
      if (queue.epoch() !== startEpoch || (isScopeStillActive && !isScopeStillActive())) {
        stoppedReason = 'stale';
        break;
      }
      if (queue.isEditing(itemId)) {
        continue;
      }

      // Re-read the freshest item from storage right before sending so concurrently discarded or
      // edited items are respected and never overwritten.
      let claimedItem: QueuedMaterialReceiptItem | null = null;
      let syncingUpdatedAt = 0;
      const claimRes = await queue.update(
        scope,
        (curr) => {
          const target = curr.find((entry) => entry.id === itemId);
          if (!target || target.syncStatus === 'syncing' || queue.isEditing(itemId)) {
            return { items: curr, write: false };
          }
          if (projectId && target.projectId !== projectId) {
            return { items: curr, write: false };
          }
          const claimNow = now();
          // Refuse BOTH auto and forced replay once an `outcomeUnknown` key passes the 6-day
          // safe retention limit (server purges keys after 7 days, so replay could duplicate).
          if (isMaterialQueueIdempotencyExpired(target, claimNow)) {
            if (
              target.syncStatus === 'failed' &&
              !target.retryable &&
              target.lastErrorCode === 'IDEMPOTENCY_EXPIRED'
            ) {
              return { items: curr, write: false };
            }
            const expiredEntry: QueuedMaterialReceiptItem = {
              ...target,
              syncStatus: 'failed',
              retryable: false,
              nextRetryAt: null,
              lastErrorCode: 'IDEMPOTENCY_EXPIRED',
              lastErrorMessage: null,
              updatedAt: claimNow,
            };
            return {
              items: curr.map((entry) => (entry.id === itemId ? expiredEntry : entry)),
              write: true,
            };
          }
          if (!forceRetry) {
            if (!isQueuedMaterialReceiptAutoRetryEligible(target, claimNow)) {
              return { items: curr, write: false };
            }
            if (target.nextRetryAt !== null && target.nextRetryAt > claimNow) {
              return { items: curr, write: false };
            }
          }
          syncingUpdatedAt = claimNow;
          const updatedEntry: QueuedMaterialReceiptItem = {
            ...target,
            syncStatus: 'syncing',
            firstSentAt: target.firstSentAt ?? syncingUpdatedAt,
            updatedAt: syncingUpdatedAt,
          };
          claimedItem = updatedEntry;
          return {
            items: curr.map((entry) => (entry.id === itemId ? updatedEntry : entry)),
            write: true,
          };
        },
        guard,
      );
      items = claimRes.items;
      const item: QueuedMaterialReceiptItem | null = claimedItem;
      if (!claimRes.saved || !item) {
        continue;
      }

      try {
        try {
          const res = await client.projects.materialReceipts.create({
            projectId: item.projectId,
            budgetLineId: item.budgetLineId,
            siteLogId: item.siteLogId,
            receiptNumber: item.receiptNumber,
            materialName: item.materialName,
            unit: item.unit,
            quantity: item.quantity,
            unitCost: item.unitCost,
            currency: item.currency,
            supplierName: item.supplierName,
            supplierContact: item.supplierContact,
            deliveryDate: item.deliveryDate,
            status: item.status,
            notes: item.notes,
            idempotencyKey: item.idempotencyKey,
          });

          syncedReceipts.push(res.receipt);
          lastSummary = res.summary;
          const removedRes = await queue.remove(scope, item.id, guard, {
            idempotencyKey: item.idempotencyKey,
            updatedAt: syncingUpdatedAt,
          });
          if (removedRes.ok) {
            items = removedRes.items;
          }
        } catch (err) {
          const classified = classifyMaterialReceiptError(err, onKernelError);
          const isRetryInFlight = classified.code === 'RETRY';
          const isTransient =
            classified.kind === 'offline' ||
            classified.kind === 'generic' ||
            classified.kind === 'mfa' ||
            isRetryInFlight;
          const isAmbiguousOutcome =
            classified.kind === 'offline' || classified.kind === 'generic' || isRetryInFlight;
          const isDefinitiveRejection =
            classified.kind === 'boq-archived' ||
            classified.kind === 'validation' ||
            classified.kind === 'not-found' ||
            (classified.kind === 'conflict' && !isRetryInFlight);
          const isPermanent =
            isDefinitiveRejection || classified.kind === 'forbidden';

          // Preserve `outcomeUnknown` when a retry is refused before idempotency lookup
          // (`mfa`, `auth`, `forbidden`, `module-disabled`) or still in-flight (`RETRY`).
          const nextOutcomeUnknown = isAmbiguousOutcome
            ? true
            : isDefinitiveRejection
              ? false
              : item.outcomeUnknown;

          const nextAttempts = item.attempts + 1;
          // Exempt pure connectivity loss (`offline`) from the 5-attempt server-error cap via a
          // dedicated `serverAttempts` counter so weak-signal drops never consume server retries.
          const isConnectivityLoss = classified.kind === 'offline';
          const nextServerAttempts = isConnectivityLoss
            ? item.serverAttempts
            : item.serverAttempts + 1;
          const canAutoRetry =
            isConnectivityLoss || (isTransient && nextServerAttempts < MAX_MATERIAL_SYNC_ATTEMPTS);
          const nextRetryAt = canAutoRetry ? now() + computeMaterialSyncBackoffMs(nextAttempts) : null;

          const updated = await queue.update(
            scope,
            (curr) => {
              const next = curr.map((entry) =>
                entry.id === item.id &&
                entry.idempotencyKey === item.idempotencyKey &&
                entry.updatedAt === syncingUpdatedAt
                  ? {
                      ...entry,
                      syncStatus: (canAutoRetry ? 'pending' : 'failed') as OfflineMaterialQueueStatus,
                      attempts: nextAttempts,
                      serverAttempts: nextServerAttempts,
                      nextRetryAt,
                      retryable: !isPermanent && canAutoRetry,
                      outcomeUnknown: nextOutcomeUnknown,
                      lastErrorCode: classified.code,
                      lastErrorMessage: clipNullableText(classified.message, 240),
                      updatedAt: now(),
                    }
                  : entry,
              );
              return { items: next, write: true };
            },
            guard,
          );
          items = updated.items;

          if (classified.kind === 'auth') {
            stoppedReason = 'auth';
            break;
          }
          if (classified.kind === 'mfa') {
            stoppedReason = 'mfa';
            break;
          }
          if (classified.kind === 'module-disabled') {
            stoppedReason = 'module_off';
            break;
          }
          if (classified.kind === 'offline') {
            stoppedReason = 'offline';
            break;
          }
        }
      } finally {
        queueInFlightRegistry.get(queue)?.delete(item.id);
      }
    }

    const finalItems =
      queue.epoch() === startEpoch && (!isScopeStillActive || isScopeStillActive())
        ? await queue.load(scope)
        : items;
    const remainingCount = projectId
      ? finalItems.filter((i) => i.projectId === projectId).length
      : finalItems.length;

    return {
      syncedCount: syncedReceipts.length,
      syncedReceipts,
      lastSummary,
      remainingCount,
      stoppedReason,
      items: finalItems,
    };
  } finally {
    activeSet.delete(scopeLockKey);
  }
}

export function watchMaterialReceiptsQueuePendingCount(
  queue: Pick<TeamworkMaterialReceiptsQueue, 'countPendingByOrgSlug' | 'subscribe'>,
  scope: { serverUrl: string; orgSlug: string; userId: string },
  onChange: (count: number) => void,
): () => void {
  let cancelled = false;
  let seq = 0;

  const refresh = () => {
    seq += 1;
    const token = seq;
    void queue.countPendingByOrgSlug(scope).then((count) => {
      if (!cancelled && token === seq) {
        onChange(count);
      }
    });
  };

  refresh();
  const unsub = queue.subscribe(refresh);
  return () => {
    cancelled = true;
    unsub();
  };
}

export interface MaterialReceiptsSessionSource {
  state(): SessionState;
  boundUserId(): string | null;
  subscribe(listener: () => void): () => void;
}

/**
 * Registers a session lifecycle guard so signing out or switching server/org/user immediately wipes
 * the encrypted offline Material Receipts queue and in-memory idempotency store.
 */
export function bindMaterialReceiptsQueueSessionWipe(
  sessionSource: MaterialReceiptsSessionSource,
  queue: Pick<TeamworkMaterialReceiptsQueue, 'clear'>,
  onClear?: () => void,
): () => void {
  const initial = sessionSource.state();
  let prevServerUrl: string | null = initial.status === 'active' ? initial.serverUrl : null;
  let prevOrgSlug: string | null = initial.status === 'active' ? initial.orgSlug : null;
  let prevUserId: string | null = initial.status === 'active' ? sessionSource.boundUserId() : null;
  let lastStatus = initial.status;

  const triggerClear = () => {
    onClear?.();
    void queue.clear().catch(() => undefined);
  };

  return sessionSource.subscribe(() => {
    const nextState = sessionSource.state();
    if (nextState.status === 'signed-out') {
      prevServerUrl = null;
      prevOrgSlug = null;
      prevUserId = null;
      if (lastStatus !== 'signed-out') {
        triggerClear();
      }
      lastStatus = nextState.status;
      return;
    }

    if (nextState.status === 'active') {
      const nextServerUrl = nextState.serverUrl;
      const nextOrgSlug = nextState.orgSlug;
      const nextUserId = sessionSource.boundUserId();

      const serverChanged = prevServerUrl !== null && nextServerUrl !== prevServerUrl;
      const orgChanged =
        prevOrgSlug !== null && nextOrgSlug !== null && nextOrgSlug !== prevOrgSlug;
      const userChanged =
        prevUserId !== null && nextUserId !== null && nextUserId !== prevUserId;

      if (serverChanged || orgChanged || userChanged) {
        triggerClear();
        prevServerUrl = nextServerUrl;
        prevOrgSlug = nextOrgSlug;
        prevUserId = nextUserId;
      } else {
        if (nextServerUrl) prevServerUrl = nextServerUrl;
        if (nextOrgSlug !== null) prevOrgSlug = nextOrgSlug;
        if (nextUserId !== null) prevUserId = nextUserId;
      }
    }
    lastStatus = nextState.status;
  });
}

// ---------------------------------------------------------------------------
// Strongly-Typed RPC Wrappers for all 9 projects.materialReceipts.* endpoints
// ---------------------------------------------------------------------------

export async function listProjectMaterialReceiptsOnServer(params: {
  client: MaterialsClient;
  projectId: string;
  status?: MaterialReceiptStatus | undefined;
  budgetLineId?: string | undefined;
  search?: string | undefined;
  limit?: number | undefined;
  cursor?: MaterialReceiptListCursor | undefined;
  isOffline?: boolean | undefined;
  onKernelError?: ((error: unknown) => void) | undefined;
}): Promise<MaterialsActionOutcome<MaterialReceiptListApiResult>> {
  if (params.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  try {
    const trimmedSearch = params.search?.trim();
    const res = await params.client.projects.materialReceipts.list({
      projectId: params.projectId,
      ...(params.status ? { status: params.status } : {}),
      ...(params.budgetLineId ? { budgetLineId: params.budgetLineId } : {}),
      ...(trimmedSearch ? { search: trimmedSearch.slice(0, MATERIAL_RECEIPT_SEARCH_MAX) } : {}),
      limit: params.limit ?? MATERIAL_RECEIPT_DEFAULT_LIMIT,
      ...(params.cursor ? { cursor: params.cursor } : {}),
    });
    return { ok: true, value: res };
  } catch (err) {
    return { ok: false, ...classifyMaterialReceiptError(err, params.onKernelError) };
  }
}

export async function getProjectMaterialReceiptOnServer(params: {
  client: MaterialsClient;
  projectId: string;
  receiptId: string;
  isOffline?: boolean | undefined;
  onKernelError?: ((error: unknown) => void) | undefined;
}): Promise<MaterialsActionOutcome<MaterialReceiptDetailApiResult>> {
  if (params.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  try {
    const res = await params.client.projects.materialReceipts.get({
      projectId: params.projectId,
      receiptId: params.receiptId,
    });
    return { ok: true, value: res };
  } catch (err) {
    return { ok: false, ...classifyMaterialReceiptError(err, params.onKernelError) };
  }
}

export async function getProjectMaterialReceiptSummaryOnServer(params: {
  client: MaterialsClient;
  projectId: string;
  isOffline?: boolean | undefined;
  onKernelError?: ((error: unknown) => void) | undefined;
}): Promise<MaterialsActionOutcome<MaterialReceiptSummaryApiResult>> {
  if (params.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  try {
    const res = await params.client.projects.materialReceipts.summary({
      projectId: params.projectId,
    });
    return { ok: true, value: res };
  } catch (err) {
    return { ok: false, ...classifyMaterialReceiptError(err, params.onKernelError) };
  }
}

export async function createProjectMaterialReceiptOnServer(params: {
  client: MaterialsClient;
  crypto: RandomBytesPort;
  projectId: string;
  budgetLineId?: string | null | undefined;
  siteLogId?: string | null | undefined;
  receiptNumber?: string | undefined;
  materialName: string;
  unit: string;
  quantity: string;
  unitCost: string;
  currency?: MaterialReceiptCurrency | undefined;
  supplierName?: string | undefined;
  supplierContact?: string | undefined;
  deliveryDate: string;
  status: MaterialReceiptEditableStatus;
  notes?: string | undefined;
  idempotencyKey?: string | undefined;
  isOffline?: boolean | undefined;
  onKernelError?: ((error: unknown) => void) | undefined;
}): Promise<MaterialsActionOutcome<MaterialReceiptMutateApiResult>> {
  if (params.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  try {
    const res = await params.client.projects.materialReceipts.create({
      projectId: params.projectId,
      budgetLineId: params.budgetLineId ?? null,
      siteLogId: params.siteLogId ?? null,
      receiptNumber: (params.receiptNumber ?? '').trim(),
      materialName: params.materialName.trim(),
      unit: params.unit.trim(),
      quantity: params.quantity,
      unitCost: params.unitCost,
      ...(params.currency ? { currency: params.currency } : {}),
      supplierName: (params.supplierName ?? '').trim(),
      supplierContact: (params.supplierContact ?? '').trim(),
      deliveryDate: params.deliveryDate.trim(),
      status: params.status,
      notes: (params.notes ?? '').trim(),
      idempotencyKey: params.idempotencyKey ?? createIdempotencyKey(params.crypto),
    });
    return { ok: true, value: res };
  } catch (err) {
    return { ok: false, ...classifyMaterialReceiptError(err, params.onKernelError) };
  }
}

export async function updateProjectMaterialReceiptOnServer(params: {
  client: MaterialsClient;
  crypto: RandomBytesPort;
  projectId: string;
  receiptId: string;
  expectedUpdatedAt: string;
  budgetLineId?: string | null | undefined;
  siteLogId?: string | null | undefined;
  receiptNumber?: string | undefined;
  materialName?: string | undefined;
  unit?: string | undefined;
  quantity?: string | undefined;
  unitCost?: string | undefined;
  supplierName?: string | undefined;
  supplierContact?: string | undefined;
  deliveryDate?: string | undefined;
  status?: MaterialReceiptEditableStatus | undefined;
  notes?: string | undefined;
  idempotencyKey?: string | undefined;
  isOffline?: boolean | undefined;
  onKernelError?: ((error: unknown) => void) | undefined;
}): Promise<MaterialsActionOutcome<MaterialReceiptMutateApiResult>> {
  if (params.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  try {
    const res = await params.client.projects.materialReceipts.update({
      projectId: params.projectId,
      receiptId: params.receiptId,
      expectedUpdatedAt: params.expectedUpdatedAt,
      ...(params.budgetLineId !== undefined ? { budgetLineId: params.budgetLineId } : {}),
      ...(params.siteLogId !== undefined ? { siteLogId: params.siteLogId } : {}),
      ...(params.receiptNumber !== undefined ? { receiptNumber: params.receiptNumber.trim() } : {}),
      ...(params.materialName !== undefined ? { materialName: params.materialName.trim() } : {}),
      ...(params.unit !== undefined ? { unit: params.unit.trim() } : {}),
      ...(params.quantity !== undefined ? { quantity: params.quantity } : {}),
      ...(params.unitCost !== undefined ? { unitCost: params.unitCost } : {}),
      ...(params.supplierName !== undefined ? { supplierName: params.supplierName.trim() } : {}),
      ...(params.supplierContact !== undefined
        ? { supplierContact: params.supplierContact.trim() }
        : {}),
      ...(params.deliveryDate !== undefined ? { deliveryDate: params.deliveryDate.trim() } : {}),
      ...(params.status !== undefined ? { status: params.status } : {}),
      ...(params.notes !== undefined ? { notes: params.notes.trim() } : {}),
      idempotencyKey: params.idempotencyKey ?? createIdempotencyKey(params.crypto),
    });
    return { ok: true, value: res };
  } catch (err) {
    return { ok: false, ...classifyMaterialReceiptError(err, params.onKernelError) };
  }
}

export async function decideProjectMaterialReceiptOnServer(params: {
  client: MaterialsClient;
  crypto: RandomBytesPort;
  projectId: string;
  receiptId: string;
  expectedUpdatedAt: string;
  decision: MaterialReceiptDecision;
  recordExpense: boolean;
  billable: boolean;
  incurredOn?: string | undefined;
  notes?: string | undefined;
  idempotencyKey?: string | undefined;
  isOffline?: boolean | undefined;
  onKernelError?: ((error: unknown) => void) | undefined;
}): Promise<MaterialsActionOutcome<MaterialReceiptDecideApiResult>> {
  if (params.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  try {
    const res = await params.client.projects.materialReceipts.decide({
      projectId: params.projectId,
      receiptId: params.receiptId,
      expectedUpdatedAt: params.expectedUpdatedAt,
      decision: params.decision,
      recordExpense: params.decision === 'approve' ? params.recordExpense : false,
      billable: params.decision === 'approve' && params.recordExpense ? params.billable : false,
      ...(params.decision === 'approve' && params.recordExpense && params.incurredOn
        ? { incurredOn: params.incurredOn }
        : {}),
      ...(params.notes !== undefined ? { notes: params.notes.trim() } : {}),
      idempotencyKey: params.idempotencyKey ?? createIdempotencyKey(params.crypto),
    });
    return { ok: true, value: res };
  } catch (err) {
    return { ok: false, ...classifyMaterialReceiptError(err, params.onKernelError) };
  }
}

export async function deleteProjectMaterialReceiptOnServer(params: {
  client: MaterialsClient;
  crypto: RandomBytesPort;
  projectId: string;
  receiptId: string;
  expectedUpdatedAt: string;
  idempotencyKey?: string | undefined;
  isOffline?: boolean | undefined;
  onKernelError?: ((error: unknown) => void) | undefined;
}): Promise<MaterialsActionOutcome<MaterialReceiptDeleteApiResult>> {
  if (params.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  try {
    const res = await params.client.projects.materialReceipts.delete({
      projectId: params.projectId,
      receiptId: params.receiptId,
      expectedUpdatedAt: params.expectedUpdatedAt,
      idempotencyKey: params.idempotencyKey ?? createIdempotencyKey(params.crypto),
    });
    return { ok: true, value: res };
  } catch (err) {
    return { ok: false, ...classifyMaterialReceiptError(err, params.onKernelError) };
  }
}

export async function runProjectMaterialReceiptsAdvisorOnServer(params: {
  client: MaterialsClient;
  projectId: string;
  receiptId?: string | undefined;
  budgetLineId?: string | undefined;
  locale: Locale;
  isOffline?: boolean | undefined;
  onKernelError?: ((error: unknown) => void) | undefined;
}): Promise<MaterialsActionOutcome<MaterialReceiptAdvisorApiResult>> {
  if (params.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  try {
    const res = await params.client.projects.materialReceipts.advisor({
      projectId: params.projectId,
      ...(params.receiptId ? { receiptId: params.receiptId } : {}),
      ...(params.budgetLineId ? { budgetLineId: params.budgetLineId } : {}),
      locale: params.locale,
    });
    return { ok: true, value: res };
  } catch (err) {
    return { ok: false, ...classifyMaterialReceiptError(err, params.onKernelError) };
  }
}

export async function applyProjectMaterialReceiptProposalOnServer(params: {
  client: MaterialsClient;
  crypto: RandomBytesPort;
  projectId: string;
  proposal: MaterialReceiptAdvisorProposal;
  idempotencyKey?: string | undefined;
  isOffline?: boolean | undefined;
  onKernelError?: ((error: unknown) => void) | undefined;
}): Promise<MaterialsActionOutcome<MaterialReceiptApplyProposalApiResult>> {
  if (params.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  try {
    const res = await params.client.projects.materialReceipts.applyProposal({
      projectId: params.projectId,
      receiptId: params.proposal.receiptId,
      budgetLineId: params.proposal.budgetLineId,
      kind: params.proposal.kind,
      title: params.proposal.title,
      description: params.proposal.description,
      priority: params.proposal.priority,
      flagCodes: params.proposal.flagCodes,
      idempotencyKey: params.idempotencyKey ?? createIdempotencyKey(params.crypto),
    });
    return { ok: true, value: res };
  } catch (err) {
    return { ok: false, ...classifyMaterialReceiptError(err, params.onKernelError) };
  }
}

export async function loadMaterialBoqLinesOnServer(params: {
  client: MaterialsClient;
  projectId: string;
}): Promise<{ lines: MaterialReceiptBoqPickerLine[]; projectCurrency: string | null }> {
  if (!params.client.projects.budgetLines?.list) {
    return { lines: [], projectCurrency: null };
  }
  try {
    const res = await params.client.projects.budgetLines.list({
      projectId: params.projectId,
      includeArchived: true,
    });
    return {
      projectCurrency: res.projectCurrency ?? null,
      lines: res.lines.map((line) => ({
        id: line.id,
        code: line.code,
        name: line.name,
        status: line.status,
        revisedAmount: line.revisedAmount,
        currency: line.currency,
      })),
    };
  } catch {
    return { lines: [], projectCurrency: null };
  }
}

export async function loadMaterialSiteLogsOnServer(params: {
  client: MaterialsClient;
  projectId: string;
  fromDate?: string | undefined;
  toDate?: string | undefined;
}): Promise<MaterialReceiptSiteLogPickerItem[]> {
  if (!params.client.projects.siteLogs?.list) return [];
  try {
    const res = await params.client.projects.siteLogs.list({
      projectId: params.projectId,
      ...(params.fromDate ? { fromDate: params.fromDate } : {}),
      ...(params.toDate ? { toDate: params.toDate } : {}),
      limit: MATERIAL_RECEIPT_SITE_LOG_LIMIT,
    });
    return res.items.map((log) => ({
      id: log.id,
      logDate: log.logDate,
      title: log.title,
      photoCount: log.photos?.length ?? 0,
    }));
  } catch {
    return [];
  }
}
