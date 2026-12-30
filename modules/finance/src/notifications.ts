// Finance's in-app notifications (#671), written through the kernel's notifyMembers() (packages/kernel/src/notifications.ts):
// - finance.bank_attention: a bank statement import left lines that need a look (ambiguous ones: the bank's file could
//   not tell them apart from lines already there; and conflicts, a reference that came back with another date or amount, #2197, named in detail.conflicts). The owners and admins, never the person who imported it.
// - finance.bank_number_changed: a receiving bank account number was recorded, or the bank of a recorded one replaced (#6816; finance.bank_account_number.set is R3, so a fresh second factor was shown). The owners only, the person who did it
//   included (a stolen owner session must reach the real owner, and a sole owner has nobody else), and not one a member can turn off. It holds the chart code, the last four digits, the member who did it (a user id, named by the app) and
//   whether a number was added or only its bank replaced: never the number. The time is the notice's own.
// - finance.portal_attention: the tax portal's purchase (or, with detail.direction 'sale', sales, #2141) list of a period was read, and the period has invoices the
//   portal lists and Ludy does not, whose amounts differ, or that were cancelled or replaced on the portal while still in Ludy (#2152); or the list could not be read.
//   The member who imported it, and the owners and admins.
// - finance.period_closing: the VAT return of a period is due within PERIOD_CLOSING_DAYS days and the period is not
//   locked yet. The owners and admins, once per period, from an hourly sweep (sweepPeriodClosing).
// - finance.tax_deadline: a tax obligation of the calendar other than the VAT return (its own notice is finance.period_closing) is due within TAX_DEADLINE_REMIND_DAYS days and no entity that owes it has marked it
//   done (#6768). The owners and admins, once per obligation, period and reminder day, from the same hourly sweep, which runs the check once a day and tries the orgs that failed again on its later sweeps (sweepTaxDeadlines). A new obligation of the calendar needs only
//   its rule row (packages/kernel-contract/src/tax-calendar.ts): the reminder reads the calendar's own list.
// - finance.household_tax (#6784 slice 2b): the household businesses of the org, from their own command run right after it by the same sweep (household-notifications.ts): a reminder on the same days for a declaration of the household
//   calendar, and a notice in the month the year's revenue passes the no-tax or the income-method threshold. For the entity, to owners and admins; no name, no amount.
// - finance.connection_attention: a connection of the books needs a person (#6549, #2524). Today: a bank feed connection that expired (`reason` 'expired'), told from the event
//   `kernel.channel.expired` that the worker hands to finance's dispatch from its bank feed cleanup (the kernel's own handler of that event tells only ad providers). The owners and admins and the accountants of the entities it feeds (connection-attention.ts: an accountant's copy says to tell the owner or an admin, who alone can connect it again),
//   once per expiry, with the provider id and a closed reason word only: no name, no account number, no token, no provider text. The notice opens Settings > Connections, where it is connected again.
//   Also an e-invoice provider connection that expired (#6557, slice 2): the provider refused its credential (`credentials_refused`) or the member who connected it left (`owner_left`); the same
//   notice, with the e-invoice provider's id, opens the same page.
//   Also a MISA AMIS or MISA ASP accounting connection that expired (#6694): the same notice with the provider id (`accounting_misa_amis`, `accounting_misa_asp`) and a closed reason word: `owner_left` (#6700), else the plain `expired`.
//   Also a read-only POS connection (`pos_kiotviet`, `pos_sapo`, `pos_haravan`) that expired (#13957): the same notice with the provider id and a closed reason word (`owner_left` or `expired`).
//   A bank feed whose pulls stopped (`reason` is the closed kind the last pull ended in: credentials, clock, config, bad_page, too_many_lines, rate_limited, upstream), told from the event
//   `finance.bank_feed.stopped` that `finance.bank_feed.record_outcome` emits when an account turns from fine to bad (domain/bank-feed-stop.ts: the first five at once, the last two once the
//   pull before failed the same way 6 hours or more earlier, or there has been no good pull for 2 days). Same kind, same recipients, once per trouble and class: the key is the connection, its
//   last good pull and whether the person is to act or to wait, so the daily repeats of a rate limit write nothing again, and a good pull in between makes the next trouble a new one.
import { sql } from 'kysely';
import { z } from 'zod';
import { isEInvoiceProvider } from '@ludy/einvoice';
import { isBankFeedProviderId, nextVatDeadline, POS_PROVIDER_KEYS, zBankFeedPullOutcome, zId, zLocalDate, type PortalReconciliation, type TaxDueView, type VatFilingPeriod } from '@ludy/kernel-contract';
import type { Db } from '@ludy/db';
import { notifyMembers, orgOwners, outboxEvent, ownersAndAdmins, taxDuesOf } from '@ludy/kernel';
import { DomainError, defineCommand, type Runtime } from '@ludy/kernel-runtime';
import { BANK_ACCOUNT_NUMBER_CHANGED_EVENT } from './bank-account-number.ts';
import { notifyConnectionAttention } from './connection-attention.ts';
import { isMisaChannelProvider } from './misa-amis-connections.ts';
import { bankFeedStopClass } from './domain/bank-feed-stop.ts';

