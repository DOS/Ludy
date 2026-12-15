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

export function isDefaultUtmConfig(config: {
  readonly utmEnabled?: boolean | undefined;
  readonly utmSource?: string | null | undefined;
  readonly utmMedium?: string | null | undefined;
  readonly utmCampaign?: string | null | undefined;
  readonly utmContent?: string | null | undefined;
}): boolean {
  return (
    (config.utmEnabled ?? true) === true &&
    normalizeUtmParam(config.utmSource) === null &&
    normalizeUtmParam(config.utmMedium) === null &&
    normalizeUtmParam(config.utmCampaign) === null &&
    normalizeUtmParam(config.utmContent) === null
  );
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
