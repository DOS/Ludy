// SPDX-License-Identifier: AGPL-3.0-only
// Vy's brief before a meeting (#3543, plan docs/plan/meetings.md row L7, builds on the series of #3542). One short page for a meeting of a series that is coming up (a calendar event of the
// member's own agenda) or that the member is looking at: what was decided at the last meeting, what is still open, and where the customer stands.
//
// The FACTS are read by code, as the member (row security on every one): the decisions of the previous meeting of the series, only when the member read it; the series' open items of #3542;
// the customer linked to the meeting (or, for a meeting not yet recorded, to the previous one) and that customer's open deals with their stage, read through the CRM module's own queries. They work
// with AI off. Vy's two or three sentences are an extra on top, written from the numbered facts only, every sentence citing facts, and code refuses a sentence whose figure no cited fact writes.
//
// This file holds the shapes and the pure numbering both sides use (the model call is in packages/agent, the page in apps/app). No model call, database or network access here.
import { z } from 'zod';
import { zAskStatus } from './meeting-ask.ts';
import { zSeriesOpenItem } from './meetings.ts';
import { zonedDate } from './calendar.ts';
import { zId } from './schemas.ts';

export const BRIEF_DECISIONS_MAX = 8;
export const BRIEF_ITEMS_MAX = 10;
export const BRIEF_DEALS_MAX = 5;
export const BRIEF_BILLS_MAX = 3;
export const BRIEF_PAYABLE_CURRENCIES_MAX = 5;
export const BRIEF_SUPPLIER_LINES_MAX = 1 + BRIEF_BILLS_MAX;
export const BRIEF_INVOICES_MAX = 3;
export const BRIEF_RECEIVABLE_LINES_MAX = 1 + BRIEF_INVOICES_MAX;
export const BRIEF_CONTRACTS_MAX = 3;
export const BRIEF_OBLIGATIONS_MAX = 3;
export const BRIEF_SIGN_OBLIGATION_ITEMS_MAX = 3;
export const BRIEF_SIGN_LINES_MAX = BRIEF_CONTRACTS_MAX + BRIEF_OBLIGATIONS_MAX;
// What goes to the model, and what it may write: two to three sentences ("Vy's two- or three-line summary").
export const BRIEF_LINES_MAX =
  BRIEF_DECISIONS_MAX +
  BRIEF_ITEMS_MAX +
  BRIEF_DEALS_MAX +
  BRIEF_SUPPLIER_LINES_MAX +
  BRIEF_RECEIVABLE_LINES_MAX +
  BRIEF_SIGN_LINES_MAX;
export const BRIEF_SENTENCES_MAX = 3;
export const BRIEF_SENTENCE_CHARS_MAX = 400;
// What one brief is expected to use (one short call over at most 37 short facts), for the cost shown before the member asks. An estimate, not a promise: the meter records what the provider reports.
export const BRIEF_ESTIMATE = { inputTokens: 1_800, outputTokens: 300 } as const;

// The page is for a meeting the member reads, or for a calendar event of their own agenda (a meeting not recorded yet): exactly one of the two.
export const zBriefTarget = z
  .strictObject({ meetingId: zId.nullable().default(null), agendaId: zId.nullable().default(null) })
  .refine((v) => (v.meetingId === null) !== (v.agendaId === null), { message: 'Give a meeting or a calendar event, not both and not neither' });
export type BriefTarget = z.infer<typeof zBriefTarget>;

// The status and the start take nothing but the deployment's switches: the same answer as for asking across meetings (whether Vy may be used now, and why not).
export const zBriefEmpty = z.strictObject({});
export const zBriefStatus = zAskStatus;
export type BriefStatus = z.infer<typeof zBriefStatus>;

export const zBriefDeal = z.strictObject({
  id: zId,
  title: z.string(),
  // The pipeline stage's name as the CRM module gives it.
  stage: z.string(),
  // A decimal string (never a JS number); null for a deal with no amount yet.
  amount: z.string().regex(/^\d+(?:\.\d+)?$/).nullable(),
  expectedClose: z.string().nullable(),
});
export type BriefDeal = z.infer<typeof zBriefDeal>;

