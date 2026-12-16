// SPDX-License-Identifier: AGPL-3.0-only
// Distinguishes in-org tab switches/unmounts from an actual org switch or sign-out so shared query
// cache rollbacks and invalidations still complete after unmount while React state stays mounted-only.
import { getCurrentOrg } from './http-fetch.ts';

export function isSameOrgForCache(
  session: { slug: string | undefined; mounted: boolean },
  capturedSlug: string | undefined,
): boolean {
  if (session.mounted) return session.slug === capturedSlug;
  const liveOrg = getCurrentOrg();
  if (liveOrg !== null) return liveOrg === capturedSlug;
  return Boolean(capturedSlug);
}
