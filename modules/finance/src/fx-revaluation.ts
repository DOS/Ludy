// SPDX-License-Identifier: AGPL-3.0-only
// finance.fx.revaluation: the year-end revaluation worksheet of foreign-currency balances (#6896, slice 1), read only. For one legal entity and a reporting date it lists the open foreign-currency invoices (131
// sales, 331 purchases, as they stood on the date: fx-open-as-at.ts) and the balances the user typed (cash and bank in foreign currency, loans, deposits and margins: the ledger keeps VND only, so it cannot know
// them), sets each at the rate typed for its currency, and gives the revalued amount, the difference and the totals. Nothing is posted and nothing is stored: the rates, the bank and the typed rows travel with
// the ask. Rates are never fixed or fetched. The rules and the pure arithmetic are in domain/fx-revaluation.ts; the regime decides only where the difference goes (shown, not posted). A worksheet: provisional until
// the accountant confirms it (#61).
import { sql } from 'kysely';
import { CURRENCY_MINOR_UNITS, zFxRevaluationInput, type AccountingRegime, type FxRevaluation, type FxRevaluationInput } from '@ludy/kernel-contract';
import { FX_REVALUATION_INVOICES_MAX } from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { money } from '@ludy/l10n-vn';
import { prefixConditionSql } from './account-prefix-sql.ts';
import { booksOn, regimeOf } from './books.ts';
import { orgBookCurrency } from './book-currency.ts';
import { accountFor, isInternationalRegime } from './domain/account-map.ts';
import { buildFxRevaluation, accountSide, type InvoiceItem, type TypedItem } from './domain/fx-revaluation.ts';
import { checkRate } from './domain/foreign-currency.ts';
import { MoneyError, canonical, checkAmount, minorUnits } from './domain/money.ts';
import { loadOpenForeignInvoicesAsAt } from './fx-open-as-at.ts';
import { resolveLegalEntity } from './legal-entity.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

// The ledger's balance of each account (and its sub-accounts) of the entity on the date, as a debit balance for an asset and a credit balance for a liability (class 3 under VN, class 2 under international regimes), in one read of the entity's lines.
// The codes come from ACCOUNT_CODE_PATTERN (digits and an optional dotted suffix), so the LIKE pattern holds no wildcard.
async function ledgerBalances(ctx: QueryContext, entity: string, codes: readonly string[], asOf: string, regime: AccountingRegime): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (codes.length === 0) return out;
  const liabilityPrefix = isInternationalRegime(regime) ? '2' : '3';
  const parsedPrefixes = codes.map((c) => c.match(/^[0-9]+/)?.[0]).filter((p): p is string => Boolean(p));
  const digitPrefixes = parsedPrefixes.length === codes.length ? [...new Set(parsedPrefixes)] : [];
  const prefixFilter =
    digitPrefixes.length > 0
      ? sql`AND (${sql.join(digitPrefixes.map((p) => prefixConditionSql(sql.ref('l.account_code'), p)), sql` OR `)})`
      : sql``;
  const { rows } = await sql<{ code: string; balance: string }>`
    SELECT c.code,
           coalesce(pg_catalog.sum(CASE WHEN pg_catalog.left(c.code, 1) = ${liabilityPrefix} THEN x.credit - x.debit ELSE x.debit - x.credit END), 0)::text AS balance
      FROM pg_catalog.unnest(${sql.val([...codes])}::text[]) AS c(code)
      LEFT JOIN (
        SELECT l.account_code, l.debit, l.credit
          FROM ludy_finance.journal_line l
          JOIN ludy_finance.journal_entry e ON e.org_id = l.org_id AND e.id = l.entry_id
         WHERE l.org_id = ${ctx.orgId}::uuid
           AND l.legal_entity_id = ${entity}::uuid
           AND e.entry_date <= ${asOf}::date
           ${prefixFilter}
      ) x ON x.account_code LIKE c.code || '%'
     GROUP BY c.code`.execute(ctx.trx);
  for (const r of rows) out.set(r.code, canonical(money(r.balance)));
  return out;
}

