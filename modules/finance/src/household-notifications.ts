// SPDX-License-Identifier: AGPL-3.0-only
// The notices of the household tax calendar (#6784 slice 2b), written by the same daily sweep as the tax deadline reminders (finance.tax_deadline.remind, #6768): for every household entity of an org, a reminder a week before
// and on the day a declaration of the calendar falls due (finance.household_tax, topic `due`), and a notice, once a year, when the year's revenue passes the no-tax threshold or the income-method threshold (topic `alert`).
// Owners and admins are told, for the entity (a member limited to other entities does not see it), once per entity, declaration, period and reminder day. A notice carries the form, the period, the date and the days left and
// never a name or an amount; every row of the calendar is unconfirmed until the partner's accountant checks it (#61), and the notice says so. Households have no done mark yet, so a declaration already filed is still reminded of.
// Ludy files nothing: the notice only tells a person what the calendar says.
import { notifyMembers } from '@ludy/kernel';
import type { HouseholdTaxCalendar } from '@ludy/kernel-contract';
import type { CommandContext } from '@ludy/kernel-runtime';
import { householdCalendarOf } from './household-calendar.ts';

export const HOUSEHOLD_TAX = 'finance.household_tax';

export interface HouseholdNotice {
  key: string;
  detail: Record<string, string>;
}

// The notices a household's calendar calls for today. Pure, so the rule is tested without a database.
// - A declaration due in one of `remindDays` days: one notice per day. The half-year notice of a new business is left out, as it rests on a guess (the books' opening day).
// - With `withAlerts` (the calendar of the current year): the alerts that mark an event, once for the year. The lock-in alert is a standing state, shown on the calendar, not told.
export function householdTaxNotices(entity: string, calendar: HouseholdTaxCalendar, remindDays: readonly number[], withAlerts: boolean): HouseholdNotice[] {
  if (!calendar.hasProfile) return [];
  const notices: HouseholdNotice[] = [];
  for (const d of calendar.dues) {
    if (d.kind === 'notice_half_year' || !remindDays.includes(d.daysLeft)) continue;
    notices.push({
      key: `household_tax:due:${entity}:${d.kind}:${d.period}:${d.daysLeft}`,
      detail: { topic: 'due', dueKind: d.kind, ...(d.form ? { form: d.form } : {}), period: d.period, dueDate: d.dueDate, daysLeft: String(d.daysLeft), confirmed: String(d.confirmed) },
    });
  }
  if (withAlerts) {
    for (const a of calendar.alerts) {
      if (a.kind === 'income_method_locked') continue;
      notices.push({
        key: `household_tax:alert:${entity}:${calendar.year}:${a.kind}`,
        detail: { topic: 'alert', alert: a.kind, year: String(calendar.year), ...(a.quarter !== null ? { quarter: String(a.quarter) } : {}) },
      });
    }
  }
  return notices;
}

// Writes the notices of every household of the org for today (a day in Vietnam time): the calendar of the year before too, whose last declarations fall due early in this one. `users` is read once, only when there is a
// notice to write. Returns how many notifications it wrote (deduplicated by key, so a second pass writes none).
export async function sendHouseholdTaxNotices(ctx: CommandContext, today: string, remindDays: readonly number[], users: () => Promise<string[]>): Promise<number> {
  const households = await ctx.trx.selectFrom('ludy_kernel.legal_entity').select('id').where('org_id', '=', ctx.orgId).where('kind', '=', 'household').orderBy('id').execute();
  if (households.length === 0) return 0;
  const year = Number(today.slice(0, 4));
  let sent = 0;
  let told: string[] | null = null;
  for (const { id } of households) {
    for (const y of [year - 1, year]) {
      if (y < 2026) continue;
      const notices = householdTaxNotices(id, await householdCalendarOf(ctx, id, y, today), remindDays, y === year);
      for (const n of notices) {
        told ??= await users();
        sent += await notifyMembers(ctx, { kind: HOUSEHOLD_TAX, users: told, key: n.key, legalEntityId: id, detail: n.detail });
      }
    }
  }
  return sent;
}
