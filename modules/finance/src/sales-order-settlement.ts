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
  zSalesOrderPeriodActivity,
  zSalesOrderPeriodActivityInput,
  zSalesOrderSettlement,
  zSalesOrderSettlementInput,
  type SalesOrderPeriodActivity,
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
  orderBilledTotal: string;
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
      const voidFilter =
        input.asOfDate !== undefined
          ? sql`AND NOT EXISTS (
                  SELECT 1
                    FROM ludy_finance.purchase_document_void v
                    LEFT JOIN ludy_finance.journal_entry rv
                      ON rv.org_id = v.org_id AND rv.id = v.reversal_entry_id
                   WHERE v.org_id = d.org_id
                     AND v.document_id = d.id
                     AND (rv.entry_date IS NULL OR rv.entry_date <= ${input.asOfDate}::date)
                )`
          : sql`AND NOT EXISTS (
                  SELECT 1
                    FROM ludy_finance.purchase_document_void v
                   WHERE v.org_id = d.org_id
                     AND v.document_id = d.id
                )`;
      const { rows } = await sql<{
        order_id: string;
        document_id: string;
        legal_entity_id: string;
        party_id: string;
        total: string;
        order_line_gross: string;
        has_other_lines: boolean;
        doc_line_gross: string;
      }>`
        SELECT
          pl.source_id AS order_id,
          d.id AS document_id,
          d.legal_entity_id,
          coalesce(x.duplicate_of, x.id) AS party_id,
          d.total,
          COALESCE(SUM(pl.amount + pl.vat_amount), 0) AS order_line_gross,
          EXISTS (
            SELECT 1 FROM ludy_finance.purchase_line pl2
             WHERE pl2.org_id = d.org_id
               AND pl2.document_id = d.id
               AND (pl2.source_kind IS DISTINCT FROM ${ORDER_SOURCE_KIND}
                    OR pl2.source_id IS DISTINCT FROM pl.source_id)
          ) AS has_other_lines,
          (
            SELECT COALESCE(SUM(pl3.amount + pl3.vat_amount), 0)
              FROM ludy_finance.purchase_line pl3
             WHERE pl3.org_id = d.org_id
               AND pl3.document_id = d.id
          ) AS doc_line_gross
        FROM ludy_finance.purchase_document d
        JOIN ludy_kernel.party x ON x.org_id = d.org_id AND x.id = d.party_id
        JOIN ludy_finance.purchase_line pl ON pl.org_id = d.org_id AND pl.document_id = d.id
        WHERE d.org_id = ${ctx.orgId}::uuid
          AND d.direction = 'sale'
          ${voidFilter}
          AND pl.source_kind = ${ORDER_SOURCE_KIND}
          AND pl.source_id = ANY(${sql.val(orderIds)}::uuid[])
          ${asOfFilter}
        GROUP BY pl.source_id, d.org_id, d.id, d.legal_entity_id, coalesce(x.duplicate_of, x.id), d.total
      `.execute(ctx.trx);
      for (const r of rows) {
        const docTotal = money(r.total);
        let orderBilled: InstanceType<typeof Decimal>;
        if (!r.has_other_lines) {
          orderBilled = docTotal;
        } else {
          const orderLineGross = money(r.order_line_gross);
          const docLineGross = money(r.doc_line_gross);
          if (docLineGross.greaterThan(0) && docLineGross.lessThan(docTotal)) {
            orderBilled = docTotal.mul(orderLineGross).div(docLineGross).toDecimalPlaces(4);
          } else {
            orderBilled = orderLineGross;
          }
          if (orderBilled.lessThan(0)) orderBilled = new Decimal(0);
          if (orderBilled.greaterThan(docTotal)) orderBilled = docTotal;
        }
        documents.push({
          orderId: r.order_id.toLowerCase(),
          documentId: r.document_id.toLowerCase(),
          legalEntityId: r.legal_entity_id,
          partyId: r.party_id,
          total: r.total,
          orderBilledTotal: canonical(orderBilled),
        });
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
      let orderBreakdown: Pick<SalesOrderSettlementItem, 'orderBilledTotal' | 'orderOpenAmount'> = {};
      if (input.includeOrderBilledTotal === true) {
        const orderBilledTotal = mine.reduce((sum, d) => sum.plus(money(d.orderBilledTotal)), new Decimal(0));
        let orderOpen = new Decimal(0);
        for (const d of mine) {
          const left = openByDocument.get(d.documentId);
          if (!left) continue;
          const docTotal = money(d.total);
          const docOrderBilled = money(d.orderBilledTotal);
          if (!docTotal.greaterThan(0) || !docOrderBilled.greaterThan(0)) continue;
          const share = money(left.amountDue).mul(docOrderBilled).div(docTotal).toDecimalPlaces(4);
          orderOpen = orderOpen.plus(share.greaterThan(docOrderBilled) ? docOrderBilled : share);
        }
        orderBreakdown = {
          orderBilledTotal: canonical(orderBilledTotal),
          orderOpenAmount: canonical(orderOpen),
        };
      }
      return {
        orderId: asked.get(orderId) ?? orderId,
        invoiced: invoicedOf(statesByOrder.get(orderId)),
        issuedTotal: canonical(issuedTotal),
        ...orderBreakdown,
        ...settlementOf(mine.length, issuedTotal, open, undated),
      };
    });
    return zSalesOrderSettlement.parse({ items });
  },
});

