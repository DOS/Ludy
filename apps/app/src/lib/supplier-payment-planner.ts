// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic AP Cash-Out Planner engine, early-payment discount what-if simulator,
// approved-batch currency-mix validator, and formula-safe last4-only CSV builders (#12691).
// All monetary calculations strictly use decimal.js (@ludy/l10n-vn) with ISO 4217
// CURRENCY_MINOR_UNITS precision (0dp VND/JPY/KRW, 2dp USD/EUR/GBP/SGD, 3dp KWD/BHD).
// Zero JS float math; 100% deterministic with AI off; never outputs raw bank account numbers.
import {
  CURRENCY_MINOR_UNITS,
  type SupplierPayable,
  type SupplierPayment,
} from '@ludy/kernel-contract';
import { Decimal, type DecimalValue } from '@ludy/l10n-vn';
import { sanitizeDownloadFilename } from './save-file.ts';

export const SUPPLIER_PLANNER_CSV_UTF8_BOM = '\uFEFF';
export const SUPPLIER_PLANNER_CSV_REVOKE_DELAY_MS = 1000;

export const SUPPLIER_PAYABLE_READINESS_KEYS = [
  'ready',
  'account_changed_hold',
  'missing_account',
  'multi_account',
] as const;
export type SupplierPayableReadiness = (typeof SUPPLIER_PAYABLE_READINESS_KEYS)[number];

export const SUPPLIER_PAYABLE_READINESS_FILTERS = [
  'all',
  ...SUPPLIER_PAYABLE_READINESS_KEYS,
] as const;
export type SupplierPayableReadinessFilter =
  (typeof SUPPLIER_PAYABLE_READINESS_FILTERS)[number];

export const EARLY_DISCOUNT_PRESETS = ['0', '1', '2'] as const;

const ISO_CURRENCY_RE = /^[A-Z]{3}$/;
const SAFE_DECIMAL_RE = /^-?\d+(?:\.\d+)?$/;
const NEGATIVE_ZERO_RE = /^-0+(?:\.0+)?$/;
const STRICT_LAST4_RE = /^(?:[0-9]{4}|\*{4})$/;
const FORMULA_INJECTION_PREFIX_RE = /^[=+\-@\t\r\n]/;
const LEADING_WHITESPACE_AND_INVISIBLE_RE =
  /^[\s\p{Cf}\p{Cc}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0]+/u;
const INVISIBLE_FILENAME_CHARS_RE =
  /[\p{Cc}\p{Cf}\p{Cs}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]+/gu;
const RAW_UUID_RE =
  /^(?:(?:party|doc|voucher|entry|payment):)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HUNDRED = new Decimal(100);
const ZERO = new Decimal(0);

export interface SupplierPayableCurrencyGroup {
  currency: string;
  minorUnits: number;
  count: number;
  totalAmount: string;
  readyCount: number;
  readyAmount: string;
  accountChangedHoldCount: number;
  accountChangedHoldAmount: string;
  missingAccountCount: number;
  missingAccountAmount: string;
  multiAccountCount: number;
  multiAccountAmount: string;
  requestableCount: number;
  requestableAmount: string;
}

export interface SupplierPayablesSummary {
  totalCount: number;
  supplierCount: number;
  changedAccountCount: number;
  blockedCount: number;
  countsByReadiness: Readonly<Record<SupplierPayableReadiness, number>>;
  currencies: readonly string[];
  byCurrency: readonly SupplierPayableCurrencyGroup[];
}

export interface SupplierPayableFilterOptions {
  query?: string | undefined;
  readiness?: SupplierPayableReadinessFilter | undefined;
  currency?: string | undefined;
}

export interface ParsedEarlyDiscountPercent {
  valid: boolean;
  normalized: string;
  decimal: DecimalValue;
}

export interface SelectedCashOutCurrencyTotal {
  currency: string;
  minorUnits: number;
  count: number;
  grossTotal: string;
  discountSavings: string;
  netCashOut: string;
  changedAccountCount: number;
  blockedCount: number;
}

export interface SelectedCashOutPlan {
  selectedCount: number;
  discountPercent: string;
  discountValid: boolean;
  changedAccountCount: number;
  blockedCount: number;
  currencies: readonly string[];
  byCurrency: readonly SelectedCashOutCurrencyTotal[];
}

export interface ApprovedBatchCurrencyTotal {
  currency: string;
  minorUnits: number;
  count: number;
  totalAmount: string;
  heldCount: number;
  exportedCount: number;
}

