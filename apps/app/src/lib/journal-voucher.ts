// The general journal voucher form (NVK, #888): what the SPA checks before it asks, so the user sees a mistake on the
// form. The kernel checks every rule again (finance.journal_voucher.prepare, then finance.journal_voucher.record when
// approved) and decides.
import { JOURNAL_VOUCHER_MAX_LINES, needsParty } from '@ludy/kernel-contract';
import { isZeroAmount } from './decimal.ts';
import { normalizeAmount } from './vouchers.ts';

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
  lines: Array<{ account: string; debit: string; credit: string; partyId?: string; memo?: string }>;
  // Words that replace the sentence saying the form was copied from an earlier voucher, when the form is not a copy.
  note?: string;
}

// The description and the lines (account, debit, credit) of an entry, in line order. The entry view carries no party or note per line, so those start empty (a line on 131 or 331 asks for its party on the form).
export function journalCopyOf(entry: { description: string; lines: ReadonlyArray<{ lineNo: number; accountCode: string; debit: string; credit: string }> }): JournalCopy {
  const amount = (value: string): string => (isZeroAmount(value) ? '' : value.trim().replace(/^(\d+)\.0+$/, '$1'));
  return {
    description: entry.description,
    lines: [...entry.lines].sort((a, b) => a.lineNo - b.lineNo).map((l) => ({ account: l.accountCode, debit: amount(l.debit), credit: amount(l.credit) })),
  };
}

export interface JournalFormLine {
  account: string;
  partyId: string;
  debit: string;
  credit: string;
}

export interface JournalForm {
  date: string;
  description: string;
  lines: readonly JournalFormLine[];
}

export type JournalFormProblem = 'description' | 'lines' | 'amount' | 'side' | 'party' | 'unbalanced';
export type JournalLineProblem = Extract<JournalFormProblem, 'amount' | 'side' | 'party'>;

const WHOLE = /^\d{1,15}$/;

// An amount as the API takes it: digits, "0" when empty.
export function journalAmount(text: string): string {
  const value = normalizeAmount(text);
  return value === '' ? '0' : value;
}

const positive = (value: string) => WHOLE.test(value) && /[1-9]/.test(value);

// The debits and the credits of the form, as whole VND; an amount that is not one counts as 0.
export function journalTotals(lines: readonly JournalFormLine[]): { debit: string; credit: string } {
  const add = (side: 'debit' | 'credit') =>
    lines.reduce((total, l) => {
      const value = journalAmount(l[side]);
      return WHOLE.test(value) ? total + BigInt(value) : total;
    }, 0n);
  return { debit: add('debit').toString(), credit: add('credit').toString() };
}

// The problem of one line, shown under it (#1515): its amounts first, then its party.
export function journalLineProblem(l: JournalFormLine): JournalLineProblem | null {
  const debit = journalAmount(l.debit);
  const credit = journalAmount(l.credit);
  if (!WHOLE.test(debit) || !WHOLE.test(credit)) return 'amount';
  if (positive(debit) === positive(credit)) return 'side';
  if (!l.partyId && needsParty(l.account)) return 'party';
  return null;
}

// The first problem of the form, in the order the user fills it in, or null.
export function journalFormProblem(form: JournalForm): JournalFormProblem | null {
  if (!form.description.trim()) return 'description';
  if (form.lines.length < 2 || form.lines.length > JOURNAL_VOUCHER_MAX_LINES) return 'lines';
  const problems = form.lines.map(journalLineProblem);
  const amounts = problems.find((p) => p === 'amount' || p === 'side');
  if (amounts) return amounts;
  if (problems.includes('party')) return 'party';
  const totals = journalTotals(form.lines);
  if (totals.debit !== totals.credit) return 'unbalanced';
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
