// SPDX-License-Identifier: AGPL-3.0-only
// Resolves and validates the organization's base currency for CRM deals, forecasts, analytics, targets, and MCP (#11193).
import { DomainError, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';

export const DEFAULT_CRM_CURRENCY = 'VND';

type OrgReader = Pick<QueryContext, 'trx' | 'orgId'> | Pick<CommandContext, 'trx' | 'orgId'>;

/** Reads the org's immutable base_currency from ludy_kernel.tenant, defaulting to 'VND'. */
export async function loadOrgBaseCurrency(ctx: OrgReader): Promise<string> {
  const row = await ctx.trx
    .selectFrom('ludy_kernel.tenant')
    .select('base_currency')
    .where('org_id', '=', ctx.orgId)
    .executeTakeFirst();
  return row?.base_currency ?? DEFAULT_CRM_CURRENCY;
}

/** Verifies that an explicit ISO 4217 currency code exists in ludy_kernel.currency. */
export async function assertSupportedCurrency(ctx: OrgReader, code: string): Promise<string> {
  const normalized = code.trim().toUpperCase();
  const row = await ctx.trx
    .selectFrom('ludy_kernel.currency')
    .select('code')
    .where('code', '=', normalized)
    .executeTakeFirst();
  if (!row) {
    throw new DomainError('UNKNOWN_CURRENCY', 422, `Unsupported currency: ${normalized}`);
  }
  return row.code;
}
