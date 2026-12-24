// SPDX-License-Identifier: AGPL-3.0-only
// Pure domain model, exact scaled-BigInt decimal-string financial math (zero JS floats on money),
// optimistic-concurrency snapshot pinning, permission/RBAC helpers, staleness fencing,
// single-flight action lock, scoped idempotency store, and strongly-typed LudyClient RPC helpers
// for Mobile Subcontractor Work Packages, Progress Acceptance Certificates & Click-Only @Vy Advisor
// (Wave 41A Slice 1, issue #12505).

import {
  isMfaRequired,
  isOrgAccessRevoked,
  isStepUpRequired,
  isUnauthenticated,
  type LudyClient,
} from '@ludy/client';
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

export type SubcontractListApiResult = Awaited<
  ReturnType<LudyClient['projects']['subcontracts']['list']>
>;
export type SubcontractDetailApiResult = Awaited<
  ReturnType<LudyClient['projects']['subcontracts']['get']>
>;
export type SubcontractSummaryApiResult = Awaited<
  ReturnType<LudyClient['projects']['subcontracts']['summary']>
>;
export type SubcontractMutateApiResult = Awaited<
  ReturnType<LudyClient['projects']['subcontracts']['create']>
>;
export type SubcontractDeleteApiResult = Awaited<
  ReturnType<LudyClient['projects']['subcontracts']['delete']>
>;
export type SubcontractCertMutateApiResult = Awaited<
  ReturnType<LudyClient['projects']['subcontracts']['createCert']>
>;
export type SubcontractCertDecideApiResult = Awaited<
  ReturnType<LudyClient['projects']['subcontracts']['decideCert']>
>;
export type SubcontractCertDeleteApiResult = Awaited<
  ReturnType<LudyClient['projects']['subcontracts']['deleteCert']>
>;
export type SubcontractAdvisorApiResult = Awaited<
  ReturnType<LudyClient['projects']['subcontracts']['advisor']>
>;
export type SubcontractApplyProposalApiResult = Awaited<
  ReturnType<LudyClient['projects']['subcontracts']['applyProposal']>
>;

export type SubcontractItem = SubcontractListApiResult['items'][number];
export type SubcontractSummary = SubcontractListApiResult['summary'];
export type SubcontractListCursor = NonNullable<SubcontractListApiResult['nextCursor']>;
export type SubcontractCertItem = SubcontractDetailApiResult['certs'][number];
export type SubcontractBudgetLineBrief = NonNullable<SubcontractDetailApiResult['budgetLine']>;
export type SubcontractStatus = SubcontractItem['status'];
export type SubcontractCurrency = SubcontractItem['currency'];
export type SubcontractCertStatus = SubcontractCertItem['status'];
export type SubcontractCertEditableStatus = 'draft' | 'submitted';
export type SubcontractCertDecision = 'approve' | 'reject';
export type SubcontractStatusFilter = 'all' | SubcontractStatus;

export type SubcontractAdvisorAiState = SubcontractAdvisorApiResult['aiState'];
export type SubcontractAdvisorFinding = SubcontractAdvisorApiResult['findings'][number];
export type SubcontractAdvisorProposal = SubcontractAdvisorApiResult['proposals'][number];
export type SubcontractAdvisorSeverity = SubcontractAdvisorFinding['severity'];
export type SubcontractAdvisorPriority = SubcontractAdvisorProposal['priority'];
export type SubcontractAdvisorProposalKind = SubcontractAdvisorProposal['kind'];
export type SubcontractAdvisorFlagCode = SubcontractAdvisorFinding['flagCode'];

export interface SubcontractBoqPickerLine {
  id: string;
  code: string;
  name: string;
  status: string;
  revisedAmount: string;
  currency: string;
}

export interface SubcontractSiteLogPickerItem {
  id: string;
  logDate: string;
  title: string;
  photoCount: number;
}

export interface SubcontractsClient {
  projects: {
    subcontracts: Pick<
      LudyClient['projects']['subcontracts'],
      | 'list'
      | 'get'
      | 'summary'
      | 'create'
      | 'update'
      | 'delete'
      | 'createCert'
      | 'updateCert'
      | 'decideCert'
      | 'deleteCert'
      | 'advisor'
      | 'applyProposal'
    >;
    budgetLines?: Pick<LudyClient['projects']['budgetLines'], 'list'> | undefined;
    siteLogs?: Pick<LudyClient['projects']['siteLogs'], 'list'> | undefined;
  };
}

export const SUBCONTRACT_STATUSES: readonly SubcontractStatus[] = [
  'draft',
  'active',
  'completed',
  'terminated',
];
export const SUBCONTRACT_STATUS_FILTERS: readonly SubcontractStatusFilter[] = [
  'all',
  ...SUBCONTRACT_STATUSES,
];
export const SUBCONTRACT_CERT_EDITABLE_STATUSES: readonly SubcontractCertEditableStatus[] = [
  'draft',
  'submitted',
];
export const SUBCONTRACT_DEFAULT_LIMIT = 50;
export const SUBCONTRACT_SITE_LOG_LIMIT = 50;
export const SUBCONTRACT_CODE_MAX = 32;
export const SUBCONTRACT_VENDOR_NAME_MAX = 200;
export const SUBCONTRACT_VENDOR_CONTACT_MAX = 300;
export const SUBCONTRACT_TITLE_MAX = 200;
export const SUBCONTRACT_SCOPE_SUMMARY_MAX = 4000;
export const SUBCONTRACT_WORK_SUMMARY_MAX = 4000;
export const SUBCONTRACT_INSPECTION_NOTES_MAX = 4000;

const SUBCONTRACT_CODE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
const YMD_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const AMOUNT_MAX_SCALED_4 = 999_999_999_999_999_900n; // 99999999999999.99 * 10^4
const RETENTION_PCT_MAX_SCALED_2 = 5000n; // 50.00 * 10^2
const VND_DOT_GROUPED_RE = /^[1-9]\d{0,2}(?:\.\d{3})+$/;
const VND_COMMA_GROUPED_RE = /^[1-9]\d{0,2}(?:,\d{3})+$/;

export type SubcontractsErrorKind =
  | TeamworkErrorKind
  | 'stale'
  | 'over-contract'
  | 'boq-archived'
  | 'validation';

export type SubcontractsActionOutcome<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      kind: SubcontractsErrorKind;
      code: string | null;
      message: string | null;
    };

export const sharedSubcontractsIdempotencyStore: ScopedFieldOpsIdempotencyStore =
  createScopedFieldOpsIdempotencyStore();

export function shouldRetainSubcontractIdempotencyKeyAfterError(
  kind: SubcontractsErrorKind,
  code?: string | null,
): boolean {
  if (code === 'IDEMPOTENCY_MISMATCH') return false;
  return kind === 'offline' || kind === 'generic' || kind === 'mfa';
}