export interface ApprovedPaymentBatchSummary {
  selectedCount: number;
  currencies: readonly string[];
  isMixedCurrency: boolean;
  byCurrency: readonly ApprovedBatchCurrencyTotal[];
  heldCount: number;
  exportedCount: number;
  hasNonVnd: boolean;
}

export interface PaymentBatchCurrencyMixValidation {
  valid: boolean;
  isMixedCurrency: boolean;
  currencies: readonly string[];
  currencyCount: number;
}

export interface SupplierPayablesPlanCsvLabels {
  headers: {
    supplier: string;
    invoiceNumber: string;
    invoiceDate: string;
    currency: string;
    amount: string;
    earlyDiscountPct: string;
    discountSavings: string;
    netCashOut: string;
    readiness: string;
    accountChangedOn: string;
    selected: string;
  };
  readiness: Readonly<Record<SupplierPayableReadiness, string>>;
  yes: string;
  no: string;
  unnamedSupplier: string;
  truncatedRowLabel: string;
  truncatedDetail: (count: number) => string;
}

export interface ApprovedPaymentBatchCsvLabels {
  headers: {
    supplier: string;
    bank: string;
    accountLast4: string;
    currency: string;
    amount: string;
    holdStatus: string;
    exportStatus: string;
    confirmationStatus: string;
    approvedDate: string;
    selected: string;
  };
  yes: string;
  no: string;
  unnamedSupplier: string;
  holdReady: string;
  holdActive: (when: string) => string;
  notExported: string;
  exportedTimes: (count: number) => string;
  unconfirmed: string;
  confirmChannels: Readonly<Record<NonNullable<SupplierPayment['confirmedChannel']>, string>>;
}

/** Normalizes a currency code to uppercase 3-letter ISO 4217, falling back to VND. */
export function normalizeCurrencyCode(raw: string | null | undefined): string {
  const trimmed = (raw ?? '').trim().toUpperCase();
  return ISO_CURRENCY_RE.test(trimmed) ? trimmed : 'VND';
}

/**
 * Returns ISO 4217 minor units for a currency via Object.hasOwn(CURRENCY_MINOR_UNITS, code),
 * defaulting unlisted codes safely to 2 decimals.
 */
export function getCurrencyMinorUnits(currency: string): number {
  const code = normalizeCurrencyCode(currency);
  return Object.hasOwn(CURRENCY_MINOR_UNITS, code) ? CURRENCY_MINOR_UNITS[code]! : 2;
}

function parseFiniteDecimal(raw: string | null | undefined): DecimalValue | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed === '' || !SAFE_DECIMAL_RE.test(trimmed)) return null;
  try {
    const dec = new Decimal(trimmed);
    return dec.isFinite() ? dec : null;
  } catch {
    return null;
  }
}

/** Formats a decimal.js value to the exact minor-unit precision of its ISO 4217 currency. */
export function formatCurrencyDecimal(value: DecimalValue, currency: string): string {
  const minorUnits = getCurrencyMinorUnits(currency);
  const rounded = value.toDecimalPlaces(minorUnits, Decimal.ROUND_HALF_UP);
  const fixed = rounded.toFixed(minorUnits);
  return NEGATIVE_ZERO_RE.test(fixed) ? fixed.slice(1) : fixed;
}

function compareCurrencies(a: string, b: string, preferredCurrency?: string): number {
  const preferred = preferredCurrency ? normalizeCurrencyCode(preferredCurrency) : undefined;
  if (preferred) {
    if (a === preferred && b !== preferred) return -1;
    if (b === preferred && a !== preferred) return 1;
  }
  return a.localeCompare(b);
}

/**
 * Classifies a SupplierPayable into one of four disjoint readiness buckets:
 * - missing_account: supplier has no active bank account
 * - multi_account: supplier has several active bank accounts
 * - account_changed_hold: supplier has one active bank account changed within the last 30 days (24h hold applies)
 * - ready: supplier has one active bank account with no recent change
 */
export function classifySupplierPayableReadiness(
  item: Pick<SupplierPayable, 'account' | 'accountChangedOn'>,
): SupplierPayableReadiness {
  if (item.account === 'none') return 'missing_account';
  if (item.account === 'many') return 'multi_account';
  if (item.accountChangedOn !== null) return 'account_changed_hold';
  return 'ready';
}

/**
 * Normalizes Vietnamese and Latin text for diacritic-insensitive multi-token search.
 */
