// SPDX-License-Identifier: AGPL-3.0-only
// The paging of the question across all meetings inside a window (Meetings A3e, #9236): the search's pages are read newest first until the window's first day is passed or the search's reach of 200 hits is used up,
// only hits inside the window are kept, and the work stays bounded. The page reader is a fake here; the real reader and row security are in apps/kernel/test/meetings-ask-window-unscoped.db.test.ts.
import { describe, expect, it } from 'vitest';
import type { MeetingSearchHit } from '@ludy/kernel-contract';
import { WINDOW_PAGE, WINDOW_REACH, pageWithinWindow, type WindowPage } from '../src/ask-window.ts';

const DAY_MS = 86_400_000;
const START = Date.parse('2026-11-16T17:00:00.000Z');
// A hit of a meeting held `daysAfterStart` days after the window's start (negative: before it).
const hit = (n: number, daysAfterStart: number): MeetingSearchHit => ({
  meetingId: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
  meetingTitle: `Họp ${n}`,
  heldAt: new Date(START + daysAfterStart * DAY_MS).toISOString(),
  segmentId: `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
  startSeconds: n,
  speakerLabel: 'Lan',
  text: 'chiết khấu',
  stage: 'published',
});

// A search with `total` hits, newest first: hit i is held `total - i` days after the window's start by default, so `olderFrom` says from which hit on the meetings are before the window.
function search(total: number, olderFrom: number): { read: (offset: number) => Promise<WindowPage>; offsets: number[] } {
  const all = Array.from({ length: total }, (_, i) => hit(i + 1, i < olderFrom ? 10 - i / 1000 : -1 - (i - olderFrom) / 1000));
  const offsets: number[] = [];
  return {
    offsets,
    read: async (offset) => {
      offsets.push(offset);
      const slice = all.slice(offset, offset + WINDOW_PAGE);
      return { hits: slice, hasMore: all.length > offset + WINDOW_PAGE };
    },
  };
}

describe('pageWithinWindow', () => {
  it('uses pages of 50 and a reach of 200, the search\'s own', () => {
    expect(WINDOW_PAGE).toBe(50);
    expect(WINDOW_REACH).toBe(200);
  });

  it('never returns a hit older than the window, even from the page that crosses its start', async () => {
    const s = search(120, 70);
    const { hits, cut } = await pageWithinWindow(s.read, START);
    expect(hits).toHaveLength(70);
    expect(hits.every((h) => Date.parse(h.heldAt) >= START)).toBe(true);
    expect(cut).toBe(false);
  });

  it('stops paging once a page holds a hit older than the window', async () => {
    // 300 hits, the 60th and later are older than the window: the second page (offset 50) crosses it, so the third and fourth are never read.
    const s = search(300, 59);
    const { hits, cut } = await pageWithinWindow(s.read, START);
    expect(s.offsets).toEqual([0, 50]);
    expect(hits).toHaveLength(59);
    expect(cut).toBe(false);
  });

  it('reads one page when the first page already crosses the window', async () => {
    const s = search(300, 3);
    const { hits } = await pageWithinWindow(s.read, START);
    expect(s.offsets).toEqual([0]);
    expect(hits).toHaveLength(3);
  });

  it('stops when the search has no more hits, and says nothing was cut', async () => {
    const s = search(80, 80);
    const { hits, cut } = await pageWithinWindow(s.read, START);
    expect(s.offsets).toEqual([0, 50]);
    expect(hits).toHaveLength(80);
    expect(cut).toBe(false);
  });

  it('says it was cut when the whole reach was in the window and the search had more', async () => {
    const s = search(260, 260);
    const { hits, cut } = await pageWithinWindow(s.read, START);
    expect(s.offsets).toEqual([0, 50, 100, 150]);
    expect(hits).toHaveLength(WINDOW_REACH);
    expect(cut).toBe(true);
  });

  it('does not say cut when the search ends exactly at its reach', async () => {
    const s = search(200, 200);
    const { hits, cut } = await pageWithinWindow(s.read, START);
    expect(hits).toHaveLength(200);
    expect(cut).toBe(false);
  });

  it('does not say cut when the last page of the reach crosses the window\'s start', async () => {
    const s = search(400, 170);
    const { hits, cut } = await pageWithinWindow(s.read, START);
    expect(s.offsets).toEqual([0, 50, 100, 150]);
    expect(hits).toHaveLength(170);
    expect(cut).toBe(false);
  });

  it('keeps a hit held exactly at the window\'s first instant and drops the one before it', async () => {
    const at = hit(1, 0);
    const before = { ...hit(2, 0), heldAt: new Date(START - 1).toISOString() };
    const { hits } = await pageWithinWindow(async () => ({ hits: [at, before], hasMore: true }), START);
    expect(hits.map((h) => h.segmentId)).toEqual([at.segmentId]);
  });

  it('keeps reading when a page is empty (rows hidden by row security) and the search goes on', async () => {
    const pages: WindowPage[] = [{ hits: [], hasMore: true }, { hits: [hit(1, 3)], hasMore: false }];
    const offsets: number[] = [];
    const { hits, cut } = await pageWithinWindow(async (offset) => {
      offsets.push(offset);
      return pages[offsets.length - 1] as WindowPage;
    }, START);
    expect(offsets).toEqual([0, 50]);
    expect(hits).toHaveLength(1);
    expect(cut).toBe(false);
  });

  it('reads at most four pages whatever the search holds', async () => {
    let reads = 0;
    await pageWithinWindow(async () => {
      reads += 1;
      return { hits: [hit(reads, 5)], hasMore: true };
    }, START);
    expect(reads).toBe(4);
  });
});
