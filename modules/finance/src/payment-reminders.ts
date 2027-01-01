// SPDX-License-Identifier: AGPL-3.0-only
// Customer payment reminders (#2488, "nhắc thu nợ"). A small business chases its overdue customers every week; this is the part of
// Kế toán that finds them and sends the reminder a person approved:
// - finance.payment_reminders.list (every role): the customers with a sales invoice past its due date and an amount left, of one
//   legal entity the caller may see, longest overdue first, each with the notice level, what is owed and the last reminder sent.
// - finance.payment_reminder.draft (every role): one customer's overdue invoices as the books stand now, the fixed words for its notice
//   level and language, and the bank accounts the mail may ask to be paid into. Nothing is stored: the screen holds the draft until a
//   person sends it.
// - finance.payment_reminder.send (owners, admins, members; R2, it sends mail): queues one mail to the customer's email through the
//   kernel's mail queue (suppression check and log row included), audited. Nothing is sent without this command, and a person runs it.
// The facts of a mail (invoice numbers, dates, amounts, the total, the bank account) are rebuilt here from the books at the moment of the
// send. The caller supplies only the words around them (subject, greeting, lead, closing), which a person approved, and the total and
// notice level they saw: when the books moved since, the send is refused (STALE_REMINDER) so nobody sends a figure they did not read.
// No due date is stored on a sale, so it is derived; a receipt is linked to an invoice only where its bank line's voucher names one (named-receipts.ts, #6770), and the rest is laid oldest first (domain/payment-reminder.ts).
import { sql } from 'kysely';
import { z } from 'zod';
import { checkReminderField, isSafeReminderDisplayName, reminderTextProblem } from '@ludy/agent';
import {
  PAYMENT_REMINDER_CUSTOMERS_MAX,
  PAYMENT_REMINDER_SUBJECT_MAX,
  PAYMENT_REMINDER_TEXT_MAX,
  isGlobalPack,
  isInternationalRegime,
  zApprovedCall,
  zPaymentReminderDraft,
  zPaymentReminderList,
  zPaymentReminderSend,
  zPaymentReminderVietQr,
  zPaymentReminderVietQrInput,
  zReminderChannel,
  zReminderStage,
  zId,
  type PaymentReminderCustomer,
  type PaymentReminderDraft,
  type PaymentReminderList,
  type PaymentReminderSent,
  type PaymentReminderVietQr,
  type ReminderChannel,
  type ReminderCollectionSnippet,
  type ReminderRecurringTemplate,
  type ReminderStage,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { createMailMessage } from '@ludy/kernel';
import { DomainError, defineCommand, defineQuery, sha256Hex, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { RECEIVABLE_ACCOUNT, money, vietQrForBank } from '@ludy/l10n-vn';
import { prefixConditionSql } from './account-prefix-sql.ts';
import { chartAccounts } from './accounts.ts';
import { orgBookCurrency, orgLocale } from './book-currency.ts';
import { accountFor } from './domain/account-map.ts';
import { canonical } from './domain/money.ts';
import {
  REMINDER_REPEAT_DAYS,
  addDays,
  allForeignAmountsOf,
  allocateReceivable,
  buildReadyCollectionSnippet,
  classifyCadenceStage,
  foreignTotalsOf,
  invoicesForStage,
  isCollectionPaused,
  isReadyTingeeCollectionIntent,
  isReadyTingeeVirtualAccount,
  noticeLevel,
  overdueOf,
  reminderLang,
  stageOf,
  summarizeCadenceBuckets,
  templateWords,
  totalOf,
  type NoticeLevel,
  type OpenInvoice,
  type Receivable,
  type ReminderCollectionIntentCandidate,
  type ReminderVirtualAccountCandidate,
  type SaleInvoice,
} from './domain/payment-reminder.ts';
import { buildInvoiceTransferTag, buildInvoiceVietQr, buildInvoiceWireTag } from './domain/vietqr-collection.ts';
import { settledFxAmountsByDocument } from './fx-settlement.ts';
import { namedReceiptsByDocument } from './named-receipts.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { openingInvoiceDocuments, openingRoom, toOpeningSaleInvoice, withinRoom } from './opening-invoice-documents.ts';
import { databaseToday } from './period-lock.ts';
import { mergeGroupRows, readCollectionSetting } from './collection-settings.ts';
import { oneLine } from './missing-invoices.ts';
import { REMINDED_STATES, reminderMemo } from './reminder-memo.ts';
import { effectiveBooksRegime } from './statements-regime.ts';
import {
  PAYMENT_REMINDER_INVOICES_MAX,
  PAYMENT_REMINDER_SOURCE,
  PAYMENT_REMINDER_TEMPLATE,
  paymentReminderSource,
  paymentReminderSourceLevel,
  paymentReminderStageSource,
  zPaymentReminderMail,
  type PaymentReminderMail,
} from './payment-reminder-mail.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const EDITORS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const DAY_MS = 86_400_000;

// A person's words, as they go into the mail: no control or format characters, line breaks kept (two in a row at most).
const paragraph = (value: string): string =>
  value
    .replace(/\p{Cf}+/gu, '')
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, (c) => (c === '\n' ? '\n' : ' '))
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

export interface Customer {
  partyId: string;
  name: string;
  email: string | null;
  receivable: Receivable;
  overdue: OpenInvoice[];
  // 3-stage reminder classification (overdue > due > pre_due_3d) and its stage invoices (#7985, Wave 63b).
  stage: ReminderStage | null;
  stageInvoices: OpenInvoice[];
  // The payment terms that dated its invoices: its own when it has set them, else the org's.
  termsDays: number;
  // Its own terms when it set them (null: the org's), and the last day with no reminder when it is paused.
  ownTermsDays: number | null;
  pausedUntil: string | null;
  // No reminder is drafted or sent for it today.
  paused: boolean;
}

export interface CustomerBounds {
  // The balance counts only the entries, and the invoices laid under it only the ones, dated up to this day (the cash forecast reads the books as of its day 0); left out, everything counts.
  entriesTo?: string;
  // At most this many customers are read, the largest balances first, and at most `documents` of their invoices, newest first (the cash forecast bounds its reads). `seen.documents` is
  // set to how many invoice rows the read found (the limit is one more than `documents`, so a caller can tell the bound was hit); only `documents` of them are laid under the balances.
  customers?: number;
  documents?: number;
  seen?: { documents: number };
  // Optional regime-specific receivable account prefix (defaults to Vietnam TT133/TT99 RECEIVABLE_ACCOUNT '131').
  accountPrefix?: string;
  // Optional party IDs to exclude before applying the `customers` limit (prevents already-pending customers from starving others).
  excludePartyIds?: readonly string[];
  // Optional offset for bounded pagination over customers sorted by balance descending.
  offset?: number;
}

// The customers of one legal entity with a positive balance on 131, their sales invoices laid under it (domain/payment-reminder.ts),
// and the invoices past due. A party and the parties marked as its duplicates are one customer, as on the customers list. `only`:
// one customer, or a list of them (the Home signals read asks for many at once). The invoices of a customer are the sales still in the books, not voided. An adjustment invoice carries the difference it changes an invoice by: an
// increase is billed like an invoice of its own amount, and a decrease (a negative total) is skipped, as the balance already holds it, so the older invoices
// show as paid by it.
export async function loadCustomers(ctx: QueryContext, entity: string, today: string, only?: string | readonly string[], bounds?: CustomerBounds): Promise<Customer[]> {
  const kept = sql<string>`coalesce(x.duplicate_of, x.id)`;
  let balances = ctx.trx
    .selectFrom('ludy_finance.journal_line as l')
    .innerJoin('ludy_kernel.party as x', (join) => join.onRef('x.org_id', '=', 'l.org_id').onRef('x.id', '=', 'l.party_id'))
    .select(kept.as('party_id'))
    .select(sql<string>`sum(l.debit - l.credit)`.as('balance'))
    .where('l.org_id', '=', ctx.orgId)
    .where('l.legal_entity_id', '=', entity)
    .where(prefixConditionSql(sql.ref('l.account_code'), bounds?.accountPrefix ?? RECEIVABLE_ACCOUNT))
    .groupBy(kept)
    .having(sql<boolean>`sum(l.debit - l.credit) > 0`);
  if (bounds?.entriesTo !== undefined) {
    balances = balances
      .innerJoin('ludy_finance.journal_entry as je', (join) => join.onRef('je.org_id', '=', 'l.org_id').onRef('je.id', '=', 'l.entry_id'))
      .where('je.entry_date', '<=', bounds.entriesTo);
  }
  if (bounds?.excludePartyIds && bounds.excludePartyIds.length > 0) {
    balances = balances.where(
      sql<boolean>`NOT (${kept} = ANY(${sql.val([...bounds.excludePartyIds])}::uuid[]))`,
    );
  }
  if (bounds?.customers !== undefined) {
    balances = balances.orderBy(sql`sum(l.debit - l.credit)`, 'desc').orderBy(kept).limit(bounds.customers);
    if (bounds.offset !== undefined && bounds.offset > 0) {
      balances = balances.offset(bounds.offset);
    }
  }
  if (typeof only === 'string') {
    balances = balances.where(
      sql<boolean>`coalesce(x.duplicate_of, x.id) = coalesce((SELECT p.duplicate_of FROM ludy_kernel.party p WHERE p.org_id = ${ctx.orgId}::uuid AND p.id = ${only}::uuid), ${only}::uuid)`,
    );
  } else if (only !== undefined) {
    if (only.length === 0) return [];
    balances = balances.where(
      sql<boolean>`coalesce(x.duplicate_of, x.id) IN (SELECT coalesce(p.duplicate_of, p.id) FROM ludy_kernel.party p WHERE p.org_id = ${ctx.orgId}::uuid AND p.id = ANY(${sql.val([...only])}::uuid[]))`,
    );
  }
  const owed = await balances.execute();
  if (owed.length === 0) return [];
  const ids = owed.map((r) => r.party_id);
  const parties = await ctx.trx.selectFrom('ludy_kernel.party').select(['id', 'name', 'email']).where('org_id', '=', ctx.orgId).where(sql<boolean>`id = ANY(${sql.val(ids)}::uuid[])`).execute();
  const invoiceRows = await ctx.trx
    .selectFrom('ludy_finance.purchase_document as d')
    .innerJoin('ludy_kernel.party as x', (join) => join.onRef('x.org_id', '=', 'd.org_id').onRef('x.id', '=', 'd.party_id'))
    .leftJoin('ludy_finance.purchase_document_void as v', (join) => join.onRef('v.org_id', '=', 'd.org_id').onRef('v.document_id', '=', 'd.id'))
    .select(kept.as('party_id'))
    .select(['d.id', 'd.invoice_series', 'd.invoice_number', 'd.invoice_date', 'd.total', 'd.currency', 'd.foreign_total'])
    .where('d.org_id', '=', ctx.orgId)
    .where('d.legal_entity_id', '=', entity)
    .where('d.direction', '=', 'sale')
    .$if(bounds?.entriesTo === undefined, (q) => q.where('v.document_id', 'is', null))
    .where(sql<boolean>`coalesce(x.duplicate_of, x.id) = ANY(${sql.val(ids)}::uuid[])`)
    // As of a day: the invoice is dated and its own entry is posted by then, and not voided on or before that day, the same boundary the balance above uses.
    .$if(bounds?.entriesTo !== undefined, (q) =>
      q
        .where(
          sql<boolean>`(v.document_id IS NULL OR (v.reversal_entry_id IS NOT NULL AND EXISTS (SELECT 1 FROM ludy_finance.journal_entry rv WHERE rv.org_id = v.org_id AND rv.id = v.reversal_entry_id AND rv.entry_date > ${bounds?.entriesTo ?? ''}::date)))`,
        )
        .where('d.invoice_date', '<=', bounds?.entriesTo ?? '')
        .where(
          sql<boolean>`exists (select 1 from ludy_finance.journal_entry e where e.org_id = d.org_id and e.source_type = 'finance.purchase_document' and e.source_id = d.id and e.entry_date <= ${bounds?.entriesTo ?? ''})`,
        ),
    )
    .$if(bounds?.documents !== undefined, (q) => q.orderBy('d.invoice_date', 'desc').orderBy('d.id').limit((bounds?.documents ?? 0) + 1))
    .execute();
  if (bounds?.seen) bounds.seen.documents = invoiceRows.length;
  const shownInvoiceRows = bounds?.documents !== undefined ? invoiceRows.slice(0, bounds.documents) : invoiceRows;
  // The invoices entered behind an opening balance (#6898) are the oldest documents of a customer: they take what room the bound leaves after the invoices of the books (one row more than the room tells the bound was hit),
  // and the balance settles them first.
  const room = bounds?.documents !== undefined ? openingRoom(bounds.documents, shownInvoiceRows.length) : undefined;
  const openingRead = await openingInvoiceDocuments(ctx, entity, 'receivable', ids, {
    asOf: bounds?.entriesTo,
    limit: room === undefined ? Number.MAX_SAFE_INTEGER : room + 1,
    accountPrefix: bounds?.accountPrefix,
  });
  const { kept: openingRows, hit } = room === undefined ? { kept: openingRead, hit: false } : withinRoom(openingRead, room);
  if (hit && bounds?.seen && bounds.documents !== undefined) bounds.seen.documents = bounds.documents + 1;
  const openingByParty = new Map<string, SaleInvoice[]>();
  if (openingRows.length > 0) {
    const currency = await bookCurrency(ctx);
    for (const row of openingRows) {
      const mine = openingByParty.get(row.partyId) ?? [];
      mine.push(toOpeningSaleInvoice(row, currency));
      openingByParty.set(row.partyId, mine);
    }
  }
  const fxSettled = await settledFxAmountsByDocument(
    ctx,
    shownInvoiceRows.map((r) => r.id),
    bounds?.entriesTo,
  );
  // A book-currency invoice that a receipt in force names (the bank line's voucher keeps the invoice the matcher found, #6770) is taken as paid by it before the oldest-first rule runs on what is left.
  const named = await namedReceiptsByDocument(ctx, shownInvoiceRows.map((r) => r.id), bounds?.entriesTo, bounds?.accountPrefix);
  // Grouped once by customer (not filtered per customer), and cut to the bound.
  const invoices = new Map<string, typeof invoiceRows>();
  for (const row of shownInvoiceRows) {
    const mine = invoices.get(row.party_id);
    if (mine) mine.push(row);
    else invoices.set(row.party_id, [row]);
  }
  const byParty = new Map(parties.map((p) => [p.id, p]));
  // What the org and each customer set (#2488, slice 3): the terms date the invoices, a pause keeps the customer out of the list, the draft and the send.
  const org = await readCollectionSetting(ctx);
  // The settings sit on the kept party; a party marked as a duplicate afterwards may still hold its own row (nothing moves it), so every party of the group is read: the
  // terms are the kept party's, else a duplicate's, and the pause is the latest of the group (the same rule as the customer's own screen: mergeGroupRows).
  // customer_collection may hold rows for non-customer parties (so custom terms can be set before invoicing, #2496); only parties with open 131 receivables in `ids` are read.
  const rows = await ctx.trx
    .selectFrom('ludy_finance.customer_collection as c')
    .innerJoin('ludy_kernel.party as x', (join) => join.onRef('x.org_id', '=', 'c.org_id').onRef('x.id', '=', 'c.party_id'))
    .select([kept.as('group_id'), 'c.party_id', 'c.terms_days', 'c.paused_until'])
    .where('c.org_id', '=', ctx.orgId)
    .where(sql<boolean>`coalesce(x.duplicate_of, x.id) = ANY(${sql.val(ids)}::uuid[])`)
    .orderBy('c.party_id')
    .execute();
  const byGroup = new Map<string, typeof rows>();
  for (const row of rows) {
    const group = byGroup.get(row.group_id);
    if (group) group.push(row);
    else byGroup.set(row.group_id, [row]);
  }
  const own = new Map<string, { terms_days: number | null; paused_until: string | null }>();
  for (const [groupId, groupRows] of byGroup) {
    const merged = mergeGroupRows(groupRows, groupId);
    if (merged) own.set(groupId, merged);
  }

  return owed.flatMap((o) => {
    const party = byParty.get(o.party_id);
    if (!party) return [];
    const set = own.get(o.party_id);
    const termsDays = set?.terms_days ?? org.termsDays;
    const receivable = allocateReceivable(
      [
        ...(invoices.get(o.party_id) ?? []).map((i): SaleInvoice => {
          const settled = fxSettled.get(i.id.toLowerCase());
          const paidByName = named.get(i.id.toLowerCase());
          return {
            id: i.id,
            series: i.invoice_series,
            number: i.invoice_number,
            date: i.invoice_date,
            total: i.total,
            currency: i.currency,
            foreignTotal: i.foreign_total === null ? null : canonical(money(i.foreign_total)),
            ...(settled
              ? { settledBookVnd: settled.settledBookVnd.toFixed(), settledForeign: canonical(settled.settledForeign) }
              : paidByName
                ? { settledBookVnd: paidByName.toFixed() }
                : {}),
          };
        }),
        ...(openingByParty.get(o.party_id) ?? []),
      ],
      o.balance,
      today,
      termsDays,
    );
    const pausedUntil = set?.paused_until ?? null;
    const overdue = overdueOf(receivable);
    const stage = stageOf(receivable, org);
    const stageInvoices = stage ? invoicesForStage(receivable, stage, org.preDueDays) : [];
    return [
      {
        partyId: party.id,
        name: party.name,
        email: party.email,
        receivable,
        overdue,
        stage,
        stageInvoices,
        termsDays,
        ownTermsDays: set?.terms_days ?? null,
        pausedUntil,
        paused: isCollectionPaused(pausedUntil, today),
      },
    ];
  });
}

// All party ids belonging to the given kept party ids (including merged duplicates).
async function partyGroupIds(ctx: QueryContext, partyIds: readonly string[]): Promise<string[]> {
  if (partyIds.length === 0) return [];
  const ids = [...partyIds];
  const rows = await ctx.trx
    .selectFrom('ludy_kernel.party')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where(sql<boolean>`(id = ANY(${sql.val(ids)}::uuid[]) or duplicate_of = ANY(${sql.val(ids)}::uuid[]))`)
    .execute();
  return [...new Set([...ids, ...rows.map((r) => r.id)])];
}

// Legacy pre-suffix rows either carry `payload.legalEntityId` or (pre-#2491 un-keyed payload / 30-day purged NULL payload) retain their entity on the immutable activity row.
const legacyEntityMatch = (entity: string) =>
  sql<boolean>`(m.payload ->> 'legalEntityId' = ${entity} or (m.payload ->> 'legalEntityId' is null and exists (select 1 from ludy_kernel.activity a where a.org_id = m.org_id and a.record_type = 'kernel.mail_message' and a.record_id = m.id and a.kind = 'payment_reminder.sent' and a.legal_entity_id = ${entity})))`;

interface LastReminderInfo {
  at: string;
  level: NoticeLevel;
  stage: ReminderStage;
  channel: ReminderChannel;
}

interface ZaloAvailability {
  orgConnected: boolean;
  connectionId: string | null;
  byParty: Map<string, string>;
}

const ZALO_ORG_UNCONNECTED_REASON = 'Chưa kết nối Zalo OA cho tổ chức';
const ZALO_CUSTOMER_UNLINKED_REASON = 'Khách hàng chưa liên kết tài khoản Zalo OA';

const noZalo = (): ZaloAvailability => ({ orgConnected: false, connectionId: null, byParty: new Map() });

// Checks whether the org has a connected Zalo OA and which customers have a linked Zalo OA follower/user ID.
async function zaloAvailability(ctx: QueryContext, partyIds: readonly string[]): Promise<ZaloAvailability> {
  const conn = await ctx.trx
    .selectFrom('ludy_kernel.channel_connection')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('provider', '=', 'zalo_oa')
    .where('status', '=', 'active')
    .orderBy('connected_at', 'desc')
    .orderBy('id', 'desc')
    .limit(1)
    .executeTakeFirst();
  const byParty = new Map<string, string>();
  if (!conn || partyIds.length === 0) {
    return { orgConnected: Boolean(conn), connectionId: conn?.id ?? null, byParty };
  }
  const allIds = await partyGroupIds(ctx, partyIds);
  const keptParty = sql<string>`coalesce(p.duplicate_of, p.id)`;
  const rows = await ctx.trx
    .selectFrom('ludy_kernel.conversation_identity as ci')
    .innerJoin('ludy_kernel.party as p', (join) => join.onRef('p.org_id', '=', 'ci.org_id').onRef('p.id', '=', 'ci.party_id'))
    .select([keptParty.as('kept_id'), 'ci.external_user_id'])
    .distinctOn(keptParty)
    .where('ci.org_id', '=', ctx.orgId)
    .where('ci.provider', '=', 'zalo_oa')
    .where('ci.erased_at', 'is', null)
    .where(sql<boolean>`ci.party_id = ANY(${sql.val(allIds)}::uuid[])`)
    .orderBy(keptParty)
    .orderBy('ci.updated_at', 'desc')
    .orderBy('ci.id', 'desc')
    .execute();
  for (const row of rows) {
    if (row.external_user_id) byParty.set(row.kept_id, row.external_user_id);
  }
  return { orgConnected: true, connectionId: conn.id, byParty };
}

// The last reminder each customer was sent in `entity`: union of cross-channel payment_reminder_log rows and historical mail_message rows.
// Strictly scoped per legal entity so a reminder from another entity never leaks even after 30-day payload retention purge.
async function lastReminders(ctx: QueryContext, entity: string, partyIds: readonly string[], states: readonly string[] = REMINDED_STATES): Promise<Map<string, LastReminderInfo>> {
  const out = new Map<string, LastReminderInfo>();
  if (partyIds.length === 0) return out;
  const allIds = await partyGroupIds(ctx, partyIds);
  const levels = [1, 2, 3] as const;
  const entitySources = levels.map((l) => paymentReminderSource(l, entity));
  const legacySources = levels.map((l) => `${PAYMENT_REMINDER_SOURCE}${l}`);
  const keptParty = sql<string>`coalesce(p.duplicate_of, p.id)`;
  const mailRows = await ctx.trx
    .selectFrom('ludy_kernel.mail_message as m')
    .innerJoin('ludy_kernel.party as p', (join) => join.onRef('p.org_id', '=', 'm.org_id').onRef('p.id', '=', 'm.source_id'))
    .select([keptParty.as('kept_id'), 'm.source', 'm.created_at'])
    .distinctOn(keptParty)
    .where('m.org_id', '=', ctx.orgId)
    .where(sql<boolean>`m.source_id = ANY(${sql.val(allIds)}::uuid[])`)
    .where('m.status', 'in', [...states] as Array<(typeof REMINDED_STATES)[number] | 'suppressed'>)
    .where((eb) =>
      eb.or([
        eb('m.source', 'in', entitySources),
        eb.and([eb('m.source', 'in', legacySources), legacyEntityMatch(entity)]),
      ]),
    )
    .orderBy(keptParty)
    .orderBy('m.created_at', 'desc')
    .orderBy('m.id', 'desc')
    .execute();
  for (const row of mailRows) {
    const level = paymentReminderSourceLevel(row.source);
    if (level !== null) {
      out.set(row.kept_id, { at: row.created_at.toISOString(), level, stage: 'overdue', channel: 'email' });
    }
  }
  const logStatuses = states.filter((s): s is 'queued' | 'sent' | 'suppressed' | 'failed' =>
    s === 'queued' || s === 'sent' || s === 'suppressed' || s === 'failed',
  );
  if (logStatuses.length > 0) {
    const logRows = await ctx.trx
      .selectFrom('ludy_finance.payment_reminder_log as r')
      .innerJoin('ludy_kernel.party as p', (join) => join.onRef('p.org_id', '=', 'r.org_id').onRef('p.id', '=', 'r.party_id'))
      .select([keptParty.as('kept_id'), 'r.stage', 'r.notice_level', 'r.channel', 'r.created_at'])
      .distinctOn(keptParty)
      .where('r.org_id', '=', ctx.orgId)
      .where('r.legal_entity_id', '=', entity)
      .where(sql<boolean>`r.party_id = ANY(${sql.val(allIds)}::uuid[])`)
      .where('r.status', 'in', logStatuses)
      .orderBy(keptParty)
      .orderBy('r.created_at', 'desc')
      .orderBy('r.id', 'desc')
      .execute();
    for (const row of logRows) {
      const at = row.created_at.toISOString();
      const prev = out.get(row.kept_id);
      if (!prev || at > prev.at) {
        const level: NoticeLevel = row.notice_level === 2 || row.notice_level === 3 ? row.notice_level : 1;
        out.set(row.kept_id, { at, level, stage: row.stage, channel: row.channel });
      }
    }
  }
  return out;
}

// The currency every amount of the books is in.
export async function bookCurrency(ctx: QueryContext): Promise<string> {
  return orgBookCurrency(ctx);
}

// The entity's receivable account prefix on `date`: 1100 under international regimes (US GAAP, UK GAAP, IFRS for SMEs), else 131.
export async function receivableAccountPrefix(ctx: QueryContext, entity: string, date: string): Promise<string> {
  const { regime } = await effectiveBooksRegime(ctx, entity, date);
  return isInternationalRegime(regime) ? accountFor(regime, 'accounts_receivable') : RECEIVABLE_ACCOUNT;
}

// Active recurring sales invoice schedules scoped strictly by org_id + legal_entity_id (#13047, Wave 28-1; unified #13038).
async function loadRecurringTemplatesByParty(
  ctx: QueryContext,
  entity: string,
  partyIds: readonly string[],
): Promise<Map<string, ReminderRecurringTemplate>> {
  const out = new Map<string, ReminderRecurringTemplate>();
  if (partyIds.length === 0) return out;
  const allIds = await partyGroupIds(ctx, partyIds);
  const keptParty = sql<string>`coalesce(p.duplicate_of, p.id)`;
  const rows = await ctx.trx
    .selectFrom('ludy_finance.recurring_sales_invoice as s')
    .innerJoin('ludy_kernel.party as p', (join) => join.onRef('p.org_id', '=', 's.org_id').onRef('p.id', '=', 's.buyer_party_id'))
    .select([keptParty.as('kept_id'), 's.id', 's.name', 's.cadence', 's.day_of_month'])
    .distinctOn(keptParty)
    .where('s.org_id', '=', ctx.orgId)
    .where('s.legal_entity_id', '=', entity)
    .where('s.status', '=', 'active')
    .where('s.buyer_party_id', 'is not', null)
    .where(sql<boolean>`s.buyer_party_id = ANY(${sql.val(allIds)}::uuid[])`)
    .orderBy(keptParty)
    .orderBy('s.updated_at', 'desc')
    .orderBy('s.id', 'desc')
    .execute();
  for (const row of rows) {
    out.set(row.kept_id, {
      id: row.id,
      label: oneLine(row.name, 120),
      frequency: row.cadence,
      dayOfMonth: Number(row.day_of_month),
    });
  }
  return out;
}

// Ready Tingee VA and payment-collection link snippets scoped strictly by org_id + legal_entity_id (#13047, Wave 28-1).
// Strictly excludes Global packs, sandbox rows, queued/failed dispatches, and PENDING-* virtual accounts.
async function loadReadyCollectionSnippetsByParty(
  ctx: QueryContext,
  entity: string,
  customers: readonly { partyId: string; stageInvoices: readonly OpenInvoice[] }[],
  localizationPack: 'vn' | 'global',
  bookCurrency: string,
): Promise<Map<string, ReminderCollectionSnippet>> {
  const out = new Map<string, ReminderCollectionSnippet>();
  if (isGlobalPack({ localizationPack }) || customers.length === 0) return out;
  const book = bookCurrency.trim().toUpperCase();
  const partyIds = customers.map((c) => c.partyId);
  const allIds = await partyGroupIds(ctx, partyIds);
  const keptParty = sql<string>`coalesce(p.duplicate_of, p.id)`;

  const [vaRows, intentRows] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_finance.virtual_account_assignment as va')
      .innerJoin('ludy_kernel.party as p', (join) => join.onRef('p.org_id', '=', 'va.org_id').onRef('p.id', '=', 'va.party_id'))
      .select([
        keptParty.as('kept_id'),
        'va.id',
        'va.provider',
        'va.scope_kind',
        'va.reference_id',
        'va.bank_code',
        'va.account_number',
        'va.account_name',
        'va.status',
        'va.dispatch_status',
      ])
      .where('va.org_id', '=', ctx.orgId)
      .where('va.legal_entity_id', '=', entity)
      .where('va.provider', '=', 'tingee')
      .where('va.status', '=', 'active')
      .where('va.dispatch_status', '=', 'ready')
      .where(sql<boolean>`va.party_id = ANY(${sql.val(allIds)}::uuid[])`)
      .where(sql<boolean>`va.account_number NOT ILIKE 'PENDING-%'`)
      .orderBy('va.created_at', 'desc')
      .orderBy('va.id', 'desc')
      .execute(),
    ctx.trx
      .selectFrom('ludy_finance.payment_collection_intent as pci')
      .innerJoin('ludy_kernel.party as p', (join) => join.onRef('p.org_id', '=', 'pci.org_id').onRef('p.id', '=', 'pci.party_id'))
      .select([
        keptParty.as('kept_id'),
        'pci.id',
        'pci.provider',
        'pci.reference_kind',
        'pci.reference_id',
        'pci.amount',
        'pci.currency',
        'pci.status',
        'pci.dispatch_status',
        'pci.payment_url',
        'pci.virtual_account_number',
        'pci.bank_code',
      ])
      .where('pci.org_id', '=', ctx.orgId)
      .where('pci.legal_entity_id', '=', entity)
      .where('pci.provider', '=', 'tingee')
      .where('pci.status', 'in', ['pending', 'partial'])
      .where('pci.dispatch_status', '=', 'ready')
      .where((eb) => eb.or([eb('pci.expires_at', 'is', null), eb('pci.expires_at', '>', sql<Date>`now()`)]))
      .where(sql<boolean>`pci.party_id = ANY(${sql.val(allIds)}::uuid[])`)
      .orderBy('pci.created_at', 'desc')
      .orderBy('pci.id', 'desc')
      .execute(),
  ]);

  const vasByParty = new Map<string, Array<{ scopeKind: string; referenceId: string; candidate: ReminderVirtualAccountCandidate }>>();
  for (const row of vaRows) {
    const candidate: ReminderVirtualAccountCandidate = {
      id: row.id,
      provider: row.provider,
      bankCode: row.bank_code,
      accountNumber: row.account_number,
      accountName: row.account_name,
      status: row.status,
      dispatchStatus: row.dispatch_status,
    };
    if (!isReadyTingeeVirtualAccount(candidate)) continue;
    const list = vasByParty.get(row.kept_id);
    const entry = { scopeKind: row.scope_kind, referenceId: row.reference_id, candidate };
    if (list) list.push(entry);
    else vasByParty.set(row.kept_id, [entry]);
  }

  const intentsByParty = new Map<
    string,
    Array<{ referenceKind: string; referenceId: string; amount: string; currency: string; candidate: ReminderCollectionIntentCandidate }>
  >();
  for (const row of intentRows) {
    const candidate: ReminderCollectionIntentCandidate = {
      id: row.id,
      provider: row.provider,
      status: row.status,
      dispatchStatus: row.dispatch_status,
      paymentUrl: row.payment_url,
      virtualAccountNumber: row.virtual_account_number,
      bankCode: row.bank_code,
    };
    if (!isReadyTingeeCollectionIntent(candidate)) continue;
    const list = intentsByParty.get(row.kept_id);
    const entry = {
      referenceKind: row.reference_kind,
      referenceId: row.reference_id,
      amount: row.amount,
      currency: row.currency,
      candidate,
    };
    if (list) list.push(entry);
    else intentsByParty.set(row.kept_id, [entry]);
  }

  for (const customer of customers) {
    const invoiceIds = new Set(customer.stageInvoices.map((i) => i.id));
    const stageTotal = money(totalOf(customer.stageInvoices));
    const partyVas = vasByParty.get(customer.partyId) ?? [];
    const partnerVa = partyVas.find((v) => v.scopeKind === 'partner')?.candidate ?? null;
    const singleInvoiceVa =
      customer.stageInvoices.length === 1
        ? (partyVas.find((v) => v.scopeKind === 'invoice' && invoiceIds.has(v.referenceId))?.candidate ?? null)
        : null;
    // Prefer an exact single-invoice VA when reminding 1 invoice, else the customer-wide partner VA.
    // Never attach an invoice-scoped VA belonging to an unrelated invoice.
    const va = singleInvoiceVa ?? partnerVa;

    const partyIntents = intentsByParty.get(customer.partyId) ?? [];
    const matchesReminderAmount = (intent: { amount: string; currency: string }): boolean =>
      intent.currency.trim().toUpperCase() === book && money(intent.amount).eq(stageTotal);
    const invoiceIntent =
      customer.stageInvoices.length === 1
        ? (partyIntents.find((i) => i.referenceKind === 'invoice' && invoiceIds.has(i.referenceId) && matchesReminderAmount(i))?.candidate ?? null)
        : null;
    const manualIntent =
      partyIntents.find((i) => i.referenceKind === 'manual' && matchesReminderAmount(i))?.candidate ?? null;
    // Only attach an open intent whose currency and decimal amount match this reminder's exact total
    // (single-invoice intent for 1-invoice reminders, or a matching customer-level manual intent; never mismatched amounts or unrelated scopes).
    const matchedIntent = invoiceIntent ?? manualIntent;

    const lang = reminderLang(customer.stageInvoices, localizationPack);
    const snippet = buildReadyCollectionSnippet({
      lang,
      localizationPack,
      intent: matchedIntent,
      va,
    });
    if (snippet !== null) {
      out.set(customer.partyId, snippet);
    }
  }
  return out;
}

