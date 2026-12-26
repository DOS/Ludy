// SPDX-License-Identifier: AGPL-3.0-only
// Pure domain helpers for recurring customer invoice templates and per-period draft generation (Wave 25-5; Refs #12904).
// Uses decimal.js (@ludy/l10n-vn) across VND and Global ISO 4217 currencies. Zero DB or network calls.
import type {
  RecurringInvoiceFrequency,
  RecurringInvoiceGenerationStatus,
  RecurringInvoiceLineInput,
} from '@ludy/kernel-contract';
import { Decimal, money, normalizeVatRate, ratePercent, writtenVatRate } from '@ludy/l10n-vn';
import type { ComputedDraft, ComputedLine } from './einvoice-draft.ts';
import { CURRENCY_MINOR_UNITS, canonical, minorUnits } from './money.ts';

const MAX_TOTAL_EXCLUSIVE = new Decimal('1e15');
const QUARTER_START_MONTHS = new Set([1, 4, 7, 10]);

/** Number of calendar days in a YYYY-MM month (handles Gregorian leap years). */
export function daysInMonth(periodYm: string): number {
  const year = Number(periodYm.slice(0, 4));
  const month = Number(periodYm.slice(5, 7));
  if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) {
    throw new RangeError(`Invalid YYYY-MM period: ${periodYm}`);
  }
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/**
 * Clamps a template's day_of_month (1..31) to the last calendar day of `periodYm`
 * without drifting across months (e.g., day 31 -> 2026-02-28 in Feb, 2026-03-31 in Mar).
 */
export function clampDayToMonth(periodYm: string, dayOfMonth: number): string {
  const maxDay = daysInMonth(periodYm);
  const clamped = Math.max(1, Math.min(Math.trunc(dayOfMonth), maxDay));
  return `${periodYm}-${String(clamped).padStart(2, '0')}`;
}

/** True when a template frequency is due in the requested YYYY-MM month. */
export function isDueInPeriod(periodYm: string, frequency: RecurringInvoiceFrequency): boolean {
  if (frequency === 'monthly') return true;
  const month = Number(periodYm.slice(5, 7));
  return QUARTER_START_MONTHS.has(month);
}

/** Maps a generation row's linked e-invoice draft state to a template generation status. */
export function mapDraftStateToGenerationStatus(
  hasGeneration: boolean,
  draftState: string | null | undefined,
): RecurringInvoiceGenerationStatus {
  if (!hasGeneration) return 'not_generated';
  if (draftState === 'issued') return 'issued';
  if (draftState === 'pending' || draftState === 'submitting') return 'pending_approval';
  if (draftState === 'rejected' || draftState === 'failed') return 'rejected';
  return 'draft';
}

export type RecurringInvoiceLineError =
  | 'EMPTY'
  | 'DESCRIPTION_REQUIRED'
  | 'QUANTITY_INVALID'
  | 'PRICE_INVALID'
  | 'VAT_RATE_INVALID'
  | 'CURRENCY_UNSUPPORTED'
  | 'TOTAL_TOO_LARGE';

/**
 * Normalizes lines for storage and computes deterministic currency-scaled totals using decimal.js
 * across VND (0 minor units) and Global ISO 4217 currencies (e.g., USD/EUR/SGD 2 minor units, JPY 0).
 */
