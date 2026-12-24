// SPDX-License-Identifier: AGPL-3.0-only
import type { LudyClient } from '@ludy/client';
import { describe, expect, it } from 'vitest';
import { loadHighlightReel } from '../src/screens/meetings/highlight-reel-loader.ts';
import { captionAt, composeMeetingClips, nextPlayableIndex, REEL_CAPTIONS_MAX, reelTargetsOf, type ReelClip } from '../src/screens/meetings/highlight-reel.ts';

const meeting = { id: 'm1', title: 'Họp', hasAudio: true, lengthSeconds: 100 };
const segments = [
  { startSeconds: 5, endSeconds: 9, speakerLabel: 'An', text: 'Một', stage: 'published' },
  { startSeconds: 7, endSeconds: 90, speakerLabel: 'An', text: 'DRAFT', stage: 'draft' },
];

function fakeClient(listReel?: () => Promise<unknown>): LudyClient {
  return {
    meetings: {
      list: async () => [meeting, { ...meeting, id: 'm2' }],
      highlight: {
        ...(listReel ? { listReel } : {}),
        list: async ({ meetingId }: { meetingId: string }) => ({
          meetingId,
          highlights: meetingId === 'm1' ? [{ id: 'h1', startSeconds: 5, endSeconds: 7, mine: false, markedBy: null }] : [],
        }),
      },
      transcript: {
        get: async ({ meetingId }: { meetingId: string }) => {
          if (meetingId !== 'm1') throw new Error('transcript read for a meeting without highlights');
          return { segments };
        },
      },
    },
  } as unknown as LudyClient;
}

const notFound = async () => {
  throw Object.assign(new Error('nope'), { code: 'NOT_FOUND' });
};

describe('loadHighlightReel', () => {
  it('composes from published lines when the server has no listReel', async () => {
    const loaded = await loadHighlightReel({ client: fakeClient(notFound), scope: { type: 'all' }, isStale: () => false });
    expect(loaded?.source).toBe('composed');
    expect(loaded?.clips).toHaveLength(1);
    expect(loaded?.clips[0]).toMatchObject({ meetingId: 'm1', startSeconds: 5, clipEndSeconds: 9 });
    expect(loaded?.clips[0]?.captions.map((c) => c.text)).toEqual(['Một']);
  });

  it('skips a meeting that vanished after the list', async () => {
    const client = fakeClient();
    client.meetings.highlight.list = async () => {
      throw Object.assign(new Error('gone'), { code: 'MEETING_NOT_FOUND' });
    };
    const loaded = await loadHighlightReel({ client, scope: { type: 'all' }, isStale: () => false });
    expect(loaded).toMatchObject({ clips: [], partial: true });
  });

  it('filters to the caller marks and drops a stale scope', async () => {
    const mine = await loadHighlightReel({ client: fakeClient(), scope: { type: 'mine' }, isStale: () => false });
    expect(mine?.clips).toEqual([]);
    expect(await loadHighlightReel({ client: fakeClient(), scope: { type: 'all' }, isStale: () => true })).toBeNull();
  });

  it('uses listReel when present and passes other errors through', async () => {
    const served = await loadHighlightReel({
      client: fakeClient(async () => ({ items: [] })),
      scope: { type: 'all' },
      isStale: () => false,
    });
    expect(served?.source).toBe('server');
    const denied = async () => {
      throw Object.assign(new Error('no'), { code: 'FORBIDDEN' });
    };
    await expect(loadHighlightReel({ client: fakeClient(denied), scope: { type: 'all' }, isStale: () => false })).rejects.toThrow('no');
  });
});

describe('reel model', () => {
  const clip = (hasAudio: boolean): ReelClip => ({
    highlightId: 'h',
    meetingId: 'm',
    meetingTitle: 't',
    startSeconds: 0,
    clipEndSeconds: 9,
    captions: [
      { startSeconds: 0, endSeconds: 2, speakerLabel: '', text: 'a' },
      { startSeconds: 3, endSeconds: 9, speakerLabel: '', text: 'b' },
    ],
    hasAudio,
  });

  it('skips clips without audio and follows the caption', () => {
    expect(nextPlayableIndex([clip(true), clip(false), clip(true)], 0, 1)).toBe(2);
    expect(nextPlayableIndex([clip(true)], 0, 1)).toBeNull();
    expect(captionAt(clip(true), 4)?.text).toBe('b');
  });

  it('clears the last caption after it ends only when the lines were cut at the cap', () => {
    const lines = (count: number): ReelClip => ({
      ...clip(true),
      clipEndSeconds: 200,
      captions: Array.from({ length: count }, (_, i) => ({ startSeconds: i * 2, endSeconds: i * 2 + 2, speakerLabel: '', text: `c${i}` })),
    });
    const end = REEL_CAPTIONS_MAX * 2;
    const last = `c${REEL_CAPTIONS_MAX - 1}`;
    expect(captionAt(lines(REEL_CAPTIONS_MAX), end - 1)?.text).toBe(last);
    expect(captionAt(lines(REEL_CAPTIONS_MAX), end)).toBeNull();
    expect(captionAt(lines(REEL_CAPTIONS_MAX), 0)?.text).toBe('c0');
    expect(captionAt(lines(REEL_CAPTIONS_MAX - 1), end + 50)?.text).toBe(`c${REEL_CAPTIONS_MAX - 2}`);
  });

  it('plays a range marked by several members once', () => {
    const mark = { id: 'h1', startSeconds: 5, endSeconds: 7, mine: false, markedBy: null };
    const clips = composeMeetingClips({ meeting, highlights: [mark, { ...mark, id: 'h2', mine: true }], segments, mineOnly: false });
    expect(clips.map((c) => c.highlightId)).toEqual(['h2']);
  });

  it('collects each linked entity once', () => {
    const links = [{ kind: 'deal', id: 'd1', name: 'Hợp đồng' }];
    expect(reelTargetsOf([{ links }, { links }])).toEqual([{ kind: 'deal', id: 'd1', name: 'Hợp đồng' }]);
  });
});