export async function financeFxRevaluation(ctx: QueryContext, input: FxRevaluationInput): Promise<FxRevaluation> {
  const [entity, bookCurrency] = await Promise.all([
    resolveLegalEntity(ctx, input.legalEntityId),
    orgBookCurrency(ctx),
  ]);
  const regime = regimeOf(await booksOn(ctx, entity, input.asOf));
  // Open AR/AP accounts (131/331 under VN, 1100/2000 under international regimes) come from the open invoices: a typed row on them would be counted twice.
  const arAccount = accountFor(regime, 'accounts_receivable');
  const apAccount = accountFor(regime, 'accounts_payable');
  const bookUnits = minorUnits(bookCurrency);
  const rates = new Map<string, string>();
  for (const r of input.rates) {
    if (r.currency === bookCurrency) {
      throw new DomainError('FX_REVALUATION_CURRENCY', 422, `${bookCurrency} là đồng tiền ghi sổ nên không đánh giá lại tỷ giá`, { currency: r.currency });
    }
    if (rates.has(r.currency)) throw new DomainError('FX_REVALUATION_RATE_DUPLICATE', 422, `Tỷ giá ${r.currency} nhập hai lần; mỗi loại tiền một tỷ giá`, { currency: r.currency });
    try {
      rates.set(r.currency, canonical(checkRate(r.rate)));
    } catch (error) {
      if (error instanceof MoneyError) throw new DomainError('FX_REVALUATION_RATE', 422, `Tỷ giá ${r.currency} không hợp lệ: phải lớn hơn 0 và tối đa 10 chữ số thập phân`, { currency: r.currency });
      throw error;
    }
  }
  const raw: Array<Omit<TypedItem, 'bookVnd' | 'bookSource'> & { bookVnd: string | undefined }> = [];
  for (const item of input.items) {
    const side = accountSide(item.account, regime);
    const fromInvoices =
      item.account.startsWith(arAccount) ||
      arAccount.startsWith(item.account) ||
      item.account.startsWith(apAccount) ||
      apAccount.startsWith(item.account);
    if (side === null || fromInvoices) {
      const allowedClasses = isInternationalRegime(regime) ? 'loại 1 (tài sản) và loại 2 (nợ phải trả)' : 'loại 1, 2 (tài sản) và loại 3 (nợ phải trả)';
      throw new DomainError(
        'FX_REVALUATION_ACCOUNT',
        422,
        `Tài khoản ${item.account} không nhập tay được: chỉ tài khoản ${allowedClasses}, trừ ${arAccount} và ${apAccount} lấy từ hóa đơn`,
        { account: item.account },
      );
    }
    if (item.currency === bookCurrency) {
      throw new DomainError('FX_REVALUATION_CURRENCY', 422, `${bookCurrency} là đồng tiền ghi sổ nên không đánh giá lại tỷ giá`, { currency: item.currency });
    }
    if (CURRENCY_MINOR_UNITS[item.currency] === undefined) throw new DomainError('FX_REVALUATION_CURRENCY', 422, `Chưa hỗ trợ loại tiền ${item.currency}`, { currency: item.currency });
    let foreignBalance: string;
    try {
      foreignBalance = checkAmount(item.foreignBalance, item.currency);
    } catch (error) {
      if (error instanceof MoneyError) throw new DomainError('FX_REVALUATION_AMOUNT', 422, `Số dư ${item.currency} của tài khoản ${item.account} không hợp lệ: ${error.message}`, { account: item.account });
      throw error;
    }
    if (item.bookVnd !== undefined && money(item.bookVnd).decimalPlaces() > bookUnits) {
      const rule = bookUnits === 0 ? 'phải là số đồng nguyên' : `chỉ được tối đa ${bookUnits} chữ số thập phân (${bookCurrency})`;
      throw new DomainError('FX_REVALUATION_AMOUNT', 422, `Giá trị sổ sách của tài khoản ${item.account} ${rule}`, { account: item.account });
    }
    raw.push({ account: item.account, currency: item.currency, label: item.label && item.label !== '' ? item.label : null, foreignBalance, bookVnd: item.bookVnd !== undefined ? canonical(money(item.bookVnd)) : undefined });
  }
  // Two rows that take their book value from the ledger must not cover the same balance (an account and itself, or an account and one of its sub-accounts): each would get all of it and it would count twice.
  const fromLedger = raw.filter((r) => r.bookVnd === undefined).map((r) => r.account);
  for (const [i, a] of fromLedger.entries()) {
    const clash = fromLedger.find((b, j) => j !== i && (a.startsWith(b) || b.startsWith(a)));
    if (clash !== undefined) throw new DomainError('FX_REVALUATION_OVERLAP', 422, `Tài khoản ${a} và ${clash} cùng lấy số dư sổ cái nên bị tính hai lần; hãy nhập giá trị sổ sách cho một trong hai`, { account: a, other: clash });
  }
  const ledger = await ledgerBalances(ctx, entity, [...new Set(fromLedger)], input.asOf, regime);
  const typed: TypedItem[] = raw.map((r) => ({
    account: r.account,
    currency: r.currency,
    label: r.label,
    foreignBalance: r.foreignBalance,
    bookVnd: r.bookVnd ?? ledger.get(r.account) ?? '0',
    bookSource: r.bookVnd !== undefined ? 'typed' : 'ledger',
  }));
  const invoices: InvoiceItem[] = [];
  let truncated = false;
  for (const direction of ['sale', 'purchase'] as const) {
    const found = await loadOpenForeignInvoicesAsAt(ctx, { legalEntityId: entity, direction, asOf: input.asOf, limit: FX_REVALUATION_INVOICES_MAX, bookCurrency, regime });
    if (found.more) truncated = true;
    invoices.push(...found.invoices.map((i): InvoiceItem => ({ direction, ...i })));
  }
  return buildFxRevaluation({
    asOf: input.asOf,
    legalEntityId: entity,
    regime,
    bankName: input.bankName && input.bankName !== '' ? input.bankName : null,
    rates,
    excluded: new Set(input.excludedDocumentIds.map((id) => id.toLowerCase())),
    invoices,
    typed,
    truncated,
    bookCurrency,
  });
}

export const financeFxRevaluationQuery = defineQuery({
  name: 'finance.fx.revaluation',
  input: zFxRevaluationInput,
  access: ALL,
  handler: (ctx, input): Promise<FxRevaluation> => financeFxRevaluation(ctx, input),
});
