// SPDX-License-Identifier: AGPL-3.0-only
// finance.household.tax_calendar (#6784 slice 1): the declarations a household business owes for a year and when each falls due, from its profile (the PIT method, the day its books opened) and the year's revenue in the ledger
// (account 511, the same source as S1a and 01/CNKD). The rules are `domain/household-calendar.ts`; the two revenue thresholds are the dated rows of household_threshold in force on the year's last day, so a change of the law
// is a new row. A calendar and never a filing: Ludy files nothing. Every row carries its legal basis and `confirmed: false` until the partner's accountant confirms the table (#61); `commentary` stays true until then. Read-only, so it adds nothing to the ledger and moves no money.
import type { HouseholdTaxCalendar } from '@ludy/kernel-contract';
import { vietnamToday, zHouseholdTaxCalendar, zHouseholdTaxCalendarGet } from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { money, toMoney } from '@ludy/l10n-vn';
import { HOUSEHOLD_ALERT_BASIS, HOUSEHOLD_DUE_BASIS, HOUSEHOLD_MONTHLY_ABOVE, householdCalendar, incomeRunStart, type Calendar } from './domain/household-calendar.ts';
import { pickInForce } from './domain/household-rules.ts';
import { THRESHOLD_CODE } from './household-annual.ts';
import { householdProfileView } from './household.ts';
import { salesByMonthOf } from './household-year-sales.ts';
import { resolveLegalEntity } from './legal-entity.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
// The code of the income-method threshold in household_threshold (3 billion VND a year; Decree 68/2026/ND-CP Art. 4.5).
export const INCOME_METHOD_THRESHOLD_CODE = 'income_method_revenue';

const DAY_MS = 86_400_000;
const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);

type Ctx = Pick<QueryContext, 'trx' | 'orgId'>;

// The calendar of one household entity for one year as of `today` (a day in Vietnam time). Shared by the query and by the notices of the tax-deadline sweep, which runs it in a system context for every household of an org.
// The entity must already be known to be a household.
export async function householdCalendarOf(ctx: Ctx, entity: string, year: number, today: string): Promise<HouseholdTaxCalendar> {
  const yearEnd = `${year}-12-31`;
  const opened = await ctx.trx
    .selectFrom('ludy_finance.household_profile')
    .select('effective_from')
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', entity)
    .orderBy('effective_from', 'asc')
    .limit(1)
    .executeTakeFirst();
  // The profile in force on the year's last day, or on today when the year is not over: the method the household is on now is the one its next declarations follow.
  const view = await householdProfileView(ctx, entity, today < yearEnd ? today : yearEnd);
  const method = view.profile?.pitMethod ?? null;
  const thresholdRows = await ctx.trx
    .selectFrom('ludy_finance.household_threshold')
    .select(['code', 'effective_from', 'amount', 'status'])
    .where('code', 'in', [THRESHOLD_CODE, INCOME_METHOD_THRESHOLD_CODE])
    .where('effective_from', '<=', yearEnd)
    .execute();
  const inForce = new Map(pickInForce(thresholdRows, (r) => r.code, yearEnd).map((r) => [r.code, r]));
  const noTaxRow = inForce.get(THRESHOLD_CODE);
  const incomeRow = inForce.get(INCOME_METHOD_THRESHOLD_CODE);
  const noTax = noTaxRow ? toMoney(money(noTaxRow.amount)) : null;
  const incomeMethod = incomeRow ? toMoney(money(incomeRow.amount)) : null;
  // The profiles in force by the reference day: the run of income-method rows that ends at the latest one starts the lock-in of two years (Decree 68 Art. 4.5.đ).
  const profileRows = await ctx.trx
    .selectFrom('ludy_finance.household_profile')
    .select(['effective_from', 'pit_method'])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', entity)
    .where('effective_from', '<=', today < yearEnd ? today : yearEnd)
    .execute();
  const incomeSince = incomeRunStart(profileRows);
  const monthRevenue = await salesByMonthOf(ctx, entity, year);
  const hasProfile = opened !== undefined && view.profile !== null;
  const calendar: Calendar = hasProfile
    ? householdCalendar({ year, today, method, openedOn: opened.effective_from, monthRevenue, noTax, incomeMethod, incomeSince })
    : { ...householdCalendar({ year, today, method: null, openedOn: yearEnd, monthRevenue, noTax: null, incomeMethod: null, incomeSince: null }), mode: 'notice_only' as const, dues: [], alerts: [] };
  return zHouseholdTaxCalendar.parse({
    year,
    today,
    method,
    hasProfile,
    revenueToDate: calendar.revenueToDate,
    yearEnded: calendar.yearEnded,
    mode: calendar.mode,
    thresholds: { noTax, incomeMethod, monthlyAbove: HOUSEHOLD_MONTHLY_ABOVE },
    alerts: calendar.alerts.map((a) => ({ ...a, legalBasis: HOUSEHOLD_ALERT_BASIS[a.kind] })),
    dues: calendar.dues.map((d) => ({ ...d, daysLeft: daysBetween(today, d.dueDate), legalBasis: HOUSEHOLD_DUE_BASIS[d.kind], confirmed: false })),
    // The table of rules waits for the accountant (#61), so the calendar is a working answer and every row says so.
    commentary: true,
  });
}

export const householdTaxCalendar = defineQuery({
  name: 'finance.household.tax_calendar',
  input: zHouseholdTaxCalendarGet,
  access: ALL,
  handler: async (ctx, input): Promise<HouseholdTaxCalendar> => {
    const entity = await resolveLegalEntity(ctx, input.legalEntityId);
    const kind = await ctx.trx.selectFrom('ludy_kernel.legal_entity').select('kind').where('org_id', '=', ctx.orgId).where('id', '=', entity).executeTakeFirst();
    if (kind?.kind !== 'household') throw new DomainError('HOUSEHOLD_NOT_HOUSEHOLD', 422, 'Chỉ pháp nhân là hộ kinh doanh mới có lịch thuế hộ kinh doanh');
    return householdCalendarOf(ctx, entity, input.year, vietnamToday());
  },
});

export const householdCalendarQueries = [householdTaxCalendar];
