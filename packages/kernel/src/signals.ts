// SPDX-License-Identifier: AGPL-3.0-only
// The first rule that joins two apps (docs/plan/vy.md, capability C4, slice V4): a deal won with no sales invoice after 7 days, shown on Home as a
// flag. The kernel owns the join and the rule; each line owns its own read (the signals contract of @ludy/kernel-contract signals.ts):
//   - Engage's CRM answers `crm.signals.won_deals`: the won deals the member can open;
//   - Accounting answers `finance.signals.sales`: the parties with a sales invoice the member can open, and the date of the latest one.
// Both run through ctx.query, in the member's own transaction and role, so each line's own rules decide what the member sees and no table of either
// app is read here. The two sides meet only by the shared party id.
//
// Slice V5 adds two more rules, the same way: an overdue sales receivable whose party still has an open deal (`kernel.signals.receivable_with_open_deal`), and a
// supplier's bank account changed while a payment to that supplier is waiting (`kernel.signals.supplier_bank_changed`, severity `block`, which is never dropped
// silently: see its comment).
//
// Rule 4 (#3124, #7235) adds the fourth: a customer conversation unanswered past its reply window (24 hours) whose contact has an open deal (`kernel.signals.conversation_unanswered`).
// For a browser session the inbox answers `kernel.conversation.signals_unanswered` (ids and a moment, no text); for a whole-org company MCP grant it calls the dedicated read-only
// `kernel.mcp.signals_unanswered` query (#7235, owner decision 2026-12-14 Option B) while keeping `kernel.conversation.*` out of MCP scope. A partial-scope company grant refuses with
// `SIGNAL_PARTIAL_VIEW` (`partial`), and a member-bound grant stays `unavailable` (`not_available`), never an empty "all clear".
//
// Fail closed: with no answer from either side (its read is not registered yet, its module is off, it refuses the member's role, or its answer does
// not match the contract) the rule shows nothing. A member who cannot read the invoices gets no item, never one claiming "no invoice" because it could
// not look. Nothing is written, no model is called, and no text crosses: the item is a message key with a number of days, the deal's amount and a link.
import { z } from 'zod';
import {
  CONTACT_ATTENTION_HOME_MAX,
  CRM_ATTENTION_SIGNALS_READ,
  CRM_OPEN_DEALS_SIGNALS_READ,
  CRM_WON_DEALS_SIGNALS_READ,
  CONVERSATION_REPLY_WINDOW_HOURS,
  CONVERSATION_UNANSWERED_SIGNALS_READ,
  FINANCE_OVERDUE_RECEIVABLES_SIGNALS_READ,
  FINANCE_SALES_SIGNALS_READ,
  FINANCE_SUPPLIER_BANK_CHANGES_SIGNALS_READ,
  FINANCE_SUPPLIER_PAYMENTS_WAITING_SIGNALS_READ,
  OVERDUE_RECEIVABLE_MIN_DAYS,
  SIGNALS_MAX_CRM,
  SIGNAL_PARTIAL_VIEW_CODE,
  SIGN_OPENED_SIGNALS_READ,
  SUPPLIER_BANK_CHANGE_DAYS,
  WON_DEAL_NO_INVOICE_DAYS,
  vietnamToday,
  zCrmAttentionSignals,
  zCrmOpenDealSignals,
  zCrmWonDealSignals,
  zConversationUnansweredSignals,
  zFinanceOverdueReceivableSignals,
  zFinanceSalesSignals,
  zFinanceSupplierBankChangeSignals,
  zFinanceSupplierPaymentsWaitingSignals,
  zSignOpenedSignals,
  type TodayItem,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { MCP_CONVERSATION_UNANSWERED_SIGNALS_READ } from './conversation-signals.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
// Items one read lists; the rest are one grouped item with their count (a read groups before it lists).
export const SIGNAL_ITEMS_MAX = 20;

export const DEAL_WITHOUT_INVOICE_READ = 'kernel.signals.deal_without_invoice';
export const RECEIVABLE_WITH_OPEN_DEAL_READ = 'kernel.signals.receivable_with_open_deal';
export const SUPPLIER_BANK_CHANGED_READ = 'kernel.signals.supplier_bank_changed';
export const CONVERSATION_UNANSWERED_READ = 'kernel.signals.conversation_unanswered';
export const CONTACT_ATTENTION_READ = 'kernel.signals.contact_attention';

// The start (Vietnam time) of the day a win turns 7 days old.
const dueAt = (wonOn: string): string => `${new Date(Date.parse(`${wonOn}T00:00:00Z`) + WON_DEAL_NO_INVOICE_DAYS * DAY_MS).toISOString().slice(0, 10)}T00:00:00+07:00`;

// Whole days from one Vietnam calendar day to a later one.
const daysBetween = (from: string, to: string): number => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);