export function computeRecurringInvoiceLines(
  lines: readonly RecurringInvoiceLineInput[],
  currency = 'VND',
  options?: { international?: boolean },
): {
  normalized: RecurringInvoiceLineInput[];
  computed: ComputedDraft;
  error: RecurringInvoiceLineError | null;
} {
  if (lines.length === 0) {
    return {
      normalized: [],
      computed: { lines: [], subtotal: '0', vatAmount: '0', total: '0' },
      error: 'EMPTY',
    };
  }
  const normalizedCurrency = currency.trim().toUpperCase();
  if (!(normalizedCurrency in CURRENCY_MINOR_UNITS)) {
    return {
      normalized: [],
      computed: { lines: [], subtotal: '0', vatAmount: '0', total: '0' },
      error: 'CURRENCY_UNSUPPORTED',
    };
  }
  const scale = minorUnits(normalizedCurrency);
  const normalized: RecurringInvoiceLineInput[] = [];
  const computedLines: ComputedLine[] = [];
  let subtotal = money(0);
  let vatTotal = money(0);

  for (const line of lines) {
    const description = line.description.trim();
    if (description.length === 0) {
      return {
        normalized: [],
        computed: { lines: [], subtotal: '0', vatAmount: '0', total: '0' },
        error: 'DESCRIPTION_REQUIRED',
      };
    }
    const qty = money(line.quantity);
    if (!qty.isFinite() || qty.lte(0)) {
      return {
        normalized: [],
        computed: { lines: [], subtotal: '0', vatAmount: '0', total: '0' },
        error: 'QUANTITY_INVALID',
      };
    }
    const price = money(line.unitPrice);
    if (!price.isFinite() || price.lt(0)) {
      return {
        normalized: [],
        computed: { lines: [], subtotal: '0', vatAmount: '0', total: '0' },
        error: 'PRICE_INVALID',
      };
    }
    const vatRate = options?.international
      ? (normalizeVatRate(line.vatRate) ?? writtenVatRate(line.vatRate))
      : normalizeVatRate(line.vatRate);
    if (!vatRate) {
      return {
        normalized: [],
        computed: { lines: [], subtotal: '0', vatAmount: '0', total: '0' },
        error: 'VAT_RATE_INVALID',
      };
    }
    const unit = line.unit && line.unit.trim() !== '' ? line.unit.trim() : null;
    const item: RecurringInvoiceLineInput = {
      description,
      unit,
      quantity: qty.toFixed(),
      unitPrice: price.toFixed(),
      vatRate,
    };
    const amount = qty.times(price).toDecimalPlaces(scale, Decimal.ROUND_HALF_UP);
    const vatAmount = amount.times(ratePercent(vatRate)).dividedBy(100).toDecimalPlaces(scale, Decimal.ROUND_HALF_UP);
    subtotal = subtotal.plus(amount);
    vatTotal = vatTotal.plus(vatAmount);
    normalized.push(item);
    computedLines.push({
      ...item,
      unit,
      amount: canonical(amount),
      vatAmount: canonical(vatAmount),
    });
  }

  const computed: ComputedDraft = {
    lines: computedLines,
    subtotal: canonical(subtotal),
    vatAmount: canonical(vatTotal),
    total: canonical(subtotal.plus(vatTotal)),
  };
  const allAmounts = [
    computed.subtotal,
    computed.vatAmount,
    computed.total,
    ...computed.lines.flatMap((l) => [l.amount, l.vatAmount]),
  ];
  if (allAmounts.some((v) => money(v).abs().greaterThanOrEqualTo(MAX_TOTAL_EXCLUSIVE))) {
    return { normalized, computed, error: 'TOTAL_TOO_LARGE' };
  }
  return { normalized, computed, error: null };
}

/** Parses stored lines_json from DB (accepting camelCase or snake_case keys) into RecurringInvoiceLineInput[]. */
export function parseStoredRecurringInvoiceLines(raw: unknown): RecurringInvoiceLineInput[] {
  const arr = typeof raw === 'string' ? (JSON.parse(raw) as unknown) : raw;
  if (!Array.isArray(arr)) return [];
  const out: RecurringInvoiceLineInput[] = [];
  for (const item of arr) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const description = typeof rec.description === 'string' ? rec.description.trim() : '';
    if (!description) continue;
    const unit = typeof rec.unit === 'string' && rec.unit.trim() !== '' ? rec.unit.trim() : null;
    const quantity = typeof rec.quantity === 'string' ? rec.quantity : String(rec.quantity ?? '1');
    const rawPrice = rec.unitPrice ?? rec.unit_price ?? '0';
    const unitPrice = typeof rawPrice === 'string' ? rawPrice : String(rawPrice);
    const rawVat = rec.vatRate ?? rec.vat_rate ?? '10%';
    const vatRate = typeof rawVat === 'string' ? rawVat : String(rawVat);
    out.push({ description, unit, quantity, unitPrice, vatRate });
  }
  return out;
}
