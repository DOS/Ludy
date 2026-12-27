// Cash and bank vouchers on screen (issue #327): entering a phiếu thu, phiếu chi, báo Có or báo Nợ, and showing one in
// the Inbox. The kernel checks every rule again (finance.voucher.prepare, then finance.voucher.record when approved);
// these helpers only keep the form from sending what it will refuse and preview the entry the approval posts.
import {
  CURRENCY_MINOR_UNITS,
  cashRootOf,
  defaultCounterAccount,
  isCalendarDate,
  isInflow,
  isInternationalRegime,
  levelOneAccount,
  needsParty,
  VOUCHER_MAX_LINES,
  VOUCHER_TYPES,
  type AccountingRegime,
  type CashVoucherPage,
  type CostObjectTag,
  type OpenForeignInvoice,
  type VoucherCursor,
  type VoucherBankFeeSettlement,
  type VoucherFxSettlement,
  type VoucherType,
} from '@ludy/kernel-contract';
import { Decimal, type DecimalValue } from '@ludy/l10n-vn';
import { z } from 'zod';
import type { ChartAccount } from './accounts.ts';
import { resolveEffectiveVoucherLineCostObject } from './costing-project-pnl.ts';
import { isZeroAmount, toUnits } from './decimal.ts';
import { parseExchangeRate } from './exchange-rate.ts';
import { readSearch, type Defined } from './search.ts';
import type { Locale } from '../i18n/locale.ts';
import type { Translate } from '../i18n/runtime.ts';
import { readDecimal, showDecimal } from './decimal-input.ts';

export { VOUCHER_KIND } from '@ludy/kernel-contract';

// The roles that may enter a voucher (kernel.proposal.request); approving needs owner or admin.
const REQUESTERS = ['owner', 'admin', 'member'];

export function canEnterVoucher(role: string | null | undefined): boolean {
  return Boolean(role && REQUESTERS.includes(role));
}

export function minorUnitsOf(currency = 'VND'): number {
  const code = currency.trim().toUpperCase();
  return CURRENCY_MINOR_UNITS[code] ?? 0;
}

function canonicalDecimal(value: DecimalValue): string {
  const fixed = value.toFixed();
  return fixed.includes('.') ? fixed.replace(/\.?0+$/, '') : fixed;
}

// An amount as typed, as the canonical decimal string the API takes:
// - For 0-decimal currencies (VND, JPY, KRW): "1.500.000", "1 500 000" and "1,500,000" are "1500000". Only plain
//   digits or digits grouped by three with one kind of separator are read; anything else (letters, a sign, a decimal
//   part such as "12.34" or "1,5", or a misplaced separator) is returned as typed, so the form refuses it (#1391).
// - For decimal currencies (USD 2, KWD 3, CLF 4):
//   - When `locale` is provided, typed input is parsed by locale (e.g. "1.234,56" / "12,34" / "1,234" KWD in vi;
//     "1,234.56" / "12.34" / "1.234" KWD in en), reusing readDecimal().
//   - When `locale` is omitted (canonical API values or locale-neutral callers), standard dot decimals ("12.34",
//     "1.234" KWD) and unambiguous grouped forms ("1,234.56", "1 234.56") are accepted, while ambiguous single
//     comma+3-digits ("1,234") is rejected for 3+-decimal currencies so it is never silently read as 1234 (#11618).
const GROUPED = /^(?:\d{1,3}(?:\.\d{3})+|\d{1,3}(?:,\d{3})+|\d{1,3}(?: \d{3})+)$/;
const DECIMAL_PLAIN = /^\d+(?:\.\d+)?$/;
const DECIMAL_COMMA_GROUPED = /^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/;
const DECIMAL_SPACE_GROUPED = /^\d{1,3}(?: \d{3})+(?:\.\d+)?$/;
const AMBIGUOUS_COMMA_THREE = /^\d{1,3},\d{3}$/;

