// Cash and bank vouchers on screen (issue #327): entering a phiếu thu, phiếu chi, báo Có or báo Nợ, and showing one in
// the Inbox. The kernel checks every rule again (finance.voucher.prepare, then finance.voucher.record when approved);
// these helpers only keep the form from sending what it will refuse and preview the entry the approval posts.
import {
  CURRENCY_MINOR_UNITS,
  cashRootOf,
  isCalendarDate,
  isInflow,
  levelOneAccount,
  needsParty,
  VOUCHER_MAX_LINES,
  VOUCHER_TYPES,
  type CashVoucherPage,
  type OpenForeignInvoice,
  type VoucherCursor,
  type VoucherBankFeeSettlement,
  type VoucherFxSettlement,
  type VoucherType,
} from '@ludy/kernel-contract';
import { z } from 'zod';
import type { ChartAccount } from './accounts.ts';
import { fromUnits, isZeroAmount, toUnits } from './decimal.ts';
import { parseExchangeRate } from './exchange-rate.ts';
import { readSearch, type Defined } from './search.ts';
import type { Translate } from '../i18n/runtime.ts';

export { VOUCHER_KIND } from '@ludy/kernel-contract';

// The roles that may enter a voucher (kernel.proposal.request); approving needs owner or admin.
const REQUESTERS = ['owner', 'admin', 'member'];

export function canEnterVoucher(role: string | null | undefined): boolean {
  return Boolean(role && REQUESTERS.includes(role));
}

// An amount as typed, as the digits the API takes: "1.500.000", "1 500 000" and "1,500,000" are 1500000. Only plain
// digits or digits grouped by three with one kind of separator are read; anything else (letters, a sign, a decimal
// part such as "12.34" or "1,5", or a misplaced separator) is returned as typed, so the form refuses it. Stripping
// every separator first read "12.34" as 1234 (#1391 review).
const GROUPED = /^(?:\d{1,3}(?:\.\d{3})+|\d{1,3}(?:,\d{3})+|\d{1,3}(?: \d{3})+)$/;
export function normalizeAmount(text: string): string {
  const value = text.trim().replace(/\s+/g, ' ');
  if (!/^\d+$/.test(value) && !GROUPED.test(value)) return text.trim();
  return value.replace(/[ .,]/g, '').replace(/^0+(?=\d)/, '');
}

const WHOLE = /^\d{1,15}$/;

export function isVoucherAmount(value: string): boolean {
  return WHOLE.test(value) && /[1-9]/.test(value);
}

// The cash or bank accounts a voucher of this type may move: 111 or 112 and their sub-accounts that are in use.
export function cashAccountChoices(accounts: readonly ChartAccount[], type: VoucherType): ChartAccount[] {
  const root = cashRootOf(type);
  return accounts.filter((a) => a.active && a.code.startsWith(root));
}

// What a new voucher starts from when it is copied from a posted one (#6882), or started from a staff advance to settle (#6916).
export interface VoucherCopyStart {
  type: VoucherType;
  cashAccount: string;
  partyId: string;
  personName: string;
  description: string;
  lines: Array<{ account: string; amount: string }>;
  // Words that replace the sentence saying the form was copied from an earlier voucher, when the form is not a copy (a staff advance to settle, #6916).
  note?: string;
}

// The part of a posted voucher a new one can start from (#6882): its counter lines, read from the voucher's own journal entry (finance.journal.get, the read the print view uses). The cash or bank line is the account the
// voucher moves; every other line sits on the opposite side and adds up to the amount. A foreign-currency settlement is never copied (an invoice cannot be settled twice) and neither is an entry that does not reduce to
// one cash line and counter lines on one side (it needs a person's hand). A voucher made from a bank statement line copies as a plain one: the copy names no line, so it never settles one twice. Line notes are not in the
// entry view, so a copy has none.
export type VoucherCopy = { ok: true; lines: Array<{ account: string; amount: string }> } | { ok: false; reason: 'foreign' | 'complex' };

const wholeDong = (value: string): string | null => {
  const m = /^(\d{1,15})(?:\.0+)?$/.exec(value.trim());
  return m?.[1] !== undefined && /[1-9]/.test(m[1]) ? m[1] : null;
};