// What one line's signals read gave: its rows, nothing to join (not registered, module off, or a refusal: no right to see, a view that is only partial), or an
// answer outside the contract (a bug of that line, which is not the same as "nothing").
type Signals<T> = { status: 'ok'; rows: T } | { status: 'unavailable' } | { status: 'partial' } | { status: 'broken' };

async function readSignals<T>(ctx: QueryContext, name: string, schema: z.ZodType<T>, input: unknown = {}): Promise<Signals<T>> {
  let answer;
  try {
    answer = await ctx.query<unknown>(name, input);
  } catch (error) {
    // Thrown before any SQL, so the transaction is still usable. Anything else (a database error) may have left it unusable and fails the answer.
    if (error instanceof DomainError) return error.code === SIGNAL_PARTIAL_VIEW_CODE ? { status: 'partial' } : { status: 'unavailable' };
    throw error;
  }
  if (answer.status !== 'ok') return { status: 'unavailable' };
  const parsed = schema.safeParse(answer.value);
  return parsed.success ? { status: 'ok', rows: parsed.data } : { status: 'broken' };
}

// What one rule found, and whether it could look: `ok` it looked at everything it needs, `partial` a line refused because the caller sees only part of its books (an entity
// scope narrower than the org), `unavailable` a line has no read registered, refuses the caller, or answered outside its contract. The pull tool of an AI app (kernel.mcp.signals)
// reports it, so an empty list of items is never mistaken for "all clear" when a check could not be made; Home ignores it as before.
export type RuleStatus = 'ok' | 'partial' | 'unavailable';
export interface RuleCheck {
  items: TodayItem[];
  status: RuleStatus;
}
const statusOf = (got: Signals<unknown>): RuleStatus => (got.status === 'partial' ? 'partial' : 'unavailable');

// Memoize crm.signals.open_deals within a single read-only transaction (keyed by ctx.trx) so cross-app signal rules
// that share it (receivable_with_open_deal, conversation_unanswered, contact_attention) execute it at most once (#8385).
type CrmOpenDealSignals = z.infer<typeof zCrmOpenDealSignals>;
const openDealsMemo = new WeakMap<object, Promise<Signals<CrmOpenDealSignals>>>();

function readOpenDealsSignals(ctx: QueryContext): Promise<Signals<CrmOpenDealSignals>> {
  const trx = ctx.trx;
  if (typeof trx !== 'object' || trx === null) {
    return readSignals(ctx, CRM_OPEN_DEALS_SIGNALS_READ, zCrmOpenDealSignals);
  }
  const existing = openDealsMemo.get(trx);
  if (existing) return existing;
  const promise = readSignals(ctx, CRM_OPEN_DEALS_SIGNALS_READ, zCrmOpenDealSignals);
  openDealsMemo.set(trx, promise);
  return promise;
}