export function normalizeSupplierPlannerSearchText(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Filters SupplierPayable rows synchronously by readiness bucket, currency, and live search text
 * across supplier name, invoice number, invoice date, currency, amount, and account-change date.
 */
export function filterSupplierPayables(
  items: readonly SupplierPayable[],
  options: SupplierPayableFilterOptions = {},
): SupplierPayable[] {
  const readiness = options.readiness ?? 'all';
  const currencyFilter = (options.currency ?? 'ALL').trim().toUpperCase();
  const normalizedQuery = normalizeSupplierPlannerSearchText(options.query ?? '');
  const tokens = normalizedQuery ? normalizedQuery.split(' ') : [];

  return items.filter((item) => {
    if (readiness !== 'all' && classifySupplierPayableReadiness(item) !== readiness) {
      return false;
    }
    const itemCurrency = normalizeCurrencyCode(item.currency);
    if (currencyFilter !== '' && currencyFilter !== 'ALL' && itemCurrency !== currencyFilter) {
      return false;
    }
    if (tokens.length === 0) return true;
    const haystack = normalizeSupplierPlannerSearchText(
      [
        item.partyName,
        item.invoiceNumber,
        item.invoiceDate,
        itemCurrency,
        item.amount,
        item.accountChangedOn ?? '',
      ]
        .filter((part) => part.length > 0)
        .join(' '),
    );
    return tokens.every((token) => haystack.includes(token));
  });
}

/**
 * Parses and validates an early-payment discount percentage string (0 to 100 inclusive, up to 4 decimals).
 * Accepts comma or dot decimal input for locale ergonomics while rejecting formulas and out-of-range values.
 */
export function parseEarlyDiscountPercent(raw: string | null | undefined): ParsedEarlyDiscountPercent {
  const trimmed = (raw ?? '').trim();
  if (trimmed === '') {
    return { valid: true, normalized: '0', decimal: ZERO };
  }
  const normalizedInput =
    trimmed.includes(',') && !trimmed.includes('.') ? trimmed.replace(',', '.') : trimmed;
  if (!/^\d+(?:\.\d{1,4})?$/.test(normalizedInput)) {
    return { valid: false, normalized: '0', decimal: ZERO };
  }
  try {
    const dec = new Decimal(normalizedInput);
    if (!dec.isFinite() || dec.isNegative() || dec.greaterThan(HUNDRED)) {
      return { valid: false, normalized: '0', decimal: ZERO };
    }
    const canonical = dec.isZero() ? '0' : dec.toFixed();
    return { valid: true, normalized: canonical, decimal: dec };
  } catch {
    return { valid: false, normalized: '0', decimal: ZERO };
  }
}

/**
 * Computes exact per-bill early-payment discount savings and net cash-out using decimal.js
 * rounded to the bill currency's ISO 4217 minor units.
 */
export function computeBillDiscountBreakdown(
  amountRaw: string,
  currency: string,
  discountPct: DecimalValue,
): { gross: DecimalValue; savings: DecimalValue; net: DecimalValue } {
  const minorUnits = getCurrencyMinorUnits(currency);
  const gross = (parseFiniteDecimal(amountRaw) ?? ZERO).toDecimalPlaces(
    minorUnits,
    Decimal.ROUND_HALF_UP,
  );
  if (discountPct.isZero() || gross.lessThanOrEqualTo(ZERO)) {
    return { gross, savings: ZERO, net: gross };
  }
  const savings = gross
    .times(discountPct)
    .dividedBy(HUNDRED)
    .toDecimalPlaces(minorUnits, Decimal.ROUND_HALF_UP);
  const net = gross.minus(savings).toDecimalPlaces(minorUnits, Decimal.ROUND_HALF_UP);
  return { gross, savings, net };
}

/**
 * Groups SupplierPayable rows by ISO 4217 currency and readiness strictly using decimal.js.
 */
export function summarizeSupplierPayables(
  items: readonly SupplierPayable[],
  preferredCurrency?: string,
): SupplierPayablesSummary {
  const suppliers = new Set<string>();
  let changedAccountCount = 0;
  const countsByReadiness: Record<SupplierPayableReadiness, number> = {
    ready: 0,
    account_changed_hold: 0,
    missing_account: 0,
    multi_account: 0,
  };

  interface CurrencyAccumulator {
    count: number;
    total: DecimalValue;
    readyCount: number;
    readyTotal: DecimalValue;
    changedHoldCount: number;
    changedHoldTotal: DecimalValue;
    missingCount: number;
    missingTotal: DecimalValue;
    multiCount: number;
    multiTotal: DecimalValue;
  }

  const byCurrencyMap = new Map<string, CurrencyAccumulator>();

  for (const item of items) {
    suppliers.add(item.partyId);
    if (item.accountChangedOn !== null) changedAccountCount += 1;
    const readiness = classifySupplierPayableReadiness(item);
    countsByReadiness[readiness] += 1;

    const currency = normalizeCurrencyCode(item.currency);
    const minorUnits = getCurrencyMinorUnits(currency);
    const amount = (parseFiniteDecimal(item.amount) ?? ZERO).toDecimalPlaces(
      minorUnits,
      Decimal.ROUND_HALF_UP,
    );
    let acc = byCurrencyMap.get(currency);
    if (!acc) {
      acc = {
        count: 0,
        total: ZERO,
        readyCount: 0,
        readyTotal: ZERO,
        changedHoldCount: 0,
        changedHoldTotal: ZERO,
        missingCount: 0,
        missingTotal: ZERO,
        multiCount: 0,
        multiTotal: ZERO,
      };
      byCurrencyMap.set(currency, acc);
    }

    acc.count += 1;
    acc.total = acc.total.plus(amount);
    if (readiness === 'ready') {
      acc.readyCount += 1;
      acc.readyTotal = acc.readyTotal.plus(amount);
    } else if (readiness === 'account_changed_hold') {
      acc.changedHoldCount += 1;
      acc.changedHoldTotal = acc.changedHoldTotal.plus(amount);
    } else if (readiness === 'missing_account') {
      acc.missingCount += 1;
      acc.missingTotal = acc.missingTotal.plus(amount);
    } else {
      acc.multiCount += 1;
      acc.multiTotal = acc.multiTotal.plus(amount);
    }
  }

  const currencies = [...byCurrencyMap.keys()].sort((a, b) =>
    compareCurrencies(a, b, preferredCurrency),
  );

  const byCurrency: SupplierPayableCurrencyGroup[] = currencies.map((currency) => {
    const acc = byCurrencyMap.get(currency)!;
    const minorUnits = getCurrencyMinorUnits(currency);
    const requestableCount = acc.readyCount + acc.changedHoldCount;
    const requestableTotal = acc.readyTotal.plus(acc.changedHoldTotal);
    return {
      currency,
      minorUnits,
      count: acc.count,
      totalAmount: formatCurrencyDecimal(acc.total, currency),
      readyCount: acc.readyCount,
      readyAmount: formatCurrencyDecimal(acc.readyTotal, currency),
      accountChangedHoldCount: acc.changedHoldCount,
      accountChangedHoldAmount: formatCurrencyDecimal(acc.changedHoldTotal, currency),
      missingAccountCount: acc.missingCount,
      missingAccountAmount: formatCurrencyDecimal(acc.missingTotal, currency),
      multiAccountCount: acc.multiCount,
      multiAccountAmount: formatCurrencyDecimal(acc.multiTotal, currency),
      requestableCount,
      requestableAmount: formatCurrencyDecimal(requestableTotal, currency),
    };
  });

  return {
    totalCount: items.length,
    supplierCount: suppliers.size,
    changedAccountCount,
    blockedCount: countsByReadiness.missing_account + countsByReadiness.multi_account,
    countsByReadiness,
    currencies,
    byCurrency,
  };
}

/**
 * Computes selected multi-bill cash-out totals per currency and early-payment discount what-if
 * savings strictly via decimal.js at each currency's ISO 4217 minor-unit precision.
 */
export function computeSelectedCashOutPlan(
  items: readonly SupplierPayable[],
  selectedIds: ReadonlySet<string>,
  discountPctRaw: string,
  preferredCurrency?: string,
): SelectedCashOutPlan {
  const parsedDiscount = parseEarlyDiscountPercent(discountPctRaw);
  const effectiveDiscount = parsedDiscount.valid ? parsedDiscount.decimal : ZERO;

  interface PlanAccumulator {
    count: number;
    gross: DecimalValue;
    savings: DecimalValue;
    net: DecimalValue;
    changedAccountCount: number;
    blockedCount: number;
  }

  const map = new Map<string, PlanAccumulator>();
  let selectedCount = 0;
  let changedAccountCount = 0;
  let blockedCount = 0;

  for (const item of items) {
    if (!selectedIds.has(item.purchaseDocumentId)) continue;
    selectedCount += 1;
    const currency = normalizeCurrencyCode(item.currency);
    const { gross, savings, net } = computeBillDiscountBreakdown(
      item.amount,
      currency,
      effectiveDiscount,
    );
    const isChanged = item.accountChangedOn !== null;
    const isBlocked = item.account !== 'ready';
    if (isChanged) changedAccountCount += 1;
    if (isBlocked) blockedCount += 1;

    let acc = map.get(currency);
    if (!acc) {
      acc = {
        count: 0,
        gross: ZERO,
        savings: ZERO,
        net: ZERO,
        changedAccountCount: 0,
        blockedCount: 0,
      };
      map.set(currency, acc);
    }
    acc.count += 1;
    acc.gross = acc.gross.plus(gross);
    acc.savings = acc.savings.plus(savings);
    acc.net = acc.net.plus(net);
    if (isChanged) acc.changedAccountCount += 1;
    if (isBlocked) acc.blockedCount += 1;
  }

  const currencies = [...map.keys()].sort((a, b) => compareCurrencies(a, b, preferredCurrency));
  const byCurrency: SelectedCashOutCurrencyTotal[] = currencies.map((currency) => {
    const acc = map.get(currency)!;
    return {
      currency,
      minorUnits: getCurrencyMinorUnits(currency),
      count: acc.count,
      grossTotal: formatCurrencyDecimal(acc.gross, currency),
      discountSavings: formatCurrencyDecimal(acc.savings, currency),
      netCashOut: formatCurrencyDecimal(acc.net, currency),
      changedAccountCount: acc.changedAccountCount,
      blockedCount: acc.blockedCount,
    };
  });

  return {
    selectedCount,
    discountPercent: parsedDiscount.normalized,
    discountValid: parsedDiscount.valid,
    changedAccountCount,
    blockedCount,
    currencies,
    byCurrency,
  };
}

/**
 * Validates whether a set of approved supplier payments shares a single currency before bank-file download.
 */
export function validatePaymentBatchCurrencyMix(
  payments: readonly Pick<SupplierPayment, 'currency'>[],
  preferredCurrency?: string,
): PaymentBatchCurrencyMixValidation {
  const seen = new Set<string>();
  for (const payment of payments) {
    seen.add(normalizeCurrencyCode(payment.currency));
  }
  const currencies = [...seen].sort((a, b) => compareCurrencies(a, b, preferredCurrency));
  const isMixedCurrency = currencies.length > 1;
  return {
    valid: !isMixedCurrency,
    isMixedCurrency,
    currencies,
    currencyCount: currencies.length,
  };
}

/**
 * Summarizes an approved supplier payment set (either picked payments or all approved payments)
 * by currency using decimal.js, tracking active 24h holds, prior exports, and mixed-currency status.
 */
export function summarizeApprovedPaymentBatch(
  payments: readonly SupplierPayment[],
  pickedIds?: ReadonlySet<string> | undefined,
  nowMs: number = Date.now(),
  preferredCurrency?: string,
): ApprovedPaymentBatchSummary {
  const target = pickedIds ? payments.filter((p) => pickedIds.has(p.id)) : payments;

  interface BatchAccumulator {
    count: number;
    total: DecimalValue;
    heldCount: number;
    exportedCount: number;
  }

  const map = new Map<string, BatchAccumulator>();
  let heldCount = 0;
  let exportedCount = 0;

  for (const payment of target) {
    const currency = normalizeCurrencyCode(payment.currency);
    const amount = parseFiniteDecimal(payment.amount) ?? ZERO;
    const isHeld =
      payment.payableAfter !== null && Number.isFinite(Date.parse(payment.payableAfter))
        ? Date.parse(payment.payableAfter) > nowMs
        : false;
    const isExported = payment.exportedAt !== null;
    if (isHeld) heldCount += 1;
    if (isExported) exportedCount += 1;

    let acc = map.get(currency);
    if (!acc) {
      acc = { count: 0, total: ZERO, heldCount: 0, exportedCount: 0 };
      map.set(currency, acc);
    }
    acc.count += 1;
    acc.total = acc.total.plus(amount);
    if (isHeld) acc.heldCount += 1;
    if (isExported) acc.exportedCount += 1;
  }

  const currencies = [...map.keys()].sort((a, b) => compareCurrencies(a, b, preferredCurrency));
  const byCurrency: ApprovedBatchCurrencyTotal[] = currencies.map((currency) => {
    const acc = map.get(currency)!;
    return {
      currency,
      minorUnits: getCurrencyMinorUnits(currency),
      count: acc.count,
      totalAmount: formatCurrencyDecimal(acc.total, currency),
      heldCount: acc.heldCount,
      exportedCount: acc.exportedCount,
    };
  });

  return {
    selectedCount: target.length,
    currencies,
    isMixedCurrency: currencies.length > 1,
    byCurrency,
    heldCount,
    exportedCount,
    hasNonVnd: currencies.some((code) => code !== 'VND'),
  };
}

/**
 * Neutralizes spreadsheet formula injection (=, +, -, @, \t, \r, \n) both at index 0
 * and after leading whitespace or invisible Unicode control/format/filler characters.
 */
export function neutralizeSupplierPlannerCsvFormula(raw: string): string {
  if (raw.length === 0) return '';
  if (
    FORMULA_INJECTION_PREFIX_RE.test(raw) ||
    FORMULA_INJECTION_PREFIX_RE.test(raw.trimStart()) ||
    FORMULA_INJECTION_PREFIX_RE.test(raw.replace(LEADING_WHITESPACE_AND_INVISIBLE_RE, ''))
  ) {
    return `'${raw}`;
  }
  return raw;
}

/** Neutralizes formula prefixes and quotes every text cell per RFC 4180. */
export function escapeSupplierPlannerCsvCell(raw: string | null | undefined): string {
  const safe = neutralizeSupplierPlannerCsvFormula(raw ?? '');
  return `"${safe.replaceAll('"', '""')}"`;
}

/** Formats a numeric cell via decimal.js (zero JS float math), neutralizing non-numeric input. */
export function formatSupplierPlannerDecimalCell(
  raw: string | null | undefined,
  currency?: string,
): string {
  if (raw === null || raw === undefined) return '';
  const trimmed = raw.trim();
  if (trimmed === '') return '';
  const dec = parseFiniteDecimal(trimmed);
  if (!dec) {
    return escapeSupplierPlannerCsvCell(raw);
  }
  const canonical = currency
    ? formatCurrencyDecimal(dec, currency)
    : dec.isZero()
      ? '0'
      : dec.toFixed();
  return SAFE_DECIMAL_RE.test(canonical) ? canonical : escapeSupplierPlannerCsvCell(raw);
}

/**
 * Fail-closed last4-only sanitizer: strictly emits either 4 ASCII digits or '****'.
 * Never allows raw bank account numbers or longer digit strings into any CSV export.
 */
export function sanitizeAccountLast4Cell(raw: string | null | undefined): string {
  const trimmed = (raw ?? '').trim();
  return STRICT_LAST4_RE.test(trimmed) ? trimmed : '****';
}

function resolveSafeCsvDisplayText(raw: string | null | undefined, fallback: string): string {
  const value = raw ?? '';
  const trimmed = value.trim();
  if (!trimmed || RAW_UUID_RE.test(trimmed)) return fallback;
  if (
    FORMULA_INJECTION_PREFIX_RE.test(value) ||
    FORMULA_INJECTION_PREFIX_RE.test(trimmed) ||
    FORMULA_INJECTION_PREFIX_RE.test(value.replace(LEADING_WHITESPACE_AND_INVISIBLE_RE, ''))
  ) {
    return value;
  }
  return trimmed;
}

function extractIsoDate(raw: string | null | undefined): string {
  const trimmed = (raw ?? '').trim();
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(trimmed);
  return match ? match[1]! : trimmed;
}

/**
 * Builds a formula-safe UTF-8 BOM RFC 4180 CRLF CSV for the AP Cash-Out Planner.
 * Strictly contains invoice/supplier planning facts (never raw bank account numbers).
 */
export function buildSupplierPayablesPlanCsv(input: {
  items: readonly SupplierPayable[];
  selectedIds?: ReadonlySet<string> | undefined;
  discountPctRaw?: string | undefined;
  hasMore?: boolean | undefined;
  loadedTotal?: number | undefined;
  labels: SupplierPayablesPlanCsvLabels;
}): string {
  const { items, selectedIds, hasMore, loadedTotal, labels } = input;
  const parsedDiscount = parseEarlyDiscountPercent(input.discountPctRaw ?? '0');
  const discountDec = parsedDiscount.valid ? parsedDiscount.decimal : ZERO;

  const headerCells = [
    labels.headers.supplier,
    labels.headers.invoiceNumber,
    labels.headers.invoiceDate,
    labels.headers.currency,
    labels.headers.amount,
    labels.headers.earlyDiscountPct,
    labels.headers.discountSavings,
    labels.headers.netCashOut,
    labels.headers.readiness,
    labels.headers.accountChangedOn,
    labels.headers.selected,
  ];
  const lines: string[] = [headerCells.map(escapeSupplierPlannerCsvCell).join(',')];

  for (const item of items) {
    const currency = normalizeCurrencyCode(item.currency);
    const readiness = classifySupplierPayableReadiness(item);
    const isSelected = selectedIds ? selectedIds.has(item.purchaseDocumentId) : false;
    const breakdown = computeBillDiscountBreakdown(item.amount, currency, discountDec);

    lines.push(
      [
        escapeSupplierPlannerCsvCell(
          resolveSafeCsvDisplayText(item.partyName, labels.unnamedSupplier),
        ),
        escapeSupplierPlannerCsvCell(resolveSafeCsvDisplayText(item.invoiceNumber, '')),
        escapeSupplierPlannerCsvCell(extractIsoDate(item.invoiceDate)),
        escapeSupplierPlannerCsvCell(currency),
        formatSupplierPlannerDecimalCell(breakdown.gross.toFixed(), currency),
        formatSupplierPlannerDecimalCell(parsedDiscount.normalized),
        formatSupplierPlannerDecimalCell(breakdown.savings.toFixed(), currency),
        formatSupplierPlannerDecimalCell(breakdown.net.toFixed(), currency),
        escapeSupplierPlannerCsvCell(labels.readiness[readiness]),
        escapeSupplierPlannerCsvCell(item.accountChangedOn ? extractIsoDate(item.accountChangedOn) : ''),
        escapeSupplierPlannerCsvCell(isSelected ? labels.yes : labels.no),
      ].join(','),
    );
  }

  if (hasMore) {
    lines.push(
      [
        escapeSupplierPlannerCsvCell(labels.truncatedRowLabel),
        '',
        '',
        '',
        '',
        '',
        '',
        '',
        escapeSupplierPlannerCsvCell(labels.truncatedDetail(loadedTotal ?? items.length)),
        '',
        '',
      ].join(','),
    );
  }

  return `${SUPPLIER_PLANNER_CSV_UTF8_BOM}${lines.join('\r\n')}\r\n`;
}

/**
 * Builds a formula-safe UTF-8 BOM RFC 4180 CRLF CSV for Approved Supplier Payments.
 * Strictly outputs last4 only (NEVER raw bank account numbers) and guards against raw UUIDs.
 */
export function buildApprovedPaymentBatchCsv(input: {
  payments: readonly SupplierPayment[];
  names: ReadonlyMap<string, string>;
  selectedIds?: ReadonlySet<string> | undefined;
  nowMs?: number | undefined;
  formatHoldUntil?: ((iso: string) => string) | undefined;
  labels: ApprovedPaymentBatchCsvLabels;
}): string {
  const { payments, names, selectedIds, formatHoldUntil, labels } = input;
  const nowMs = input.nowMs ?? Date.now();

  const headerCells = [
    labels.headers.supplier,
    labels.headers.bank,
    labels.headers.accountLast4,
    labels.headers.currency,
    labels.headers.amount,
    labels.headers.holdStatus,
    labels.headers.exportStatus,
    labels.headers.confirmationStatus,
    labels.headers.approvedDate,
    labels.headers.selected,
  ];
  const lines: string[] = [headerCells.map(escapeSupplierPlannerCsvCell).join(',')];

  for (const payment of payments) {
    const currency = normalizeCurrencyCode(payment.currency);
    const supplierName = resolveSafeCsvDisplayText(
      names.get(payment.partyId),
      labels.unnamedSupplier,
    );
    const isHeld =
      payment.payableAfter !== null && Number.isFinite(Date.parse(payment.payableAfter))
        ? Date.parse(payment.payableAfter) > nowMs
        : false;
    const holdText =
      isHeld && payment.payableAfter !== null
        ? labels.holdActive(formatHoldUntil ? formatHoldUntil(payment.payableAfter) : payment.payableAfter)
        : labels.holdReady;
    const exportText =
      payment.exportedAt !== null
        ? labels.exportedTimes(payment.exportCount > 0 ? payment.exportCount : 1)
        : labels.notExported;
    const confirmText =
      payment.confirmedAt !== null && payment.confirmedChannel !== null
        ? labels.confirmChannels[payment.confirmedChannel]
        : labels.unconfirmed;
    const isSelected = selectedIds ? selectedIds.has(payment.id) : false;

    lines.push(
      [
        escapeSupplierPlannerCsvCell(supplierName),
        escapeSupplierPlannerCsvCell(resolveSafeCsvDisplayText(payment.bankName, '')),
        escapeSupplierPlannerCsvCell(sanitizeAccountLast4Cell(payment.last4)),
        escapeSupplierPlannerCsvCell(currency),
        formatSupplierPlannerDecimalCell(payment.amount, currency),
        escapeSupplierPlannerCsvCell(holdText),
        escapeSupplierPlannerCsvCell(exportText),
        escapeSupplierPlannerCsvCell(confirmText),
        escapeSupplierPlannerCsvCell(extractIsoDate(payment.approvedAt)),
        escapeSupplierPlannerCsvCell(isSelected ? labels.yes : labels.no),
      ].join(','),
    );
  }

  return `${SUPPLIER_PLANNER_CSV_UTF8_BOM}${lines.join('\r\n')}\r\n`;
}

function sanitizeFilenameSegment(
  raw: string | null | undefined,
  fallback: string,
  maxLength = 48,
): string {
  const withoutInvisible = (raw ?? '').replace(INVISIBLE_FILENAME_CHARS_RE, '');
  const cleaned = withoutInvisible
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength)
    .replace(/-+$/g, '');
  return cleaned || fallback;
}

