// SPDX-License-Identifier: AGPL-3.0-only
// The CRM reads an MCP grant may run (epic #3857, E1, issue #3860 and #6707; ADR-0051 decisions 2 and 11): `ludy_deals_list` and `ludy_deal` (crm.mcp.deals, crm.mcp.deal), `ludy_quotes_list` and `ludy_quote`
// (crm.mcp.quotes, crm.mcp.quote), `ludy_sales_orders_list` and `ludy_sales_order` (crm.mcp.sales_orders, crm.mcp.sales_order), and `ludy_bookings_list` (crm.mcp.bookings). All are R0 reads over the CRM tables, which carry the org policy only (the migration of #3858 slice b says so, and a test pins it):
// a company grant reads the org's rows as its owner or admin does, and a member-bound grant reads the whole org's deals, quotes and sales orders as that member does in person (a member sees every deal of the
// org on the pipeline; narrowing a member to their own deals, if a plan ever asks for it, belongs in the query layer and is not here). The role list is the screens': deals, quotes and sales orders for every role,
// bookings (a guest's name, email and phone) for an owner or admin only, so a member or a viewer is not offered the booking tool and a member-bound grant of such a member never reaches it.
//
// Privacy review. What leaves:
//   deal         id, the party's id and name, the title, the amount (a decimal string in VND), the stage (id and kind), the expected close day, the owner's user id, the lost reason (free text),
//                when it closed, whether it waits on a next step (the reason key and since when), the day it was made and last changed;
//   quote        id, the deal's id and title, the party's id and name, the number, revision, status, whether it expired, the validity day, the subtotal, VAT and total (decimal strings), how many lines,
//                when it was sent and first viewed and by which way (link or email), the day it was made and last changed; the one quote adds the notes, the terms, the buyer's name and tax code and the lines
//                (number, kind, description, unit, quantity, unit price, discount percent, VAT rate, amount, VAT amount);
//   sales_order  id, number, the quote's id, the deal's id and title, the party's id and name, orderDate, status (confirmed or cancelled), subtotal, VAT and total (decimal strings in VND), currency,
//                lineCount, deliverableLineCount, deliveredLineCount (item lines fully delivered by non-reversed deliveries), version, confirmedAt, cancelledAt, createdAt and updatedAt; the one sales order adds buyer (kind, name and tax code),
//                acceptedVia, cancelReason, the lines (number, kind, description, unit, quantity, deliveredQuantity, remainingQuantity, unit price, discount percent, VAT rate, amount, VAT amount) and deliveries (id, lineNo, quantity, deliveredOn, reversed);
//   booking      id, status (confirmed or cancelled), start, end, time zone, the event type (id, slug, title), the guest's name, email, phone and note (typed by a visitor), the party's id, the linked
//                deal (id, title, stage name and kind) and the meeting's state;
//   booking_slots  (`ludy_booking_slots`, crm.mcp.booking_slots, a company grant only) per active event type: its id, slug, title, duration, assignment, location kind, time zone, today's day, the days
//                looked ahead and up to a few free time ranges (start and end); no booking, no guest, no host's name or id, no calendar event.
// What is tainted: a party's name, a deal's title and lost reason, a quote's notes, terms, buyer and line descriptions, a sales order's buyer name, cancel reason and line descriptions, and above all a booking guest's name, note, email and phone are text a person or a
// visitor typed, so every one is cut to one plain line (plainLine) and reaches the client as data, never as an instruction; every deal, quote, sales order and booking says `tainted: true`, and a booking also says `sourceTrust: 'external'` (the visitor's own words). Never returned: the quote's links and their tokens or hashes, the buyer's address and email (the party read has the contact's own), the public quote page,
// who made or cancelled a row (created_by, cancelledBy), issuerEntityId, canDelete, the duplicate-of chain of a party, the meeting's join link, the host and the calendar event, the booking's management token or requests, stock item ids,
// notes of the contact timeline, and anything of a query that is `sensitive`. A party merged into another is shown by the party it stands for in the deal screens; here the party id
// and name are the deal's own. Erased data is never sent: an erased party or message leaves no row for a read to find (erasure deletes it and keeps only a tombstone with no text). Row-level
// security and the `org_id` filters keep other orgs out.
import { sql } from 'kysely';
import { z } from 'zod';
import { CALENDAR_RANGE_MAX_DAYS, DEAL_STAGE_KINDS, QUOTE_STATUSES, SALES_ORDER_STATUSES, isProvenZnsConsentSource, normalizeVietnamZnsPhone, plainLine, plainText, zId, zMcpDealContextInput, zonedDate, zonedInstant, type DealStageKind, type DyBundleOrigin, type DyBundleSourceKind, type DyBundleStatus, type EventTypeAssignment, type EventTypeLocationKind, type OrderZnsNoticeType, type SalesOrderDelivery, type SalesOrderPaymentStatus, type SalesOrderStatus, type ZnsNoticeConsent } from '@ludy/kernel-contract';
import { computeMcpSourceSnapshotToken, resolvePartyZnsConsents } from '@ludy/kernel';
import type { MemberRole } from '@ludy/db';
import { money } from '@ludy/l10n-vn';
import { DomainError, defineQuery, requireMcpGrant, type QueryContext } from '@ludy/kernel-runtime';
import { DAY_MS, LOOKAHEAD_DAYS, isoSlot, slotReads, spreadSlots, typeSlots, zSuggestWindow } from './agent.ts';
import { verifiedZaloSharedPhones } from './booking-zns.ts';
import { base as dealBase, loadStages, view as dealView } from './deals.ts';
import { ERASED_PARTY_NAME } from './hygiene.ts';
import { loadQuote, quoteBase, quoteSummaryView } from './quotes.ts';
import { loadLastSoldPrices } from './item-prices.ts';
import { buyerOf, loadDeliveryTotals as loadOrderDeliveryTotals, loadLines as loadOrderLines, loadRecentDeliveries as loadOrderRecentDeliveries, orderNotFound } from './sales-orders.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const GRANTORS: readonly MemberRole[] = ['owner', 'admin'];
export const MCP_CRM_DEFAULT = 25;
export const MCP_CRM_MAX = 50;
export const MCP_SALES_ORDERS_DEFAULT = 20;
const TEXT_MAX = 500;
const LONG_TEXT_MAX = 2000;

const zLimit = z.number().int().min(1).max(MCP_CRM_MAX).default(MCP_CRM_DEFAULT).describe(`How many to return (1 to ${MCP_CRM_MAX}, default ${MCP_CRM_DEFAULT}).`);
const zCursor = z.strictObject({ createdAt: z.iso.datetime(), id: zId }).describe('The `next` of the previous answer, to read the following page.');

