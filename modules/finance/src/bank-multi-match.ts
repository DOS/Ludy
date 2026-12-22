// SPDX-License-Identifier: AGPL-3.0-only
// Multi-invoice bank reconciliation (#9176, Wave 3-1): finance.bank.multi_match_candidates. One statement line paying
// several open invoices of one party (1-N), or several partial transfers settling one invoice (N-1). Read only: it lists
// the party's open invoices on the lines' side in the lines' legal entity, suggests an allocation (or checks the one a
// person edited, refusing any over a line or an invoice), and returns one báo Có / báo Nợ request per line. The person asks
// for each with inbox.request (finance.voucher.record), whose approval posts it through Runtime.execute(): four-eyes and
// the bank line's own checks still decide. The ledger keeps receivables per party, not per invoice, so the invoice an
// amount pays is named in the voucher line's memo; the open amounts are the party's balance laid over its invoices newest
// first, as aging lays them.
import { sql } from 'kysely';
import {
  BANK_MULTI_MATCH_INVOICES_MAX,
  zBankMultiMatchInput,
  type BankMultiMatch,
  type CashVoucherRequest,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineQuery } from '@ludy/kernel-runtime';
import { Decimal } from '@ludy/l10n-vn';
import { prefixConditionSql } from './account-prefix-sql.ts';
import { booksOn, regimeOf } from './books.ts';
import { accountFor, isInternationalRegime } from './domain/account-map.ts';
import { bankLineStates, findBankLines } from './bank-match.ts';
import { assertBookAmount, minorUnits, orgBookCurrency } from './book-currency.ts';
import { canonical } from './domain/money.ts';
import { settledFxAmountsByDocument } from './fx-settlement.ts';
import { namedPaymentsByDocument, namedReceiptsByDocument } from './named-receipts.ts';
import {
  allocationProblems,
  fitOf,
  layOpenInvoices,
  suggestManyToOne,
  suggestOneToMany,
  unallocatedOf,
  voucherLinesFor,
  type MultiMatchInvoiceRow,
  type MultiMatchLine,
  type MultiMatchOpenInvoice,
} from './domain/bank-multi-match.ts';
import { resolveLegalEntity } from './legal-entity.ts';

const STAFF: readonly MemberRole[] = ['owner', 'admin', 'member'];
// The newest invoices of the party read per page to lay its balance over; we page further while unallocated balance
// remains, up to INVOICE_PAGES_MAX pages, so named/FX-settled newest invoices do not hide older open ones or falsely
// report truncated: false.
const INVOICE_ROWS = 500;
const INVOICE_PAGES_MAX = 4;
const DESCRIPTION_MAX = 300;

