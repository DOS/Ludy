// The general journal voucher form (NVK, #888): what the SPA checks before it asks, so the user sees a mistake on the
// form. The kernel checks every rule again (finance.journal_voucher.prepare, then finance.journal_voucher.record when
// approved) and decides.
import { CURRENCY_MINOR_UNITS, JOURNAL_VOUCHER_MAX_LINES, isCalendarDate, needsParty, vietnamToday, type AccountingRegime, type CostObjectTag } from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';
import type { Locale } from '../i18n/locale.ts';
import { isZeroAmount } from './decimal.ts';
import { showDecimal } from './decimal-input.ts';
import { isVoucherAmount, normalizeAmount } from './vouchers.ts';

// The entries a new general journal voucher can start from (#6882): an entry posted as a journal voucher that is not itself a reversal. The new voucher is a proposal like any other: nothing is posted by copying.
export const JOURNAL_VOUCHER_SOURCE_TYPE = 'finance.journal_voucher';

export function isCopyableJournalEntry(entry: { sourceType: string; reverses: unknown }): boolean {
  return entry.sourceType === JOURNAL_VOUCHER_SOURCE_TYPE && !entry.reverses;
}

export interface JournalCopy {
  description: string;
  // The voucher date, when the start names one (year-end FX revaluation, #6934); a copy of an entry leaves it empty and starts on today.
  date?: string;
  // The party and memo of a line, when the start names them (a staff advance to settle, #6916; year-end FX revaluation, #6934); a copy of an entry has none.
  lines: Array<{ account: string; debit: string; credit: string; partyId?: string; memo?: string; costObject?: CostObjectTag | undefined }>;
  // Words that replace the sentence saying the form was copied from an earlier voucher, when the form is not a copy.
  note?: string;
}

// The description and the lines (account, debit, credit, cost tag) of an entry, in line order. The entry view carries no party or note per line, so those start empty (a line on 131 or 331 asks for its party on the form).
export function journalCopyOf(entry: { description: string; lines: ReadonlyArray<{ lineNo: number; accountCode: string; debit: string; credit: string; costObject?: CostObjectTag | undefined }> }): JournalCopy {
  const amount = (value: string): string => {
    if (isZeroAmount(value)) return '';
    const trimmed = value.trim();
    return trimmed.includes('.') ? trimmed.replace(/\.?0+$/, '') : trimmed;
  };
  return {
    description: entry.description,
    lines: entry.lines.toSorted((a, b) => a.lineNo - b.lineNo).map((l) => ({ account: l.accountCode, debit: amount(l.debit), credit: amount(l.credit), ...(l.costObject ? { costObject: l.costObject } : {}) })),
  };
}

export interface JournalFormLine {
  account: string;
  partyId: string;
  debit: string;
  credit: string;
  amountLocale?: Locale | undefined;
}

export interface JournalForm {
  date: string;
  description: string;
  lines: readonly JournalFormLine[];
}

export type JournalFormProblem = 'description' | 'lines' | 'amount' | 'side' | 'party' | 'unbalanced';
export type JournalLineProblem = Extract<JournalFormProblem, 'amount' | 'side' | 'party'>;

const plainDecimal = (value: { isZero(): boolean; toFixed(): string }): string => {
  if (value.isZero()) return '0';
  const text = value.toFixed();
  return text.includes('.') ? text.replace(/\.?0+$/, '') : text;
};

// An amount as the API takes it: canonical book-currency decimal string, "0" when empty.
export function journalAmount(text: string, currency = 'VND', locale?: Locale): string {
  const value = normalizeAmount(text, currency, locale);
  return value === '' ? '0' : value;
}

const validAmount = (value: string, currency = 'VND'): boolean => value === '0' || isVoucherAmount(value, currency);
const positive = (value: string, currency = 'VND'): boolean => isVoucherAmount(value, currency);

// The debits and the credits of the form, summed with decimal.js; an invalid amount counts as 0.
export function journalTotals(lines: readonly JournalFormLine[], currency = 'VND', locale?: Locale): { debit: string; credit: string } {
  const add = (side: 'debit' | 'credit') =>
    lines.reduce((total, l) => {
      const value = journalAmount(l[side], currency, l.amountLocale ?? locale);
      return validAmount(value, currency) ? total.plus(value) : total;
    }, new Decimal(0));
  return { debit: plainDecimal(add('debit')), credit: plainDecimal(add('credit')) };
}

export type JournalBalanceSide = 'debit' | 'credit';

