// SPDX-License-Identifier: AGPL-3.0-only
// Validation of explicit per-invoice VND allocations carried on cash/bank vouchers (#9193).
// Checked when a voucher proposal is prepared and again under the party and document advisory locks when approved,
// so two pending proposals from different bank lines cannot both allocate the same open invoice amount.
import { sql } from 'kysely';
import { isInflow, levelOneAccount, type VoucherInvoiceAllocation, type VoucherType } from '@ludy/kernel-contract';
import { DomainError, type QueryContext } from '@ludy/kernel-runtime';
import { Decimal, money } from '@ludy/l10n-vn';
import { prefixConditionSql } from './account-prefix-sql.ts';
import { openInvoices, type MultiMatchInvoiceRow } from './domain/bank-multi-match.ts';
import { settledFxAmountsByDocument } from './fx-settlement.ts';
import { namedPaymentsByDocument, namedReceiptsByDocument } from './named-receipts.ts';

export async function validateVoucherInvoiceAllocations(
  ctx: QueryContext,
  params: {
    type: VoucherType;
    date: string;
    legalEntityId: string;
    partyGroupId: string | null;
    lines: ReadonlyArray<{ account: string; amount: string; fxSettlement?: unknown }>;
    invoiceAllocations: readonly VoucherInvoiceAllocation[];
  },
): Promise<void> {
  const { invoiceAllocations } = params;
  if (invoiceAllocations.length === 0) return;

  if (!params.partyGroupId) {
    throw new DomainError('INVOICE_ALLOCATION_INVALID', 422, 'Phân bổ hóa đơn cần chọn đối tượng (khách hàng hoặc nhà cung cấp)', {
      problems: ['PARTY_REQUIRED'],
    });
  }

  const seen = new Set<string>();
  let allocTotal = money(0);
  for (const a of invoiceAllocations) {
    const key = a.documentId.toLowerCase();
    if (seen.has(key)) {
      throw new DomainError('INVOICE_ALLOCATION_INVALID', 422, 'Mỗi hóa đơn chỉ được phân bổ một lần trên cùng chứng từ', {
        problems: ['DUPLICATE_ALLOCATION'],
      });
    }
    seen.add(key);
    allocTotal = allocTotal.plus(money(a.amount));
  }

  const inflow = isInflow(params.type);
  const direction: 'sale' | 'purchase' = inflow ? 'sale' : 'purchase';
  const controlPrefix = inflow ? '131' : '331';

  const controlLineTotal = params.lines.reduce(
    (sum, line) => (levelOneAccount(line.account) === controlPrefix && line.fxSettlement === undefined ? sum.plus(money(line.amount)) : sum),
    money(0),
  );
  if (allocTotal.greaterThan(controlLineTotal)) {
    throw new DomainError('INVOICE_ALLOCATION_INVALID', 422, 'Tổng số tiền phân bổ hóa đơn vượt quá số tiền hạch toán công nợ 131/331 trên chứng từ', {
      problems: ['EXCEEDS_CONTROL_LINES'],
    });
  }

  const requestedIds = [...seen];
  const targetDocs = await ctx.trx
    .selectFrom('ludy_finance.purchase_document as d')
    .innerJoin('ludy_kernel.party as x', (join) => join.onRef('x.org_id', '=', 'd.org_id').onRef('x.id', '=', 'd.party_id'))
    .leftJoin('ludy_finance.purchase_document_void as v', (join) => join.onRef('v.org_id', '=', 'd.org_id').onRef('v.document_id', '=', 'd.id'))
    .select(['d.id', 'd.invoice_series', 'd.invoice_number', 'd.invoice_date', 'd.total', 'd.currency'])
    .where('d.org_id', '=', ctx.orgId)
    .where('d.id', 'in', requestedIds)
    .where('d.legal_entity_id', '=', params.legalEntityId)
    .where(sql<boolean>`coalesce(x.duplicate_of, x.id) = ${params.partyGroupId}::uuid`)
    .where('d.direction', '=', direction)
    .where(sql<boolean>`pg_catalog.upper(pg_catalog.btrim(d.currency)) = 'VND'`)
    .where('d.total', '>', '0')
    .where('d.invoice_date', '<=', params.date)
    .where('v.document_id', 'is', null)
    .where(
      sql<boolean>`exists (select 1 from ludy_finance.journal_entry je where je.org_id = d.org_id and je.source_type = 'finance.purchase_document' and je.source_id = d.id and je.reverses_entry_id is null and je.entry_date <= ${params.date}::date)`,
    )
    .execute();

  if (targetDocs.length !== requestedIds.length) {
    throw new DomainError(
      'INVOICE_ALLOCATION_INVALID',
      422,
      'Một hoặc nhiều hóa đơn phân bổ không tồn tại, đã hủy, không thuộc đối tượng hoặc pháp nhân này, hoặc chưa ghi sổ vào ngày chứng từ',
      { problems: ['UNKNOWN_INVOICE'] },
    );
  }

  const targetById = new Map(targetDocs.map((d) => [d.id.toLowerCase(), d]));
  const oldestTargetDate = targetDocs.reduce((min, d) => (d.invoice_date < min ? d.invoice_date : min), targetDocs[0]!.invoice_date);

  const sideBalance = inflow ? sql`coalesce(pg_catalog.sum(l.debit - l.credit), 0)` : sql`coalesce(pg_catalog.sum(l.credit - l.debit), 0)`;
  const { rows: balRows } = await sql<{ current_bal: string; asof_bal: string }>`
    SELECT (
             SELECT ${sideBalance}
               FROM ludy_finance.journal_line l
               JOIN ludy_kernel.party px ON px.org_id = l.org_id AND px.id = l.party_id
              WHERE l.org_id = ${ctx.orgId}::uuid
                AND l.legal_entity_id = ${params.legalEntityId}::uuid
                AND ${prefixConditionSql(sql.ref('l.account_code'), controlPrefix)}
                AND coalesce(px.duplicate_of, px.id) = ${params.partyGroupId}::uuid
           )::text AS current_bal,
           (
             SELECT ${sideBalance}
               FROM ludy_finance.journal_line l
               JOIN ludy_finance.journal_entry e ON e.org_id = l.org_id AND e.id = l.entry_id
               JOIN ludy_kernel.party px ON px.org_id = l.org_id AND px.id = l.party_id
              WHERE l.org_id = ${ctx.orgId}::uuid
                AND l.legal_entity_id = ${params.legalEntityId}::uuid
                AND ${prefixConditionSql(sql.ref('l.account_code'), controlPrefix)}
                AND e.entry_date <= ${params.date}::date
                AND coalesce(px.duplicate_of, px.id) = ${params.partyGroupId}::uuid
           )::text AS asof_bal`.execute(ctx.trx);

  const currentBalance = money(balRows[0]?.current_bal ?? '0');
  const asOfBalance = money(balRows[0]?.asof_bal ?? '0');
  if (allocTotal.greaterThan(currentBalance)) {
    throw new DomainError(
      'INVOICE_ALLOCATION_OVERSETTLED',
      409,
      'Số dư công nợ 131/331 hiện có của đối tượng không đủ cho số tiền phân bổ hóa đơn; hãy lập lại chứng từ',
      { requested: allocTotal.toFixed(), balance: currentBalance.toFixed() },
    );
  }

  // Load every posted non-voided document of the party from the oldest allocated invoice up to the voucher's date
  // (all currencies, since openInvoices lays the party's balance newest-first across all invoices on 131/331).
  const partyDocs = await ctx.trx
    .selectFrom('ludy_finance.purchase_document as d')
    .innerJoin('ludy_kernel.party as x', (join) => join.onRef('x.org_id', '=', 'd.org_id').onRef('x.id', '=', 'd.party_id'))
    .leftJoin('ludy_finance.purchase_document_void as v', (join) => join.onRef('v.org_id', '=', 'd.org_id').onRef('v.document_id', '=', 'd.id'))
    .select(['d.id', 'd.invoice_series', 'd.invoice_number', 'd.invoice_date', 'd.total'])
    .where('d.org_id', '=', ctx.orgId)
    .where('d.legal_entity_id', '=', params.legalEntityId)
    .where(sql<boolean>`coalesce(x.duplicate_of, x.id) = ${params.partyGroupId}::uuid`)
    .where('d.direction', '=', direction)
    .where('d.total', '>', '0')
    .where('d.invoice_date', '>=', oldestTargetDate)
    .where('d.invoice_date', '<=', params.date)
    .where('v.document_id', 'is', null)
    .where(
      sql<boolean>`exists (select 1 from ludy_finance.journal_entry je where je.org_id = d.org_id and je.source_type = 'finance.purchase_document' and je.source_id = d.id and je.reverses_entry_id is null and je.entry_date <= ${params.date}::date)`,
    )
    .orderBy('d.invoice_date', 'desc')
    .orderBy('d.id', 'desc')
    .execute();

  const partyDocIds = partyDocs.map((r) => r.id);
  const fxSettledAsOf = await settledFxAmountsByDocument(ctx, partyDocIds, params.date);
  const namedAsOf = inflow ? await namedReceiptsByDocument(ctx, partyDocIds, params.date) : await namedPaymentsByDocument(ctx, partyDocIds, params.date);
  const namedCurrent = inflow ? await namedReceiptsByDocument(ctx, requestedIds) : await namedPaymentsByDocument(ctx, requestedIds);

  const invoiceRows: MultiMatchInvoiceRow[] = partyDocs.map((r) => {
    const key = r.id.toLowerCase();
    const settled = new Decimal(0)
      .plus(fxSettledAsOf.get(r.id)?.settledBookVnd ?? fxSettledAsOf.get(key)?.settledBookVnd ?? 0)
      .plus(namedAsOf.get(key) ?? 0);
    return { id: r.id, series: r.invoice_series, number: r.invoice_number, date: r.invoice_date, total: new Decimal(r.total).toFixed(), settled: settled.toFixed() };
  });

  const laidAsOf = openInvoices(asOfBalance.toFixed(), invoiceRows);
  const openAsOfById = new Map(laidAsOf.map((i) => [i.id.toLowerCase(), money(i.open)]));

  for (const a of invoiceAllocations) {
    const key = a.documentId.toLowerCase();
    const reqAmt = money(a.amount);
    const openAsOf = openAsOfById.get(key) ?? money(0);
    if (reqAmt.greaterThan(openAsOf)) {
      throw new DomainError(
        'INVOICE_ALLOCATION_OVERSETTLED',
        409,
        'Số tiền phân bổ vượt quá số còn nợ hiện tại của hóa đơn; hãy lập lại chứng từ',
        { documentId: a.documentId, requested: a.amount, open: openAsOf.toFixed() },
      );
    }
    const doc = targetById.get(key)!;
    const remainingAllTime = Decimal.max(money(doc.total).minus(namedCurrent.get(key) ?? money(0)), 0);
    if (reqAmt.greaterThan(remainingAllTime)) {
      throw new DomainError(
        'INVOICE_ALLOCATION_OVERSETTLED',
        409,
        'Số tiền phân bổ vượt quá số còn nợ hiện tại của hóa đơn; hãy lập lại chứng từ',
        { documentId: a.documentId, requested: a.amount, open: remainingAllTime.toFixed() },
      );
    }
  }
}
