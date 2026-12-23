// SPDX-License-Identifier: AGPL-3.0-only
// eSign Wave 40D / Slice 120 (#12136): pure deterministic monthly contract value & deposit rollup
// grouped strictly per currency. Zero external dependencies, exact arbitrary-precision BigInt
// base-10 decimal arithmetic (never JS float addition, never summing across currencies), and
// default exclusion of hr_contract salary figures and meeting_minutes records.

export const DEFAULT_ROLLUP_TIME_ZONE = 'Asia/Ho_Chi_Minh';

export const IN_FLIGHT_VALUE_STATUSES = ['sent', 'in_progress', 'partially_signed'] as const;

export interface MonthlyValueRollupEnvelopeItem {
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

export interface MonthlyValueRollupDepositItem {
  readonly envelopeId: string;
  readonly sourceKind?: string | null | undefined;
  readonly amount?: string | null | undefined;
  readonly currency?: string | null | undefined;
  readonly completedAt?: string | null | undefined;
  readonly dueDate?: string | null | undefined;
  readonly daysUntilDue?: number | null | undefined;
  readonly signerNoticeAt?: string | null | undefined;
}

export interface MonthlyValueRollupInput {
  readonly envelopes: readonly MonthlyValueRollupEnvelopeItem[];
  readonly deposits?: readonly MonthlyValueRollupDepositItem[] | undefined;
  /** Optional lookup of envelopeId -> sourceKind for deposits that omit sourceKind. */
  readonly envelopeSourceKinds?: Readonly<Record<string, string | null | undefined>> | undefined;
  readonly now?: Date | string | undefined;
  readonly timeZone?: string | undefined;
  /**
   * Commercial value totals exclude `hr_contract` salary figures by default.
   * Pass `true` only when the caller explicitly requests HR totals.
   */
  readonly includeHrContracts?: boolean | undefined;
  /** Confidential `meeting_minutes` records are excluded by default. */
  readonly includeMeetingMinutes?: boolean | undefined;
}

export interface CurrencyBucketTotal {
  readonly currency: string;
  readonly total: string;
  readonly count: number;
}

export interface MonthlyValueRollupResult {
  readonly monthKey: string;
  readonly timeZone: string;
  readonly signedThisMonth: readonly CurrencyBucketTotal[];
  readonly awaitingSignature: readonly CurrencyBucketTotal[];
  readonly pendingDeposit: readonly CurrencyBucketTotal[];
  readonly signedThisMonthCount: number;
  readonly awaitingSignatureCount: number;
  readonly pendingDepositCount: number;
  readonly excludedHrContractCount: number;
  readonly excludedMeetingMinutesCount: number;
  readonly hasAnyValue: boolean;
}

interface ParsedDecimal {
  readonly unscaled: bigint;
  readonly scale: number;
}

const STRICT_DECIMAL_RE = /^([+-]?)(\d+)(?:\.(\d+))?$/;
const ISO_CURRENCY_RE = /^[A-Z]{3}$/;

const CURRENCY_PRIORITY: Readonly<Record<string, number>> = {
  VND: 0,
  USD: 1,
  EUR: 2,
};

function parsePositiveDecimal(raw: string | null | undefined): ParsedDecimal | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const match = STRICT_DECIMAL_RE.exec(trimmed);
  if (!match) return null;
  const sign = match[1] ?? '';
  if (sign === '-') return null;
  const intPart = match[2] ?? '0';
  const fracPart = (match[3] ?? '').replace(/0+$/, '');
  const unscaled = BigInt(`${intPart}${fracPart}`);
  if (unscaled <= 0n) return null;
  return { unscaled, scale: fracPart.length };
}

function addParsedDecimals(a: ParsedDecimal, b: ParsedDecimal): ParsedDecimal {
  if (a.scale === b.scale) {
    return { unscaled: a.unscaled + b.unscaled, scale: a.scale };
  }
  if (a.scale > b.scale) {
    const factor = 10n ** BigInt(a.scale - b.scale);
    return { unscaled: a.unscaled + b.unscaled * factor, scale: a.scale };
  }
  const factor = 10n ** BigInt(b.scale - a.scale);
  return { unscaled: a.unscaled * factor + b.unscaled, scale: b.scale };
}

