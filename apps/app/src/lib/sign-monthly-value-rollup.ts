// SPDX-License-Identifier: AGPL-3.0-only
// eSign Wave 40D / Slice 120 (#12136): browser-safe Monthly Contract Value & Deposit Rollup
// powered strictly by decimal.js (Decimal from @ludy/l10n-vn). Mirrors @ludy/sign
// monthly-value-rollup.ts without crossing the workspace package boundary into @ludy/app.
import { Decimal, type DecimalValue } from '@ludy/l10n-vn';
import type {
  SignEnvelopeSummary,
  SignObligationRenewalListItem,
  SignRadarDepositItem,
} from './sign-api.ts';

export const DEFAULT_ROLLUP_TIME_ZONE = 'Asia/Ho_Chi_Minh';

export interface SignMonthlyValueEnvelopeItem {
  readonly envelopeId: string;
  readonly status: string;
  readonly sourceKind?: string | null | undefined;
  readonly completedAt?: string | null | undefined;
  readonly sentAt?: string | null | undefined;
  readonly contractValue?: string | null | undefined;
  readonly currency?: string | null | undefined;
  readonly obligationStatus?: string | null | undefined;
  readonly supersededByEnvelopeId?: string | null | undefined;
}

export interface SignMonthlyValueDepositItem {
  readonly envelopeId: string;
  readonly sourceKind?: string | null | undefined;
  readonly amount?: string | null | undefined;
  readonly currency?: string | null | undefined;
  readonly completedAt?: string | null | undefined;
  readonly dueDate?: string | null | undefined;
  readonly daysUntilDue?: number | null | undefined;
  readonly signerNoticeAt?: string | null | undefined;
}

export interface SignMonthlyValueRollupInput {
  readonly envelopes: readonly SignMonthlyValueEnvelopeItem[];
  readonly deposits?: readonly SignMonthlyValueDepositItem[] | undefined;
  readonly envelopeSourceKinds?: Readonly<Record<string, string | null | undefined>> | undefined;
  readonly now?: Date | string | undefined;
  readonly timeZone?: string | undefined;
  readonly includeHrContracts?: boolean | undefined;
  readonly includeMeetingMinutes?: boolean | undefined;
}

export interface SignCurrencyBucketTotal {
  readonly currency: string;
  readonly total: string;
  readonly count: number;
}

export interface SignMonthlyValueRollupResult {
  readonly monthKey: string;
  readonly timeZone: string;
  readonly signedThisMonth: readonly SignCurrencyBucketTotal[];
  readonly awaitingSignature: readonly SignCurrencyBucketTotal[];
  readonly pendingDeposit: readonly SignCurrencyBucketTotal[];
  readonly signedThisMonthCount: number;
  readonly awaitingSignatureCount: number;
  readonly pendingDepositCount: number;
  readonly excludedHrContractCount: number;
  readonly excludedMeetingMinutesCount: number;
  readonly hasAnyValue: boolean;
}

const STRICT_DECIMAL_RE = /^([+-]?)(\d+)(?:\.(\d+))?$/;
const ISO_CURRENCY_RE = /^[A-Z]{3}$/;

const CURRENCY_PRIORITY: Readonly<Record<string, number>> = {
  VND: 0,
  USD: 1,
  EUR: 2,
};

function parsePositiveDecimal(raw: string | null | undefined): DecimalValue | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || !STRICT_DECIMAL_RE.test(trimmed)) return null;
  try {
    const dec = new Decimal(trimmed);
    if (!dec.isFinite() || dec.lte(0)) return null;
    return dec;
  } catch {
    return null;
  }
}

function formatCanonicalDecimal(dec: DecimalValue): string {
  const fixed = dec.toFixed();
  if (!fixed.includes('.')) return fixed;
  const trimmed = fixed.replace(/\.?0+$/, '');
  return trimmed === '' || trimmed === '-0' ? '0' : trimmed;
}

export function normalizeSignRollupCurrency(raw: string | null | undefined): string {
  const trimmed = raw?.trim().toUpperCase();
  return trimmed && ISO_CURRENCY_RE.test(trimmed) ? trimmed : 'VND';
}

function resolveValidTimeZone(raw: string | undefined): string {
  const candidate = raw?.trim() || DEFAULT_ROLLUP_TIME_ZONE;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: candidate }).format(new Date(0));
    return candidate;
  } catch {
    return DEFAULT_ROLLUP_TIME_ZONE;
  }
}

