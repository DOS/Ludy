// SPDX-License-Identifier: AGPL-3.0-only
// Org localization settings (Global Mode v1 Slice 1, #11155): country_code (ISO 3166-1 alpha-2),
// localization_pack ('vn' or 'global'), and base_currency (validated against ludy_kernel.currency).
// Owners and admins update these settings; tenant_locale_guard enforces RBAC, active-org status,
// and base_currency lock once journal entries exist in PostgreSQL.
import { zOrgLocaleSetInput, type OrgLocaleSetResult } from '@ludy/kernel-contract';
import { DomainError, defineCommand } from '@ludy/kernel-runtime';

function mapLocaleUpdateError(error: unknown): never {
  const pgErr = error as { code?: unknown; message?: unknown } | null;
  if (pgErr?.code === '22023' && typeof pgErr.message === 'string' && pgErr.message.includes('BASE_CURRENCY_LOCKED')) {
    throw new DomainError(
      'BASE_CURRENCY_LOCKED',
      409,
      'Cannot change base currency after journal entries have been posted',
    );
  }
  if (pgErr?.code === '22023' && typeof pgErr.message === 'string' && pgErr.message.includes('UNKNOWN_CURRENCY')) {
    throw new DomainError('UNKNOWN_CURRENCY', 422, 'Unsupported base currency');
  }
  throw error;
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
    const nextBaseCurrency = input.baseCurrency ?? before.base_currency;

    if (nextBaseCurrency !== before.base_currency) {
      const currencyRow = await ctx.trx
        .selectFrom('ludy_kernel.currency')
        .select('code')
        .where('code', '=', nextBaseCurrency)
        .executeTakeFirst();
      if (!currencyRow) {
        throw new DomainError('UNKNOWN_CURRENCY', 422, `Unsupported base currency: ${nextBaseCurrency}`);
      }
    }

    const changed =
      nextCountryCode !== before.country_code ||
      nextLocalizationPack !== before.localization_pack ||
      nextBaseCurrency !== before.base_currency;

    if (changed) {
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
      await ctx.activity(
        'kernel.tenant',
        ctx.orgId,
        'org.locale_changed',
        `Updated organization locale (${nextLocalizationPack}, ${nextCountryCode}, ${nextBaseCurrency})`,
      );
    }

    ctx.audit({
      previous: {
        countryCode: before.country_code,
        localizationPack: before.localization_pack,
        baseCurrency: before.base_currency,
      },
      current: {
        countryCode: nextCountryCode,
        localizationPack: nextLocalizationPack,
        baseCurrency: nextBaseCurrency,
      },
      changed,
    });

    return {
      countryCode: nextCountryCode,
      localizationPack: nextLocalizationPack,
      baseCurrency: nextBaseCurrency,
    };
  },
});
