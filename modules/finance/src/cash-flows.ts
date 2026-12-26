// SPDX-License-Identifier: AGPL-3.0-only
// Narrow R0 member-context read of cash inflows and outflows (accounts 111/112 for VN, 1000/1010/1020 for Global) in [from, to] for one legal entity (#3262).
// Legal-entity scope is enforced by resolveLegalEntity; cancelling reversal pairs inside the window and internal cash/bank transfers
// cancel per entry so cashIn - cashOut tracks net external cash movement. Amounts stay decimal strings via decimal.js, never JS numbers.
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  FINANCE_CASH_FLOWS_READ,
  isInternationalRegime,
  zFinanceCashFlows,
  zFinanceCashFlowsInput,
  type AccountingRegime,
  type FinanceCashFlows,
} from '@ludy/kernel-contract';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { money } from '@ludy/l10n-vn';
import { prefixConditionSql } from './account-prefix-sql.ts';
import { accountFor } from './domain/account-map.ts';
import { canonical } from './domain/money.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { effectiveBooksRegime } from './statements-regime.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const VN_CASH_FLOW_PREFIXES = ['111', '112'] as const;

/** Account prefixes treated as cash and bank for cash inflow/outflow reads by active regime. */
export function cashFlowPrefixesFor(regime: AccountingRegime): readonly string[] {
  if (isInternationalRegime(regime)) {
    return [
      accountFor(regime, 'cash_on_hand'),
      accountFor(regime, 'bank_account'),
      accountFor(regime, 'cash_in_transit'),
    ];
  }
  return VN_CASH_FLOW_PREFIXES;
}

export async function financeCashFlows(ctx: QueryContext, input: { from: string; to: string; legalEntityId?: string | undefined }): Promise<FinanceCashFlows> {
  if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
  const entity = await resolveLegalEntity(ctx, input.legalEntityId);
  const any = await ctx.trx
    .selectFrom('ludy_finance.journal_entry')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', entity)
    .limit(1)
    .executeTakeFirst();
  if (!any) {
    return zFinanceCashFlows.parse({ legalEntityId: entity, from: input.from, to: input.to, empty: true, cashIn: '0', cashOut: '0' });
  }
  const { regime } = await effectiveBooksRegime(ctx, entity, input.to);
  const cashPrefixes = cashFlowPrefixesFor(regime);
  const cashPrefixSql = sql.join(
    cashPrefixes.map((prefix) => prefixConditionSql(sql.ref('l.account_code'), prefix)),
    sql` OR `,
  );
  const { rows } = await sql<{ cash_in: string; cash_out: string }>`
    WITH per_entry AS (
      SELECT j.id,
        pg_catalog.sum(l.debit) - pg_catalog.sum(l.credit) AS net
      FROM ludy_finance.journal_entry j
      JOIN ludy_finance.journal_line l
        ON l.org_id = j.org_id AND l.entry_id = j.id
      WHERE j.org_id = ${ctx.orgId}
        AND j.legal_entity_id = ${entity}
        AND l.legal_entity_id = ${entity}
        AND j.entry_date >= ${input.from}::date
        AND j.entry_date <= ${input.to}::date
        AND (${cashPrefixSql})
        AND NOT EXISTS (
          SELECT 1 FROM ludy_finance.journal_entry rv
          WHERE rv.org_id = j.org_id AND rv.reverses_entry_id = j.id
            AND rv.entry_date >= ${input.from}::date AND rv.entry_date <= ${input.to}::date
        )
        AND NOT (
          j.reverses_entry_id IS NOT NULL AND EXISTS (
            SELECT 1 FROM ludy_finance.journal_entry og
            WHERE og.org_id = j.org_id AND og.id = j.reverses_entry_id
              AND og.entry_date >= ${input.from}::date AND og.entry_date <= ${input.to}::date
          )
        )
      GROUP BY j.id
    )
    SELECT
      COALESCE(pg_catalog.sum(net) FILTER (WHERE net > 0), 0)::text AS cash_in,
      COALESCE(pg_catalog.sum(-net) FILTER (WHERE net < 0), 0)::text AS cash_out
    FROM per_entry`.execute(ctx.trx);
  const row = rows[0];
  const cashIn = canonical(money(row?.cash_in ?? '0'));
  const cashOut = canonical(money(row?.cash_out ?? '0'));
  return zFinanceCashFlows.parse({ legalEntityId: entity, from: input.from, to: input.to, empty: false, cashIn, cashOut });
}

export const financeCashFlowsQuery = defineQuery({
  name: FINANCE_CASH_FLOWS_READ,
  input: zFinanceCashFlowsInput,
  access: ALL,
  handler: (ctx, input): Promise<FinanceCashFlows> => financeCashFlows(ctx, input),
});
