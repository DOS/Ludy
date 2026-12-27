// SPDX-License-Identifier: AGPL-3.0-only
// finance.bad_debt.provision (#8159, slice 1): the year-end worksheet of the doubtful-debt provision of ONE legal entity as of a reporting date, read only. The overdue invoices, their due dates and the bands are those of
// finance.receivable.review (#6881, receivableReview, the reminders' own loader), so this worksheet and the review agree; the share of each band is the table of domain/bad-debt-provision.ts (Circular 48/2019/TT-BTC Art. 6
// cl. 2 pt. a, dated), which the person may override per invoice; the 2293 balance is read from the ledger. Nothing is posted, provided for or stored, and no model is called: the entry the worksheet leads to is a general
// journal voucher the person fills (apps/app) and an owner approves in the Inbox, so no write path is added here. The accountant decides which debts to provide for (#61).
//
// Cost (performance is on the review checklist): the review's bounded read (at most CASH_FORECAST_PARTIES_MAX customers and CASH_FORECAST_DOCUMENTS_MAX invoices; one row more than a bound tells it was hit, and the
// worksheet is then `truncated` and offers no entry) plus one aggregate on ludy_finance.journal_line by (org_id, legal_entity_id, account_code prefix, entry_date <= asOf), the predicates the aging read uses.
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import { BAD_DEBT_ROWS_MAX, zBadDebtProvisionInput, type BadDebtProvision, type BadDebtProvisionInput } from '@ludy/kernel-contract';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { Decimal } from '@ludy/l10n-vn';
import { prefixConditionSql } from './account-prefix-sql.ts';
import { orgBookCurrency } from './book-currency.ts';
import { badDebtAccountsFor, buildBadDebtProvision, overrideProblem, ruleFor } from './domain/bad-debt-provision.ts';
import { canonical } from './domain/money.ts';
import { receivableReview } from './receivable-review.ts';
import { effectiveBooksRegime } from './statements-regime.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

// Default Vietnam doubtful-debt provision account and its sub-accounts (international regimes resolve 1110 via badDebtAccountsFor).
export const PROVISION_ACCOUNT = '2293';

// The allowance/provision balance of an entity on a day: credit less debit of every line on the resolved provision account dated on or before the day.
export async function provisionBalance(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  entity: string,
  asOf: string,
  provisionAccount: string = PROVISION_ACCOUNT,
): Promise<string> {
  const { rows } = await sql<{ balance: string | null }>`
    SELECT sum(l.credit - l.debit) AS balance
    FROM ludy_finance.journal_line l
    JOIN ludy_finance.journal_entry j ON j.org_id = l.org_id AND j.id = l.entry_id
    WHERE l.org_id = ${ctx.orgId}::uuid AND l.legal_entity_id = ${entity}::uuid AND ${prefixConditionSql(sql.ref('l.account_code'), provisionAccount)} AND j.entry_date <= ${asOf}::date`.execute(ctx.trx);
  return canonical(new Decimal(rows[0]?.balance ?? '0'));
}

export async function badDebtProvision(ctx: QueryContext, input: BadDebtProvisionInput): Promise<BadDebtProvision> {
  const review = await receivableReview(ctx, { ...(input.asOf !== undefined ? { asOf: input.asOf } : {}), ...(input.legalEntityId !== undefined ? { legalEntityId: input.legalEntityId } : {}), rows: BAD_DEBT_ROWS_MAX });
  const problem = overrideProblem(review.invoices.map((i) => i.documentId), input.overrides);
  if (problem?.problem === 'duplicate') {
    throw new DomainError('BAD_DEBT_OVERRIDE_DUPLICATE', 422, 'Một hóa đơn có hai tỷ lệ nhập tay; mỗi hóa đơn chỉ một tỷ lệ', { documentId: problem.documentId });
  }
  if (problem?.problem === 'unknown') {
    throw new DomainError('BAD_DEBT_OVERRIDE_UNKNOWN', 422, 'Tỷ lệ nhập tay cho một hóa đơn không nằm trong danh sách nợ quá hạn của ngày báo cáo', { documentId: problem.documentId });
  }
  const [{ regime }, bookCurrency] = await Promise.all([
    effectiveBooksRegime(ctx, review.legalEntityId, review.asOf),
    orgBookCurrency(ctx),
  ]);
  const accounts = badDebtAccountsFor(regime);
  const existing = await provisionBalance(ctx, review.legalEntityId, review.asOf, accounts.provision);
  const built = buildBadDebtProvision(review.invoices, input.overrides, existing, bookCurrency);
  return {
    asOf: review.asOf,
    legalEntityId: review.legalEntityId,
    regime,
    bookCurrency,
    accounts,
    rule: ruleFor(review.asOf, regime),
    ...built,
    undated: review.undated,
    truncated: review.truncated,
    provisional: true,
  };
}

export const financeBadDebtProvisionQuery = defineQuery({
  name: 'finance.bad_debt.provision',
  input: zBadDebtProvisionInput,
  access: ALL,
  handler: (ctx, input) => badDebtProvision(ctx, input),
});
