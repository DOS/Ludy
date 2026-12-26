// SPDX-License-Identifier: AGPL-3.0-only
import { defineQuery, DomainError } from '@ludy/kernel-runtime';
import { z } from 'zod';
import {
  isGlobalPack,
  zFinanceVoucherPrintPayloadInput,
  zVoucherBankFeeSettlement,
  zVoucherFxSettlement,
  type AccountingRegime,
  type FinanceVoucherPrintPayloadResult,
  type FinanceVoucherPrintPayloadLine,
  voucherCode,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { AMOUNT_IN_WORDS_MAX_DIGITS, dongInWords, money, toMoney } from '@ludy/l10n-vn';
import { accountFor, isInternationalRegime } from './domain/account-map.ts';
import { buildVoucherJournalEntries, isFxGainAccount } from './domain/cash-voucher.ts';
import { latestRevision } from './source-entry.ts';
import { effectiveBooksRegime } from './statements-regime.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

export interface JournalLineForPrint {
  account_code: string;
  debit: string;
  credit: string;
  memo?: string | null;
}

export interface UnpostedDocumentLineForPrint {
  debit_account: string | null;
  credit_account: string | null;
  amount: string;
  description: string | null;
  unit: string | null;
  quantity: string | null;
  unit_price: string | null;
}

export interface VoucherPrintAccountPrefixes {
  readonly vatInput: string;
  readonly vatOutput: string;
  readonly cashOnHand: string;
  readonly bankAccount: string;
  readonly accountsReceivable: string;
  readonly accountsPayable: string;
  readonly fxGain: string;
  readonly fxLoss: string;
}

interface SideBucket {
  accountCode: string;
  remaining: ReturnType<typeof money>;
  memo: string | null;
}

interface CurrencyWordUnit {
  readonly majorSingular: string;
  readonly majorPlural: string;
  readonly minorSingular?: string | undefined;
  readonly minorPlural?: string | undefined;
  readonly minorDigits: number;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_CURRENCY_RE = /^[A-Z]{3}$/;
const NON_NEGATIVE_DECIMAL_RE = /^(\d+)(?:\.(\d+))?$/;
const GENERATED_VN_FEE_MEMO = 'Phí ngân hàng / cổng thanh toán';
const ENGLISH_FEE_MEMO = 'Bank / payment gateway fee';

interface FxDiffMemoFields {
  readonly fxDiffAccount: string | null;
  readonly invoiceSeries?: string | undefined;
  readonly invoiceNumber?: string | undefined;
  readonly currency: string;
  readonly foreignAmount: string;
  readonly settlementRate: string;
  readonly bookRate: string;
}

function formatEnglishFxDiffMemo(fx: FxDiffMemoFields): string {
  const fxKind = isFxGainAccount(fx.fxDiffAccount) ? 'Foreign exchange gain' : 'Foreign exchange loss';
  const series = fx.invoiceSeries?.trim() ?? '';
  const num = fx.invoiceNumber?.trim() ?? '';
  const invoiceRef = series && num ? `${series}/${num}` : (num || series);
  const refPart = invoiceRef ? ` Inv ${invoiceRef}` : '';
  return `${fxKind}${refPart} (${fx.currency} ${fx.foreignAmount}, rate ${fx.settlementRate} vs ${fx.bookRate})`.slice(0, 300);
}

function localizePostedVoucherJournalMemo(
  memo: string | null,
  lineNo: number,
  fxSettlements: ReadonlyArray<FxDiffMemoFields & { diffJournalLineNo: number | null }> | null | undefined,
  isGlobal: boolean,
): string | null {
  if (!isGlobal) return memo;
  const fxDiff = fxSettlements?.find((fx) => fx.diffJournalLineNo === lineNo);
  if (fxDiff) return formatEnglishFxDiffMemo(fxDiff);
  if (memo === GENERATED_VN_FEE_MEMO) return ENGLISH_FEE_MEMO;
  return memo;
}

const ENGLISH_ONES = [
  'zero',
  'one',
  'two',
  'three',
  'four',
  'five',
  'six',
  'seven',
  'eight',
  'nine',
  'ten',
  'eleven',
  'twelve',
  'thirteen',
  'fourteen',
  'fifteen',
  'sixteen',
  'seventeen',
  'eighteen',
  'nineteen',
] as const;

const ENGLISH_TENS = [
  '',
  '',
  'twenty',
  'thirty',
  'forty',
  'fifty',
  'sixty',
  'seventy',
  'eighty',
  'ninety',
] as const;

const ENGLISH_SCALES = ['', 'thousand', 'million', 'billion', 'trillion', 'quadrillion'] as const;

const ENGLISH_CURRENCY_UNITS: Readonly<Record<string, CurrencyWordUnit>> = {
  USD: { majorSingular: 'US dollar', majorPlural: 'US dollars', minorSingular: 'cent', minorPlural: 'cents', minorDigits: 2 },
  EUR: { majorSingular: 'euro', majorPlural: 'euros', minorSingular: 'cent', minorPlural: 'cents', minorDigits: 2 },
  SGD: { majorSingular: 'Singapore dollar', majorPlural: 'Singapore dollars', minorSingular: 'cent', minorPlural: 'cents', minorDigits: 2 },
  GBP: { majorSingular: 'pound sterling', majorPlural: 'pounds sterling', minorSingular: 'penny', minorPlural: 'pence', minorDigits: 2 },
  AUD: { majorSingular: 'Australian dollar', majorPlural: 'Australian dollars', minorSingular: 'cent', minorPlural: 'cents', minorDigits: 2 },
  CAD: { majorSingular: 'Canadian dollar', majorPlural: 'Canadian dollars', minorSingular: 'cent', minorPlural: 'cents', minorDigits: 2 },
  JPY: { majorSingular: 'Japanese yen', majorPlural: 'Japanese yen', minorDigits: 0 },
  KRW: { majorSingular: 'South Korean won', majorPlural: 'South Korean won', minorDigits: 0 },
  VND: { majorSingular: 'VND', majorPlural: 'VND', minorDigits: 0 },
};

function readEnglishUnder1000(n: number): string {
  const parts: string[] = [];
  const hundreds = Math.floor(n / 100);
  const remainder = n % 100;
  if (hundreds > 0) {
    parts.push(`${ENGLISH_ONES[hundreds]!} hundred`);
  }
  if (remainder > 0) {
    if (remainder < 20) {
      parts.push(ENGLISH_ONES[remainder]!);
    } else {
      const tens = Math.floor(remainder / 10);
      const ones = remainder % 10;
      parts.push(ones > 0 ? `${ENGLISH_TENS[tens]!}-${ENGLISH_ONES[ones]!}` : ENGLISH_TENS[tens]!);
    }
  }
  return parts.join(' ');
}

function readEnglishWholeDigits(digits: string): string {
  if (digits === '0') return 'zero';
  const padded = digits.padStart(Math.ceil(digits.length / 3) * 3, '0');
  const groupCount = padded.length / 3;
  const parts: string[] = [];
  for (let i = 0; i < groupCount; i += 1) {
    const chunk = Number(padded.slice(i * 3, i * 3 + 3));
    if (chunk === 0) continue;
    const scaleIndex = groupCount - 1 - i;
    const scale = ENGLISH_SCALES[scaleIndex] ?? '';
    const words = readEnglishUnder1000(chunk);
    parts.push(scale ? `${words} ${scale}` : words);
  }
  return parts.join(' ');
}

function englishAmountInWords(amount: string, currency: string): string | null {
  const code = currency.trim().toUpperCase();
  if (!ISO_CURRENCY_RE.test(code)) return null;
  const match = NON_NEGATIVE_DECIMAL_RE.exec(amount.trim());
  if (!match) return null;
  const rawWhole = match[1] as string;
  const rawFrac = match[2] ?? '';
  const wholeDigits = rawWhole.replace(/^0+(?=\d)/, '');
  if (wholeDigits.length > AMOUNT_IN_WORDS_MAX_DIGITS) return null;
  const fracDigits = rawFrac.replace(/0+$/, '');

  const knownUnit = ENGLISH_CURRENCY_UNITS[code];
  const unit: CurrencyWordUnit = knownUnit ?? {
    majorSingular: code,
    majorPlural: code,
    minorDigits: 0,
  };
  const wholeWords = readEnglishWholeDigits(wholeDigits);
  const capitalized = `${wholeWords.charAt(0).toUpperCase()}${wholeWords.slice(1)}`;
  const majorLabel = wholeDigits === '1' ? unit.majorSingular : unit.majorPlural;

  if (fracDigits === '') {
    return `${capitalized} ${majorLabel} only`;
  }

  if (knownUnit && fracDigits.length > knownUnit.minorDigits) {
    return null;
  }

  if (unit.minorDigits === 2 && fracDigits.length <= 2 && unit.minorSingular && unit.minorPlural) {
    const cents = Number(fracDigits.padEnd(2, '0'));
    const centsWords = readEnglishUnder1000(cents);
    const minorLabel = cents === 1 ? unit.minorSingular : unit.minorPlural;
    return `${capitalized} ${majorLabel} and ${centsWords} ${minorLabel}`;
  }

  const numerator = fracDigits.replace(/^0+/, '');
  const denominator = `1${'0'.repeat(fracDigits.length)}`;
  return `${capitalized} ${majorLabel} and ${numerator}/${denominator}`;
}

export function formatVoucherPrintAmountInWords(
  amount: string,
  currency: string,
  isGlobal: boolean,
): string | null {
  const code = currency.trim().toUpperCase();
  if (!isGlobal) {
    return code === 'VND' ? (dongInWords(amount) ?? null) : null;
  }
  return englishAmountInWords(amount, code);
}

export function voucherPrintSignatures(
  template: FinanceVoucherPrintPayloadResult['template'],
  isGlobal: boolean,
): string[] {
  if (isGlobal) {
    switch (template) {
      case '01-TT':
        return ['Payer', 'Prepared By', 'Cashier', 'Chief Accountant', 'Director'];
      case '02-TT':
        return ['Payee', 'Prepared By', 'Cashier', 'Chief Accountant', 'Director'];
      case 'UNC':
        return ['Chief Accountant', 'Account Holder', 'Teller', 'Controller', 'Director'];
      case '01-VT':
        return ['Deliverer', 'Prepared By', 'Warehouse Keeper', 'Chief Accountant', 'Director'];
      case '02-VT':
        return ['Receiver', 'Prepared By', 'Warehouse Keeper', 'Chief Accountant', 'Director'];
    }
  }
  switch (template) {
    case '01-TT':
      return ['Người nộp tiền', 'Người lập phiếu', 'Thủ quỹ', 'Kế toán trưởng', 'Giám đốc'];
    case '02-TT':
      return ['Người nhận tiền', 'Người lập phiếu', 'Thủ quỹ', 'Kế toán trưởng', 'Giám đốc'];
    case 'UNC':
      return ['Kế toán trưởng', 'Chủ tài khoản', 'Giao dịch viên', 'Kiểm soát viên', 'Giám đốc'];
    case '01-VT':
      return ['Người giao hàng', 'Người lập phiếu', 'Thủ kho', 'Kế toán trưởng', 'Giám đốc'];
    case '02-VT':
      return ['Người nhận hàng', 'Người lập phiếu', 'Thủ kho', 'Kế toán trưởng', 'Giám đốc'];
  }
}

export function formatVoucherPrintPartyName(
  partyName: string | null | undefined,
  personName: string | null | undefined,
  isGlobal: boolean,
): string | null {
  if (partyName) {
    if (!personName) return partyName;
    return isGlobal ? `${partyName} (Attn: ${personName})` : `${partyName} (Ng: ${personName})`;
  }
  return personName ?? null;
}

export function voucherPrintPrefixesForRegime(
  regime: AccountingRegime = 'tt133',
): VoucherPrintAccountPrefixes {
  const intl = isInternationalRegime(regime);
  return {
    // VN VAT sub-accounts span 133* (1331, 1332) and 333* (3331, 33311); international regimes use exact 4-digit codes from accountFor().
    vatInput: intl ? accountFor(regime, 'vat_input') : accountFor(regime, 'vat_input').slice(0, 3),
    vatOutput: intl ? accountFor(regime, 'vat_output') : accountFor(regime, 'vat_output').slice(0, 3),
    cashOnHand: accountFor(regime, 'cash_on_hand'),
    bankAccount: accountFor(regime, 'bank_account'),
    accountsReceivable: accountFor(regime, 'accounts_receivable'),
    accountsPayable: accountFor(regime, 'accounts_payable'),
    fxGain: accountFor(regime, 'fx_gain'),
    fxLoss: accountFor(regime, 'fx_loss'),
  };
}

function isVatAccount(code: string, prefixes: VoucherPrintAccountPrefixes): boolean {
  return code.startsWith(prefixes.vatInput) || code.startsWith(prefixes.vatOutput);
}

function preferredSettlementPrefixes(vatCode: string, prefixes: VoucherPrintAccountPrefixes): readonly string[] {
  if (vatCode.startsWith(prefixes.vatInput)) {
    return [prefixes.accountsPayable, prefixes.cashOnHand, prefixes.bankAccount, prefixes.accountsReceivable];
  }
  return [prefixes.accountsReceivable, prefixes.cashOnHand, prefixes.bankAccount, prefixes.accountsPayable];
}

function isFxDiffAccount(code: string, prefixes: VoucherPrintAccountPrefixes): boolean {
  return code.startsWith(prefixes.fxGain) || code.startsWith(prefixes.fxLoss);
}

function preferredFxControlPrefixes(fxCode: string, prefixes: VoucherPrintAccountPrefixes): readonly string[] {
  if (fxCode.startsWith(prefixes.fxGain)) return [prefixes.accountsPayable, prefixes.accountsReceivable];
  return [prefixes.accountsReceivable, prefixes.accountsPayable];
}

function isCashOrBankAccount(code: string, prefixes: VoucherPrintAccountPrefixes): boolean {
  return code.startsWith(prefixes.cashOnHand) || code.startsWith(prefixes.bankAccount);
}

function pickPairedMemo(
  debit: SideBucket,
  credit: SideBucket,
  debitCount: number,
  creditCount: number,
  prefixes: VoucherPrintAccountPrefixes,
): string | null {
  if (!debit.memo) return credit.memo;
  if (!credit.memo) return debit.memo;
  if (debit.memo === credit.memo) return debit.memo;
  const debitIsVat = isVatAccount(debit.accountCode, prefixes);
  const creditIsVat = isVatAccount(credit.accountCode, prefixes);
  if (debitIsVat && !creditIsVat) return debit.memo;
  if (creditIsVat && !debitIsVat) return credit.memo;
  const debitIsFx = isFxDiffAccount(debit.accountCode, prefixes);
  const creditIsFx = isFxDiffAccount(credit.accountCode, prefixes);
  if (debitIsFx && !creditIsFx) return debit.memo;
  if (creditIsFx && !debitIsFx) return credit.memo;
  const debitIsCash = isCashOrBankAccount(debit.accountCode, prefixes);
  const creditIsCash = isCashOrBankAccount(credit.accountCode, prefixes);
  if (debitIsCash && !creditIsCash) return credit.memo;
  if (creditIsCash && !debitIsCash) return debit.memo;
  if (debitCount === 1 && creditCount > 1) return credit.memo;
  return debit.memo;
}

function pairBuckets(
  d: SideBucket,
  c: SideBucket,
  debitCount: number,
  creditCount: number,
  currency: string,
  prefixes: VoucherPrintAccountPrefixes,
  target: FinanceVoucherPrintPayloadLine[],
): void {
  const paired = d.remaining.lessThan(c.remaining) ? d.remaining : c.remaining;
  if (!paired.greaterThan(0)) return;
  target.push({
    debitAccount: d.accountCode,
    creditAccount: c.accountCode,
    amount: toMoney(paired),
    currency,
    memo: pickPairedMemo(d, c, debitCount, creditCount, prefixes),
  });
  d.remaining = d.remaining.minus(paired);
  c.remaining = c.remaining.minus(paired);
}

export function buildVoucherPrintLinesFromJournal(
  jlines: readonly JournalLineForPrint[],
  currency = 'VND',
  regime: AccountingRegime = 'tt133',
): FinanceVoucherPrintPayloadLine[] {
  const prefixes = voucherPrintPrefixesForRegime(regime);
  const debits: SideBucket[] = [];
  const credits: SideBucket[] = [];

  for (const jl of jlines) {
    const d = money(jl.debit);
    const c = money(jl.credit);
    const memo = jl.memo ?? null;
    if (d.greaterThan(0)) {
      debits.push({ accountCode: jl.account_code, remaining: d, memo });
    }
    if (c.greaterThan(0)) {
      credits.push({ accountCode: jl.account_code, remaining: c, memo });
    }
  }

  // Pair VAT lines (133*/333* for VN or 1150/2200 for international regimes) with their settlement/receivable/payable
  // control accounts first so M-to-N journals with discounts or sales deductions never pair VAT against deduction accounts.
  const vatLines: FinanceVoucherPrintPayloadLine[] = [];
  for (const d of debits) {
    if (!isVatAccount(d.accountCode, prefixes) || d.remaining.lessThanOrEqualTo(0)) continue;
    for (const prefix of preferredSettlementPrefixes(d.accountCode, prefixes)) {
      for (const c of credits) {
        if (d.remaining.lessThanOrEqualTo(0)) break;
        if (c.remaining.lessThanOrEqualTo(0) || !c.accountCode.startsWith(prefix)) continue;
        pairBuckets(d, c, debits.length, credits.length, currency, prefixes, vatLines);
      }
    }
  }
  for (const c of credits) {
    if (!isVatAccount(c.accountCode, prefixes) || c.remaining.lessThanOrEqualTo(0)) continue;
    for (const prefix of preferredSettlementPrefixes(c.accountCode, prefixes)) {
      for (const d of debits) {
        if (c.remaining.lessThanOrEqualTo(0)) break;
        if (d.remaining.lessThanOrEqualTo(0) || !d.accountCode.startsWith(prefix)) continue;
        pairBuckets(d, c, debits.length, credits.length, currency, prefixes, vatLines);
      }
    }
  }

  // Pair FX gain/loss lines (515*/635* for VN or 7050/7150 for international regimes) with receivable/payable control
  // accounts before generic greedy pairing so multi-line FX vouchers never pair FX lines against unrelated revenue/expense lines.
  const fxLines: FinanceVoucherPrintPayloadLine[] = [];
  for (const d of debits) {
    if (!isFxDiffAccount(d.accountCode, prefixes) || d.remaining.lessThanOrEqualTo(0)) continue;
    for (const prefix of preferredFxControlPrefixes(d.accountCode, prefixes)) {
      for (const c of credits) {
        if (d.remaining.lessThanOrEqualTo(0)) break;
        if (c.remaining.lessThanOrEqualTo(0) || !c.accountCode.startsWith(prefix)) continue;
        pairBuckets(d, c, debits.length, credits.length, currency, prefixes, fxLines);
      }
    }
  }
  for (const c of credits) {
    if (!isFxDiffAccount(c.accountCode, prefixes) || c.remaining.lessThanOrEqualTo(0)) continue;
    for (const prefix of preferredFxControlPrefixes(c.accountCode, prefixes)) {
      for (const d of debits) {
        if (c.remaining.lessThanOrEqualTo(0)) break;
        if (d.remaining.lessThanOrEqualTo(0) || !d.accountCode.startsWith(prefix)) continue;
        pairBuckets(d, c, debits.length, credits.length, currency, prefixes, fxLines);
      }
    }
  }

  const mainLines: FinanceVoucherPrintPayloadLine[] = [];
  let di = 0;
  let ci = 0;

  while (di < debits.length && ci < credits.length) {
    const d = debits[di]!;
    const c = credits[ci]!;
    if (d.remaining.lessThanOrEqualTo(0)) {
      di++;
      continue;
    }
    if (c.remaining.lessThanOrEqualTo(0)) {
      ci++;
      continue;
    }
    pairBuckets(d, c, debits.length, credits.length, currency, prefixes, mainLines);
    if (d.remaining.lessThanOrEqualTo(0)) di++;
    if (c.remaining.lessThanOrEqualTo(0)) ci++;
  }

  const result = [...mainLines, ...vatLines, ...fxLines];

  while (di < debits.length) {
    const d = debits[di++]!;
    if (d.remaining.greaterThan(0)) {
      result.push({
        debitAccount: d.accountCode,
        creditAccount: null,
        amount: toMoney(d.remaining),
        currency,
        memo: d.memo,
      });
    }
  }

  while (ci < credits.length) {
    const c = credits[ci++]!;
    if (c.remaining.greaterThan(0)) {
      result.push({
        debitAccount: null,
        creditAccount: c.accountCode,
        amount: toMoney(c.remaining),
        currency,
        memo: c.memo,
      });
    }
  }

  return result;
}

export function buildUnpostedDocumentPrintLines(
  direction: string,
  plines: readonly UnpostedDocumentLineForPrint[],
  vatAmount: string | null | undefined,
  currency: string,
  regime: AccountingRegime = 'tt133',
  isGlobal = false,
): FinanceVoucherPrintPayloadLine[] {
  const defaultReceivable = accountFor(regime, 'accounts_receivable');
  const defaultPayable = accountFor(regime, 'accounts_payable');
  const defaultVatInput = accountFor(regime, 'vat_input');
  const defaultVatOutput = accountFor(regime, 'vat_output');
  const lines: FinanceVoucherPrintPayloadLine[] = [];

  for (const pl of plines) {
    const lineAmt = money(pl.amount);
    const isNegative = lineAmt.lessThan(0);
    const rawDebit = direction === 'purchase' ? pl.debit_account : (pl.debit_account ?? defaultReceivable);
    const rawCredit = direction === 'purchase' ? (pl.credit_account ?? defaultPayable) : pl.credit_account;
    lines.push({
      debitAccount: isNegative ? rawCredit : rawDebit,
      creditAccount: isNegative ? rawDebit : rawCredit,
      amount: toMoney(lineAmt.abs()),
      currency,
      memo: pl.description ?? null,
      itemName: pl.description,
      unit: pl.unit,
      quantity: pl.quantity ?? undefined,
      unitPrice: pl.unit_price ?? undefined,
    });
  }

  if (vatAmount && !money(vatAmount).isZero()) {
    const vatAmt = money(vatAmount);
    const isNegativeVat = vatAmt.lessThan(0);
    const counterAccount =
      direction === 'purchase'
        ? (plines[0]?.credit_account ?? defaultPayable)
        : (plines[0]?.debit_account ?? defaultReceivable);
    const rawDebit = direction === 'purchase' ? defaultVatInput : counterAccount;
    const rawCredit = direction === 'purchase' ? counterAccount : defaultVatOutput;
    lines.push({
      debitAccount: isNegativeVat ? rawCredit : rawDebit,
      creditAccount: isNegativeVat ? rawDebit : rawCredit,
      amount: toMoney(vatAmt.abs()),
      currency,
      memo: isGlobal ? 'Sales Tax / VAT' : 'Thuế GTGT',
    });
  }

  return lines;
}

function formatDateValue(value: unknown): string {
  return typeof value === 'object' && value !== null && 'toISOString' in value
    ? (value as Date).toISOString().slice(0, 10)
    : String(value);
}

function validBooksDate(date: string): string | null {
  return ISO_DATE_RE.test(date) ? date : null;
}

export const printPayload = defineQuery({
  name: 'finance.voucher.print_payload',
  input: zFinanceVoucherPrintPayloadInput,
  access: ALL,
  handler: async (ctx, input): Promise<FinanceVoucherPrintPayloadResult> => {
    const cv = await ctx.trx
      .selectFrom('ludy_finance.cash_voucher as v')
      .leftJoin('ludy_kernel.party as p', (j) => j.onRef('p.org_id', '=', 'v.org_id').onRef('p.id', '=', 'v.party_id'))
      .leftJoin('ludy_kernel.tenant as t', (j) => j.onRef('t.org_id', '=', 'v.org_id'))
      .innerJoin('ludy_kernel.legal_entity as e', (j) => j.onRef('e.org_id', '=', 'v.org_id').onRef('e.id', '=', 'v.legal_entity_id'))
      .leftJoin('ludy_finance.journal_entry as j', (join) =>
        join
          .onRef('j.org_id', '=', 'v.org_id')
          .onRef('j.source_id', '=', 'v.id')
          .on('j.source_type', '=', 'finance.cash_voucher')
          .on('j.reverses_entry_id', 'is', null)
          .on(latestRevision('j'))
      )
      .leftJoin('ludy_finance.journal_entry as rev', (join) =>
        join
          .onRef('rev.org_id', '=', 'j.org_id')
          .onRef('rev.reverses_entry_id', '=', 'j.id')
      )
      .select(['v.voucher_type', 'v.number', 'v.voucher_date', 'v.cash_account', 'v.party_id', 'v.legal_entity_id', 'v.fx_settlements'])
      .select(['p.name as party_name', 'p.tax_code as party_tax_code', 'p.address as party_address'])
      .select(['v.person_name', 'v.description', 'v.amount'])
      .select([
        'e.name as company_name',
        'e.is_default as is_default_entity',
        't.address as tenant_address',
        't.base_currency as book_currency',
        't.localization_pack as localization_pack',
        'e.tax_code as company_tax_code',
        'j.id as entry_id',
      ])
      .select(['rev.id as reversed_by_id'])
      .where('v.org_id', '=', ctx.orgId)
      .where('v.id', '=', input.id)
      .executeTakeFirst();

    if (cv) {
      const bookCurrency = (cv.book_currency ?? 'VND').trim().toUpperCase();
      const isGlobal = isGlobalPack({ localization_pack: cv.localization_pack });
      const voucherDate = formatDateValue(cv.voucher_date);
      const lines: FinanceVoucherPrintPayloadLine[] = [];
      if (cv.entry_id) {
        const { regime } = await effectiveBooksRegime(ctx, cv.legal_entity_id, validBooksDate(voucherDate));
        const jlines = await ctx.trx
          .selectFrom('ludy_finance.journal_line')
          .select(['line_no', 'account_code', 'debit', 'credit', 'memo'])
          .where('org_id', '=', ctx.orgId)
          .where('entry_id', '=', cv.entry_id)
          .orderBy('line_no')
          .execute();

        const localizedLines: JournalLineForPrint[] = jlines.map((jl) => ({
          account_code: jl.account_code,
          debit: jl.debit,
          credit: jl.credit,
          memo: localizePostedVoucherJournalMemo(jl.memo, jl.line_no, cv.fx_settlements, isGlobal),
        }));

        lines.push(...buildVoucherPrintLinesFromJournal(localizedLines, bookCurrency, regime));
      }

      const template: FinanceVoucherPrintPayloadResult['template'] =
        cv.voucher_type === 'cash_receipt' ? '01-TT' : cv.voucher_type === 'cash_payment' ? '02-TT' : 'UNC';

      return {
        template,
        companyName: cv.company_name ?? '',
        companyTaxCode: cv.company_tax_code ?? null,
        companyAddress: cv.is_default_entity ? (cv.tenant_address ?? null) : null,
        voucherCode: voucherCode(cv.voucher_type, cv.number),
        voucherDate,
        partyName: formatVoucherPrintPartyName(cv.party_name, cv.person_name, isGlobal),
        partyAddress: cv.party_address ?? null,
        reason: cv.description,
        totalAmount: cv.amount,
        currency: bookCurrency,
        amountInWords: formatVoucherPrintAmountInWords(cv.amount, bookCurrency, isGlobal),
        lines,
        signatures: voucherPrintSignatures(template, isGlobal),
        draftWatermark: !cv.entry_id || !!cv.reversed_by_id,
        watermarkKind: cv.reversed_by_id ? 'reversed' : (!cv.entry_id ? 'draft' : undefined),
      };
    }

    const pd = await ctx.trx
      .selectFrom('ludy_finance.purchase_document as d')
      .leftJoin('ludy_kernel.party as p', (j) => j.onRef('p.org_id', '=', 'd.org_id').onRef('p.id', '=', 'd.party_id'))
      .leftJoin('ludy_kernel.tenant as t', (j) => j.onRef('t.org_id', '=', 'd.org_id'))
      .innerJoin('ludy_kernel.legal_entity as e', (j) => j.onRef('e.org_id', '=', 'd.org_id').onRef('e.id', '=', 'd.legal_entity_id'))
      .leftJoin('ludy_finance.journal_entry as j', (join) =>
        join
          .onRef('j.org_id', '=', 'd.org_id')
          .onRef('j.source_id', '=', 'd.id')
          .on('j.source_type', '=', 'finance.purchase_document')
          .on('j.reverses_entry_id', 'is', null)
          .on(latestRevision('j'))
      )
      .leftJoin('ludy_finance.journal_entry as rev', (join) =>
        join
          .onRef('rev.org_id', '=', 'j.org_id')
          .onRef('rev.reverses_entry_id', '=', 'j.id')
      )
      .leftJoin('ludy_finance.purchase_document_void as v', (join) =>
        join
          .onRef('v.org_id', '=', 'd.org_id')
          .onRef('v.document_id', '=', 'd.id')
      )
      .select(['d.direction', 'd.invoice_series', 'd.invoice_number', 'd.invoice_date', 'd.legal_entity_id'])
      .select(['d.total', 'd.vat_amount', 'p.name as party_name', 'p.tax_code as party_tax_code', 'p.address as party_address'])
      .select([
        'e.name as company_name',
        'e.is_default as is_default_entity',
        't.address as tenant_address',
        't.base_currency as book_currency',
        't.localization_pack as localization_pack',
        'e.tax_code as company_tax_code',
        'j.id as entry_id',
      ])
      .select(['rev.id as reversed_by_id', 'v.document_id as voided_id'])
      .where('d.org_id', '=', ctx.orgId)
      .where('d.id', '=', input.id)
      .executeTakeFirst();

    if (pd) {
      const bookCurrency = (pd.book_currency ?? 'VND').trim().toUpperCase();
      const isGlobal = isGlobalPack({ localization_pack: pd.localization_pack });
      const voucherDate = formatDateValue(pd.invoice_date);
      const lines: FinanceVoucherPrintPayloadLine[] = [];
      const { regime } = await effectiveBooksRegime(ctx, pd.legal_entity_id, validBooksDate(voucherDate));
      if (pd.entry_id) {
        const jlines = await ctx.trx
          .selectFrom('ludy_finance.journal_line')
          .select(['account_code', 'debit', 'credit', 'memo'])
          .where('org_id', '=', ctx.orgId)
          .where('entry_id', '=', pd.entry_id)
          .orderBy('line_no')
          .execute();
        lines.push(...buildVoucherPrintLinesFromJournal(jlines, bookCurrency, regime));
      } else {
        const plines = await ctx.trx
          .selectFrom('ludy_finance.purchase_line')
          .select(['debit_account', 'credit_account', 'amount', 'description', 'unit', 'quantity', 'unit_price'])
          .where('org_id', '=', ctx.orgId)
          .where('document_id', '=', input.id)
          .orderBy('line_no')
          .execute();
        lines.push(...buildUnpostedDocumentPrintLines(pd.direction, plines, pd.vat_amount, bookCurrency, regime, isGlobal));
      }

      const template: FinanceVoucherPrintPayloadResult['template'] = pd.direction === 'purchase' ? '01-VT' : '02-VT';

      return {
        template,
        companyName: pd.company_name ?? '',
        companyTaxCode: pd.company_tax_code ?? null,
        companyAddress: pd.is_default_entity ? (pd.tenant_address ?? null) : null,
        voucherCode: pd.invoice_series ? `${pd.invoice_series}${pd.invoice_number}` : pd.invoice_number,
        voucherDate,
        partyName: pd.party_name ?? null,
        partyAddress: pd.party_address ?? null,
        reason: null,
        totalAmount: pd.total,
        currency: bookCurrency,
        amountInWords: formatVoucherPrintAmountInWords(pd.total, bookCurrency, isGlobal),
        lines,
        signatures: voucherPrintSignatures(template, isGlobal),
        draftWatermark: !pd.entry_id || !!pd.reversed_by_id || !!pd.voided_id,
        watermarkKind: pd.voided_id ? 'voided' : (pd.reversed_by_id ? 'reversed' : (!pd.entry_id ? 'draft' : undefined)),
      };
    }

    const prop = await ctx.trx
      .selectFrom('ludy_kernel.proposal as p')
      .leftJoin('ludy_kernel.tenant as t', (j) => j.onRef('t.org_id', '=', 'p.org_id'))
      .innerJoin('ludy_kernel.legal_entity as e', (j) => j.onRef('e.org_id', '=', 'p.org_id').onRef('e.id', '=', 'p.legal_entity_id'))
      .select([
        'p.kind',
        'p.payload',
        'p.legal_entity_id',
        'e.name as company_name',
        'e.is_default as is_default_entity',
        't.address as tenant_address',
        't.base_currency as book_currency',
        't.localization_pack as localization_pack',
        'e.tax_code as company_tax_code',
        'p.status',
      ])
      .where('p.org_id', '=', ctx.orgId)
      .where('p.id', '=', input.id)
      .executeTakeFirst();

    if (prop && prop.kind === 'finance.cash_voucher' && prop.status === 'pending') {
      const bookCurrency = (prop.book_currency ?? 'VND').trim().toUpperCase();
      const isGlobal = isGlobalPack({ localization_pack: prop.localization_pack });
      const payloadSchema = z.object({
        type: z.enum(['cash_receipt', 'cash_payment', 'bank_credit', 'bank_debit']),
        date: z.string(),
        cashAccount: z.string(),
        party: z.object({ id: z.string(), name: z.string() }).nullable().optional(),
        personName: z.string().nullable().optional(),
        description: z.string().nullable(),
        total: z.string(),
        feeSettlement: zVoucherBankFeeSettlement.optional(),
        lines: z.array(z.object({
          account: z.string(),
          amount: z.string(),
          memo: z.string().nullable().optional(),
          fxSettlement: zVoucherFxSettlement.optional(),
        }))
      });
      const parsed = payloadSchema.safeParse(prop.payload);
      if (!parsed.success) throw new DomainError('VOUCHER_NOT_FOUND', 404, 'Không tìm thấy chứng từ');
      const payload = parsed.data;
      const { regime } = await effectiveBooksRegime(ctx, prop.legal_entity_id, validBooksDate(payload.date));
      const journalDrafts = buildVoucherJournalEntries({
        type: payload.type,
        cashAccount: payload.cashAccount,
        description: payload.description ?? '',
        ...(payload.feeSettlement ? { feeSettlement: payload.feeSettlement } : {}),
        lines: payload.lines.map((line) => ({
          account: line.account,
          amount: line.amount,
          ...(line.memo ? { memo: line.memo } : {}),
          ...(line.fxSettlement ? { fxSettlement: line.fxSettlement } : {}),
        })),
      });
      const lines = buildVoucherPrintLinesFromJournal(
        journalDrafts.map((j) => {
          let memo: string | null = j.memo || null;
          if (isGlobal) {
            if (j.isFeeLine) {
              memo = ENGLISH_FEE_MEMO;
            } else if (j.isFxDiff && j.voucherLineNo !== undefined) {
              const fx = payload.lines[j.voucherLineNo - 1]?.fxSettlement;
              if (fx) {
                memo = formatEnglishFxDiffMemo(fx);
              }
            }
          }
          return {
            account_code: j.accountCode,
            debit: j.debit,
            credit: j.credit,
            memo,
          };
        }),
        bookCurrency,
        regime,
      );

      const template: FinanceVoucherPrintPayloadResult['template'] =
        payload.type === 'cash_receipt' ? '01-TT' : payload.type === 'cash_payment' ? '02-TT' : 'UNC';

      return {
        template,
        companyName: prop.company_name ?? '',
        companyTaxCode: prop.company_tax_code ?? null,
        companyAddress: prop.is_default_entity ? (prop.tenant_address ?? null) : null,
        voucherCode: '',
        voucherDate: payload.date,
        partyName: formatVoucherPrintPartyName(payload.party?.name, payload.personName, isGlobal),
        partyAddress: null,
        reason: payload.description,
        totalAmount: payload.total,
        currency: bookCurrency,
        amountInWords: formatVoucherPrintAmountInWords(payload.total, bookCurrency, isGlobal),
        lines,
        signatures: voucherPrintSignatures(template, isGlobal),
        draftWatermark: true,
        watermarkKind: 'draft',
      };
    }

    throw new DomainError('VOUCHER_NOT_FOUND', 404, 'Không tìm thấy chứng từ');
  }
});
