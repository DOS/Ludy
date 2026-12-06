// SPDX-License-Identifier: AGPL-3.0-only
// The open invoices behind an opening balance (#6898, Refs #689). The opening entry holds ONE amount per customer (131) or supplier (331); an invoice still open on the switch date could not age, be reminded or enter the
// forecast. This file keeps the breakdown a person enters, in ludy_finance.opening_invoice, one row per invoice hanging on one line of the opening entry in force of the entity:
// - finance.opening_invoice.list (every member): the lines of that opening entry that may take invoices (a debit line on 131*, a credit line on 331*, with a party), each with its invoices, what they add up to and
//   what of the line they leave. Rows that hang on a REVERSED opening entry count for nothing (the readers join the entry in force only); their number is shown so the person knows to enter them again.
// - finance.opening_invoice.replace (R2, owners and admins, a human actor, audited): swaps the whole breakdown of one party's line on one account in one transaction; an empty list clears it. It posts nothing and moves
//   no money. The rules are the database's (migration 20270506100000: the line is an opening line on the right side, the invoices add up to at most the line, the issue date is on or before the opening date) and are
//   checked here first, so a person gets a sentence and not a constraint name. Writers of one line queue on the advisory lock the database trigger takes too (re-entrant in one transaction).
// No settlement is stored: the aging readers lay the party's CURRENT balance over these invoices like over any other, newest first, so receipts settle the oldest ones first; what the breakdown leaves of the line has
// no due date and stays as it is today (never guessed). Amounts are whole VND decimal strings through decimal.js, never JS numbers.
import { sql } from 'kysely';
import { zOpeningInvoiceList, zOpeningInvoiceListResult, zOpeningInvoiceReplace, zOpeningInvoiceReplaceResult, type OpeningInvoiceList, type OpeningInvoiceListResult, type OpeningInvoiceReplace, type OpeningInvoiceReplaceResult } from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { Decimal } from '@ludy/l10n-vn';
import { canonical } from './domain/money.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { openingEntryInForce } from './opening-balance.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];

// The lines of an opening entry are at most as many as the import takes rows (OPENING_BALANCE_MAX_ROWS = 1000); the invoices of a read are bounded too, and a bound that is hit says so.
const LINES_MAX = 1000;
const INVOICES_MAX = 5000;

const noOpeningEntry = () => new DomainError('OPENING_INVOICE_NO_OPENING_ENTRY', 409, 'Pháp nhân này chưa có bút toán số dư đầu kỳ; hãy ghi sổ số dư đầu kỳ trước khi chia theo hóa đơn');
const noOpeningLine = () =>
  new DomainError(
    'OPENING_INVOICE_NO_OPENING_LINE',
    404,
    'Không có dòng số dư đầu kỳ phải thu (131, bên Nợ) hoặc phải trả (331, bên Có) của đối tượng này trên tài khoản đã chọn; chỉ chia được các dòng đó theo hóa đơn',
  );
const usersOnly = () => new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới chia số dư đầu kỳ theo hóa đơn');

// 131 is the receivables (a debit balance is owed to the entity), 331 the payables (a credit balance is owed by it): the side of the line an invoice breaks down.
const sideOfAccount = (accountCode: string): 'receivable' | 'payable' | null => (accountCode.startsWith('131') ? 'receivable' : accountCode.startsWith('331') ? 'payable' : null);

