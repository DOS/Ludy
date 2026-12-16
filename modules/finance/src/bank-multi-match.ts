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
import { bankLineStates, findBankLines } from './bank-match.ts';
import {
  allocationProblems,
  openInvoices,
  suggestManyToOne,
  suggestOneToMany,
  unallocatedOf,
  voucherLinesFor,
  type MultiMatchInvoiceRow,
  type MultiMatchLine,
} from './domain/bank-multi-match.ts';
import { resolveLegalEntity } from './legal-entity.ts';

const STAFF: readonly MemberRole[] = ['owner', 'admin', 'member'];
// The newest invoices of the party read to lay its balance over; past this the oldest open ones are not seen (truncated).
const INVOICE_ROWS = 500;
const DESCRIPTION_MAX = 300;

export const bankMultiMatchCandidates = defineQuery({
  name: 'finance.bank.multi_match_candidates',
  input: zBankMultiMatchInput,
  access: STAFF,
  handler: async (ctx, input): Promise<BankMultiMatch> => {
    const ids = [...new Set(input.bankLineIds.map((id) => id.toLowerCase()))];
    const stored = await findBankLines(ctx, ids);
    if (stored.length !== ids.length) throw new DomainError('BANK_LINE_NOT_FOUND', 404, 'Không tìm thấy dòng sao kê; hãy tải lại trang ngân hàng');
    // The order the person gave, so the drafts come back in it.
    const byId = new Map(stored.map((l) => [l.id.toLowerCase(), l]));
    const lines = ids.flatMap((id) => (byId.get(id) ? [byId.get(id)!] : []));
    const first = lines[0]!;
    const inflow = new Decimal(first.amount).greaterThan(0);
    const problems: string[] = [];
    for (const line of lines) {
      const amount = new Decimal(line.amount);
      if (amount.isZero() || amount.greaterThan(0) !== inflow) problems.push('MIXED_DIRECTION');
      if (!amount.isInteger() || amount.abs().greaterThanOrEqualTo('1e15')) problems.push('NOT_WHOLE_DONG');
      if (line.legalEntityId !== first.legalEntityId) problems.push('MIXED_ENTITY');
      if (line.bankAccount !== first.bankAccount) problems.push('MIXED_ACCOUNT');
    }
    if (problems.length > 0) {
      throw new DomainError('BANK_MULTI_MATCH_LINES', 422, 'Các dòng sao kê phải cùng tài khoản, cùng pháp nhân, cùng chiều tiền và là số đồng chẵn', { problems: [...new Set(problems)] });
    }
    const legalEntityId = await resolveLegalEntity(ctx, first.legalEntityId);
    const states = await bankLineStates(ctx, lines.map((l) => l.id));
    for (const line of lines) {
      const state = states.get(line.id);
      if (state?.status === 'matched') throw new DomainError('BANK_LINE_MATCHED', 409, `Dòng sao kê đã có chứng từ ${state.code}`, { bankLineId: line.id, voucherId: state.voucherId, code: state.code });
      if (state?.status === 'proposed') throw new DomainError('BANK_LINE_PROPOSED', 409, 'Dòng sao kê đang có chứng từ chờ duyệt', { bankLineId: line.id, proposalId: state.proposalId });
    }
    const party = await ctx.trx.selectFrom('ludy_kernel.party').select('id').where('org_id', '=', ctx.orgId).where('id', '=', input.partyId).executeTakeFirst();
    if (!party) throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy đối tượng đã chọn; hãy chọn lại');

    // Balance and invoices as of the latest line's date.
    const asOf = lines.reduce((max, l) => (l.date > max ? l.date : max), first.date);
    const side = inflow ? sql<string>`coalesce(pg_catalog.sum(l.debit) - pg_catalog.sum(l.credit), 0)` : sql<string>`coalesce(pg_catalog.sum(l.credit) - pg_catalog.sum(l.debit), 0)`;
    const balanceRow = await ctx.trx
      .selectFrom('ludy_finance.journal_line as l')
      .innerJoin('ludy_finance.journal_entry as e', (join) => join.onRef('e.org_id', '=', 'l.org_id').onRef('e.id', '=', 'l.entry_id'))
      .select(side.as('balance'))
      .where('l.org_id', '=', ctx.orgId)
      .where('l.legal_entity_id', '=', legalEntityId)
      .where('l.party_id', '=', party.id)
      .where('l.account_code', 'like', inflow ? '131%' : '331%')
      .where('e.entry_date', '<=', asOf)
      .executeTakeFirst();
    const balance = new Decimal(balanceRow?.balance ?? '0').toFixed();
    // VND invoices only: a foreign-currency one settles through the voucher form's FX path (515/635).
    const rows = await ctx.trx
      .selectFrom('ludy_finance.purchase_document as d')
      .leftJoin('ludy_finance.purchase_document_void as x', (join) => join.onRef('x.org_id', '=', 'd.org_id').onRef('x.document_id', '=', 'd.id'))
      .select(['d.id', 'd.invoice_series', 'd.invoice_number', 'd.invoice_date', 'd.total'])
      .where('d.org_id', '=', ctx.orgId)
      .where('d.legal_entity_id', '=', legalEntityId)
      .where('d.party_id', '=', party.id)
      .where('d.direction', '=', inflow ? 'sale' : 'purchase')
      .where('d.currency', '=', 'VND')
      .where('d.total', '>', '0')
      .where('d.invoice_date', '<=', asOf)
      .where('x.document_id', 'is', null)
      .orderBy('d.invoice_date', 'desc')
      .orderBy('d.id', 'desc')
      .limit(INVOICE_ROWS)
      .execute();
    const invoiceRows: MultiMatchInvoiceRow[] = rows.map((r) => ({
      id: r.id,
      series: r.invoice_series,
      number: r.invoice_number,
      date: r.invoice_date,
      total: new Decimal(r.total).toFixed(),
    }));
    const allOpen = openInvoices(balance, invoiceRows);
    // The balance reaches past the rows read: older open invoices exist that were not seen.
    const readAll = rows.length < INVOICE_ROWS || allOpen.length < invoiceRows.length;
    const invoices = allOpen.slice(0, BANK_MULTI_MATCH_INVOICES_MAX);
    const truncated = !readAll || allOpen.length > BANK_MULTI_MATCH_INVOICES_MAX;

    const matchLines: MultiMatchLine[] = lines.map((l) => ({ id: l.id, amount: new Decimal(l.amount).abs().toFixed(0) }));
    const mode = matchLines.length === 1 ? 'one_to_many' : 'many_to_one';
    let fit: BankMultiMatch['fit'];
    let allocations: BankMultiMatch['allocations'];
    if (input.allocations) {
      const refused = allocationProblems(matchLines, invoices, input.allocations);
      if (refused.length > 0) {
        throw new DomainError('BANK_MULTI_MATCH_INVALID', 422, 'Số phân bổ vượt quá số tiền của dòng sao kê hoặc phần còn nợ của hóa đơn; hãy sửa lại', { problems: refused });
      }
      allocations = input.allocations.map((a) => ({ bankLineId: byId.get(a.bankLineId.toLowerCase())!.id, invoiceId: a.invoiceId, amount: a.amount }));
      const rest = unallocatedOf(matchLines, allocations);
      const invoiceLeft = invoices.some((i) => {
        const used = allocations.filter((a) => a.invoiceId.toLowerCase() === i.id.toLowerCase()).reduce((acc, a) => acc.plus(a.amount), new Decimal(0));
        return used.greaterThan(0) && used.lessThan(i.open);
      });
      fit = allocations.length === 0 ? 'none' : rest.every((r) => r.amount === '0') && !invoiceLeft ? 'exact' : 'partial';
    } else {
      const suggestion = mode === 'one_to_many' ? suggestOneToMany(matchLines[0]!, invoices) : suggestManyToOne(matchLines, invoices);
      fit = suggestion.fit;
      allocations = suggestion.allocations;
    }
    const unallocated = unallocatedOf(matchLines, allocations);
    const drafts =
      fit === 'none'
        ? []
        : lines.map((line, i) => {
            const request: CashVoucherRequest = {
              type: inflow ? 'bank_credit' : 'bank_debit',
              date: line.date,
              cashAccount: line.bankAccount,
              partyId: party.id,
              description: line.description.replace(/\s+/g, ' ').trim().slice(0, DESCRIPTION_MAX).trim() || (inflow ? 'Thu tiền qua ngân hàng' : 'Chi tiền qua ngân hàng'),
              lines: voucherLinesFor(matchLines[i]!, inflow, invoices, allocations),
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
