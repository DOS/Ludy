// SPDX-License-Identifier: AGPL-3.0-only
// The year-end CIT entry (#6710, slice 2), as pure functions: its stable key, its description, the expense account of the books, the amount and the exact shape of the voucher. The entry is an ordinary general journal
// voucher a person approves (finance.journal_voucher.record), so it has no command of its own and nothing in the voucher's tables names it; like the month-end fee accrual (marketplace-fee-accrual-guard.ts) its STABLE KEY
// is a tag in the voucher's description, `[cit:<year>]`, read back from journal_entry.description and kernel.proposal.payload. The voucher is Dr the CIT expense account (821 under Circular 133, which has no 8211;
// 82111 under Circular 99, whose chart has 8211 with 82111, the CIT-law tax, and 82112, the global minimum tax, below it) / Cr 3334, dated 31 December of the year, for the year's estimated CIT less the credits already on 3334 in that year. Amounts are decimal
// strings through decimal.js; the amount is rounded to the dong, half up.
import { Decimal, money, toMoney, type Money } from '@ludy/l10n-vn';

export const CIT_PAYABLE_ACCOUNT = '3334';

const KEY = /\[cit:(\d{4})\]/;

export const citKey = (year: number): string => `[cit:${year}]`;

// The year a description's key names, or null for a description with none.
export function parseCitKey(description: string): number | null {
  const m = KEY.exec(description);
  return m ? Number(m[1]) : null;
}

// "Chi phí thuế TNDN năm 2026, ước tính [cit:2026]": the proposal's title is made from this text, so it says what it is for the approver.
export const citDescription = (year: number): string => `Chi phí thuế TNDN năm ${year}, ước tính ${citKey(year)}`;

// The tag of a true-up of a PRIOR year's CIT: a general journal voucher whose description carries `[cit-prior:<year>]` (the year of the tax it settles, for example the difference found when the return is filed). The estimate
// leaves such an entry out of what the current year has accrued on 3334, so a true-up does not lower the current year's entry. Only a tag that names an EARLIER year than the estimate's counts: a tag naming the year being
// estimated or a later one is ignored, so the credit stays an accrual of that year and is not booked twice.
// A PostgreSQL POSIX pattern (substring(text, pattern) returns the group: the year), written with bracket expressions instead of backslashes so no escaping can be misread.
export const CIT_PRIOR_PATTERN = '[[]cit-prior:([0-9]{4})[]]';
const PRIOR = /\[cit-prior:(\d{4})\]/;

// The year a description's prior-year tag names, or null for a description with none.
export function parseCitPriorYear(description: string): number | null {
  const m = PRIOR.exec(description);
  return m ? Number(m[1]) : null;
}

// Whether a description marks a true-up of a year before `year`.
export const isPriorYearTrueUp = (description: string, year: number): boolean => {
  const tagged = parseCitPriorYear(description);
  return tagged !== null && tagged < year;
};

// "Điều chỉnh thuế TNDN của năm 2025, ghi bổ sung [cit-prior:2025]": the description of a prior-year true-up, which only the form's request builds.
export const citPriorKey = (year: number): string => `[cit-prior:${year}]`;
export const citTrueUpDescription = (year: number): string => `Điều chỉnh thuế TNDN của năm ${year}, ghi bổ sung ${citPriorKey(year)}`;

// The CIT expense account of the books the year is kept under: 82111 (the CIT-law tax, below 8211) under Circular 99, whose chart has 8211 with 82111 and 82112 below it; 821 otherwise (Circular 133's chart has no 8211).
export const citExpenseAccount = (regime: string): '821' | '82111' => (regime === 'tt99' ? '82111' : '821');

// What the entry books: the year's estimate less the credits already on 3334 in the year (of entries that still stand), to the dong, half up; 0 when that is not above 0.
export function citAmount(estimateYtd: string, bookedCredit: string): Money {
  const left = money(estimateYtd).minus(money(bookedCredit)).toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
  return left.greaterThan(0) ? toMoney(left) : '0';
}

export interface CitVoucherLine {
  account: string;
  debit: string;
  credit: string;
}

export const citVoucherLines = (expenseAccount: string, amount: string): CitVoucherLine[] => [
  { account: expenseAccount, debit: amount, credit: '0' },
  { account: CIT_PAYABLE_ACCOUNT, debit: '0', credit: amount },
];

export interface CitTrueUpExpected {
  year: number;
  account: string;
}

// Whether a stored voucher with a prior-year tag is exactly what the form builds: its description, two lines on the expense account (debit) and 3334 (credit) for the same amount, no party, the matching total, and a date in a
// year after the tag's year.
export function isCitTrueUpVoucher(
  voucher: { date: string; description: string; total: string; lines: ReadonlyArray<{ account: string; debit: string; credit: string; party: unknown }> },
  expected: CitTrueUpExpected,
): boolean {
  if (voucher.description !== citTrueUpDescription(expected.year) || Number(voucher.date.slice(0, 4)) <= expected.year) return false;
  const [debit, credit] = voucher.lines;
  return (
    voucher.lines.length === 2 &&
    debit?.account === expected.account &&
    debit.credit === '0' &&
    debit.debit === voucher.total &&
    debit.party === null &&
    credit?.account === CIT_PAYABLE_ACCOUNT &&
    credit.debit === '0' &&
    credit.credit === voucher.total &&
    credit.party === null
  );
}

export interface CitExpected {
  year: number;
  date: string;
  account: string;
  amount: string;
}

// Whether a stored voucher is exactly the entry the books ask for now: its description, its date, two lines on the expense account (debit) and 3334 (credit) for the amount, no party and the matching total.
export function isCitVoucher(
  voucher: { date: string; description: string; total: string; lines: ReadonlyArray<{ account: string; debit: string; credit: string; party: unknown }> },
  expected: CitExpected,
): boolean {
  if (voucher.date !== expected.date || voucher.description !== citDescription(expected.year) || voucher.total !== expected.amount) return false;
  const [debit, credit] = voucher.lines;
  return (
    voucher.lines.length === 2 &&
    debit?.account === expected.account &&
    debit.debit === expected.amount &&
    debit.credit === '0' &&
    debit.party === null &&
    credit?.account === CIT_PAYABLE_ACCOUNT &&
    credit.credit === expected.amount &&
    credit.debit === '0' &&
    credit.party === null
  );
}
