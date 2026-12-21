// SPDX-License-Identifier: AGPL-3.0-only
import type { MetadataRoute } from 'next';
import { APP_PAGES, LEGAL_PAGES, type AppPageKey, type LegalPageKey } from '../content/site';
import { siteUrlForEdition, type Edition } from './edition';

export function buildSitemap(edition: Edition = 'vn'): MetadataRoute.Sitemap {
  const siteUrl = siteUrlForEdition(edition);
  const apps = (Object.keys(APP_PAGES) as AppPageKey[]).map((key) => ({
    url: `${siteUrl}${APP_PAGES[key].path}`,
    changeFrequency: 'weekly' as const,
    priority: 0.9,
  }));
  const legal = (Object.keys(LEGAL_PAGES) as LegalPageKey[]).map((key) => ({
    url: `${siteUrl}${LEGAL_PAGES[key].path}`,
    changeFrequency: 'monthly' as const,
    priority: 0.3,
  }));
  return [{ url: `${siteUrl}/`, changeFrequency: 'weekly', priority: 1 }, ...apps, ...legal];
}

export function buildRobots(edition: Edition = 'vn'): MetadataRoute.Robots {
  const siteUrl = siteUrlForEdition(edition);
  return {
    rules: { userAgent: '*', allow: '/' },
    sitemap: `${siteUrl}/sitemap.xml`,
  };
}
