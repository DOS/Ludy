// Finance's in-app notifications (#671), written through the kernel's notifyMembers() (packages/kernel/src/notifications.ts):
// - finance.bank_attention: a bank statement import left lines that need a look (ambiguous ones: the bank's file could
//   not tell them apart from lines already there; and conflicts, a reference that came back with another date or amount, #2197, named in detail.conflicts). The owners and admins, never the person who imported it.
// - finance.portal_attention: the tax portal's purchase (or, with detail.direction 'sale', sales, #2141) list of a period was read, and the period has invoices the
//   portal lists and Ludy does not, whose amounts differ, or that were cancelled or replaced on the portal while still in Ludy (#2152); or the list could not be read.
//   The member who imported it, and the owners and admins.
// - finance.period_closing: the VAT return of a period is due within PERIOD_CLOSING_DAYS days and the period is not
//   locked yet. The owners and admins, once per period, from an hourly sweep (sweepPeriodClosing).
// - finance.connection_attention: a connection of the books needs a person (#6549, #2524). Today: a bank feed connection that expired (`reason` 'expired'), told from the event
//   `kernel.channel.expired` that the worker hands to finance's dispatch from its bank feed cleanup (the kernel's own handler of that event tells only ad providers). The owners and admins,
//   once per expiry, with the provider id and a closed reason word only: no name, no account number, no token, no provider text. The notice opens the bank screen, where it is connected again.
//   Also an e-invoice provider connection that expired (#6557, slice 2): the provider refused its credential (`credentials_refused`) or the member who connected it left (`owner_left`); the notice opens
//   the Settings page that holds the connection, where it is connected again.
import { sql } from 'kysely';
import { z } from 'zod';
import { isEInvoiceProvider } from '@ludy/einvoice';
import { isBankFeedProviderId, nextVatDeadline, zId, zLocalDate, type PortalReconciliation, type VatFilingPeriod } from '@ludy/kernel-contract';
import type { Db } from '@ludy/db';
import { notifyMembers, outboxEvent, ownersAndAdmins } from '@ludy/kernel';
import { DomainError, defineCommand, type Runtime } from '@ludy/kernel-runtime';

export const BANK_ATTENTION = 'finance.bank_attention';
export const PORTAL_ATTENTION = 'finance.portal_attention';
export const PERIOD_CLOSING = 'finance.period_closing';
export const CONNECTION_ATTENTION = 'finance.connection_attention';

// The closed reason words of an e-invoice connection's expiry notice: the reason the event carries is the job's own text, so only these two are kept and any other one is the plain word `expired`.
const EINVOICE_EXPIRY_REASONS = ['credentials_refused', 'owner_left'] as const;
const einvoiceExpiryReason = (reason: string | undefined): string => ((EINVOICE_EXPIRY_REASONS as readonly string[]).includes(reason ?? '') ? (reason as string) : 'expired');
// A channel provider id of an e-invoice adapter this build knows (`einvoice_misa`, `einvoice_sandbox`).
const isEInvoiceChannelProvider = (provider: string): boolean => provider.startsWith('einvoice_') && isEInvoiceProvider(provider.slice('einvoice_'.length));

// The events finance.notification.dispatch handles.
export const FINANCE_NOTIFYING_EVENTS = ['finance.bank.imported', 'finance.portal_list.recorded'] as const;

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
      case 'kernel.channel.expired': {
        // A bank feed connection (#6549) or an e-invoice provider connection (#6557) that expired. The kernel's handler of this event tells ad providers only; this one is reached from the worker, which
        // hands it the event for a bank feed (its cleanup) and for an e-invoice provider (its own route).
        const e = z.object({ connection_id: zId, provider: z.string().max(32), reason: z.string().max(200).optional() }).safeParse(event.payload);
        if (!e.success) return { sent: 0 };
        const einvoice = isEInvoiceChannelProvider(e.data.provider);
        if (!einvoice && !isBankFeedProviderId(e.data.provider)) return { sent: 0 };
        // Still expired: a connection connected again since is not waiting for anyone.
        const connection = await ctx.trx
          .selectFrom('ludy_kernel.channel_connection')
          .select('status')
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', e.data.connection_id)
          .executeTakeFirst();
        if (connection?.status !== 'expired') return { sent: 0 };
        const sent = await notifyMembers(ctx, {
          kind: CONNECTION_ATTENTION,
          users: await ownersAndAdmins(ctx),
          key: `connection_attention:expired:${e.data.connection_id}:${event.id}`,
          subject: { type: 'kernel.channel_connection', id: e.data.connection_id },
          // The platform's id and a closed reason word only: the account's name and number, the tax code and the provider's text are never here; the screen the notice opens shows what it needs.
          detail: { provider: e.data.provider, reason: einvoice ? einvoiceExpiryReason(e.data.reason) : 'expired' },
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
    if (rows.length < PERIOD_CLOSING_PAGE) return sent;
    after = rows.at(-1)?.org_id ?? null;
  }
}

export const financeNotificationCommands = [notificationDispatch, periodClosingRemind];