export function sanitizeSupplierPlannerCsvFilename(
  rawFilename: string,
  fallbackBase = 'supplier-payment-plan',
): string {
  const withoutExt = rawFilename.replace(/\.csv$/i, '');
  const base = sanitizeFilenameSegment(withoutExt, fallbackBase, 120);
  return sanitizeDownloadFilename(`${base}.csv`);
}

export function supplierPayablesPlanCsvFilename(options: {
  orgSlug?: string | undefined;
  readiness?: SupplierPayableReadinessFilter | undefined;
  currency?: string | undefined;
  partial?: boolean | undefined;
}): string {
  const slugSegment = options.orgSlug ? sanitizeFilenameSegment(options.orgSlug, '') : '';
  const readinessSegment =
    options.readiness && options.readiness !== 'all'
      ? sanitizeFilenameSegment(options.readiness, '')
      : '';
  const currencySegment =
    options.currency && options.currency !== 'ALL'
      ? sanitizeFilenameSegment(options.currency, '')
      : '';
  const partialSegment = options.partial ? 'partial' : '';

  const parts = [
    slugSegment,
    'ap-cash-out-plan',
    readinessSegment,
    currencySegment,
    partialSegment,
  ].filter((part) => part.length > 0);
  return sanitizeSupplierPlannerCsvFilename(`${parts.join('-')}.csv`, 'ap-cash-out-plan');
}