export const BANK_ATTENTION = 'finance.bank_attention';
export const PORTAL_ATTENTION = 'finance.portal_attention';
export const PERIOD_CLOSING = 'finance.period_closing';
export const TAX_DEADLINE = 'finance.tax_deadline';
export const CONNECTION_ATTENTION = 'finance.connection_attention';
export const BANK_NUMBER_CHANGED = 'finance.bank_number_changed';

// The closed reason words of an e-invoice connection's expiry notice: the reason the event carries is the job's own text, so only these two are kept and any other one is the plain word `expired`.
const EINVOICE_EXPIRY_REASONS = ['credentials_refused', 'owner_left'] as const;
const einvoiceExpiryReason = (reason: string | undefined): string => ((EINVOICE_EXPIRY_REASONS as readonly string[]).includes(reason ?? '') ? (reason as string) : 'expired');
// The closed reason words of a MISA accounting connection's expiry notice (#6700): its jobs mark it expired only with `owner_left` (the member who connected it is no longer an owner or admin); any other reason is the plain `expired`.
const MISA_EXPIRY_REASONS = ['owner_left'] as const;
const misaExpiryReason = (reason: string | undefined): string => ((MISA_EXPIRY_REASONS as readonly string[]).includes(reason ?? '') ? (reason as string) : 'expired');
// The closed reason words of a read-only POS connection's expiry notice (#13957): only `owner_left` auto-expires; 401/403 stays active with lastTestState `wrong_credentials`.
const POS_EXPIRY_REASONS = ['owner_left'] as const;
const posExpiryReason = (reason: string | undefined): string => ((POS_EXPIRY_REASONS as readonly string[]).includes(reason ?? '') ? (reason as string) : 'expired');
const isPosChannelProvider = (provider: string): boolean => (POS_PROVIDER_KEYS as readonly string[]).includes(provider);
// A channel provider id of an e-invoice adapter this build knows (`einvoice_misa`, `einvoice_sandbox`).
const isEInvoiceChannelProvider = (provider: string): boolean => provider.startsWith('einvoice_') && isEInvoiceProvider(provider.slice('einvoice_'.length));

// The events finance.notification.dispatch handles.
export const FINANCE_NOTIFYING_EVENTS = ['finance.bank.imported', 'finance.portal_list.recorded', 'finance.bank_feed.stopped', BANK_ACCOUNT_NUMBER_CHANGED_EVENT] as const;

// Builds the detail payload for a finance.portal_attention notice, or null when nothing needs a look.
export function portalAttentionDetail(
  list: { period: string; status: string; direction: string },
  summary?: Pick<PortalReconciliation['summary'], 'missing' | 'amountMismatch' | 'voidInLudy'> | undefined,
): Record<string, string> | null {
  const dir = list.direction === 'sale' ? { direction: 'sale' } : {};
  if (list.status === 'failed') return { period: list.period, failed: 'true', ...dir };
  if (list.status !== 'done' || !summary) return null;
  const { missing, amountMismatch, voidInLudy } = summary;
  // Everything on the portal matches Ludy with no cancelled-but-held invoices: nothing to look at.
  if (missing + amountMismatch + voidInLudy === 0) return null;
  return {
    period: list.period,
    missing: String(missing),
    amountMismatch: String(amountMismatch),
    voidInLudy: String(voidInLudy),
    ...dir,
  };
}

