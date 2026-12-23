// SPDX-License-Identifier: AGPL-3.0-only
// Helpers for one-page campaign landing pages (/p/<slug>, #12123): public URL, UTM builder, and Vietnamese slugifier.
import { serverOrigin } from './api-base.ts';

export interface UtmParamsInput {
  readonly utmSource?: string | undefined;
  readonly utmMedium?: string | undefined;
  readonly utmCampaign?: string | undefined;
  readonly utmContent?: string | undefined;
  readonly utmTerm?: string | undefined;
}

export function landingPageUrl(slug: string, origin?: string): string {
  const base = origin ?? (typeof location === 'undefined' ? '' : serverOrigin());
  return `${base}/p/${slug}`;
}

export function buildUtmUrl(baseUrl: string, params: UtmParamsInput): string {
  const entries: [string, string][] = [];
  const push = (key: string, val: string | undefined) => {
    const clean = val?.trim();
    if (clean) entries.push([key, clean.slice(0, 120)]);
  };
  push('utm_source', params.utmSource);
  push('utm_medium', params.utmMedium);
  push('utm_campaign', params.utmCampaign);
  push('utm_content', params.utmContent);
  push('utm_term', params.utmTerm);
  if (entries.length === 0) return baseUrl;
  const query = new URLSearchParams(entries).toString();
  return `${baseUrl}${baseUrl.includes('?') ? '&' : '?'}${query}`;
}

// Vietnamese title -> lowercase URL slug matching LANDING_PAGE_SLUG (3 to 60 chars, [a-z0-9-]).
export function slugFromTitle(title: string): string {
  const base = title
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/, '');
  return base.length >= 3 ? base : `${base || 'chien-dich'}-page`.slice(0, 60);
}
