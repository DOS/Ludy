// SPDX-License-Identifier: AGPL-3.0-only
import type { MetadataRoute } from 'next';
import { getRequestEdition } from '../lib/request-edition';
import { buildRobots } from '../lib/site-routes';

export default async function robots(): Promise<MetadataRoute.Robots> {
  return buildRobots(await getRequestEdition());
}
