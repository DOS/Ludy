// SPDX-License-Identifier: AGPL-3.0-only
// Reads tenant localization settings (localization_pack, country_code, base_currency, name, address)
// inside the active org transaction for Global Mode email compliance defaults (#11195).
import type { LocalizationPack } from '@ludy/kernel-contract';
import type { QueryContext } from '@ludy/kernel-runtime';
import { normalizeLocalizationPack } from './domain/locale.ts';

export interface OrgEmailLocale {
  name: string | null;
  address: string | null;
  localizationPack: LocalizationPack;
  countryCode: string;
  baseCurrency: string;
}

export async function readOrgEmailLocale(ctx: Pick<QueryContext, 'orgId' | 'trx'>): Promise<OrgEmailLocale> {
  const row = await ctx.trx
    .selectFrom('ludy_kernel.tenant')
    .select(['name', 'address', 'localization_pack', 'country_code', 'base_currency'])
    .where('org_id', '=', ctx.orgId)
    .executeTakeFirst();
  const localizationPack = normalizeLocalizationPack(row?.localization_pack);
  return {
    name: row?.name ?? null,
    address: row?.address ?? null,
    localizationPack,
    countryCode: row?.country_code ?? (localizationPack === 'global' ? 'US' : 'VN'),
    baseCurrency: row?.base_currency ?? (localizationPack === 'global' ? 'USD' : 'VND'),
  };
}