export async function checkDealWithoutInvoice(ctx: QueryContext, now?: () => Date): Promise<RuleCheck> {
  const deals = await readSignals(ctx, CRM_WON_DEALS_SIGNALS_READ, zCrmWonDealSignals);
  if (deals.status !== 'ok') return { items: [], status: statusOf(deals) };
  if (deals.rows.length === 0) return { items: [], status: 'ok' };
  // Finance is asked about the parties of these deals only (ids, no text), so a row cap on its side cannot hide an invoiced customer.
  const partyIds = [...new Set(deals.rows.map((d) => d.partyId))];
  const sales = await readSignals(ctx, FINANCE_SALES_SIGNALS_READ, zFinanceSalesSignals, { partyIds });
  if (sales.status !== 'ok') return { items: [], status: statusOf(sales) };
  const today = vietnamToday(now?.() ?? new Date());
  // The latest sale date per party, whatever the number of rows a party comes in.
  const lastSale = new Map<string, string>();
  for (const s of sales.rows) if ((lastSale.get(s.partyId) ?? '') < s.lastSaleOn) lastSale.set(s.partyId, s.lastSaleOn);
  const due = deals.rows
    .map((deal) => ({ deal, days: daysBetween(deal.wonOn, today) }))
    // Won long enough ago, and no sales invoice of the party dated on or after the day it was won (an older invoice is another sale).
    .filter(({ deal, days }) => days >= WON_DEAL_NO_INVOICE_DAYS && !((lastSale.get(deal.partyId) ?? '') >= deal.wonOn))
    .sort((a, b) => b.days - a.days || (a.deal.dealId < b.deal.dealId ? -1 : 1));
  const items: TodayItem[] = due.slice(0, SIGNAL_ITEMS_MAX).map(({ deal, days }) => ({
    kind: 'flag',
    app: 'crm',
    id: `signal:won-deal-no-invoice:${deal.dealId}`,
    title: { key: 'signals.wonDealNoInvoice', params: { days } },
    amount: deal.amount,
    currency: 'VND',
    severity: 'warn',
    // The day it became due: Home sorts a flag by the nearer dueAt, so the most overdue deal comes first and the grouped item (no dueAt) last.
    dueAt: dueAt(deal.wonOn),
    href: '/deals',
  }));
  const rest = due.length - items.length;
  if (rest > 0) {
    items.push({ kind: 'flag', app: 'crm', id: 'signal:won-deal-no-invoice:more', title: { key: 'signals.wonDealNoInvoiceMore', params: { count: rest } }, count: rest, severity: 'warn', href: '/deals' });
  }
  return { items, status: 'ok' };
}

export function dealWithoutInvoiceQuery(options: { now?: () => Date } = {}) {
  return defineQuery({
    name: DEAL_WITHOUT_INVOICE_READ,
    input: z.strictObject({}),
    access: ALL,
    // An AI app the owner or an admin connected may run this rule (ADR-0051, #2975, step S3): it only joins the signals reads, each of which declares the scope too, and returns ids, days and amounts as message keys.
    mcp: { scope: 'ludy.read' },
    handler: async (ctx): Promise<TodayItem[]> => (await checkDealWithoutInvoice(ctx, options.now)).items,
  });
}