export function voucherCopyOf(
  voucher: { type: VoucherType; cashAccount: string; amount: string; fxSettlements?: readonly unknown[] | undefined },
  entry: { lines: ReadonlyArray<{ lineNo: number; accountCode: string; debit: string; credit: string }> },
): VoucherCopy {
  if (voucher.fxSettlements && voucher.fxSettlements.length > 0) return { ok: false, reason: 'foreign' };
  const inflow = isInflow(voucher.type);
  const cashSide = inflow ? 'debit' : 'credit';
  const counterSide = inflow ? 'credit' : 'debit';
  const amount = wholeDong(voucher.amount);
  if (amount === null) return { ok: false, reason: 'complex' };
  let cash = 0n;
  let counter = 0n;
  const lines: Array<{ account: string; amount: string }> = [];
  for (const line of entry.lines.toSorted((a, b) => a.lineNo - b.lineNo)) {
    const onCash = !isZeroAmount(line[cashSide]);
    const onCounter = !isZeroAmount(line[counterSide]);
    if (onCash === onCounter) return { ok: false, reason: 'complex' };
    if (onCash) {
      const value = wholeDong(line[cashSide]);
      if (value === null || line.accountCode !== voucher.cashAccount) return { ok: false, reason: 'complex' };
      cash += BigInt(value);
    } else {
      const value = wholeDong(line[counterSide]);
      if (value === null) return { ok: false, reason: 'complex' };
      counter += BigInt(value);
      lines.push({ account: line.accountCode, amount: value });
    }
  }
  if (lines.length === 0 || lines.length > VOUCHER_MAX_LINES || cash !== BigInt(amount) || counter !== BigInt(amount)) return { ok: false, reason: 'complex' };
  return { ok: true, lines };
}

export interface VoucherForm {
  type: VoucherType;
  date: string;
  cashAccount: string;
  partyId: string;
  description: string;
  lines: Array<{ account: string; amount: string; fxSettlement?: VoucherFxSettlement | undefined; fxError?: string | null | undefined }>;
}

const FX_SCALE_AMOUNT = 100_000_000n;
const FX_SCALE_RATE = 10_000_000_000n;
const FX_DENOM = FX_SCALE_AMOUNT * FX_SCALE_RATE;
const MAX_VND = 999_999_999_999_999n;

function parseScaledFx(value: string, scale: bigint, digits: number): bigint {
  const negative = value.startsWith('-');
  const [i = '0', f = ''] = (negative ? value.slice(1) : value).split('.');
  const units = BigInt(i || '0') * scale + BigInt((f + '0'.repeat(digits)).slice(0, digits));
  return negative ? -units : units;
}

function divRoundAway(n: bigint, d: bigint): bigint {
  const negative = n < 0n;
  const q = ((negative ? -n : n) * 2n + d) / (2n * d);
  return negative ? -q : q;
}

export function maxForeignScaleFor(invoice: Pick<OpenForeignInvoice, 'currency' | 'foreignTotal'>): number {
  const frac = invoice.foreignTotal.split('.')[1]?.replace(/0+$/, '') ?? '';
  return Math.max(CURRENCY_MINOR_UNITS[invoice.currency] ?? 4, frac.length);
}

// Exact BigInt decimal string addition (up to 8 decimals), so client previews never use JS floating-point numbers (#963).
export function addExactAmounts(a: string, b: string): string {
  const total = parseScaledFx(a, FX_SCALE_AMOUNT, 8) + parseScaledFx(b, FX_SCALE_AMOUNT, 8);
  const negative = total < 0n;
  const abs = negative ? -total : total;
  const whole = abs / FX_SCALE_AMOUNT;
  const frac = (abs % FX_SCALE_AMOUNT).toString().padStart(8, '0').replace(/0+$/, '');
  return `${negative ? '-' : ''}${whole}${frac ? `.${frac}` : ''}`;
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
    const bookScaled = parseScaledFx(bookRate, FX_SCALE_RATE, 10);
    const decScaled = parseScaledFx(asDecimal, FX_SCALE_RATE, 10);
    const thouScaled = parseScaledFx(asThousands, FX_SCALE_RATE, 10);
    if (decScaled > 0n && bookScaled > 0n && decScaled * thouScaled > bookScaled * bookScaled) {
      return asDecimal.replace(/(\.\d*?[1-9])0+$/, '$1').replace(/\.0+$/, '');
    }
    return /[1-9]/.test(asThousands) ? asThousands : null;
  }
  return parseExchangeRate(trimmed);
}

