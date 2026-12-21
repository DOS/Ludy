// SPDX-License-Identifier: AGPL-3.0-only
// finance.sales_order.settlement (#9130, plan cross-app-deep-linking.md section 5.4): the payment status of CRM sales orders as Kế toán's books hold it, for the chip of CRM Deals and the
// CS Inbox. Read only: nothing is posted or stored (no state table), no model is called, and no CRM table is read; the browser passes the order ids it read from CRM.
// - Who: owners, admins and members, a user only, with a whole-books scope (as finance.party.invoice_summary): a partial scope gets SIGNAL_PARTIAL_VIEW_CODE and no amount.
// - invoiced: from the e-invoice draft lines that carry the order (source_kind 'crm.sales_order'): none, draft (none issued), issued (every drafted line issued) or partly.
// - The documents: the sale documents in the books (not voided) of the drafts' buyers whose lines carry the order (purchase_line.source_*, carried when the issued invoice was recorded).
// - openAmount, state, dueDate, estimated, undatedAmount: finance.aging's own rule, through the same loader (loadCustomers): each customer's 131 balance laid over its sales invoices,
//   oldest paid first, each due at the invoice date plus the customer's terms, else the org's; what is left on the order's documents is what the order still owes, so the chip never
//   contradicts the aging card. When the customer also has an undated 131 balance (`customer.receivable.other > 0`, #9257), the item carries `estimated: true` and `undatedAmount`.
// Cost: one read of the draft lines by the unique (org_id, source_kind, source_id, source_line_no) index, one read of the drafts' buyers' sale documents joined to their lines by the
// document key, then the reminders' loader for those customers only, once per legal entity holding one of the documents. At most SALES_ORDER_SETTLEMENT_ORDERS_MAX orders.
import { sql } from 'kysely';
import {
  ORDER_SOURCE_KIND,
  SIGNAL_PARTIAL_VIEW_CODE,
  zSalesOrderSettlement,
  zSalesOrderSettlementInput,
  type SalesOrderSettlement,
  type SalesOrderSettlementItem,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineQuery } from '@ludy/kernel-runtime';
import { Decimal, money } from '@ludy/l10n-vn';
import { canonical } from './domain/money.ts';
import { loadCustomers } from './payment-reminders.ts';
import { databaseToday } from './period-lock.ts';

const STAFF: readonly MemberRole[] = ['owner', 'admin', 'member'];

interface OrderDocument {
  orderId: string;
  documentId: string;
  legalEntityId: string;
  partyId: string;
  total: string;
}

interface OpenOnDocument {
  amountDue: string;
  dueDate: string;
  daysOverdue: number;
}

// What the drafted lines of an order are: no line, none issued, every one issued, or some.
export function invoicedOf(states: readonly string[] | undefined): SalesOrderSettlementItem['invoiced'] {
  if (states === undefined || states.length === 0) return 'none';
  const issued = states.filter((s) => s === 'issued').length;
  if (issued === 0) return 'draft';
  return issued === states.length ? 'issued' : 'partly';
}

// The order's state from its documents, what is still owed on them (the aging's open invoices), and any undated 131 balance on the order's customer(s).
export function settlementOf(
  documentCount: number,
  issuedTotal: InstanceType<typeof Decimal>,
  open: readonly OpenOnDocument[],
  undatedAmount?: InstanceType<typeof Decimal>,
): Pick<SalesOrderSettlementItem, 'openAmount' | 'state' | 'dueDate' | 'estimated' | 'undatedAmount'> {
  if (documentCount === 0) return { openAmount: '0', state: 'not_invoiced', dueDate: null };
  const estimate = undatedAmount?.greaterThan(0) ? { estimated: true, undatedAmount: canonical(undatedAmount) } : {};
  const openAmount = open.reduce((sum, o) => sum.plus(money(o.amountDue)), new Decimal(0));
  if (!openAmount.greaterThan(0)) return { openAmount: '0', state: 'paid', dueDate: null, ...estimate };
  const dueDate = open.map((o) => o.dueDate).sort()[0] ?? null;
  const state = open.some((o) => o.daysOverdue > 0) ? 'overdue' : openAmount.lessThan(issuedTotal) ? 'partly_paid' : 'unpaid';
  return { openAmount: canonical(openAmount), state, dueDate, ...estimate };
}