// ---------------------------------------------------------------------------
// Exact Scaled-BigInt Decimal Financial Math (ZERO JS float arithmetic)
// ---------------------------------------------------------------------------

export function subcontractCurrencyScale(currency: SubcontractCurrency): 0 | 2 {
  return currency === 'VND' ? 0 : 2;
}

export function resolveSubcontractProjectCurrency(
  projectCurrency: string | null | undefined,
): SubcontractCurrency | null {
  if (projectCurrency === 'USD') return 'USD';
  if (projectCurrency === 'VND' || projectCurrency === null || projectCurrency === undefined) {
    return 'VND';
  }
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

function roundScaled4ToCurrencyScaled2(
  scaled4: bigint,
  currency: SubcontractCurrency,
): bigint {
  if (currency === 'VND') {
    const whole = divRoundHalfUp(scaled4, 10_000n);
    return whole * 100n;
  }
  return divRoundHalfUp(scaled4, 100n);
}

/**
 * Normalizes localized user money input (e.g. VI "5.000.000", EN "5,000,000", USD "1,250.50",
 * "1.250,50", or plain canonical "5000000" / "0") into a canonical dot-decimal string.
 */
function normalizeLocalizedMoneyInput(
  raw: string,
  currency: SubcontractCurrency,
  locale: Locale,
): string | null {
  const compact = raw.trim().replace(/\s+/g, '');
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
export function parseSubcontractMoneyToScaled2(
  raw: string,
  options: {
    allowZero: boolean;
    currency: SubcontractCurrency;
    locale?: Locale | undefined;
  },
): bigint | null {
  const canonical = normalizeLocalizedMoneyInput(raw, options.currency, options.locale ?? 'vi');
  if (!canonical) return null;
  const scaled4 = parseDecimalToScaledBigInt(canonical, 4);
  if (scaled4 === null || scaled4 < 0n) return null;
  const rounded2 = roundScaled4ToCurrencyScaled2(scaled4, options.currency);
  if (rounded2 * 100n > AMOUNT_MAX_SCALED_4) return null;
  if (options.allowZero ? rounded2 < 0n : rounded2 <= 0n) return null;
  return rounded2;
}

export function normalizeSubcontractMoneyInput(
  raw: string,
  options: {
    allowZero: boolean;
    currency: SubcontractCurrency;
    locale?: Locale | undefined;
  },
): string | null {
  const scaled2 = parseSubcontractMoneyToScaled2(raw, options);
  if (scaled2 === null) return null;
  return formatScaledBigInt2dp(scaled2);
}

export function parseSubcontractRetentionPercentToScaled2(raw: string): bigint | null {
  const trimmed = raw.trim().replace(',', '.');
  if (!/^\d{1,2}(?:\.\d{1,2})?$/.test(trimmed)) return null;
  const scaled2 = parseDecimalToScaledBigInt(trimmed, 2);
  if (scaled2 === null || scaled2 < 0n || scaled2 > RETENTION_PCT_MAX_SCALED_2) {
    return null;
  }
  return scaled2;
}

export function normalizeSubcontractRetentionPercent(raw: string): string | null {
  const scaled2 = parseSubcontractRetentionPercentToScaled2(raw);
  if (scaled2 === null) return null;
  return formatScaledBigInt2dp(scaled2);
}

export function toSubcontractInputAmountString(
  value: string,
  currency: SubcontractCurrency,
): string {
  const scaled4 = parseDecimalToScaledBigInt(value, 4);
  if (scaled4 === null) return value;
  const scaled2 = roundScaled4ToCurrencyScaled2(scaled4, currency);
  if (currency === 'VND') {
    return (scaled2 / 100n).toString();
  }
  return formatScaledBigInt2dp(scaled2);
}

export type SubcontractCertPreviewError =
  | 'invalidClaimed'
  | 'invalidCertified'
  | 'certifiedExceedsClaimed'
  | 'invalidRetention'
  | 'retentionExceedsCertified';

export type SubcontractCertPreviewResult =
  | {
      ok: true;
      claimedAmount: string;
      certifiedAmount: string;
      retentionHeld: string;
      netPayable: string;
      isZeroNetPayable: boolean;
      isManualRetention: boolean;
    }
  | {
      ok: false;
      reason: SubcontractCertPreviewError;
    };

/**
 * Mirrors server `computeSubcontractCertAmounts` using pure scaled-BigInt arithmetic.
 * Distinguishes blank `explicitRetentionHeld` (auto-calculated from `retentionPercent`)
 * from explicit `'0'` override (`retentionHeld: '0.00'`, `isManualRetention: true`).
 */
export function computeSubcontractCertPreview(params: {
  claimedAmount: string;
  certifiedAmount?: string | undefined;
  retentionPercent: string;
  explicitRetentionHeld?: string | undefined;
  currency: SubcontractCurrency;
  locale?: Locale | undefined;
  allowZeroCertified?: boolean | undefined;
}): SubcontractCertPreviewResult {
  const locale = params.locale ?? 'vi';
  const claimed2 = parseSubcontractMoneyToScaled2(params.claimedAmount, {
    allowZero: false,
    currency: params.currency,
    locale,
  });
  if (claimed2 === null) {
    return { ok: false, reason: 'invalidClaimed' };
  }

  const certifiedRaw = (params.certifiedAmount ?? '').trim();
  const certified2 =
    certifiedRaw === ''
      ? claimed2
      : parseSubcontractMoneyToScaled2(certifiedRaw, {
          allowZero: params.allowZeroCertified ?? true,
          currency: params.currency,
          locale,
        });
  if (certified2 === null) {
    return { ok: false, reason: 'invalidCertified' };
  }
  if (certified2 > claimed2) {
    return { ok: false, reason: 'certifiedExceedsClaimed' };
  }

  const explicitRetRaw = (params.explicitRetentionHeld ?? '').trim();
  let retention2: bigint;
  let isManualRetention = false;

  if (explicitRetRaw !== '') {
    const parsedRet2 = parseSubcontractMoneyToScaled2(explicitRetRaw, {
      allowZero: true,
      currency: params.currency,
      locale,
    });
    if (parsedRet2 === null) {
      return { ok: false, reason: 'invalidRetention' };
    }
    retention2 = parsedRet2;
    isManualRetention = true;
  } else {
    const pct2 = parseSubcontractRetentionPercentToScaled2(params.retentionPercent);
    if (pct2 === null) {
      return { ok: false, reason: 'invalidRetention' };
    }
    // certified2 is amount * 100; pct2 is percent * 100.
    // Exact retention in scaled-2 units = (certified2 * pct2) / 10_000.
    if (params.currency === 'VND') {
      // Whole VND units: (certifiedWhole * pct2) / 10_000 rounded half-up, then * 100 for 2dp string.
      const certifiedWhole = certified2 / 100n;
      const retentionWhole = divRoundHalfUp(certifiedWhole * pct2, 10_000n);
      retention2 = retentionWhole * 100n;
    } else {
      retention2 = divRoundHalfUp(certified2 * pct2, 10_000n);
    }
  }

  if (retention2 > certified2) {
    return { ok: false, reason: 'retentionExceedsCertified' };
  }

  const netPayable2 = certified2 - retention2;
  return {
    ok: true,
    claimedAmount: formatScaledBigInt2dp(claimed2),
    certifiedAmount: formatScaledBigInt2dp(certified2),
    retentionHeld: formatScaledBigInt2dp(retention2),
    netPayable: formatScaledBigInt2dp(netPayable2),
    isZeroNetPayable: netPayable2 <= 0n,
    isManualRetention,
  };
}

export interface SubcontractOverContractProjection {
  previousCumulative: string;
  projectedCumulative: string;
  contractAmount: string;
  overAmount: string;
  remainingAfterApproval: string;
  projectedPercent: string;
  isOverContract: boolean;
}

export function computeOverContractProjection(params: {
  contractAmount: string;
  cumulativeCertified: string;
  certCertifiedAmount: string;
  currency: SubcontractCurrency;
}): SubcontractOverContractProjection {
  const contract2 = roundScaled4ToCurrencyScaled2(
    parseDecimalToScaledBigInt(params.contractAmount, 4) ?? 0n,
    params.currency,
  );
  const prev2 = roundScaled4ToCurrencyScaled2(
    parseDecimalToScaledBigInt(params.cumulativeCertified, 4) ?? 0n,
    params.currency,
  );
  const cert2 = roundScaled4ToCurrencyScaled2(
    parseDecimalToScaledBigInt(params.certCertifiedAmount, 4) ?? 0n,
    params.currency,
  );
  const projected2 = prev2 + cert2;
  const isOverContract = projected2 > contract2;
  const over2 = isOverContract ? projected2 - contract2 : 0n;
  const remaining2 = contract2 - projected2;
  const pct2 = contract2 > 0n ? divRoundHalfUp(projected2 * 10_000n, contract2) : 0n;

  return {
    previousCumulative: formatScaledBigInt2dp(prev2),
    projectedCumulative: formatScaledBigInt2dp(projected2),
    contractAmount: formatScaledBigInt2dp(contract2),
    overAmount: formatScaledBigInt2dp(over2),
    remainingAfterApproval: formatScaledBigInt2dp(remaining2),
    projectedPercent: formatScaledBigInt2dp(pct2),
    isOverContract,
  };
}

export function computeSubcontractProgressBarPct(certifiedPercent: string): number {
  const scaled2 = parseDecimalToScaledBigInt(certifiedPercent, 2);
  if (scaled2 === null || scaled2 <= 0n) return 0;
  if (scaled2 >= 10_000n) return 100;
  const roundedWhole = divRoundHalfUp(scaled2, 100n);
  const intPct = parseInt(roundedWhole.toString(), 10);
  if (Number.isNaN(intPct) || intPct <= 0) return 0;
  return intPct >= 100 ? 100 : intPct;
}

export function isSubcontractRemainingNegative(remainingBalance: string): boolean {
  const scaled = parseDecimalToScaledBigInt(remainingBalance, 4);
  return scaled !== null && scaled < 0n;
}

export interface SubcontractBoqVarianceInfo {
  code: string;
  isArchived: boolean;
  isOverBoq: boolean;
  deltaAmount: string;
  currency: SubcontractCurrency;
}

/**
 * Pure BigInt variance check comparing linked BOQ revised cap against package contract value.
 */
export function computeSubcontractBoqVariance(
  subcontract: Pick<SubcontractItem, 'contractAmount' | 'currency'>,
  budgetLine: SubcontractBudgetLineBrief | null | undefined,
): SubcontractBoqVarianceInfo | null {
  if (!budgetLine) return null;
  const revised2 = roundScaled4ToCurrencyScaled2(
    parseDecimalToScaledBigInt(budgetLine.revisedAmount, 4) ?? 0n,
    subcontract.currency,
  );
  const contract2 = roundScaled4ToCurrencyScaled2(
    parseDecimalToScaledBigInt(subcontract.contractAmount, 4) ?? 0n,
    subcontract.currency,
  );
  const diff2 = revised2 - contract2;
  return {
    code: budgetLine.code,
    isArchived: budgetLine.status === 'archived',
    isOverBoq: diff2 < 0n,
    deltaAmount: formatScaledBigInt2dp(diff2 < 0n ? -diff2 : diff2),
    currency: subcontract.currency,
  };
}

// ---------------------------------------------------------------------------
// Input Validation Helpers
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

export function isValidSubcontractCode(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true;
  return trimmed.length <= SUBCONTRACT_CODE_MAX && SUBCONTRACT_CODE_RE.test(trimmed);
}

// ---------------------------------------------------------------------------
// Permissions & RBAC Guardrails
// ---------------------------------------------------------------------------

export function canAccessSubcontracts(canManage: boolean): boolean {
  return canManage === true;
}

export function canLoadMoreSubcontracts(params: {
  hasNextCursor: boolean;
  loadingMore: boolean;
  loadingList: boolean;
  refreshing: boolean;
  isOfflineOrReadOnly: boolean;
  allowed: boolean;
}): boolean {
  return (
    params.allowed &&
    params.hasNextCursor &&
    !params.loadingMore &&
    !params.loadingList &&
    !params.refreshing &&
    !params.isOfflineOrReadOnly
  );
}

export function canMutateSubcontracts(
  canManage: boolean,
  projectStatus: CachedProjectStatus | string,
): boolean {
  return canManage === true && projectStatus !== 'archived';
}

export function canCreateCertForSubcontract(
  subcontract: Pick<SubcontractItem, 'status'>,
  canMutate: boolean,
): boolean {
  return canMutate && (subcontract.status === 'active' || subcontract.status === 'completed');
}

export function canEditSubcontractCert(
  cert: Pick<SubcontractCertItem, 'status'>,
  canMutate: boolean,
): boolean {
  return canMutate && (cert.status === 'draft' || cert.status === 'submitted');
}

export function canApproveSubcontractCert(
  cert: Pick<SubcontractCertItem, 'status' | 'expenseId'>,
  subcontract: Pick<SubcontractItem, 'status'>,
  canMutate: boolean,
): boolean {
  return (
    canMutate &&
    (cert.status === 'draft' || cert.status === 'submitted') &&
    cert.expenseId === null &&
    (subcontract.status === 'active' || subcontract.status === 'completed')
  );
}

export function canRejectSubcontractCert(
  cert: Pick<SubcontractCertItem, 'status' | 'expenseId'>,
  canMutate: boolean,
): boolean {
  return (
    canMutate &&
    (cert.status === 'draft' || cert.status === 'submitted') &&
    cert.expenseId === null
  );
}

export function canDeleteSubcontractCert(
  cert: Pick<SubcontractCertItem, 'status' | 'expenseId'>,
  canMutate: boolean,
): boolean {
  return canMutate && cert.status !== 'approved' && cert.expenseId === null;
}

export function canDeleteSubcontractPackage(
  subcontract: Pick<SubcontractItem, 'approvedCertCount'>,
  canMutate: boolean,
): boolean {
  return canMutate && subcontract.approvedCertCount === 0;
}

export function isLinkedBudgetLineArchived(
  budgetLine: Pick<SubcontractBudgetLineBrief, 'status'> | null | undefined,
): boolean {
  return budgetLine?.status === 'archived';
}

// ---------------------------------------------------------------------------
// Decide Certificate Pinned Concurrency Snapshot State Machine
// Pins expectedUpdatedAt / expectedSubcontractUpdatedAt on open so background
// refetches NEVER overwrite user decision, recordExpense, allowOverContract, or tokens.
// ---------------------------------------------------------------------------

export interface DecideCertPinnedSnapshot {
  certId: string;
  versionKey: string;
  expectedUpdatedAt: string;
  expectedSubcontractUpdatedAt: string;
  decision: SubcontractCertDecision;
  certifiedAmount: string;
  retentionHeld: string;
  retentionTouched: boolean;
  recordExpense: boolean;
  allowOverContract: boolean;
  incurredOn: string;
  billable: boolean;
  inspectionNotes: string;
}

export function buildDecideCertVersionKey(
  cert: Pick<SubcontractCertItem, 'updatedAt'>,
  subcontract: Pick<SubcontractItem, 'updatedAt'>,
): string {
  return `${cert.updatedAt}|${subcontract.updatedAt}`;
}

export function createDecideCertSnapshot(params: {
  cert: SubcontractCertItem;
  subcontract: SubcontractItem;
  budgetLine: SubcontractBudgetLineBrief | null;
  canApprove: boolean;
  todayIso: string;
  locale?: Locale | undefined;
}): DecideCertPinnedSnapshot {
  const { cert, subcontract, budgetLine, canApprove, todayIso, locale = 'vi' } = params;
  const autoBaseline = computeSubcontractCertPreview({
    claimedAmount: cert.claimedAmount,
    certifiedAmount: cert.certifiedAmount,
    retentionPercent: subcontract.retentionPercent,
    currency: cert.currency,
    locale,
    allowZeroCertified: true,
  });
  const matchesAuto = autoBaseline.ok && autoBaseline.retentionHeld === cert.retentionHeld;
  const boqArchived = isLinkedBudgetLineArchived(budgetLine);

  return {
    certId: cert.id,
    versionKey: buildDecideCertVersionKey(cert, subcontract),
    expectedUpdatedAt: cert.updatedAt,
    expectedSubcontractUpdatedAt: subcontract.updatedAt,
    decision: canApprove ? 'approve' : 'reject',
    certifiedAmount: toSubcontractInputAmountString(cert.certifiedAmount, cert.currency),
    retentionHeld: matchesAuto ? '' : toSubcontractInputAmountString(cert.retentionHeld, cert.currency),
    retentionTouched: !matchesAuto,
    recordExpense: !boqArchived,
    allowOverContract: false,
    incurredOn: todayIso,
    billable: false,
    inspectionNotes: cert.inspectionNotes,
  };
}

/**
 * Determines whether the Decide Certificate modal should initialize or re-initialize from
 * incoming `cert` / `subcontract` props.
 * - Returns `false` on background refetches while the same certificate modal is open (`waitingReload === false`)
 *   so user edits, toggles, and pinned concurrency tokens are NEVER clobbered.
 * - Returns `true` when opening a certificate for the first time, OR after explicit "Reload latest"
 *   (`waitingReload === true`) once updated server timestamps arrive.
 */
export function shouldReinitDecideCertSnapshot(params: {
  open: boolean;
  currentSnapshot: DecideCertPinnedSnapshot | null;
  cert: SubcontractCertItem | null;
  subcontract: SubcontractItem | null;
  waitingReload: boolean;
}): 'none' | 'init' | 'close-already-decided' {
  const { open, currentSnapshot, cert, subcontract, waitingReload } = params;
  if (!open || !cert || !subcontract) return 'none';
  const nextVersionKey = buildDecideCertVersionKey(cert, subcontract);
  if (!currentSnapshot || currentSnapshot.certId !== cert.id) {
    return 'init';
  }
  if (waitingReload && nextVersionKey !== currentSnapshot.versionKey) {
    if (cert.status !== 'draft' && cert.status !== 'submitted') {
      return 'close-already-decided';
    }
    return 'init';
  }
  return 'none';
}

// ---------------------------------------------------------------------------
// Error Extraction, Staleness Detection & Classification
// ---------------------------------------------------------------------------

export function extractSubcontractErrorCode(err: unknown): string | null {
  if (!err || typeof err !== 'object') return null;
  const info = readErrorCodeAndStatus(err);
  if (info.code) return info.code;
  const e = err as { code?: unknown; data?: { code?: unknown } };
  if (typeof e.data?.code === 'string' && e.data.code) return e.data.code;
  if (typeof e.code === 'string' && e.code) return e.code;
  return null;
}

export function isSubcontractStaleError(err: unknown): boolean {
  const code = extractSubcontractErrorCode(err);
  return code === 'PROJECT_SUBCONTRACT_STALE' || code === 'PROJECT_SUBCONTRACT_CERT_STALE';
}

export function isSubcontractBudgetLineArchivedError(err: unknown): boolean {
  return extractSubcontractErrorCode(err) === 'PROJECT_BUDGET_LINE_ARCHIVED';
}

export function isSubcontractOverContractError(err: unknown): boolean {
  const code = extractSubcontractErrorCode(err);
  return (
    code === 'PROJECT_SUBCONTRACT_CERT_OVER_CONTRACT' ||
    code === 'PROJECT_SUBCONTRACT_OVER_CONTRACT'
  );
}

export function classifySubcontractError(
  err: unknown,
  onKernelError?: (error: unknown) => void,
): { kind: SubcontractsErrorKind; code: string | null; message: string | null } {
  const code = extractSubcontractErrorCode(err);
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
  if (isSubcontractStaleError(err)) {
    return { kind: 'stale', code, message };
  }
  if (isSubcontractOverContractError(err)) {
    return { kind: 'over-contract', code, message };
  }
  if (isSubcontractBudgetLineArchivedError(err)) {
    return { kind: 'boq-archived', code, message };
  }
  if (code === 'MODULE_DISABLED' || code === 'MODULE_NOT_ENABLED') {
    return { kind: 'module-disabled', code, message };
  }
  if (info.status === 403 || code === 'FORBIDDEN' || code === 'PROJECT_MANAGER_REQUIRED') {
    return { kind: 'forbidden', code, message };
  }
  if (
    info.status === 404 ||
    code === 'NOT_FOUND' ||
    code === 'PROJECT_NOT_FOUND' ||
    code === 'PROJECT_SUBCONTRACT_NOT_FOUND' ||
    code === 'PROJECT_SUBCONTRACT_CERT_NOT_FOUND'
  ) {
    return { kind: 'not-found', code, message };
  }
  if (
    info.status === 409 ||
    code === 'PROJECT_SUBCONTRACT_CODE_EXISTS' ||
    code === 'PROJECT_SUBCONTRACT_HAS_APPROVED_CERTS' ||
    code === 'PROJECT_SUBCONTRACT_CERT_ALREADY_APPROVED' ||
    code === 'PROJECT_SUBCONTRACT_CERT_NOT_EDITABLE' ||
    code === 'PROJECT_SUBCONTRACT_NOT_ACTIVE' ||
    code === 'PROJECT_SUBCONTRACT_CERT_LIMIT'
  ) {
    return { kind: 'conflict', code, message };
  }
  if (
    info.status === 400 ||
    info.status === 422 ||
    code === 'PROJECT_SUBCONTRACT_INVALID_AMOUNT' ||
    code === 'PROJECT_SUBCONTRACT_INVALID_RETENTION' ||
    code === 'PROJECT_SUBCONTRACT_INVALID_DATES' ||
    code === 'PROJECT_SUBCONTRACT_AMOUNT_BELOW_CERTIFIED'
  ) {
    return { kind: 'validation', code, message };
  }
  if (isLikelyNetworkError(err)) {
    return { kind: 'offline', code: code ?? 'NETWORK', message };
  }
  return { kind: 'generic', code, message };
}

// ---------------------------------------------------------------------------
// Staleness Fencing, Single-Flight Action Lock & Proposal Signatures
// ---------------------------------------------------------------------------

export interface SubcontractsRequestToken {
  scopeKey: string;
  projectId: string;
  seq: number;
}

export interface SubcontractsRequestFence {
  next(scopeKey: string, projectId: string): SubcontractsRequestToken;
  invalidate(): void;
  isCurrent(token: SubcontractsRequestToken): boolean;
}

export function createSubcontractsRequestFence(): SubcontractsRequestFence {
  let activeScope = '';
  let activeProjectId = '';
  let counter = 0;
  return {
    next(scopeKey: string, projectId: string): SubcontractsRequestToken {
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
    isCurrent(token: SubcontractsRequestToken): boolean {
      return (
        token.seq === counter &&
        token.scopeKey === activeScope &&
        token.projectId === activeProjectId
      );
    },
  };
}

export interface SubcontractsActionLock {
  isBusy(key: string): boolean;
  tryAcquire(key: string): boolean;
  release(key: string): void;
  lockedKeys(): ReadonlySet<string>;
}

export function createSubcontractsActionLock(): SubcontractsActionLock {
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

export function buildSubcontractProposalSignature(
  proposal: Pick<
    SubcontractAdvisorProposal,
    'kind' | 'subcontractId' | 'certificateId' | 'title' | 'description'
  >,
): string {
  const normTitle = proposal.title.trim().replace(/\s+/g, ' ').toLowerCase();
  const normDesc = proposal.description.trim().replace(/\s+/g, ' ').toLowerCase();
  return `${proposal.kind}:${proposal.subcontractId}:${proposal.certificateId ?? ''}:${normTitle}:${normDesc}`;
}

// ---------------------------------------------------------------------------
// Label & Tone Helpers
// ---------------------------------------------------------------------------

export function subcontractStatusLabelKey(status: SubcontractStatus): MessageKey {
  switch (status) {
    case 'active':
      return 'teamwork.subcontracts.status.active';
    case 'completed':
      return 'teamwork.subcontracts.status.completed';
    case 'terminated':
      return 'teamwork.subcontracts.status.terminated';
    default:
      return 'teamwork.subcontracts.status.draft';
  }
}

export function subcontractStatusTone(
  status: SubcontractStatus,
): 'info' | 'warn' | 'danger' | 'success' {
  if (status === 'completed') return 'success';
  if (status === 'terminated') return 'danger';
  if (status === 'draft') return 'warn';
  return 'info';
}

export function subcontractCertStatusLabelKey(status: SubcontractCertStatus): MessageKey {
  switch (status) {
    case 'submitted':
      return 'teamwork.subcontracts.certStatus.submitted';
    case 'approved':
      return 'teamwork.subcontracts.certStatus.approved';
    case 'rejected':
      return 'teamwork.subcontracts.certStatus.rejected';
    default:
      return 'teamwork.subcontracts.certStatus.draft';
  }
}

export function subcontractCertStatusTone(
  status: SubcontractCertStatus,
): 'info' | 'warn' | 'danger' | 'success' {
  if (status === 'approved') return 'success';
  if (status === 'rejected') return 'danger';
  if (status === 'submitted') return 'warn';
  return 'info';
}

export function subcontractAdvisorAiStateLabelKey(
  aiState: SubcontractAdvisorAiState,
): MessageKey | null {
  switch (aiState) {
    case 'off':
      return 'teamwork.subcontracts.vy.aiState.off';
    case 'paused':
      return 'teamwork.subcontracts.vy.aiState.paused';
    case 'budget':
      return 'teamwork.subcontracts.vy.aiState.budget';
    case 'forbidden':
      return 'teamwork.subcontracts.vy.aiState.forbidden';
    case 'busy':
      return 'teamwork.subcontracts.vy.aiState.busy';
    case 'refused':
      return 'teamwork.subcontracts.vy.aiState.refused';
    case 'unavailable':
      return 'teamwork.subcontracts.vy.aiState.unavailable';
    default:
      return null;
  }
}

export function subcontractAdvisorSeverityLabelKey(
  severity: SubcontractAdvisorSeverity,
): MessageKey {
  switch (severity) {
    case 'critical':
      return 'teamwork.subcontracts.vy.severity.critical';
    case 'warn':
      return 'teamwork.subcontracts.vy.severity.warn';
    default:
      return 'teamwork.subcontracts.vy.severity.info';
  }
}

export function subcontractAdvisorSeverityTone(
  severity: SubcontractAdvisorSeverity,
): 'danger' | 'warn' | 'info' {
  if (severity === 'critical') return 'danger';
  if (severity === 'warn') return 'warn';
  return 'info';
}

export function subcontractAdvisorPriorityLabelKey(
  priority: SubcontractAdvisorPriority,
): MessageKey {
  switch (priority) {
    case 'high':
      return 'teamwork.subcontracts.vy.priority.high';
    case 'medium':
      return 'teamwork.subcontracts.vy.priority.medium';
    default:
      return 'teamwork.subcontracts.vy.priority.low';
  }
}

export function subcontractAdvisorPriorityTone(
  priority: SubcontractAdvisorPriority,
): 'danger' | 'warn' | 'info' {
  if (priority === 'high') return 'danger';
  if (priority === 'medium') return 'warn';
  return 'info';
}

export function subcontractAdvisorProposalKindLabelKey(
  kind: SubcontractAdvisorProposalKind,
): MessageKey {
  return kind === 'create_verification_task'
    ? 'teamwork.subcontracts.vy.kind.create_verification_task'
    : 'teamwork.subcontracts.vy.kind.create_audit_checklist_task';
}

export function subcontractAdvisorFlagLabelKey(code: SubcontractAdvisorFlagCode): MessageKey {
  switch (code) {
    case 'NO_SUBCONTRACTS':
      return 'teamwork.subcontracts.vy.flag.NO_SUBCONTRACTS';
    case 'NO_PENDING_CERTS':
      return 'teamwork.subcontracts.vy.flag.NO_PENDING_CERTS';
    case 'MISSING_SITE_LOG':
      return 'teamwork.subcontracts.vy.flag.MISSING_SITE_LOG';
    case 'DRAFT_SITE_LOG':
      return 'teamwork.subcontracts.vy.flag.DRAFT_SITE_LOG';
    case 'SITE_LOG_NO_PHOTOS':
      return 'teamwork.subcontracts.vy.flag.SITE_LOG_NO_PHOTOS';
    case 'OVER_CONTRACT_CLAIM':
      return 'teamwork.subcontracts.vy.flag.OVER_CONTRACT_CLAIM';
    case 'NEAR_CONTRACT_CEILING':
      return 'teamwork.subcontracts.vy.flag.NEAR_CONTRACT_CEILING';
    case 'RETENTION_BELOW_CONTRACT':
      return 'teamwork.subcontracts.vy.flag.RETENTION_BELOW_CONTRACT';
    case 'BOQ_LINE_ARCHIVED':
      return 'teamwork.subcontracts.vy.flag.BOQ_LINE_ARCHIVED';
    case 'BOQ_UNALLOCATED':
      return 'teamwork.subcontracts.vy.flag.BOQ_UNALLOCATED';
    case 'BOQ_HEADROOM_EXCEEDED':
      return 'teamwork.subcontracts.vy.flag.BOQ_HEADROOM_EXCEEDED';
    case 'STALE_SUBMITTED_CERT':
      return 'teamwork.subcontracts.vy.flag.STALE_SUBMITTED_CERT';
    default:
      return 'teamwork.subcontracts.vy.flag.INCOMPLETE_CERT_PERIOD';
  }
}

export function subcontractAdvisorFlagTone(
  code: SubcontractAdvisorFlagCode,
): 'danger' | 'warn' | 'info' {
  if (
    code === 'OVER_CONTRACT_CLAIM' ||
    code === 'BOQ_LINE_ARCHIVED' ||
    code === 'BOQ_HEADROOM_EXCEEDED'
  ) {
    return 'danger';
  }
  if (
    code === 'MISSING_SITE_LOG' ||
    code === 'DRAFT_SITE_LOG' ||
    code === 'SITE_LOG_NO_PHOTOS' ||
    code === 'NEAR_CONTRACT_CEILING' ||
    code === 'RETENTION_BELOW_CONTRACT' ||
    code === 'BOQ_UNALLOCATED' ||
    code === 'STALE_SUBMITTED_CERT' ||
    code === 'INCOMPLETE_CERT_PERIOD'
  ) {
    return 'warn';
  }
  return 'info';
}

// ---------------------------------------------------------------------------
// Strongly-Typed RPC Wrappers for all 12 projects.subcontracts.* endpoints
// ---------------------------------------------------------------------------

export async function listProjectSubcontractsOnServer(params: {
  client: SubcontractsClient;
  projectId: string;
  status?: SubcontractStatus | undefined;
  budgetLineId?: string | undefined;
  limit?: number | undefined;
  cursor?: SubcontractListCursor | undefined;
  isOffline?: boolean | undefined;
  onKernelError?: ((error: unknown) => void) | undefined;
}): Promise<SubcontractsActionOutcome<SubcontractListApiResult>> {
  if (params.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  try {
    const res = await params.client.projects.subcontracts.list({
      projectId: params.projectId,
      ...(params.status ? { status: params.status } : {}),
      ...(params.budgetLineId ? { budgetLineId: params.budgetLineId } : {}),
      limit: params.limit ?? SUBCONTRACT_DEFAULT_LIMIT,
      ...(params.cursor ? { cursor: params.cursor } : {}),
    });
    return { ok: true, value: res };
  } catch (err) {
    return { ok: false, ...classifySubcontractError(err, params.onKernelError) };
  }
}

export async function getProjectSubcontractOnServer(params: {
  client: SubcontractsClient;
  projectId: string;
  subcontractId: string;
  isOffline?: boolean | undefined;
  onKernelError?: ((error: unknown) => void) | undefined;
}): Promise<SubcontractsActionOutcome<SubcontractDetailApiResult>> {
  if (params.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  try {
    const res = await params.client.projects.subcontracts.get({
      projectId: params.projectId,
      subcontractId: params.subcontractId,
    });
    return { ok: true, value: res };
  } catch (err) {
    return { ok: false, ...classifySubcontractError(err, params.onKernelError) };
  }
}

export async function getProjectSubcontractSummaryOnServer(params: {
  client: SubcontractsClient;
  projectId: string;
  isOffline?: boolean | undefined;
  onKernelError?: ((error: unknown) => void) | undefined;
}): Promise<SubcontractsActionOutcome<SubcontractSummaryApiResult>> {
  if (params.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  try {
    const res = await params.client.projects.subcontracts.summary({
      projectId: params.projectId,
    });
    return { ok: true, value: res };
  } catch (err) {
    return { ok: false, ...classifySubcontractError(err, params.onKernelError) };
  }
}

export async function createProjectSubcontractOnServer(params: {
  client: SubcontractsClient;
  crypto: RandomBytesPort;
  projectId: string;
  budgetLineId?: string | null | undefined;
  code?: string | undefined;
  vendorName: string;
  vendorContact?: string | undefined;
  title: string;
  scopeSummary?: string | undefined;
  contractAmount: string;
  currency?: SubcontractCurrency | undefined;
  retentionPercent: string;
  startDate?: string | null | undefined;
  dueDate?: string | null | undefined;
  status: SubcontractStatus;
  idempotencyKey?: string | undefined;
  isOffline?: boolean | undefined;
  onKernelError?: ((error: unknown) => void) | undefined;
}): Promise<SubcontractsActionOutcome<SubcontractMutateApiResult>> {
  if (params.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  try {
    const trimmedCode = params.code?.trim();
    const res = await params.client.projects.subcontracts.create({
      projectId: params.projectId,
      budgetLineId: params.budgetLineId ?? null,
      ...(trimmedCode ? { code: trimmedCode } : {}),
      vendorName: params.vendorName.trim(),
      vendorContact: (params.vendorContact ?? '').trim(),
      title: params.title.trim(),
      scopeSummary: (params.scopeSummary ?? '').trim(),
      contractAmount: params.contractAmount,
      ...(params.currency ? { currency: params.currency } : {}),
      retentionPercent: params.retentionPercent,
      startDate: params.startDate ?? null,
      dueDate: params.dueDate ?? null,
      status: params.status,
      idempotencyKey: params.idempotencyKey ?? createIdempotencyKey(params.crypto),
    });
    return { ok: true, value: res };
  } catch (err) {
    return { ok: false, ...classifySubcontractError(err, params.onKernelError) };
  }
}

export async function updateProjectSubcontractOnServer(params: {
  client: SubcontractsClient;
  crypto: RandomBytesPort;
  projectId: string;
  subcontractId: string;
  expectedUpdatedAt: string;
  budgetLineId?: string | null | undefined;
  code?: string | undefined;
  vendorName?: string | undefined;
  vendorContact?: string | undefined;
  title?: string | undefined;
  scopeSummary?: string | undefined;
  contractAmount?: string | undefined;
  retentionPercent?: string | undefined;
  startDate?: string | null | undefined;
  dueDate?: string | null | undefined;
  status?: SubcontractStatus | undefined;
  idempotencyKey?: string | undefined;
  isOffline?: boolean | undefined;
  onKernelError?: ((error: unknown) => void) | undefined;
}): Promise<SubcontractsActionOutcome<SubcontractMutateApiResult>> {
  if (params.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  try {
    const trimmedCode = params.code?.trim();
    const res = await params.client.projects.subcontracts.update({
      projectId: params.projectId,
      subcontractId: params.subcontractId,
      expectedUpdatedAt: params.expectedUpdatedAt,
      ...(params.budgetLineId !== undefined ? { budgetLineId: params.budgetLineId } : {}),
      ...(trimmedCode ? { code: trimmedCode } : {}),
      ...(params.vendorName !== undefined ? { vendorName: params.vendorName.trim() } : {}),
      ...(params.vendorContact !== undefined ? { vendorContact: params.vendorContact.trim() } : {}),
      ...(params.title !== undefined ? { title: params.title.trim() } : {}),
      ...(params.scopeSummary !== undefined ? { scopeSummary: params.scopeSummary.trim() } : {}),
      ...(params.contractAmount !== undefined ? { contractAmount: params.contractAmount } : {}),
      ...(params.retentionPercent !== undefined ? { retentionPercent: params.retentionPercent } : {}),
      ...(params.startDate !== undefined ? { startDate: params.startDate } : {}),
      ...(params.dueDate !== undefined ? { dueDate: params.dueDate } : {}),
      ...(params.status !== undefined ? { status: params.status } : {}),
      idempotencyKey: params.idempotencyKey ?? createIdempotencyKey(params.crypto),
    });
    return { ok: true, value: res };
  } catch (err) {
    return { ok: false, ...classifySubcontractError(err, params.onKernelError) };
  }
}

export async function deleteProjectSubcontractOnServer(params: {
  client: SubcontractsClient;
  crypto: RandomBytesPort;
  projectId: string;
  subcontractId: string;
  idempotencyKey?: string | undefined;
  isOffline?: boolean | undefined;
  onKernelError?: ((error: unknown) => void) | undefined;
}): Promise<SubcontractsActionOutcome<SubcontractDeleteApiResult>> {
  if (params.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  try {
    const res = await params.client.projects.subcontracts.delete({
      projectId: params.projectId,
      subcontractId: params.subcontractId,
      idempotencyKey: params.idempotencyKey ?? createIdempotencyKey(params.crypto),
    });
    return { ok: true, value: res };
  } catch (err) {
    return { ok: false, ...classifySubcontractError(err, params.onKernelError) };
  }
}

export async function createProjectSubcontractCertOnServer(params: {
  client: SubcontractsClient;
  crypto: RandomBytesPort;
  projectId: string;
  subcontractId: string;
  periodFrom?: string | null | undefined;
  periodTo?: string | null | undefined;
  siteLogId?: string | null | undefined;
  claimedAmount: string;
  certifiedAmount?: string | undefined;
  retentionHeld?: string | undefined;
  workSummary?: string | undefined;
  inspectionNotes?: string | undefined;
  status: SubcontractCertEditableStatus;
  idempotencyKey?: string | undefined;
  isOffline?: boolean | undefined;
  onKernelError?: ((error: unknown) => void) | undefined;
}): Promise<SubcontractsActionOutcome<SubcontractCertMutateApiResult>> {
  if (params.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  try {
    const res = await params.client.projects.subcontracts.createCert({
      projectId: params.projectId,
      subcontractId: params.subcontractId,
      periodFrom: params.periodFrom ?? null,
      periodTo: params.periodTo ?? null,
      siteLogId: params.siteLogId ?? null,
      claimedAmount: params.claimedAmount,
      ...(params.certifiedAmount !== undefined ? { certifiedAmount: params.certifiedAmount } : {}),
      ...(params.retentionHeld !== undefined ? { retentionHeld: params.retentionHeld } : {}),
      workSummary: (params.workSummary ?? '').trim(),
      inspectionNotes: (params.inspectionNotes ?? '').trim(),
      status: params.status,
      idempotencyKey: params.idempotencyKey ?? createIdempotencyKey(params.crypto),
    });
    return { ok: true, value: res };
  } catch (err) {
    return { ok: false, ...classifySubcontractError(err, params.onKernelError) };
  }
}

export async function updateProjectSubcontractCertOnServer(params: {
  client: SubcontractsClient;
  crypto: RandomBytesPort;
  projectId: string;
  subcontractId: string;
  certId: string;
  expectedUpdatedAt: string;
  periodFrom?: string | null | undefined;
  periodTo?: string | null | undefined;
  siteLogId?: string | null | undefined;
  claimedAmount?: string | undefined;
  certifiedAmount?: string | undefined;
  retentionHeld?: string | undefined;
  workSummary?: string | undefined;
  inspectionNotes?: string | undefined;
  status?: SubcontractCertEditableStatus | undefined;
  idempotencyKey?: string | undefined;
  isOffline?: boolean | undefined;
  onKernelError?: ((error: unknown) => void) | undefined;
}): Promise<SubcontractsActionOutcome<SubcontractCertMutateApiResult>> {
  if (params.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  try {
    const res = await params.client.projects.subcontracts.updateCert({
      projectId: params.projectId,
      subcontractId: params.subcontractId,
      certId: params.certId,
      expectedUpdatedAt: params.expectedUpdatedAt,
      ...(params.periodFrom !== undefined ? { periodFrom: params.periodFrom } : {}),
      ...(params.periodTo !== undefined ? { periodTo: params.periodTo } : {}),
      ...(params.siteLogId !== undefined ? { siteLogId: params.siteLogId } : {}),
      ...(params.claimedAmount !== undefined ? { claimedAmount: params.claimedAmount } : {}),
      ...(params.certifiedAmount !== undefined ? { certifiedAmount: params.certifiedAmount } : {}),
      ...(params.retentionHeld !== undefined ? { retentionHeld: params.retentionHeld } : {}),
      ...(params.workSummary !== undefined ? { workSummary: params.workSummary.trim() } : {}),
      ...(params.inspectionNotes !== undefined
        ? { inspectionNotes: params.inspectionNotes.trim() }
        : {}),
      ...(params.status !== undefined ? { status: params.status } : {}),
      idempotencyKey: params.idempotencyKey ?? createIdempotencyKey(params.crypto),
    });
    return { ok: true, value: res };
  } catch (err) {
    return { ok: false, ...classifySubcontractError(err, params.onKernelError) };
  }
}

export async function decideProjectSubcontractCertOnServer(params: {
  client: SubcontractsClient;
  crypto: RandomBytesPort;
  projectId: string;
  subcontractId: string;
  certId: string;
  expectedUpdatedAt: string;
  expectedSubcontractUpdatedAt?: string | undefined;
  decision: SubcontractCertDecision;
  certifiedAmount?: string | undefined;
  retentionHeld?: string | undefined;
  inspectionNotes?: string | undefined;
  allowOverContract: boolean;
  recordExpense: boolean;
  incurredOn?: string | undefined;
  billable: boolean;
  idempotencyKey?: string | undefined;
  isOffline?: boolean | undefined;
  onKernelError?: ((error: unknown) => void) | undefined;
}): Promise<SubcontractsActionOutcome<SubcontractCertDecideApiResult>> {
  if (params.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  try {
    const res = await params.client.projects.subcontracts.decideCert({
      projectId: params.projectId,
      subcontractId: params.subcontractId,
      certId: params.certId,
      expectedUpdatedAt: params.expectedUpdatedAt,
      ...(params.expectedSubcontractUpdatedAt
        ? { expectedSubcontractUpdatedAt: params.expectedSubcontractUpdatedAt }
        : {}),
      decision: params.decision,
      ...(params.certifiedAmount !== undefined ? { certifiedAmount: params.certifiedAmount } : {}),
      ...(params.retentionHeld !== undefined ? { retentionHeld: params.retentionHeld } : {}),
      ...(params.inspectionNotes !== undefined
        ? { inspectionNotes: params.inspectionNotes.trim() }
        : {}),
      allowOverContract: params.allowOverContract,
      recordExpense: params.recordExpense,
      ...(params.incurredOn ? { incurredOn: params.incurredOn } : {}),
      billable: params.billable,
      idempotencyKey: params.idempotencyKey ?? createIdempotencyKey(params.crypto),
    });
    return { ok: true, value: res };
  } catch (err) {
    return { ok: false, ...classifySubcontractError(err, params.onKernelError) };
  }
}

export async function deleteProjectSubcontractCertOnServer(params: {
  client: SubcontractsClient;
  crypto: RandomBytesPort;
  projectId: string;
  subcontractId: string;
  certId: string;
  idempotencyKey?: string | undefined;
  isOffline?: boolean | undefined;
  onKernelError?: ((error: unknown) => void) | undefined;
}): Promise<SubcontractsActionOutcome<SubcontractCertDeleteApiResult>> {
  if (params.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  try {
    const res = await params.client.projects.subcontracts.deleteCert({
      projectId: params.projectId,
      subcontractId: params.subcontractId,
      certId: params.certId,
      idempotencyKey: params.idempotencyKey ?? createIdempotencyKey(params.crypto),
    });
    return { ok: true, value: res };
  } catch (err) {
    return { ok: false, ...classifySubcontractError(err, params.onKernelError) };
  }
}

export async function runProjectSubcontractsAdvisorOnServer(params: {
  client: SubcontractsClient;
  projectId: string;
  subcontractId?: string | undefined;
  certificateId?: string | undefined;
  locale: Locale;
  isOffline?: boolean | undefined;
  onKernelError?: ((error: unknown) => void) | undefined;
}): Promise<SubcontractsActionOutcome<SubcontractAdvisorApiResult>> {
  if (params.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  try {
    const res = await params.client.projects.subcontracts.advisor({
      projectId: params.projectId,
      ...(params.subcontractId ? { subcontractId: params.subcontractId } : {}),
      ...(params.certificateId ? { certificateId: params.certificateId } : {}),
      locale: params.locale,
    });
    return { ok: true, value: res };
  } catch (err) {
    return { ok: false, ...classifySubcontractError(err, params.onKernelError) };
  }
}

export async function applyProjectSubcontractProposalOnServer(params: {
  client: SubcontractsClient;
  crypto: RandomBytesPort;
  projectId: string;
  proposal: SubcontractAdvisorProposal;
  idempotencyKey?: string | undefined;
  isOffline?: boolean | undefined;
  onKernelError?: ((error: unknown) => void) | undefined;
}): Promise<SubcontractsActionOutcome<SubcontractApplyProposalApiResult>> {
  if (params.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  try {
    const res = await params.client.projects.subcontracts.applyProposal({
      projectId: params.projectId,
      subcontractId: params.proposal.subcontractId,
      certificateId: params.proposal.certificateId,
      kind: params.proposal.kind,
      title: params.proposal.title,
      description: params.proposal.description,
      priority: params.proposal.priority,
      idempotencyKey: params.idempotencyKey ?? createIdempotencyKey(params.crypto),
    });
    return { ok: true, value: res };
  } catch (err) {
    return { ok: false, ...classifySubcontractError(err, params.onKernelError) };
  }
}

export async function loadSubcontractBoqLinesOnServer(params: {
  client: SubcontractsClient;
  projectId: string;
}): Promise<{ lines: SubcontractBoqPickerLine[]; projectCurrency: string | null }> {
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

export async function loadSubcontractSiteLogsOnServer(params: {
  client: SubcontractsClient;
  projectId: string;
  fromDate?: string | undefined;
  toDate?: string | undefined;
}): Promise<SubcontractSiteLogPickerItem[]> {
  if (!params.client.projects.siteLogs?.list) return [];
  try {
    const res = await params.client.projects.siteLogs.list({
      projectId: params.projectId,
      ...(params.fromDate ? { fromDate: params.fromDate } : {}),
      ...(params.toDate ? { toDate: params.toDate } : {}),
      limit: SUBCONTRACT_SITE_LOG_LIMIT,
    });
    return res.items.map((log) => ({
      id: log.id,
      logDate: log.logDate,
      title: log.title,
      photoCount: log.photos.length,
    }));
  } catch {
    return [];
  }
}