export function normalizeAmount(text: string, currency = 'VND', locale?: Locale): string {
  const minor = minorUnitsOf(currency);
  const value = text.trim().replace(/\s+/g, ' ');
  if (minor === 0) {
    if (!/^\d+$/.test(value) && !GROUPED.test(value)) return text.trim();
    return value.replace(/[ .,]/g, '').replace(/^0+(?=\d)/, '');
  }
  let plain: string;
  if (locale !== undefined) {
    const read = readDecimal(value, locale);
    if (read.kind === 'ok') {
      plain = read.value;
    } else if (locale === 'vi' && /^\d{1,3}(?: \d{3})+(?:,\d+)?$/.test(value)) {
      plain = value.replace(/ /g, '').replace(',', '.');
    } else if (locale === 'en' && DECIMAL_SPACE_GROUPED.test(value)) {
      plain = value.replace(/ /g, '');
    } else {
      return text.trim();
    }
  } else if (DECIMAL_PLAIN.test(value)) {
    plain = value;
  } else if (DECIMAL_COMMA_GROUPED.test(value)) {
    if (minor >= 3 && AMBIGUOUS_COMMA_THREE.test(value)) return text.trim();
    plain = value.replace(/,/g, '');
  } else if (DECIMAL_SPACE_GROUPED.test(value)) {
    plain = value.replace(/ /g, '');
  } else {
    return text.trim();
  }
  const [whole = '', fraction] = plain.split('.');
  const cleanWhole = whole.replace(/^0+(?=\d)/, '');
  if (fraction === undefined) return cleanWhole;
  if (fraction.length > minor) return text.trim();
  const cleanFraction = fraction.replace(/0+$/, '');
  return cleanFraction ? `${cleanWhole}.${cleanFraction}` : cleanWhole;
}

const WHOLE = /^\d{1,15}$/;

export function isVoucherAmount(value: string, currency = 'VND'): boolean {
  const minor = minorUnitsOf(currency);
  if (minor === 0) {
    return WHOLE.test(value) && /[1-9]/.test(value);
  }
  const decimalPattern = new RegExp(`^\\d{1,15}(?:\\.\\d{1,${minor}})?$`);
  if (!decimalPattern.test(value)) return false;
  try {
    return new Decimal(value).gt(0);
  } catch {
    return false;
  }
}

// Reformats a typed voucher line amount when the active UI locale changes (e.g. vi -> en), parsing with the locale
// active when the text was entered so switching locale mid-edit never re-interprets decimals as thousands (#11702).
export function reformatVoucherLineAmount(
  text: string,
  fromLocale: Locale,
  toLocale: Locale,
  currency = 'VND',
): { amount: string; amountLocale: Locale } {
  if (fromLocale === toLocale || text.trim() === '') {
    return { amount: text, amountLocale: toLocale };
  }
  const canonical = normalizeAmount(text, currency, fromLocale);
  const minor = minorUnitsOf(currency);
  if (minor === 0) {
    if (!/^\d+$/.test(canonical)) return { amount: text, amountLocale: fromLocale };
    return { amount: canonical, amountLocale: toLocale };
  }
  if (!/^\d+(?:\.\d+)?$/.test(canonical)) return { amount: text, amountLocale: fromLocale };
  const [, fraction] = canonical.split('.');
  if (fraction !== undefined && fraction.length > minor) return { amount: text, amountLocale: fromLocale };
  return { amount: showDecimal(canonical, toLocale), amountLocale: toLocale };
}

// Matches server voucherProblems cash-root check: 111/112 level-1 for Vietnam, exact 1000/1010 or 1000.*/1010.* for international.
export function matchesCashRoot(code: string, type: VoucherType, regime?: AccountingRegime): boolean {
  const root = cashRootOf(type, regime);
  if (regime !== undefined && isInternationalRegime(regime)) {
    return code === root || code.startsWith(`${root}.`);
  }
  return levelOneAccount(code) === root;
}

// Matches server voucherProblems FX settlement control-account check: 131/331 level-1 for Vietnam, exact 1100/2000 for international.
export function matchesFxSettlementAccount(code: string, type: VoucherType, regime?: AccountingRegime): boolean {
  const expected = defaultCounterAccount(type, regime);
  if (regime !== undefined && isInternationalRegime(regime)) {
    return code === expected;
  }
  return levelOneAccount(code) === expected;
}

