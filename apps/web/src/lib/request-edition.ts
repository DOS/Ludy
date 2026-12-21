// SPDX-License-Identifier: AGPL-3.0-only
import { headers } from 'next/headers';
import { editionFromHeaders, type Edition } from './edition';

export async function getRequestEdition(): Promise<Edition> {
  return editionFromHeaders(await headers());
}
