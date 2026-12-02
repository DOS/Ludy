// SPDX-License-Identifier: AGPL-3.0-only
// Bounded-concurrency media URL resolution for channel adapters (#2201): caps parallel storage reads/hashes
// and deduplicates repeated file ids within one publish or edit call.

export const MEDIA_URL_CONCURRENCY = 4;

// Runs fn over items with at most `limit` in flight at once, preserving item order.
export async function mapLimited<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const cap = Math.max(1, Math.floor(limit));
  const results: R[] = [];
  let next = 0;
  const lane = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index] as T, index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(cap, items.length) }, lane));
  return results;
}

// Resolves a list of fileIds to public URLs with bounded concurrency and per-call deduplication.
// Returns null if any file cannot be resolved, stopping remaining unstarted lookups early.
export async function resolveMediaUrls(
  fileIds: readonly string[],
  mediaUrl: (fileId: string) => Promise<string | null>,
  limit = MEDIA_URL_CONCURRENCY,
): Promise<string[] | null> {
  const cache = new Map<string, Promise<string | null>>();
  let failed = false;
  const lookup = (fileId: string): Promise<string | null> => {
    if (failed) return Promise.resolve(null);
    let pending = cache.get(fileId);
    if (!pending) {
      pending = mediaUrl(fileId)
        .then((url) => {
          if (!url) failed = true;
          return url || null;
        })
        .catch(() => {
          failed = true;
          return null;
        });
      cache.set(fileId, pending);
    }
    return pending;
  };
  const urls = await mapLimited(fileIds, limit, (fileId) => lookup(fileId));
  return failed || urls.some((url) => !url) ? null : (urls as string[]);
}