// The cash or bank accounts a voucher of this type may move: 111/112 (Vietnam) or 1000/1010 (international) in use.
export function cashAccountChoices(accounts: readonly ChartAccount[], type: VoucherType, regime?: AccountingRegime): ChartAccount[] {
  return accounts.filter((a) => a.active && matchesCashRoot(a.code, type, regime));
}

// What a new voucher starts from when it is copied from a posted one (#6882), or started from a staff advance to settle (#6916).
export interface VoucherCopyStart {
  type: VoucherType;
  cashAccount: string;
  partyId: string;
  personName: string;
  description: string;
  lines: Array<{ account: string; amount: string; costObject?: CostObjectTag | undefined }>;
  // Words that replace the sentence saying the form was copied from an earlier voucher, when the form is not a copy (a staff advance to settle, #6916).
  note?: string;
}

// The part of a posted voucher a new one can start from (#6882): its counter lines, read from the voucher's own journal entry (finance.journal.get, the read the print view uses). The cash or bank line is the account the
// voucher moves; every other line sits on the opposite side and adds up to the amount. A foreign-currency settlement is never copied (an invoice cannot be settled twice) and neither is an entry that does not reduce to
// one cash line and counter lines on one side (it needs a person's hand). A voucher made from a bank statement line copies as a plain one: the copy names no line, so it never settles one twice. Line notes are not in the
// entry view, so a copy has none.
export type VoucherCopy = { ok: true; lines: Array<{ account: string; amount: string; costObject?: CostObjectTag | undefined }> } | { ok: false; reason: 'foreign' | 'complex' };

const voucherAmountOf = (value: string, currency = 'VND'): string | null => {
  const minor = minorUnitsOf(currency);
  const trimmed = value.trim();
  if (minor === 0) {
    const m = /^(\d{1,15})(?:\.0+)?$/.exec(trimmed);
    return m?.[1] !== undefined && /[1-9]/.test(m[1]) ? m[1] : null;
  }
  const m = /^(\d{1,15})(?:\.(\d+))?$/.exec(trimmed);
  if (!m?.[1]) return null;
  const whole = m[1].replace(/^0+(?=\d)/, '');
  const frac = (m[2] ?? '').replace(/0+$/, '');
  if (frac.length > minor) return null;
  const canonical = frac ? `${whole}.${frac}` : whole;
  try {
    return new Decimal(canonical).gt(0) ? canonical : null;
  } catch {
    return null;
  }
};

export function voucherCopyOf(
  voucher: { type: VoucherType; cashAccount: string; amount: string; fxSettlements?: readonly unknown[] | undefined },
  entry: { lines: ReadonlyArray<{ lineNo: number; accountCode: string; debit: string; credit: string; costObject?: CostObjectTag | undefined }> },
  currency = 'VND',
): VoucherCopy {
  if (voucher.fxSettlements && voucher.fxSettlements.length > 0) return { ok: false, reason: 'foreign' };
  const inflow = isInflow(voucher.type);
  const cashSide = inflow ? 'debit' : 'credit';
  const counterSide = inflow ? 'credit' : 'debit';
  const amount = voucherAmountOf(voucher.amount, currency);
  if (amount === null) return { ok: false, reason: 'complex' };
  const expected = new Decimal(amount);
  let cash = new Decimal(0);
  let counter = new Decimal(0);
  const lines: Array<{ account: string; amount: string; costObject?: CostObjectTag | undefined }> = [];
  for (const line of entry.lines.toSorted((a, b) => a.lineNo - b.lineNo)) {
    const onCash = !isZeroAmount(line[cashSide]);
    const onCounter = !isZeroAmount(line[counterSide]);
    if (onCash === onCounter) return { ok: false, reason: 'complex' };
    if (onCash) {
      const value = voucherAmountOf(line[cashSide], currency);
      if (value === null || line.accountCode !== voucher.cashAccount) return { ok: false, reason: 'complex' };
      cash = cash.plus(value);
    } else {
      const value = voucherAmountOf(line[counterSide], currency);
      if (value === null) return { ok: false, reason: 'complex' };
      counter = counter.plus(value);
      lines.push({ account: line.accountCode, amount: value, ...(line.costObject ? { costObject: line.costObject } : {}) });
    }
  }
  if (lines.length === 0 || lines.length > VOUCHER_MAX_LINES || !cash.equals(expected) || !counter.equals(expected)) {
    return { ok: false, reason: 'complex' };
  }
  return { ok: true, lines };
}

