// SPDX-License-Identifier: AGPL-3.0-only
// finance.fx.revaluation: the year-end revaluation worksheet of foreign-currency balances (#6896, slice 1), read only. For one legal entity and a reporting date it lists the open foreign-currency invoices (131
// sales, 331 purchases, as they stood on the date: fx-open-as-at.ts) and the balances the user typed (cash and bank in foreign currency, loans, deposits and margins: the ledger keeps VND only, so it cannot know
// them), sets each at the rate typed for its currency, and gives the revalued amount, the difference and the totals. Nothing is posted and nothing is stored: the rates, the bank and the typed rows travel with
// the ask. Rates are never fixed or fetched. The rules and the pure arithmetic are in domain/fx-revaluation.ts; the regime decides only where the difference goes (shown, not posted). A worksheet: provisional until
// the accountant confirms it (#61).
import { sql } from 'kysely';
import { CURRENCY_MINOR_UNITS, zFxRevaluationInput, type FxRevaluation, type FxRevaluationInput } from '@ludy/kernel-contract';
import { FX_REVALUATION_INVOICES_MAX } from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { money } from '@ludy/l10n-vn';
import { booksOn } from './books.ts';
import { buildFxRevaluation, accountSide, type InvoiceItem, type TypedItem } from './domain/fx-revaluation.ts';
import { MoneyError, canonical, checkAmount, checkRate } from './domain/money.ts';
import { loadOpenForeignInvoicesAsAt } from './fx-open-as-at.ts';
import { resolveLegalEntity } from './legal-entity.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

// 131 and 331 come from the open invoices: a typed row on them would be counted twice.
const FROM_INVOICES = ['131', '331'];

// The ledger's balance of an account (and its sub-accounts) of the entity on the date, as a debit balance for an asset and a credit balance for a liability.
async function ledgerBalance(ctx: QueryContext, entity: string, account: string, side: 'asset' | 'liability', asOf: string): Promise<string> {
  const { rows } = await sql<{ balance: string }>`
    SELECT coalesce(pg_catalog.sum(${side === 'asset' ? sql`l.debit - l.credit` : sql`l.credit - l.debit`}), 0)::text AS balance
      FROM ludy_finance.journal_line l
      JOIN ludy_finance.journal_entry e ON e.org_id = l.org_id AND e.id = l.entry_id
     WHERE l.org_id = ${ctx.orgId}::uuid
       AND l.legal_entity_id = ${entity}::uuid
       AND e.entry_date <= ${asOf}::date
       AND l.account_code LIKE ${`${account}%`}`.execute(ctx.trx);
  return canonical(money(rows[0]?.balance ?? '0'));
}

export async function financeFxRevaluation(ctx: QueryContext, input: FxRevaluationInput): Promise<FxRevaluation> {
  const entity = await resolveLegalEntity(ctx, input.legalEntityId);
  const rates = new Map<string, string>();
  for (const r of input.rates) {
    if (rates.has(r.currency)) throw new DomainError('FX_REVALUATION_RATE_DUPLICATE', 422, `Tỷ giá ${r.currency} nhập hai lần; mỗi loại tiền một tỷ giá`, { currency: r.currency });
    try {
      rates.set(r.currency, canonical(checkRate(r.rate)));
    } catch (error) {
      if (error instanceof MoneyError) throw new DomainError('FX_REVALUATION_RATE', 422, `Tỷ giá ${r.currency} không hợp lệ: phải lớn hơn 0 và tối đa 10 chữ số thập phân`, { currency: r.currency });
      throw error;
    }
  }
  const typed: TypedItem[] = [];
  for (const item of input.items) {
    const side = accountSide(item.account);
    if (side === null || FROM_INVOICES.includes(item.account.slice(0, 3))) {
      throw new DomainError(
        'FX_REVALUATION_ACCOUNT',
        422,
        `Tài khoản ${item.account} không nhập tay được: chỉ tài khoản loại 1, 2 (tài sản) và loại 3 (nợ phải trả), trừ 131 và 331 lấy từ hóa đơn`,
        { account: item.account },
      );
    }
    if (CURRENCY_MINOR_UNITS[item.currency] === undefined) throw new DomainError('FX_REVALUATION_CURRENCY', 422, `Chưa hỗ trợ loại tiền ${item.currency}`, { currency: item.currency });
    let foreignBalance: string;
    try {
      foreignBalance = checkAmount(item.foreignBalance, item.currency);
    } catch (error) {
      if (error instanceof MoneyError) throw new DomainError('FX_REVALUATION_AMOUNT', 422, `Số dư ${item.currency} của tài khoản ${item.account} không hợp lệ: ${error.message}`, { account: item.account });
      throw error;
    }
    if (item.bookVnd !== undefined && money(item.bookVnd).decimalPlaces() > 0) {
      throw new DomainError('FX_REVALUATION_AMOUNT', 422, `Giá trị sổ sách của tài khoản ${item.account} phải là số đồng nguyên`, { account: item.account });
    }
    typed.push({
      account: item.account,
      currency: item.currency,
      label: item.label && item.label !== '' ? item.label : null,
      foreignBalance,
      bookVnd: item.bookVnd !== undefined ? canonical(money(item.bookVnd)) : await ledgerBalance(ctx, entity, item.account, side, input.asOf),
      bookSource: item.bookVnd !== undefined ? 'typed' : 'ledger',
    });
  }
  const books = await booksOn(ctx, entity, input.asOf);
  const invoices: InvoiceItem[] = [];
  let truncated = false;
  for (const direction of ['sale', 'purchase'] as const) {
    const found = await loadOpenForeignInvoicesAsAt(ctx, { legalEntityId: entity, direction, asOf: input.asOf, limit: FX_REVALUATION_INVOICES_MAX });
    if (found.more) truncated = true;
    invoices.push(...found.invoices.map((i): InvoiceItem => ({ direction, ...i })));
  }
  return buildFxRevaluation({
    asOf: input.asOf,
    legalEntityId: entity,
    regime: books.regime === 'tt99' ? 'tt99' : 'tt133',
    bankName: input.bankName && input.bankName !== '' ? input.bankName : null,
    rates,
    excluded: new Set(input.excludedDocumentIds.map((id) => id.toLowerCase())),
    invoices,
    typed,
    truncated,
  });
}

export const financeFxRevaluationQuery = defineQuery({
  name: 'finance.fx.revaluation',
  input: zFxRevaluationInput,
  access: ALL,
  handler: (ctx, input): Promise<FxRevaluation> => financeFxRevaluation(ctx, input),
});