// Rule 2 (V5): an overdue sales receivable whose party still has an open deal. Engage lists the open deals the member can open; Accounting is asked about those
// parties only and lists the ones with a receivable past its due date. One flag per party (a party with several open deals is one item), the overdue total as
// its amount, `dueAt` the oldest due date so the longest overdue comes first. It is acted on in the deal (the sale is still open), so the item is the CRM's.
export async function checkReceivableWithOpenDeal(ctx: QueryContext, now?: () => Date): Promise<RuleCheck> {
  const deals = await readOpenDealsSignals(ctx);
  if (deals.status !== 'ok') return { items: [], status: statusOf(deals) };
  if (deals.rows.length === 0) return { items: [], status: 'ok' };
  const partyIds = [...new Set(deals.rows.map((d) => d.partyId))];
  const receivables = await readSignals(ctx, FINANCE_OVERDUE_RECEIVABLES_SIGNALS_READ, zFinanceOverdueReceivableSignals, { partyIds });
  if (receivables.status !== 'ok') return { items: [], status: statusOf(receivables) };
  const today = vietnamToday(now?.() ?? new Date());
  // Only the parties of the open deals (a row for another party is ignored); the contract allows one row per party.
  const wanted = new Set(partyIds);
  const byParty = new Map<string, { oldestDueOn: string; amount: string }>();
  for (const r of receivables.rows) if (wanted.has(r.partyId)) byParty.set(r.partyId, { oldestDueOn: r.oldestDueOn, amount: r.amount });
  const due = [...byParty.entries()]
    .map(([partyId, r]) => ({ partyId, ...r, days: daysBetween(r.oldestDueOn, today) }))
    .filter((r) => r.days >= OVERDUE_RECEIVABLE_MIN_DAYS)
    .sort((a, b) => b.days - a.days || (a.partyId < b.partyId ? -1 : 1));
  const items: TodayItem[] = due.slice(0, SIGNAL_ITEMS_MAX).map((r) => ({
    kind: 'flag',
    app: 'crm',
    id: `signal:overdue-receivable-open-deal:${r.partyId}`,
    title: { key: 'signals.overdueReceivableOpenDeal', params: { days: r.days } },
    amount: r.amount,
    currency: 'VND',
    severity: 'warn',
    dueAt: `${r.oldestDueOn}T00:00:00+07:00`,
    href: '/deals',
  }));
  const rest = due.length - items.length;
  if (rest > 0) {
    items.push({ kind: 'flag', app: 'crm', id: 'signal:overdue-receivable-open-deal:more', title: { key: 'signals.overdueReceivableOpenDealMore', params: { count: rest } }, count: rest, severity: 'warn', href: '/deals' });
  }
  return { items, status: 'ok' };
}

export function receivableWithOpenDealQuery(options: { now?: () => Date } = {}) {
  return defineQuery({
    name: RECEIVABLE_WITH_OPEN_DEAL_READ,
    input: z.strictObject({}),
    access: ALL,
    // An AI app the owner or an admin connected may run this rule (ADR-0051, #2975, step S3): it only joins the signals reads, each of which declares the scope too, and returns ids, days and amounts as message keys.
    mcp: { scope: 'ludy.read' },
    handler: async (ctx): Promise<TodayItem[]> => (await checkReceivableWithOpenDeal(ctx, options.now)).items,
  });
}