export interface VoucherForm {
  type: VoucherType;
  date: string;
  cashAccount: string;
  partyId: string;
  description: string;
  lines: Array<{
    account: string;
    amount: string;
    amountLocale?: Locale | undefined;
    fxSettlement?: VoucherFxSettlement | undefined;
    fxError?: string | null | undefined;
  }>;
}

const MAX_BOOK_AMOUNT = new Decimal('999999999999999');

export function maxForeignScaleFor(invoice: Pick<OpenForeignInvoice, 'currency' | 'foreignTotal'>): number {
  const frac = invoice.foreignTotal.split('.')[1]?.replace(/0+$/, '') ?? '';
  return Math.max(CURRENCY_MINOR_UNITS[invoice.currency] ?? 4, frac.length);
}

// Exact Decimal string addition, so client previews never use JS floating-point numbers (#963).
export function addExactAmounts(a: string, b: string): string {
  return canonicalDecimal(new Decimal(a).plus(b));
}

// Reads a foreign-currency amount cleanly without misreading canonical decimals like "1.234" as thousands (#963).
export function parseForeignAmount(text: string, maxDecimals = 4): string | null {
  const value = text.replace(/\s/g, '');
  // Reject ambiguous comma+3-digits (e.g. "1,000" could mean 1,000 USD in English or 1.000 in Vietnamese).
  if (/^\d{1,3},\d{3}$/.test(value)) return null;
  let plain: string;
  if (/^\d{1,3}(\.\d{3}){2,}$/.test(value)) plain = value.replace(/\./g, '');
  else if (/^\d{1,3}(,\d{3}){2,}$/.test(value)) plain = value.replace(/,/g, '');
  else if (/^\d{1,3}(\.\d{3})+,\d+$/.test(value)) plain = value.replace(/\./g, '').replace(',', '.');
  else if (/^\d{1,3}(,\d{3})+\.\d+$/.test(value)) plain = value.replace(/,/g, '');
  else if (/^\d+([.,]\d+)?$/.test(value)) plain = value.replace(',', '.');
  else return null;
  const [whole = '', fraction = ''] = plain.split('.');
  const trimmedWhole = whole.replace(/^0+(?=\d)/, '');
  const trimmedFraction = fraction.replace(/0+$/, '');
  if (trimmedWhole.length > 16 || fraction.length > maxDecimals || trimmedFraction.length > maxDecimals || !/[1-9]/.test(trimmedWhole + trimmedFraction)) {
    return null;
  }
  return trimmedFraction ? `${trimmedWhole}.${trimmedFraction}` : trimmedWhole;
}

export type FxPreviewResult =
  | { ok: true; settlement: VoucherFxSettlement }
  | { ok: false; code: 'INVALID_FOREIGN_AMOUNT' | 'INVALID_FX_RATE' | 'OVER_SETTLED' | 'AMOUNT_TOO_SMALL' | 'AMOUNT_TOO_LARGE' };

export function formatRateInput(rate: string): string {
  return rate.includes('.') ? rate.replace('.', ',') : rate;
}

// Disambiguates a single 3-decimal rate like "185,125" (KWD/KRW) from a 5-digit thousands rate like "25,450" (USD) using bookRate order of magnitude.
function parseSettlementRate(text: string, bookRate: string): string | null {
  const trimmed = text.replace(/\s/g, '');
  if (/^\d{1,3}[.,]\d{3}$/.test(trimmed)) {
    const asDecimal = trimmed.replace(',', '.').replace(/^0+(?=\d)/, '');
    const asThousands = trimmed.replace(/[.,]/g, '').replace(/^0+(?=\d)/, '');
    try {
      const bookD = new Decimal(bookRate);
      const decD = new Decimal(asDecimal);
      const thouD = new Decimal(asThousands);
      if (decD.gt(0) && bookD.gt(0) && decD.times(thouD).gt(bookD.times(bookD))) {
        return canonicalDecimal(decD);
      }
    } catch {
      // Fall through to thousands check below.
    }
    return /[1-9]/.test(asThousands) ? asThousands : null;
  }
  return parseExchangeRate(trimmed);
}

