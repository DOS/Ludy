// SPDX-License-Identifier: AGPL-3.0-only
// Validation of explicit per-invoice VND allocations carried on cash/bank vouchers (#9193).
// Checked when a voucher proposal is prepared and again under the party and document advisory locks when approved,
// so two pending proposals from different bank lines cannot both allocate the same open invoice amount.
import { sql } from 'kysely';
import { VOUCHER_COMMAND, isInflow, levelOneAccount, type VoucherInvoiceAllocation, type VoucherType } from '@ludy/kernel-contract';
import { DomainError, type QueryContext } from '@ludy/kernel-runtime';
import { Decimal, money } from '@ludy/l10n-vn';
import { prefixConditionSql } from './account-prefix-sql.ts';
import { assertBookAmount, orgBookCurrency } from './book-currency.ts';
import { booksOn, regimeOf } from './books.ts';
import { accountFor, isInternationalRegime } from './domain/account-map.ts';
import { layOpenInvoices, type MultiMatchInvoiceRow } from './domain/bank-multi-match.ts';
import { lockFxDocument, settledFxAmountsByDocument } from './fx-settlement.ts';
import { namedPaymentsByDocument, namedReceiptsByDocument } from './named-receipts.ts';

const INVOICE_PAGE_SIZE = 500;