// Rule 3 (V5): a supplier's bank account changed (in the last SUPPLIER_BANK_CHANGE_DAYS days) while a payment to that supplier is waiting, for approval or already
// scheduled. This is a payment-fraud signal, so it is `block` and it is never dropped silently:
//   - the bank-change read answers first. A member with no right to it (it refuses, or is not registered) gets nothing: they cannot see the change either;
//   - for the suppliers it lists, Accounting is asked about their waiting payments. A supplier with one gives a `block` item;
//   - a PARTIAL view of the changes themselves (SIGNAL_PARTIAL_VIEW, an entity scope narrower than the org) gives one `warn` item saying the check is incomplete;
//   - if that second read cannot answer (it refuses because the member's view of the supplier's payments is partial, or it is not registered), the member HAS seen
//     a changed account and cannot see its payments, so the answer is one `warn` item saying the payments could not be checked, never an empty list;
//   - an answer outside the contract, from either read, is a bug of that line: it is logged and the read fails (`SIGNAL_CONTRACT_BROKEN`), so Home counts it in
//     `failed` instead of showing a quiet "all clear".
export async function checkSupplierBankChanged(ctx: QueryContext, options: { now?: () => Date; log?: Pick<Console, 'error'> } = {}): Promise<RuleCheck> {
  const log = options.log ?? console;
  const broken = (read: string): DomainError => {
    log.error(`[signals] ${read} answered outside the signals contract`);
    return new DomainError('SIGNAL_CONTRACT_BROKEN', 500, 'A signals read answered outside its contract');
  };
  const changes = await readSignals(ctx, FINANCE_SUPPLIER_BANK_CHANGES_SIGNALS_READ, zFinanceSupplierBankChangeSignals);
  if (changes.status === 'broken') throw broken(FINANCE_SUPPLIER_BANK_CHANGES_SIGNALS_READ);
  if (changes.status === 'unavailable') return { items: [], status: 'unavailable' };
  // A partial view of the changes (an entity scope narrower than the org): the member may be missing a changed account, so they are told, never given nothing.
  if (changes.status === 'partial') {
    return {
      items: [{ kind: 'flag', app: 'finance', id: 'signal:supplier-bank-changed:partial', title: { key: 'signals.supplierBankChangedPartial' }, severity: 'warn', href: '/inbox' }],
      status: 'partial',
    };
  }
  const today = vietnamToday(options.now?.() ?? new Date());
  // The suppliers that changed an account inside the window. A change dated in the future (a clock a little ahead, an effective date) counts as today: the rule
  // must not fail open on it.
  const changedOn = new Map<string, string>();
  for (const c of changes.rows) {
    const age = Math.max(0, daysBetween(c.changedOn, today));
    if (age <= SUPPLIER_BANK_CHANGE_DAYS) changedOn.set(c.partyId, c.changedOn);
  }
  if (changedOn.size === 0) return { items: [], status: 'ok' };
  // At most 500 (the contract's cap on the changes read, which is also the payments read's input cap): none is cut.
  const partyIds = [...changedOn.keys()];
  const payments = await readSignals(ctx, FINANCE_SUPPLIER_PAYMENTS_WAITING_SIGNALS_READ, zFinanceSupplierPaymentsWaitingSignals, { partyIds });
  if (payments.status === 'broken') throw broken(FINANCE_SUPPLIER_PAYMENTS_WAITING_SIGNALS_READ);
  if (payments.status === 'unavailable' || payments.status === 'partial') {
    // Not checked: say so, once, with how many suppliers changed their account.
    return {
      items: [{ kind: 'flag', app: 'finance', id: 'signal:supplier-bank-changed:unchecked', title: { key: 'signals.supplierBankChangedUnchecked', params: { count: partyIds.length } }, count: partyIds.length, severity: 'warn', href: '/inbox' }],
      status: statusOf(payments),
    };
  }
  const wanted = new Set(partyIds);
  const waiting = new Map<string, { count: number; amount: string }>();
  for (const p of payments.rows) if (wanted.has(p.partyId)) waiting.set(p.partyId, { count: p.count, amount: p.amount });
  const hits = [...waiting.entries()]
    .map(([partyId, w]) => ({ partyId, ...w, days: Math.max(0, daysBetween(changedOn.get(partyId) as string, today)) }))
    .sort((a, b) => a.days - b.days || (a.partyId < b.partyId ? -1 : 1));
  const items: TodayItem[] = hits.slice(0, SIGNAL_ITEMS_MAX).map((h) => ({
    kind: 'flag',
    app: 'finance',
    id: `signal:supplier-bank-changed:${h.partyId}`,
    title: { key: 'signals.supplierBankChanged', params: { days: h.days, count: h.count } },
    count: h.count,
    amount: h.amount,
    currency: 'VND',
    severity: 'block',
    href: '/inbox',
  }));
  const rest = hits.length - items.length;
  if (rest > 0) {
    items.push({ kind: 'flag', app: 'finance', id: 'signal:supplier-bank-changed:more', title: { key: 'signals.supplierBankChangedMore', params: { count: rest } }, count: rest, severity: 'block', href: '/inbox' });
  }
  return { items, status: 'ok' };
}