// Client-side Decimal mirror of computeFxSettlement in @ludy/mod-finance and ludy_finance.check_cash_voucher_fx_settlement()
// for instant form previews across all org base currencies (#963, #11618).
export function computeFxSettlementPreview(params: {
  voucherType: VoucherType;
  invoice: OpenForeignInvoice;
  foreignAmountText: string;
  settlementRateText: string;
  extraSettledForeign?: string;
  extraSettledBookVnd?: string;
  baseCurrency?: string | undefined;
  regime?: AccountingRegime | undefined;
}): FxPreviewResult {
  const minor = minorUnitsOf(params.baseCurrency ?? 'VND');
  const step = new Decimal(1).div(new Decimal(10).pow(minor));
  const maxScale = maxForeignScaleFor(params.invoice);
  const paidForeignStr = parseForeignAmount(params.foreignAmountText, maxScale);
  if (!paidForeignStr) return { ok: false, code: 'INVALID_FOREIGN_AMOUNT' };
  const payRateStr = parseSettlementRate(params.settlementRateText.trim(), params.invoice.bookRate);
  if (!payRateStr) return { ok: false, code: 'INVALID_FX_RATE' };

  const remainingForeign = new Decimal(params.invoice.remainingForeign).minus(params.extraSettledForeign ?? '0');
  const remainingBookVnd = new Decimal(params.invoice.remainingBookVnd).minus(params.extraSettledBookVnd ?? '0');
  const paidForeign = new Decimal(paidForeignStr);

  if (remainingForeign.lte(0) || remainingBookVnd.lte(0) || paidForeign.gt(remainingForeign)) {
    return { ok: false, code: 'OVER_SETTLED' };
  }

  const payRate = new Decimal(payRateStr);
  const paidVnd = paidForeign.times(payRate).toDecimalPlaces(minor, Decimal.ROUND_HALF_UP);
  if (paidVnd.lte(0)) return { ok: false, code: 'AMOUNT_TOO_SMALL' };
  if (paidVnd.gt(MAX_BOOK_AMOUNT)) return { ok: false, code: 'AMOUNT_TOO_LARGE' };

  const bookRate = new Decimal(params.invoice.bookRate);
  let bookVnd: DecimalValue;
  if (paidForeign.equals(remainingForeign)) {
    bookVnd = remainingBookVnd;
  } else {
    if (remainingBookVnd.lte(step)) return { ok: false, code: 'OVER_SETTLED' };
    const rawBook = paidForeign.times(bookRate).toDecimalPlaces(minor, Decimal.ROUND_HALF_UP);
    const maxPartial = remainingBookVnd.minus(step);
    bookVnd = rawBook.gt(maxPartial) ? maxPartial : rawBook;
  }
  if (bookVnd.lte(0)) return { ok: false, code: 'AMOUNT_TOO_SMALL' };
  if (bookVnd.gt(MAX_BOOK_AMOUNT)) return { ok: false, code: 'AMOUNT_TOO_LARGE' };

  const diff = paidVnd.minus(bookVnd);
  const fxDiffVnd = canonicalDecimal(diff.abs());
  const inflow = isInflow(params.voucherType);
  const fxGainAccount = params.regime !== undefined && isInternationalRegime(params.regime) ? '7050' : '515';
  const fxLossAccount = params.regime !== undefined && isInternationalRegime(params.regime) ? '7150' : '635';
  const fxDiffAccount = diff.isZero()
    ? null
    : inflow
      ? diff.gt(0)
        ? fxGainAccount
        : fxLossAccount
      : diff.gt(0)
        ? fxLossAccount
        : fxGainAccount;

  return {
    ok: true,
    settlement: {
      documentId: params.invoice.documentId,
      invoiceSeries: params.invoice.series,
      invoiceNumber: params.invoice.number,
      currency: params.invoice.currency,
      foreignAmount: paidForeignStr,
      bookRate: params.invoice.bookRate,
      settlementRate: payRateStr,
      bookVnd: canonicalDecimal(bookVnd),
      paidVnd: canonicalDecimal(paidVnd),
      fxDiffAccount,
      fxDiffVnd,
    },
  };
}