export const zBriefSupplierPayableTotal = z.strictObject({
  currency: z.string().min(1).max(10),
  amount: z.string().regex(/^\d+(?:\.\d+)?$/),
});
export type BriefSupplierPayableTotal = z.infer<typeof zBriefSupplierPayableTotal>;

export const zBriefSupplierBill = z.strictObject({
  id: zId,
  number: z.string().max(100),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  total: z.string().regex(/^\d+(?:\.\d+)?$/),
  currency: z.string().min(1).max(10),
  paid: z.boolean(),
});
export type BriefSupplierBill = z.infer<typeof zBriefSupplierBill>;

export const zBriefSupplier = z.strictObject({
  partyId: zId,
  payableCount: z.number().int().min(0),
  payableTotals: z.array(zBriefSupplierPayableTotal).max(BRIEF_PAYABLE_CURRENCIES_MAX),
  omittedCurrencyCount: z.number().int().min(0).default(0),
  oldestPayableDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
  recentBills: z.array(zBriefSupplierBill).max(BRIEF_BILLS_MAX),
});
export type BriefSupplier = z.infer<typeof zBriefSupplier>;

export const zBriefSupplierSummaryInput = z.strictObject({ partyId: zId });
export type BriefSupplierSummaryInput = z.infer<typeof zBriefSupplierSummaryInput>;
export const zBriefSupplierSummaryOutput = z.strictObject({ supplier: zBriefSupplier.nullable() });
export type BriefSupplierSummaryOutput = z.infer<typeof zBriefSupplierSummaryOutput>;

export const zBriefReceivableInvoice = z.strictObject({
  id: zId,
  number: z.string().max(100),
  issuedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  dueOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  total: z.string().regex(/^\d+(?:\.\d+)?$/),
  currency: z.string().min(1).max(10),
  status: z.enum(['paid', 'open', 'overdue']),
});
export type BriefReceivableInvoice = z.infer<typeof zBriefReceivableInvoice>;

export const zBriefReceivable = z.strictObject({
  partyId: zId,
  openCount: z.number().int().min(0),
  overdueCount: z.number().int().min(0),
  openTotals: z.array(zBriefSupplierPayableTotal).max(BRIEF_PAYABLE_CURRENCIES_MAX),
  overdueTotals: z.array(zBriefSupplierPayableTotal).max(BRIEF_PAYABLE_CURRENCIES_MAX),
  omittedCurrencyCount: z.number().int().min(0).default(0),
  oldestOverdueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
  lastPaidDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
  recentInvoices: z.array(zBriefReceivableInvoice).max(BRIEF_INVOICES_MAX),
});
export type BriefReceivable = z.infer<typeof zBriefReceivable>;

export const zBriefCustomerSummaryInput = z.strictObject({ partyId: zId });
export type BriefCustomerSummaryInput = z.infer<typeof zBriefCustomerSummaryInput>;
export const zBriefCustomerSummaryOutput = z.strictObject({ receivable: zBriefReceivable.nullable() });
export type BriefCustomerSummaryOutput = z.infer<typeof zBriefCustomerSummaryOutput>;

export const zBriefSignContract = z.strictObject({
  id: zId,
  title: z.string().max(300),
  status: z.enum(['sent', 'in_progress', 'completed']),
  signedCount: z.number().int().min(0),
  signerCount: z.number().int().min(0),
  expiresAt: z.string().nullable(),
  completedAt: z.string().nullable(),
});
export type BriefSignContract = z.infer<typeof zBriefSignContract>;

export const zBriefSignObligationItem = z.strictObject({
  id: z.string().max(80),
  title: z.string().max(300),
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
  overdue: z.boolean(),
});
export type BriefSignObligationItem = z.infer<typeof zBriefSignObligationItem>;

export const zBriefSignObligation = z.strictObject({
  envelopeId: zId,
  title: z.string().max(300),
  expiryDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
  renewalNoticeDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
  autoRenew: z.boolean(),
  contractValue: z.string().regex(/^\d+(?:\.\d+)?$/).nullable(),
  currency: z.string().min(1).max(10),
  pendingCount: z.number().int().min(0),
  overdueCount: z.number().int().min(0),
  pendingItems: z.array(zBriefSignObligationItem).max(BRIEF_SIGN_OBLIGATION_ITEMS_MAX),
});
export type BriefSignObligation = z.infer<typeof zBriefSignObligation>;