export const salesOrderSettlementQuery = defineQuery({
  name: 'finance.sales_order.settlement',
  input: zSalesOrderSettlementInput,
  access: STAFF,
  handler: async (ctx, input): Promise<SalesOrderSettlement> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới đọc được tình trạng thu tiền của đơn hàng');
    }
    const { rows: scope } = await sql<{ whole: boolean }>`SELECT coalesce('*' = ANY (ludy_kernel.ctx_le_scope()::text[]), false) AS whole`.execute(ctx.trx);
    if (scope[0]?.whole !== true) {
      throw new DomainError(SIGNAL_PARTIAL_VIEW_CODE, 403, 'Bạn chỉ xem được một phần sổ sách nên chưa đọc được tình trạng thu tiền của đơn hàng');
    }
    // Compared in lower case, answered with the id as the caller sent it (the first spelling of a repeated id).
    const asked = new Map<string, string>();
    for (const id of input.orderIds) if (!asked.has(id.toLowerCase())) asked.set(id.toLowerCase(), id);
    const orderIds = [...asked.keys()];

    // The drafted lines of the orders, with the draft's state.
    const draftLines = await ctx.trx
      .selectFrom('ludy_finance.einvoice_draft_line as l')
      .innerJoin('ludy_finance.einvoice_draft as d', (join) => join.onRef('d.org_id', '=', 'l.org_id').onRef('d.legal_entity_id', '=', 'l.legal_entity_id').onRef('d.id', '=', 'l.draft_id'))
      .select(['l.source_id', 'd.state'])
      .where('l.org_id', '=', ctx.orgId)
      .where('l.source_kind', '=', ORDER_SOURCE_KIND)
      .where('l.source_id', 'in', orderIds)
      .execute();
    const statesByOrder = new Map<string, string[]>();
    for (const r of draftLines) {
      if (r.source_id === null) continue;
      const key = r.source_id.toLowerCase();
      const states = statesByOrder.get(key) ?? [];
      states.push(r.state);
      statesByOrder.set(key, states);
    }

    // The buyers' sale documents in the books whose lines carry one of the orders; a party and the parties marked as its duplicates are one customer.
    const documents: OrderDocument[] = [];
    if (orderIds.length > 0) {
      const asOfFilter =
        input.asOfDate !== undefined
          ? sql`AND d.invoice_date <= ${input.asOfDate}::date
                AND EXISTS (
                  SELECT 1 FROM ludy_finance.journal_entry e
                   WHERE e.org_id = d.org_id
                     AND e.source_type = 'finance.purchase_document'
                     AND e.source_id = d.id
                     AND e.entry_date <= ${input.asOfDate}::date
                )`
          : sql``;
      const { rows } = await sql<{ order_id: string; document_id: string; legal_entity_id: string; party_id: string; total: string }>`
        SELECT DISTINCT pl.source_id AS order_id, d.id AS document_id, d.legal_entity_id, coalesce(x.duplicate_of, x.id) AS party_id, d.total
        FROM ludy_finance.purchase_document d
        JOIN ludy_kernel.party x ON x.org_id = d.org_id AND x.id = d.party_id
        JOIN ludy_finance.purchase_line pl ON pl.org_id = d.org_id AND pl.document_id = d.id
        WHERE d.org_id = ${ctx.orgId}::uuid
          AND d.direction = 'sale'
          AND NOT EXISTS (SELECT 1 FROM ludy_finance.purchase_document_void v WHERE v.org_id = d.org_id AND v.document_id = d.id)
          AND pl.source_kind = ${ORDER_SOURCE_KIND}
          AND pl.source_id = ANY(${sql.val(orderIds)}::uuid[])
          ${asOfFilter}
      `.execute(ctx.trx);
      for (const r of rows) {
        documents.push({ orderId: r.order_id.toLowerCase(), documentId: r.document_id.toLowerCase(), legalEntityId: r.legal_entity_id, partyId: r.party_id, total: r.total });
      }
    }

    // What is still owed on each document, by the aging's own loader, for those customers only and once per legal entity.
    const openByDocument = new Map<string, OpenOnDocument>();
    const undatedByCustomer = new Map<string, InstanceType<typeof Decimal>>();
    if (documents.length > 0) {
      const asOf = input.asOfDate ?? (await databaseToday(ctx.trx));
      const bounds = input.asOfDate !== undefined ? { entriesTo: input.asOfDate } : undefined;
      const parties = [...new Set(documents.map((d) => d.partyId))];
      for (const entity of [...new Set(documents.map((d) => d.legalEntityId))].sort()) {
        for (const customer of await loadCustomers(ctx, entity, asOf, parties, bounds)) {
          for (const inv of customer.receivable.open) {
            openByDocument.set(inv.id.toLowerCase(), { amountDue: inv.amountDue, dueDate: inv.dueDate, daysOverdue: inv.daysOverdue });
          }
          const other = money(customer.receivable.other);
          if (other.greaterThan(0)) {
            undatedByCustomer.set(`${entity.toLowerCase()}:${customer.partyId.toLowerCase()}`, other);
          }
        }
      }
    }

    const items = orderIds.map((orderId): SalesOrderSettlementItem => {
      const mine = documents.filter((d) => d.orderId === orderId);
      const issuedTotal = mine.reduce((sum, d) => sum.plus(money(d.total)), new Decimal(0));
      const open = mine.flatMap((d) => {
        const left = openByDocument.get(d.documentId);
        return left ? [left] : [];
      });
      const customerKeys = new Set(mine.map((d) => `${d.legalEntityId.toLowerCase()}:${d.partyId.toLowerCase()}`));
      let undated = new Decimal(0);
      for (const key of customerKeys) {
        const other = undatedByCustomer.get(key);
        if (other) undated = undated.plus(other);
      }
      return {
        orderId: asked.get(orderId) ?? orderId,
        invoiced: invoicedOf(statesByOrder.get(orderId)),
        issuedTotal: canonical(issuedTotal),
        ...settlementOf(mine.length, issuedTotal, open, undated),
      };
    });
    return zSalesOrderSettlement.parse({ items });
  },
});