export const notificationDispatch = defineCommand({
  name: 'finance.notification.dispatch',
  input: z.object({ eventId: zId }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input) => {
    const event = await outboxEvent(ctx, input.eventId);
    if (!event) return { sent: 0 };
    switch (event.type) {
      case 'finance.bank.imported': {
        // `ambiguous` counts every line that needs a look; `conflicts` (#2197, absent from an event written before it) is how many of them are references that came back with another date or amount.
        const e = z.object({ importId: zId, bankAccount: z.string().max(50), ambiguous: z.number().int().positive(), conflicts: z.number().int().positive().optional() }).safeParse(event.payload);
        if (!e.success) return { sent: 0 };
        const conflicts = Math.min(e.data.conflicts ?? 0, e.data.ambiguous);
        const sent = await notifyMembers(ctx, {
          kind: BANK_ATTENTION,
          users: await ownersAndAdmins(ctx),
          key: `bank_import:${e.data.importId}`,
          subject: { type: 'finance.bank_import', id: e.data.importId },
          detail: { bankAccount: e.data.bankAccount, lines: String(e.data.ambiguous), ...(conflicts > 0 ? { conflicts: String(conflicts) } : {}) },
          eventId: event.id,
          actor: event.actor,
        });
        return { sent };
      }
      case 'finance.portal_list.recorded': {
        const e = z.object({ listId: zId }).safeParse(event.payload);
        if (!e.success) return { sent: 0 };
        const list = await ctx.trx
          .selectFrom('ludy_finance.portal_invoice_list')
          .select(['id', 'period', 'status', 'created_by', 'removed_at', 'legal_entity_id', 'direction'])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', e.data.listId)
          .executeTakeFirst();
        if (!list || list.removed_at !== null || list.status === 'pending') return { sent: 0 };
        let summary: PortalReconciliation['summary'] | undefined;
        if (list.status === 'done') {
          // The reconciliation of the list's legal entity (#1280).
          const found = await ctx.query<PortalReconciliation>('finance.portal_list.reconcile', {
            period: list.period,
            legalEntityId: list.legal_entity_id,
            direction: list.direction,
          });
          if (found.status !== 'ok') return { sent: 0 };
          summary = found.value.summary;
        }
        const detail = portalAttentionDetail(list, summary);
        if (!detail) return { sent: 0 };
        const sent = await notifyMembers(ctx, {
          kind: PORTAL_ATTENTION,
          users: [...(list.created_by ? [list.created_by] : []), ...(await ownersAndAdmins(ctx))],
          key: `portal_list:${list.id}`,
          subject: { type: 'finance.portal_list', id: list.id },
          // The list's own legal entity (#1280, #5290): without it the notice fell back to the org's default entity, so a member limited to the default entity was told about another entity's list, and one limited to the list's entity never was.
          legalEntityId: list.legal_entity_id,
          detail,
          eventId: event.id,
        });
        return { sent };
      }
      case 'finance.bank_feed.stopped': {
        // A bank feed whose pulls stopped (#6549): the event holds ids and the closed kind only.
        const e = z.object({ connectionId: zId, provider: z.string().max(32), kind: zBankFeedPullOutcome.exclude(['ok']) }).safeParse(event.payload);
        if (!e.success || !isBankFeedProviderId(e.data.provider)) return { sent: 0 };
        // Still waiting for a person: an expired connection is told by its own notice (the expiry case below), and a feed that pulled well since (or whose accounts were unmapped) is not waiting for anyone.
        const waiting = await ctx.trx
          .selectFrom('ludy_finance.bank_feed_account as a')
          .innerJoin('ludy_kernel.channel_connection as c', (join) => join.onRef('c.org_id', '=', 'a.org_id').onRef('c.id', '=', 'a.channel_connection_id'))
          .select(sql<Date | string | null>`max(coalesce(a.last_synced_at, a.created_at))`.as('basis'))
          .where('a.org_id', '=', ctx.orgId)
          .where('a.channel_connection_id', '=', e.data.connectionId)
          .where('c.status', '=', 'active')
          .where('a.last_pull_outcome', 'is not', null)
          .where('a.last_pull_outcome', '<>', 'ok')
          .executeTakeFirst();
        if (!waiting?.basis) return { sent: 0 };
        const sent = await notifyConnectionAttention(ctx, {
          kind: CONNECTION_ATTENTION,
          // One notice per trouble and class (act or wait): the last good pull names the trouble, and it moves with the next good pull. A feed told to wait that then needs its connection fixed is told again.
          key: `connection_attention:stopped:${bankFeedStopClass(e.data.kind)}:${e.data.connectionId}:${new Date(waiting.basis).getTime()}`,
          connectionId: e.data.connectionId,
          // The platform's id and the closed kind only: the account's name and number are read where the notice opens (Settings > Connections).
          detail: { provider: e.data.provider, reason: e.data.kind },
          eventId: event.id,
        });
        return { sent };
      }
      case BANK_ACCOUNT_NUMBER_CHANGED_EVENT: {
        // A receiving number was recorded (#6816): ids, the chart code, the last four digits and a closed word, nothing else. The member who did it is the event's own actor (set by the runtime), not a name in the payload.
        const e = z.object({ numberId: zId, bankAccount: z.string().max(50), legalEntityId: zId, last4: z.string().regex(/^\d{4}$/), change: z.enum(['new', 'bank']) }).safeParse(event.payload);
        if (!e.success) return { sent: 0 };
        const sent = await notifyMembers(ctx, {
          kind: BANK_NUMBER_CHANGED,
          users: await orgOwners(ctx),
          key: `bank_number_changed:${event.id}`,
          legalEntityId: e.data.legalEntityId,
          detail: { bankAccount: e.data.bankAccount, last4: e.data.last4, change: e.data.change, ...(event.actor ? { by: event.actor } : {}) },
          eventId: event.id,
          // Not `actor`: notifyMembers would leave out the member who did it, and when that is the only owner (or a stolen owner session) nobody would be told. Not mutable: it is a security notice.
          required: true,
        });
        return { sent };
      }
      case 'kernel.channel.expired': {
        // A bank feed connection (#6549), an e-invoice provider connection (#6557), a MISA accounting connection (#6694), or a read-only POS connection (#13957) that expired. The kernel's handler of this event tells ad providers only; this one is
        // reached from the worker, which hands it the event for a bank feed (its cleanup), for an e-invoice provider, for a MISA connection, and for a POS connection (their own route).
        const e = z.object({ connection_id: zId, provider: z.string().max(32), reason: z.string().max(200).optional() }).safeParse(event.payload);
        if (!e.success) return { sent: 0 };
        const einvoice = isEInvoiceChannelProvider(e.data.provider);
        const pos = isPosChannelProvider(e.data.provider);
        // A MISA accounting connection (#6694) expires only through its jobs, with `owner_left` (#6700): that closed word is kept, anything else reads as the plain `expired`.
        if (!einvoice && !pos && !isBankFeedProviderId(e.data.provider) && !isMisaChannelProvider(e.data.provider)) return { sent: 0 };
        // Still expired: a connection connected again since is not waiting for anyone.
        const connection = await ctx.trx
          .selectFrom('ludy_kernel.channel_connection')
          .select('status')
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', e.data.connection_id)
          .executeTakeFirst();
        if (connection?.status !== 'expired') return { sent: 0 };
        const sent = await notifyConnectionAttention(ctx, {
          kind: CONNECTION_ATTENTION,
          key: `connection_attention:expired:${e.data.connection_id}:${event.id}`,
          connectionId: e.data.connection_id,
          // The platform's id and a closed reason word only: the account's name and number, the tax code and the provider's text are never here; the screen the notice opens (Settings > Connections) shows what it needs.
          detail: {
            provider: e.data.provider,
            reason: einvoice
              ? einvoiceExpiryReason(e.data.reason)
              : pos
                ? posExpiryReason(e.data.reason)
                : isMisaChannelProvider(e.data.provider)
                  ? misaExpiryReason(e.data.reason)
                  : 'expired',
          },
          eventId: event.id,
        });
        return { sent };
      }
      default:
        return { sent: 0 };
    }
  },
});