async function listOpeningInvoices(ctx: QueryContext, input: OpeningInvoiceList): Promise<OpeningInvoiceListResult> {
  const entity = await resolveLegalEntity(ctx, input.legalEntityId);
  const opening = await openingEntryInForce(ctx, entity);
  const inert = await ctx.trx
    .selectFrom('ludy_finance.opening_invoice as o')
    .select(sql<string>`count(*)`.as('n'))
    .where('o.org_id', '=', ctx.orgId)
    .where('o.legal_entity_id', '=', entity)
    .$if(opening !== null, (q) => q.where('o.entry_id', '<>', opening?.id ?? ''))
    .executeTakeFirst();
  const inertInvoices = Number(inert?.n ?? 0);
  if (!opening) return zOpeningInvoiceListResult.parse({ legalEntityId: entity, openingEntry: null, lines: [], inertInvoices, truncated: false });

  const lineRows = await ctx.trx
    .selectFrom('ludy_finance.journal_line as l')
    .innerJoin('ludy_kernel.party as p', (join) => join.onRef('p.org_id', '=', 'l.org_id').onRef('p.id', '=', 'l.party_id'))
    .select(['l.line_no', 'l.account_code', 'l.debit', 'l.credit', 'l.party_id', 'p.name as party_name'])
    .where('l.org_id', '=', ctx.orgId)
    .where('l.entry_id', '=', opening.id)
    // One parenthesized term: kysely joins the where clauses with AND, so an OR outside the parentheses would escape the org and entry filters.
    .where(sql<boolean>`((l.account_code LIKE '131%' AND l.debit > 0) OR (l.account_code LIKE '331%' AND l.credit > 0))`)
    .orderBy('l.account_code')
    .orderBy('p.name')
    .orderBy('l.line_no')
    .limit(LINES_MAX + 1)
    .execute();
  const lines = lineRows.slice(0, LINES_MAX);
  let truncated = lineRows.length > LINES_MAX;
  const invoiceRows = await ctx.trx
    .selectFrom('ludy_finance.opening_invoice as o')
    .select(['o.id', 'o.line_no', 'o.invoice_number', 'o.issue_date', 'o.due_date', 'o.amount'])
    .where('o.org_id', '=', ctx.orgId)
    .where('o.entry_id', '=', opening.id)
    .orderBy('o.line_no')
    .orderBy('o.issue_date')
    .orderBy('o.invoice_number')
    .limit(INVOICES_MAX + 1)
    .execute();
  if (invoiceRows.length > INVOICES_MAX) truncated = true;
  const byLine = new Map<number, typeof invoiceRows>();
  for (const row of invoiceRows.slice(0, INVOICES_MAX)) {
    const mine = byLine.get(row.line_no);
    if (mine) mine.push(row);
    else byLine.set(row.line_no, [row]);
  }
  return zOpeningInvoiceListResult.parse({
    legalEntityId: entity,
    openingEntry: { id: opening.id, entryDate: opening.entryDate },
    lines: lines.map((l) => {
      const side = sideOfAccount(l.account_code) ?? 'receivable';
      const amount = new Decimal(side === 'receivable' ? l.debit : l.credit);
      const invoices = byLine.get(l.line_no) ?? [];
      const invoiced = invoices.reduce((sum, i) => sum.plus(i.amount), new Decimal(0));
      return {
        entryId: opening.id,
        lineNo: l.line_no,
        partyId: l.party_id,
        partyName: l.party_name,
        accountCode: l.account_code,
        side,
        amount: canonical(amount),
        invoicedAmount: canonical(invoiced),
        remainingAmount: canonical(amount.minus(invoiced)),
        invoices: invoices.map((i) => ({ id: i.id, invoiceNumber: i.invoice_number, issueDate: i.issue_date, dueDate: i.due_date, amount: canonical(new Decimal(i.amount)) })),
      };
    }),
    inertInvoices,
    truncated,
  });
}

export const openingInvoiceList = defineQuery({
  name: 'finance.opening_invoice.list',
  input: zOpeningInvoiceList,
  access: ALL,
  handler: (ctx, input: OpeningInvoiceList) => listOpeningInvoices(ctx, input),
});

