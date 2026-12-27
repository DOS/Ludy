// SPDX-License-Identifier: AGPL-3.0-only
// The open invoices behind an opening balance (#6898, Refs #689, #12512). The opening entry holds ONE amount per customer (131 on VN, 1100 on Global) or supplier (331 on VN, 2000 on Global); an invoice still open on
// the switch date could not age, be reminded or enter the forecast. This file keeps the breakdown a person enters, in ludy_finance.opening_invoice, one row per invoice hanging on one line of the opening entry in force of the entity:
// - finance.opening_invoice.list (every member): the lines of that opening entry that may take invoices (a debit line on AR, a credit line on AP, with a party), each with its invoices, what they add up to and
//   what of the line they leave. Rows that hang on a REVERSED opening entry count for nothing (the readers join the entry in force only); their number is shown so the person knows to enter them again.
// - finance.opening_invoice.replace (R2, owners and admins, a human actor, audited): swaps the whole breakdown of one party's line on one account in one transaction; an empty list clears it. It posts nothing and moves
//   no money. The rules are the database's (opening_invoice_check trigger: the line is an opening line on the right side for the entity's effective regime, the invoices add up to at most the line, the issue date is on or before the opening date) and are
//   checked here first, so a person gets a sentence and not a constraint name. Writers of one line queue on the advisory lock the database trigger takes too (re-entrant in one transaction).
// No settlement is stored: the aging readers lay the party's CURRENT balance over these invoices like over any other, newest first, so receipts settle the oldest ones first; what the breakdown leaves of the line has
// no due date and stays as it is today (never guessed). Amounts are book-currency decimal strings validated against minorUnits(bookCurrency) through decimal.js, never JS numbers.
import { sql } from 'kysely';
import {
  zOpeningInvoiceCarryOverInput,
  zOpeningInvoiceCarryOverPreviewResult,
  zOpeningInvoiceCarryOverResult,
  zOpeningInvoiceList,
  zOpeningInvoiceListResult,
  zOpeningInvoiceReplace,
  zOpeningInvoiceReplaceResult,
  type AccountingRegime,
  type OpeningInvoiceCarryOverFittingItem,
  type OpeningInvoiceCarryOverInput,
  type OpeningInvoiceCarryOverPreviewResult,
  type OpeningInvoiceCarryOverResult,
  type OpeningInvoiceCarryOverSkippedItem,
  type OpeningInvoiceList,
  type OpeningInvoiceListResult,
  type OpeningInvoiceReplace,
  type OpeningInvoiceReplaceResult,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { Decimal } from '@ludy/l10n-vn';
import { prefixConditionSql } from './account-prefix-sql.ts';
import { assertBookAmount, orgBookCurrency } from './book-currency.ts';
import { dayAfter } from './books.ts';
import { accountFor } from './domain/account-map.ts';
import { canonical } from './domain/money.ts';
import { OPENING_BALANCE_SOURCE } from './domain/opening-balance.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { openingEntryInForce } from './opening-balance.ts';
import { effectiveBooksRegime } from './statements-regime.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];

// The lines of an opening entry are at most as many as the import takes rows (OPENING_BALANCE_MAX_ROWS = 1000); the invoices of a read are bounded too, and a bound that is hit says so.
const LINES_MAX = 1000;
const INVOICES_MAX = 5000;

export interface OpeningAccountPrefixes {
  receivable: string;
  payable: string;
}

export function openingAccountPrefixes(regime: AccountingRegime): OpeningAccountPrefixes {
  return {
    receivable: accountFor(regime, 'accounts_receivable'),
    payable: accountFor(regime, 'accounts_payable'),
  };
}

const noOpeningEntry = () => new DomainError('OPENING_INVOICE_NO_OPENING_ENTRY', 409, 'Pháp nhân này chưa có bút toán số dư đầu kỳ; hãy ghi sổ số dư đầu kỳ trước khi chia theo hóa đơn');
const noOpeningLine = (regime: AccountingRegime = 'tt133') => {
  const { receivable, payable } = openingAccountPrefixes(regime);
  return new DomainError(
    'OPENING_INVOICE_NO_OPENING_LINE',
    404,
    `Không có dòng số dư đầu kỳ phải thu (${receivable}, bên Nợ) hoặc phải trả (${payable}, bên Có) của đối tượng này trên tài khoản đã chọn; chỉ chia được các dòng đó theo hóa đơn`,
  );
};
const usersOnly = () => new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới chia số dư đầu kỳ theo hóa đơn');

// AR (131 on VN, 1100 on Global) is receivable (debit balance), AP (331 on VN, 2000 on Global) is payable (credit balance).
export function sideOfAccount(accountCode: string, regime: AccountingRegime = 'tt133'): 'receivable' | 'payable' | null {
  const { receivable, payable } = openingAccountPrefixes(regime);
  return accountCode.startsWith(receivable) ? 'receivable' : accountCode.startsWith(payable) ? 'payable' : null;
}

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

  const { regime } = await effectiveBooksRegime(ctx, entity, dayAfter(opening.entryDate));
  const { receivable: arPrefix, payable: apPrefix } = openingAccountPrefixes(regime);

  const lineRows = await ctx.trx
    .selectFrom('ludy_finance.journal_line as l')
    .innerJoin('ludy_kernel.party as p', (join) => join.onRef('p.org_id', '=', 'l.org_id').onRef('p.id', '=', 'l.party_id'))
    .select(['l.line_no', 'l.account_code', 'l.debit', 'l.credit', 'l.party_id', 'p.name as party_name'])
    .where('l.org_id', '=', ctx.orgId)
    .where('l.entry_id', '=', opening.id)
    // One parenthesized term: kysely joins the where clauses with AND, so an OR outside the parentheses would escape the org and entry filters.
    .where(
      sql<boolean>`((${prefixConditionSql(sql.ref('l.account_code'), arPrefix)} AND l.debit > 0) OR (${prefixConditionSql(sql.ref('l.account_code'), apPrefix)} AND l.credit > 0))`,
    )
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
      const side = sideOfAccount(l.account_code, regime) ?? 'receivable';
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
    const [entity, bookCurrency] = await Promise.all([
      resolveLegalEntity(ctx, input.legalEntityId),
      orgBookCurrency(ctx),
    ]);
    const opening = await openingEntryInForce(ctx, entity);
    if (!opening) throw noOpeningEntry();
    const { regime } = await effectiveBooksRegime(ctx, entity, dayAfter(opening.entryDate));
    const side = sideOfAccount(input.accountCode, regime);
    if (side === null) throw noOpeningLine(regime);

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
    if (!line) throw noOpeningLine(regime);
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
      const checkedAmount = assertBookAmount(invoice.amount, bookCurrency, { account: input.accountCode });
      const amount = new Decimal(checkedAmount);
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
      const unit = bookCurrency === 'VND' ? 'đồng' : bookCurrency;
      throw new DomainError(
        'OPENING_INVOICE_EXCEEDS_LINE',
        422,
        `Các hóa đơn cộng lại ${canonical(total)} ${unit}, vượt số dư đầu kỳ ${canonical(cap)} ${unit} của đối tượng này`,
        {
          lineAmount: canonical(cap),
          invoiced: canonical(total),
          currency: bookCurrency,
        },
      );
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

async function computeCarryOver(ctx: QueryContext, entity: string, options: { lockLines?: boolean } = {}): Promise<OpeningInvoiceCarryOverPreviewResult> {
  const opening = await openingEntryInForce(ctx, entity);
  if (!opening) throw noOpeningEntry();

  const source = await ctx.trx
    .selectFrom('ludy_finance.journal_entry as e')
    .select(['e.id', 'e.entry_date'])
    .where('e.org_id', '=', ctx.orgId)
    .where('e.legal_entity_id', '=', entity)
    .where('e.source_type', '=', OPENING_BALANCE_SOURCE)
    .where('e.id', '<>', opening.id)
    .where(({ exists, selectFrom }) =>
      exists(
        selectFrom('ludy_finance.journal_entry as r')
          .select('r.id')
          .whereRef('r.org_id', '=', 'e.org_id')
          .whereRef('r.reverses_entry_id', '=', 'e.id'),
      ),
    )
    .where(({ exists, selectFrom }) =>
      exists(
        selectFrom('ludy_finance.opening_invoice as o')
          .select('o.id')
          .whereRef('o.org_id', '=', 'e.org_id')
          .whereRef('o.entry_id', '=', 'e.id'),
      ),
    )
    .orderBy('e.created_at', 'desc')
    .orderBy('e.id', 'desc')
    .executeTakeFirst();

  if (!source) {
    return zOpeningInvoiceCarryOverPreviewResult.parse({
      legalEntityId: entity,
      sourceEntryId: null,
      targetEntryId: opening.id,
      targetOpeningDate: opening.entryDate,
      fitting: [],
      skipped: [],
    });
  }

  const sourceInvoices = await ctx.trx
    .selectFrom('ludy_finance.opening_invoice as o')
    .innerJoin('ludy_finance.journal_line as l', (join) =>
      join.onRef('l.org_id', '=', 'o.org_id').onRef('l.entry_id', '=', 'o.entry_id').onRef('l.line_no', '=', 'o.line_no'),
    )
    .innerJoin('ludy_kernel.party as p', (join) => join.onRef('p.org_id', '=', 'l.org_id').onRef('p.id', '=', 'l.party_id'))
    .select(['l.account_code', 'l.party_id', 'p.name as party_name', 'o.invoice_number', 'o.issue_date', 'o.due_date', 'o.amount'])
    .where('o.org_id', '=', ctx.orgId)
    .where('o.legal_entity_id', '=', entity)
    .where('o.entry_id', '=', source.id)
    .orderBy('l.account_code')
    .orderBy('p.name')
    .orderBy('o.issue_date')
    .orderBy('o.invoice_number')
    .limit(INVOICES_MAX)
    .execute();

  const { regime } = await effectiveBooksRegime(ctx, entity, dayAfter(opening.entryDate));
  const { receivable: arPrefix, payable: apPrefix } = openingAccountPrefixes(regime);

  const targetLines = await ctx.trx
    .selectFrom('ludy_finance.journal_line as l')
    .select(['l.line_no', 'l.account_code', 'l.debit', 'l.credit', 'l.party_id'])
    .where('l.org_id', '=', ctx.orgId)
    .where('l.entry_id', '=', opening.id)
    .where('l.party_id', 'is not', null)
    .where(
      sql<boolean>`((${prefixConditionSql(sql.ref('l.account_code'), arPrefix)} AND l.debit > 0) OR (${prefixConditionSql(sql.ref('l.account_code'), apPrefix)} AND l.credit > 0))`,
    )
    .limit(LINES_MAX)
    .execute();

  const targetByKey = new Map<string, { lineNo: number; side: 'receivable' | 'payable'; cap: InstanceType<typeof Decimal> }>();
  for (const l of targetLines) {
    if (!l.party_id) continue;
    const side = sideOfAccount(l.account_code, regime);
    if (!side) continue;
    targetByKey.set(`${l.account_code}\0${l.party_id}`, {
      lineNo: l.line_no,
      side,
      cap: new Decimal(side === 'receivable' ? l.debit : l.credit),
    });
  }

  if (options.lockLines && targetLines.length > 0) {
    // Acquire per-line advisory locks in ascending lineNo order (matching openingInvoiceReplace) before reading
    // alreadyPopulated or inserting, so concurrent carry_over and replace serialize cleanly without races.
    const lineNos = [...new Set(targetLines.map((l) => l.line_no))].sort((a, b) => a - b);
    await sql`
      WITH ordered AS MATERIALIZED (
        SELECT line_no
        FROM pg_catalog.unnest(${lineNos}::int[]) WITH ORDINALITY AS u(line_no, ord)
        ORDER BY u.ord
      )
      SELECT pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtextextended(${`finance.opening_invoice:${ctx.orgId}:${opening.id}:`} || line_no::text, 0)
      )
      FROM ordered
    `.execute(ctx.trx);
  }

  const existingTargetLines = await ctx.trx
    .selectFrom('ludy_finance.opening_invoice as o')
    .select('o.line_no')
    .distinct()
    .where('o.org_id', '=', ctx.orgId)
    .where('o.entry_id', '=', opening.id)
    .execute();
  const alreadyPopulated = new Set(existingTargetLines.map((r) => r.line_no));

  const groups = new Map<string, typeof sourceInvoices>();
  for (const row of sourceInvoices) {
    if (!row.party_id) continue;
    const key = `${row.account_code}\0${row.party_id}`;
    const list = groups.get(key);
    if (list) list.push(row);
    else groups.set(key, [row]);
  }

  const fitting: OpeningInvoiceCarryOverFittingItem[] = [];
  const skipped: OpeningInvoiceCarryOverSkippedItem[] = [];

  for (const [key, rows] of groups) {
    const target = targetByKey.get(key);
    if (!target) {
      for (const r of rows) {
        if (!r.party_id) continue;
        skipped.push({
          accountCode: r.account_code,
          partyId: r.party_id,
          partyName: r.party_name,
          invoiceNumber: r.invoice_number,
          issueDate: r.issue_date,
          dueDate: r.due_date,
          amount: canonical(new Decimal(r.amount)),
          reason: 'party_missing',
        });
      }
      continue;
    }

    if (alreadyPopulated.has(target.lineNo)) {
      for (const r of rows) {
        if (!r.party_id) continue;
        skipped.push({
          accountCode: r.account_code,
          partyId: r.party_id,
          partyName: r.party_name,
          invoiceNumber: r.invoice_number,
          issueDate: r.issue_date,
          dueDate: r.due_date,
          amount: canonical(new Decimal(r.amount)),
          reason: 'already_has_invoices',
        });
      }
      continue;
    }

    const validByDate: typeof rows = [];
    for (const r of rows) {
      if (!r.party_id) continue;
      if (r.issue_date > opening.entryDate) {
        skipped.push({
          accountCode: r.account_code,
          partyId: r.party_id,
          partyName: r.party_name,
          invoiceNumber: r.invoice_number,
          issueDate: r.issue_date,
          dueDate: r.due_date,
          amount: canonical(new Decimal(r.amount)),
          reason: 'issue_date_after_opening',
        });
      } else {
        validByDate.push(r);
      }
    }

    if (validByDate.length === 0) continue;

    const total = validByDate.reduce((sum, r) => sum.plus(new Decimal(r.amount)), new Decimal(0));
    if (total.greaterThan(target.cap)) {
      for (const r of validByDate) {
        if (!r.party_id) continue;
        skipped.push({
          accountCode: r.account_code,
          partyId: r.party_id,
          partyName: r.party_name,
          invoiceNumber: r.invoice_number,
          issueDate: r.issue_date,
          dueDate: r.due_date,
          amount: canonical(new Decimal(r.amount)),
          reason: 'exceeds_line',
        });
      }
      continue;
    }

    for (const r of validByDate) {
      if (!r.party_id) continue;
      fitting.push({
        accountCode: r.account_code,
        partyId: r.party_id,
        partyName: r.party_name,
        side: target.side,
        targetLineNo: target.lineNo,
        invoiceNumber: r.invoice_number,
        issueDate: r.issue_date,
        dueDate: r.due_date,
        amount: canonical(new Decimal(r.amount)),
      });
    }
  }

  return zOpeningInvoiceCarryOverPreviewResult.parse({
    legalEntityId: entity,
    sourceEntryId: source.id,
    targetEntryId: opening.id,
    targetOpeningDate: opening.entryDate,
    fitting,
    skipped,
  });
}

export const openingInvoiceCarryOverPreview = defineQuery({
  name: 'finance.opening_invoice.carry_over_preview',
  input: zOpeningInvoiceCarryOverInput,
  access: MANAGERS,
  handler: async (ctx, input: OpeningInvoiceCarryOverInput): Promise<OpeningInvoiceCarryOverPreviewResult> => {
    const entity = await resolveLegalEntity(ctx, input.legalEntityId);
    return computeCarryOver(ctx, entity);
  },
});

export const openingInvoiceCarryOver = defineCommand({
  name: 'finance.opening_invoice.carry_over',
  input: zOpeningInvoiceCarryOverInput,
  risk: 'R2',
  sideEffect: 'internal',
  access: MANAGERS,
  handler: async (ctx, input: OpeningInvoiceCarryOverInput): Promise<OpeningInvoiceCarryOverResult> => {
    if (ctx.actor.type !== 'user') throw usersOnly();
    const userId = ctx.actor.userId;
    const entity = await resolveLegalEntity(ctx, input.legalEntityId);

    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`finance.opening_invoice.carry_over:${ctx.orgId}:${entity}`}, 0))`.execute(ctx.trx);

    const plan = await computeCarryOver(ctx, entity, { lockLines: true });
    if (plan.fitting.length > 0) {
      const sorted = [...plan.fitting].sort((a, b) => a.targetLineNo - b.targetLineNo || a.invoiceNumber.localeCompare(b.invoiceNumber));
      await ctx.trx
        .insertInto('ludy_finance.opening_invoice')
        .values(
          sorted.map((r) => ({
            org_id: ctx.orgId,
            legal_entity_id: entity,
            entry_id: plan.targetEntryId,
            line_no: r.targetLineNo,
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
      source_entry_id: plan.sourceEntryId,
      target_entry_id: plan.targetEntryId,
      carried_count: plan.fitting.length,
      skipped_count: plan.skipped.length,
    });
    if (plan.fitting.length > 0) {
      await ctx.activity('finance.journal_entry', plan.targetEntryId, 'opening_invoice.carried_over', `Chuyển ${plan.fitting.length} hóa đơn đầu kỳ sang bút toán mới`);
    }

    return zOpeningInvoiceCarryOverResult.parse({
      legalEntityId: entity,
      sourceEntryId: plan.sourceEntryId,
      targetEntryId: plan.targetEntryId,
      carriedCount: plan.fitting.length,
      skippedCount: plan.skipped.length,
      skipped: plan.skipped,
    });
  },
});

export const openingInvoiceQueries = [openingInvoiceList, openingInvoiceCarryOverPreview];
export const openingInvoiceCommands = [openingInvoiceReplace, openingInvoiceCarryOver];