// How many days before a VAT return's due date its period is called closing.
export const PERIOD_CLOSING_DAYS = 5;
// How often the sweep runs, and how many orgs one page reads.
export const PERIOD_CLOSING_SWEEP_MS = 60 * 60 * 1000;
const PERIOD_CLOSING_PAGE = 200;

// The last day of a VAT period key ('2026-09' or '2026-Q3').
export function periodEnd(period: string): string {
  const quarter = /^(\d{4})-Q([1-4])$/.exec(period);
  const [year, month] = quarter ? [Number(quarter[1]), Number(quarter[2]) * 3] : (period.split('-').map(Number) as [number, number]);
  // Day 0 of the next month is the month's last day.
  return new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
}

// The period whose return is due within PERIOD_CLOSING_DAYS days of today and that the lock does not cover yet, or
// null. An org that never set its filing period files monthly, the default for a new business.
export function closingPeriod(kind: VatFilingPeriod | null, lockedThrough: string | null, today: string): { period: string; dueDate: string } | null {
  const deadline = nextVatDeadline(kind ?? 'month', today);
  if (deadline.daysLeft > PERIOD_CLOSING_DAYS) return null;
  const end = periodEnd(deadline.period);
  // Not ended yet (a quarterly return is never due before its quarter ends, but be sure), or already locked.
  if (end >= today || (lockedThrough !== null && lockedThrough >= end)) return null;
  return { period: deadline.period, dueDate: deadline.dueDate };
}

