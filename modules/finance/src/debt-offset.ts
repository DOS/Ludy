// SPDX-License-Identifier: AGPL-3.0-only
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  DEBT_OFFSET_CANDIDATES_MAX,
  isInternationalRegime,
  zDebtOffsetCandidates,
  zDebtOffsetCandidatesInput,
  type AccountingRegime,
  type DebtOffsetCandidatesInput,
  type DebtOffsetCandidate,
  type DebtOffsetCandidates,
  type DebtOffsetProposeInput,
  zDebtOffsetProposeInput,
  type JournalVoucherRequest,
} from '@ludy/kernel-contract';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { Decimal } from '@ludy/l10n-vn';
import { prefixConditionSql } from './account-prefix-sql.ts';
import { assertBookAmount, orgBookCurrency } from './book-currency.ts';
import { accountFor } from './domain/account-map.ts';
import { canonical } from './domain/money.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { databaseToday } from './period-lock.ts';
import { effectiveBooksRegime } from './statements-regime.ts';

const STAFF: readonly MemberRole[] = ['owner', 'admin', 'member'];

export interface DebtOffsetAccounts {
  readonly receivable: string;
  readonly payable: string;
}

export function debtOffsetAccountsForRegime(regime: AccountingRegime): DebtOffsetAccounts {
  return {
    receivable: accountFor(regime, 'accounts_receivable'),
    payable: accountFor(regime, 'accounts_payable'),
  };
}

export async function debtOffsetCandidates(ctx: QueryContext, input: DebtOffsetCandidatesInput): Promise<DebtOffsetCandidates> {
  const entity = await resolveLegalEntity(ctx, input.legalEntityId);
  const today = await databaseToday(ctx.trx);
  const asOf = input.asOf !== undefined && input.asOf < today ? input.asOf : today;
  const { regime } = await effectiveBooksRegime(ctx, entity, asOf);
  const accounts = debtOffsetAccountsForRegime(regime);

  const rows = await sql<{
    kept_id: string;
    kept_name: string;
    open131: string;
    open331: string;
  }>`
    WITH balances AS (
      SELECT
        coalesce(p.duplicate_of, p.id) AS party_id,
        sum(CASE WHEN ${prefixConditionSql(sql.ref('l.account_code'), accounts.receivable)} THEN l.debit - l.credit ELSE 0 END) AS open131,
        sum(CASE WHEN ${prefixConditionSql(sql.ref('l.account_code'), accounts.payable)} THEN l.credit - l.debit ELSE 0 END) AS open331
      FROM ludy_finance.journal_line l
      JOIN ludy_finance.journal_entry j ON j.org_id = l.org_id AND j.id = l.entry_id
      JOIN ludy_kernel.party p ON p.org_id = l.org_id AND p.id = l.party_id
      WHERE l.org_id = ${ctx.orgId}::uuid
        AND l.legal_entity_id = ${entity}::uuid
        AND (${prefixConditionSql(sql.ref('l.account_code'), accounts.receivable)} OR ${prefixConditionSql(sql.ref('l.account_code'), accounts.payable)})
        AND j.entry_date <= ${asOf}::date
      GROUP BY coalesce(p.duplicate_of, p.id)
    )
    SELECT
      b.party_id::text AS kept_id,
      coalesce(k.name, p.name) AS kept_name,
      b.open131::text,
      b.open331::text
    FROM balances b
    JOIN ludy_kernel.party p ON p.org_id = ${ctx.orgId}::uuid AND p.id = b.party_id
    LEFT JOIN ludy_kernel.party k ON k.org_id = p.org_id AND k.id = p.duplicate_of
    WHERE b.open131 > 0 AND b.open331 > 0
    ORDER BY k.name ASC, p.name ASC, b.party_id ASC
    LIMIT ${DEBT_OFFSET_CANDIDATES_MAX + 1}`.execute(ctx.trx);

  const truncated = rows.rows.length > DEBT_OFFSET_CANDIDATES_MAX;
  const candidates: DebtOffsetCandidate[] = [];
  for (const r of rows.rows.slice(0, DEBT_OFFSET_CANDIDATES_MAX)) {
    const raw131 = new Decimal(r.open131);
    const raw331 = new Decimal(r.open331);
    const offsetable = raw131.lessThan(raw331) ? raw131 : raw331;
    if (offsetable.greaterThan(0)) {
      candidates.push({
        partyId: r.kept_id,
        partyName: r.kept_name.slice(0, 300),
        open131: canonical(raw131),
        open331: canonical(raw331),
        offsetable: canonical(offsetable),
      });
    }
  }

  return zDebtOffsetCandidates.parse({
    asOf,
    legalEntityId: entity,
    candidates,
    truncated,
  });
}