const STAGE_RANK: Record<ReminderStage, number> = { overdue: 0, due: 1, pre_due_3d: 2 };

function summary(
  customer: Customer,
  stage: ReminderStage,
  invoices: readonly OpenInvoice[],
  currency: string,
  last: LastReminderInfo | undefined,
  zalo: ZaloAvailability,
  localizationPack: 'vn' | 'global' = 'vn',
  enrichment?: {
    preDueDays?: number;
    recurringTemplate?: ReminderRecurringTemplate | null;
    collectionSnippet?: ReminderCollectionSnippet | null;
  },
): PaymentReminderCustomer {
  const trueNoticeLevel: NoticeLevel | null = stage === 'overdue' ? (noticeLevel(invoices) as NoticeLevel) : null;
  const level: NoticeLevel = trueNoticeLevel ?? 1;
  const book = currency.trim().toUpperCase();
  const isGlobal = isGlobalPack({ localizationPack });
  const hasZalo = !isGlobal && zalo.orgConnected && zalo.byParty.has(customer.partyId);
  const zaloUnavailableReason = isGlobal
    ? null
    : hasZalo
      ? null
      : zalo.orgConnected
        ? ZALO_CUSTOMER_UNLINKED_REASON
        : ZALO_ORG_UNCONNECTED_REASON;
  const daysOverdue = Math.max(...invoices.map((i) => i.daysOverdue));
  return {
    partyId: customer.partyId,
    name: customer.name,
    email: customer.email,
    level,
    stage,
    noticeLevel: trueNoticeLevel,
    lang: reminderLang(invoices, localizationPack),
    invoiceCount: invoices.length,
    daysOverdue,
    total: totalOf(invoices),
    foreignTotals: foreignTotalsOf(invoices, book),
    hasForeignCurrency: invoices.some((i) => i.currency.trim().toUpperCase() !== book),
    allForeignAmounts: allForeignAmountsOf(invoices, book),
    other: customer.receivable.other,
    lastReminder: last ? { at: last.at, level: last.level, stage: last.stage, channel: last.channel } : null,
    zaloAvailable: hasZalo,
    zaloUnavailableReason,
    cadenceStage: classifyCadenceStage(daysOverdue, enrichment?.preDueDays),
    recurringTemplate: enrichment?.recurringTemplate ?? null,
    collectionSnippet: enrichment?.collectionSnippet ?? null,
  };
}