// The first problem with the form, or null when it can be sent.
export function voucherFormError(
  form: VoucherForm,
  t: Translate,
  currency = 'VND',
  locale?: Locale,
  regime?: AccountingRegime,
): string | null {
  const fields: VoucherField[] = ['date', 'cashAccount', 'description', 'lines', ...form.lines.map((_, i) => i), 'party'];
  for (const field of fields) {
    const error = voucherFieldError(form, field, t, currency, locale, regime);
    if (error) return error;
  }
  return null;
}

// A field of the form a problem sits under (DESIGN.md §4.2, #2004): a line by its index, the count of lines below them.
export type VoucherField = 'date' | 'cashAccount' | 'description' | 'lines' | 'party' | number;

// The problem with one field of the form, or null.
export function voucherFieldError(
  form: VoucherForm,
  field: VoucherField,
  t: Translate,
  currency = 'VND',
  locale?: Locale,
  regime?: AccountingRegime,
): string | null {
  switch (field) {
    case 'date':
      return isCalendarDate(form.date) ? null : t('vouchers.errors.date');
    case 'cashAccount':
      return matchesCashRoot(form.cashAccount, form.type, regime)
        ? null
        : t('vouchers.errors.cashAccount', { root: cashRootOf(form.type, regime) });
    case 'description':
      return form.description.trim() ? null : t('vouchers.errors.description');
    case 'lines':
      return form.lines.length === 0 || form.lines.length > VOUCHER_MAX_LINES ? t('vouchers.errors.lines', { max: VOUCHER_MAX_LINES }) : null;
    case 'party':
      return !form.partyId && form.lines.some((l) => needsParty(l.account, regime)) ? t('vouchers.errors.party') : null;
    default: {
      const line = form.lines[field];
      if (!line) return null;
      if (!line.account) return t('vouchers.errors.lineAccount', { line: field + 1 });
      if (line.account === form.cashAccount) return t('vouchers.errors.lineIsCash', { line: field + 1 });
      const expectedFxRoot = defaultCounterAccount(form.type, regime);
      if (line.fxSettlement && !matchesFxSettlementAccount(line.account, form.type, regime)) {
        return t('vouchers.errors.fxAccount', { line: field + 1, account: expectedFxRoot });
      }
      if (line.fxError) return line.fxError;
      if (!isVoucherAmount(normalizeAmount(line.amount, currency, line.amountLocale ?? locale), currency)) return t('vouchers.errors.amount', { line: field + 1 });
      return null;
    }
  }
}

// The sum of book-currency voucher line amounts as a canonical decimal string (Decimal: never a JS number).
export function voucherTotal(lines: ReadonlyArray<{ amount: string; amountLocale?: Locale | undefined }>, currency = 'VND', locale?: Locale): string {
  let sum = new Decimal(0);
  for (const l of lines) {
    const normalized = normalizeAmount(l.amount, currency, l.amountLocale ?? locale);
    if (isVoucherAmount(normalized, currency)) {
      sum = sum.plus(normalized);
    }
  }
  return canonicalDecimal(sum);
}

export interface VoucherJournalLine {
  accountCode: string;
  debit: string;
  credit: string;
  // The line's own description, when it has one (the cash or bank line has none).
  memo?: string;
  // Effective costing dimension tag inherited from voucher-level default unless overridden (#13188).
  costObject?: CostObjectTag | null | undefined;
}

export function isFxGainAccount(account: string | null | undefined): boolean {
  return account === '515' || account === '7050';
}

function fxDiffMemo(fx: VoucherFxSettlement): string {
  const kind = isFxGainAccount(fx.fxDiffAccount) ? 'Lãi chênh lệch tỷ giá' : 'Lỗ chênh lệch tỷ giá';
  return `${kind} HĐ ${fx.invoiceSeries}/${fx.invoiceNumber} (${fx.currency} ${fx.foreignAmount}, tỷ giá ${fx.settlementRate} vs ${fx.bookRate})`.slice(0, 300);
}

