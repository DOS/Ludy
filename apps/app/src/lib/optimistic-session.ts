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

// Excludes stage/archived-filtered Social list caches from optimistic in-place mutation so moving a
// card or scheduling a post never leaves a status-mismatched entry inside a stage-filtered tab cache.
export function isStageOrArchivedPostsKey(key: readonly unknown[]): boolean {
  return key.some((part) => {
    if (!part || typeof part !== 'object') return false;
    const obj = part as { stage?: unknown; archived?: unknown; input?: { stage?: unknown; archived?: unknown } };
    return (
      obj.stage !== undefined ||
      obj.archived === true ||
      obj.input?.stage !== undefined ||
      obj.input?.archived === true
    );
  });
}