export const zBriefSign = z.strictObject({
  partyId: zId,
  contracts: z.array(zBriefSignContract).max(BRIEF_CONTRACTS_MAX),
  obligations: z.array(zBriefSignObligation).max(BRIEF_OBLIGATIONS_MAX),
});
export type BriefSign = z.infer<typeof zBriefSign>;

export const zBriefSignSummaryInput = z.strictObject({ partyId: zId });
export type BriefSignSummaryInput = z.infer<typeof zBriefSignSummaryInput>;
export const zBriefSignSummaryOutput = z.strictObject({ sign: zBriefSign.nullable() });
export type BriefSignSummaryOutput = z.infer<typeof zBriefSignSummaryOutput>;

export const zBriefFacts = z.strictObject({
  // The latest earlier meeting of the series that the caller reads, or null (no series, nothing earlier, or one the caller did not read: nothing of it, not even that it exists, is told).
  previous: z.strictObject({ meetingId: zId, title: z.string(), startedAt: z.string() }).nullable(),
  // The published decisions of that meeting.
  decisions: z.array(z.string()).max(BRIEF_DECISIONS_MAX),
  // The open items of the series (#3542): accepted ones with a task still open, and the ones nobody accepted as "chưa giao".
  items: z.array(zSeriesOpenItem).max(BRIEF_ITEMS_MAX),
  // The customer or supplier linked to the meeting, else to the previous meeting of the series, and their open deals (none when the deployment has no CRM module).
  customer: z.strictObject({ partyId: zId, name: z.string() }).nullable(),
  deals: z.array(zBriefDeal).max(BRIEF_DEALS_MAX),
  // Unpaid payables and the last 3 purchase bills when the linked party is a supplier and the caller reads Finance.
  supplier: zBriefSupplier.nullable().default(null),
  // Open/overdue receivables and the last 3 sales invoices when the linked party is a customer and the caller reads Finance.
  receivable: zBriefReceivable.nullable().default(null),
  // Matched active/completed eSign contracts and confirmed obligations when the sign module is enabled and the caller is a sign writer.
  sign: zBriefSign.nullable().default(null),
  // Nothing to say: no decision, no open item, no open deal and no supplier/receivable/eSign facts. The page then shows no brief at all.
  empty: z.boolean(),
  // What the caps left out, present only when something was (#7309): how many more decisions and open items there are than listed, and whether the customer has more open deals than the first BRIEF_DEALS_MAX.
  omitted: z.strictObject({ decisions: z.number().int().min(0), items: z.number().int().min(0), moreDeals: z.boolean() }).optional(),
});
export type BriefFacts = z.infer<typeof zBriefFacts>;

// The state of Vy's words: `written` (at least one sentence kept), `none` (nothing to write from, or no sentence held up), `failed` (the call could not be used, a fixed code).
export const BRIEF_STATES = ['written', 'none', 'failed'] as const;
export const zBriefSentence = z.strictObject({
  text: z.string().min(1).max(BRIEF_SENTENCE_CHARS_MAX),
  // The numbers (from 1) of the facts the sentence cites, as `briefLines` numbers them.
  facts: z.array(z.number().int().min(1).max(BRIEF_LINES_MAX)).min(1).max(6),
});
export type BriefSentence = z.infer<typeof zBriefSentence>;
/**
 * A short key of the texts of a numbered fact list (two FNV-1a lanes, 16 hex characters): an answer carries the key of the lines it was written from and the page compares it with the key of the lines it shows,
 * so a citation that now points at another fact is noticed even when the count did not change (#7311). A hint for a warning, not a security check; pure, no clock, no crypto.
 */
