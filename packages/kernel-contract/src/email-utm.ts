// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic UTM parameter slugification, resolution, and URL merging for Email campaigns
// and drip sequences (#8945). Shared by @ludy/mod-email and @ludy/app live preview with zero dependencies.

export const EMAIL_UTM_MAX_LENGTH = 120;
export const EMAIL_UTM_DEFAULT_SOURCE = 'ludy_email';
export const EMAIL_UTM_DEFAULT_MEDIUM = 'email';
export const EMAIL_UTM_PARAM_PATTERN = /^[A-Za-z0-9._-]+$/;

export interface EmailUtmConfig {
  readonly utmEnabled: boolean;
  readonly utmSource?: string | null | undefined;
  readonly utmMedium?: string | null | undefined;
  readonly utmCampaign?: string | null | undefined;
  readonly utmContent?: string | null | undefined;
}

export interface EmailUtmResolveContext {
  readonly name: string;
  readonly fallbackCampaign?: string | undefined;
  readonly defaultContent?: string | null | undefined;
}

export interface ResolvedEmailUtmParams {
  readonly utm_source: string;
  readonly utm_medium: string;
  readonly utm_campaign: string;
  readonly utm_content?: string | undefined;
}

/**
 * Folds Vietnamese diacritics (including đ/Đ) and arbitrary text into a clean lowercase ASCII
 * URL-safe UTM slug matching ^[a-z0-9-]+$ within EMAIL_UTM_MAX_LENGTH characters.
 */
export function slugifyUtmParam(raw: string, fallback = 'campaign'): string {
  const folded = raw
    .replaceAll('đ', 'd')
    .replaceAll('Đ', 'D')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, EMAIL_UTM_MAX_LENGTH)
    .replace(/-+$/g, '');
  return folded.length > 0 ? folded : fallback;
}

export function isValidUtmParam(value: string): boolean {
  return value.length >= 1 && value.length <= EMAIL_UTM_MAX_LENGTH && EMAIL_UTM_PARAM_PATTERN.test(value);
}

export function normalizeUtmParam(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function campaignUtmDefaultContent(
  abEnabled: boolean,
  abVariant?: 'A' | 'B' | 'winner' | '' | null,
): string | null {
  if (!abEnabled) return null;
  if (abVariant === 'B') return 'variant-b';
  if (abVariant === 'winner') return 'winner';
  return 'variant-a';
}

export function sequenceUtmDefaultContent(stepOrder: number): string {
  const safeOrder = Number.isFinite(stepOrder) ? Math.max(1, Math.trunc(stepOrder)) : 1;
  return `step-${safeOrder}`;
}

export function resolveEmailUtmParams(
  config: EmailUtmConfig,
  context: EmailUtmResolveContext,
): ResolvedEmailUtmParams | null {
  if (!config.utmEnabled) return null;
  const utm_source = normalizeUtmParam(config.utmSource) ?? EMAIL_UTM_DEFAULT_SOURCE;
  const utm_medium = normalizeUtmParam(config.utmMedium) ?? EMAIL_UTM_DEFAULT_MEDIUM;
  const utm_campaign =
    normalizeUtmParam(config.utmCampaign) ?? slugifyUtmParam(context.name, context.fallbackCampaign ?? 'campaign');
  const utm_content = normalizeUtmParam(config.utmContent) ?? normalizeUtmParam(context.defaultContent);
  return {
    utm_source,
    utm_medium,
    utm_campaign,
    ...(utm_content ? { utm_content } : {}),
  };
}

function normalizedUrlEquals(parsed: URL, candidate: string | null | undefined): boolean {
  if (!candidate) return false;
  const trimmed = candidate.trim();
  if (!trimmed) return false;
  if (parsed.toString() === trimmed) return true;
  try {
    return parsed.toString() === new URL(trimmed).toString();
  } catch {
    return false;
  }
}

/**
 * Appends resolved UTM query parameters to an absolute HTTP(S) URL while preserving existing
 * query parameters and #hash fragments. Never overwrites explicit utm_* params already present
 * on the URL, and strictly skips non-HTTP(S) schemes (mailto:, tel:, etc.), anchors (#),
 * relative paths, credentials-bearing URLs, and /-/u/ unsubscribe or /-/c/ click-wrap paths.
 */
export function appendUtmParams(
  rawUrl: string,
  params: ResolvedEmailUtmParams | null | undefined,
  opts?: { readonly unsubscribeUrl?: string | null | undefined },
): string {
  if (!params) return rawUrl;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.startsWith('#') || !/^https?:\/\//i.test(trimmed)) {
    return rawUrl;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return rawUrl;
  }

  if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || !parsed.hostname) {
    return rawUrl;
  }
  if (parsed.username || parsed.password) {
    return rawUrl;
  }
  if (
    parsed.pathname === '/-/u' ||
    parsed.pathname.startsWith('/-/u/') ||
    parsed.pathname === '/-/c' ||
    parsed.pathname.startsWith('/-/c/') ||
    normalizedUrlEquals(parsed, opts?.unsubscribeUrl)
  ) {
    return rawUrl;
  }

  const existingLowerKeys = new Set<string>();
  for (const key of parsed.searchParams.keys()) {
    existingLowerKeys.add(key.toLowerCase());
  }

  const entries: ReadonlyArray<readonly [string, string | undefined]> = [
    ['utm_source', params.utm_source],
    ['utm_medium', params.utm_medium],
    ['utm_campaign', params.utm_campaign],
    ['utm_content', params.utm_content],
  ];

  for (const [key, value] of entries) {
    if (value && !existingLowerKeys.has(key)) {
      parsed.searchParams.set(key, value);
    }
  }

  const tagged = parsed.toString();
  // Keep rendered and click-tracked URLs within campaign_link.target_url's 2048-char limit so
  // renderEmailTemplate and extractCampaignOutboundLinks never diverge on long outbound links.
  if (tagged.length > 2048) {
    return rawUrl;
  }
  return tagged;
}
