// SPDX-License-Identifier: AGPL-3.0-only
// The rules of the household tax calendar (#6784 slice 1), pure: which declarations a household owes for one year and the date each falls due, from its PIT method, the day its books opened and the revenue of each month of
// the year. The sources are in the contract (packages/kernel-contract/src/household-calendar.ts) and in each row's `legalBasis`; the research behind them is #6780. A rate, a threshold or a date is never written from memory:
// the two revenue thresholds are rows of household_threshold (dated, sourced, with a status) and the 50 billion VND monthly threshold is Decree 68/2026/ND-CP Art. 10.1, named here once with its article.
//
// The rhythm (Decree 68 Art. 8.1, 8.3 and 10.1, as amended by Decree 141/2026 for the threshold):
// - at or below the no-tax threshold for the whole year: no periodic return, a yearly notice (01/TKN-CNKD) by 31 January of the next year; a household that starts in the first half of the year also notifies by 31 July (Art. 8.1.a, 9.1-9.2);
// - from the quarter the year's revenue passes the threshold: the 01/CNKD each quarter, by the last day of the first month after it;
// - above the monthly threshold (50 billion VND a year): the 01/CNKD each month, by the 20th of the next month, from the quarter the year's running revenue passes it (the earlier quarters stay quarterly; whether Art. 10.1
//   counts this year's or the previous year's revenue is a question for the accountant, #61, and until then the rows say they depend on the year's revenue);
// - the income method (or revenue above the income-method threshold): the annual PIT finalization 02/CNKD-TNCN-QTT by 31 March of the next year.
// A due date on a day off moves to the next working day (Decree 252/2026/ND-CP Art. 3(7)). Revenue is the ledger's net movement of account 511; money is decimal strings through decimal.js, never JS numbers.
import { onOrAfterWorkingDay, type HouseholdAlertKind, type HouseholdDueKind, type HouseholdDueNote } from '@ludy/kernel-contract';
import { money, sum, toMoney } from '@ludy/l10n-vn';

// Decree 68/2026/ND-CP Art. 10.1: VAT (and the PIT of the percentage method with it) is declared by the month above this yearly revenue, by the quarter up to it. Not a household_threshold row: the table keeps the thresholds
// the profile and the books read, and this one only picks the rhythm of the calendar.
export const HOUSEHOLD_MONTHLY_ABOVE = '50000000000';

const DECREE_68 = 'Nghị định 68/2026/NĐ-CP';
const DECREE_252_9 = 'Nghị định 252/2026/NĐ-CP, Điều 10 khoản 9';
export const HOUSEHOLD_DUE_BASIS: Record<HouseholdDueKind, string> = {
  periodic_quarter: `${DECREE_68}, Điều 8 khoản 3 điểm a và Điều 10 khoản 1 (sửa đổi bởi Nghị định 141/2026/NĐ-CP); ${DECREE_252_9}; Thông tư 18/2026/TT-BTC, mẫu 01/CNKD`,
  periodic_month: `${DECREE_68}, Điều 8 khoản 3 điểm b và Điều 10 khoản 1 (sửa đổi bởi Nghị định 141/2026/NĐ-CP); ${DECREE_252_9}; Thông tư 18/2026/TT-BTC, mẫu 01/CNKD`,
  notice_year: `${DECREE_68}, Điều 8 khoản 1 điểm a (sửa đổi bởi Nghị định 141/2026/NĐ-CP); ${DECREE_252_9}; Thông tư 18/2026/TT-BTC, mẫu 01/TKN-CNKD`,
  notice_half_year: `${DECREE_68}, Điều 8 khoản 1 điểm a và Điều 9 khoản 1, 2 (sửa đổi bởi Nghị định 141/2026/NĐ-CP); ${DECREE_252_9}`,
  finalization: `${DECREE_68}, Điều 8 khoản 3 điểm c; Nghị định 252/2026/NĐ-CP, Điều 10 khoản 5 điểm a; Thông tư 18/2026/TT-BTC, Điều 4 khoản 1 điểm c (mẫu 02/CNKD-TNCN-QTT)`,
};
// The form of each kind where the sources name it (Circular 18/2026/TT-BTC); the half-year notice has no form named in them.
const FORM: Record<HouseholdDueKind, string | null> = {
  periodic_quarter: '01/CNKD',
  periodic_month: '01/CNKD',
  notice_year: '01/TKN-CNKD',
  notice_half_year: null,
  finalization: '02/CNKD-TNCN-QTT',
};

