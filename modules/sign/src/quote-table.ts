// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic decimal.js quote table engine for eSign repeating .docx tables (#6721).
// Never uses JS floating-point arithmetic; neutralizes {{ and }} in text cells to block signing-tag injection.
import {
  CURRENCY_MINOR_UNITS,
  SIGN_QUOTE_TABLE_MAX_ROWS,
  type SignQuoteTableRowInput,
  type SignQuoteTableTotals,
} from '@ludy/kernel-contract';
import { DomainError } from '@ludy/kernel-runtime';
import { Decimal } from '@ludy/l10n-vn';

const DECIMAL_INPUT_RE = /^\d{1,16}(?:\.\d{1,4})?$/;
const CURRENCY_CODE_RE = /^[A-Z]{3}$/;
const INVISIBLE_CONTROL_RE = /(?![\t\n\r])\p{Cc}|\p{Cf}|[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/gu;
const HUNDRED = new Decimal(100);
type DecimalInstance = InstanceType<typeof Decimal>;

interface SignQuoteTableSummaryVariables {
  items_count: string;
  items_subtotal: string;
  items_vat_amount: string;
  items_grand_total: string;
  items_currency: string;
}

interface ComputedSignQuoteTable {
  rows: Array<Record<string, string>>;
  summaryVariables: SignQuoteTableSummaryVariables;
  totals: SignQuoteTableTotals;
}

function neutralizeQuoteText(raw: string, maxLen: number): string {
  let out = raw
    .normalize('NFC')
    .replace(INVISIBLE_CONTROL_RE, '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/ {2,}/g, ' ')
    .trim();
  while (out.includes('{{')) out = out.replace(/\{\{/g, '{ {');
  while (out.includes('}}')) out = out.replace(/\}\}/g, '} }');
  return out.length > maxLen ? out.slice(0, maxLen).trim() : out;
}

function parseStrictDecimal(raw: string, label: string): DecimalInstance {
  const trimmed = raw.trim();
  if (!DECIMAL_INPUT_RE.test(trimmed)) {
    throw new DomainError('SIGN_INVALID_MERGE_VARIABLE', 422, `Invalid decimal value for ${label}`);
  }
  const value = new Decimal(trimmed);
  if (!value.isFinite()) {
    throw new DomainError('SIGN_INVALID_MERGE_VARIABLE', 422, `Non-finite decimal value for ${label}`);
  }
  return value;
}

function formatTrimmedDecimal(value: DecimalInstance): string {
  const fixed = value.toFixed();
  if (!fixed.includes('.')) return fixed;
  return fixed.replace(/\.?0+$/, '');
}

function formatAmountDisplay(value: DecimalInstance, scale: number, currency: string): string {
  const fixed = value.toFixed(scale);
  const dotIdx = fixed.indexOf('.');
  const whole = dotIdx === -1 ? fixed : fixed.slice(0, dotIdx);
  const frac = dotIdx === -1 ? '' : fixed.slice(dotIdx + 1);
  if (currency === 'VND') {
    const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
    return frac.length > 0 ? `${grouped},${frac}` : grouped;
  }
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return frac.length > 0 ? `${grouped}.${frac}` : grouped;
}

export function computeSignQuoteTable(input: {
  rows: readonly SignQuoteTableRowInput[];
  currency?: string | undefined;
}): ComputedSignQuoteTable {
  if (input.rows.length > SIGN_QUOTE_TABLE_MAX_ROWS) {
    throw new DomainError(
      'SIGN_INVALID_MERGE_VARIABLE',
      422,
      `Quote table cannot exceed ${SIGN_QUOTE_TABLE_MAX_ROWS} rows`,
    );
  }

  const currency = (input.currency ?? 'VND').trim().toUpperCase();
  if (!CURRENCY_CODE_RE.test(currency)) {
    throw new DomainError('SIGN_INVALID_MERGE_VARIABLE', 422, 'Quote currency must be a 3-letter ISO code');
  }
  const scale = CURRENCY_MINOR_UNITS[currency] ?? 2;

  let subtotalAcc = new Decimal(0);
  let vatAcc = new Decimal(0);
  const renderedRows: Array<Record<string, string>> = [];

  for (let i = 0; i < input.rows.length; i += 1) {
    const row = input.rows[i]!;
    const rowNo = i + 1;
    const description = neutralizeQuoteText(row.description, 300);
    if (!description) {
      throw new DomainError('SIGN_INVALID_MERGE_VARIABLE', 422, `Row ${rowNo}: description is required`);
    }
    const unit = neutralizeQuoteText(row.unit ?? '', 40);
    const qty = parseStrictDecimal(row.quantity, `row ${rowNo} quantity`);
    if (qty.lte(0)) {
      throw new DomainError('SIGN_INVALID_MERGE_VARIABLE', 422, `Row ${rowNo}: quantity must be greater than 0`);
    }
    const unitPrice = parseStrictDecimal(row.unitPrice, `row ${rowNo} unitPrice`);
    if (unitPrice.lt(0)) {
      throw new DomainError('SIGN_INVALID_MERGE_VARIABLE', 422, `Row ${rowNo}: unitPrice must be >= 0`);
    }
    const discountPct = parseStrictDecimal(row.discountPercent ?? '0', `row ${rowNo} discountPercent`);
    if (discountPct.lt(0) || discountPct.gt(HUNDRED)) {
      throw new DomainError('SIGN_INVALID_MERGE_VARIABLE', 422, `Row ${rowNo}: discountPercent must be between 0 and 100`);
    }
    const vatPct = parseStrictDecimal(row.vatRate ?? '0', `row ${rowNo} vatRate`);
    if (vatPct.lt(0) || vatPct.gt(HUNDRED)) {
      throw new DomainError('SIGN_INVALID_MERGE_VARIABLE', 422, `Row ${rowNo}: vatRate must be between 0 and 100`);
    }

    const gross = qty.mul(unitPrice);
    const discount = gross.mul(discountPct).div(HUNDRED);
    const lineSubtotal = gross.sub(discount).toDecimalPlaces(scale, Decimal.ROUND_HALF_UP);
    const lineVat = lineSubtotal.mul(vatPct).div(HUNDRED).toDecimalPlaces(scale, Decimal.ROUND_HALF_UP);
    const lineTotal = lineSubtotal.add(lineVat).toDecimalPlaces(scale, Decimal.ROUND_HALF_UP);

    subtotalAcc = subtotalAcc.add(lineSubtotal);
    vatAcc = vatAcc.add(lineVat);

    renderedRows.push({
      no: String(rowNo),
      description,
      unit,
      qty: formatTrimmedDecimal(qty),
      unit_price: formatAmountDisplay(unitPrice.toDecimalPlaces(scale, Decimal.ROUND_HALF_UP), scale, currency),
      discount_percent: formatTrimmedDecimal(discountPct),
      vat_rate: formatTrimmedDecimal(vatPct),
      line_subtotal: formatAmountDisplay(lineSubtotal, scale, currency),
      line_vat: formatAmountDisplay(lineVat, scale, currency),
      line_total: formatAmountDisplay(lineTotal, scale, currency),
    });
  }

  const subtotal = subtotalAcc.toDecimalPlaces(scale, Decimal.ROUND_HALF_UP);
  const vatAmount = vatAcc.toDecimalPlaces(scale, Decimal.ROUND_HALF_UP);
  const grandTotal = subtotal.add(vatAmount).toDecimalPlaces(scale, Decimal.ROUND_HALF_UP);

  return {
    rows: renderedRows,
    summaryVariables: {
      items_count: String(renderedRows.length),
      items_subtotal: formatAmountDisplay(subtotal, scale, currency),
      items_vat_amount: formatAmountDisplay(vatAmount, scale, currency),
      items_grand_total: formatAmountDisplay(grandTotal, scale, currency),
      items_currency: currency,
    },
    totals: {
      subtotal: subtotal.toFixed(scale),
      vatAmount: vatAmount.toFixed(scale),
      grandTotal: grandTotal.toFixed(scale),
      rowCount: renderedRows.length,
      currency,
    },
  };
}