// Mirrors buildVoucherJournal in @ludy/mod-finance: money in debits the cash or bank account for the total and credits
// each line (with 515/635 realized FX difference on settled foreign-currency invoices, or 3-line net-of-fee split when
// feeSettlement is carried); money out debits each line and credits the cash or bank account.
export function previewVoucherJournal(
  voucher: {
    type: VoucherType;
    cashAccount: string;
    description?: string | undefined;
    costObject?: CostObjectTag | null | undefined;
    lines: ReadonlyArray<{
      account: string;
      amount: string;
      amountLocale?: Locale | undefined;
      memo?: string | undefined;
      fxSettlement?: VoucherFxSettlement | undefined;
      costObject?: CostObjectTag | null | undefined;
    }>;
    feeSettlement?: VoucherBankFeeSettlement | undefined;
  },
  options?: { feeMemo?: string | undefined; currency?: string | undefined; locale?: Locale | undefined },
): VoucherJournalLine[] {
  const currency = options?.currency ?? 'VND';
  const locale = options?.locale;
  const total = voucherTotal(voucher.lines, currency, locale);
  const inflow = isInflow(voucher.type);
  const cash: VoucherJournalLine = { accountCode: voucher.cashAccount, debit: inflow ? total : '0', credit: inflow ? '0' : total };
  if (voucher.feeSettlement && voucher.lines.length === 1) {
    const fee = voucher.feeSettlement;
    const only = voucher.lines[0]!;
    const effectiveTag = resolveEffectiveVoucherLineCostObject(only.costObject, voucher.costObject);
    const feeAmount = normalizeAmount(fee.feeAmount, currency);
    const invoiceOpenAmount = normalizeAmount(fee.invoiceOpenAmount, currency);
    const feeMemo = options?.feeMemo?.trim() || 'Phí ngân hàng / cổng thanh toán';
    const controlMemo = only.memo?.trim() || voucher.description?.trim();
    const feeLine: VoucherJournalLine = {
      accountCode: fee.feeAccount,
      debit: feeAmount,
      credit: '0',
      memo: feeMemo,
      // Mirrors modules/finance/src/cash-voucher.ts: feeLine carries voucherLineNo: 1 and is tagged on posting.
      ...(effectiveTag ? { costObject: effectiveTag } : {}),
    };
    const controlLine: VoucherJournalLine = {
      accountCode: only.account,
      debit: inflow ? '0' : invoiceOpenAmount,
      credit: inflow ? invoiceOpenAmount : '0',
      ...(controlMemo ? { memo: controlMemo } : {}),
      ...(effectiveTag ? { costObject: effectiveTag } : {}),
    };
    return inflow ? [cash, feeLine, controlLine] : [controlLine, feeLine, cash];
  }
  const lines: VoucherJournalLine[] = [];
  for (const l of voucher.lines) {
    const fx = l.fxSettlement;
    const effectiveTag = resolveEffectiveVoucherLineCostObject(l.costObject, voucher.costObject);
    if (!fx) {
      const amount = normalizeAmount(l.amount, currency, l.amountLocale ?? locale);
      lines.push({
        accountCode: l.account,
        debit: inflow ? '0' : amount,
        credit: inflow ? amount : '0',
        ...(l.memo?.trim() ? { memo: l.memo.trim() } : {}),
        ...(effectiveTag ? { costObject: effectiveTag } : {}),
      });
      continue;
    }
    lines.push({
      accountCode: l.account,
      debit: inflow ? '0' : fx.bookVnd,
      credit: inflow ? fx.bookVnd : '0',
      ...(l.memo?.trim() ? { memo: l.memo.trim() } : {}),
      ...(effectiveTag ? { costObject: effectiveTag } : {}),
    });
    if (fx.fxDiffAccount && !isZeroAmount(fx.fxDiffVnd)) {
      const isGain = isFxGainAccount(fx.fxDiffAccount);
      lines.push({
        accountCode: fx.fxDiffAccount,
        debit: isGain ? '0' : fx.fxDiffVnd,
        credit: isGain ? fx.fxDiffVnd : '0',
        memo: fxDiffMemo(fx),
      });
    }
  }
  return inflow ? [cash, ...lines] : [...lines, cash];
}