export function approvedPaymentBatchCsvFilename(options: {
  orgSlug?: string | undefined;
  currency?: string | undefined;
  selectedOnly?: boolean | undefined;
}): string {
  const slugSegment = options.orgSlug ? sanitizeFilenameSegment(options.orgSlug, '') : '';
  const currencySegment = options.currency ? sanitizeFilenameSegment(options.currency, '') : '';
  const scopeSegment = options.selectedOnly ? 'selected' : 'all';

  const parts = [
    slugSegment,
    'approved-payment-batch',
    currencySegment,
    scopeSegment,
  ].filter((part) => part.length > 0);
  return sanitizeSupplierPlannerCsvFilename(`${parts.join('-')}.csv`, 'approved-payment-batch');
}

function revokeObjectUrlSafely(url: string): void {
  if (typeof URL !== 'undefined' && URL !== null && typeof URL.revokeObjectURL === 'function') {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // Best-effort cleanup.
    }
  }
}

/**
 * Triggers a browser CSV download with sanitized filename and deferred Blob URL cleanup.
 */
export function downloadSupplierPlannerCsv(filename: string, csvContent: string): boolean {
  if (
    typeof document === 'undefined' ||
    document === null ||
    typeof document.createElement !== 'function' ||
    !document.body ||
    typeof document.body.appendChild !== 'function' ||
    typeof URL === 'undefined' ||
    URL === null ||
    typeof URL.createObjectURL !== 'function'
  ) {
    return false;
  }

  const safeFilename = sanitizeSupplierPlannerCsvFilename(filename);
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  let anchor: HTMLAnchorElement | null = null;
  let clicked = false;
  let revokeScheduled = false;

  try {
    anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = safeFilename;
    anchor.rel = 'noopener noreferrer';
    if (anchor.style && typeof anchor.style === 'object') {
      anchor.style.display = 'none';
    }
    document.body.appendChild(anchor);
    anchor.click();
    clicked = true;
    return true;
  } finally {
    try {
      if (anchor && typeof anchor.remove === 'function') {
        anchor.remove();
      } else if (anchor?.parentNode && typeof anchor.parentNode.removeChild === 'function') {
        anchor.parentNode.removeChild(anchor);
      }
    } catch {
      // Best-effort DOM cleanup so click errors are not masked.
    }
    if (clicked) {
      try {
        if (typeof setTimeout === 'function') {
          setTimeout(() => {
            revokeObjectUrlSafely(url);
          }, SUPPLIER_PLANNER_CSV_REVOKE_DELAY_MS);
          revokeScheduled = true;
        }
      } catch {
        // Fall through to immediate revoke below.
      }
    }
    if (!revokeScheduled) {
      revokeObjectUrlSafely(url);
    }
  }
}