export function factsKeyOf(texts: readonly string[]): string {
  let a = 0x811c9dc5;
  let b = 0x9e3779b9;
  for (let i = 0; i < texts.length; i += 1) {
    const text = `${i + 1}\u0000${texts[i] ?? ''}\u0001`;
    for (let j = 0; j < text.length; j += 1) {
      const code = text.charCodeAt(j);
      a = Math.imul(a ^ code, 0x01000193) >>> 0;
      b = Math.imul(b ^ ((code << 1) | 1), 0x85ebca6b) >>> 0;
      b = (b ^ (b >>> 13)) >>> 0;
    }
  }
  return a.toString(16).padStart(8, '0') + b.toString(16).padStart(8, '0');
}
export const zFactsKey = z.string().regex(/^[0-9a-f]{16}$/);

export const zBriefAnswer = z.strictObject({
  state: z.enum(BRIEF_STATES),
  errorCode: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/).nullable(),
  sentences: z.array(zBriefSentence).max(BRIEF_SENTENCES_MAX),
  // How many sentences code removed for want of a valid citation, a quoted phrase or a figure the cited facts hold.
  dropped: z.number().int().min(0).max(100),
  // The key of the numbered facts the answer was written from (`factsKeyOf`), for the page to compare with its own lines; absent on a failure and on an answer from before the key existed.
  factsKey: zFactsKey.optional(),
});
export type BriefAnswer = z.infer<typeof zBriefAnswer>;

export const DAILY_BRIEF_MEETINGS_MAX = 5;
export const DAILY_BRIEF_WINDOW_HOURS_MAX = 26;
export const zDailyBriefFactsInput = z
  .strictObject({
    from: z.iso.datetime({ offset: true }),
    to: z.iso.datetime({ offset: true }),
    connectionIds: z.array(zId).max(20).optional(),
    agendaId: zId.optional(),
  })
  .refine(
    (v) => {
      const fromMs = Date.parse(v.from);
      const toMs = Date.parse(v.to);
      return Number.isFinite(fromMs) && Number.isFinite(toMs) && toMs > fromMs && toMs - fromMs <= DAILY_BRIEF_WINDOW_HOURS_MAX * 3_600_000;
    },
    { message: 'Briefing window must be positive and at most 26 hours' },
  );
export type DailyBriefFactsInput = z.infer<typeof zDailyBriefFactsInput>;
export const zDailyBriefItem = z.strictObject({
  agendaId: zId,
  meetingId: zId.nullable(),
  startsAt: z.string(),
  brief: zBriefFacts,
  crmChecked: z.boolean(),
  sourceKey: z.string().regex(/^[0-9a-f]{64}$/),
});
export type DailyBriefItem = z.infer<typeof zDailyBriefItem>;
export const zDailyBriefFacts = z.strictObject({
  items: z.array(zDailyBriefItem).max(DAILY_BRIEF_MEETINGS_MAX),
});
export type DailyBriefFacts = z.infer<typeof zDailyBriefFacts>;

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// The numbered facts
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

// Where a fact comes from, so the page can link to it: the previous meeting (a decision or an item), a deal, a supplier, a customer receivable, or an eSign envelope.
export type BriefSource =
  | { type: 'meeting'; id: string }
  | { type: 'deal'; id: string }
  | { type: 'supplier'; id: string }
  | { type: 'receivable'; id: string }
  | { type: 'envelope'; id: string };
export interface BriefLine {
  // Counting from 1: the number a sentence cites.
  n: number;
  kind:
    | 'decision'
    | 'item'
    | 'deal'
    | 'supplier_payable'
    | 'supplier_bill'
    | 'customer_receivable'
    | 'customer_invoice'
    | 'sign_contract'
    | 'sign_obligation';
  // The fact as the model is given it (English words around the data, which stays as people wrote it).
  text: string;
  // For an open item, a deal, an eSign contract and a confirmed obligation: the title a person typed, as it sits in `text`, given on its own so a check reads what a person wrote and never parses the words and parts code wraps around it.
  title?: string;
  source: BriefSource;
}

const TEXT_CHARS = 300;
const VN = 'Asia/Ho_Chi_Minh';

/** The Vietnam calendar day (YYYY-MM-DD) of an ISO instant: a day a task is due is 00:00 there, which is the evening of the day before in UTC, so a plain slice of the instant is a day early. */
export const vnDateOf = (iso: string): string => zonedDate(VN, Date.parse(iso));