export const paymentRemindersList = defineQuery({
  name: 'finance.payment_reminders.list',
  input: z.object({ legalEntityId: zId.optional(), stage: zReminderStage.optional() }),
  access: ALL,
  handler: async (ctx, input): Promise<PaymentReminderList> => {
    const entity = await resolveLegalEntity(ctx, input.legalEntityId);
    const orgSetting = await readCollectionSetting(ctx);
    const today = await databaseToday(ctx.trx);
    const accountPrefix = await receivableAccountPrefix(ctx, entity, today);
    const everyone = (await loadCustomers(ctx, entity, today, undefined, { accountPrefix })).filter((c) => c.stage !== null && c.stageInvoices.length > 0);
    // A paused customer is not in the list to remind; it is listed apart, with the day its pause ends, so a person can lift it.
    const active = everyone.filter((c) => !c.paused);
    const paused = everyone.filter((c) => c.paused);
    const stageCounts = { pre_due_3d: 0, due: 0, overdue: 0 };
    for (const c of active) {
      if (c.stage) stageCounts[c.stage] += 1;
    }
    const filtered = input.stage ? active.filter((c) => c.stage === input.stage) : active;
    filtered.sort(
      (a, b) =>
        STAGE_RANK[a.stage as ReminderStage] - STAGE_RANK[b.stage as ReminderStage] ||
        Math.max(...b.stageInvoices.map((i) => i.daysOverdue)) - Math.max(...a.stageInvoices.map((i) => i.daysOverdue)) ||
        a.name.localeCompare(b.name, 'vi') ||
        a.partyId.localeCompare(b.partyId),
    );
    const shown = filtered.slice(0, PAYMENT_REMINDER_CUSTOMERS_MAX);
    const { baseCurrency: currency, localizationPack } = await orgLocale(ctx);
    const isGlobal = isGlobalPack({ localizationPack });
    const book = currency.trim().toUpperCase();
    const shownIds = shown.map((c) => c.partyId);
    const [last, zalo, recurringTemplates, collectionSnippets] = await Promise.all([
      lastReminders(ctx, entity, shownIds),
      isGlobal ? Promise.resolve(noZalo()) : zaloAvailability(ctx, shownIds),
      loadRecurringTemplatesByParty(ctx, entity, shownIds),
      loadReadyCollectionSnippetsByParty(ctx, entity, shown, localizationPack, currency),
    ]);
    const customerSummaries = shown.map((c) =>
      summary(c, c.stage as ReminderStage, c.stageInvoices, currency, last.get(c.partyId), zalo, localizationPack, {
        preDueDays: orgSetting.preDueDays,
        recurringTemplate: recurringTemplates.get(c.partyId) ?? null,
        collectionSnippet: collectionSnippets.get(c.partyId) ?? null,
      }),
    );
    const cadenceSummary = summarizeCadenceBuckets(
      customerSummaries.map((c) => ({
        partyId: c.partyId,
        daysOverdue: c.daysOverdue,
        total: c.total,
        hasRecurringTemplate: c.recurringTemplate !== null && c.recurringTemplate !== undefined,
        hasReadyCollectionSnippet: c.collectionSnippet !== null && c.collectionSnippet !== undefined,
      })),
      orgSetting.preDueDays,
    );
    return zPaymentReminderList.parse({
      currency,
      customers: customerSummaries,
      more: filtered.length > shown.length,
      termsDays: orgSetting.termsDays,
      preDueDays: orgSetting.preDueDays,
      enablePreDue: orgSetting.enablePreDue,
      enableDueDay: orgSetting.enableDueDay,
      defaultChannel: isGlobal ? 'email' : orgSetting.defaultChannel,
      stageCounts,
      cadenceSummary,
      paused: paused
        .sort((a, b) => (a.pausedUntil ?? '').localeCompare(b.pausedUntil ?? '') || a.name.localeCompare(b.name, 'vi') || a.partyId.localeCompare(b.partyId))
        .slice(0, PAYMENT_REMINDER_CUSTOMERS_MAX)
        .map((c) => ({
          partyId: c.partyId,
          name: c.name,
          pausedUntil: c.pausedUntil as string,
          ownTermsDays: c.ownTermsDays,
          invoiceCount: c.stageInvoices.length,
          total: totalOf(c.stageInvoices),
          foreignTotals: foreignTotalsOf(c.stageInvoices, book),
          hasForeignCurrency: c.stageInvoices.some((i) => i.currency.trim().toUpperCase() !== book),
          allForeignAmounts: allForeignAmountsOf(c.stageInvoices, book),
        })),
    });
  },
});