// What an alert rests on. The first two are the thresholds of Decree 68/2026/NĐ-CP Art. 8.1.a and Art. 4.5.b; the lock-in is Art. 4.5.đ (the income method, once applied, is kept for two consecutive years, and a household whose
// actual revenue for the year passes the income-method threshold moves to it from the next year).
export const HOUSEHOLD_ALERT_BASIS: Record<HouseholdAlertKind, string> = {
  passed_no_tax: `${DECREE_68}, Điều 8 khoản 1 điểm a và Điều 9 khoản 1, 2 (sửa đổi bởi Nghị định 141/2026/NĐ-CP)`,
  passed_income_method: `${DECREE_68}, Điều 4 khoản 5 điểm b và điểm đ; Luật Thuế thu nhập cá nhân, Điều 7 khoản 2`,
  income_method_locked: `${DECREE_68}, Điều 4 khoản 5 điểm đ`,
};

// The last day of the lock-in of the income method: it is kept for the year it starts in and the next one (two consecutive years, Decree 68 Art. 4.5.đ). `runStart` is the day the current run of income-method profiles began.
export function incomeMethodLockedUntil(runStart: string): string {
  return `${Number(runStart.slice(0, 4)) + 1}-12-31`;
}

// The day the household's current run of income-method profiles began: walking back from the latest row, a row with no method (group 1: nothing to apply, so it neither counts nor breaks the run) is skipped, a `percentage` row ends the
// run, and the earliest income row reached is the start. Null when the latest row that names a method is not `income`. A group 1 profile in between therefore cannot be used to get round the lock-in. Rows are in any order.
export function incomeRunStart(rows: ReadonlyArray<{ effective_from: string; pit_method: string | null }>): string | null {
  const sorted = [...rows].sort((a, b) => (a.effective_from < b.effective_from ? -1 : a.effective_from > b.effective_from ? 1 : 0));
  let start: string | null = null;
  for (let i = sorted.length - 1; i >= 0; i -= 1) {
    const method = sorted[i]!.pit_method;
    if (method === null) continue;
    if (method !== 'income') break;
    start = sorted[i]!.effective_from;
  }
  return start;
}

export interface CalendarInput {
  year: number;
  today: string;
  method: 'percentage' | 'income' | null;
  // The day the household's first profile took effect (the books' opening day).
  openedOn: string;
  // The ledger's net movement of account 511 in each month of the year, January first (decimal strings, 12 of them).
  monthRevenue: readonly string[];
  // The household_threshold rows in force on the year's last day; null when the table has none.
  noTax: string | null;
  incomeMethod: string | null;
  // The day the current run of income-method profiles began (incomeRunStart); null when the household is not on the income method.
  incomeSince: string | null;
}

export interface CalendarAlert {
  kind: HouseholdAlertKind;
  quarter: number | null;
  // The month (1 to 12) the running revenue first passed the threshold, for the two alerts about a threshold.
  month: number | null;
  until: string | null;
}

export interface CalendarDue {
  kind: HouseholdDueKind;
  form: string | null;
  period: string;
  periodStart: string;
  periodEnd: string;
  dueDate: string;
  note: HouseholdDueNote | null;
}

export interface Calendar {
  mode: 'notice_only' | 'quarterly' | 'monthly';
  revenueToDate: string;
  yearEnded: boolean;
  dues: CalendarDue[];
  alerts: CalendarAlert[];
}

const pad = (n: number) => String(n).padStart(2, '0');
const lastDay = (year: number, month: number) => new Date(Date.UTC(year, month, 0)).getUTCDate();
const date = (year: number, month: number, day: number) => `${year}-${pad(month)}-${pad(Math.min(day, lastDay(year, month)))}`;
// The month `after` months after (year, month), as [year, month].
function shift(year: number, month: number, after: number): [number, number] {
  const index = year * 12 + (month - 1) + after;
  return [Math.floor(index / 12), (index % 12) + 1];
}

