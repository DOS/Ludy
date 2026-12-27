// SPDX-License-Identifier: AGPL-3.0-only
// The print view of one posted cash voucher, a phiếu thu or a phiếu chi (#6814). Pure helpers, no React, so they are unit tested.
//
// The paper is Ludy's OWN layout, titled "Phiếu thu" or "Phiếu chi". It does not carry a form number (no "Mẫu số 01-TT" or "02-TT") and does not claim to follow a circular: the primary text of those forms has not been read, and a form is
// never laid out from memory (the question is on #61). The signature lines are chosen as the usual roles of a cash voucher and live in ONE list, VOUCHER_SIGNATURES below: when #61 answers, that list and its strings
// (`vouchers.print.signatures`) are the only places to change.
import type { CashVoucherPrintView, VoucherType } from '@ludy/kernel-contract';
import { AMOUNT_IN_WORDS_MAX_DIGITS, dongInWords } from '@ludy/l10n-vn';

// The vouchers that have a paper: money handed over in cash. A bank credit or debit (báo Có, báo Nợ) is the bank's notice and needs no signatures of ours.
export const PRINTABLE_VOUCHER_TYPES = ['cash_receipt', 'cash_payment'] as const;
export type PrintableVoucherType = (typeof PRINTABLE_VOUCHER_TYPES)[number];

export function isPrintableVoucherType(type: VoucherType): type is PrintableVoucherType {
  return (PRINTABLE_VOUCHER_TYPES as readonly string[]).includes(type);
}

// The names of the signature lines, in the order they print, left to right. Each is a key of `vouchers.print.signatures` in both languages.
export const SIGNATURE_KEYS = ['director', 'chiefAccountant', 'preparer', 'payer', 'payee', 'cashier'] as const;
export type SignatureKey = (typeof SIGNATURE_KEYS)[number];

// THE one list of signature lines of each paper (#6814): who the money comes from or goes to is the only difference between the two.
export const VOUCHER_SIGNATURES: Readonly<Record<PrintableVoucherType, readonly SignatureKey[]>> = {
  cash_receipt: ['director', 'chiefAccountant', 'preparer', 'payer', 'cashier'],
  cash_payment: ['director', 'chiefAccountant', 'preparer', 'payee', 'cashier'],
};

// What the page can show for a voucher the kernel answered with (or null for none): the paper, or the reason there is none. The entry is what posted the voucher; without it nothing was posted.
export type VoucherPrintState = 'missing' | 'not_cash' | 'not_posted' | 'ready';

export function voucherPrintState(voucher: Pick<CashVoucherPrintView, 'type' | 'journalEntryId'> | null | undefined): VoucherPrintState {
  if (!voucher) return 'missing';
  if (!isPrintableVoucherType(voucher.type)) return 'not_cash';
  if (!voucher.journalEntryId) return 'not_posted';
  return 'ready';
}

// The lines of the entry as the paper lists them: every line, in the order they were posted, with an empty side left blank rather than printed as a zero.
export interface PrintedLine {
  lineNo: number;
  account: string;
  debit: string | null;
  credit: string | null;
}

const isZero = (amount: string): boolean => !/[1-9]/.test(amount);

// The part of a journal entry (finance.journal.get) the paper reads: its lines.
export interface EntryLines {
  lines: ReadonlyArray<{ lineNo: number; accountCode: string; accountName: string; debit: string; credit: string }>;
}

export function printedLines(entry: EntryLines): PrintedLine[] {
  return entry.lines
    .toSorted((a, b) => a.lineNo - b.lineNo)
    .map((l) => ({
      lineNo: l.lineNo,
      account: l.accountName ? `${l.accountCode} · ${l.accountName}` : l.accountCode,
      debit: isZero(l.debit) ? null : l.debit,
      credit: isZero(l.credit) ? null : l.credit,
    }));
}

interface CurrencyWordUnit {
  majorSingular: string;
  majorPlural: string;
  minorSingular?: string | undefined;
  minorPlural?: string | undefined;
  minorDigits: number;
}

const ISO_CURRENCY_RE = /^[A-Z]{3}$/;
const NON_NEGATIVE_DECIMAL_RE = /^(\d+)(?:\.(\d+))?$/;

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

/**
 * Formats a non-negative decimal amount string in English currency words, reading digits purely as
 * text (zero JS float math on the amount) for Global / non-VND printed vouchers (#12345).
 */
export function englishAmountInWords(amount: string, currency: string): string | null {
  const code = currency.trim().toUpperCase();
  if (!ISO_CURRENCY_RE.test(code)) return null;
  const match = NON_NEGATIVE_DECIMAL_RE.exec(amount.trim());
  if (!match) return null;
  const rawWhole = match[1] as string;
  const rawFrac = match[2] ?? '';
  const wholeDigits = rawWhole.replace(/^0+(?=\d)/, '');
  if (wholeDigits.length > AMOUNT_IN_WORDS_MAX_DIGITS) return null;
  const fracDigits = rawFrac.replace(/0+$/, '');

  const unit: CurrencyWordUnit = ENGLISH_CURRENCY_UNITS[code] ?? {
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

/**
 * Formats the printed voucher's "In words" line:
 * - Vietnam VND vouchers preserve 100% of `dongInWords(amount)` output.
 * - Global or non-VND vouchers emit English currency-aware words and never output Vietnamese "đồng".
 */
export function formatVoucherAmountInWords(
  amount: string,
  options?: {
    currency?: string | null | undefined;
    isGlobal?: boolean | undefined;
  },
): string | null {
  const rawCurrency = options?.currency?.trim().toUpperCase() ?? '';
  const currency = ISO_CURRENCY_RE.test(rawCurrency) ? rawCurrency : 'VND';
  if (!options?.isGlobal && currency === 'VND') {
    return dongInWords(amount);
  }
  return englishAmountInWords(amount, currency);
}