// The VietQR payload for a transfer of `total` to a recorded account with the reminder's memo (#6709), or null. It needs the account's bank (recorded in Settings) and a verified NAPAS BIN for that bank
// (`VN_BANK_BINS`, sourced 2026-12-06; a bank without one, named with the reason in banks.ts, gets no QR and the mail still prints the account and the note); only a Vietnam-pack VND total with no foreign amount in it is ever
// asked for. `lookup` is the BIN source (a test passes its own).
export function reminderQr(
  option: { bankCode: string | null; number: string },
  total: string,
  memo: string,
  inVnd: boolean,
  lookup?: (code: string) => { napasBin?: string | undefined } | undefined,
  localizationPack: 'vn' | 'global' = 'vn',
): string | null {
  if (!inVnd || isGlobalPack({ localizationPack }) || option.bankCode === null) return null;
  return vietQrForBank(option.bankCode, { accountNumber: option.number, amount: total, memo }, lookup);
}

// The org's bank accounts with a number recorded in the entity, oldest record first, as the mail would name them. `bankCode` is the bank the owner recorded for the number (#6709), null for none.
async function payToOptions(ctx: QueryContext, entity: string, date: string): Promise<Array<{ id: string; bank: string; number: string; holder: string; bankCode: string | null }>> {
  const rows = await ctx.trx
    .selectFrom('ludy_finance.bank_account_number')
    .select(['id', 'bank_account', 'account_number', 'bank_code'])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', entity)
    .orderBy('created_at')
    .orderBy('id')
    .execute();
  if (rows.length === 0) return [];
  const holder = await ctx.trx.selectFrom('ludy_kernel.legal_entity').select('name').where('org_id', '=', ctx.orgId).where('id', '=', entity).executeTakeFirst();
  const accounts = await chartAccounts(ctx, [...new Set(rows.map((r) => r.bank_account))], { legalEntityId: entity, date });
  return rows.map((r) => ({ id: r.id, bank: accounts.get(r.bank_account)?.name ?? r.bank_account, number: r.account_number, holder: holder?.name ?? '', bankCode: r.bank_code }));
}

export async function orgName(ctx: QueryContext, entity: string): Promise<string> {
  // The seller named in the mail is the legal entity whose books the invoices are in.
  const row = await ctx.trx.selectFrom('ludy_kernel.legal_entity').select('name').where('org_id', '=', ctx.orgId).where('id', '=', entity).executeTakeFirst();
  if (row) return oneLine(row.name);
  const tenant = await ctx.trx.selectFrom('ludy_kernel.tenant').select('name').where('org_id', '=', ctx.orgId).executeTakeFirstOrThrow();
  return oneLine(tenant.name);
}