export function supplierBankChangedQuery(options: { now?: () => Date; log?: Pick<Console, 'error'> } = {}) {
  return defineQuery({
    name: SUPPLIER_BANK_CHANGED_READ,
    input: z.strictObject({}),
    access: ALL,
    // An AI app the owner or an admin connected may run this rule (ADR-0051, #2975, step S3): it only joins the signals reads, each of which declares the scope too, and returns ids, days and amounts as message keys.
    mcp: { scope: 'ludy.read' },
    handler: async (ctx): Promise<TodayItem[]> => (await checkSupplierBankChanged(ctx, options)).items,
  });
}

// Rule 4 (#3124, #7235): a customer conversation unanswered past its reply window, on an open deal. Engage's open deals give the parties; the inbox is asked about those parties only and
// answers, for each, the thread that has waited longest and since when. One flag per contact (a contact with several open deals or threads is one item), `dueAt` the moment the wait
// crossed the window so the longest wait comes first on Home, and a link to that thread in Hộp thư. The item carries a key and a number of hours: no message, no name, no channel.
//
// For a browser user it calls `kernel.conversation.signals_unanswered`; for a company MCP grant (`mcp.kind !== 'member'`) it calls `kernel.mcp.signals_unanswered` (#7235), which enforces
// whole-org scope (`SIGNAL_PARTIAL_VIEW` on narrower scope -> `partial`); a member-bound grant stays `unavailable` (`not_available`). A line with no answer gives no item and a status that says it could not check.
export async function checkConversationUnanswered(ctx: QueryContext, now?: () => Date): Promise<RuleCheck> {
  const isMcp = ctx.actor.type === 'user' && ctx.actor.mcp !== undefined;
  if (isMcp && ctx.actor.mcp?.kind === 'member') return { items: [], status: 'unavailable' };
  const deals = await readOpenDealsSignals(ctx);
  if (deals.status !== 'ok') return { items: [], status: statusOf(deals) };
  if (deals.rows.length === 0) return { items: [], status: 'ok' };
  const partyIds = [...new Set(deals.rows.map((d) => d.partyId))];
  const readName = isMcp ? MCP_CONVERSATION_UNANSWERED_SIGNALS_READ : CONVERSATION_UNANSWERED_SIGNALS_READ;
  const waiting = await readSignals(ctx, readName, zConversationUnansweredSignals, { partyIds });
  if (waiting.status !== 'ok') return { items: [], status: statusOf(waiting) };
  const nowMs = (now?.() ?? new Date()).getTime();
  const wanted = new Set(partyIds);
  const due = waiting.rows
    .filter((r) => wanted.has(r.partyId))
    .map((r) => ({ ...r, sinceMs: Date.parse(r.since) }))
    // Waited at least the whole window. A moment in the future (a clock a little ahead) never fires.
    .filter((r) => nowMs - r.sinceMs >= CONVERSATION_REPLY_WINDOW_HOURS * HOUR_MS)
    .sort((a, b) => a.sinceMs - b.sinceMs || (a.partyId < b.partyId ? -1 : 1));
  const items: TodayItem[] = due.slice(0, SIGNAL_ITEMS_MAX).map((r) => ({
    kind: 'flag',
    app: 'conversations',
    id: `signal:conversation-unanswered:${r.partyId}`,
    title: { key: 'signals.conversationUnanswered', params: { hours: Math.floor((nowMs - r.sinceMs) / HOUR_MS) } },
    severity: 'warn',
    dueAt: new Date(r.sinceMs + CONVERSATION_REPLY_WINDOW_HOURS * HOUR_MS).toISOString(),
    href: `/social/inbox?c=${r.conversationId}`,
  }));
  const rest = due.length - items.length;
  if (rest > 0) {
    items.push({ kind: 'flag', app: 'conversations', id: 'signal:conversation-unanswered:more', title: { key: 'signals.conversationUnansweredMore', params: { count: rest } }, count: rest, severity: 'warn', href: '/social/inbox?status=new' });
  }
  return { items, status: 'ok' };
}