export interface JournalImbalance {
  debit: string;
  credit: string;
  signedDifference: string;
  absDifference: string;
  missingSide: JournalBalanceSide | null;
  balanced: boolean;
  hasInvalidAmount: boolean;
  minorUnits: number;
}

export interface JournalAutoBalancePlan {
  targetIndex: number;
  mode: 'fill_line' | 'append_line';
  side: JournalBalanceSide;
  canonicalAmount: string;
  inputAmount: string;
}

// Minor units for the org's book currency from CURRENCY_MINOR_UNITS (defaults to 0 when omitted or unlisted).
export function journalCurrencyMinorUnits(currency = 'VND'): number {
  const code = currency.trim().toUpperCase();
  return Object.hasOwn(CURRENCY_MINOR_UNITS, code) ? CURRENCY_MINOR_UNITS[code]! : 0;
}

// Local calendar ISO date (YYYY-MM-DD) for Global organizations, falling back to Vietnam today on invalid Date inputs.
export function localCalendarIsoDate(now: Date = new Date()): string {
  if (Number.isNaN(now.getTime())) return vietnamToday();
  const year = String(now.getFullYear()).padStart(4, '0');
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  const candidate = `${year}-${month}-${day}`;
  return isCalendarDate(candidate) ? candidate : vietnamToday();
}

// Default manual journal voucher date: local calendar date for Global orgs, Vietnam today (UTC+7) for VN orgs.
export function defaultJournalVoucherDate(options?: { isGlobalOrg?: boolean | undefined; now?: Date | undefined }): string {
  const now = options?.now ?? new Date();
  if (options?.isGlobalOrg) {
    return localCalendarIsoDate(now);
  }
  return vietnamToday(now);
}

// Formats a canonical decimal string for AmountInput in the active locale and book currency; returns "" on malformed input.
export function formatJournalInputAmount(canonicalAmount: string, currency = 'VND', locale: Locale = 'vi'): string {
  const trimmed = canonicalAmount.trim();
  if (!trimmed) return '';
  try {
    const parsed = new Decimal(trimmed);
    if (!parsed.isFinite()) return '';
    const minor = journalCurrencyMinorUnits(currency);
    const quantized = parsed.toDecimalPlaces(minor, Decimal.ROUND_HALF_UP);
    const canonical = plainDecimal(quantized);
    return minor > 0 ? showDecimal(canonical, locale) : canonical;
  } catch {
    return '';
  }
}

// Exact decimal.js imbalance (Debit - Credit), quantized via CURRENCY_MINOR_UNITS with -0 normalized to "0".
export function journalImbalance(lines: readonly JournalFormLine[], currency = 'VND', locale?: Locale): JournalImbalance {
  const minorUnits = journalCurrencyMinorUnits(currency);
  let debitSum = new Decimal(0);
  let creditSum = new Decimal(0);
  let hasInvalidAmount = false;
  for (const l of lines) {
    const lineLocale = l.amountLocale ?? locale;
    const debitValue = journalAmount(l.debit, currency, lineLocale);
    const creditValue = journalAmount(l.credit, currency, lineLocale);
    const debitValid = validAmount(debitValue, currency);
    const creditValid = validAmount(creditValue, currency);
    if (!debitValid || !creditValid) {
      hasInvalidAmount = true;
    }
    if (debitValid) debitSum = debitSum.plus(debitValue);
    if (creditValid) creditSum = creditSum.plus(creditValue);
  }
  const debitQuantized = debitSum.toDecimalPlaces(minorUnits, Decimal.ROUND_HALF_UP);
  const creditQuantized = creditSum.toDecimalPlaces(minorUnits, Decimal.ROUND_HALF_UP);
  const diffQuantized = debitQuantized.minus(creditQuantized).toDecimalPlaces(minorUnits, Decimal.ROUND_HALF_UP);
  const balanced = diffQuantized.isZero();
  const signedDifference = balanced ? '0' : plainDecimal(diffQuantized);
  const absDifference = balanced ? '0' : plainDecimal(diffQuantized.abs());
  const missingSide: JournalBalanceSide | null = balanced ? null : diffQuantized.gt(0) ? 'credit' : 'debit';
  return {
    debit: plainDecimal(debitQuantized),
    credit: plainDecimal(creditQuantized),
    signedDifference,
    absDifference,
    missingSide,
    balanced,
    hasInvalidAmount,
    minorUnits,
  };
}

