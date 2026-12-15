// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic UTM parameter tagging helpers for marketing email campaigns and drip sequences (#8945).
export {
  EMAIL_UTM_DEFAULT_MEDIUM,
  EMAIL_UTM_DEFAULT_SOURCE,
  EMAIL_UTM_MAX_LENGTH,
  EMAIL_UTM_PARAM_PATTERN,
  appendUtmParams,
  campaignUtmDefaultContent,
  isValidUtmParam,
  normalizeUtmParam,
  resolveEmailUtmParams,
  sequenceUtmDefaultContent,
  slugifyUtmParam,
  type EmailUtmConfig,
  type EmailUtmResolveContext,
  type ResolvedEmailUtmParams,
} from '@ludy/kernel-contract';
import {
  EMAIL_UTM_MAX_LENGTH,
  EMAIL_UTM_PARAM_PATTERN,
  campaignUtmDefaultContent,
  normalizeUtmParam,
  resolveEmailUtmParams,
  sequenceUtmDefaultContent,
  slugifyUtmParam,
  type EmailUtmConfig,
  type ResolvedEmailUtmParams,
} from '@ludy/kernel-contract';

export interface NormalizedUtmConfig {
  readonly utmEnabled: boolean;
  readonly utmSource: string | null;
  readonly utmMedium: string | null;
  readonly utmCampaign: string | null;
  readonly utmContent: string | null;
}

export function normalizeAndValidateUtmConfig(input: {
  readonly utmEnabled?: boolean | undefined;
  readonly utmSource?: string | null | undefined;
  readonly utmMedium?: string | null | undefined;
  readonly utmCampaign?: string | null | undefined;
  readonly utmContent?: string | null | undefined;
}): { readonly ok: true; readonly value: NormalizedUtmConfig } | { readonly ok: false; readonly field: string } {
  const utmEnabled = input.utmEnabled ?? true;
  const utmSource = normalizeUtmParam(input.utmSource);
  const utmMedium = normalizeUtmParam(input.utmMedium);
  const utmCampaign = normalizeUtmParam(input.utmCampaign);
  const utmContent = normalizeUtmParam(input.utmContent);

  const pairs: ReadonlyArray<readonly [string, string | null]> = [
    ['utmSource', utmSource],
    ['utmMedium', utmMedium],
    ['utmCampaign', utmCampaign],
    ['utmContent', utmContent],
  ];
  for (const [field, val] of pairs) {
    if (val !== null && (val.length > EMAIL_UTM_MAX_LENGTH || !EMAIL_UTM_PARAM_PATTERN.test(val))) {
      return { ok: false, field };
    }
  }
  return {
    ok: true,
    value: { utmEnabled, utmSource, utmMedium, utmCampaign, utmContent },
  };
}

export interface UtmHashSegment {
  readonly utmEnabled: boolean;
  readonly utmSource: string | null;
  readonly utmMedium: string | null;
  readonly utmCampaign: string | null;
  readonly utmContent: string | null;
}

/**
 * Returns the canonical UTM payload included in campaign/sequence content hashes, or null when
 * UTM is disabled with no custom overrides (or omitted by legacy callers). Existing pre-migration
 * rows backfilled with utm_enabled = false and null custom fields therefore keep their exact
 * pre-migration content hash, while any enabled UTM config includes the effective utm_campaign
 * slug (explicit or derived from fallbackName) so renaming with auto-derived UTM invalidates
 * stale R2 approval hashes.
 */
export function utmHashSegment(
  config: {
    readonly utmEnabled?: boolean | undefined;
    readonly utmSource?: string | null | undefined;
    readonly utmMedium?: string | null | undefined;
    readonly utmCampaign?: string | null | undefined;
    readonly utmContent?: string | null | undefined;
  },
  fallbackName?: string | null | undefined,
  fallbackCampaign: 'campaign' | 'sequence' = 'campaign',
): UtmHashSegment | null {
  const utmSource = normalizeUtmParam(config.utmSource);
  const utmMedium = normalizeUtmParam(config.utmMedium);
  const utmCampaign = normalizeUtmParam(config.utmCampaign);
  const utmContent = normalizeUtmParam(config.utmContent);
  const hasCustom = utmSource !== null || utmMedium !== null || utmCampaign !== null || utmContent !== null;
  if (config.utmEnabled === undefined && !hasCustom) {
    return null;
  }
  const utmEnabled = config.utmEnabled ?? true;
  if (!utmEnabled && !hasCustom) {
    return null;
  }
  const effectiveCampaign =
    utmCampaign ??
    (utmEnabled && fallbackName !== undefined && fallbackName !== null
      ? slugifyUtmParam(fallbackName, fallbackCampaign)
      : null);
  return {
    utmEnabled,
    utmSource,
    utmMedium,
    utmCampaign: effectiveCampaign,
    utmContent,
  };
}

export function resolveCampaignUtmParams(
  campaign: EmailUtmConfig & {
    readonly name: string;
    readonly abEnabled?: boolean | undefined;
  },
  abVariant?: 'A' | 'B' | 'winner' | '' | null,
): ResolvedEmailUtmParams | null {
  return resolveEmailUtmParams(campaign, {
    name: campaign.name,
    fallbackCampaign: 'campaign',
    defaultContent: campaignUtmDefaultContent(Boolean(campaign.abEnabled), abVariant),
  });
}

export function resolveSequenceUtmParams(
  sequence: EmailUtmConfig & { readonly name: string },
  stepOrder: number,
): ResolvedEmailUtmParams | null {
  return resolveEmailUtmParams(sequence, {
    name: sequence.name,
    fallbackCampaign: 'sequence',
    defaultContent: sequenceUtmDefaultContent(stepOrder),
  });
}
