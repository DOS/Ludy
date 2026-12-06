// SPDX-License-Identifier: AGPL-3.0-only
// The notices of the household tax calendar (#6784 slice 2b), written by finance.household_tax.remind, which the daily tax-deadline sweep runs right after finance.tax_deadline.remind (#6768) for each org, in its own
// transaction so a household that cannot be read does not undo the org's own reminders: for every household entity of the org, a reminder a week before and on the day a declaration of the calendar falls due
// (finance.household_tax, topic `due`), and a notice when the year's revenue passes the no-tax threshold or the income-method threshold (topic `alert`), told in the month it was passed. Owners and admins are told, for the
// entity (a member limited to other entities does not see it), once per entity, declaration, period and reminder day. A notice carries the form, the period, the date and the days left and never a name or an amount; every row of
// the calendar is unconfirmed until the partner's accountant checks it (#61), and the notice says so. Households have no done mark yet, so a declaration already filed is still reminded of.
// Why a month for the alert: notifyMembers deletes a recipient's notices 30 days after they are read (90 after they were written), and with them the key that stops a repeat, so a notice told "once for the year" would come back
// about every month while the alert stays true. An alert is told only in the month it began (at most 31 days, and never twice in one: a read one is deleted after the month is over); it stays on the calendar card after that.
// A revenue entered late for an earlier month moves the month back and is not told, only shown on the card. Ludy files nothing: the notice only tells a person what the calendar says.
import { notifyMembers, ownersAndAdmins } from '@ludy/kernel';
import { HOUSEHOLD_CALENDAR_MIN_YEAR, zLocalDate, type HouseholdTaxCalendar } from '@ludy/kernel-contract';
import { defineCommand } from '@ludy/kernel-runtime';
import { z } from 'zod';
import { householdCalendarOf } from './household-calendar.ts';
import { TAX_DEADLINE_REMIND_DAYS } from './notifications.ts';

export const HOUSEHOLD_TAX = 'finance.household_tax';

export interface HouseholdNotice {
  key: string;
  detail: Record<string, string>;
}

// The notices a household's calendar calls for today. Pure, so the rule is tested without a database.
// - A declaration due in one of `remindDays` days: one notice per day. The half-year notice of a new business is left out, as it rests on a guess (the books' opening day).
// - With `withAlerts` (the calendar of the current year): the alerts that mark an event, only in the month the revenue passed the threshold (see above). The lock-in alert is a standing state, shown on the calendar, not told.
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
      if (a.kind === 'income_method_locked' || a.month === null) continue;
      if (calendar.today.slice(0, 7) !== `${calendar.year}-${String(a.month).padStart(2, '0')}`) continue;
      notices.push({
        key: `household_tax:alert:${entity}:${calendar.year}:${a.kind}`,
        detail: { topic: 'alert', alert: a.kind, year: String(calendar.year), ...(a.quarter !== null ? { quarter: String(a.quarter) } : {}) },
      });
    }
  }
  return notices;
}

export const householdTaxRemind = defineCommand({
  name: 'finance.household_tax.remind',
  // Today in Vietnam, from the sweep (as for the tax deadline reminder): a notice, so the worker's clock is good enough.
  input: z.object({ today: zLocalDate }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input) => {
    const org = await ctx.trx.selectFrom('ludy_kernel.tenant').select('status').where('org_id', '=', ctx.orgId).executeTakeFirst();
    if (org?.status !== 'active') return { sent: 0 };
    const households = await ctx.trx.selectFrom('ludy_kernel.legal_entity').select('id').where('org_id', '=', ctx.orgId).where('kind', '=', 'household').orderBy('id').execute();
    if (households.length === 0) return { sent: 0 };
    const year = Number(input.today.slice(0, 4));
    // The calendar of the year before is read only while it can still have something due: its last declaration is the finalization of 31 March (moved to a working day).
    const years = [...(input.today > `${year}-04-30` ? [] : [year - 1]), year].filter((y) => y >= HOUSEHOLD_CALENDAR_MIN_YEAR);
    // Owners and admins, read once and only when there is a notice to write.
    let told: string[] | null = null;
    let sent = 0;
    for (const { id } of households) {
      for (const y of years) {
        const notices = householdTaxNotices(id, await householdCalendarOf(ctx, id, y, input.today), TAX_DEADLINE_REMIND_DAYS, y === year);
        for (const n of notices) {
          told ??= await ownersAndAdmins(ctx);
          sent += await notifyMembers(ctx, { kind: HOUSEHOLD_TAX, users: told, key: n.key, legalEntityId: id, detail: n.detail });
        }
      }
    }
    return { sent };
  },
});

export const householdTaxCommands = [householdTaxRemind];