// Client-side BigInt mirror of computeFxSettlement in @ludy/mod-finance for instant form previews (#963).
export function computeFxSettlementPreview(params: {
  voucherType: VoucherType;
  invoice: OpenForeignInvoice;
  foreignAmountText: string;
  settlementRateText: string;
  extraSettledForeign?: string;
  extraSettledBookVnd?: string;
}): FxPreviewResult {
  const maxScale = maxForeignScaleFor(params.invoice);
  const paidForeignStr = parseForeignAmount(params.foreignAmountText, maxScale);
  if (!paidForeignStr) return { ok: false, code: 'INVALID_FOREIGN_AMOUNT' };
  const payRateStr = parseSettlementRate(params.settlementRateText.trim(), params.invoice.bookRate);
  if (!payRateStr) return { ok: false, code: 'INVALID_FX_RATE' };

  const remainingForeign =
    parseScaledFx(params.invoice.remainingForeign, FX_SCALE_AMOUNT, 8) -
    parseScaledFx(params.extraSettledForeign ?? '0', FX_SCALE_AMOUNT, 8);
  const remainingBookVndUnits = toUnits(params.invoice.remainingBookVnd) - toUnits(params.extraSettledBookVnd ?? '0');
  const paidForeignScaled = parseScaledFx(paidForeignStr, FX_SCALE_AMOUNT, 8);

  if (remainingForeign <= 0n || remainingBookVndUnits <= 0n || paidForeignScaled > remainingForeign) {
    return { ok: false, code: 'OVER_SETTLED' };
  }

  const payRateScaled = parseScaledFx(payRateStr, FX_SCALE_RATE, 10);
  const paidVnd = divRoundAway(paidForeignScaled * payRateScaled, FX_DENOM);
  if (paidVnd <= 0n) return { ok: false, code: 'AMOUNT_TOO_SMALL' };
  if (paidVnd > MAX_VND) return { ok: false, code: 'AMOUNT_TOO_LARGE' };

  const bookRateScaled = parseScaledFx(params.invoice.bookRate, FX_SCALE_RATE, 10);
  const paidVndUnits = paidVnd * 10_000n;
  let bookVndUnits: bigint;
  if (paidForeignScaled === remainingForeign) {
    bookVndUnits = remainingBookVndUnits;
  } else {
    if (remainingBookVndUnits <= 10_000n) return { ok: false, code: 'OVER_SETTLED' };
    const rawBookUnits = divRoundAway(paidForeignScaled * bookRateScaled, FX_DENOM) * 10_000n;
    const maxPartialUnits = remainingBookVndUnits - 10_000n;
    bookVndUnits = rawBookUnits > maxPartialUnits ? maxPartialUnits : rawBookUnits;
  }
  if (bookVndUnits <= 0n) return { ok: false, code: 'AMOUNT_TOO_SMALL' };
  if (bookVndUnits > MAX_VND * 10_000n) return { ok: false, code: 'AMOUNT_TOO_LARGE' };

  const bookVnd = fromUnits(bookVndUnits);
  const diffUnits = paidVndUnits - bookVndUnits;
  const absDiff = diffUnits < 0n ? -diffUnits : diffUnits;
  const fxDiffVnd = fromUnits(absDiff);
  const inflow = isInflow(params.voucherType);
  const fxDiffAccount =
    diffUnits === 0n ? null : inflow ? (diffUnits > 0n ? '515' : '635') : diffUnits > 0n ? '635' : '515';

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
      bookVnd,
      paidVnd: paidVnd.toString(),
      fxDiffAccount,
      fxDiffVnd,
    },
  };
}

// The first problem with the form, or null when it can be sent.
export function voucherFormError(form: VoucherForm, t: Translate): string | null {
  const fields: VoucherField[] = ['date', 'cashAccount', 'description', 'lines', ...form.lines.map((_, i) => i), 'party'];
  for (const field of fields) {
    const error = voucherFieldError(form, field, t);
    if (error) return error;
  }
  return null;
}

// A field of the form a problem sits under (DESIGN.md §4.2, #2004): a line by its index, the count of lines below them.
export type VoucherField = 'date' | 'cashAccount' | 'description' | 'lines' | 'party' | number;

