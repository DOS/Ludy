// SPDX-License-Identifier: AGPL-3.0-only
// Pure domain types, strict JSON-only parsers, and bounded in-memory TTL cache for the Multi-Bank & SBV FX Rate Lookup Hub (#7912).
// Honors T12 (zero XML/HTML parsing in the kernel): every feed is parsed strictly as JSON via parseJsonKeepingNumbers and
// every parsed rate is validated through checkRate() / decimal.js (@ludy/l10n-vn) as a canonical positive decimal string.
import { Decimal, money } from '@ludy/l10n-vn';
import { BOOK_CURRENCY, checkRate } from './foreign-currency.ts';
import { MoneyError, canonical } from './money.ts';
import { parseJsonKeepingNumbers } from './portal-api.ts';

export const FX_RATE_SOURCES = ['vietcombank', 'bidv', 'sbv'] as const;
export type FxRateSource = (typeof FX_RATE_SOURCES)[number];

export interface FxRateQuote {
  readonly currency: string;
  readonly buyCash: string | null;
  readonly buyTransfer: string | null;
  readonly sell: string | null;
  readonly mid: string | null;
  readonly source: FxRateSource;
  readonly effectiveDate: string | null;
}

export interface FxRateFeedResult {
  readonly source: FxRateSource;
  readonly effectiveDate: string | null;
  readonly rates: readonly FxRateQuote[];
}

export type FxRateParseErrorCode = 'MALFORMED_PAYLOAD' | 'INVALID_RATE' | 'EMPTY_FEED';

export class FxRateParseError extends Error {
  readonly code: FxRateParseErrorCode;
  constructor(code: FxRateParseErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = 'FxRateParseError';
    this.code = code;
  }
}

const ISO_CURRENCY = /^[A-Z]{3}$/;
const GROUPED_THOUSANDS = /^\d{1,3}(,\d{3})+(\.\d+)?$/;
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})/;
const SLASH_DATE = /^(\d{1,2})\/(\d{1,2})\/(\d{4})/;

export function normalizeCurrencyCode(raw: unknown, bookCurrency: string = BOOK_CURRENCY): string | null {
  if (typeof raw !== 'string') return null;
  const code = raw.trim().toUpperCase();
  const book = bookCurrency.trim().toUpperCase();
  if (!ISO_CURRENCY.test(code) || code === book) return null;
  return code;
}

// Parses a bank rate cell into a canonical positive decimal string, or null when the bank explicitly leaves a leg blank ("", "-", "N/A").
// Any negative, zero, NaN, Infinity, non-numeric, or out-of-scale value throws FxRateParseError fail-closed.
export function parseRateValue(raw: unknown, context: string): string | null {
  if (raw === null || raw === undefined) return null;
  let cleaned: string;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) {
      throw new FxRateParseError('INVALID_RATE', `${context}: non-finite numeric rate`);
    }
    cleaned = String(raw);
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed === '' || trimmed === '-' || trimmed.toUpperCase() === 'N/A') {
      return null;
    }
    cleaned = GROUPED_THOUSANDS.test(trimmed) ? trimmed.replace(/,/g, '') : trimmed;
  } else {
    throw new FxRateParseError('INVALID_RATE', `${context}: unsupported rate value type`);
  }

  try {
    return canonical(checkRate(cleaned));
  } catch (error) {
    if (error instanceof MoneyError) {
      throw new FxRateParseError('INVALID_RATE', `${context}: ${error.message}`);
    }
    throw error;
  }
}