// Plans a 1-click balancing fill: fills the first empty line (both debit and credit zero) or appends a new balancing
// line when under JOURNAL_VOUCHER_MAX_LINES. Returns null when balanced, invalid, overflowing, or at max lines.
export function planJournalAutoBalance(
  lines: readonly JournalFormLine[],
  currency = 'VND',
  locale: Locale = 'vi',
): JournalAutoBalancePlan | null {
  const imbalance = journalImbalance(lines, currency, locale);
  if (imbalance.balanced || imbalance.missingSide === null || imbalance.hasInvalidAmount) {
    return null;
  }
  if (!isVoucherAmount(imbalance.absDifference, currency)) {
    return null;
  }
  const emptyIndex = lines.findIndex((l) => {
    const lineLocale = l.amountLocale ?? locale;
    return journalAmount(l.debit, currency, lineLocale) === '0' && journalAmount(l.credit, currency, lineLocale) === '0';
  });
  if (emptyIndex >= 0) {
    return {
      targetIndex: emptyIndex,
      mode: 'fill_line',
      side: imbalance.missingSide,
      canonicalAmount: imbalance.absDifference,
      inputAmount: formatJournalInputAmount(imbalance.absDifference, currency, locale),
    };
  }
  if (lines.length >= JOURNAL_VOUCHER_MAX_LINES) {
    return null;
  }
  return {
    targetIndex: lines.length,
    mode: 'append_line',
    side: imbalance.missingSide,
    canonicalAmount: imbalance.absDifference,
    inputAmount: formatJournalInputAmount(imbalance.absDifference, currency, locale),
  };
}

// Immutably applies a 1-click auto-balance plan without mutating caller lines or auto-submitting the voucher.
export function applyJournalAutoBalance<T extends JournalFormLine>(
  lines: readonly T[],
  createLine: () => T,
  currency = 'VND',
  locale: Locale = 'vi',
): { lines: T[]; plan: JournalAutoBalancePlan } | null {
  const plan = planJournalAutoBalance(lines, currency, locale);
  if (!plan) return null;
  const patch =
    plan.side === 'debit'
      ? { debit: plan.inputAmount, credit: '', amountLocale: locale }
      : { debit: '', credit: plan.inputAmount, amountLocale: locale };
  if (plan.mode === 'fill_line') {
    return {
      lines: lines.map((l, index) => (index === plan.targetIndex ? { ...l, ...patch } : l)),
      plan,
    };
  }
  return {
    lines: [...lines, { ...createLine(), ...patch }],
    plan,
  };
}

// The problem of one line, shown under it (#1515): its amounts first, then its party.
export function journalLineProblem(l: JournalFormLine, currency = 'VND', locale?: Locale, regime?: AccountingRegime): JournalLineProblem | null {
  const lineLocale = l.amountLocale ?? locale;
  const debit = journalAmount(l.debit, currency, lineLocale);
  const credit = journalAmount(l.credit, currency, lineLocale);
  if (!validAmount(debit, currency) || !validAmount(credit, currency)) return 'amount';
  if (positive(debit, currency) === positive(credit, currency)) return 'side';
  if (!l.partyId && needsParty(l.account, regime)) return 'party';
  return null;
}

// The first problem of the form, in the order the user fills it in, or null.
export function journalFormProblem(form: JournalForm, currency = 'VND', locale?: Locale, regime?: AccountingRegime): JournalFormProblem | null {
  if (!form.description.trim()) return 'description';
  if (form.lines.length < 2 || form.lines.length > JOURNAL_VOUCHER_MAX_LINES) return 'lines';
  const problems = form.lines.map((l) => journalLineProblem(l, currency, locale, regime));
  const amounts = problems.find((p) => p === 'amount' || p === 'side');
  if (amounts) return amounts;
  if (problems.includes('party')) return 'party';
  const totals = journalTotals(form.lines, currency, locale);
  if (!new Decimal(totals.debit).equals(totals.credit)) return 'unbalanced';
  return null;
}

// The problems finance.journal_voucher.prepare and .record name in a JOURNAL_VOUCHER_INVALID refusal; each has words in
// journalVoucher.problems.
const SERVER_PROBLEMS = ['LINE_SIDE', 'UNBALANCED', 'PARTY_REQUIRED', 'TOTAL_TOO_LARGE', 'TOTAL_MISMATCH', 'PROPOSAL_INVALID'] as const;
export type JournalServerProblem = (typeof SERVER_PROBLEMS)[number];

export function journalVoucherProblem(error: unknown): JournalServerProblem | null {
  const e = error as { code?: unknown; data?: { problems?: unknown } } | null;
  if (e?.code !== 'JOURNAL_VOUCHER_INVALID' || !Array.isArray(e.data?.problems)) return null;
  const first = e.data.problems[0];
  return SERVER_PROBLEMS.find((p) => p === first) ?? null;
}