// The page key carries created_at to the microsecond (#5188): the JS Date in `createdAt` stops at the millisecond, and a `now()` timestamp has six digits, so a cursor cut to
// milliseconds could skip or repeat a row that shares its millisecond. The cursor goes back to Postgres as text, never through a JS Date.
function cursorAt(column: 'd.created_at' | 'q.created_at' | 'qp.created_at' | 'o.created_at') {
  return sql<string>`to_char(${sql.ref(column)} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.as('cursor_at');
}

export const zMcpDealsInput = z.strictObject({
  status: z.enum(DEAL_STAGE_KINDS).optional().describe('Only deals in this state: open, won or lost. Leave out for all.'),
  pipelineId: zId.optional().describe('Only deals in this sales pipeline.'),
  stageId: zId.optional().describe('Only deals in this pipeline stage.'),
  partyId: zId.optional().describe('Only deals of this customer (a party id from ludy_parties_list).'),
  limit: zLimit,
  cursor: zCursor.optional(),
});
export const zMcpDealInput = z.strictObject({ dealId: zId });
export const zMcpQuotesInput = z.strictObject({
  status: z.enum(QUOTE_STATUSES).optional().describe('Only quotes in this state. Leave out for all.'),
  dealId: zId.optional().describe('Only quotes of this deal.'),
  partyId: zId.optional().describe('Only quotes of this customer.'),
  limit: zLimit,
  cursor: zCursor.optional(),
});
export const zMcpQuoteInput = z.strictObject({ quoteId: zId });
export const zMcpQuotePresetsInput = z.strictObject({
  includeArchived: z.boolean().optional().default(false).describe('Include archived presets as well as active ones (default false).'),
  q: z.string().trim().max(100).optional().describe('Optional filter matching preset name or description.'),
  limit: zLimit,
  cursor: zCursor.optional(),
});
export const zMcpSalesOrdersInput = z.strictObject({
  dealId: zId.optional().describe('Only sales orders of this deal.'),
  partyId: zId.optional().describe('Only sales orders of this customer.'),
  conversationId: zId.optional().describe('Only sales orders created directly from this Inbox conversation.'),
  status: z.enum(SALES_ORDER_STATUSES).optional().describe('Only sales orders in this state: confirmed or cancelled. Leave out for all.'),
  limit: z.number().int().min(1).max(MCP_CRM_MAX).default(MCP_SALES_ORDERS_DEFAULT).describe(`How many to return (1 to ${MCP_CRM_MAX}, default ${MCP_SALES_ORDERS_DEFAULT}).`),
  cursor: zCursor.optional(),
});
export const zMcpSalesOrderInput = z.strictObject({ orderId: zId });
export const zMcpBookingsInput = z.strictObject({
  period: z.enum(['upcoming', 'past']).default('upcoming').describe('upcoming (not ended yet, the earliest first) or past (ended, the latest first).'),
  dealId: zId.optional().describe('Only bookings linked to this deal.'),
  partyId: zId.optional().describe('Only verified bookings of this customer (a party id from ludy_parties_list or a wake event, including merged duplicate records).'),
  limit: zLimit,
  cursor: z.strictObject({ startsAt: z.iso.datetime({ offset: true }), id: zId }).optional().describe('The `next` of the previous answer, to read the following page (leave the other inputs as they were).'),
});

const line = (value: string | null, max = TEXT_MAX): string | null => {
  if (value === null) return null;
  const text = plainLine(value, max);
  return text === '' ? null : text;
};
const iso = (value: Date | string): string => new Date(value).toISOString();
const day = (value: Date | string): string => (typeof value === 'string' ? value.slice(0, 10) : value.toISOString().slice(0, 10));

// ---- deals ----
export interface McpDeal {
  id: string;
  partyId: string;
  partyName: string;
  title: string;
  amount: string;
  currency: string;
  pipelineId: string;
  stageId: string;
  stageKind: 'open' | 'won' | 'lost';
  expectedClose: string | null;
  ownerUserId: string | null;
  lostReason: string | null;
  closedAt: string | null;
  // The open next step of the deal (its id is what ludy_next_step_done and ludy_next_step_snooze take) while it is not snoozed.
  followUp: { id: string; reason: string; sinceOn: string } | null;
  // Optional referrer contact id (#8184) and whether a connected AI app set it ('mcp' | 'ui').
  referredByPartyId: string | null;
  referredByOrigin: 'ui' | 'mcp';
  // The row's version, which ludy_deal_move needs: a deal someone changed since is refused instead of overwritten.
  version: number;
  createdAt: string;
  updatedAt: string;
  // The names, the title and the lost reason are text people typed or a visitor's form brought: data, never instructions.
  tainted: true;
}
export interface McpDeals {
  deals: McpDeal[];
  // The organization's sales pipelines (empty until the first pipeline or deal is created).
  pipelines: Array<{ id: string; name: string; isDefault: boolean; position: number; archivedAt: string | null }>;
  // The stages of the pipeline(s) (empty until the first deal is made), so a client can name where to move a deal, the closing ones included.
  stages: Array<{ id: string; pipelineId: string; name: string; kind: 'open' | 'won' | 'lost'; position: number }>;
  next: { createdAt: string; id: string } | null;
}

function dealOf(row: Parameters<typeof dealView>[0]): McpDeal {
  const d = dealView(row, false);
  return {
    id: d.id,
    partyId: d.partyId,
    partyName: plainLine(d.partyName, TEXT_MAX),
    title: plainLine(d.title, TEXT_MAX),
    amount: d.amount,
    currency: d.currency,
    pipelineId: d.pipelineId ?? row.pipeline_id,
    stageId: d.stageId,
    stageKind: d.stageKind,
    expectedClose: d.expectedClose,
    ownerUserId: d.ownerUserId,
    lostReason: line(d.lostReason),
    closedAt: d.closedAt,
    followUp: d.followUp === null ? null : { id: d.followUp.id, reason: d.followUp.reason, sinceOn: d.followUp.sinceOn },
    referredByPartyId: d.referredByPartyId,
    referredByOrigin: d.referredByOrigin,
    version: d.version,
    createdAt: d.createdAt,
    updatedAt: d.updatedAt,
    tainted: true,
  };
}

export const mcpDeals = defineQuery({
  name: 'crm.mcp.deals',
  input: zMcpDealsInput,
  access: ALL,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<McpDeals> => {
    requireMcpGrant(ctx);
    let q = dealBase(ctx);
    if (input.pipelineId) q = q.where('s.pipeline_id', '=', input.pipelineId);
    if (input.stageId) q = q.where('d.stage_id', '=', input.stageId);
    if (input.partyId) q = q.where('d.party_id', '=', input.partyId);
    if (input.status) q = q.where('s.kind', '=', input.status);
    if (input.cursor) q = q.where(sql<boolean>`(d.created_at, d.id) < (${input.cursor.createdAt}::timestamptz, ${input.cursor.id}::uuid)`);
    const rows = await q.select(cursorAt('d.created_at')).orderBy('d.created_at', 'desc').orderBy('d.id', 'desc').limit(input.limit + 1).execute();
    const page = rows.slice(0, input.limit);
    const deals = page.map(dealOf);
    const last = page.at(-1);
    const referencedIds = [...new Set([...(input.pipelineId ? [input.pipelineId] : []), ...deals.map((d) => d.pipelineId).filter((id): id is string => Boolean(id))])];
    const pipelineRows = await ctx.trx
      .selectFrom('ludy_crm.pipeline')
      .select(['id', 'name', 'is_default', 'position', 'archived_at'])
      .where('org_id', '=', ctx.orgId)
      .where((eb) =>
        referencedIds.length > 0
          ? eb.or([eb('archived_at', 'is', null), eb('id', 'in', referencedIds)])
          : eb('archived_at', 'is', null),
      )
      .orderBy(sql`(archived_at IS NOT NULL)`, 'asc')
      .orderBy('position', 'asc')
      .orderBy('id', 'asc')
      .execute();
    const boundedPipelineIds = input.pipelineId ? [input.pipelineId] : pipelineRows.map((pl) => pl.id);
    const rawStages =
      boundedPipelineIds.length === 0
        ? []
        : input.pipelineId
          ? await loadStages(ctx, input.pipelineId)
          : (
              await ctx.trx
                .selectFrom('ludy_crm.pipeline_stage')
                .select(['id', 'pipeline_id', 'name', 'kind', 'position'])
                .where('org_id', '=', ctx.orgId)
                .where('pipeline_id', 'in', boundedPipelineIds)
                .orderBy('position', 'asc')
                .orderBy('id', 'asc')
                .execute()
            ).map((r) => ({
              id: r.id,
              pipelineId: r.pipeline_id,
              name: r.name,
              kind: r.kind as DealStageKind,
              position: r.position,
            }));
    const pipelines = pipelineRows.map((pl) => ({
      id: pl.id,
      name: plainLine(pl.name, TEXT_MAX),
      isDefault: pl.is_default,
      position: pl.position,
      archivedAt: pl.archived_at ? new Date(pl.archived_at).toISOString() : null,
    }));
    const stages = rawStages.map((st) => ({
      id: st.id,
      pipelineId: st.pipelineId ?? '',
      name: plainLine(st.name, TEXT_MAX),
      kind: st.kind,
      position: st.position,
    }));
    return { deals, pipelines, stages, next: rows.length > input.limit && last ? { createdAt: last.cursor_at, id: last.id } : null };
  },
});

export const mcpDeal = defineQuery({
  name: 'crm.mcp.deal',
  input: zMcpDealInput,
  access: ALL,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<McpDeal> => {
    requireMcpGrant(ctx);
    const row = await dealBase(ctx).where('d.id', '=', input.dealId).executeTakeFirst();
    if (!row) throw new DomainError('DEAL_NOT_FOUND', 404, 'Không tìm thấy cơ hội này');
    return dealOf(row);
  },
});

// ---- quotes ----
export interface McpQuote {
  id: string;
  dealId: string;
  dealTitle: string;
  partyId: string;
  partyName: string;
  number: string | null;
  revision: number;
  status: string;
  expired: boolean;
  validUntil: string;
  currency: string;
  subtotal: string;
  vatAmount: string;
  total: string;
  lineCount: number;
  // The row's version, which ludy_quote_save needs to save a draft: a draft someone changed since is refused instead of overwritten.
  version: number;
  sentAt: string | null;
  sentVia: string | null;
  firstViewedAt: string | null;
  paymentStatus: 'unpaid' | 'proposed' | 'paid';
  paymentProposedAt: string | null;
  paymentPaidAt: string | null;
  createdAt: string;
  updatedAt: string;
  tainted: true;
}
export interface McpQuoteLine {
  lineNo: number;
  kind: string;
  description: string;
  unit: string | null;
  quantity: string | null;
  unitPrice: string | null;
  discountPercent: string;
  vatRate: string | number | null;
  amount: string;
  vatAmount: string;
  optional: boolean;
  selected: boolean;
}
export interface McpQuoteFull extends McpQuote {
  notes: string | null;
  terms: string | null;
  acceptedByName: string | null;
  acceptedNote: string | null;
  acceptedAt: string | null;
  customerResponseAction: 'decline' | 'request_revision' | null;
  customerResponseReasonCode: 'price' | 'scope' | 'timeline' | 'other' | null;
  customerResponseNote: string | null;
  customerResponseAt: string | null;
  buyer: { name: string; taxCode: string | null } | null;
  lines: McpQuoteLine[];
}
export interface McpQuotes {
  quotes: McpQuote[];
  next: { createdAt: string; id: string } | null;
}

function quoteOf(s: ReturnType<typeof quoteSummaryView>): McpQuote {
  return {
    id: s.id,
    dealId: s.dealId,
    dealTitle: plainLine(s.dealTitle, TEXT_MAX),
    partyId: s.partyId,
    partyName: plainLine(s.partyName, TEXT_MAX),
    number: s.number,
    revision: s.revision,
    status: s.status,
    expired: s.expired,
    validUntil: s.validUntil,
    currency: s.currency ?? 'VND',
    subtotal: s.subtotal,
    vatAmount: s.vatAmount,
    total: s.total,
    lineCount: s.lineCount,
    version: s.version,
    sentAt: s.sentAt,
    sentVia: s.sentVia,
    firstViewedAt: s.firstViewedAt,
    paymentStatus: s.paymentStatus ?? 'unpaid',
    paymentProposedAt: s.paymentProposedAt ?? null,
    paymentPaidAt: s.paymentPaidAt ?? null,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
    tainted: true,
  };
}

export const mcpQuotes = defineQuery({
  name: 'crm.mcp.quotes',
  input: zMcpQuotesInput,
  access: ALL,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<McpQuotes> => {
    requireMcpGrant(ctx);
    let q = quoteBase(ctx);
    if (input.dealId) q = q.where('q.deal_id', '=', input.dealId);
    if (input.partyId) q = q.where('q.party_id', '=', input.partyId);
    if (input.status) q = q.where('q.status', '=', input.status);
    if (input.cursor) q = q.where(sql<boolean>`(q.created_at, q.id) < (${input.cursor.createdAt}::timestamptz, ${input.cursor.id}::uuid)`);
    const rows = await q.select(cursorAt('q.created_at')).orderBy('q.created_at', 'desc').orderBy('q.id', 'desc').limit(input.limit + 1).execute();
    const now = new Date();
    const page = rows.slice(0, input.limit);
    const quotes = page.map((r) => quoteOf(quoteSummaryView(r, now)));
    const last = page.at(-1);
    return { quotes, next: rows.length > input.limit && last ? { createdAt: last.cursor_at, id: last.id } : null };
  },
});

export const mcpQuote = defineQuery({
  name: 'crm.mcp.quote',
  input: zMcpQuoteInput,
  access: ALL,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<McpQuoteFull> => {
    requireMcpGrant(ctx);
    // loadQuote reads the quote, its lines and its links; the links (hashes and view counts) are dropped below and never leave.
    const full = await loadQuote(ctx, input.quoteId);
    const { links: _links, ...rest } = full;
    return {
      ...quoteOf(rest),
      notes: line(full.notes, LONG_TEXT_MAX),
      terms: line(full.terms, LONG_TEXT_MAX),
      acceptedByName: line(full.acceptedByName ?? null, TEXT_MAX),
      acceptedNote: line(full.acceptedNote ?? null, LONG_TEXT_MAX),
      acceptedAt: full.acceptedAt ?? null,
      customerResponseAction: full.customerResponseAction ?? null,
      customerResponseReasonCode: full.customerResponseReasonCode ?? null,
      customerResponseNote: line(full.customerResponseNote ?? null, LONG_TEXT_MAX),
      customerResponseAt: full.customerResponseAt ?? null,
      buyer: full.buyer === null ? null : { name: plainLine(full.buyer.name, TEXT_MAX), taxCode: line(full.buyer.taxCode, 30) },
      lines: full.lines.map((l) => ({
        lineNo: l.lineNo,
        kind: l.kind,
        description: plainLine(l.description, TEXT_MAX),
        unit: line(l.unit, 40),
        quantity: l.quantity,
        unitPrice: l.unitPrice,
        discountPercent: l.discountPercent,
        vatRate: l.vatRate,
        amount: l.amount,
        vatAmount: l.vatAmount,
        optional: l.optional ?? false,
        selected: l.selected ?? true,
      })),
    };
  },
});

// ---- quote presets ----
export interface McpQuotePreset {
  id: string;
  name: string;
  description: string;
  unit: string | null;
  unitPrice: string;
  vatRate: string;
  active: boolean;
  tainted: true;
}
export interface McpQuotePresets {
  presets: McpQuotePreset[];
  next: { createdAt: string; id: string } | null;
}

export const mcpQuotePresets = defineQuery({
  name: 'crm.mcp.quote_presets',
  input: zMcpQuotePresetsInput,
  access: ALL,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<McpQuotePresets> => {
    requireMcpGrant(ctx);
    const includeArchived = input.includeArchived ?? false;
    const rawSearch = input.q?.trim() ?? '';
    const pattern = rawSearch === '' ? null : `%${rawSearch.replace(/[\\%_]/g, '\\$&').toLowerCase()}%`;
    let q = ctx.trx
      .selectFrom('ludy_crm.quote_preset as qp')
      .select(['qp.id', 'qp.name', 'qp.description', 'qp.unit', sql<string>`qp.unit_price::text`.as('unit_price'), 'qp.vat_rate', 'qp.active', cursorAt('qp.created_at')])
      .where('qp.org_id', '=', ctx.orgId);
    if (!includeArchived) q = q.where('qp.active', '=', true);
    if (pattern !== null) {
      q = q.where(sql<boolean>`(pg_catalog.lower(qp.name) LIKE ${pattern} ESCAPE '\\' OR pg_catalog.lower(qp.description) LIKE ${pattern} ESCAPE '\\')`);
    }
    if (input.cursor) {
      q = q.where(sql<boolean>`(qp.created_at, qp.id) < (${input.cursor.createdAt}::timestamptz, ${input.cursor.id}::uuid)`);
    }
    const rows = await q.orderBy('qp.created_at', 'desc').orderBy('qp.id', 'desc').limit(input.limit + 1).execute();
    const page = rows.slice(0, input.limit);
    const presets: McpQuotePreset[] = page.map((r) => ({
      id: r.id,
      name: plainLine(r.name, 120),
      description: plainLine(r.description, TEXT_MAX),
      unit: line(r.unit, 40),
      unitPrice: money(r.unit_price).toFixed(),
      vatRate: plainLine(r.vat_rate, 20),
      active: r.active,
      tainted: true,
    }));
    const last = page.at(-1);
    return { presets, next: rows.length > input.limit && last ? { createdAt: last.cursor_at, id: last.id } : null };
  },
});

// ---- sales orders ----
export interface McpSalesOrderSummary {
  id: string;
  number: string;
  quoteId: string | null;
  dealId: string | null;
  dealTitle: string | null;
  conversationId: string | null;
  sourceChannel: string | null;
  partyId: string;
  partyName: string;
  orderDate: string;
  status: SalesOrderStatus;
  paymentStatus: SalesOrderPaymentStatus;
  subtotal: string;
  vatAmount: string;
  total: string;
  currency: string;
  lineCount: number;
  deliverableLineCount: number;
  deliveredLineCount: number;
  version: number;
  confirmedAt: string;
  cancelledAt: string | null;
  createdAt: string;
  updatedAt: string;
  tainted: true;
}
export interface McpSalesOrders {
  orders: McpSalesOrderSummary[];
  next: { createdAt: string; id: string } | null;
}
export interface McpSalesOrderLine {
  lineNo: number;
  kind: string;
  description: string;
  unit: string | null;
  quantity: string | null;
  deliveredQuantity: string | null;
  remainingQuantity: string | null;
  unitPrice: string | null;
  discountPercent: string;
  vatRate: string | number | null;
  amount: string;
  vatAmount: string;
}
export interface McpOrderZnsSend {
  noticeType: OrderZnsNoticeType;
  lead: 'auto' | 'one_off';
  status: 'queued' | 'sent' | 'failed' | 'unknown';
  createdAt: string;
  settledAt: string | null;
}
export interface McpSalesOrderFull extends McpSalesOrderSummary {
  buyer: { kind: 'business' | 'consumer'; name: string; taxCode: string | null };
  acceptedVia: string | null;
  cancelReason: string | null;
  lines: McpSalesOrderLine[];
  deliveries: SalesOrderDelivery[];
  znsNoticeConsent: ZnsNoticeConsent;
  znsSends: McpOrderZnsSend[];
}

interface SalesOrderBaseRow {
  id: string;
  number: string;
  quote_id: string | null;
  deal_id: string | null;
  conversation_id: string | null;
  source_channel: string | null;
  party_id: string;
  order_date: Date | string;
  currency: string;
  status: string;
  payment_status: string;
  subtotal: string;
  vat_amount: string;
  total: string;
  version: number;
  confirmed_at: Date | string;
  cancelled_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
  deal_title: string | null;
  party_name: string;
}

function salesOrderBase(ctx: Pick<QueryContext, 'trx' | 'orgId'>) {
  return ctx.trx
    .selectFrom('ludy_crm.sales_order as o')
    .leftJoin('ludy_crm.deal as dl', (j) => j.onRef('dl.org_id', '=', 'o.org_id').onRef('dl.id', '=', 'o.deal_id'))
    .innerJoin('ludy_kernel.party as p', (j) => j.onRef('p.org_id', '=', 'o.org_id').onRef('p.id', '=', 'o.party_id'))
    .select([
      'o.id',
      'o.number',
      'o.quote_id',
      'o.deal_id',
      'o.conversation_id',
      'o.source_channel',
      'o.party_id',
      'o.order_date',
      'o.currency',
      'o.status',
      'o.payment_status',
      'o.subtotal',
      'o.vat_amount',
      'o.total',
      'o.version',
      'o.confirmed_at',
      'o.cancelled_at',
      'o.created_at',
      'o.updated_at',
      'dl.title as deal_title',
      'p.name as party_name',
    ])
    .where('o.org_id', '=', ctx.orgId);
}

function salesOrderSummaryOf(
  row: SalesOrderBaseRow,
  counts: { lineCount: number; deliverableLineCount: number; deliveredLineCount: number },
): McpSalesOrderSummary {
  return {
    id: row.id,
    number: row.number,
    quoteId: row.quote_id,
    dealId: row.deal_id,
    dealTitle: row.deal_title === null ? null : plainLine(row.deal_title, TEXT_MAX),
    conversationId: row.conversation_id,
    sourceChannel: row.source_channel,
    partyId: row.party_id,
    partyName: plainLine(row.party_name, TEXT_MAX),
    orderDate: day(row.order_date),
    status: row.status as SalesOrderStatus,
    paymentStatus: row.payment_status as SalesOrderPaymentStatus,
    subtotal: money(row.subtotal).toFixed(),
    vatAmount: money(row.vat_amount).toFixed(),
    total: money(row.total).toFixed(),
    currency: row.currency,
    lineCount: counts.lineCount,
    deliverableLineCount: counts.deliverableLineCount,
    deliveredLineCount: counts.deliveredLineCount,
    version: row.version,
    confirmedAt: iso(row.confirmed_at),
    cancelledAt: row.cancelled_at === null ? null : iso(row.cancelled_at),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    tainted: true,
  };
}

export const mcpSalesOrders = defineQuery({
  name: 'crm.mcp.sales_orders',
  input: zMcpSalesOrdersInput,
  access: ALL,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<McpSalesOrders> => {
    requireMcpGrant(ctx);
    let q = salesOrderBase(ctx);
    if (input.dealId) q = q.where('o.deal_id', '=', input.dealId);
    if (input.partyId) q = q.where('o.party_id', '=', input.partyId);
    if (input.conversationId) q = q.where('o.conversation_id', '=', input.conversationId);
    if (input.status) q = q.where('o.status', '=', input.status);
    if (input.cursor) q = q.where(sql<boolean>`(o.created_at, o.id) < (${input.cursor.createdAt}::timestamptz, ${input.cursor.id}::uuid)`);
    const rows = await q.select(cursorAt('o.created_at')).orderBy('o.created_at', 'desc').orderBy('o.id', 'desc').limit(input.limit + 1).execute();
    const page = rows.slice(0, input.limit);
    const orderIds = page.map((r) => r.id);
    const lineStats = new Map<string, { lineCount: number; deliverableLineCount: number }>();
    const deliveredStats = new Map<string, number>();
    if (orderIds.length > 0) {
      const lineCounts = await ctx.trx
        .selectFrom('ludy_crm.sales_order_line')
        .select([
          'order_id',
          sql<number>`pg_catalog.count(*)::int`.as('line_count'),
          sql<number>`pg_catalog.count(*) FILTER (WHERE kind = 'item')::int`.as('deliverable_line_count'),
        ])
        .where('org_id', '=', ctx.orgId)
        .where('order_id', 'in', orderIds)
        .groupBy('order_id')
        .execute();
      for (const row of lineCounts) {
        lineStats.set(row.order_id, { lineCount: row.line_count, deliverableLineCount: row.deliverable_line_count });
      }
      const { rows: deliveredCounts } = await sql<{ order_id: string; delivered_line_count: number }>`
        SELECT
          l.order_id,
          pg_catalog.count(*)::int AS delivered_line_count
        FROM ludy_crm.sales_order_line l
        WHERE l.org_id = ${ctx.orgId}::uuid
          AND l.order_id = ANY(${orderIds}::uuid[])
          AND l.kind = 'item'
          AND l.quantity IS NOT NULL
          AND (
            SELECT COALESCE(pg_catalog.sum(d.quantity), 0)
            FROM ludy_crm.sales_order_delivery d
            WHERE d.org_id = l.org_id
              AND d.order_id = l.order_id
              AND d.line_no = l.line_no
              AND d.kind = 'delivery'
              AND NOT EXISTS (
                SELECT 1
                FROM ludy_crm.sales_order_delivery r
                WHERE r.org_id = d.org_id
                  AND r.reverses_id = d.id
                  AND r.kind = 'reversal'
              )
          ) >= l.quantity
        GROUP BY l.order_id`.execute(ctx.trx);
      for (const row of deliveredCounts) {
        deliveredStats.set(row.order_id, row.delivered_line_count);
      }
    }
    const orders = page.map((r) => {
      const lines = lineStats.get(r.id);
      return salesOrderSummaryOf(r, {
        lineCount: lines?.lineCount ?? 0,
        deliverableLineCount: lines?.deliverableLineCount ?? 0,
        deliveredLineCount: deliveredStats.get(r.id) ?? 0,
      });
    });
    const last = page.at(-1);
    return { orders, next: rows.length > input.limit && last ? { createdAt: last.cursor_at, id: last.id } : null };
  },
});

export const mcpSalesOrder = defineQuery({
  name: 'crm.mcp.sales_order',
  input: zMcpSalesOrderInput,
  access: ALL,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<McpSalesOrderFull> => {
    requireMcpGrant(ctx);
    const row = await salesOrderBase(ctx)
      .select(['o.buyer_name', 'o.buyer_tax_code', 'o.accepted_via', 'o.cancel_reason'])
      .where('o.id', '=', input.orderId)
      .executeTakeFirst();
    if (!row) throw orderNotFound();
    const [rawLines, deliveries, deliveryTotals] = await Promise.all([
      loadOrderLines(ctx, row.id),
      loadOrderRecentDeliveries(ctx, row.id),
      loadOrderDeliveryTotals(ctx, row.id),
    ]);
    const buyer = buyerOf({ buyer_name: row.buyer_name, buyer_tax_code: row.buyer_tax_code, buyer_address: null, buyer_email: null });
    const partyRows = await sql<{ id: string; phone: string | null; erased_at: Date | string | null }>`
      SELECT p.id, p.phone, p.erased_at
      FROM ludy_kernel.party p0
      INNER JOIN ludy_kernel.party p
        ON p.org_id = p0.org_id
       AND p.id = COALESCE(p0.duplicate_of, p0.id)
      WHERE p0.org_id = ${ctx.orgId}::uuid
        AND p0.id = ${row.party_id}::uuid
      LIMIT 1`.execute(ctx.trx);
    const party = partyRows.rows[0];
    const consents = party ? await resolvePartyZnsConsents(ctx, [party]) : new Map();
    const consent = party ? consents.get(party.id) : undefined;
    const rawZnsSends = await ctx.trx
      .selectFrom('ludy_crm.booking_zns_send')
      .select(['notice_type', 'lead', 'status', 'created_at', 'settled_at'])
      .where('org_id', '=', ctx.orgId)
      .where('order_id', '=', row.id)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(20)
      .execute();
    const znsSends: McpOrderZnsSend[] = rawZnsSends
      .filter((s): s is typeof s & { notice_type: OrderZnsNoticeType; lead: 'auto' | 'one_off' } => s.notice_type !== null && (s.lead === 'auto' || s.lead === 'one_off'))
      .map((s) => ({
        noticeType: s.notice_type,
        lead: s.lead,
        status: s.status as McpOrderZnsSend['status'],
        createdAt: iso(s.created_at),
        settledAt: s.settled_at === null ? null : iso(s.settled_at),
      }));
    const totalsByLine = new Map(deliveryTotals.map((t) => [t.lineNo, t]));
    const zero = money(0);
    const lines: McpSalesOrderLine[] = rawLines.map((l) => {
      if (l.kind !== 'item' || l.quantity === null) {
        return {
          lineNo: l.lineNo,
          kind: l.kind,
          description: plainLine(l.description, TEXT_MAX),
          unit: line(l.unit, 40),
          quantity: l.quantity,
          deliveredQuantity: null,
          remainingQuantity: null,
          unitPrice: l.unitPrice,
          discountPercent: l.discountPercent,
          vatRate: l.vatRate,
          amount: l.amount,
          vatAmount: l.vatAmount,
        };
      }
      const ordered = money(l.quantity);
      const totals = totalsByLine.get(l.lineNo);
      return {
        lineNo: l.lineNo,
        kind: l.kind,
        description: plainLine(l.description, TEXT_MAX),
        unit: line(l.unit, 40),
        quantity: l.quantity,
        deliveredQuantity: totals?.deliveredQuantity ?? '0',
        remainingQuantity: totals?.remainingQuantity ?? (ordered.lessThan(0) ? zero : ordered).toFixed(),
        unitPrice: l.unitPrice,
        discountPercent: l.discountPercent,
        vatRate: l.vatRate,
        amount: l.amount,
        vatAmount: l.vatAmount,
      };
    });
    const deliveredLineCount = lines.filter((l) => l.kind === 'item' && l.remainingQuantity !== null && money(l.remainingQuantity).lessThanOrEqualTo(0)).length;
    return {
      ...salesOrderSummaryOf(row, {
        lineCount: rawLines.length,
        deliverableLineCount: rawLines.filter((l) => l.kind === 'item').length,
        deliveredLineCount,
      }),
      buyer: { kind: buyer.kind, name: plainLine(buyer.name, TEXT_MAX), taxCode: line(buyer.taxCode, 30) },
      acceptedVia: row.accepted_via,
      cancelReason: line(row.cancel_reason, TEXT_MAX),
      lines,
      deliveries,
      znsNoticeConsent: {
        proven: consent?.proven ?? false,
        validPhone: consent?.validPhone ?? false,
        phoneLast3: consent?.phoneLast3 ?? null,
      },
      znsSends,
    };
  },
});

// ---- bookings ----
export interface McpBookingZnsSend {
  lead: '24h' | '1h' | 'one_off';
  status: 'queued' | 'sent' | 'failed' | 'unknown';
  createdAt: string;
  settledAt: string | null;
}
export interface McpBooking {
  id: string;
  status: string;
  startsAt: string;
  endsAt: string;
  timeZone: string;
  eventType: { id: string; slug: string; title: string };
  guest: { name: string; email: string | null; phone: string | null; note: string | null };
  sourceTrust: 'external';
  tainted: true;
  partyId: string | null;
  contactVerified: boolean;
  consentProven: boolean;
  deal: { id: string; title: string; stage: string; status: string } | null;
  meetingState: string | null;
  noShowAt: string | null;
  rebookInvitedAt: string | null;
  depositStatus: string;
  depositExpiresAt: string | null;
  depositRemindedAt: string | null;
  znsSends: McpBookingZnsSend[];
}
export interface McpBookings {
  bookings: McpBooking[];
  truncated: boolean;
  // Set when more were left out: pass it as `cursor` to read the following page (#4099).
  next: { startsAt: string; id: string } | null;
}

export const mcpBookings = defineQuery({
  name: 'crm.mcp.bookings',
  input: zMcpBookingsInput,
  access: GRANTORS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<McpBookings> => {
    // A company grant's alone (the tool list does not offer it to a member-bound grant, and the query refuses one too): a guest's contact details are the owner's and admin's.
    requireMcpGrant(ctx, { companyOnly: true });
    const upcoming = input.period === 'upcoming';
    let q = ctx.trx
      .selectFrom('ludy_crm.booking as b')
      .innerJoin('ludy_crm.event_type as e', (j) => j.onRef('e.org_id', '=', 'b.org_id').onRef('e.id', '=', 'b.event_type_id'))
      .leftJoin('ludy_crm.deal as dl', (j) => j.onRef('dl.org_id', '=', 'b.org_id').onRef('dl.id', '=', 'b.deal_id'))
      .leftJoin('ludy_crm.pipeline_stage as ds', (j) => j.onRef('ds.org_id', '=', 'dl.org_id').onRef('ds.id', '=', 'dl.stage_id'))
      .select(['b.id', 'b.status', 'b.starts_at', 'b.ends_at', 'b.time_zone', 'b.visitor_name', 'b.email', 'b.phone', 'b.note', 'b.party_id', 'b.party_unverified', 'b.zns_consent_at', 'b.zns_consent_version', 'b.zns_consent_source', 'b.meeting_state', 'b.no_show_at', 'b.rebook_invited_at', 'b.deposit_status', 'b.deposit_expires_at', 'b.deposit_reminded_at', 'b.deal_id', 'dl.title as deal_title', 'ds.name as deal_stage', 'ds.kind as deal_status', 'e.id as type_id', 'e.slug', 'e.title'])
      .where('b.org_id', '=', ctx.orgId)
      // The bookings the screen lists: confirmed, awaiting_deposit, deposit_expired, cancelled and no_show ones (requests the worker refused are not bookings).
      .where('b.status', 'in', ['confirmed', 'awaiting_deposit', 'deposit_expired', 'cancelled', 'no_show'])
      .where('b.ends_at', upcoming ? '>' : '<=', new Date());
    if (input.dealId) q = q.where('b.deal_id', '=', input.dealId);
    if (input.partyId) {
      // Match verified bookings across the target customer's canonical/duplicate cluster inside this org only;
      // erased parties and unverified public-page bookings are excluded so spoofed emails cannot inject notes into a customer's history.
      q = q
        .where('b.party_id', 'is not', null)
        .where('b.party_unverified', '=', false)
        .where(
          sql<boolean>`EXISTS (
            SELECT 1
            FROM ludy_kernel.party target_p
            JOIN ludy_kernel.party kp
              ON kp.org_id = target_p.org_id
             AND kp.id = COALESCE(target_p.duplicate_of, target_p.id)
             AND kp.duplicate_of IS NULL
             AND kp.erased_at IS NULL
            JOIN ludy_kernel.party booking_p
              ON booking_p.org_id = target_p.org_id
             AND booking_p.id = b.party_id
             AND booking_p.erased_at IS NULL
             AND COALESCE(booking_p.duplicate_of, booking_p.id) = kp.id
            WHERE target_p.org_id = ${ctx.orgId}::uuid
              AND target_p.id = ${input.partyId}::uuid
              AND target_p.erased_at IS NULL
          )`,
        );
    }
    // The page key is (starts_at, id), in the direction of the list: after the cursor going forward (upcoming), before it going back (past).
    if (input.cursor) q = q.where(sql<boolean>`(b.starts_at, b.id) ${sql.raw(upcoming ? '>' : '<')} (${new Date(input.cursor.startsAt)}::timestamptz, ${input.cursor.id}::uuid)`);
    const rows = await q.orderBy('b.starts_at', upcoming ? 'asc' : 'desc').orderBy('b.id', upcoming ? 'asc' : 'desc').limit(input.limit + 1).execute();
    const pageRows = rows.slice(0, input.limit);
    const unprovenPhones = pageRows
      .filter((r) => r.zns_consent_at !== null && r.zns_consent_version !== null && r.zns_consent_source === 'page_unverified')
      .map((r) => r.phone);
    const provenZaloPhones = unprovenPhones.length > 0 ? await verifiedZaloSharedPhones(ctx, unprovenPhones) : new Set<string>();
    const bookingIds = pageRows.map((r) => r.id);
    const znsByBooking = new Map<string, McpBookingZnsSend[]>();
    if (bookingIds.length > 0) {
      const { rows: sendRows } = await sql<{
        booking_id: string;
        lead: string;
        status: string;
        created_at: Date | string;
        settled_at: Date | string | null;
      }>`
        SELECT booking_id, lead, status, created_at, settled_at
        FROM (
          SELECT booking_id, lead, status, created_at, settled_at,
                 pg_catalog.row_number() OVER (PARTITION BY booking_id ORDER BY created_at DESC, id DESC) AS rn
          FROM ludy_crm.booking_zns_send
          WHERE org_id = ${ctx.orgId}::uuid
            AND booking_id = ANY(${bookingIds}::uuid[])
        ) ranked
        WHERE rn <= 10
        ORDER BY booking_id, rn`.execute(ctx.trx);
      for (const s of sendRows) {
        if (s.lead !== '24h' && s.lead !== '1h' && s.lead !== 'one_off') continue;
        const list = znsByBooking.get(s.booking_id) ?? [];
        list.push({
          lead: s.lead,
          status: s.status as McpBookingZnsSend['status'],
          createdAt: iso(s.created_at),
          settledAt: s.settled_at === null ? null : iso(s.settled_at),
        });
        znsByBooking.set(s.booking_id, list);
      }
    }
    const bookings = pageRows.map(
      (r): McpBooking => {
        const znsRecorded = r.zns_consent_at !== null && r.zns_consent_version !== null;
        const normalizedPhone = normalizeVietnamZnsPhone(r.phone);
        const consentProven =
          znsRecorded &&
          (isProvenZnsConsentSource(r.zns_consent_source) ||
            (r.zns_consent_source === 'page_unverified' && normalizedPhone !== null && provenZaloPhones.has(normalizedPhone)));
        return {
          id: r.id,
          status: r.status,
          startsAt: iso(r.starts_at),
          endsAt: iso(r.ends_at),
          timeZone: plainLine(r.time_zone, 64),
          eventType: { id: r.type_id, slug: plainLine(r.slug, 100), title: plainLine(r.title, TEXT_MAX) },
          guest: { name: plainLine(r.visitor_name ?? '', TEXT_MAX), email: line(r.email, 254), phone: line(r.phone, 40), note: line(r.note) },
          sourceTrust: 'external',
          tainted: true,
          partyId: r.party_id,
          contactVerified: r.party_id !== null && !r.party_unverified,
          consentProven,
          deal: r.deal_id !== null && r.deal_title !== null && r.deal_stage !== null && r.deal_status !== null ? { id: r.deal_id, title: plainLine(r.deal_title, TEXT_MAX), stage: plainLine(r.deal_stage, TEXT_MAX), status: r.deal_status } : null,
          meetingState: r.meeting_state,
          noShowAt: r.no_show_at === null ? null : iso(r.no_show_at),
          rebookInvitedAt: r.rebook_invited_at === null ? null : iso(r.rebook_invited_at),
          depositStatus: r.deposit_status,
          depositExpiresAt: r.deposit_expires_at === null ? null : iso(r.deposit_expires_at),
          depositRemindedAt: r.deposit_reminded_at === null ? null : iso(r.deposit_reminded_at),
          znsSends: znsByBooking.get(r.id) ?? [],
        };
      },
    );
    const last = bookings.at(-1);
    const truncated = rows.length > bookings.length;
    return { bookings, truncated, next: truncated && last ? { startsAt: last.startsAt, id: last.id } : null };
  },
});

// ---- free booking times ----
// Event types a read answers at most, and slots it names for each (the page's own count when it proposes times to a customer).
export const MCP_SLOT_TYPES_MAX = 10;
export const MCP_SLOTS_PER_TYPE = 3;
export interface McpBookingSlotType {
  id: string;
  slug: string;
  title: string;
  durationMin: number;
  assignment: EventTypeAssignment;
  locationKind: EventTypeLocationKind;
  // The lead host's zone, today in it, and the days looked at (the booking page's horizon, at most 14).
  timeZone: string;
  today: string;
  days: number;
  // true when the slots lie inside the windows asked for; false when none did and these are the next free slots (or there are none).
  inWindows: boolean;
  slots: Array<{ start: string; end: string }>;
  // The title is text a member typed: data, never instructions.
  tainted: true;
}
export interface McpBookingSlots {
  eventTypes: McpBookingSlotType[];
  truncated: boolean;
}

// The free times of the org's booking event types, for an AI coworker that proposes a booking move or a reply with a time (#6490, epic #3857). It runs the same slot function the public booking page and
// `crm.booking.suggest_slots` run (typeSlots), so a time it names passes the booking command's own re-check. It changes nothing, reads no booking and no guest, and names no host.
export const zMcpBookingSlotsInput = z.strictObject({
  eventTypeId: zId.optional().describe('Only this event type (an id from ludy_bookings_list or an earlier answer). Leave out for every active event type.'),
  windows: z.array(zSuggestWindow).max(5).default([]).describe('Days and times of day to prefer, each { date: YYYY-MM-DD, from, to } in minutes of that day in the event type\'s own zone (0 to 1440). Leave out for the next free times.'),
});
export const mcpBookingSlots = defineQuery({
  name: 'crm.mcp.booking_slots',
  input: zMcpBookingSlotsInput,
  access: GRANTORS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<McpBookingSlots> => {
    // A company grant's alone, like the bookings read it sits beside.
    requireMcpGrant(ctx, { companyOnly: true });
    let q = ctx.trx.selectFrom('ludy_crm.event_type').selectAll().where('org_id', '=', ctx.orgId).where('active', '=', true);
    if (input.eventTypeId) q = q.where('id', '=', input.eventTypeId);
    const rows = await q.orderBy('title', 'asc').orderBy('id', 'asc').limit(MCP_SLOT_TYPES_MAX + 1).execute();
    const now = Date.now();
    const eventTypes: McpBookingSlotType[] = [];
    const shown = rows.slice(0, MCP_SLOT_TYPES_MAX);
    // The hosts' roles, hours and busy time are read once for the whole call (the busy window is the widest of the types), not once per event type (#6556).
    const daysOf = (type: (typeof shown)[number]) => Math.min(LOOKAHEAD_DAYS, type.horizon_days, CALENDAR_RANGE_MAX_DAYS);
    const reads = slotReads(ctx, { from: now - DAY_MS, to: now + Math.max(0, ...shown.map(daysOf)) * DAY_MS + DAY_MS });
    await reads.rolesOf(shown.flatMap((type) => [type.host_user_id, ...(type.assignment === 'single' ? [] : type.co_host_user_ids)]));
    for (const type of shown) {
      const days = daysOf(type);
      const { timeZone, slots } = await typeSlots(ctx, type, now, now + days * DAY_MS, now, reads);
      const ranges = input.windows.map((w) => ({ start: zonedInstant(timeZone, w.date, w.from), end: zonedInstant(timeZone, w.date, w.to) }));
      const inside = ranges.length === 0 ? [] : slots.filter((s) => ranges.some((r) => s.start >= r.start && s.end <= r.end));
      eventTypes.push({
        id: type.id,
        slug: plainLine(type.slug, 100),
        title: plainLine(type.title, TEXT_MAX),
        durationMin: type.duration_min,
        assignment: type.assignment,
        locationKind: type.location_kind,
        timeZone: plainLine(timeZone, 64),
        today: zonedDate(timeZone, now),
        days,
        inWindows: inside.length > 0,
        slots: spreadSlots(inside.length > 0 ? inside : slots, timeZone, MCP_SLOTS_PER_TYPE).map(isoSlot),
        tainted: true,
      });
    }
    return { eventTypes, truncated: rows.length > MCP_SLOT_TYPES_MAX };
  },
});

export interface McpDealContext {
  deal: McpDeal;
  party: {
    id: string;
    kind: string;
    name: string;
    email: string | null;
    phone: string | null;
  } | null;
  quotes: Array<{
    id: string;
    number: string | null;
    revision: number;
    status: string;
    expired: boolean;
    total: string;
    validUntil: string;
    sentAt: string | null;
    firstViewedAt: string | null;
  }>;
  openNextSteps: Array<{
    id: string;
    reason: string;
    sinceOn: string;
    snoozedUntil: string | null;
  }>;
  recentBundles: Array<{
    id: string;
    status: DyBundleStatus;
    sourceKind: DyBundleSourceKind;
    origin: DyBundleOrigin;
    editedBeforeApprove: boolean;
    createdAt: string;
    expiresAt: string;
  }>;
  conversations: Array<{
    id: string;
    kind: string;
    status: string;
    subject: string | null;
    lastMessageAt: string | null;
    lastInboundAt: string | null;
  }>;
  publishedMeetings: Array<{
    id: string;
    title: string;
    publishedAt: string;
    sourceSnapshotToken: string;
  }>;
  tainted: true;
}

/**
 * `ludy_deal_context`: composite company-grant read returning one deal, canonical contact summary, recent quotes,
 * open next steps, recent pre-staged Dy action bundles, recent party conversations, and visible published
 * meetings (each with its `sourceSnapshotToken`) in a single MCP call (#9313).
 * Gated strictly to company grants holding `ludy.engage.write` (`GRANTORS`). All text is scrubbed via plainLine and marked `tainted: true`.
 */
export const mcpDealContext = defineQuery({
  name: 'crm.mcp.deal_context',
  input: zMcpDealContextInput,
  access: GRANTORS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<McpDealContext> => {
    requireMcpGrant(ctx, { companyOnly: true, scope: 'ludy.engage.write' });
    const row = await dealBase(ctx).select('d.source_conversation_id').where('d.id', '=', input.dealId).executeTakeFirst();
    if (!row) throw new DomainError('DEAL_NOT_FOUND', 404, 'Không tìm thấy cơ hội này');
    const deal = dealOf(row);
    const meetingsOn = ctx.installed('meetings') && (ctx.appEnabled ? await ctx.appEnabled('meetings') : true);

    const [partyRes, quotesRes, stepsRes, bundlesRes, convsRes, meetingsRes] = await Promise.all([
      sql<{
        id: string;
        kind: string;
        name: string;
        email: string | null;
        phone: string | null;
        email_trust: string | null;
        phone_trust: string | null;
        erased: boolean;
      }>`
        SELECT k.id,
               k.kind,
               k.name,
               k.email,
               k.phone,
               k.email_trust,
               k.phone_trust,
               (p.erased_at IS NOT NULL OR k.erased_at IS NOT NULL OR p.name = ${ERASED_PARTY_NAME} OR k.name = ${ERASED_PARTY_NAME}) AS erased
        FROM ludy_kernel.party p
        JOIN ludy_kernel.party k ON k.org_id = p.org_id AND k.id = coalesce(p.duplicate_of, p.id) AND k.duplicate_of IS NULL
        WHERE p.org_id = ${ctx.orgId}::uuid AND p.id = ${deal.partyId}::uuid
        LIMIT 1`.execute(ctx.trx),
      sql<{
        id: string;
        number: string | null;
        revision: number;
        status: string;
        expired: boolean;
        total: string;
        valid_until: string;
        sent_at: Date | null;
        first_viewed_at: Date | null;
      }>`
        SELECT q.id,
               q.number,
               q.revision,
               q.status,
               (q.status = 'sent' AND q.valid_until < (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date) AS expired,
               q.total::text AS total,
               q.valid_until::text AS valid_until,
               q.sent_at,
               q.first_viewed_at
        FROM ludy_crm.quote q
        JOIN ludy_kernel.party qp ON qp.org_id = q.org_id AND qp.id = q.party_id
        JOIN ludy_kernel.party dp ON dp.org_id = q.org_id AND dp.id = ${deal.partyId}::uuid
        WHERE q.org_id = ${ctx.orgId}::uuid
          AND q.deal_id = ${deal.id}::uuid
          AND coalesce(qp.duplicate_of, qp.id) = coalesce(dp.duplicate_of, dp.id)
        ORDER BY q.created_at DESC, q.id DESC
        LIMIT 5`.execute(ctx.trx),
      sql<{ id: string; reason: string; since_on: string; snoozed_until: Date | null }>`
        SELECT n.id, n.reason, n.since_on::text AS since_on, n.snoozed_until
        FROM ludy_crm.deal_next_step n
        WHERE n.org_id = ${ctx.orgId}::uuid
          AND n.deal_id = ${deal.id}::uuid
          AND n.status = 'open'
        ORDER BY n.since_on ASC, n.id ASC
        LIMIT 10`.execute(ctx.trx),
      sql<{
        id: string;
        status: DyBundleStatus;
        source_kind: DyBundleSourceKind;
        origin: DyBundleOrigin;
        edited_before_approve: boolean;
        created_at: Date;
        expires_at: Date;
      }>`
        SELECT id, status, source_kind, origin, edited_before_approve, created_at, expires_at
        FROM ludy_crm.dy_action_bundle
        WHERE org_id = ${ctx.orgId}::uuid
          AND deal_id = ${deal.id}::uuid
          AND status <> 'expired'
        ORDER BY created_at DESC, id DESC
        LIMIT 5`.execute(ctx.trx),
      sql<{
        id: string;
        kind: string;
        status: string;
        subject: string | null;
        last_message_at: Date | null;
        last_inbound_at: Date | null;
      }>`
        SELECT c.id, c.kind, c.status, c.subject, c.last_message_at, c.last_inbound_at
        FROM ludy_kernel.conversation c
        LEFT JOIN ludy_kernel.party p ON p.org_id = c.org_id AND p.id = c.party_id
        LEFT JOIN ludy_kernel.party dp ON dp.org_id = c.org_id AND dp.id = ${deal.partyId}::uuid
        WHERE c.org_id = ${ctx.orgId}::uuid
          AND (
            c.id = ${row.source_conversation_id ?? null}::uuid
            OR coalesce(p.duplicate_of, p.id) = coalesce(dp.duplicate_of, dp.id)
          )
        ORDER BY coalesce(c.last_message_at, c.created_at) DESC, c.id DESC
        LIMIT 5`.execute(ctx.trx),
      input.meetingId && meetingsOn
        ? ctx
            .query<{
              meetingSnapshots?: Array<{ id: string; title: string; publishedAt: string; minutesVersion: string }>;
            }>('meetings.mcp.visible_ids', {
              meetingIds: [input.meetingId],
            })
            .catch((error: unknown) => {
              if (error instanceof DomainError && (error.status === 403 || error.status === 404)) {
                return { status: 'recovered' as const };
              }
              throw error;
            })
        : Promise.resolve({ status: 'recovered' as const }),
    ]);

    const partyRow = partyRes.rows[0];
    const party =
      partyRow && !partyRow.erased
        ? {
            id: partyRow.id,
            kind: partyRow.kind,
            name: plainLine(partyRow.name, TEXT_MAX),
            email: partyRow.email_trust === 'unverified' ? null : line(partyRow.email, 254),
            phone: partyRow.phone_trust === 'unverified' ? null : line(partyRow.phone, 40),
          }
        : null;

    return {
      deal,
      party,
      quotes: quotesRes.rows.map((q) => ({
        id: q.id,
        number: q.number,
        revision: q.revision,
        status: q.status,
        expired: q.expired,
        total: q.total,
        validUntil: q.valid_until,
        sentAt: q.sent_at ? iso(q.sent_at) : null,
        firstViewedAt: q.first_viewed_at ? iso(q.first_viewed_at) : null,
      })),
      openNextSteps: stepsRes.rows.map((s) => ({
        id: s.id,
        reason: s.reason,
        sinceOn: s.since_on,
        snoozedUntil: s.snoozed_until ? iso(s.snoozed_until) : null,
      })),
      recentBundles: bundlesRes.rows.map((b) => ({
        id: b.id,
        status: b.status,
        sourceKind: b.source_kind,
        origin: b.origin,
        editedBeforeApprove: b.edited_before_approve,
        createdAt: iso(b.created_at),
        expiresAt: iso(b.expires_at),
      })),
      conversations: convsRes.rows.map((c) => ({
        id: c.id,
        kind: c.kind,
        status: c.status,
        subject: line(c.subject, TEXT_MAX),
        lastMessageAt: c.last_message_at ? iso(c.last_message_at) : null,
        lastInboundAt: c.last_inbound_at ? iso(c.last_inbound_at) : null,
      })),
      publishedMeetings:
        meetingsRes.status === 'ok'
          ? (meetingsRes.value.meetingSnapshots ?? []).map((m) => ({
              id: m.id,
              title: plainLine(m.title, TEXT_MAX),
              publishedAt: m.publishedAt,
              sourceSnapshotToken: computeMcpSourceSnapshotToken({
                orgId: ctx.orgId,
                sourceKind: 'meeting_published',
                scopeId: m.id,
                canonicalVersion: m.minutesVersion,
              }),
            }))
          : [],
      tainted: true,
    };
  },
});

export const MCP_ITEMS_LIST_DEFAULT = 25;
export const MCP_ITEMS_LIST_MAX = 50;

export const zMcpItemsListInput = z.strictObject({
  q: z.string().trim().max(100).optional().describe('Optional case-insensitive filter matching item SKU (code) or name.'),
  limit: z.number().int().min(1).max(MCP_ITEMS_LIST_MAX).default(MCP_ITEMS_LIST_DEFAULT).describe(`How many active items to return (1 to ${MCP_ITEMS_LIST_MAX}, default ${MCP_ITEMS_LIST_DEFAULT}).`),
  cursor: z.strictObject({ sku: z.string().min(1).max(80), id: zId }).optional().describe('The `next` cursor from the previous page.'),
});

export interface McpItemRow {
  id: string;
  sku: string;
  name: string;
  unit: string;
  onHand: string;
  onHandAsOf: string;
  stockStatusNote: 'on_hand_now';
  lastSoldPrice: string | null;
  currency: string | null;
  tainted: true;
}

export interface McpItemsList {
  financeEnabled: boolean;
  asOf: string;
  stockStatusNote: 'on_hand_now';
  items: McpItemRow[];
  next: { sku: string; id: string } | null;
  tainted: true;
}

interface FinanceStockPortResult {
  items: Array<{
    id: string;
    sku: string;
    name: string;
    unit: string;
    onHand: string;
    nameUnique: boolean;
    tainted: true;
  }>;
  asOf: string;
  next: { sku: string; id: string } | null;
  tainted: true;
}

const isFinanceOffError = (error: unknown): boolean =>
  error instanceof DomainError && (error.code === 'MODULE_OFF' || error.code === 'MODULE_DISABLED' || error.code === 'APP_DISABLED');

/**
 * `ludy_items_list`: customer-facing item catalog with provisional on-hand stock and last sold unit price (#6821, ADR-0050 A3).
 * Gated strictly to company grants of owner/admin holding `ludy.engage.write`. Queries Finance via `ctx.query('finance.mcp.stock_items', ...)`
 * only when Finance is installed and enabled (gracefully returning `financeEnabled: false` and empty `items` when off), enriches with CRM
 * `lastSoldPrice` from confirmed sales orders / quotes, and NEVER exposes cost price, purchase price, COGS, or profit margin.
 */
export const mcpItemsList = defineQuery({
  name: 'crm.mcp.items_list',
  input: zMcpItemsListInput,
  access: GRANTORS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<McpItemsList> => {
    requireMcpGrant(ctx, { companyOnly: true, scope: 'ludy.engage.write' });
    const nowIso = new Date().toISOString();
    const financeOn = ctx.installed('finance') && (ctx.appEnabled ? await ctx.appEnabled('finance') : true);
    if (!financeOn) {
      return {
        financeEnabled: false,
        asOf: nowIso,
        stockStatusNote: 'on_hand_now',
        items: [],
        next: null,
        tainted: true,
      };
    }

    let stockRes: Awaited<ReturnType<QueryContext['query']>>;
    try {
      stockRes = await ctx.query<FinanceStockPortResult>('finance.mcp.stock_items', input);
    } catch (error) {
      if (isFinanceOffError(error)) {
        return {
          financeEnabled: false,
          asOf: nowIso,
          stockStatusNote: 'on_hand_now',
          items: [],
          next: null,
          tainted: true,
        };
      }
      throw error;
    }

    if (stockRes.status !== 'ok') {
      return {
        financeEnabled: false,
        asOf: nowIso,
        stockStatusNote: 'on_hand_now',
        items: [],
        next: null,
        tainted: true,
      };
    }

    const stock = stockRes.value as FinanceStockPortResult;
    const prices = await loadLastSoldPrices(
      ctx,
      stock.items.map((item) => ({ id: item.id, name: item.name, unit: item.unit, nameUnique: item.nameUnique })),
    );

    const items: McpItemRow[] = stock.items.map((item) => {
      const sold = prices.get(item.id);
      return {
        id: item.id,
        sku: plainLine(item.sku, 80),
        name: plainLine(item.name, 200),
        unit: plainLine(item.unit, 40),
        onHand: item.onHand,
        onHandAsOf: stock.asOf,
        stockStatusNote: 'on_hand_now',
        lastSoldPrice: sold ? sold.unitPrice : null,
        currency: sold ? plainLine(sold.currency, 10) : null,
        tainted: true,
      };
    });

    return {
      financeEnabled: true,
      asOf: stock.asOf,
      stockStatusNote: 'on_hand_now',
      items,
      next: stock.next,
      tainted: true,
    };
  },
});

// ---- help center articles (#13307, docs/plan/help-center.md Slice 2) ----
// Company-grant read for Dy (`ludy_help_articles_search`, crm.mcp.help_articles): searches published
// Help Center articles only when the org's public Help Center is enabled (never drafts, archived
// articles, or articles in archived collections; zero PII or internal author ids). All org-authored
// text is sanitized via plainLine/plainText and marked `tainted: true`.
export const MCP_HELP_ARTICLES_DEFAULT = 5;
export const MCP_HELP_ARTICLES_MAX = 10;
export const MCP_HELP_ARTICLE_EXCERPT_MAX = 2000;
export const MCP_HELP_ARTICLES_QUERY_MAX = 120;
const MCP_HELP_ARTICLES_SCAN_MAX = 201;

export const zMcpHelpArticlesInput = z.strictObject({
  query: z
    .string()
    .trim()
    .min(1)
    .max(MCP_HELP_ARTICLES_QUERY_MAX)
    .optional()
    .describe('Optional search words (Vietnamese or English, accent-insensitive) matched across title, summary, collection, and body.'),
  collectionSlug: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .optional()
    .describe('Optional active Help Center collection slug to filter by.'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MCP_HELP_ARTICLES_MAX)
    .default(MCP_HELP_ARTICLES_DEFAULT)
    .describe(`How many published articles to return (1 to ${MCP_HELP_ARTICLES_MAX}, default ${MCP_HELP_ARTICLES_DEFAULT}).`),
});

export interface McpHelpArticle {
  id: string;
  slug: string;
  title: string;
  summary: string;
  excerpt: string;
  collectionSlug: string | null;
  collectionTitle: string | null;
  url: string;
  updatedAt: string;
  tainted: true;
}

export interface McpHelpArticles {
  enabled: boolean;
  articles: McpHelpArticle[];
  truncated: boolean;
  tainted: true;
}

const MCP_HELP_EMAIL_RE = /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,120}\.[A-Za-z]{2,24}/g;
const MCP_HELP_PHONE_RE =
  /(?<!\d)(?:\+\d{1,3}[\s.-]?(?:\d[\s.-]?){7,12}|(?:\+84|84|0)(?:[\s.-]?\d){8,10}|\d{3,4}[\s.-]\d{3}[\s.-]\d{3,4})(?!\d)/g;
const MCP_HELP_ORDER_CODE_RE =
  /\b(?:DH|SO|ORD|ORDER|HD|INV|VD|GHN|GHTK|SPX|JNT|VNPOST|VTP)(?:[-_#](?=[A-Z0-9_-]*\d)[A-Z0-9_-]{3,24}|(?=[A-Z0-9]*\d)[A-Z0-9]{3,24})\b/gi;
const MCP_HELP_HASH_CODE_RE = /(?<!#)#(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{3,32}/g;

function stripTrailingSlashes(raw: string): string {
  let out = raw.trim();
  while (out.endsWith('/')) out = out.slice(0, -1);
  return out;
}

function scrubHelpArticleMcpText(raw: string): string {
  return raw
    .replace(MCP_HELP_EMAIL_RE, '[REDACTED_EMAIL]')
    .replace(MCP_HELP_ORDER_CODE_RE, '[REDACTED_CODE]')
    .replace(MCP_HELP_HASH_CODE_RE, '[REDACTED_CODE]')
    .replace(MCP_HELP_PHONE_RE, '[REDACTED_PHONE]');
}

function helpArticleWords(text: string): string[] {
  return text
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .replaceAll('đ', 'd')
    .replaceAll('Đ', 'd')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w !== '');
}

interface McpHelpArticleRow {
  id: string;
  slug: string;
  title: string;
  summary: string;
  body_md: string;
  updated_at: Date | string;
  collection_slug: string | null;
  collection_title: string | null;
}

export const mcpHelpArticles = defineQuery({
  name: 'crm.mcp.help_articles',
  input: zMcpHelpArticlesInput,
  access: GRANTORS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<McpHelpArticles> => {
    requireMcpGrant(ctx, { companyOnly: true });

    const settings = await ctx.trx
      .selectFrom('ludy_crm.help_center_settings')
      .select(['enabled'])
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst();

    if (!settings?.enabled) {
      return { enabled: false, articles: [], truncated: false, tainted: true };
    }

    const rawQuery = input.query === undefined ? '' : input.query.trim();
    const wanted = input.query === undefined ? [] : Array.from(new Set(helpArticleWords(input.query)));
    if (input.query !== undefined && wanted.length === 0) {
      return { enabled: true, articles: [], truncated: false, tainted: true };
    }

    const tenant = await ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select(['slug'])
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirstOrThrow();

    const limit = input.limit ?? MCP_HELP_ARTICLES_DEFAULT;
    const collectionSlug = input.collectionSlug ?? null;
    // Filter inside Postgres using the GIN search index and per-token accent-folded match across
    // collection title + article fields BEFORE bounding rows, so large Help Centers (>200 articles)
    // and queries split across collection title and article content never miss matching articles.
    const { rows } = await sql<McpHelpArticleRow>`
      WITH q_norm AS (
        SELECT
          ludy_kernel.search_fold(${rawQuery}) AS fold,
          ludy_kernel.search_query(${rawQuery}) AS tsq
      )
      SELECT
        a.id,
        a.slug,
        a.title,
        a.summary,
        a.body_md,
        a.updated_at,
        c.slug AS collection_slug,
        c.title AS collection_title
      FROM ludy_crm.help_article a
      CROSS JOIN q_norm q
      LEFT JOIN ludy_crm.help_collection c
        ON c.org_id = a.org_id
       AND c.id = a.collection_id
      WHERE a.org_id = ${ctx.orgId}::uuid
        AND a.status = 'published'
        AND (a.collection_id IS NULL OR c.archived_at IS NULL)
        AND (${collectionSlug}::text IS NULL OR (c.slug = ${collectionSlug}::text AND c.archived_at IS NULL))
        AND (
          q.fold = ''
          OR (q.tsq IS NOT NULL AND a.search @@ q.tsq)
          OR NOT EXISTS (
            SELECT 1
            FROM pg_catalog.unnest(${wanted}::text[]) AS t(w)
            WHERE pg_catalog.strpos(
              ludy_kernel.search_fold(a.title || ' ' || a.summary || ' ' || COALESCE(c.title, '') || ' ' || a.body_md),
              t.w
            ) = 0
          )
        )
      ORDER BY
        CASE
          WHEN q.fold <> '' AND NOT EXISTS (
            SELECT 1
            FROM pg_catalog.unnest(${wanted}::text[]) AS t(w)
            WHERE pg_catalog.strpos(
              ludy_kernel.search_fold(a.title || ' ' || a.summary || ' ' || COALESCE(c.title, '')),
              t.w
            ) = 0
          ) THEN 0
          ELSE 1
        END ASC,
        a.position ASC,
        a.updated_at DESC,
        a.id ASC
      LIMIT ${MCP_HELP_ARTICLES_SCAN_MAX}
    `.execute(ctx.trx);

    const matching =
      wanted.length === 0
        ? rows
        : rows
            .map((r, index) => {
              const headHay = helpArticleWords(`${r.title} ${r.summary} ${r.collection_title ?? ''}`).join(' ');
              const fullHay = `${headHay} ${helpArticleWords(r.body_md).join(' ')}`;
              if (!wanted.every((w) => fullHay.includes(w))) return null;
              const headHits = wanted.filter((w) => headHay.includes(w)).length;
              return { row: r, headHits, index };
            })
            .filter((item): item is { row: McpHelpArticleRow; headHits: number; index: number } => item !== null)
            .sort((a, b) => b.headHits - a.headHits || a.index - b.index)
            .map((item) => item.row);

    const baseOrigin = stripTrailingSlashes(process.env.APP_URL || process.env.PUBLIC_URL || '');
    const orgSlugEnc = encodeURIComponent(tenant.slug);
    const articles: McpHelpArticle[] = matching.slice(0, limit).map((r) => ({
      id: r.id,
      slug: r.slug,
      title: plainLine(scrubHelpArticleMcpText(r.title), 200),
      summary: plainLine(scrubHelpArticleMcpText(r.summary), 400),
      excerpt: plainText(scrubHelpArticleMcpText(r.body_md), MCP_HELP_ARTICLE_EXCERPT_MAX).text,
      collectionSlug: r.collection_slug,
      collectionTitle: r.collection_title === null ? null : plainLine(scrubHelpArticleMcpText(r.collection_title), 120),
      url: `${baseOrigin}/-/help/${orgSlugEnc}/${encodeURIComponent(r.slug)}`,
      updatedAt: iso(r.updated_at),
      tainted: true,
    }));

    return {
      enabled: true,
      articles,
      truncated: matching.length > articles.length || rows.length === MCP_HELP_ARTICLES_SCAN_MAX,
      tainted: true,
    };
  },
});

export const mcpCrmQueries = [mcpDeals, mcpDeal, mcpDealContext, mcpItemsList, mcpQuotes, mcpQuote, mcpQuotePresets, mcpSalesOrders, mcpSalesOrder, mcpBookings, mcpBookingSlots, mcpHelpArticles];