export const openingInvoiceReplace = defineCommand({
  name: 'finance.opening_invoice.replace',
  input: zOpeningInvoiceReplace,
  risk: 'R2',
  sideEffect: 'internal',
  access: MANAGERS,
  handler: async (ctx, input: OpeningInvoiceReplace): Promise<OpeningInvoiceReplaceResult> => {
    if (ctx.actor.type !== 'user') throw usersOnly();
    const userId = ctx.actor.userId;
    const entity = await resolveLegalEntity(ctx, input.legalEntityId);
    const opening = await openingEntryInForce(ctx, entity);
    if (!opening) throw noOpeningEntry();
    const side = sideOfAccount(input.accountCode);
    if (side === null) throw noOpeningLine();

    // The party's line of the opening entry on that account, on the side an open invoice sits on.
    const line = await ctx.trx
      .selectFrom('ludy_finance.journal_line as l')
      .select(['l.line_no', 'l.debit', 'l.credit'])
      .where('l.org_id', '=', ctx.orgId)
      .where('l.entry_id', '=', opening.id)
      .where('l.account_code', '=', input.accountCode)
      .where('l.party_id', '=', input.partyId)
      .where(side === 'receivable' ? sql<boolean>`l.debit > 0` : sql<boolean>`l.credit > 0`)
      .executeTakeFirst();
    if (!line) throw noOpeningLine();
    const cap = new Decimal(side === 'receivable' ? line.debit : line.credit);

    // The checks a person can fix, before anything is written.
    const seen = new Set<string>();
    let total = new Decimal(0);
    const rows = input.invoices.map((invoice) => {
      const invoiceNumber = invoice.invoiceNumber.trim();
      const key = invoiceNumber.toLocaleLowerCase('vi');
      if (seen.has(key)) {
        throw new DomainError('OPENING_INVOICE_DUPLICATE_NUMBER', 422, `Số hóa đơn ${invoiceNumber} bị nhập hai lần cho đối tượng này`, { invoiceNumber });
      }
      seen.add(key);
      const amount = new Decimal(invoice.amount);
      if (!amount.greaterThan(0)) {
        throw new DomainError('OPENING_INVOICE_AMOUNT_INVALID', 422, `Số tiền của hóa đơn ${invoiceNumber} phải lớn hơn 0`, { invoiceNumber });
      }
      if (invoice.dueDate !== null && invoice.dueDate < invoice.issueDate) {
        throw new DomainError('OPENING_INVOICE_DUE_BEFORE_ISSUE', 422, `Hạn thanh toán của hóa đơn ${invoiceNumber} không được trước ngày phát hành`, { invoiceNumber });
      }
      if (invoice.issueDate > opening.entryDate) {
        throw new DomainError('OPENING_INVOICE_ISSUE_AFTER_OPENING', 422, `Hóa đơn ${invoiceNumber} phát hành sau ngày số dư đầu kỳ (${opening.entryDate}); chỉ nhập các hóa đơn còn mở tại ngày đó`, {
          invoiceNumber,
          openingDate: opening.entryDate,
        });
      }
      total = total.plus(amount);
      return { invoiceNumber, issueDate: invoice.issueDate, dueDate: invoice.dueDate, amount: canonical(amount) };
    });
    if (total.greaterThan(cap)) {
      throw new DomainError('OPENING_INVOICE_EXCEEDS_LINE', 422, `Các hóa đơn cộng lại ${canonical(total)} đồng, vượt số dư đầu kỳ ${canonical(cap)} đồng của đối tượng này`, {
        lineAmount: canonical(cap),
        invoiced: canonical(total),
      });
    }

    // Writers of this line queue here (the database trigger takes the same lock for each row, re-entrant in this transaction), then the old breakdown is swapped for the new one.
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`finance.opening_invoice:${ctx.orgId}:${opening.id}:${line.line_no}`}, 0))`.execute(ctx.trx);
    const before = await ctx.trx
      .selectFrom('ludy_finance.opening_invoice as o')
      .select([sql<string>`count(*)`.as('n'), sql<string>`coalesce(sum(o.amount), 0)`.as('total')])
      .where('o.org_id', '=', ctx.orgId)
      .where('o.entry_id', '=', opening.id)
      .where('o.line_no', '=', line.line_no)
      .executeTakeFirst();
    await ctx.trx.deleteFrom('ludy_finance.opening_invoice').where('org_id', '=', ctx.orgId).where('entry_id', '=', opening.id).where('line_no', '=', line.line_no).execute();
    if (rows.length > 0) {
      await ctx.trx
        .insertInto('ludy_finance.opening_invoice')
        .values(
          rows.map((r) => ({
            org_id: ctx.orgId,
            legal_entity_id: entity,
            entry_id: opening.id,
            line_no: line.line_no,
            invoice_number: r.invoiceNumber,
            issue_date: r.issueDate,
            due_date: r.dueDate,
            amount: r.amount,
            created_by: userId,
          })),
        )
        .execute();
    }

    ctx.audit({
      legal_entity_id: entity,
      entry_id: opening.id,
      line_no: line.line_no,
      account_code: input.accountCode,
      party_id: input.partyId,
      previous_count: Number(before?.n ?? 0),
      previous_total: canonical(new Decimal(before?.total ?? '0')),
      count: rows.length,
      total: canonical(total),
    });
    await ctx.activity('finance.journal_entry', opening.id, 'opening_invoice.replaced', `Chia số dư đầu kỳ theo hóa đơn: ${rows.length} hóa đơn`);
    return zOpeningInvoiceReplaceResult.parse({
      legalEntityId: entity,
      entryId: opening.id,
      lineNo: line.line_no,
      partyId: input.partyId,
      accountCode: input.accountCode,
      count: rows.length,
      invoicedAmount: canonical(total),
      remainingAmount: canonical(cap.minus(total)),
    });
  },
});

export const openingInvoiceQueries = [openingInvoiceList];
export const openingInvoiceCommands = [openingInvoiceReplace];
