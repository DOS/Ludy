// SPDX-License-Identifier: AGPL-3.0-only
// The deterministic part of a sales e-invoice draft (#2500, plan einvoice-issue.md section 8 step 2): the amounts of a draft from
// its lines (decimal arithmetic, never a typed total) and the checks Decree 254 Art. 10 and the provider's rules ask of it. Pure:
// no database, no provider. A failed check is a code on a field; nothing is sent either way.
import { nextStatutoryWorkingDay, type BuyerIdentityKind, type BuyerKind, type DraftIssue, type DraftIssueCode } from '@ludy/kernel-contract';
import { computeLineTotals, isCalendarDate, money, normalizeVatRate, parseTaxCode, parseVatRate, reducedRateApplies, sumLineTotals, tryComputeLineTotals } from '@ludy/l10n-vn';

export { normalizeVatRate };


export interface DraftLineInput {
  description: string;
  unit: string | null;
  quantity: string;
  unitPrice: string;
  vatRate: string;
}

export interface DraftBuyerInput {
  kind: BuyerKind;
  taxCode: string | null;
  name: string | null;
  address: string | null;
  email: string | null;
  // An individual's CCCD, passport or budget code (one); null for any other buyer. A passport carries the buyer's nationality (ISO alpha-2, #3709) and nothing else does.
  identity: { kind: BuyerIdentityKind; value: string; nationality?: string | null | undefined } | null;
}

export interface DraftInput {
  // The date the invoice is issued and printed.
  date: string;
  // The moment of the sale when it is not the invoice's day (#3535), and the person's reason when the invoice is late.
  saleDate: string | null;
  lateReason: string | null;
  currency: string;
  seriesId: string | null;
  buyer: DraftBuyerInput;
  lines: readonly DraftLineInput[];
  // An adjusting invoice (#2504): a unit price may be negative (a decrease) and no price may be zero, since each line is a difference.
  adjustment?: boolean;
  // The day the VAT rate of the lines is judged on when it is not the draft's own: an adjusting or replacing invoice that keeps the rate of the invoice it corrects is judged on that invoice's date
  // (plan einvoice-issue.md, "VAT 8% ends on 2026-12-31"); one whose rate follows the correction's own date (a change of amount, #3709) leaves it out. Left out, it is the sale date, or the invoice
  // date when there is no sale date.
  rateDate?: string | null | undefined;
}

export interface ComputedLine extends DraftLineInput {
  amount: string;
  vatAmount: string;
}

export interface ComputedDraft {
  lines: ComputedLine[];
  subtotal: string;
  vatAmount: string;
  total: string;
}

export interface DraftComputeOptions {
  minorUnits?: number | undefined;
}

export interface DraftCheckOptions {
  international?: boolean | undefined;
}

// The VAT rates and the rounding come from the one shared line-totals rule (@ludy/l10n-vn), which a quote uses too. Amounts of a
// draft round half up to `minorUnits` (0 for VND whole dong, 2 for USD/GBP/EUR/SGD); the totals are the sums of the rounded lines,
// so the invoice adds up as printed. Rejects malformed numeric amounts.
export function computeDraft(lines: readonly DraftLineInput[], options?: DraftComputeOptions): ComputedDraft {
  const minorUnits = options?.minorUnits;
  const computed: ComputedLine[] = lines.map((line) => ({
    ...line,
    ...computeLineTotals({
      quantity: line.quantity,
      unitPrice: line.unitPrice,
      vatRate: line.vatRate,
      ...(minorUnits !== undefined ? { minorUnits } : {}),
    }),
  }));
  return { lines: computed, ...sumLineTotals(computed) };
}

// Live-typing preview variant used by the draft check endpoint while a person is editing fields: any line whose quantity or
// unit price is empty or not yet a valid decimal previews as zero so checkDraft reports LINE_QUANTITY_INVALID / LINE_PRICE_INVALID.
// Server persistence, issuance, and job verification paths must call strict computeDraft().
export function computeDraftPreview(lines: readonly DraftLineInput[], options?: DraftComputeOptions): ComputedDraft {
  const minorUnits = options?.minorUnits;
  const computed: ComputedLine[] = lines.map((line) => {
    const totals = tryComputeLineTotals({
      quantity: line.quantity,
      unitPrice: line.unitPrice,
      vatRate: line.vatRate,
      ...(minorUnits !== undefined ? { minorUnits } : {}),
    });
    if (totals !== null) return { ...line, ...totals };
    return { ...line, vatRate: normalizeVatRate(line.vatRate) ?? line.vatRate, amount: '0', vatAmount: '0' };
  });
  return { lines: computed, ...sumLineTotals(computed) };
}