export const periodClosingRemind = defineCommand({
  name: 'finance.period.closing_remind',
  // Today in Vietnam, from the sweep: the reminder is a notice, so the worker's clock is good enough (the lock itself
  // reads the database's).
  input: z.object({ today: zLocalDate }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input) => {
    // Read again here: the sweep's page is only a hint.
    const org = await ctx.trx.selectFrom('ludy_kernel.tenant').select(['vat_filing_period', 'status']).where('org_id', '=', ctx.orgId).executeTakeFirst();
    if (org?.status !== 'active') return { sent: 0 };
    // Each legal entity locks its own months (#1280): the period is still open while any entity's books are, so the
    // earliest lock counts (none at all while an entity has never locked).
    const locks = await ctx.trx
      .selectFrom('ludy_finance.period_lock')
      .select(sql<string | null>`pg_catalog.to_char(locked_through, 'YYYY-MM-DD')`.as('through'))
      .where('org_id', '=', ctx.orgId)
      .execute();
    const through = locks.some((l) => l.through === null) ? null : (locks.map((l) => l.through as string).sort()[0] ?? null);
    const closing = closingPeriod((org.vat_filing_period as VatFilingPeriod | null) ?? null, through, input.today);
    if (!closing) return { sent: 0 };
    const sent = await notifyMembers(ctx, {
      kind: PERIOD_CLOSING,
      users: await ownersAndAdmins(ctx),
      key: `period_closing:${closing.period}`,
      detail: closing,
    });
    return { sent };
  },
});

const ACTOR = { type: 'system' as const, component: 'finance.period_closing' };
const TAX_ACTOR = { type: 'system' as const, component: 'finance.tax_deadline' };
// The Vietnam day the tax-deadline pass last ran through all the orgs, and the orgs of that pass that failed: the reminder days are whole days, so one pass a day is enough and the hourly sweep does not repeat it;
// the next sweeps of the day try only the failed orgs again (each run of the command writes an audit row, so a failing org does not make every org run every hour).
let taxDeadlinesSweptOn: string | null = null;
let taxDeadlinesRetry: string[] = [];

