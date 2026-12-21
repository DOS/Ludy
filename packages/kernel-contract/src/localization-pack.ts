// SPDX-License-Identifier: AGPL-3.0-only
// Global Mode v1 Slice 2 (#11156): authoritative localization pack predicates shared across kernel, modules, web, and mobile.
import type { LocalizationPack } from './schemas.ts';

export type OrgPackLike =
  | LocalizationPack
  | {
      readonly localizationPack?: LocalizationPack | null | undefined;
      readonly localization_pack?: LocalizationPack | null | undefined;
    }
  | null
  | undefined;

/** True when the organization uses the Global / International localization pack. */
export function isGlobalPack(org: OrgPackLike): boolean {
  if (!org) return false;
  if (typeof org === 'string') return org === 'global';
  const pack = org.localizationPack ?? org.localization_pack;
  return pack === 'global';
}

/** True when the organization uses the Vietnam localization pack (the default for legacy or unset orgs). */
export function isVietnamPack(org: OrgPackLike): boolean {
  return !isGlobalPack(org);
}