// The day after `date` that is a working day (YYYY-MM-DD), for the cut-off of an invoice (#6385): not a Saturday or a Sunday (unless a notice has the Saturday worked in exchange), a fixed statutory holiday, or a day
// the yearly days-off files list as `statutory` (packages/kernel-contract days-off/, each day with its source). The days a notice adds only for state offices (compensatory, swapped, a one-off extra day; the `statutoryOnly` policy of days-off/index.ts) are NOT counted, and a
// year with no file has no Tết or Hùng Kings day: a business may work those days (a rest-day make-up that Labor Code Art. 111(3) may make owed to employees is left out on the same safe side), and a day counted off wrongly moves the cut-off later and lets a truly late invoice pass (the fine is heavy), while a day counted working wrongly
// only flags an invoice that was in time, which the person answers with a reason. So the date is never later than the law allows. The accountant (#61) is asked to confirm which listed days bind a business.
export function nextWorkingDay(date: string): string {
  return nextStatutoryWorkingDay(date);
}

// A sale invoiced after its next working day is a late invoice. The invoice date is the Art. 9 moment of the sale, and signing and sending for the code may follow it by the next working day at the latest
// (Decree 254 Appendix item 7; Art. 9(5) gives that day only to night sales without automatic software; plan einvoice-issue.md section 3d row A, #5266):
// the fine is heavy, and the sale still belongs to the VAT period of its own date (#3535).
export function isLateSale(saleDate: string | null, invoiceDate: string): boolean {
  if (!saleDate || !isCalendarDate(saleDate) || !isCalendarDate(invoiceDate) || saleDate >= invoiceDate) return false;
  return invoiceDate > nextWorkingDay(saleDate);
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// The shapes of what an individual buyer gives instead of a tax code: CCCD 12 digits, a passport 6 to 9 letters and digits, a budget-relation unit code 7 digits.
const IDENTITY_SHAPE: Record<BuyerIdentityKind, RegExp> = { cccd: /^\d{12}$/, passport: /^[A-Z0-9]{6,9}$/, budget_code: /^\d{7}$/ };
export function isBuyerIdentity(kind: BuyerIdentityKind, value: string): boolean {
  return IDENTITY_SHAPE[kind].test(value);
}
// A nationality is the ISO 3166-1 alpha-2 code in capitals (#3709): its shape is checked here, not the list of countries.
const NATIONALITY = /^[A-Z]{2}$/;
export function isNationalityCode(value: string): boolean {
  return NATIONALITY.test(value);
}

// The kind and the last three characters, the rest hidden: what a list shows of an identity (never the whole value, never in an audit fact).
export function maskBuyerIdentity(value: string): string {
  return value.length <= 3 ? '•'.repeat(value.length) : `${'•'.repeat(value.length - 3)}${value.slice(-3)}`;
}
const DECIMAL = /^\d{1,12}(\.\d{1,6})?$/;
const SIGNED_DECIMAL = /^-?\d{1,12}(\.\d{1,6})?$/;
const MAX_TOTAL_DIGITS = 15;

const ISO_CURRENCY = /^[A-Z]{3}$/;
const INTL_TAX_ID = /^[A-Za-z0-9][A-Za-z0-9\s./-]{1,19}$/;

// The checks. `today` is the date of the day (YYYY-MM-DD) in the org's calendar. A draft that fails any is saved all the same and
// shown with its issues; only issuing (a later step) needs none.
export function checkDraft(input: DraftInput, computed: ComputedDraft, today: string, options?: DraftCheckOptions): DraftIssue[] {
  const international = options?.international === true;
  const issues: DraftIssue[] = [];
  const add = (field: string, code: DraftIssueCode) => issues.push({ field, code });

  if (!input.date) add('date', 'DATE_REQUIRED');
  else if (!isCalendarDate(input.date)) add('date', 'DATE_INVALID');
  else if (input.date > today) add('date', 'DATE_FUTURE');

  if (!international && input.saleDate !== null) {
    if (!isCalendarDate(input.saleDate)) add('saleDate', 'SALE_DATE_INVALID');
    else if (isCalendarDate(input.date) && input.saleDate > input.date) add('saleDate', 'SALE_DATE_AFTER_INVOICE');
    else if (isLateSale(input.saleDate, input.date) && !input.lateReason?.trim()) add('lateReason', 'LATE_REASON_REQUIRED');
  }

  if (input.rateDate != null && !isCalendarDate(input.rateDate)) add('rateDate', 'RATE_DATE_INVALID');

  if (international) {
    if (!ISO_CURRENCY.test(input.currency)) add('currency', 'CURRENCY_UNSUPPORTED');
  } else {
    if (input.currency !== 'VND') add('currency', 'CURRENCY_UNSUPPORTED');
    if (!input.seriesId) add('series', 'SERIES_REQUIRED');
  }

  const buyer = input.buyer;
  if (international) {
    if (buyer.kind === 'business') {
      if (buyer.taxCode && !INTL_TAX_ID.test(buyer.taxCode.trim())) add('buyer.taxCode', 'BUYER_TAX_CODE_INVALID');
      if (!buyer.name?.trim()) add('buyer.name', 'BUYER_NAME_REQUIRED');
      if (!buyer.address?.trim()) add('buyer.address', 'BUYER_ADDRESS_REQUIRED');
    } else if (buyer.kind === 'individual') {
      if (!buyer.name?.trim()) add('buyer.name', 'BUYER_NAME_REQUIRED');
      if (buyer.taxCode && !INTL_TAX_ID.test(buyer.taxCode.trim())) add('buyer.taxCode', 'BUYER_TAX_CODE_INVALID');
    } else if (buyer.taxCode && !INTL_TAX_ID.test(buyer.taxCode.trim())) {
      add('buyer.taxCode', 'BUYER_TAX_CODE_INVALID');
    }
  } else if (buyer.kind === 'business') {
    if (!buyer.taxCode) add('buyer.taxCode', 'BUYER_TAX_CODE_REQUIRED');
    else {
      const info = parseTaxCode(buyer.taxCode);
      if (!info) add('buyer.taxCode', 'BUYER_TAX_CODE_INVALID');
      else if (info.checksumValid === false) add('buyer.taxCode', 'BUYER_TAX_CODE_CHECKSUM');
    }
    if (!buyer.name?.trim()) add('buyer.name', 'BUYER_NAME_REQUIRED');
    if (!buyer.address?.trim()) add('buyer.address', 'BUYER_ADDRESS_REQUIRED');
  } else if (buyer.kind === 'individual') {
    if (!buyer.name?.trim()) add('buyer.name', 'BUYER_NAME_REQUIRED');
    // An individual's tax code is optional (12 digits, the national ID) but must be one when given.
    if (buyer.taxCode && !parseTaxCode(buyer.taxCode)) add('buyer.taxCode', 'BUYER_TAX_CODE_INVALID');
  } else if (buyer.taxCode && !parseTaxCode(buyer.taxCode)) {
    add('buyer.taxCode', 'BUYER_TAX_CODE_INVALID');
  }
  if (buyer.email && !EMAIL.test(buyer.email)) add('buyer.email', 'BUYER_EMAIL_INVALID');
  if (buyer.identity && (buyer.kind !== 'individual' || !isBuyerIdentity(buyer.identity.kind, buyer.identity.value))) add('buyer.identity', 'BUYER_IDENTITY_INVALID');
  // A passport carries the buyer's nationality (Decree 254 Appendix point 4.b); no other identity does.
  if (buyer.identity?.kind === 'passport') {
    if (!buyer.identity.nationality) add('buyer.nationality', 'BUYER_NATIONALITY_REQUIRED');
    else if (!isNationalityCode(buyer.identity.nationality)) add('buyer.nationality', 'BUYER_NATIONALITY_INVALID');
  } else if (buyer.identity?.nationality) {
    add('buyer.nationality', 'BUYER_NATIONALITY_INVALID');
  }

  // 8% only inside a period the reduced rate applied, by the sale date (the invoice date when there is none); an adjustment or a replacement is judged on its original's. With no valid
  // day there is nothing to judge on: the date, sale-date, or rate-date check says so.
  const rateDay = input.rateDate ?? input.saleDate ?? input.date;
  const rateDayKnown = isCalendarDate(rateDay);
  if (input.lines.length === 0) add('lines', 'LINES_REQUIRED');
  input.lines.forEach((line, index) => {
    const at = (key: string) => `lines.${index + 1}.${key}`;
    if (!line.description.trim()) add(at('description'), 'LINE_DESCRIPTION_REQUIRED');
    if (!DECIMAL.test(line.quantity) || money(line.quantity).lessThanOrEqualTo(0)) add(at('quantity'), 'LINE_QUANTITY_INVALID');
    if (input.adjustment ? !SIGNED_DECIMAL.test(line.unitPrice) || money(line.unitPrice).isZero() : !DECIMAL.test(line.unitPrice)) add(at('unitPrice'), 'LINE_PRICE_INVALID');
    if (international) {
      const parsed = parseVatRate(line.vatRate);
      const valid = parsed.kind === 'percent' || parsed.kind === 'exempt' || (parsed.kind === 'other' && parsed.percent !== null);
      if (!valid) add(at('vatRate'), 'LINE_VAT_RATE_INVALID');
    } else {
      const rate = normalizeVatRate(line.vatRate);
      if (rate === null) add(at('vatRate'), 'LINE_VAT_RATE_INVALID');
      else if (rate === '8%' && rateDayKnown && !reducedRateApplies(rateDay)) add(at('vatRate'), 'LINE_VAT_RATE_REDUCED_OUTSIDE_PERIOD');
    }
  });
  if (money(computed.total).abs().toFixed(0).length > MAX_TOTAL_DIGITS) add('total', 'TOTAL_TOO_LARGE');
  return issues;
}