function formatParsedDecimal(dec: ParsedDecimal): string {
  if (dec.unscaled === 0n) return '0';
  const negative = dec.unscaled < 0n;
  const digits = (negative ? -dec.unscaled : dec.unscaled).toString();
  if (dec.scale === 0) {
    return negative ? `-${digits}` : digits;
  }
  const padded = digits.padStart(dec.scale + 1, '0');
  const intPart = padded.slice(0, padded.length - dec.scale);
  const fracPart = padded.slice(padded.length - dec.scale).replace(/0+$/, '');
  const prefix = negative ? '-' : '';
  return fracPart.length > 0 ? `${prefix}${intPart}.${fracPart}` : `${prefix}${intPart}`;
}

/**
 * Adds two positive decimal strings using exact arbitrary-precision BigInt base-10 arithmetic.
 * Never uses JS floating-point math.
 */
export function addPositiveDecimalStrings(a: string, b: string): string {
  const left = parsePositiveDecimal(a) ?? { unscaled: 0n, scale: 0 };
  const right = parsePositiveDecimal(b) ?? { unscaled: 0n, scale: 0 };
  return formatParsedDecimal(addParsedDecimals(left, right));
}

export function normalizeRollupCurrency(raw: string | null | undefined): string {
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

export function getMonthKeyInTimeZone(dateInput: Date | string | null | undefined, timeZone: string): string | null {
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
  return status === 'sent' || status === 'in_progress' || status === 'partially_signed';
}

function isInactiveObligation(item: MonthlyValueRollupEnvelopeItem): boolean {
  if (item.obligationStatus === 'dismissed') return true;
  if (item.supersededByEnvelopeId && item.supersededByEnvelopeId.trim().length > 0) return true;
  return false;
}

interface MutableBucket {
  sum: ParsedDecimal;
  count: number;
}

function addToCurrencyMap(
  map: Map<string, MutableBucket>,
  currency: string,
  amount: ParsedDecimal,
): void {
  const existing = map.get(currency);
  if (existing) {
    existing.sum = addParsedDecimals(existing.sum, amount);
    existing.count += 1;
  } else {
    map.set(currency, { sum: amount, count: 1 });
  }
}

function finalizeCurrencyBuckets(map: Map<string, MutableBucket>): CurrencyBucketTotal[] {
  return [...map.entries()]
    .sort(([a], [b]) => {
      const pa = CURRENCY_PRIORITY[a] ?? 99;
      const pb = CURRENCY_PRIORITY[b] ?? 99;
      if (pa !== pb) return pa - pb;
      return a < b ? -1 : a > b ? 1 : 0;
    })
    .map(([currency, bucket]) => ({
      currency,
      total: formatParsedDecimal(bucket.sum),
      count: bucket.count,
    }));
}

/**
 * Computes the monthly contract value and pending deposit rollup strictly grouped per currency.
 * - Never sums across currencies.
 * - Never uses JS number arithmetic for monetary totals.
 * - Excludes `hr_contract` salary figures and `meeting_minutes` records by default.
 */
export function computeMonthlyValueRollup(input: MonthlyValueRollupInput): MonthlyValueRollupResult {
  const timeZone = resolveValidTimeZone(input.timeZone);
  const nowDate = input.now instanceof Date ? input.now : input.now ? new Date(input.now) : new Date();
  const safeNow = Number.isNaN(nowDate.getTime()) ? new Date() : nowDate;
  const monthKey = getMonthKeyInTimeZone(safeNow, timeZone) ?? '1970-01';

  const includeHr = input.includeHrContracts === true;
  const includeMinutes = input.includeMeetingMinutes === true;

  const signedMap = new Map<string, MutableBucket>();
  const awaitingMap = new Map<string, MutableBucket>();
  const depositMap = new Map<string, MutableBucket>();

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
      getMonthKeyInTimeZone(item.completedAt, timeZone) === monthKey;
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

    const currency = normalizeRollupCurrency(item.currency);
    if (isCompletedThisMonth) {
      addToCurrencyMap(signedMap, currency, amount);
      signedThisMonthCount += 1;
    } else if (isAwaiting) {
      addToCurrencyMap(awaitingMap, currency, amount);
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

    const currency = normalizeRollupCurrency(dep.currency);
    addToCurrencyMap(depositMap, currency, amount);
    pendingDepositCount += 1;
  }

  const signedThisMonth = finalizeCurrencyBuckets(signedMap);
  const awaitingSignature = finalizeCurrencyBuckets(awaitingMap);
  const pendingDeposit = finalizeCurrencyBuckets(depositMap);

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
