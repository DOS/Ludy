// SPDX-License-Identifier: AGPL-3.0-only
// Read-only source query for AI-drafted opening invoice breakdown (#6907, Refs #6898, #12512).
// finance.opening_invoice.draft_source (owners and admins, human actor only):
// - Resolves (org_id, legal_entity_id) and loads the target party's in-force opening line (131/331 on VN, 1100/2000 on Global).
// - Closes its DB transaction immediately so the subsequent metered LLM call in apps/kernel/src/finance-opening-invoice-draft-ai.ts
//   never holds a PostgreSQL transaction or pool connection open.
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  zOpeningInvoiceDraftSource,
  zOpeningInvoiceDraftSourceInput,
  type AccountingRegime,
  type OpeningInvoiceDraftSource,
  type OpeningInvoiceDraftSourceInput,
} from '@ludy/kernel-contract';
import { DomainError, defineQuery } from '@ludy/kernel-runtime';
import { Decimal } from '@ludy/l10n-vn';
import { orgBookCurrency } from './book-currency.ts';
import { dayAfter } from './books.ts';
import { canonical } from './domain/money.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { openingEntryInForce } from './opening-balance.ts';
import { openingAccountPrefixes, sideOfAccount } from './opening-invoice.ts';
import { effectiveBooksRegime } from './statements-regime.ts';

const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];

const noOpeningEntry = () =>
  new DomainError('OPENING_INVOICE_NO_OPENING_ENTRY', 409, 'Pháp nhân này chưa có bút toán số dư đầu kỳ; hãy ghi sổ số dư đầu kỳ trước khi chia theo hóa đơn');

const noOpeningLine = (regime: AccountingRegime = 'tt133') => {
  const { receivable, payable } = openingAccountPrefixes(regime);
  return new DomainError(
    'OPENING_INVOICE_NO_OPENING_LINE',
    404,
    `Không có dòng số dư đầu kỳ phải thu (${receivable}, bên Nợ) hoặc phải trả (${payable}, bên Có) của đối tượng này trên tài khoản đã chọn; chỉ chia được các dòng đó theo hóa đơn`,
  );
};

const usersOnly = () => new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới tạo bản nháp hóa đơn đầu kỳ');

export const openingInvoiceDraftSource = defineQuery({
  name: 'finance.opening_invoice.draft_source',
  input: zOpeningInvoiceDraftSourceInput,
  access: MANAGERS,
  handler: async (ctx, input: OpeningInvoiceDraftSourceInput): Promise<OpeningInvoiceDraftSource> => {
    if (ctx.actor.type !== 'user') throw usersOnly();
    const [entity, bookCurrency] = await Promise.all([
      resolveLegalEntity(ctx, input.legalEntityId),
      orgBookCurrency(ctx),
    ]);
    const opening = await openingEntryInForce(ctx, entity);
    if (!opening) throw noOpeningEntry();
    const { regime } = await effectiveBooksRegime(ctx, entity, dayAfter(opening.entryDate));
    const side = sideOfAccount(input.accountCode, regime);
    if (side === null) throw noOpeningLine(regime);

    const line = await ctx.trx
      .selectFrom('ludy_finance.journal_line as l')
      .innerJoin('ludy_kernel.party as p', (join) => join.onRef('p.org_id', '=', 'l.org_id').onRef('p.id', '=', 'l.party_id'))
      .select(['l.line_no', 'l.debit', 'l.credit', 'p.name as party_name'])
      .where('l.org_id', '=', ctx.orgId)
      .where('l.entry_id', '=', opening.id)
      .where('l.account_code', '=', input.accountCode)
      .where('l.party_id', '=', input.partyId)
      .where(side === 'receivable' ? sql<boolean>`l.debit > 0` : sql<boolean>`l.credit > 0`)
      .executeTakeFirst();
    if (!line) throw noOpeningLine(regime);

    const lineAmount = canonical(new Decimal(side === 'receivable' ? line.debit : line.credit));
    return zOpeningInvoiceDraftSource.parse({
      legalEntityId: entity,
      entryId: opening.id,
      lineNo: line.line_no,
      partyId: input.partyId,
      partyName: line.party_name,
      accountCode: input.accountCode,
      openingDate: opening.entryDate,
      lineAmount,
      bookCurrency,
      side,
    });
  },
});

export const openingInvoiceDraftQueries = [openingInvoiceDraftSource];