// The problem with one field of the form, or null.
export function voucherFieldError(form: VoucherForm, field: VoucherField, t: Translate): string | null {
  switch (field) {
    case 'date':
      return isCalendarDate(form.date) ? null : t('vouchers.errors.date');
    case 'cashAccount':
      return form.cashAccount.startsWith(cashRootOf(form.type)) ? null : t('vouchers.errors.cashAccount', { root: cashRootOf(form.type) });
    case 'description':
      return form.description.trim() ? null : t('vouchers.errors.description');
    case 'lines':
      return form.lines.length === 0 || form.lines.length > VOUCHER_MAX_LINES ? t('vouchers.errors.lines', { max: VOUCHER_MAX_LINES }) : null;
    case 'party':
      return !form.partyId && form.lines.some((l) => needsParty(l.account)) ? t('vouchers.errors.party') : null;
    default: {
      const line = form.lines[field];
      if (!line) return null;
      if (!line.account) return t('vouchers.errors.lineAccount', { line: field + 1 });
      if (line.account === form.cashAccount) return t('vouchers.errors.lineIsCash', { line: field + 1 });
      const expectedFxRoot = isInflow(form.type) ? '131' : '331';
      if (line.fxSettlement && levelOneAccount(line.account) !== expectedFxRoot) {
        return t('vouchers.errors.fxAccount', { line: field + 1, account: expectedFxRoot });
      }
      if (line.fxError) return line.fxError;
      if (!isVoucherAmount(normalizeAmount(line.amount))) return t('vouchers.errors.amount', { line: field + 1 });
      return null;
    }
  }
}

// The sum of whole-VND amounts as a decimal string (BigInt: never a JS number).
export function voucherTotal(lines: ReadonlyArray<{ amount: string }>): string {
  return lines.reduce((acc, l) => acc + (isVoucherAmount(normalizeAmount(l.amount)) ? BigInt(normalizeAmount(l.amount)) : 0n), 0n).toString();
}

export interface VoucherJournalLine {
  accountCode: string;
  debit: string;
  credit: string;
  // The line's own description, when it has one (the cash or bank line has none).
  memo?: string;
}

function isFxGainAccount(account: string | null | undefined): boolean {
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
    lines: ReadonlyArray<{ account: string; amount: string; memo?: string | undefined; fxSettlement?: VoucherFxSettlement | undefined }>;
    feeSettlement?: VoucherBankFeeSettlement | undefined;
  },
  options?: { feeMemo?: string | undefined },
): VoucherJournalLine[] {
  const total = voucherTotal(voucher.lines);
  const inflow = isInflow(voucher.type);
  const cash: VoucherJournalLine = { accountCode: voucher.cashAccount, debit: inflow ? total : '0', credit: inflow ? '0' : total };
  if (voucher.feeSettlement && voucher.lines.length === 1) {
    const fee = voucher.feeSettlement;
    const only = voucher.lines[0]!;
    const feeAmount = normalizeAmount(fee.feeAmount);
    const invoiceOpenAmount = normalizeAmount(fee.invoiceOpenAmount);
    const feeMemo = options?.feeMemo?.trim() || 'Phí ngân hàng / cổng thanh toán';
    const controlMemo = only.memo?.trim() || voucher.description?.trim();
    const feeLine: VoucherJournalLine = {
      accountCode: fee.feeAccount,
      debit: feeAmount,
      credit: '0',
      memo: feeMemo,
    };
    const controlLine: VoucherJournalLine = {
      accountCode: only.account,
      debit: inflow ? '0' : invoiceOpenAmount,
      credit: inflow ? invoiceOpenAmount : '0',
      ...(controlMemo ? { memo: controlMemo } : {}),
    };
    return inflow ? [cash, feeLine, controlLine] : [controlLine, feeLine, cash];
  }
  const lines: VoucherJournalLine[] = [];
  for (const l of voucher.lines) {
    const fx = l.fxSettlement;
    if (!fx) {
      const amount = normalizeAmount(l.amount);
      lines.push({
        accountCode: l.account,
        debit: inflow ? '0' : amount,
        credit: inflow ? amount : '0',
        ...(l.memo?.trim() ? { memo: l.memo.trim() } : {}),
      });
      continue;
    }
    lines.push({
      accountCode: l.account,
      debit: inflow ? '0' : fx.bookVnd,
      credit: inflow ? fx.bookVnd : '0',
      ...(l.memo?.trim() ? { memo: l.memo.trim() } : {}),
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
export function amountUnits(value: string): bigint | null {
  if (value.trim() === '') return null;
  try {
    return toUnits(normalizeAmount(value));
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

export function findDuplicateVoucher<T extends VoucherMatchRow>(rows: readonly T[], input: VoucherMatchInput): T | null {
  const total = amountUnits(input.total);
  if (total === null || total <= 0n || !isCalendarDate(input.date)) return null;
  const key = counterpartyKey(input.partyId || null, input.personName);
  return (
    rows.find(
      (r) =>
        !r.reversal &&
        r.date === input.date &&
        isInflow(r.type) === isInflow(input.type) &&
        amountUnits(r.amount) === total &&
        counterpartyKey(r.party?.id ?? null, r.personName) === key,
    ) ?? null
  );
}