export function householdCalendar(input: CalendarInput): Calendar {
  if (input.monthRevenue.length !== 12) throw new Error('twelve months of revenue are needed');
  const { year } = input;
  const yearEnded = input.today > date(year, 12, 31);
  const total = sum([...input.monthRevenue]);
  const revenueToDate = toMoney(total);
  // Revenue to the end of each month of the year, in order.
  const running: string[] = [];
  let acc = money(0);
  for (const m of input.monthRevenue) {
    acc = acc.plus(money(m));
    running.push(toMoney(acc));
  }
  const over = (amount: string, limit: string | null) => limit !== null && money(amount).gt(money(limit));
  const monthly = over(revenueToDate, HOUSEHOLD_MONTHLY_ABOVE);
  const crossed = input.noTax !== null && over(revenueToDate, input.noTax);
  const mode: Calendar['mode'] = monthly ? 'monthly' : crossed ? 'quarterly' : 'notice_only';
  // A row that exists only because of the year's revenue so far is a caution while the year is not over.
  const yearly: HouseholdDueNote | null = yearEnded ? null : 'year_revenue';
  const dues: CalendarDue[] = [];
  const add = (kind: HouseholdDueKind, period: string, periodStart: string, periodEnd: string, due: string, note: HouseholdDueNote | null) =>
    dues.push({ kind, form: FORM[kind], period, periodStart, periodEnd, dueDate: onOrAfterWorkingDay(due), note });

  if (input.noTax !== null) {
    if (crossed) {
      // From the quarter the year's revenue passes the threshold (Decree 68 Art. 8.1.a) every later quarter is filed, even if a return later in the year lowers the running total again.
      const firstQuarter = [1, 2, 3, 4].find((q) => over(running[q * 3 - 1]!, input.noTax));
      // Above the monthly threshold the household files by the month, from the quarter the running total passes it: quarters that ended before stay quarterly, so a period already past is never replaced.
      const crossMonth = monthly ? running.findIndex((r) => over(r, HOUSEHOLD_MONTHLY_ABOVE)) + 1 : 13;
      const monthlyQuarter = monthly ? Math.ceil(crossMonth / 3) : 5;
      for (let q = firstQuarter ?? 5; q < monthlyQuarter && q <= 4; q += 1) {
        const [dy, dm] = shift(year, q * 3, 1);
        add('periodic_quarter', `${year}-Q${q}`, date(year, q * 3 - 2, 1), date(year, q * 3, 31), date(dy, dm, 31), null);
      }
      for (let m = (monthlyQuarter - 1) * 3 + 1; monthly && m <= 12; m += 1) {
        const [dy, dm] = shift(year, m, 1);
        add('periodic_month', `${year}-${pad(m)}`, date(year, m, 1), date(year, m, 31), date(dy, dm, 20), yearly);
      }
    } else {
      // Up to the threshold all year: the notices. A household that starts in the first half of the year notifies for that half by 31 July.
      // The books' opening day is only a hint: a household whose books open on 1 January is taken as an existing business (that is the day every household's books start under the 2026 rules), not a new one.
      if (input.openedOn > date(year, 1, 1) && input.openedOn <= date(year, 6, 30)) {
        add('notice_half_year', `${year}-H1`, date(year, 1, 1), date(year, 6, 30), date(year, 7, 31), 'new_business_assumed');
      }
      add('notice_year', String(year), date(year, 1, 1), date(year, 12, 31), date(year + 1, 1, 31), yearly);
    }
  }
  if (input.method === 'income') {
    add('finalization', String(year), date(year, 1, 1), date(year, 12, 31), date(year + 1, 3, 31), null);
  } else if (over(revenueToDate, input.incomeMethod)) {
    add('finalization', String(year), date(year, 1, 1), date(year, 12, 31), date(year + 1, 3, 31), 'income_method_compulsory');
  }
  const alerts: CalendarAlert[] = [];
  // The first month (1 to 12) the revenue to the month's end is over `limit`.
  const monthOver = (limit: string) => running.findIndex((r) => over(r, limit)) + 1;
  if (input.noTax !== null && crossed) {
    const quarter = [1, 2, 3, 4].find((q) => over(running[q * 3 - 1]!, input.noTax));
    alerts.push({ kind: 'passed_no_tax', quarter: quarter ?? null, month: monthOver(input.noTax), until: null });
  }
  if (input.method !== 'income' && input.incomeMethod !== null && over(revenueToDate, input.incomeMethod)) {
    alerts.push({ kind: 'passed_income_method', quarter: null, month: monthOver(input.incomeMethod), until: null });
  }
  // The lock-in holds while the latest profile that names a method is on the income method, a group 1 profile in between included (profile_set refuses the way back to the percentage method the same way).
  if (input.incomeSince !== null) {
    const until = incomeMethodLockedUntil(input.incomeSince);
    if (until >= input.today) alerts.push({ kind: 'income_method_locked', quarter: null, month: null, until });
  }
  dues.sort((a, b) => (a.dueDate < b.dueDate ? -1 : a.dueDate > b.dueDate ? 1 : a.period < b.period ? -1 : 1));
  return { mode, revenueToDate, yearEnded, dues, alerts };
}