export function getSignMonthKeyInTimeZone(
  dateInput: Date | string | null | undefined,
  timeZone: string,
): string | null {
  if (dateInput === null || dateInput === undefined) return null;
  const date = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (Number.isNaN(date.getTime())) return null;
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
  }).formatToParts(date);
  const year = parts.find((p) => p.type === 'year')?.value;
  const month = parts.find((p) => p.type === 'month')?.value;
  if (!year || !month) return null;
  return `${year}-${month}`;
}

function isInFlightStatus(status: string): boolean {
  return status === 'sent' || status === 'in_progress';
}

function isInactiveObligation(item: SignMonthlyValueEnvelopeItem): boolean {
  if (item.obligationStatus === 'dismissed') return true;
  if (item.supersededByEnvelopeId && item.supersededByEnvelopeId.trim().length > 0) return true;
  return false;
}

interface MutableDecimalBucket {
  sum: DecimalValue;
  count: number;
}

function addToBucket(map: Map<string, MutableDecimalBucket>, currency: string, amount: DecimalValue): void {
  const existing = map.get(currency);
  if (existing) {
    existing.sum = existing.sum.plus(amount);
    existing.count += 1;
  } else {
    map.set(currency, { sum: amount, count: 1 });
  }
}

function finalizeBuckets(map: Map<string, MutableDecimalBucket>): SignCurrencyBucketTotal[] {
  return [...map.entries()]
    .sort(([a], [b]) => {
      const pa = CURRENCY_PRIORITY[a] ?? 99;
      const pb = CURRENCY_PRIORITY[b] ?? 99;
      if (pa !== pb) return pa - pb;
      return a < b ? -1 : a > b ? 1 : 0;
    })
    .map(([currency, bucket]) => ({
      currency,
      total: formatCanonicalDecimal(bucket.sum),
      count: bucket.count,
    }));
}

/**
 * Computes per-currency monthly signed contract value, awaiting-signature value, and pending
 * deposit value strictly via decimal.js (`Decimal` from `@ludy/l10n-vn`).
 */
export function computeSignMonthlyValueRollup(
  input: SignMonthlyValueRollupInput,
): SignMonthlyValueRollupResult {
  const timeZone = resolveValidTimeZone(input.timeZone);
  const nowDate = input.now instanceof Date ? input.now : input.now ? new Date(input.now) : new Date();
  const safeNow = Number.isNaN(nowDate.getTime()) ? new Date() : nowDate;
  const monthKey = getSignMonthKeyInTimeZone(safeNow, timeZone) ?? '1970-01';

  const includeHr = input.includeHrContracts === true;
  const includeMinutes = input.includeMeetingMinutes === true;

  const signedMap = new Map<string, MutableDecimalBucket>();
  const awaitingMap = new Map<string, MutableDecimalBucket>();
  const depositMap = new Map<string, MutableDecimalBucket>();

  let signedThisMonthCount = 0;
  let awaitingSignatureCount = 0;
  let pendingDepositCount = 0;
  let excludedHrContractCount = 0;
  let excludedMeetingMinutesCount = 0;

  const sourceKindByEnvelopeId = new Map<string, string>();
  if (input.envelopeSourceKinds) {
    for (const [envId, kind] of Object.entries(input.envelopeSourceKinds)) {
      if (kind) sourceKindByEnvelopeId.set(envId, kind);
    }
  }

  const seenEnvelopeIds = new Set<string>();
  const countedExcludedHrEnvelopes = new Set<string>();
  const countedExcludedMinuteEnvelopes = new Set<string>();

  for (const item of input.envelopes) {
    if (item.sourceKind) {
      sourceKindByEnvelopeId.set(item.envelopeId, item.sourceKind);
    }
    if (seenEnvelopeIds.has(item.envelopeId)) continue;
    seenEnvelopeIds.add(item.envelopeId);

    if (isInactiveObligation(item)) continue;

    const amount = parsePositiveDecimal(item.contractValue);
    if (!amount) continue;

    const isCompletedThisMonth =
      item.status === 'completed' &&
      getSignMonthKeyInTimeZone(item.completedAt, timeZone) === monthKey;
    const isAwaiting = isInFlightStatus(item.status);

    if (!isCompletedThisMonth && !isAwaiting) continue;

    const sourceKind = item.sourceKind ?? sourceKindByEnvelopeId.get(item.envelopeId) ?? null;
    if (!includeHr && sourceKind === 'hr_contract') {
      if (!countedExcludedHrEnvelopes.has(item.envelopeId)) {
        countedExcludedHrEnvelopes.add(item.envelopeId);
        excludedHrContractCount += 1;
      }
      continue;
    }
    if (!includeMinutes && sourceKind === 'meeting_minutes') {
      if (!countedExcludedMinuteEnvelopes.has(item.envelopeId)) {
        countedExcludedMinuteEnvelopes.add(item.envelopeId);
        excludedMeetingMinutesCount += 1;
      }
      continue;
    }

    const currency = normalizeSignRollupCurrency(item.currency);
    if (isCompletedThisMonth) {
      addToBucket(signedMap, currency, amount);
      signedThisMonthCount += 1;
    } else if (isAwaiting) {
      addToBucket(awaitingMap, currency, amount);
      awaitingSignatureCount += 1;
    }
  }

  for (const dep of input.deposits ?? []) {
    const amount = parsePositiveDecimal(dep.amount);
    if (!amount) continue;

    const sourceKind = dep.sourceKind ?? sourceKindByEnvelopeId.get(dep.envelopeId) ?? null;
    if (!includeHr && sourceKind === 'hr_contract') {
      if (!countedExcludedHrEnvelopes.has(dep.envelopeId)) {
        countedExcludedHrEnvelopes.add(dep.envelopeId);
        excludedHrContractCount += 1;
      }
      continue;
    }
    if (!includeMinutes && sourceKind === 'meeting_minutes') {
      if (!countedExcludedMinuteEnvelopes.has(dep.envelopeId)) {
        countedExcludedMinuteEnvelopes.add(dep.envelopeId);
        excludedMeetingMinutesCount += 1;
      }
      continue;
    }

    const currency = normalizeSignRollupCurrency(dep.currency);
    addToBucket(depositMap, currency, amount);
    pendingDepositCount += 1;
  }

  const signedThisMonth = finalizeBuckets(signedMap);
  const awaitingSignature = finalizeBuckets(awaitingMap);
  const pendingDeposit = finalizeBuckets(depositMap);

  return {
    monthKey,
    timeZone,
    signedThisMonth,
    awaitingSignature,
    pendingDeposit,
    signedThisMonthCount,
    awaitingSignatureCount,
    pendingDepositCount,
    excludedHrContractCount,
    excludedMeetingMinutesCount,
    hasAnyValue: signedThisMonth.length > 0 || awaitingSignature.length > 0 || pendingDeposit.length > 0,
  };
}