/**
 * The owner a fact line names for an open item (#7315): the one the page shows, so a sentence of Vy's never names someone the page does not. The drafted name, unless the task has since moved to another
 * seat holder (then no owner is named) or sits with a seat nobody holds (then the seat's title, as the page shows it). Empty when nobody is named.
 */
export const briefItemOwner = (item: { who: string; whoUserId: string | null; assigneeSeat: string | null; whoMoved?: boolean | undefined }): string => {
  if (item.whoMoved === true) return '';
  if (item.whoUserId === null && item.assigneeSeat !== null) return item.assigneeSeat;
  return item.who;
};
/** The day an open item is due, as the page shows it and the model is given it: the live task's due day when it has one (it is what the task says now), else the day said in the meeting. */
export const briefItemDue = (item: { due: string | null; whenDate: string | null }): string | null => (item.due !== null ? vnDateOf(item.due) : item.whenDate);
const oneLine = (value: string, max: number): string => Array.from(value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, ' ').trim()).slice(0, max).join('');
// The piece of a line a person typed, as `oneLine` writes it into the line: none when it is empty or absent (the line writes nothing of it, or writes the empty text).
const typedPieces = (value: string | null | undefined, max: number): string[] => {
  const piece = value === null || value === undefined ? '' : oneLine(value, max);
  return piece === '' ? [] : [piece];
};
// A decimal string with the integer part grouped by dots, the way amounts are written here ("15.000.000"); a fraction of zeros is dropped and any other fraction kept as it is. No arithmetic.
export function groupedAmount(amount: string): string {
  const [whole = '0', fraction = ''] = amount.split('.');
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return /^0*$/.test(fraction) ? grouped : `${grouped},${fraction}`;
}
const STATUS_TEXT: Record<string, string> = { todo: 'to do', in_progress: 'in progress', waiting: 'waiting', in_review: 'in review' };

/**
 * The facts of a brief as numbered lines, in a fixed order (decisions, open items, open deals, supplier payables and recent bills, customer receivables and recent sales invoices, eSign contracts and confirmed obligations), each with its source.
 * The model is given exactly these lines, a sentence cites their numbers, and the page lists the same lines: so a citation can only name a fact the member can see. Pure.
 */
export function briefLines(facts: BriefFacts): BriefLine[] {
  return builtLines(facts).map((built, index) => {
    const line = { ...built };
    delete line.typed;
    return { ...line, n: index + 1 };
  });
}

/**
 * For each line of `briefLines`, in the same order, the pieces of its text a person typed (#11333), or undefined for a line that has none: for a payable, a receivable, an eSign contract and a confirmed obligation, the party's
 * name, the contract or obligation title and the titles of its pending items, each as it sits in the line's `text`, in the order they sit there. These lines write counts in a fixed grammar ("signed: A of B", "N open invoices",
 * "N overdue"...) and a name or a title that writes the same words must label no count: the check of a sentence reads the labels from what code wrote around these pieces. Server side only (kept out of `BriefLine`, which the
 * page and the mobile app build the same): the checks of the brief take it, the model is never given it. Pure.
 */
export function briefTypedPieces(facts: BriefFacts): Array<string[] | undefined> {
  return builtLines(facts).map((line) => line.typed);
}