// One plain address: no space, comma, semicolon or angle bracket, so a party's email can never name a second recipient.
export const PLAIN_ADDRESS = /^[^\s,;<>@"()[\]\\]+@[^\s,;<>@"()[\]\\]+\.[^\s,;<>@"()[\]\\]+$/;

// A digest of the very invoices of a draft (their ids, sorted): the draft carries it, the send recomputes it, so a customer with any number of invoices is held to the
// set the person reviewed without sending the ids back.
export function invoiceKey(invoices: readonly OpenInvoice[]): string {
  return sha256Hex(
    invoices
      .map((i) => `${i.id}:${i.dueDate}:${i.amountDue}:${i.currency.trim().toUpperCase()}:${i.foreignAmountDue ?? ''}`)
      .sort()
      .join(','),
  );
}

export const customerPaused = () => new DomainError('CUSTOMER_PAUSED', 409, 'Đang tạm dừng nhắc khách hàng này; bỏ tạm dừng rồi gửi lại');
export const nothingOverdue = () => new DomainError('NOTHING_OVERDUE', 409, 'Khách hàng này không còn hóa đơn nào quá hạn');

export const paymentReminderDraft = defineQuery({
  name: 'finance.payment_reminder.draft',
  input: z.object({ partyId: zId, legalEntityId: zId.optional(), stage: zReminderStage.optional() }),
  access: ALL,
  handler: async (ctx, input): Promise<PaymentReminderDraft> => {
    const entity = await resolveLegalEntity(ctx, input.legalEntityId);
    const today = await databaseToday(ctx.trx);
    const accountPrefix = await receivableAccountPrefix(ctx, entity, today);
    const [customer] = await loadCustomers(ctx, entity, today, input.partyId, { accountPrefix });
    const orgSetting = await readCollectionSetting(ctx);
    const stage: ReminderStage | null = input.stage ?? customer?.stage ?? null;
    const stageInvoices = customer && stage ? invoicesForStage(customer.receivable, stage, orgSetting.preDueDays) : [];
    if (!customer || !stage || stageInvoices.length === 0) throw nothingOverdue();
    if (customer.paused) throw customerPaused();
    const locale = await orgLocale(ctx);
    const isGlobal = isGlobalPack({ localizationPack: locale.localizationPack });
    const [org, lastMap, zalo, payToList, recurringTemplates, collectionSnippets] = await Promise.all([
      orgName(ctx, entity),
      lastReminders(ctx, entity, [customer.partyId]),
      isGlobal ? Promise.resolve(noZalo()) : zaloAvailability(ctx, [customer.partyId]),
      payToOptions(ctx, entity, today),
      loadRecurringTemplatesByParty(ctx, entity, [customer.partyId]),
      loadReadyCollectionSnippetsByParty(ctx, entity, [{ partyId: customer.partyId, stageInvoices }], locale.localizationPack, locale.baseCurrency),
    ]);
    const currency = locale.baseCurrency;
    const row = summary(customer, stage, stageInvoices, currency, lastMap.get(customer.partyId), zalo, locale.localizationPack, {
      preDueDays: orgSetting.preDueDays,
      recurringTemplate: recurringTemplates.get(customer.partyId) ?? null,
      collectionSnippet: collectionSnippets.get(customer.partyId) ?? null,
    });
    // The transfer note of the mail that would go out today, and the QR of each recorded account that can have one (#6709).
    const memo = reminderMemo({ orgId: ctx.orgId, legalEntityId: entity, partyId: customer.partyId, level: row.level, day: today });
    const inVnd = !isGlobal && currency.trim().toUpperCase() === 'VND' && !row.hasForeignCurrency;
    const customerName = oneLine(customer.name);
    const greetingCustomer = isSafeReminderDisplayName(customerName) ? customerName : '';
    return zPaymentReminderDraft.parse({
      partyId: customer.partyId,
      name: customer.name,
      email: customer.email,
      currency,
      org,
      termsDays: customer.termsDays,
      orgTermsDays: orgSetting.termsDays,
      ownTermsDays: customer.ownTermsDays,
      invoiceKey: invoiceKey(stageInvoices),
      level: row.level,
      stage,
      noticeLevel: row.noticeLevel ?? null,
      defaultChannel: isGlobal ? 'email' : orgSetting.defaultChannel,
      zaloAvailable: row.zaloAvailable ?? false,
      zaloUnavailableReason: row.zaloUnavailableReason ?? null,
      cadenceStage: row.cadenceStage ?? null,
      recurringTemplate: row.recurringTemplate ?? null,
      collectionSnippet: row.collectionSnippet ?? null,
      lang: row.lang,
      invoices: stageInvoices.map((i) => {
        const transferTag = buildInvoiceTransferTag(i.series, i.number);
        const wireTag = buildInvoiceWireTag(i.series, i.number);
        return {
          id: i.id,
          series: i.series,
          number: i.number,
          date: i.date,
          dueDate: i.dueDate,
          daysOverdue: i.daysOverdue,
          amountDue: i.amountDue,
          currency: i.currency.trim().toUpperCase(),
          foreignTotal: i.foreignTotal,
          foreignAmountDue: i.foreignAmountDue,
          ...(i.opening ? { opening: true } : {}),
          ...(transferTag ? { transferTag } : {}),
          ...(wireTag ? { wireTag } : {}),
        };
      }),
      total: row.total,
      foreignTotals: row.foreignTotals,
      hasForeignCurrency: row.hasForeignCurrency,
      allForeignAmounts: row.allForeignAmounts,
      other: row.other,
      lastReminder: row.lastReminder,
      words: templateWords({ stage, level: row.noticeLevel ?? null, lang: row.lang, customer: greetingCustomer, org }),
      payTo: payToList.map(({ bankCode, ...option }) => ({
        ...option,
        qr: reminderQr({ bankCode, number: option.number }, row.total, memo, inVnd, undefined, locale.localizationPack),
      })),
      memo,
    });
  },
});

async function sendPaymentReminderCore(
  ctx: CommandContext,
  input: z.infer<typeof zPaymentReminderSend>,
): Promise<PaymentReminderSent> {
  const entity = await resolveLegalEntity(ctx, input.legalEntityId);
  const channel: ReminderChannel = input.channel ?? 'email';
  const { baseCurrency: currency, localizationPack } = await orgLocale(ctx);
  const isGlobal = isGlobalPack({ localizationPack });
  if (channel === 'zalo_oa' && isGlobal) {
    throw new DomainError(
      'ZALO_OA_VN_ONLY',
      422,
      'Zalo OA payment reminders are only available for Vietnam organizations; send by email instead',
    );
  }
  const askedId = input.partyId.toLowerCase();
  const peek = await ctx.trx
    .selectFrom('ludy_kernel.party')
    .select(sql<string>`coalesce(duplicate_of, id)`.as('kept'))
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', askedId)
    .executeTakeFirst();
  let keptGuess = peek?.kept ?? askedId;
  let lockPartyId: string | undefined;
  // Lock [askedId, keptGuess] FOR SHARE in ascending id order (matching kernel.party.mark_duplicate and
  // kernel.party.unmark_duplicate), rolling back to a savepoint if duplicate_of moved between peek and lock so
  // any held row locks drop before retrying in strict id order.
  for (let attempt = 0; attempt < 4; attempt++) {
    await sql`SAVEPOINT payment_reminder_party_lock`.execute(ctx.trx);
    const ids = keptGuess === askedId ? [askedId] : [askedId, keptGuess];
    const locked = await ctx.trx
      .selectFrom('ludy_kernel.party')
      .select(['id', 'duplicate_of'])
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', ids)
      .orderBy('id')
      .forShare()
      .execute();
    const askedRow = locked.find((r) => r.id === askedId);
    const resolved = askedRow ? (askedRow.duplicate_of ?? askedRow.id) : askedId;
    if (!askedRow || resolved === keptGuess) {
      await sql`RELEASE SAVEPOINT payment_reminder_party_lock`.execute(ctx.trx);
      lockPartyId = resolved;
      break;
    }
    await sql`ROLLBACK TO SAVEPOINT payment_reminder_party_lock`.execute(ctx.trx);
    await sql`RELEASE SAVEPOINT payment_reminder_party_lock`.execute(ctx.trx);
    keptGuess = resolved;
  }
  if (lockPartyId === undefined) {
    throw new DomainError('PARTY_CHANGING', 409, 'Đối tác này đang được gộp hoặc tách; hãy thử lại');
  }
  // One reminder per customer per entity at a time: a double click waits here and then meets the first one's send.
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`finance.payment_reminder:${ctx.orgId}:${entity}:${lockPartyId}`}, 0))`.execute(ctx.trx);
  const today = await databaseToday(ctx.trx);
  const accountPrefix = await receivableAccountPrefix(ctx, entity, today);
  const [customer] = await loadCustomers(ctx, entity, today, lockPartyId, { accountPrefix });
  const orgSetting = await readCollectionSetting(ctx);
  const stage: ReminderStage = input.stage ?? customer?.stage ?? 'overdue';
  const stageInvoices = customer ? invoicesForStage(customer.receivable, stage, orgSetting.preDueDays) : [];
  if (!customer || stageInvoices.length === 0) throw nothingOverdue();
  if (customer.paused) throw customerPaused();
  const trueNoticeLevel: NoticeLevel | null = stage === 'overdue' ? (noticeLevel(stageInvoices) as NoticeLevel) : null;
  const level: NoticeLevel = trueNoticeLevel ?? 1;
  const total = totalOf(stageInvoices);
  // What the person reviewed: the stage, notice level, total and exact invoices (a payment on one and a due date reached on another can leave the total as it was).
  if (
    (input.stage !== undefined && customer.stage !== input.stage) ||
    level !== input.level ||
    total !== input.total ||
    input.invoiceKey !== invoiceKey(stageInvoices)
  ) {
    throw new DomainError('STALE_REMINDER', 409, 'Sổ sách đã thay đổi từ lúc bạn mở bản nháp (có khoản vừa được thanh toán hoặc đã sang mức nhắc khác); hãy mở lại bản nháp để xem số liệu mới');
  }
  const email = customer.email?.trim() ?? '';
  if (channel === 'email' && input.expectedRecipientEmail !== undefined) {
    const expectedEmail = input.expectedRecipientEmail.trim().toLowerCase();
    if (!email || email.toLowerCase() !== expectedEmail) {
      throw new DomainError(
        'REMINDER_RECIPIENT_CHANGED',
        409,
        'Địa chỉ email của khách hàng đã thay đổi kể từ lúc tạo đề xuất; hãy tạo lại đề xuất mới trước khi duyệt gửi',
      );
    }
  }
  if (channel === 'email' && !PLAIN_ADDRESS.test(email)) {
    throw new DomainError('CUSTOMER_EMAIL_REQUIRED', 409, 'Khách hàng này chưa có email; hãy nhập email trong hồ sơ khách hàng rồi gửi lại');
  }
  if (channel === 'zalo_oa') {
    const zalo = await zaloAvailability(ctx, [customer.partyId]);
    if (!zalo.orgConnected) {
      throw new DomainError('ZALO_OA_NOT_CONNECTED', 409, 'Tổ chức chưa kết nối Zalo OA; hãy kết nối Zalo OA hoặc chuyển sang gửi qua email');
    }
    if (!zalo.byParty.has(customer.partyId)) {
      throw new DomainError('CUSTOMER_ZALO_REQUIRED', 409, 'Khách hàng này chưa liên kết tài khoản Zalo OA; hãy gửi qua email');
    }
  }
  const lang = reminderLang(stageInvoices, localizationPack);
  const org = await orgName(ctx, entity);
  const customerName = oneLine(customer.name);
  const trustedGreetingCustomer = isSafeReminderDisplayName(customerName) ? [customerName] : [];
  const defaultWords = templateWords({ stage, level: trueNoticeLevel, lang, customer: trustedGreetingCustomer[0] ?? '', org });
  const subjectLine = oneLine(input.subject, PAYMENT_REMINDER_SUBJECT_MAX);
  const greetingLine = oneLine(input.greeting, PAYMENT_REMINDER_TEXT_MAX);
  const leadText = paragraph(input.lead);
  const closingText = paragraph(input.closing);
  // Deterministic anti-BEC guard (#2491, #7985, #8256): enforce no digits, bank account numbers, number words,
  // currencies, links, or stealth controls unconditionally on every outbound reminder text field regardless of `aiLead` / `aiClosing`.
  // Email subject allows untouched server-generated template subject (handling long org names truncated in subject); Zalo OA
  // ignores `subject` completely so a hidden edited email subject never blocks a Zalo send. Greeting is ALWAYS checked
  // unconditionally, trusting at most one occurrence of a verified safe customer name (never trusting member-editable party.name
  // containing account numbers or links). AI-flagged fields also keep their tighter length cap.
  const subjectInvalid =
    channel === 'email' &&
    (subjectLine === '' ||
      (input.subject.trim() !== defaultWords.subject && reminderTextProblem(input.subject, org) !== null));
  const greetingInvalid =
    greetingLine === '' ||
    reminderTextProblem(input.greeting, org, trustedGreetingCustomer) !== null;
  const leadInvalid =
    leadText === '' ||
    reminderTextProblem(input.lead, org) !== null ||
    (input.aiLead === true && checkReminderField('lead', org, input.lead, channel).kind === 'none');
  const closingInvalid =
    closingText === '' ||
    reminderTextProblem(input.closing, org) !== null ||
    (input.aiClosing === true && checkReminderField('closing', org, input.closing, channel).kind === 'none');
  const invalidFields: Array<'subject' | 'greeting' | 'lead' | 'closing'> = [];
  if (subjectInvalid) invalidFields.push('subject');
  if (greetingInvalid) invalidFields.push('greeting');
  if (leadInvalid) invalidFields.push('lead');
  if (closingInvalid) invalidFields.push('closing');
  if (invalidFields.length > 0) {
    throw new DomainError(
      'REMINDER_AI_TEXT_INVALID',
      422,
      'Nội dung thư nhắc không hợp lệ (không được chứa chữ số, số tài khoản, số tiền, đường dẫn hoặc quá giới hạn); hãy kiểm tra hoặc dùng lời mẫu',
      { fields: invalidFields },
    );
  }
  const source = paymentReminderStageSource(stage, trueNoticeLevel, entity);
  const legacySource = `${PAYMENT_REMINDER_SOURCE}${level}`;
  const partyScope = await partyGroupIds(ctx, [customer.partyId]);
  const since = new Date(ctx.now.getTime() - REMINDER_REPEAT_DAYS * DAY_MS);
  const recentLog = await ctx.trx
    .selectFrom('ludy_finance.payment_reminder_log as r')
    .select('r.created_at')
    .where('r.org_id', '=', ctx.orgId)
    .where('r.legal_entity_id', '=', entity)
    .where(sql<boolean>`r.party_id = ANY(${sql.val(partyScope)}::uuid[])`)
    .where('r.stage', '=', stage)
    .where('r.channel', '=', channel)
    .where(
      trueNoticeLevel === null
        ? sql<boolean>`r.notice_level is null`
        : sql<boolean>`r.notice_level = ${trueNoticeLevel}`,
    )
    .where('r.status', 'in', ['queued', 'sent'])
    .where('r.created_at', '>', since)
    .limit(1)
    .executeTakeFirst();
  const recentMail =
    !recentLog && channel === 'email' && stage === 'overdue'
      ? await ctx.trx
          .selectFrom('ludy_kernel.mail_message as m')
          .select('m.created_at')
          .where('m.org_id', '=', ctx.orgId)
          .where(sql<boolean>`m.source_id = ANY(${sql.val(partyScope)}::uuid[])`)
          .where('m.status', 'in', [...REMINDED_STATES])
          .where((eb) =>
            eb.or([
              eb('m.source', '=', source),
              eb.and([eb('m.source', '=', legacySource), legacyEntityMatch(entity)]),
            ]),
          )
          .where('m.created_at', '>', since)
          .limit(1)
          .executeTakeFirst()
      : undefined;
  const recent = recentLog ?? recentMail;
  if (recent && input.confirm !== true) {
    throw new DomainError('ALREADY_REMINDED', 409, `Khách hàng này đã được nhắc ở mức này trong ${REMINDER_REPEAT_DAYS} ngày qua; gửi lại cần xác nhận`, {
      audit: { level, stage, channel },
    });
  }
  let payTo: PaymentReminderMail['payTo'] = null;
  // The transfer note goes with an account only: the mail names the account and the note together (#6709).
  let memoCode: string | undefined;
  let chosenOption: { bankCode: string | null; number: string } | undefined;
  if (input.payToId) {
    const payToId = input.payToId.toLowerCase();
    const chosen = (await payToOptions(ctx, entity, today)).find((o) => o.id === payToId);
    if (!chosen) throw new DomainError('PAY_TO_NOT_FOUND', 422, 'Tài khoản nhận tiền đã chọn không còn; hãy chọn lại');
    payTo = { bank: chosen.bank, number: chosen.number, holder: chosen.holder };
    chosenOption = { bankCode: chosen.bankCode, number: chosen.number };
    memoCode = reminderMemo({ orgId: ctx.orgId, legalEntityId: entity, partyId: customer.partyId, level, day: today });
  }
  const book = currency.trim().toUpperCase();
  const sentBy = ctx.actor.type === 'user' ? ctx.actor.userId : null;

  if (channel === 'zalo_oa') {
    const inserted = await ctx.trx
      .insertInto('ludy_finance.payment_reminder_log')
      .values({
        org_id: ctx.orgId,
        legal_entity_id: entity,
        party_id: customer.partyId,
        channel: 'zalo_oa',
        stage,
        notice_level: trueNoticeLevel,
        invoice_count: stageInvoices.length,
        total,
        currency: book,
        memo: memoCode ?? null,
        mail_message_id: null,
        external_message_id: null,
        status: 'queued',
        sent_by: sentBy,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await ctx.activity(
      'kernel.mail_message',
      inserted.id,
      'payment_reminder.sent',
      `Gửi tin nhắn Zalo OA nhắc thu nợ (${stage}) cho khách hàng, ${stageInvoices.length} hóa đơn`,
      { legalEntityId: entity },
    );
    ctx.audit({
      party_id: customer.partyId,
      stage,
      level: trueNoticeLevel,
      channel: 'zalo_oa',
      invoices: stageInvoices.length,
      owed: total,
      message_id: inserted.id,
      status: 'queued',
      repeated: recent !== undefined,
      legal_entity_id: entity,
    });
    return { messageId: inserted.id, logId: inserted.id, status: 'queued', level, stage, channel: 'zalo_oa' };
  }

  const foreignTotals = foreignTotalsOf(stageInvoices, book);
  const allForeignAmounts = allForeignAmountsOf(stageInvoices, book);
  // The VietQR text, stored with the mail so the worker only draws it (the image is made at render, no third party sees the account or the amount): it needs a Vietnam localization pack, a chosen account with a recorded bank
  // that has a verified BIN, a book currency of VND and no foreign amount among the invoices. Otherwise the mail goes without a code, as before.
  const qr =
    !isGlobal && chosenOption && memoCode !== undefined && book === 'VND' && !stageInvoices.some((i) => i.currency.trim().toUpperCase() !== book)
      ? reminderQr(chosenOption, total, memoCode, true, undefined, localizationPack)
      : null;
  const shown = stageInvoices.slice(0, PAYMENT_REMINDER_INVOICES_MAX);
  const payload: PaymentReminderMail = {
    legalEntityId: entity,
    lang,
    stage,
    level: trueNoticeLevel,
    org,
    greeting: greetingLine,
    lead: leadText,
    closing: closingText,
    invoices: shown.map((i) => {
      const invCurrency = i.currency.trim().toUpperCase();
      return {
        series: oneLine(i.series, 50),
        number: oneLine(i.number, 50),
        date: i.date,
        dueDate: i.dueDate,
        daysOverdue: i.daysOverdue,
        amountDue: i.amountDue,
        currency,
        ...(i.opening ? { opening: true } : {}),
        ...(invCurrency !== book ? { invoiceCurrency: invCurrency, foreignTotal: i.foreignTotal, foreignAmountDue: i.foreignAmountDue } : {}),
      };
    }),
    count: stageInvoices.length,
    total,
    currency,
    ...(foreignTotals.length > 0 ? { foreignTotals } : {}),
    allForeignAmounts,
    payTo,
    ...(memoCode === undefined ? {} : { memo: memoCode }),
    ...(qr === null ? {} : { qr }),
  };
  // The worker validates this at render; a mail it would refuse is refused here, before anything is queued or audited as sent.
  if (!zPaymentReminderMail.safeParse(payload).success) {
    throw new DomainError('REMINDER_INVALID', 422, 'Không soạn được thư từ số liệu hiện có (số hóa đơn hoặc ngày quá dài hoặc không hợp lệ); hãy kiểm tra các hóa đơn của khách hàng này');
  }
  const mail = await createMailMessage(ctx, {
    stream: 'transactional',
    source,
    sourceId: customer.partyId,
    templateKey: PAYMENT_REMINDER_TEMPLATE,
    to: email,
    subject: subjectLine,
    payload,
    status: 'queued',
  });
  const status = mail.status === 'suppressed' ? 'suppressed' : 'queued';
  const logRow = await ctx.trx
    .insertInto('ludy_finance.payment_reminder_log')
    .values({
      org_id: ctx.orgId,
      legal_entity_id: entity,
      party_id: customer.partyId,
      channel: 'email',
      stage,
      notice_level: trueNoticeLevel,
      invoice_count: stageInvoices.length,
      total,
      currency: book,
      memo: memoCode ?? null,
      mail_message_id: mail.id,
      external_message_id: null,
      status,
      sent_by: sentBy,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  await ctx.activity(
    'kernel.mail_message',
    mail.id,
    'payment_reminder.sent',
    status === 'suppressed'
      ? 'Không gửi được thư nhắc thu nợ: địa chỉ email của khách hàng đang bị chặn'
      : stage === 'overdue'
        ? `Gửi thư nhắc thu nợ mức ${level} cho khách hàng, ${stageInvoices.length} hóa đơn quá hạn`
        : `Gửi thư nhắc thu nợ (${stage}) cho khách hàng, ${stageInvoices.length} hóa đơn`,
    { legalEntityId: entity },
  );
  ctx.audit({
    party_id: customer.partyId,
    stage,
    level,
    channel: 'email',
    invoices: stageInvoices.length,
    owed: total,
    message_id: mail.id,
    log_id: logRow.id,
    status,
    repeated: recent !== undefined,
    legal_entity_id: entity,
  });
  return { messageId: mail.id, logId: logRow.id, status, level, stage, channel: 'email' };
}

export const paymentReminderSend = defineCommand({
  name: 'finance.payment_reminder.send',
  input: zPaymentReminderSend,
  // It queues a mail or Zalo OA reminder to a customer: a send, an effect outside Ludy (R2), always from a person's click.
  risk: 'R2',
  sideEffect: 'external',
  access: EDITORS,
  handler: async (ctx, input): Promise<PaymentReminderSent> => sendPaymentReminderCore(ctx, input),
});

const zPaymentReminderSendApprovedPayload = zPaymentReminderSend.extend({
  legalEntityId: zId,
  expectedRecipientEmail: z.string().trim().toLowerCase().pipe(z.email().max(320)),
});

// Proposal-only twin for sending a payment reminder queued by Ludy Flows (#13534, Refs #13365).
// Batch-eligible in Approval Inbox; anti-BEC wording checks and live overdue freshness run inside sendPaymentReminderCore.
// Restricted to email until an outbox-driven Zalo OA reminder worker delivers approved Zalo OA proposals.
export const paymentReminderSendApproved = defineCommand({
  name: 'finance.payment_reminder.send_approved',
  input: zApprovedCall(zPaymentReminderSendApprovedPayload),
  risk: 'R2',
  sideEffect: 'external',
  access: 'proposal',
  proposalKind: 'finance.payment_reminder_send',
  handler: async (ctx, input): Promise<PaymentReminderSent> => {
    if (ctx.actor.type !== 'user' || ctx.actor.mcp || !ctx.proposalId) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ chạy được qua đề xuất đã được người có thẩm quyền duyệt');
    }
    if (input.payload.channel === 'zalo_oa') {
      throw new DomainError(
        'CHANNEL_NOT_SUPPORTED',
        422,
        'Đề xuất nhắc nợ qua Ludy Flows hiện chỉ hỗ trợ kênh email',
      );
    }
    return sendPaymentReminderCore(ctx, { ...input.payload, channel: 'email' });
  },
});

// System-only helper invoked by Ludy Flows proposal preparer to build a live-recalculated zPaymentReminderSend payload
// for an overdue customer, validating any AI-supplied wording against anti-BEC guards and falling back to template words.
export const flowPreparePaymentReminder = defineCommand({
  name: 'finance.flow.prepare_payment_reminder',
  input: z.strictObject({
    partyId: zId,
    legalEntityId: zId.optional(),
    stage: zReminderStage.optional(),
    channel: zReminderChannel.optional(),
    subject: z.string().max(PAYMENT_REMINDER_SUBJECT_MAX).optional(),
    greeting: z.string().max(PAYMENT_REMINDER_TEXT_MAX).optional(),
    lead: z.string().max(PAYMENT_REMINDER_TEXT_MAX).optional(),
    closing: z.string().max(PAYMENT_REMINDER_TEXT_MAX).optional(),
    payToId: zId.nullable().optional(),
    expectedRecipientEmail: z.string().trim().toLowerCase().pipe(z.email().max(320)).optional(),
    aiLead: z.boolean().optional(),
    aiClosing: z.boolean().optional(),
  }),
  risk: 'R0',
  sideEffect: 'none',
  access: 'system',
  handler: async (ctx, input): Promise<z.infer<typeof zPaymentReminderSendApprovedPayload>> => {
    if (input.channel === 'zalo_oa') {
      throw new DomainError(
        'CHANNEL_NOT_SUPPORTED',
        422,
        'Đề xuất nhắc nợ qua Ludy Flows hiện chỉ hỗ trợ kênh email',
      );
    }
    const entity = await resolveLegalEntity(ctx, input.legalEntityId);
    const today = await databaseToday(ctx.trx);
    const accountPrefix = await receivableAccountPrefix(ctx, entity, today);
    const [customer] = await loadCustomers(ctx, entity, today, input.partyId.toLowerCase(), { accountPrefix });
    const orgSetting = await readCollectionSetting(ctx);
    const stage: ReminderStage = input.stage ?? customer?.stage ?? 'overdue';
    const stageInvoices = customer ? invoicesForStage(customer.receivable, stage, orgSetting.preDueDays) : [];
    if (!customer || stageInvoices.length === 0) throw nothingOverdue();
    if (customer.paused) throw customerPaused();
    const parsedRecipientEmail = z
      .string()
      .trim()
      .toLowerCase()
      .pipe(z.email().max(320))
      .safeParse(customer.email ?? '');
    if (!parsedRecipientEmail.success || !PLAIN_ADDRESS.test(parsedRecipientEmail.data)) {
      throw new DomainError(
        'CUSTOMER_EMAIL_REQUIRED',
        409,
        'Khách hàng này chưa có email; hãy nhập email trong hồ sơ khách hàng rồi gửi lại',
      );
    }
    const expectedRecipientEmail = parsedRecipientEmail.data;
    if (
      input.expectedRecipientEmail !== undefined &&
      input.expectedRecipientEmail !== expectedRecipientEmail
    ) {
      throw new DomainError(
        'REMINDER_RECIPIENT_CHANGED',
        409,
        'Địa chỉ email của khách hàng đã thay đổi kể từ lúc tạo đề xuất; hãy tạo lại đề xuất mới trước khi duyệt gửi',
      );
    }

    const locale = await orgLocale(ctx);
    // Proposal-approved reminders execute asynchronously via the outbox mail worker; keep channel on email.
    const channel: ReminderChannel = 'email';
    const trueNoticeLevel: NoticeLevel | null = stage === 'overdue' ? (noticeLevel(stageInvoices) as NoticeLevel) : null;
    const level: NoticeLevel = trueNoticeLevel ?? 1;
    const total = totalOf(stageInvoices);
    const key = invoiceKey(stageInvoices);
    const lang = reminderLang(stageInvoices, locale.localizationPack);
    const org = await orgName(ctx, entity);
    const customerName = oneLine(customer.name);
    const trustedGreetingCustomer = isSafeReminderDisplayName(customerName) ? [customerName] : [];
    const defaultWords = templateWords({ stage, level: trueNoticeLevel, lang, customer: trustedGreetingCustomer[0] ?? '', org });

    const candidateSubject = input.subject ? oneLine(input.subject, PAYMENT_REMINDER_SUBJECT_MAX) : '';
    const subject =
      candidateSubject !== '' && reminderTextProblem(candidateSubject, org) === null
        ? candidateSubject
        : defaultWords.subject;

    const candidateGreeting = input.greeting ? oneLine(input.greeting, PAYMENT_REMINDER_TEXT_MAX) : '';
    const greeting =
      candidateGreeting !== '' && reminderTextProblem(candidateGreeting, org, trustedGreetingCustomer) === null
        ? candidateGreeting
        : defaultWords.greeting;

    const candidateLead = input.lead ? paragraph(input.lead) : '';
    const leadOk =
      candidateLead !== '' &&
      reminderTextProblem(candidateLead, org) === null &&
      (input.aiLead !== true || checkReminderField('lead', org, candidateLead, channel).kind !== 'none');
    const lead = leadOk ? candidateLead : defaultWords.lead;

    const candidateClosing = input.closing ? paragraph(input.closing) : '';
    const closingOk =
      candidateClosing !== '' &&
      reminderTextProblem(candidateClosing, org) === null &&
      (input.aiClosing !== true || checkReminderField('closing', org, candidateClosing, channel).kind !== 'none');
    const closing = closingOk ? candidateClosing : defaultWords.closing;

    const payToList = await payToOptions(ctx, entity, today);
    const payToId =
      input.payToId !== undefined
        ? input.payToId
        : (payToList[0]?.id ?? null);

    return {
      partyId: customer.partyId,
      legalEntityId: entity,
      level,
      total,
      invoiceKey: key,
      subject,
      greeting,
      lead,
      closing,
      payToId,
      stage,
      channel,
      expectedRecipientEmail,
      ...(input.aiLead && leadOk ? { aiLead: true } : {}),
      ...(input.aiClosing && closingOk ? { aiClosing: true } : {}),
    };
  },
});

// System-only helper: resolves the Zalo OA connectionId and recipient external_user_id for a customer so apps/kernel can deliver outside any transaction.
export const paymentReminderZaloTarget = defineQuery({
  name: 'finance.payment_reminder.zalo_target',
  input: z.object({ partyId: zId }),
  access: 'system',
  handler: async (ctx, input): Promise<{ connectionId: string; recipientId: string } | null> => {
    if (isGlobalPack(await orgLocale(ctx))) return null;
    const askedId = input.partyId.toLowerCase();
    const row = await ctx.trx
      .selectFrom('ludy_kernel.party')
      .select(sql<string>`coalesce(duplicate_of, id)`.as('kept'))
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', askedId)
      .executeTakeFirst();
    const keptId = row?.kept ?? askedId;
    const zalo = await zaloAvailability(ctx, [keptId]);
    const recipientId = zalo.byParty.get(keptId);
    if (!zalo.orgConnected || !zalo.connectionId || !recipientId) return null;
    return { connectionId: zalo.connectionId, recipientId };
  },
});

// System-only helper: records the Zalo OA delivery outcome (sent or failed) on ludy_finance.payment_reminder_log.
export const paymentReminderZaloSettle = defineCommand({
  name: 'finance.payment_reminder.zalo_settle',
  input: z.object({
    logId: zId,
    status: z.enum(['sent', 'failed']),
    externalMessageId: z.string().max(200).nullable().optional(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'finance.payment_reminder_log', id: input.logId.toLowerCase() }),
  handler: async (ctx, input): Promise<{ logId: string; status: 'sent' | 'failed'; externalMessageId: string | null }> => {
    const logId = input.logId.toLowerCase();
    const externalMessageId = input.externalMessageId ?? null;
    const updated = await ctx.trx
      .updateTable('ludy_finance.payment_reminder_log')
      .set({ status: input.status, external_message_id: externalMessageId })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', logId)
      .where('channel', '=', 'zalo_oa')
      .where('status', '=', 'queued')
      .returning(['id', 'status', 'external_message_id'])
      .executeTakeFirst();
    if (!updated) {
      throw new DomainError('REMINDER_LOG_NOT_FOUND', 404, 'Không tìm thấy nhật ký nhắc thu nợ này');
    }
    ctx.audit({ log_id: logId, status: input.status });
    return { logId: updated.id, status: input.status, externalMessageId: updated.external_message_id };
  },
});

// The Monday of the week `today` (a YYYY-MM-DD date in Vietnam) falls in, and how many customers of the entity that are overdue and not paused were sent no reminder
// since then: what the weekly "Hôm nay cần bạn" item counts (#2488, slice 3). Nothing is drafted or sent by counting.
export async function remindersToSendThisWeek(ctx: QueryContext, entity: string, today: string): Promise<{ monday: string; count: number }> {
  const day = new Date(`${today}T00:00:00Z`).getUTCDay();
  const monday = addDays(today, -((day + 6) % 7));
  const since = new Date(`${monday}T00:00:00+07:00`).toISOString();
  // Only customers a reminder can reach (an email that sends), and a mail the customer's blocked address refused counts as dealt with this week, so the item can clear.
  const accountPrefix = await receivableAccountPrefix(ctx, entity, today);
  const due = (await loadCustomers(ctx, entity, today, undefined, { accountPrefix })).filter((c) => c.overdue.length > 0 && !c.paused && PLAIN_ADDRESS.test(c.email?.trim() ?? ''));
  const last = await lastReminders(ctx, entity, due.map((c) => c.partyId), [...REMINDED_STATES, 'suppressed']);
  return { monday, count: due.filter((c) => (last.get(c.partyId)?.at ?? '') < since).length };
}

export const paymentReminderVietQr = defineQuery({
  name: 'finance.payment_reminder.vietqr',
  input: zPaymentReminderVietQrInput,
  access: ALL,
  handler: async (ctx, input): Promise<PaymentReminderVietQr> => {
    const entity = await resolveLegalEntity(ctx, input.legalEntityId);
    const docId = input.documentId.toLowerCase();
    const doc = await ctx.trx
      .selectFrom('ludy_finance.purchase_document as d')
      .leftJoin('ludy_finance.purchase_document_void as v', (join) => join.onRef('v.org_id', '=', 'd.org_id').onRef('v.document_id', '=', 'd.id'))
      .select(['d.id', 'd.party_id', 'd.invoice_series', 'd.invoice_number', 'd.total', 'd.currency'])
      .where('d.org_id', '=', ctx.orgId)
      .where('d.legal_entity_id', '=', entity)
      .where('d.id', '=', docId)
      .where('d.direction', '=', 'sale')
      .where('v.document_id', 'is', null)
      .executeTakeFirst();
    if (!doc) {
      throw new DomainError('DOCUMENT_NOT_FOUND', 404, 'Không tìm thấy hóa đơn bán hàng này');
    }

    const today = await databaseToday(ctx.trx);
    const accountPrefix = await receivableAccountPrefix(ctx, entity, today);
    const [customer] = await loadCustomers(ctx, entity, today, doc.party_id, { accountPrefix });
    const openInvoice = customer?.receivable.open.find((i) => i.id.toLowerCase() === doc.id.toLowerCase());
    const amountDue = openInvoice ? openInvoice.amountDue : '0';

    const { baseCurrency, localizationPack } = await orgLocale(ctx);
    const isGlobal = isGlobalPack({ localizationPack });
    const book = baseCurrency.trim().toUpperCase();
    const docCurrency = doc.currency.trim().toUpperCase();
    const effectiveCurrency = book === 'VND' ? docCurrency : book;

    const allOptions = await payToOptions(ctx, entity, today);
    const selectedOptions =
      input.payToId === undefined
        ? allOptions
        : allOptions.filter((option) => option.id.toLowerCase() === input.payToId?.toLowerCase());
    if (input.payToId !== undefined && selectedOptions.length === 0) {
      throw new DomainError('PAY_TO_NOT_FOUND', 404, 'Tài khoản nhận tiền đã chọn không còn; hãy chọn lại');
    }

    const transferTag = buildInvoiceTransferTag(doc.invoice_series, doc.invoice_number);
    const wireTag = buildInvoiceWireTag(doc.invoice_series, doc.invoice_number);
    const payTo = selectedOptions.map(({ bankCode, ...option }) => {
      if (isGlobal) {
        return {
          ...option,
          qrPayload: null,
        };
      }
      const built = buildInvoiceVietQr({
        bankCode,
        accountNumber: option.number,
        amountDue,
        series: doc.invoice_series,
        number: doc.invoice_number,
        currency: effectiveCurrency,
      });
      return {
        ...option,
        qrPayload: built.qrPayload,
      };
    });
    const qrPayload = payTo.find((option) => option.qrPayload !== null)?.qrPayload ?? null;

    return zPaymentReminderVietQr.parse({
      documentId: doc.id,
      partyId: customer?.partyId ?? doc.party_id,
      series: doc.invoice_series,
      number: doc.invoice_number,
      currency: docCurrency,
      total: canonical(money(doc.total)),
      amountDue,
      dueDate: openInvoice?.dueDate ?? null,
      ...(openInvoice ? { daysOverdue: openInvoice.daysOverdue } : {}),
      transferTag,
      wireTag,
      qrPayload,
      payTo,
    });
  },
});

// System-only helper invoked by Ludy Flows scheduled sweep to list customers with real open overdue AR balances
// (reusing loadCustomers + invoicesForStage so paid/voided/paused customers are skipped and deduped per party+entity).
const flowOverdueCandidatesInput = z.strictObject({
  legalEntityId: zId.nullable().optional(),
  minOverdueDays: z.number().int().min(1).max(365).default(7),
  limit: z.number().int().min(1).max(50).default(25),
  excludePartyEntityKeys: z.array(z.string().max(128)).max(500).default([]),
  excludeRunKeys: z.array(z.string().max(180)).max(500).default([]),
});

export interface FlowOverdueCandidate {
  readonly partyId: string;
  readonly legalEntityId: string;
  readonly invoiceId: string;
  readonly invoiceSource: 'purchase_document' | 'opening_invoice';
  readonly overdueDays: number;
  readonly amountDue: string;
  readonly customerTotalDue: string;
  readonly currency: string;
}

async function findFlowOverdueCandidates(
  ctx: QueryContext,
  input: z.infer<typeof flowOverdueCandidatesInput>,
): Promise<FlowOverdueCandidate[]> {
  if (ctx.actor.type !== 'system') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ hệ thống mới được thực hiện việc này');
  }
  const today = await databaseToday(ctx.trx);
    const orgSetting = await readCollectionSetting(ctx);
    const excluded = new Set(input.excludePartyEntityKeys.map((k) => k.toLowerCase()));
    const excludedRunKeys = new Set(input.excludeRunKeys.map((k) => k.toLowerCase()));

    const entityIds: string[] = [];
    if (input.legalEntityId) {
      entityIds.push(await resolveLegalEntity(ctx, input.legalEntityId));
    } else {
      const entities = await ctx.trx
        .selectFrom('ludy_kernel.legal_entity')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .orderBy('is_default', 'desc')
        .orderBy('id', 'asc')
        .limit(20)
        .execute();
      for (const e of entities) entityIds.push(e.id);
    }

    const bookCur = await bookCurrency(ctx);
    const results: Array<{
      readonly partyId: string;
      readonly legalEntityId: string;
      readonly invoiceId: string;
      readonly invoiceSource: 'purchase_document' | 'opening_invoice';
      readonly overdueDays: number;
      readonly amountDue: string;
      readonly customerTotalDue: string;
      readonly currency: string;
    }> = [];

    for (const entity of entityIds) {
      if (results.length >= input.limit) break;
      const accountPrefix = await receivableAccountPrefix(ctx, entity, today);
      const entityLower = entity.toLowerCase();
      const entityExcludePartyIds: string[] = [];
      for (const pairKey of input.excludePartyEntityKeys) {
        const sep = pairKey.indexOf(':');
        if (sep <= 0) continue;
        const pid = pairKey.slice(0, sep);
        const ent = pairKey.slice(sep + 1);
        if (ent.toLowerCase() === entityLower && zId.safeParse(pid).success) {
          entityExcludePartyIds.push(pid);
        }
      }
      const pageSize = 200;
      const maxPages = 5;
      for (let page = 0; page < maxPages && results.length < input.limit; page += 1) {
        const customers = await loadCustomers(ctx, entity, today, undefined, {
          accountPrefix,
          customers: pageSize,
          offset: page * pageSize,
          ...(entityExcludePartyIds.length > 0 ? { excludePartyIds: entityExcludePartyIds } : {}),
        });
        for (const customer of customers) {
          if (results.length >= input.limit) break;
          if (customer.paused) continue;
          const pairKey = `${customer.partyId.toLowerCase()}:${entityLower}`;
          if (excluded.has(pairKey)) continue;
          const overdueInvoices = invoicesForStage(customer.receivable, 'overdue', orgSetting.preDueDays).filter(
            (inv) => inv.daysOverdue >= input.minOverdueDays && money(inv.amountDue).gt(0),
          );
          if (overdueInvoices.length === 0) continue;
          const oldest = overdueInvoices.reduce((best, cur) =>
            cur.daysOverdue > best.daysOverdue ? cur : best,
          );
          const overdueBucket =
            oldest.daysOverdue >= 30 ? 'd30' : oldest.daysOverdue >= 15 ? 'd15' : 'd7';
          const compactUuid = (id: string) => id.replace(/-/g, '').toLowerCase();
          const runKey = `${compactUuid(customer.partyId)}:${compactUuid(entity)}:${compactUuid(oldest.id)}:${overdueBucket}`;
          if (excludedRunKeys.has(runKey)) continue;
          const totalDue = totalOf(overdueInvoices);
          if (!money(oldest.amountDue).gt(0) || !money(totalDue).gt(0)) continue;
          results.push({
            partyId: customer.partyId,
            legalEntityId: entity,
            invoiceId: oldest.id,
            invoiceSource: oldest.opening === true ? 'opening_invoice' : 'purchase_document',
            overdueDays: oldest.daysOverdue,
            // Pair invoiceId: oldest.id with oldest.amountDue (invoice-level due in book currency),
            // exposing customerTotalDue separately so multi-invoice customers never mismatch record.total (#13631).
            amountDue: oldest.amountDue,
            customerTotalDue: totalDue,
            // Both oldest.amountDue and totalOf(overdueInvoices) are in the org's book currency.
            currency: bookCur,
          });
        }
        if (customers.length < pageSize) break;
      }
    }
    return results;
}

export const flowOverdueCandidates = defineCommand({
  name: 'finance.flow.overdue_candidates',
  input: flowOverdueCandidatesInput,
  risk: 'R0',
  sideEffect: 'none',
  access: 'system',
  handler: findFlowOverdueCandidates,
});

// Read-only system query counterpart to finance.flow.overdue_candidates so scheduled sweeps
// never write nested R0 audit_event rows (#14101).
export const flowOverdueCandidatesQuery = defineQuery({
  name: 'finance.flow.overdue_candidates_eval',
  input: flowOverdueCandidatesInput,
  access: 'system',
  handler: findFlowOverdueCandidates,
});

export const paymentReminderQueries = [paymentRemindersList, paymentReminderDraft, paymentReminderVietQr, paymentReminderZaloTarget, flowOverdueCandidatesQuery];
export const paymentReminderCommands = [paymentReminderSend, paymentReminderSendApproved, flowPreparePaymentReminder, flowOverdueCandidates, paymentReminderZaloSettle];
