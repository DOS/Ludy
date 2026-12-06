// SPDX-License-Identifier: AGPL-3.0-only
// The tax calendar of a household business (#6784 slice 1, audit findings 8 to 11 of #6780): which declarations a household owes for a year and when, read from its profile and the year's revenue in the ledger.
// It is a calendar, never a filing: Ludy files nothing and calls no tax authority. The deadlines are Decree 68/2026/ND-CP Art. 8.1, 8.3 and 10.1 (as amended by Decree 141/2026/ND-CP, the 1 billion VND threshold),
// Decree 252/2026/ND-CP Art. 10.9 (which sends household deadlines back to Decree 68) and Art. 3(7) (a due date on a day off moves to the next working day); the forms are those of Circular 18/2026/TT-BTC.
// Every row says its legal basis and, until the partner's accountant confirms the table (#61), `confirmed: false` and the screen says so.
import { z } from 'zod';
import { zId, zLocalDate, zMoney } from './schemas.ts';

// The declarations of the calendar. `periodic` is the 01/CNKD of a month or a quarter, `notice` the yearly or half-year revenue notice of a household at or below the threshold (01/TKN-CNKD), `finalization` the
// annual PIT finalization 02/CNKD-TNCN-QTT of a household on the income method (or above the income-method threshold).
export const HOUSEHOLD_DUE_KINDS = ['periodic_month', 'periodic_quarter', 'notice_year', 'notice_half_year', 'finalization'] as const;
export type HouseholdDueKind = (typeof HOUSEHOLD_DUE_KINDS)[number];
// Why a row is shown with a caution: `year_revenue` the row depends on the revenue of the whole year, which is not over yet; `new_business_assumed` the household is taken as new because its first profile starts in the
// first half of the year; `income_method_compulsory` the revenue is above the income-method threshold while the profile still names the percentage method.
export const HOUSEHOLD_DUE_NOTES = ['year_revenue', 'new_business_assumed', 'income_method_compulsory'] as const;
export type HouseholdDueNote = (typeof HOUSEHOLD_DUE_NOTES)[number];
// What the year's revenue and the method call the household's attention to (#6784 slice 2): `passed_no_tax` the revenue passed the no-tax threshold, so the household declares from `quarter`; `passed_income_method` the revenue passed the
// income-method threshold while the profile uses the percentage method, so the income method is compulsory from the next year; `income_method_locked` the household is on the income method, which it keeps until `until`.
export const HOUSEHOLD_ALERT_KINDS = ['passed_no_tax', 'passed_income_method', 'income_method_locked'] as const;
export type HouseholdAlertKind = (typeof HOUSEHOLD_ALERT_KINDS)[number];
// The filing rhythm the year's revenue puts the household in: `monthly` above the monthly threshold, `quarterly` from the quarter the revenue passes the no-tax threshold, `notice_only` while it stays at or below it.
export const HOUSEHOLD_CALENDAR_MODES = ['notice_only', 'quarterly', 'monthly'] as const;

export const zHouseholdTaxAlert = z.strictObject({
  kind: z.enum(HOUSEHOLD_ALERT_KINDS),
  // The quarter (1 to 4) the household declares from, for `passed_no_tax`; null otherwise.
  quarter: z.number().int().min(1).max(4).nullable(),
  // The month (1 to 12) of the year in which the running revenue first passed the threshold, for `passed_no_tax` and `passed_income_method`; null otherwise.
  month: z.number().int().min(1).max(12).nullable(),
  // The last day of the lock-in, for `income_method_locked`; null otherwise.
  until: zLocalDate.nullable(),
  legalBasis: z.string(),
});
export type HouseholdTaxAlert = z.infer<typeof zHouseholdTaxAlert>;

// The first year of the calendar: the household rules of 2026 (Decree 68/2026/NĐ-CP) start with it.
export const HOUSEHOLD_CALENDAR_MIN_YEAR = 2026;
export const zHouseholdTaxCalendarGet = z.strictObject({ legalEntityId: zId, year: z.number().int().min(HOUSEHOLD_CALENDAR_MIN_YEAR).max(2099) });
export type HouseholdTaxCalendarGet = z.infer<typeof zHouseholdTaxCalendarGet>;

export const zHouseholdTaxDue = z.strictObject({
  kind: z.enum(HOUSEHOLD_DUE_KINDS),
  // The form's code (Circular 18/2026/TT-BTC), or null where the sources do not name one.
  form: z.string().nullable(),
  // "2026-Q3", "2026-09", "2026-H1" or "2026" (the year a notice or a finalization covers).
  period: z.string(),
  periodStart: zLocalDate,
  periodEnd: zLocalDate,
  // After the day-off rule. Payment of the tax is due the same day (Decree 68 Art. 8.3.e).
  dueDate: zLocalDate,
  // Days from today to the due date; negative once it has passed.
  daysLeft: z.number().int(),
  legalBasis: z.string(),
  confirmed: z.boolean(),
  note: z.enum(HOUSEHOLD_DUE_NOTES).nullable(),
});
export type HouseholdTaxDue = z.infer<typeof zHouseholdTaxDue>;

export const zHouseholdTaxCalendar = z.strictObject({
  year: z.number().int(),
  today: zLocalDate,
  // Null for a household with no profile yet: no row can be chosen.
  method: z.enum(['percentage', 'income']).nullable(),
  hasProfile: z.boolean(),
  // The ledger's movement of account 511 from 1 January to the year's last day (the same source as S1a and 01/CNKD), entries before the first profile included: the thresholds are yearly figures.
  revenueToDate: zMoney,
  yearEnded: z.boolean(),
  mode: z.enum(HOUSEHOLD_CALENDAR_MODES),
  // The amounts the rhythm turns on. `noTax` and `incomeMethod` are rows of household_threshold in force on the year's last day (null when none); `monthlyAbove` is Decree 68 Art. 10.1.
  thresholds: z.strictObject({ noTax: zMoney.nullable(), incomeMethod: zMoney.nullable(), monthlyAbove: zMoney }),
  dues: z.array(zHouseholdTaxDue),
  alerts: z.array(zHouseholdTaxAlert),
  // True while a threshold row or a rule of the table is not confirmed by the accountant.
  commentary: z.boolean(),
});
export type HouseholdTaxCalendar = z.infer<typeof zHouseholdTaxCalendar>;