// The lines of a brief before they are numbered, with the typed pieces of the ones that have them.
function builtLines(facts: BriefFacts): Array<Omit<BriefLine, 'n'> & { typed?: string[] }> {
  const lines: Array<Omit<BriefLine, 'n'> & { typed?: string[] }> = [];
  if (facts.previous) {
    const source: BriefSource = { type: 'meeting', id: facts.previous.meetingId };
    for (const decision of facts.decisions) lines.push({ kind: 'decision', text: `Decision of the last meeting: ${oneLine(decision, TEXT_CHARS)}`, source });
    for (const item of facts.items) {
      const owner = oneLine(briefItemOwner(item), 100);
      const parts = [
        item.assigned ? 'accepted as a task' : 'not given to anyone yet',
        ...(owner !== '' ? [`owner: ${owner}`] : []),
        ...(briefItemDue(item) !== null ? [`due: ${briefItemDue(item)}`] : []),
        ...(item.taskStatus !== null ? [`status: ${STATUS_TEXT[item.taskStatus] ?? item.taskStatus}`] : []),
      ];
      const title = oneLine(item.title, TEXT_CHARS);
      lines.push({ kind: 'item', text: `Open item: ${title} (${parts.join('; ')})`, title, source });
    }
  }
  for (const deal of facts.deals) {
    const parts = [`stage: ${oneLine(deal.stage, 100)}`, ...(deal.amount !== null ? [`amount: ${groupedAmount(deal.amount)} VND`] : []), ...(deal.expectedClose !== null ? [`expected close: ${deal.expectedClose}`] : [])];
    const who = facts.customer ? ` for ${oneLine(facts.customer.name, 100)}` : '';
    const title = oneLine(deal.title, TEXT_CHARS);
    lines.push({ kind: 'deal', text: `Open deal${who}: ${title} (${parts.join('; ')})`, title, source: { type: 'deal', id: deal.id } });
  }
  if (facts.supplier !== null) {
    const supplierSource: BriefSource = { type: 'supplier', id: facts.supplier.partyId };
    const who = facts.customer ? ` for ${oneLine(facts.customer.name, 100)}` : '';
    if (facts.supplier.payableCount > 0 && facts.supplier.payableTotals.length > 0) {
      const totals = facts.supplier.payableTotals.map((t) => `${groupedAmount(t.amount)} ${oneLine(t.currency, 10)}`).join(', ');
      const omitted = facts.supplier.omittedCurrencyCount;
      const parts = [
        totals,
        ...(omitted > 0 ? [`+${omitted} other ${omitted === 1 ? 'currency' : 'currencies'}`] : []),
        `${facts.supplier.payableCount} unpaid ${facts.supplier.payableCount === 1 ? 'bill' : 'bills'}`,
        ...(facts.supplier.oldestPayableDate !== null ? [`since ${facts.supplier.oldestPayableDate}`] : []),
      ];
      lines.push({ kind: 'supplier_payable', text: `Supplier payable${who}: ${parts.join('; ')}`, typed: typedPieces(facts.customer?.name, 100), source: supplierSource });
    }
    for (const bill of facts.supplier.recentBills.slice(0, BRIEF_BILLS_MAX)) {
      const num = oneLine(bill.number, 60);
      const parts = [
        ...(num !== '' ? [`number: ${num}`] : []),
        `date: ${bill.date}`,
        `total: ${groupedAmount(bill.total)} ${oneLine(bill.currency, 10)}`,
        bill.paid ? 'paid' : 'unpaid',
      ];
      lines.push({ kind: 'supplier_bill', text: `Recent supplier bill${who}: ${parts.join('; ')}`, source: supplierSource });
    }
  }
  if (facts.receivable !== null) {
    const receivableSource: BriefSource = { type: 'receivable', id: facts.receivable.partyId };
    const who = facts.customer ? ` for ${oneLine(facts.customer.name, 100)}` : '';
    if (facts.receivable.openCount > 0 && facts.receivable.openTotals.length > 0) {
      const totals = facts.receivable.openTotals.map((t) => `${groupedAmount(t.amount)} ${oneLine(t.currency, 10)}`).join(', ');
      const omitted = facts.receivable.omittedCurrencyCount;
      const overdueTotals =
        facts.receivable.overdueCount > 0 && facts.receivable.overdueTotals.length > 0
          ? `overdue: ${facts.receivable.overdueTotals.map((t) => `${groupedAmount(t.amount)} ${oneLine(t.currency, 10)}`).join(', ')}`
          : null;
      const parts = [
        totals,
        ...(omitted > 0 ? [`+${omitted} other ${omitted === 1 ? 'currency' : 'currencies'}`] : []),
        `${facts.receivable.openCount} open ${facts.receivable.openCount === 1 ? 'invoice' : 'invoices'}`,
        ...(facts.receivable.overdueCount > 0 ? [`${facts.receivable.overdueCount} overdue`] : []),
        ...(overdueTotals !== null ? [overdueTotals] : []),
        ...(facts.receivable.oldestOverdueDate !== null ? [`oldest overdue due: ${facts.receivable.oldestOverdueDate}`] : []),
        ...(facts.receivable.lastPaidDate !== null ? [`last paid: ${facts.receivable.lastPaidDate}`] : []),
      ];
      lines.push({ kind: 'customer_receivable', text: `Customer receivable${who}: ${parts.join('; ')}`, typed: typedPieces(facts.customer?.name, 100), source: receivableSource });
    }
    for (const inv of facts.receivable.recentInvoices.slice(0, BRIEF_INVOICES_MAX)) {
      const num = oneLine(inv.number, 60);
      const parts = [
        ...(num !== '' ? [`number: ${num}`] : []),
        `issued: ${inv.issuedOn}`,
        `due: ${inv.dueOn}`,
        `total: ${groupedAmount(inv.total)} ${oneLine(inv.currency, 10)}`,
        inv.status,
      ];
      lines.push({ kind: 'customer_invoice', text: `Recent sales invoice${who}: ${parts.join('; ')}`, source: receivableSource });
    }
  }
  if (facts.sign !== null) {
    const who = facts.customer ? ` for ${oneLine(facts.customer.name, 100)}` : '';
    for (const contract of facts.sign.contracts.slice(0, BRIEF_CONTRACTS_MAX)) {
      const statusText = contract.status === 'in_progress' ? 'in progress' : contract.status;
      const parts = [
        statusText,
        `signed: ${contract.signedCount} of ${contract.signerCount}`,
        ...(contract.expiresAt !== null && contract.status !== 'completed' ? [`expires: ${vnDateOf(contract.expiresAt)}`] : []),
        ...(contract.completedAt !== null && contract.status === 'completed' ? [`completed: ${vnDateOf(contract.completedAt)}`] : []),
      ];
      const title = oneLine(contract.title, TEXT_CHARS);
      lines.push({
        kind: 'sign_contract',
        text: `eSign contract${who}: ${title} (${parts.join('; ')})`,
        title,
        typed: [...typedPieces(facts.customer?.name, 100), ...typedPieces(contract.title, TEXT_CHARS)],
        source: { type: 'envelope', id: contract.id },
      });
    }
    for (const obl of facts.sign.obligations.slice(0, BRIEF_OBLIGATIONS_MAX)) {
      const parts: string[] = [];
      if (obl.contractValue !== null) {
        parts.push(`value: ${groupedAmount(obl.contractValue)} ${oneLine(obl.currency, 10)}`);
      }
      if (obl.expiryDate !== null) {
        parts.push(`expires: ${obl.expiryDate}`);
      }
      if (obl.renewalNoticeDate !== null) {
        parts.push(`renewal notice: ${obl.renewalNoticeDate}`);
      }
      if (obl.autoRenew) {
        parts.push('auto-renew');
      }
      if (obl.pendingCount > 0) {
        parts.push(
          `${obl.pendingCount} pending ${obl.pendingCount === 1 ? 'obligation' : 'obligations'}${obl.overdueCount > 0 ? ` (${obl.overdueCount} overdue)` : ''}`,
        );
      }
      const typedItems: string[] = [];
      for (const item of obl.pendingItems.slice(0, BRIEF_SIGN_OBLIGATION_ITEMS_MAX)) {
        const due = item.dueDate !== null ? ` due ${item.dueDate}${item.overdue ? ' overdue' : ''}` : '';
        parts.push(`${oneLine(item.title, 100)}${due}`);
        typedItems.push(...typedPieces(item.title, 100));
      }
      const title = oneLine(obl.title, TEXT_CHARS);
      lines.push({
        kind: 'sign_obligation',
        text: `Confirmed obligation${who}: ${title} (${parts.length > 0 ? parts.join('; ') : 'confirmed'})`,
        title,
        typed: [...typedPieces(facts.customer?.name, 100), ...typedPieces(obl.title, TEXT_CHARS), ...typedItems],
        source: { type: 'envelope', id: obl.envelopeId },
      });
    }
  }
  return lines.slice(0, BRIEF_LINES_MAX);
}