export async function validateVoucherInvoiceAllocations(
  ctx: QueryContext,
  params: {
    type: VoucherType;
    date: string;
    legalEntityId: string;
    partyGroupId: string | null;
    lines: ReadonlyArray<{ account: string; amount: string; fxSettlement?: unknown }>;
    invoiceAllocations: readonly VoucherInvoiceAllocation[];
    excludeProposalId?: string | null;
  },
): Promise<void> {
  const { invoiceAllocations } = params;
  if (invoiceAllocations.length === 0) return;

  if (!params.partyGroupId) {
    throw new DomainError('INVOICE_ALLOCATION_INVALID', 422, 'Phân bổ hóa đơn cần chọn đối tượng (khách hàng hoặc nhà cung cấp)', {
      problems: ['PARTY_REQUIRED'],
    });
  }

  const bookCurrency = await orgBookCurrency(ctx);
  const seen = new Set<string>();
  let allocTotal = money(0);
  for (const a of invoiceAllocations) {
    assertBookAmount(a.amount, bookCurrency);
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
  const regime = regimeOf(await booksOn(ctx, params.legalEntityId, params.date));
  const intl = isInternationalRegime(regime);
  const controlPrefix = intl
    ? accountFor(regime, inflow ? 'accounts_receivable' : 'accounts_payable')
    : inflow
      ? '131'
      : '331';

  const controlLineTotal = params.lines.reduce(
    (sum, line) =>
      ((intl ? line.account === controlPrefix : levelOneAccount(line.account) === controlPrefix) && line.fxSettlement === undefined
        ? sum.plus(money(line.amount))
        : sum),
    money(0),
  );
  if (allocTotal.greaterThan(controlLineTotal)) {
    throw new DomainError('INVOICE_ALLOCATION_INVALID', 422, 'Tổng số tiền phân bổ hóa đơn vượt quá số tiền hạch toán công nợ 131/331 trên chứng từ', {
      problems: ['EXCEEDS_CONTROL_LINES'],
    });
  }

  const requestedIds = [...seen].sort();
  // Lock target invoices in deterministic sorted order before checking pending feeSettlement proposals
  // so concurrent prepare calls cannot both observe no conflict and deadlock each other at approval.
  for (const docId of requestedIds) {
    await lockFxDocument(ctx, docId);
  }
  let pendingFeeQuery = ctx.trx
    .selectFrom('ludy_kernel.proposal')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('command', '=', VOUCHER_COMMAND)
    .where('status', '=', 'pending')
    .where(sql<boolean>`pg_catalog.jsonb_typeof(payload -> 'feeSettlement') = 'object'`)
    .where(sql<boolean>`pg_catalog.lower(payload #>> '{feeSettlement,documentId}') = ANY(${sql.val(requestedIds)}::text[])`);
  if (params.excludeProposalId) {
    pendingFeeQuery = pendingFeeQuery.where('id', '!=', params.excludeProposalId);
  }
  const pendingFee = await pendingFeeQuery.executeTakeFirst();
  if (pendingFee) {
    throw new DomainError(
      'INVOICE_FEE_SETTLEMENT_PENDING',
      409,
      'Hóa đơn này đã có đề xuất tất toán đang chờ duyệt',
      { proposalId: pendingFee.id },
    );
  }
  const partyGroupIdsSql = sql`SELECT pg.id FROM ludy_kernel.party pg WHERE pg.org_id = ${ctx.orgId}::uuid AND (pg.id = ${params.partyGroupId}::uuid OR pg.duplicate_of = ${params.partyGroupId}::uuid)`;
  const targetDocs = await ctx.trx
    .selectFrom('ludy_finance.purchase_document as d')
    .leftJoin('ludy_finance.purchase_document_void as v', (join) => join.onRef('v.org_id', '=', 'd.org_id').onRef('v.document_id', '=', 'd.id'))
    .select(['d.id', 'd.invoice_series', 'd.invoice_number', 'd.invoice_date', 'd.total', 'd.currency'])
    .where('d.org_id', '=', ctx.orgId)
    .where('d.id', 'in', requestedIds)
    .where('d.legal_entity_id', '=', params.legalEntityId)
    .where(sql<boolean>`d.party_id IN (${partyGroupIdsSql})`)
    .where('d.direction', '=', direction)
    .where(sql<boolean>`pg_catalog.upper(pg_catalog.btrim(d.currency)) = ${bookCurrency}`)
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

  const delta = inflow ? sql`l.debit - l.credit` : sql`l.credit - l.debit`;
  const voucherTypes = inflow ? sql`('cash_receipt', 'bank_credit')` : sql`('cash_payment', 'bank_debit')`;
  const { rows: balRows } = await sql<{ current_bal: string; asof_bal: string; has_post_asof_entries: boolean }>`
    SELECT coalesce(pg_catalog.sum(${delta}), 0)::text AS current_bal,
           coalesce(pg_catalog.sum(${delta}) FILTER (WHERE e.entry_date <= ${params.date}::date), 0)::text AS asof_bal,
           (
             coalesce(pg_catalog.bool_or(e.entry_date > ${params.date}::date), false)
             OR EXISTS (
               SELECT 1
                 FROM ludy_finance.cash_voucher cv
                 JOIN ludy_finance.journal_entry ve
                   ON ve.org_id = cv.org_id
                  AND ve.source_type = 'finance.cash_voucher'
                  AND ve.source_id = cv.id
                  AND ve.reverses_entry_id IS NULL
                WHERE cv.org_id = ${ctx.orgId}::uuid
                  AND cv.legal_entity_id = ${params.legalEntityId}::uuid
                  AND cv.voucher_type IN ${voucherTypes}
                  AND cv.party_id IN (${partyGroupIdsSql})
                  AND (
                    ve.entry_date > ${params.date}::date
                    OR EXISTS (
                      SELECT 1
                        FROM ludy_finance.journal_entry vr
                       WHERE vr.org_id = ve.org_id
                         AND vr.reverses_entry_id = ve.id
                         AND vr.entry_date > ${params.date}::date
                    )
                  )
             )
           ) AS has_post_asof_entries
      FROM ludy_finance.journal_line l
      JOIN ludy_finance.journal_entry e ON e.org_id = l.org_id AND e.id = l.entry_id
     WHERE l.org_id = ${ctx.orgId}::uuid
       AND l.legal_entity_id = ${params.legalEntityId}::uuid
       AND ${prefixConditionSql(sql.ref('l.account_code'), controlPrefix)}
       AND l.party_id IN (${partyGroupIdsSql})`.execute(ctx.trx);

  const currentBalance = money(balRows[0]?.current_bal ?? '0');
  const asOfBalance = money(balRows[0]?.asof_bal ?? '0');
  const hasPostAsOfEntries = balRows[0]?.has_post_asof_entries ?? false;
  if (allocTotal.greaterThan(currentBalance)) {
    throw new DomainError(
      'INVOICE_ALLOCATION_OVERSETTLED',
      409,
      'Số dư công nợ 131/331 hiện có của đối tượng không đủ cho số tiền phân bổ hóa đơn; hãy lập lại chứng từ',
      { requested: allocTotal.toFixed(), balance: currentBalance.toFixed() },
    );
  }

  // Page posted non-voided documents of the party newest-first from the voucher's date down to the oldest allocated
  // invoice (all currencies, since layOpenInvoices lays the party's balance newest-first across all invoices on
  // 131/331), stopping as soon as remainingBalance <= 0 or every requested invoice has been laid (#9825).
  let remainingBalance = Decimal.max(asOfBalance, 0).toFixed();
  const remainingRequested = new Set(requestedIds);
  const openAsOfById = new Map<string, ReturnType<typeof money>>();
  const namedAsOfByRequestedId = new Map<string, ReturnType<typeof money>>();
  let cursor: { date: string; id: string } | null = null;
  let exhausted = new Decimal(remainingBalance).lessThanOrEqualTo(0);

  while (!exhausted && remainingRequested.size > 0 && new Decimal(remainingBalance).greaterThan(0)) {
    let query = ctx.trx
      .selectFrom('ludy_finance.purchase_document as d')
      .leftJoin('ludy_finance.purchase_document_void as v', (join) => join.onRef('v.org_id', '=', 'd.org_id').onRef('v.document_id', '=', 'd.id'))
      .select(['d.id', 'd.invoice_series', 'd.invoice_number', 'd.invoice_date', 'd.total'])
      .where('d.org_id', '=', ctx.orgId)
      .where('d.legal_entity_id', '=', params.legalEntityId)
      .where(sql<boolean>`d.party_id IN (${partyGroupIdsSql})`)
      .where('d.direction', '=', direction)
      .where('d.total', '>', '0')
      .where('d.invoice_date', '>=', oldestTargetDate)
      .where('d.invoice_date', '<=', params.date)
      .where('v.document_id', 'is', null)
      .where(
        sql<boolean>`exists (select 1 from ludy_finance.journal_entry je where je.org_id = d.org_id and je.source_type = 'finance.purchase_document' and je.source_id = d.id and je.reverses_entry_id is null and je.entry_date <= ${params.date}::date)`,
      );
    if (cursor) {
      query = query.where(sql<boolean>`(d.invoice_date, d.id) < (${cursor.date}::date, ${cursor.id}::uuid)`);
    }
    const fetched = await query
      .orderBy('d.invoice_date', 'desc')
      .orderBy('d.id', 'desc')
      .limit(INVOICE_PAGE_SIZE + 1)
      .execute();
    const hasMore = fetched.length > INVOICE_PAGE_SIZE;
    const pageRows = hasMore ? fetched.slice(0, INVOICE_PAGE_SIZE) : fetched;
    if (!hasMore) exhausted = true;
    if (pageRows.length === 0) break;
    const last = pageRows[pageRows.length - 1]!;
    cursor = { date: last.invoice_date, id: last.id };

    const pageDocIds = pageRows.map((r) => r.id);
    const fxSettledAsOf = await settledFxAmountsByDocument(ctx, pageDocIds, params.date);
    const namedAsOf = inflow ? await namedReceiptsByDocument(ctx, pageDocIds, params.date) : await namedPaymentsByDocument(ctx, pageDocIds, params.date);

    const invoiceRows: MultiMatchInvoiceRow[] = pageRows.map((r) => {
      const key = r.id.toLowerCase();
      if (seen.has(key)) {
        const namedVal = namedAsOf.get(key);
        if (namedVal) namedAsOfByRequestedId.set(key, namedVal);
        remainingRequested.delete(key);
      }
      const settled = new Decimal(0)
        .plus(fxSettledAsOf.get(r.id)?.settledBookVnd ?? fxSettledAsOf.get(key)?.settledBookVnd ?? 0)
        .plus(namedAsOf.get(key) ?? 0);
      return { id: r.id, series: r.invoice_series, number: r.invoice_number, date: r.invoice_date, total: new Decimal(r.total).toFixed(), settled: settled.toFixed() };
    });

    const laidPage = layOpenInvoices(remainingBalance, invoiceRows);
    remainingBalance = laidPage.remainingBalance;
    for (const inv of laidPage.invoices) {
      openAsOfById.set(inv.id.toLowerCase(), money(inv.open));
    }
  }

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
  }

  // Avoid a redundant second named*ByDocument query when no 131/331 entries exist after params.date (#9825).
  const namedCurrent = hasPostAsOfEntries
    ? inflow
      ? await namedReceiptsByDocument(ctx, requestedIds)
      : await namedPaymentsByDocument(ctx, requestedIds)
    : namedAsOfByRequestedId;

  for (const a of invoiceAllocations) {
    const key = a.documentId.toLowerCase();
    const reqAmt = money(a.amount);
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