// The problems finance.voucher.prepare and finance.voucher.record name in a VOUCHER_INVALID refusal; each has words in
// vouchers.problems of both catalogs.
export const VOUCHER_PROBLEMS = [
  'CASH_ACCOUNT_TYPE',
  'LINE_IS_CASH_ACCOUNT',
  'PARTY_REQUIRED',
  'FX_SETTLEMENT_ACCOUNT',
  'TOTAL_TOO_LARGE',
  'TOTAL_MISMATCH',
  'PROPOSAL_INVALID',
] as const;
export type VoucherProblemCode = (typeof VOUCHER_PROBLEMS)[number];

// Which of the voucher's own rules a refusal names (VOUCHER_INVALID carries it in its details), or null for any other
// refusal or a problem this version of the app does not know (then the kernel's message is shown).
export function voucherProblem(error: unknown): VoucherProblemCode | null {
  const e = error as { code?: unknown; data?: { problems?: unknown } } | null;
  if (e?.code !== 'VOUCHER_INVALID' || !Array.isArray(e.data?.problems)) return null;
  const first: unknown = e.data.problems[0];
  return VOUCHER_PROBLEMS.find((p) => p === first) ?? null;
}

// Where the next page of finance.vouchers.list starts: after the last voucher of this page, when older ones follow.
export function nextVoucherCursor(page: CashVoucherPage): VoucherCursor | undefined {
  const last = page.items.at(-1);
  return page.more && last ? { date: last.date, id: last.id } : undefined;
}

// ?type=&from=&to= of the vouchers list (#1513): one type and a date range, each left out when not set.
const zDay = z.string().refine(isCalendarDate).optional().catch(undefined);
const zVouchersSearch = z.object({ type: z.enum(VOUCHER_TYPES).optional().catch(undefined), from: zDay, to: zDay });
export type VouchersSearch = Defined<z.output<typeof zVouchersSearch>>;
export const parseVouchersSearch = (search: Record<string, unknown>): VouchersSearch => readSearch(zVouchersSearch, search);

// An amount as typed or as the API sends it ("1.500.000", "1500000", "1500000.0000"), in ledger units, or null when it is
// not an amount. Two amounts are the same when their units are, whatever the spelling: a string comparison would
// call "1500000" and "1500000.0000" different.
export function amountUnits(value: string, currency = 'VND'): bigint | null {
  if (value.trim() === '') return null;
  try {
    return toUnits(normalizeAmount(value, currency));
  } catch {
    return null;
  }
}

// The posted voucher a form in progress looks like (#3607): the same date, the same total and the same counterparty (the
// chosen party, else the name typed for a person; both empty counts as the same), on the same side of the cash box (a
// receipt and a payment of one amount on one day are two vouchers). A reversed voucher no longer counts. Only a hint
// shown while typing; the person decides, and the kernel refuses nothing here.
export interface VoucherMatchRow {
  type: VoucherType;
  date: string;
  amount: string;
  party: { id: string } | null;
  personName: string | null;
  reversal: unknown;
}
export interface VoucherMatchInput {
  type: VoucherType;
  date: string;
  total: string;
  partyId: string;
  personName: string;
}

const counterpartyKey = (partyId: string | null, personName: string | null) => (partyId ? `party:${partyId}` : `name:${(personName ?? '').trim().toLocaleLowerCase()}`);

export function findDuplicateVoucher<T extends VoucherMatchRow>(
  rows: readonly T[],
  input: VoucherMatchInput,
  currency = 'VND',
): T | null {
  const total = amountUnits(input.total, currency);
  if (total === null || total <= 0n || !isCalendarDate(input.date)) return null;
  const key = counterpartyKey(input.partyId || null, input.personName);
  return (
    rows.find(
      (r) =>
        !r.reversal &&
        r.date === input.date &&
        isInflow(r.type) === isInflow(input.type) &&
        amountUnits(r.amount, currency) === total &&
        counterpartyKey(r.party?.id ?? null, r.personName) === key,
    ) ?? null
  );
}
