// SPDX-License-Identifier: AGPL-3.0-only
// Org localization settings (Global Mode v1 Slice 1, #11155): country_code (ISO 3166-1 alpha-2),
// localization_pack ('vn' or 'global'), and base_currency (validated against ludy_kernel.currency,
// set at org creation and immutable thereafter). Owners and admins update country_code and
// localization_pack; tenant_locale_guard and tenant_locale_requires_audit enforce the rules in PostgreSQL.
import { sql } from 'kysely';
import type { LocalizationPack } from '@ludy/db';
import { zOrgLocaleSetInput, type OrgLocaleSetResult } from '@ludy/kernel-contract';
import { DomainError, defineCommand, type CommandContext } from '@ludy/kernel-runtime';

export function mapLocaleUpdateError(error: unknown): never {
  const pgErr = error as { code?: unknown; message?: unknown } | null;
  if (pgErr?.code === '22023' && typeof pgErr.message === 'string' && pgErr.message.includes('BASE_CURRENCY_IMMUTABLE')) {
    throw new DomainError(
      'BASE_CURRENCY_IMMUTABLE',
      409,
      'Base currency can only be set when the organization is created',
    );
  }
  if (pgErr?.code === '22023' && typeof pgErr.message === 'string' && pgErr.message.includes('VN_PACK_REQUIRES_VND')) {
    throw new DomainError('VN_PACK_REQUIRES_VND', 422, 'Vietnam localization pack requires VND as base currency');
  }
  if (pgErr?.code === '22023' && typeof pgErr.message === 'string' && pgErr.message.includes('UNKNOWN_CURRENCY')) {
    throw new DomainError('UNKNOWN_CURRENCY', 422, 'Unsupported base currency');
  }
  throw error;
}

export async function applyOrgCreateLocale(
  ctx: Pick<CommandContext, 'trx' | 'orgId'>,
  input: {
    countryCode?: string | undefined;
    localizationPack?: LocalizationPack | undefined;
    baseCurrency?: string | undefined;
  },
): Promise<OrgLocaleSetResult> {
  const current = await ctx.trx
    .selectFrom('ludy_kernel.tenant')
    .select(['country_code', 'localization_pack', 'base_currency', sql<boolean>`created_at = pg_catalog.now()`.as('is_new')])
    .where('org_id', '=', ctx.orgId)
    .forUpdate()
    .executeTakeFirstOrThrow();

  // Only apply initial locale during the org-creating transaction so a replay never overwrites later set_locale edits.
  if (!current.is_new) {
    return {
      countryCode: current.country_code,
      localizationPack: current.localization_pack,
      baseCurrency: current.base_currency,
    };
  }

  const nextCountryCode = input.countryCode ?? current.country_code;
  const nextLocalizationPack: LocalizationPack = input.localizationPack ?? current.localization_pack;
  const nextBaseCurrency = input.baseCurrency ?? current.base_currency;

  if (nextLocalizationPack === 'vn' && nextBaseCurrency !== 'VND') {
    throw new DomainError('VN_PACK_REQUIRES_VND', 422, 'Vietnam localization pack requires VND as base currency');
  }

  if (nextBaseCurrency !== current.base_currency) {
    const currencyRow = await ctx.trx
      .selectFrom('ludy_kernel.currency')
      .select('code')
      .where('code', '=', nextBaseCurrency)
      .executeTakeFirst();
    if (!currencyRow) {
      throw new DomainError('UNKNOWN_CURRENCY', 422, `Unsupported base currency: ${nextBaseCurrency}`);
    }
  }

  if (
    nextCountryCode !== current.country_code ||
    nextLocalizationPack !== current.localization_pack ||
    nextBaseCurrency !== current.base_currency
  ) {
    await ctx.trx
      .updateTable('ludy_kernel.tenant')
      .set({
        country_code: nextCountryCode,
        localization_pack: nextLocalizationPack,
        base_currency: nextBaseCurrency,
      })
      .where('org_id', '=', ctx.orgId)
      .execute()
      .catch(mapLocaleUpdateError);
  }

  return {
    countryCode: nextCountryCode,
    localizationPack: nextLocalizationPack,
    baseCurrency: nextBaseCurrency,
  };
}

export const setOrgLocale = defineCommand({
  name: 'kernel.org.set_locale',
  input: zOrgLocaleSetInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: ['owner', 'admin'],
  handler: async (ctx, input): Promise<OrgLocaleSetResult> => {
    const before = await ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select(['country_code', 'localization_pack', 'base_currency'])
      .where('org_id', '=', ctx.orgId)
      .forUpdate()
      .executeTakeFirstOrThrow();

    const nextCountryCode = input.countryCode ?? before.country_code;
    const nextLocalizationPack = input.localizationPack ?? before.localization_pack;
    if (nextLocalizationPack === 'vn' && before.base_currency !== 'VND') {
      throw new DomainError('VN_PACK_REQUIRES_VND', 422, 'Vietnam localization pack requires VND as base currency');
    }
    const changed =
      nextCountryCode !== before.country_code ||
      nextLocalizationPack !== before.localization_pack;

    if (changed) {
      await ctx.trx
        .updateTable('ludy_kernel.tenant')
        .set({
          country_code: nextCountryCode,
          localization_pack: nextLocalizationPack,
        })
        .where('org_id', '=', ctx.orgId)
        .execute()
        .catch(mapLocaleUpdateError);
      await ctx.activity(
        'kernel.tenant',
        ctx.orgId,
        'org.locale_changed',
        `Updated organization locale (${nextLocalizationPack}, ${nextCountryCode})`,
      );
    }

    ctx.audit({
      previous: {
        countryCode: before.country_code,
        localizationPack: before.localization_pack,
      },
      current: {
        countryCode: nextCountryCode,
        localizationPack: nextLocalizationPack,
      },
      changed,
    });

    return {
      countryCode: nextCountryCode,
      localizationPack: nextLocalizationPack,
      baseCurrency: before.base_currency,
    };
  },
});