// Pages through the active orgs (ludy_finance.period_close_due, worker only) and reminds those whose period is
// closing. Returns how many notifications it wrote.
export async function sweepPeriodClosing(deps: { runtime: Runtime; workerDb: Db; today: string }): Promise<number> {
  let after: string | null = null;
  let sent = 0;
  for (;;) {
    const { rows }: { rows: Array<{ org_id: string; vat_filing_period: string | null; locked_through: string | null }> } = await sql<{
      org_id: string;
      vat_filing_period: string | null;
      locked_through: string | null;
    }>`SELECT org_id, vat_filing_period, pg_catalog.to_char(locked_through, 'YYYY-MM-DD') AS locked_through
       FROM ludy_finance.period_close_due(${after}::uuid, ${PERIOD_CLOSING_PAGE}::int)`.execute(deps.workerDb);
    for (const row of rows) {
      if (!closingPeriod((row.vat_filing_period as VatFilingPeriod | null) ?? null, row.locked_through, deps.today)) continue;
      try {
        // An app that is off for the org (ADR-0053) has nothing to do here: no call, no refusal row, no line in the log.
        if (!(await deps.runtime.appOn(row.org_id, 'finance'))) continue;
        const done = await deps.runtime.execute<{ sent: number }>('finance.period.closing_remind', { today: deps.today }, { actor: ACTOR, orgId: row.org_id });
        sent += done.sent;
      } catch (error) {
        console.warn(`[period-closing] org ${row.org_id.slice(0, 8)}`, error instanceof DomainError ? error.code : error instanceof Error ? error.message : error);
      }
    }
    if (rows.length < PERIOD_CLOSING_PAGE) break;
    after = rows.at(-1)?.org_id ?? null;
  }
  // The tax obligations other than the VAT return (#6768): once a day, after the VAT pass, whichever sweep of the day comes first; later sweeps of the day try the orgs that failed again. A failure of this pass
  // is logged and never costs the VAT pass its count.
  try {
    if (taxDeadlinesSweptOn !== deps.today) {
      const tax = await sweepTaxDeadlines(deps);
      sent += tax.sent;
      taxDeadlinesSweptOn = deps.today;
      taxDeadlinesRetry = tax.failedOrgs;
    } else if (taxDeadlinesRetry.length > 0) {
      const again: string[] = [];
      for (const orgId of taxDeadlinesRetry) {
        const done = await remindTaxDeadlinesOf(deps, orgId);
        sent += done.sent;
        if (done.failed) again.push(orgId);
      }
      taxDeadlinesRetry = again;
    }
  } catch (error) {
    console.warn('[tax-deadline] sweep', error instanceof Error ? error.message : error);
  }
  return sent;
}

// The days before a tax obligation's due date on which its reminder is written (#6768): a week ahead, to have time to prepare, and the day itself. Each day is its own notice, deduplicated by obligation, period and day.
export const TAX_DEADLINE_REMIND_DAYS = [7, 0] as const;

// The reminders a calendar's open dues call for on `daysLeft`, with no VAT return: the VAT return keeps its own notice (period_closing, which also asks for the lock). A due that is overdue, or further off than the
// first reminder day, or on a day between two reminder days, calls for none. Pure, so the rule is tested without a database.
export function taxDeadlineReminders(
  dues: readonly Pick<TaxDueView, 'obligation' | 'period' | 'dueDate' | 'daysLeft' | 'confirmed'>[],
): Array<{ obligation: string; period: string; dueDate: string; daysLeft: number; confirmed: boolean }> {
  return dues
    .filter((d) => d.obligation !== 'vat_return' && (TAX_DEADLINE_REMIND_DAYS as readonly number[]).includes(d.daysLeft))
    .map((d) => ({ obligation: d.obligation, period: d.period, dueDate: d.dueDate, daysLeft: d.daysLeft, confirmed: d.confirmed }));
}

