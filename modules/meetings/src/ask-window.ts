// SPDX-License-Identifier: AGPL-3.0-only
// The window of the question across all the member's meetings (Meetings A3e, #9236, design note docs/design/meetings-next-ai-feature.md section 3.2): the pages of the member's own search are read newest first
// until the window's first day is passed or the search's reach (MEETING_SEARCH_HITS_MAX, 200 hits) is used up, and only the hits inside the window are kept. Pure paging logic with the page reader given in, so the
// rule is tested without a database; the reader is the search's own `findSearchHits`, so the lines are the ones the member's search finds and row security still decides each row. No new door, no migration.
import type { MeetingSearchHit } from '@ludy/kernel-contract';

/** Hits per page: one less than the definer's page of 51, as `findSearchHits` asks for one more to know whether the search goes on. */
export const WINDOW_PAGE = 50;
/** The hits of the search the window may page through (the search's own reach, `MEETING_SEARCH_HITS_MAX`). */
export const WINDOW_REACH = 200;

export type WindowPage = { hits: ReadonlyArray<MeetingSearchHit>; hasMore: boolean };

/**
 * The hits of one search that were held on or after `startMs` (epoch milliseconds, the first instant of the window), reading `readPage(offset)` page by page at offsets 0, 50, 100 and 150. The search gives its hits
 * newest meeting first, so paging stops at once when a page holds a hit older than the window (everything after it is older still), or when the search has no more hits. `cut` is true only when the last page the
 * reach allows was read, still held no hit older than the window and the search had more hits: older lines inside the window may then be left out. A hit older than the window is never returned, whatever its page.
 * At most WINDOW_REACH / WINDOW_PAGE reads, so the work is bounded whatever the org holds.
 */
export async function pageWithinWindow(readPage: (offset: number) => Promise<WindowPage>, startMs: number): Promise<{ hits: MeetingSearchHit[]; cut: boolean }> {
  if (!Number.isFinite(startMs)) return { hits: [], cut: false };
  const kept: MeetingSearchHit[] = [];
  const seen = new Set<string>();
  for (let offset = 0; offset < WINDOW_REACH; offset += WINDOW_PAGE) {
    const page = await readPage(offset);
    let passed = false;
    let reachedCapWithMore = false;
    for (const hit of page.hits) {
      const heldMs = Date.parse(hit.heldAt);
      // Skip corrupt timestamps without setting `passed` so one malformed row never aborts valid paging (#11356).
      if (!Number.isFinite(heldMs)) continue;
      if (heldMs < startMs) {
        passed = true;
        continue;
      }
      const key = `${hit.meetingId.toLowerCase()}:${hit.segmentId.toLowerCase()}`;
      if (seen.has(key)) continue;
      if (kept.length >= WINDOW_REACH) {
        reachedCapWithMore = true;
        break;
      }
      seen.add(key);
      kept.push(hit);
    }
    if (reachedCapWithMore) return { hits: kept, cut: true };
    if (passed || !page.hasMore) return { hits: kept, cut: false };
    if (kept.length >= WINDOW_REACH) return { hits: kept, cut: true };
  }
  return { hits: kept, cut: true };
}