export function conversationUnansweredQuery(options: { now?: () => Date } = {}) {
  return defineQuery({
    name: CONVERSATION_UNANSWERED_READ,
    input: z.strictObject({}),
    access: ALL,
    // Declared to an AI app like the other rules (ADR-0051, #2975, #7235): runs for a whole-org company grant via `kernel.mcp.signals_unanswered`, refuses with SIGNAL_PARTIAL_VIEW on narrower scope and FORBIDDEN for a member-bound grant.
    mcp: { scope: 'ludy.read' },
    handler: async (ctx): Promise<TodayItem[]> => {
      const found = await checkConversationUnanswered(ctx, options.now);
      if (ctx.actor.type === 'user' && ctx.actor.mcp !== undefined && found.status !== 'ok') {
        throw new DomainError(
          found.status === 'partial' ? SIGNAL_PARTIAL_VIEW_CODE : 'FORBIDDEN',
          403,
          found.status === 'partial'
            ? 'Bạn chỉ xem được một phần tổ chức nên chưa kiểm tra được hội thoại chờ trả lời'
            : 'Chỉ khách MCP của công ty mới đọc được cảnh báo hội thoại chờ trả lời',
        );
      }
      return found.items;
    },
  });
}

const CONTACT_ATTENTION_TITLE_KEYS: Record<
  'quote_viewed' | 'quote_expiring' | 'quote_unanswered' | 'customer_replied' | 'envelope_opened' | 'invoice_overdue',
  string
> = {
  quote_viewed: 'signals.contactAttention.quoteViewed',
  quote_expiring: 'signals.contactAttention.quoteExpiring',
  quote_unanswered: 'signals.contactAttention.quoteUnanswered',
  customer_replied: 'signals.contactAttention.customerReplied',
  envelope_opened: 'signals.contactAttention.envelopeOpened',
  invoice_overdue: 'signals.contactAttention.invoiceOverdue',
};