export const salesOrderPeriodActivityQuery = defineQuery({
  name: 'finance.sales_order.period_activity',
  input: zSalesOrderPeriodActivityInput,
  access: STAFF,
  handler: async (ctx, input): Promise<SalesOrderPeriodActivity> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới đọc được danh sách đơn hàng phát sinh thu tiền');
    }
    if (input.fromDate > input.toDate) {
      throw new DomainError('VALIDATION', 422, 'Ngày bắt đầu không được lớn hơn ngày kết thúc');
    }
    const { rows: scope } = await sql<{ whole: boolean }>`SELECT coalesce('*' = ANY (ludy_kernel.ctx_le_scope()::text[]), false) AS whole`.execute(ctx.trx);
    if (scope[0]?.whole !== true) {
      throw new DomainError(SIGNAL_PARTIAL_VIEW_CODE, 403, 'Bạn chỉ xem được một phần sổ sách nên chưa đọc được tình trạng thu tiền của đơn hàng');
    }
    const excludeIds = input.excludeOrderIds ?? [];
    const excludeFilter =
      excludeIds.length > 0 ? sql`AND NOT (pl.source_id = ANY(${sql.val(excludeIds)}::uuid[]))` : sql``;
    const afterFilter =
      input.afterOrderId !== undefined ? sql`AND pl.source_id::text > ${input.afterOrderId}` : sql``;
    const { rows } = await sql<{ order_id: string }>`
      WITH active_customers AS (
        SELECT DISTINCT coalesce(p.duplicate_of, p.id) AS canonical_party_id
        FROM ludy_finance.journal_entry e
        JOIN ludy_finance.journal_line jl
          ON jl.org_id = e.org_id AND jl.entry_id = e.id
        JOIN ludy_kernel.party p
          ON p.org_id = jl.org_id AND p.id = jl.party_id
        WHERE e.org_id = ${ctx.orgId}::uuid
          AND e.legal_entity_id = ${input.legalEntityId}::uuid
          AND e.entry_date >= ${input.fromDate}::date
          AND e.entry_date <= ${input.toDate}::date
          AND jl.account_code LIKE '131%'
          AND jl.credit > 0
      )
      SELECT DISTINCT pl.source_id::text AS order_id
      FROM ludy_finance.purchase_document d
      JOIN ludy_kernel.party x
        ON x.org_id = d.org_id AND x.id = d.party_id
      JOIN ludy_finance.purchase_line pl
        ON pl.org_id = d.org_id AND pl.document_id = d.id
      WHERE d.org_id = ${ctx.orgId}::uuid
        AND d.legal_entity_id = ${input.legalEntityId}::uuid
        AND d.direction = 'sale'
        AND d.invoice_date <= ${input.toDate}::date
        AND NOT EXISTS (
          SELECT 1
            FROM ludy_finance.purchase_document_void v
            LEFT JOIN ludy_finance.journal_entry rv
              ON rv.org_id = v.org_id AND rv.id = v.reversal_entry_id
           WHERE v.org_id = d.org_id
             AND v.document_id = d.id
             AND (rv.entry_date IS NULL OR rv.entry_date <= ${input.toDate}::date)
        )
        AND pl.source_kind = ${ORDER_SOURCE_KIND}
        AND pl.source_id IS NOT NULL
        ${excludeFilter}
        ${afterFilter}
        AND EXISTS (
          SELECT 1 FROM ludy_finance.journal_entry e_doc
           WHERE e_doc.org_id = d.org_id
             AND e_doc.source_type = 'finance.purchase_document'
             AND e_doc.source_id = d.id
             AND e_doc.entry_date <= ${input.toDate}::date
        )
        AND (
          EXISTS (
            SELECT 1 FROM ludy_finance.journal_entry e_in
             WHERE e_in.org_id = d.org_id
               AND e_in.source_type = 'finance.purchase_document'
               AND e_in.source_id = d.id
               AND e_in.entry_date >= ${input.fromDate}::date
               AND e_in.entry_date <= ${input.toDate}::date
          )
          OR coalesce(x.duplicate_of, x.id) IN (SELECT canonical_party_id FROM active_customers)
        )
      ORDER BY pl.source_id::text ASC
      LIMIT ${input.limit + 1}
    `.execute(ctx.trx);
    const truncated = rows.length > input.limit;
    const orderIds = rows.slice(0, input.limit).map((r) => r.order_id);
    return zSalesOrderPeriodActivity.parse({ orderIds, truncated });
  },
});