export const bankMultiMatchCandidates = defineQuery({
  name: 'finance.bank.multi_match_candidates',
  input: zBankMultiMatchInput,
  access: STAFF,
  handler: async (ctx, input): Promise<BankMultiMatch> => {
    const bookCurrency = await orgBookCurrency(ctx);
    const scale = minorUnits(bookCurrency);
    const ids = [...new Set(input.bankLineIds.map((id) => id.toLowerCase()))];
    const stored = await findBankLines(ctx, ids);
    if (stored.length !== ids.length) throw new DomainError('BANK_LINE_NOT_FOUND', 404, 'Không tìm thấy dòng sao kê; hãy tải lại trang ngân hàng');
    // The order the person gave, so the drafts come back in it.
    const byId = new Map(stored.map((l) => [l.id.toLowerCase(), l]));
    const lines = ids.flatMap((id) => (byId.get(id) ? [byId.get(id)!] : []));
    const first = lines[0];
    if (!first) throw new DomainError('BANK_LINE_NOT_FOUND', 404, 'Không tìm thấy dòng sao kê; hãy tải lại trang ngân hàng');
    const inflow = new Decimal(first.amount).greaterThan(0);
    const problems: string[] = [];
    for (const line of lines) {
      const amount = new Decimal(line.amount);
      if (amount.isZero() || amount.greaterThan(0) !== inflow) problems.push('MIXED_DIRECTION');
      if (amount.decimalPlaces() > scale || amount.abs().greaterThanOrEqualTo('1e15')) problems.push('NOT_WHOLE_DONG');
      if (line.legalEntityId !== first.legalEntityId) problems.push('MIXED_ENTITY');
      if (line.bankAccount !== first.bankAccount) problems.push('MIXED_ACCOUNT');
    }
    if (problems.length > 0) {
      throw new DomainError(
        'BANK_MULTI_MATCH_LINES',
        422,
        bookCurrency === 'VND'
          ? 'Các dòng sao kê phải cùng tài khoản, cùng pháp nhân, cùng chiều tiền và là số đồng chẵn'
          : `Các dòng sao kê phải cùng tài khoản, cùng pháp nhân, cùng chiều tiền và đúng độ chính xác của ${bookCurrency}`,
        { problems: [...new Set(problems)] },
      );
    }
    const legalEntityId = await resolveLegalEntity(ctx, first.legalEntityId);
    const states = await bankLineStates(ctx, lines.map((l) => l.id));
    for (const line of lines) {
      const state = states.get(line.id);
      if (state?.status === 'matched') throw new DomainError('BANK_LINE_MATCHED', 409, `Dòng sao kê đã có chứng từ ${state.code}`, { bankLineId: line.id, voucherId: state.voucherId, code: state.code });
      if (state?.status === 'proposed') throw new DomainError('BANK_LINE_PROPOSED', 409, 'Dòng sao kê đang có chứng từ chờ duyệt', { bankLineId: line.id, proposalId: state.proposalId });
    }
    const party = await ctx.trx
      .selectFrom('ludy_kernel.party')
      .select(['id', 'duplicate_of'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.partyId)
      .executeTakeFirst();
    if (!party) throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy đối tượng đã chọn; hãy chọn lại');

    // Balance and invoices as of the latest line's date, for the party and the parties marked as its duplicates (one
    // customer or supplier, as on the reminders and the vouchers).
    const asOf = lines.reduce((max, l) => (l.date > max ? l.date : max), first.date);
    const regime = regimeOf(await booksOn(ctx, legalEntityId, asOf));
    const controlPrefix = isInternationalRegime(regime)
      ? accountFor(regime, inflow ? 'accounts_receivable' : 'accounts_payable')
      : inflow
        ? '131'
        : '331';
    const partyGroupId = party.duplicate_of ?? party.id;
    const partyGroupIdsSql = sql`SELECT pg.id FROM ludy_kernel.party pg WHERE pg.org_id = ${ctx.orgId}::uuid AND (pg.id = ${partyGroupId}::uuid OR pg.duplicate_of = ${partyGroupId}::uuid)`;
    const side = inflow ? sql<string>`coalesce(pg_catalog.sum(l.debit) - pg_catalog.sum(l.credit), 0)` : sql<string>`coalesce(pg_catalog.sum(l.credit) - pg_catalog.sum(l.debit), 0)`;
    const balanceRow = await ctx.trx
      .selectFrom('ludy_finance.journal_line as l')
      .innerJoin('ludy_finance.journal_entry as e', (join) => join.onRef('e.org_id', '=', 'l.org_id').onRef('e.id', '=', 'l.entry_id'))
      .select(side.as('balance'))
      .where('l.org_id', '=', ctx.orgId)
      .where('l.legal_entity_id', '=', legalEntityId)
      .where(sql<boolean>`l.party_id IN (${partyGroupIdsSql})`)
      .where(prefixConditionSql(sql.ref('l.account_code'), controlPrefix))
      .where('e.entry_date', '<=', asOf)
      .executeTakeFirst();
    const balance = new Decimal(balanceRow?.balance ?? '0').toFixed();
    // Every currency is laid (the balance holds foreign-currency invoices at their book value too), and only the VND ones
    // are offered: a foreign-currency invoice settles through the voucher form's FX path (515/635). An invoice counts once
    // it is dated and its own entry is posted by the lines' date, the boundary the balance uses.
    let remainingBalance = Decimal.max(new Decimal(balance), 0).toFixed();
    let exhausted = new Decimal(remainingBalance).lessThanOrEqualTo(0);
    let cursor: { date: string; id: string } | null = null;
    const bookCurrencyDocs = new Set<string>();
    const effectiveDateById = new Map<string, string>();
    const pages: MultiMatchOpenInvoice[][] = [];
    for (let page = 0; page < INVOICE_PAGES_MAX && !exhausted && new Decimal(remainingBalance).greaterThan(0); page++) {
      let query = ctx.trx
        .selectFrom('ludy_finance.purchase_document as d')
        .leftJoin('ludy_finance.purchase_document_void as v', (join) => join.onRef('v.org_id', '=', 'd.org_id').onRef('v.document_id', '=', 'd.id'))
        .select([
          'd.id',
          'd.invoice_series',
          'd.invoice_number',
          'd.invoice_date',
          'd.total',
          'd.currency',
          sql<string>`(SELECT pg_catalog.min(je.entry_date)::text FROM ludy_finance.journal_entry je WHERE je.org_id = d.org_id AND je.source_type = 'finance.purchase_document' AND je.source_id = d.id AND je.reverses_entry_id IS NULL AND je.entry_date <= ${asOf}::date)`.as('entry_date'),
        ])
        .where('d.org_id', '=', ctx.orgId)
        .where('d.legal_entity_id', '=', legalEntityId)
        .where(sql<boolean>`d.party_id IN (${partyGroupIdsSql})`)
        .where('d.direction', '=', inflow ? 'sale' : 'purchase')
        .where('d.total', '>', '0')
        .where('d.invoice_date', '<=', asOf)
        .where('v.document_id', 'is', null)
        .where(
          sql<boolean>`exists (select 1 from ludy_finance.journal_entry je where je.org_id = d.org_id and je.source_type = 'finance.purchase_document' and je.source_id = d.id and je.reverses_entry_id is null and je.entry_date <= ${asOf}::date)`,
        );
      if (cursor) {
        query = query.where(sql<boolean>`(d.invoice_date, d.id) < (${cursor.date}::date, ${cursor.id}::uuid)`);
      }
      const fetched = await query
        .orderBy('d.invoice_date', 'desc')
        .orderBy('d.id', 'desc')
        .limit(INVOICE_ROWS + 1)
        .execute();
      const hasMore = fetched.length > INVOICE_ROWS;
      const rows = hasMore ? fetched.slice(0, INVOICE_ROWS) : fetched;
      if (!hasMore) exhausted = true;
      if (rows.length === 0) break;
      const last = rows[rows.length - 1]!;
      cursor = { date: last.invoice_date, id: last.id };
      const documentIds = rows.map((r) => r.id);
      const fxSettled = await settledFxAmountsByDocument(ctx, documentIds, asOf);
      // A receipt or payment that names the invoice it pays (#6770, #9193) is taken off that invoice first.
      const named = inflow ? await namedReceiptsByDocument(ctx, documentIds, asOf) : await namedPaymentsByDocument(ctx, documentIds, asOf);
      const invoiceRows: MultiMatchInvoiceRow[] = rows.map((r) => {
        const key = r.id.toLowerCase();
        if (r.currency.trim().toUpperCase() === bookCurrency) bookCurrencyDocs.add(key);
        const effectiveDate = r.entry_date && r.entry_date > r.invoice_date ? r.entry_date : r.invoice_date;
        effectiveDateById.set(key, effectiveDate);
        const settled = new Decimal(0).plus(fxSettled.get(r.id)?.settledBookVnd ?? fxSettled.get(key)?.settledBookVnd ?? 0).plus(named.get(key) ?? 0);
        return { id: r.id, series: r.invoice_series, number: r.invoice_number, date: r.invoice_date, total: new Decimal(r.total).toFixed(), settled: settled.toFixed() };
      });
      const laidPage = layOpenInvoices(remainingBalance, invoiceRows);
      remainingBalance = laidPage.remainingBalance;
      if (laidPage.invoices.length > 0) pages.push(laidPage.invoices);
    }
    const laid = pages.reverse().flat();
    // Every open invoice was seen only if no rows remain in the DB or the party's balance was fully laid.
    const readAll = exhausted || new Decimal(remainingBalance).lessThanOrEqualTo(0);
    const allOpen = laid.filter((i) => bookCurrencyDocs.has(i.id.toLowerCase())).map((i) => ({ id: i.id, series: i.series, number: i.number, date: i.date, total: i.total, open: i.open }));
    const invoices = allOpen.slice(0, BANK_MULTI_MATCH_INVOICES_MAX);
    const truncated = !readAll || allOpen.length > BANK_MULTI_MATCH_INVOICES_MAX;

    const matchLines: MultiMatchLine[] = lines.map((l) => ({ id: l.id, amount: canonical(new Decimal(l.amount).abs()) }));
    const mode = matchLines.length === 1 ? 'one_to_many' : 'many_to_one';
    let fit: BankMultiMatch['fit'];
    let allocations: BankMultiMatch['allocations'];
    if (input.allocations) {
      for (const a of input.allocations) {
        assertBookAmount(a.amount, bookCurrency);
      }
      const refused = allocationProblems(matchLines, invoices, input.allocations);
      if (refused.length > 0) {
        throw new DomainError('BANK_MULTI_MATCH_INVALID', 422, 'Số phân bổ vượt quá số tiền của dòng sao kê hoặc phần còn nợ của hóa đơn; hãy sửa lại', { problems: refused });
      }
      allocations = input.allocations.map((a) => ({
        bankLineId: byId.get(a.bankLineId.toLowerCase())!.id,
        invoiceId: a.invoiceId,
        amount: canonical(new Decimal(a.amount)),
      }));
      fit = fitOf(matchLines, invoices, allocations);
    } else {
      const suggestion = mode === 'one_to_many' && matchLines[0] ? suggestOneToMany(matchLines[0], invoices, bookCurrency) : suggestManyToOne(matchLines, invoices);
      allocations = suggestion.allocations;
      fit = fitOf(matchLines, invoices, allocations);
    }
    const unallocated = unallocatedOf(matchLines, allocations);
    const drafts =
      fit === 'none'
        ? []
        : lines.map((line, i) => {
            const lineAllocations = allocations
              .filter(
                (a) =>
                  a.bankLineId.toLowerCase() === line.id.toLowerCase() &&
                  (effectiveDateById.get(a.invoiceId.toLowerCase()) ?? '') <= line.date,
              )
              .map((a) => ({ documentId: a.invoiceId, amount: canonical(new Decimal(a.amount)) }));
            const request: CashVoucherRequest = {
              type: inflow ? 'bank_credit' : 'bank_debit',
              date: line.date,
              cashAccount: line.bankAccount,
              partyId: party.id,
              description: line.description.replace(/\s+/g, ' ').trim().slice(0, DESCRIPTION_MAX).trim() || (inflow ? 'Thu tiền qua ngân hàng' : 'Chi tiền qua ngân hàng'),
              lines: voucherLinesFor(matchLines[i]!, inflow, invoices, allocations, regime),
              ...(lineAllocations.length > 0 ? { invoiceAllocations: lineAllocations } : {}),
              bankLineId: line.id,
              matchedBy: { kind: 'manual' },
              legalEntityId,
            };
            return { bankLineId: line.id, request };
          });
    return {
      mode,
      fit,
      partyId: party.id,
      lines: lines.map((l, i) => ({ id: l.id, date: l.date, amount: matchLines[i]!.amount, inflow })),
      invoices,
      truncated,
      allocations,
      unallocated,
      drafts,
    };
  },
});
