// SPDX-License-Identifier: AGPL-3.0-only
// Reads the org's fiscal year end month from ludy_kernel.tax_profile (1..12, default 12 when no profile is saved).
// Household legal entities always follow the calendar year (month 12).
import type { QueryContext } from '@ludy/kernel-runtime';

export async function readFiscalYearEndMonth(ctx: Pick<QueryContext, 'trx' | 'orgId'>, legalEntityId?: string): Promise<number> {
  if (legalEntityId) {
    const entity = await ctx.trx
      .selectFrom('ludy_kernel.legal_entity')
      .select('kind')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', legalEntityId)
      .executeTakeFirst();
    if (entity?.kind === 'household') return 12;
  }
  const row = await ctx.trx
    .selectFrom('ludy_kernel.tax_profile')
    .select('fiscal_year_end_month')
    .where('org_id', '=', ctx.orgId)
    .orderBy('created_at')
    .orderBy('id')
    .limit(1)
    .executeTakeFirst();
  return row?.fiscal_year_end_month ?? 12;
}

// Skips querying tax_profile for month/quarter periods, which always use calendar boundaries.
export async function fiscalYearEndMonthForPeriod(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  period: string,
  legalEntityId?: string,
): Promise<number> {
  return /^\d{4}$/.test(period) ? readFiscalYearEndMonth(ctx, legalEntityId) : 12;
}
