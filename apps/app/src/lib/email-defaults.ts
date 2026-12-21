// SPDX-License-Identifier: AGPL-3.0-only
// Client-side Global Mode email URL and pack defaults (#11195):
// resolves https://ludy.so for global orgs or ludy.so hosts and https://ludy.vn for Vietnam orgs.
import type { LocalizationPack } from '@ludy/kernel-contract';
import { currentBrowserDefaultOrgLocale, detectDefaultOrgLocale } from './org-locale.ts';

export const DEFAULT_VN_EMAIL_URL = 'https://ludy.vn';
export const DEFAULT_GLOBAL_EMAIL_URL = 'https://ludy.so';

export function resolveEmailDefaultPack(
  localizationPack?: LocalizationPack | undefined,
  hostname?: string,
  search?: string,
): LocalizationPack {
  if (localizationPack) return localizationPack;
  if (hostname !== undefined) {
    return detectDefaultOrgLocale(hostname, search ?? '').localizationPack;
  }
  return currentBrowserDefaultOrgLocale().localizationPack;
}

export function resolveEmailDefaultSiteUrl(options?: {
  localizationPack?: LocalizationPack | undefined;
  hostname?: string | undefined;
  search?: string | undefined;
}): string {
  const pack = resolveEmailDefaultPack(options?.localizationPack, options?.hostname, options?.search);
  return pack === 'global' ? DEFAULT_GLOBAL_EMAIL_URL : DEFAULT_VN_EMAIL_URL;
}

export function defaultEmailUtmSampleUrl(options?: {
  localizationPack?: LocalizationPack | undefined;
  hostname?: string | undefined;
  search?: string | undefined;
}): string {
  return `${resolveEmailDefaultSiteUrl(options)}/promo`;
}
