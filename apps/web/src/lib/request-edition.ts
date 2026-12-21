// SPDX-License-Identifier: AGPL-3.0-only
import { headers } from 'next/headers';
import { editionFromHeaders, type Edition } from './edition';

export async function getRequestEdition(): Promise<Edition> {
  try {
    return editionFromHeaders(await headers());
  } catch {
    // Unit tests or contexts outside a Next.js request scope default to `vn`.
    return 'vn';
  }
}