/**
 * Adapter that builds the monthly value rollup directly from the eSign Home Dashboard's
 * already-authorized renewal/obligation items, radar deposit items, and envelope summaries.
 */
export function computeSignHomeMonthlyValueRollup(params: {
  readonly renewals: readonly SignObligationRenewalListItem[];
  readonly deposits: readonly SignRadarDepositItem[];
  readonly envelopes?: readonly Pick<SignEnvelopeSummary, 'id' | 'sourceKind'>[] | undefined;
  readonly now?: Date | string | undefined;
  readonly timeZone?: string | undefined;
}): SignMonthlyValueRollupResult {
  const envelopeSourceKinds = Object.create(null) as Record<string, string>;
  for (const env of params.envelopes ?? []) {
    if (env.sourceKind) {
      envelopeSourceKinds[env.id] = env.sourceKind;
    }
  }
  const rollupEnvelopes: SignMonthlyValueEnvelopeItem[] = params.renewals.map((entry) => ({
    envelopeId: entry.envelope.id,
    status: entry.envelope.status,
    sourceKind: entry.envelope.sourceKind,
    completedAt: entry.envelope.completedAt,
    sentAt: entry.envelope.sentAt,
    contractValue: entry.obligation.contractValue,
    currency: entry.obligation.currency,
    obligationStatus: entry.obligation.status,
    supersededByEnvelopeId: entry.obligation.supersededByEnvelopeId,
  }));
  const rollupDeposits: SignMonthlyValueDepositItem[] = params.deposits.map((dep) => ({
    envelopeId: dep.envelopeId,
    sourceKind: Object.hasOwn(envelopeSourceKinds, dep.envelopeId)
      ? (envelopeSourceKinds[dep.envelopeId] ?? null)
      : null,
    amount: dep.amount,
    currency: dep.currency,
    completedAt: dep.completedAt,
    dueDate: dep.dueDate,
    daysUntilDue: dep.daysUntilDue,
    signerNoticeAt: dep.signerNoticeAt,
  }));

  return computeSignMonthlyValueRollup({
    envelopes: rollupEnvelopes,
    deposits: rollupDeposits,
    envelopeSourceKinds,
    now: params.now,
    timeZone: params.timeZone,
  });
}