// Rule 5 (#4994 SG2): Home's newest contact attention items across CRM attention reads, opened eSign envelopes,
// and overdue receivables joined by canonical party id. One batched read per source, one item per contact (newest
// wins), capped at CONTACT_ATTENTION_HOME_MAX (5) newest-first.
// Human Home omits overdue invoices or opened envelopes fail-closed when Finance or eSign is unavailable or partial;
// over MCP (`ludy_signals`), any restricted or unavailable source still emits available items while marking
// `contact_attention` unchecked so an empty or partial answer never reads as all clear.
export async function checkContactAttention(ctx: QueryContext, now?: () => Date): Promise<RuleCheck> {
  const [crmAttention, signOpened, openDeals] = await Promise.all([
    readSignals(ctx, CRM_ATTENTION_SIGNALS_READ, zCrmAttentionSignals),
    readSignals(ctx, SIGN_OPENED_SIGNALS_READ, zSignOpenedSignals),
    readOpenDealsSignals(ctx),
  ]);

  const candidateSet = new Set<string>();
  const pushCandidate = (partyId: string) => {
    if (candidateSet.size < SIGNALS_MAX_CRM) candidateSet.add(partyId);
  };
  if (crmAttention.status === 'ok') {
    for (const r of crmAttention.rows) pushCandidate(r.partyId);
  }
  if (signOpened.status === 'ok') {
    for (const r of signOpened.rows) pushCandidate(r.partyId);
  }
  if (openDeals.status === 'ok') {
    for (const r of openDeals.rows) pushCandidate(r.partyId);
  }

  const partyIds = [...candidateSet];
  const receivables =
    partyIds.length > 0
      ? await readSignals(ctx, FINANCE_OVERDUE_RECEIVABLES_SIGNALS_READ, zFinanceOverdueReceivableSignals, { partyIds })
      : ({ status: 'ok', rows: [] } as const);

  const sources = [crmAttention, signOpened, openDeals, receivables];
  const status: RuleStatus = sources.some((s) => s.status === 'partial')
    ? 'partial'
    : sources.some((s) => s.status !== 'ok')
      ? 'unavailable'
      : 'ok';

  const today = vietnamToday(now?.() ?? new Date());
  type CandidateEvent = {
    partyId: string;
    kind: keyof typeof CONTACT_ATTENTION_TITLE_KEYS;
    eventAt: string;
    eventMs: number;
    days?: number;
  };
  const newestByParty = new Map<string, CandidateEvent>();
  const consider = (cand: CandidateEvent) => {
    const prev = newestByParty.get(cand.partyId);
    if (!prev || cand.eventMs > prev.eventMs || (cand.eventMs === prev.eventMs && cand.kind < prev.kind)) {
      newestByParty.set(cand.partyId, cand);
    }
  };

  if (crmAttention.status === 'ok') {
    for (const r of crmAttention.rows) {
      consider({
        partyId: r.partyId,
        kind: r.kind,
        eventAt: r.eventAt,
        eventMs: Date.parse(r.eventAt),
      });
    }
  }
  if (signOpened.status === 'ok') {
    for (const r of signOpened.rows) {
      consider({
        partyId: r.partyId,
        kind: 'envelope_opened',
        eventAt: r.openedAt,
        eventMs: Date.parse(r.openedAt),
      });
    }
  }
  if (receivables.status === 'ok') {
    for (const r of receivables.rows) {
      if (!candidateSet.has(r.partyId)) continue;
      const days = daysBetween(r.oldestDueOn, today);
      if (days < OVERDUE_RECEIVABLE_MIN_DAYS) continue;
      const overdueAt = `${r.oldestDueOn}T00:00:00+07:00`;
      consider({
        partyId: r.partyId,
        kind: 'invoice_overdue',
        eventAt: overdueAt,
        eventMs: Date.parse(overdueAt),
        days,
      });
    }
  }

  const ordered = [...newestByParty.values()]
    .sort((a, b) => b.eventMs - a.eventMs || (a.partyId < b.partyId ? -1 : a.partyId > b.partyId ? 1 : 0))
    .slice(0, CONTACT_ATTENTION_HOME_MAX);

  const items: TodayItem[] = ordered.map((r) => ({
    kind: 'flag',
    app: 'crm',
    id: `signal:contact-attention:${r.kind}:${r.partyId}`,
    title:
      r.kind === 'invoice_overdue'
        ? { key: CONTACT_ATTENTION_TITLE_KEYS.invoice_overdue, params: { days: r.days ?? OVERDUE_RECEIVABLE_MIN_DAYS } }
        : { key: CONTACT_ATTENTION_TITLE_KEYS[r.kind] },
    severity: 'warn',
    dueAt: r.eventAt,
    href: `/contacts?c=${r.partyId}`,
  }));

  return { items, status };
}

export function contactAttentionQuery(options: { now?: () => Date } = {}) {
  return defineQuery({
    name: CONTACT_ATTENTION_READ,
    input: z.strictObject({}),
    access: ALL,
    mcp: { scope: 'ludy.read' },
    handler: async (ctx): Promise<TodayItem[]> => {
      const found = await checkContactAttention(ctx, options.now);
      if (ctx.actor.type === 'user' && ctx.actor.mcp !== undefined && found.status !== 'ok') {
        throw new DomainError(
          found.status === 'partial' ? SIGNAL_PARTIAL_VIEW_CODE : 'FORBIDDEN',
          403,
          found.status === 'partial'
            ? 'Bạn chỉ xem được một phần dữ liệu nên chưa kiểm tra đủ danh sách cần chú ý'
            : 'Không thể đọc đủ dữ liệu cần chú ý qua kết nối này',
        );
      }
      return found.items;
    },
  });
}