export const financeDebtOffsetCandidatesQuery = defineQuery({
  name: 'finance.debt_offset.candidates',
  input: zDebtOffsetCandidatesInput,
  access: STAFF,
  handler: (ctx, input) => debtOffsetCandidates(ctx, input),
});

export async function debtOffsetPropose(ctx: QueryContext, input: DebtOffsetProposeInput): Promise<JournalVoucherRequest> {
  const bookCurrency = await orgBookCurrency(ctx);
  const entity = await resolveLegalEntity(ctx, input.legalEntityId);
  const today = await databaseToday(ctx.trx);
  const asOf = input.asOf !== undefined && input.asOf < today ? input.asOf : today;
  const { regime } = await effectiveBooksRegime(ctx, entity, asOf);
  const accounts = debtOffsetAccountsForRegime(regime);

  const partyRow = await ctx.trx
    .selectFrom('ludy_kernel.party as p')
    .leftJoin('ludy_kernel.party as k', (join) => join.onRef('k.org_id', '=', 'p.org_id').onRef('k.id', '=', 'p.duplicate_of'))
    .select([
      sql<string>`coalesce(p.duplicate_of, p.id)`.as('kept_id'),
    ])
    .where('p.org_id', '=', ctx.orgId)
    .where('p.id', '=', input.partyId)
    .executeTakeFirst();
  if (!partyRow) throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy đối tượng');
  const keptPartyId = partyRow.kept_id;

  const balRes = await sql<{ open131: string | null; open331: string | null }>`
    SELECT
      sum(CASE WHEN ${prefixConditionSql(sql.ref('l.account_code'), accounts.receivable)} THEN l.debit - l.credit ELSE 0 END) AS open131,
      sum(CASE WHEN ${prefixConditionSql(sql.ref('l.account_code'), accounts.payable)} THEN l.credit - l.debit ELSE 0 END) AS open331
    FROM ludy_finance.journal_line l
    JOIN ludy_finance.journal_entry j ON j.org_id = l.org_id AND j.id = l.entry_id
    WHERE l.org_id = ${ctx.orgId}::uuid
      AND l.legal_entity_id = ${entity}::uuid
      AND (${prefixConditionSql(sql.ref('l.account_code'), accounts.receivable)} OR ${prefixConditionSql(sql.ref('l.account_code'), accounts.payable)})
      AND j.entry_date <= ${asOf}::date
      AND l.party_id IN (
        SELECT pg.id FROM ludy_kernel.party pg WHERE pg.org_id = ${ctx.orgId}::uuid AND (pg.id = ${keptPartyId}::uuid OR pg.duplicate_of = ${keptPartyId}::uuid)
      )`.execute(ctx.trx);

  const raw131 = new Decimal(balRes.rows[0]?.open131 ?? '0');
  const raw331 = new Decimal(balRes.rows[0]?.open331 ?? '0');
  const maxOffsetable = raw131.lessThan(raw331) ? raw131 : raw331;

  const amountStr = assertBookAmount(input.amount, bookCurrency);
  const amount = new Decimal(amountStr);
  const international = isInternationalRegime(regime);
  if (amount.lessThanOrEqualTo(0)) {
    throw new DomainError(
      'AMOUNT_TOO_SMALL',
      422,
      international ? 'Offset amount must be greater than 0' : 'Số tiền bù trừ phải lớn hơn 0',
    );
  }
  if (amount.greaterThan(maxOffsetable)) {
    throw new DomainError(
      'AMOUNT_TOO_LARGE',
      422,
      international
        ? 'Offset amount cannot exceed the maximum offsetable balance'
        : 'Số tiền bù trừ không được vượt quá số dư tối đa có thể bù trừ',
    );
  }

  return {
    date: asOf,
    description: international ? 'Bilateral debt offset' : 'Bù trừ công nợ',
    legalEntityId: entity,
    lines: [
      { account: accounts.payable, partyId: keptPartyId, debit: canonical(amount), credit: '0' },
      { account: accounts.receivable, partyId: keptPartyId, debit: '0', credit: canonical(amount) },
    ],
  };
}

export const financeDebtOffsetProposeQuery = defineQuery({
  name: 'finance.debt_offset.propose',
  input: zDebtOffsetProposeInput,
  access: STAFF,
  handler: (ctx, input) => debtOffsetPropose(ctx, input),
});