function computeMidRate(buyCash: string | null, buyTransfer: string | null, sell: string | null): string | null {
  const buy = buyTransfer ?? buyCash;
  if (buy === null || sell === null) return null;
  const avg = money(buy).plus(money(sell)).dividedBy(2).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
  return canonical(checkRate(canonical(avg)));
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function isValidYmd(year: number, month: number, day: number): boolean {
  if (year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day;
}

function formatYmd(year: number, month: number, day: number): string | null {
  return isValidYmd(year, month, day) ? `${year}-${pad2(month)}-${pad2(day)}` : null;
}

// Parses YYYY-MM-DD, MM/DD/YYYY (Vietcombank), or DD/MM/YYYY (BIDV/SBV) into YYYY-MM-DD.
export function parseEffectiveDate(raw: unknown, order: 'mdy' | 'dmy'): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  const iso = ISO_DATE.exec(trimmed);
  if (iso) {
    return formatYmd(Number(iso[1]), Number(iso[2]), Number(iso[3]));
  }
  const slash = SLASH_DATE.exec(trimmed);
  if (slash) {
    const first = Number(slash[1]);
    const second = Number(slash[2]);
    const year = Number(slash[3]);
    if (order === 'mdy') {
      return formatYmd(year, first, second) ?? formatYmd(year, second, first);
    }
    return formatYmd(year, second, first) ?? formatYmd(year, first, second);
  }
  return null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function parseJsonObject(raw: string, label: string): Record<string, unknown> {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new FxRateParseError('MALFORMED_PAYLOAD', `${label} payload is empty`);
  }
  let parsed: unknown;
  try {
    parsed = parseJsonKeepingNumbers(raw);
  } catch {
    throw new FxRateParseError('MALFORMED_PAYLOAD', `${label} payload is not valid JSON`);
  }
  const root = asRecord(parsed);
  if (root === null) {
    throw new FxRateParseError('MALFORMED_PAYLOAD', `${label} JSON root must be an object`);
  }
  return root;
}

// Strict JSON-only parser for Vietcombank's public daily FX rate API (https://www.vietcombank.com.vn/api/exchangerates).
export function parseVietcombankJson(raw: string): FxRateFeedResult {
  const root = parseJsonObject(raw, 'Vietcombank');
  const effectiveDate =
    parseEffectiveDate(root.Date, 'mdy') ??
    parseEffectiveDate(root.UpdatedDate, 'mdy') ??
    parseEffectiveDate(root.effectiveDate, 'dmy') ??
    parseEffectiveDate(root.date, 'dmy');

  const rows = Array.isArray(root.Data)
    ? root.Data
    : Array.isArray(root.data)
      ? root.data
      : Array.isArray(root.rates)
        ? root.rates
        : null;
  if (rows === null) {
    throw new FxRateParseError('MALFORMED_PAYLOAD', 'Vietcombank payload missing Data/data/rates array');
  }

  const seen = new Set<string>();
  const rates: FxRateQuote[] = [];
  for (const item of rows) {
    const row = asRecord(item);
    if (row === null) {
      throw new FxRateParseError('MALFORMED_PAYLOAD', 'Vietcombank rate row must be an object');
    }
    const currency = normalizeCurrencyCode(row.currencyCode ?? row.CurrencyCode ?? row.currency ?? row.code);
    if (currency === null || seen.has(currency)) continue;

    const buyCash = parseRateValue(row.cash ?? row.Cash ?? row.buyCash ?? row.buy, `vietcombank:${currency}:buyCash`);
    const buyTransfer = parseRateValue(row.transfer ?? row.Transfer ?? row.buyTransfer, `vietcombank:${currency}:buyTransfer`);
    const sell = parseRateValue(row.sell ?? row.Sell, `vietcombank:${currency}:sell`);
    if (buyCash === null && buyTransfer === null && sell === null) continue;

    seen.add(currency);
    rates.push({
      currency,
      buyCash,
      buyTransfer,
      sell,
      mid: computeMidRate(buyCash, buyTransfer, sell),
      source: 'vietcombank',
      effectiveDate,
    });
  }

  if (rates.length === 0) {
    throw new FxRateParseError('EMPTY_FEED', 'Vietcombank feed contained no valid FX quotes');
  }
  return { source: 'vietcombank', effectiveDate, rates };
}

// Strict JSON-only parser for BIDV's public daily FX rate payload.
export function parseBidvPayload(raw: string): FxRateFeedResult {
  const root = parseJsonObject(raw, 'BIDV');
  const effectiveDate =
    parseEffectiveDate(root.effectiveDate, 'dmy') ??
    parseEffectiveDate(root.date, 'dmy') ??
    parseEffectiveDate(root.hour, 'dmy');

  const rows = Array.isArray(root.data) ? root.data : Array.isArray(root.rates) ? root.rates : null;
  if (rows === null) {
    throw new FxRateParseError('MALFORMED_PAYLOAD', 'BIDV payload missing data/rates array');
  }

  const seen = new Set<string>();
  const rates: FxRateQuote[] = [];
  for (const item of rows) {
    const row = asRecord(item);
    if (row === null) {
      throw new FxRateParseError('MALFORMED_PAYLOAD', 'BIDV rate row must be an object');
    }
    const currency = normalizeCurrencyCode(row.currency ?? row.currencyCode ?? row.code);
    if (currency === null || seen.has(currency)) continue;

    const buyCash = parseRateValue(row.muaTm ?? row.buyCash ?? row.buy, `bidv:${currency}:buyCash`);
    const buyTransfer = parseRateValue(row.muaCk ?? row.buyTransfer ?? row.transfer, `bidv:${currency}:buyTransfer`);
    const sell = parseRateValue(row.ban ?? row.sell, `bidv:${currency}:sell`);
    if (buyCash === null && buyTransfer === null && sell === null) continue;

    seen.add(currency);
    rates.push({
      currency,
      buyCash,
      buyTransfer,
      sell,
      mid: computeMidRate(buyCash, buyTransfer, sell),
      source: 'bidv',
      effectiveDate,
    });
  }

  if (rates.length === 0) {
    throw new FxRateParseError('EMPTY_FEED', 'BIDV feed contained no valid FX quotes');
  }
  return { source: 'bidv', effectiveDate, rates };
}

// Strict JSON-only parser for SBV central rate JSON payloads. Non-JSON responses (HTML/XML) are rejected fail-closed.
export function parseSbvPayload(raw: string): FxRateFeedResult {
  const root = parseJsonObject(raw, 'SBV');
  const effectiveDate =
    parseEffectiveDate(root.effectiveDate, 'dmy') ??
    parseEffectiveDate(root.date, 'dmy') ??
    parseEffectiveDate(root.updatedAt, 'dmy');

  const seen = new Set<string>();
  const rates: FxRateQuote[] = [];

  if (root.centralRate !== undefined || root.rate !== undefined) {
    const central = parseRateValue(root.centralRate ?? root.rate, 'sbv:USD:mid');
    if (central !== null) {
      seen.add('USD');
      rates.push({
        currency: 'USD',
        buyCash: null,
        buyTransfer: null,
        sell: null,
        mid: central,
        source: 'sbv',
        effectiveDate,
      });
    }
  }

  const list = Array.isArray(root.rates) ? root.rates : Array.isArray(root.data) ? root.data : [];
  for (const item of list) {
    const row = asRecord(item);
    if (row === null) {
      throw new FxRateParseError('MALFORMED_PAYLOAD', 'SBV rate row must be an object');
    }
    const currency = normalizeCurrencyCode(row.currency ?? row.currencyCode ?? row.code);
    if (currency === null || seen.has(currency)) continue;
    const mid = parseRateValue(row.mid ?? row.centralRate ?? row.rate, `sbv:${currency}:mid`);
    if (mid === null) continue;
    seen.add(currency);
    rates.push({
      currency,
      buyCash: null,
      buyTransfer: null,
      sell: null,
      mid,
      source: 'sbv',
      effectiveDate,
    });
  }

  if (rates.length === 0) {
    throw new FxRateParseError('EMPTY_FEED', 'SBV JSON payload contained no valid FX quotes');
  }
  return { source: 'sbv', effectiveDate, rates };
}

export const FX_RATE_CACHE_MAX_ENTRIES = 64;
export const FX_RATE_FRESH_TTL_MS = 30 * 60 * 1000;
export const FX_RATE_STALE_TTL_MS = 24 * 60 * 60 * 1000;

export interface FxRateCacheValue {
  readonly source: FxRateSource;
  readonly effectiveDate: string | null;
  readonly fetchedAt: string;
  readonly rates: readonly FxRateQuote[];
}

export interface FxRateCacheEntry extends FxRateCacheValue {
  readonly storedAtMs: number;
}

export interface FxRateCacheLookup {
  readonly entry: FxRateCacheEntry;
  readonly stale: boolean;
}

export interface FxRateMemoryCacheOptions {
  readonly maxEntries?: number;
  readonly freshTtlMs?: number;
  readonly staleTtlMs?: number;
}

// Bounded in-memory TTL cache with 30-min fresh window and 24-hour stale fallback window.
export class FxRateMemoryCache {
  readonly maxEntries: number;
  readonly freshTtlMs: number;
  readonly staleTtlMs: number;
  readonly #entries = new Map<string, FxRateCacheEntry>();

  constructor(options: FxRateMemoryCacheOptions = {}) {
    this.maxEntries = Math.max(1, options.maxEntries ?? FX_RATE_CACHE_MAX_ENTRIES);
    this.freshTtlMs = Math.max(0, options.freshTtlMs ?? FX_RATE_FRESH_TTL_MS);
    this.staleTtlMs = Math.max(this.freshTtlMs, options.staleTtlMs ?? FX_RATE_STALE_TTL_MS);
  }

  get(key: string, nowMs: number = Date.now()): FxRateCacheLookup | null {
    const entry = this.#entries.get(key);
    if (entry === undefined) return null;
    const ageMs = nowMs - entry.storedAtMs;
    if (ageMs < 0 || ageMs > this.staleTtlMs) {
      this.#entries.delete(key);
      return null;
    }
    return { entry, stale: ageMs > this.freshTtlMs };
  }

  set(key: string, value: FxRateCacheValue, nowMs: number = Date.now()): void {
    this.#pruneExpired(nowMs);
    if (this.#entries.has(key)) {
      this.#entries.delete(key);
    } else if (this.#entries.size >= this.maxEntries) {
      const oldestKey = this.#entries.keys().next().value;
      if (oldestKey !== undefined) {
        this.#entries.delete(oldestKey);
      }
    }
    this.#entries.set(key, { ...value, storedAtMs: nowMs });
  }

  delete(key: string): void {
    this.#entries.delete(key);
  }

  clear(): void {
    this.#entries.clear();
  }

  size(): number {
    return this.#entries.size;
  }

  #pruneExpired(nowMs: number): void {
    for (const [k, v] of this.#entries.entries()) {
      const ageMs = nowMs - v.storedAtMs;
      if (ageMs < 0 || ageMs > this.staleTtlMs) {
        this.#entries.delete(k);
      }
    }
  }
}
