// SPDX-License-Identifier: AGPL-3.0-only
import type { MetadataRoute } from 'next';
import { getRequestEdition } from '../lib/request-edition';
import { buildSitemap } from '../lib/site-routes';

// One URL per page (#2360), host-aware for ludy.vn and ludy.so (#11157).
export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  return buildSitemap(await getRequestEdition());
}