export const taxDeadlineRemind = defineCommand({
  name: 'finance.tax_deadline.remind',
  // Today in Vietnam, from the sweep (as for the VAT reminder): a notice, so the worker's clock is good enough.
  input: z.object({ today: zLocalDate }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input) => {
    const org = await ctx.trx.selectFrom('ludy_kernel.tenant').select(['vat_filing_period', 'status']).where('org_id', '=', ctx.orgId).executeTakeFirst();
    if (org?.status !== 'active') return { sent: 0 };
    // The calendar's own list of what is still to do (the done marks of every entity that owes it are applied there), as the home screen reads it.
    const reminders = taxDeadlineReminders(await taxDuesOf(ctx, (org.vat_filing_period as VatFilingPeriod | null) ?? null, input.today));
    if (reminders.length === 0) return { sent: 0 };
    const users = await ownersAndAdmins(ctx);
    let sent = 0;
    for (const r of reminders) {
      // The obligation's key, its period and the day only: no name, no amount.
      sent += await notifyMembers(ctx, {
        kind: TAX_DEADLINE,
        users,
        key: `tax_deadline:${r.obligation}:${r.period}:${r.daysLeft}`,
        // Whether the calendar's rule is confirmed by the accountant rides along, so the notice can say when it is not (every rule is not yet).
        detail: { obligation: r.obligation, period: r.period, dueDate: r.dueDate, daysLeft: String(r.daysLeft), confirmed: String(r.confirmed) },
      });
    }
    return { sent };
  },
});

// One org's reminder: how many notifications it wrote, and whether it failed (logged, never thrown, so one org cannot stop the others).
async function remindTaxDeadlinesOf(deps: { runtime: Runtime; today: string }, orgId: string): Promise<{ sent: number; failed: boolean }> {
  try {
    // An app that is off for the org (ADR-0053) has nothing to do here.
    if (!(await deps.runtime.appOn(orgId, 'finance'))) return { sent: 0, failed: false };
    const done = await deps.runtime.execute<{ sent: number }>('finance.tax_deadline.remind', { today: deps.today }, { actor: TAX_ACTOR, orgId });
    // The household businesses of the org have their own command (#6784 slice 2b), so a household that cannot be read does not undo the org's own reminders above: they are written and kept, and the org is tried again.
    let sent = done.sent;
    let failed = false;
    try {
      sent += (await deps.runtime.execute<{ sent: number }>('finance.household_tax.remind', { today: deps.today }, { actor: TAX_ACTOR, orgId })).sent;
    } catch (error) {
      console.warn(`[household-tax] org ${orgId.slice(0, 8)}`, error instanceof DomainError ? error.code : error instanceof Error ? error.message : error);
      failed = true;
    }
    return { sent, failed };
  } catch (error) {
    console.warn(`[tax-deadline] org ${orgId.slice(0, 8)}`, error instanceof DomainError ? error.code : error instanceof Error ? error.message : error);
    return { sent: 0, failed: true };
  }
}

// Reminds, org by org, those with a tax obligation coming due that is not marked done. Returns how many notifications it wrote and the orgs that failed (the caller tries those again on the next sweeps of
// the day; the reminders are deduplicated, so a second pass writes nothing twice).
export async function sweepTaxDeadlines(deps: { runtime: Runtime; workerDb: Db; today: string }): Promise<{ sent: number; failedOrgs: string[] }> {
  let after: string | null = null;
  let sent = 0;
  const failedOrgs: string[] = [];
  for (;;) {
    const { rows }: { rows: Array<{ org_id: string }> } = await sql<{ org_id: string }>`SELECT org_id FROM ludy_finance.period_close_due(${after}::uuid, ${PERIOD_CLOSING_PAGE}::int)`.execute(deps.workerDb);
    for (const row of rows) {
      const done = await remindTaxDeadlinesOf(deps, row.org_id);
      sent += done.sent;
      if (done.failed) failedOrgs.push(row.org_id);
    }
    if (rows.length < PERIOD_CLOSING_PAGE) return { sent, failedOrgs };
    after = rows.at(-1)?.org_id ?? null;
  }
}

export const financeNotificationCommands = [notificationDispatch, periodClosingRemind, taxDeadlineRemind];
