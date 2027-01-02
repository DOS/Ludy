// SPDX-License-Identifier: AGPL-3.0-only
import type { LudyClient } from '@ludy/client';
import { describe, expect, it } from 'vitest';
import { loadHighlightReel } from '../src/screens/meetings/highlight-reel-loader.ts';
import {
  captionAt,
  composeMeetingClips,
  isExternalClipPause,
  nextPlayableIndex,
  REEL_CAPTIONS_MAX,
  reelTargetsOf,
  shouldDisarmForReload,
  shouldPauseUnexpectedPlay,
  stepReelSelection,
  type ReelClip,
} from '../src/screens/meetings/highlight-reel.ts';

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

  it('preserves already-loaded clips on transient later-meeting errors', async () => {
    const client = {
      meetings: {
        list: async () => [meeting, { ...meeting, id: 'm2' }, { ...meeting, id: 'm3' }],
        highlight: {
          list: async ({ meetingId }: { meetingId: string }) => {
            if (meetingId === 'm2') throw Object.assign(new Error('temp'), { status: 503 });
            return {
              meetingId,
              highlights: [{ id: `h-${meetingId}`, startSeconds: 5, endSeconds: 7, mine: false, markedBy: null }],
            };
          },
        },
        transcript: {
          get: async () => ({ segments }),
        },
      },
    } as unknown as LudyClient;
    const loaded = await loadHighlightReel({ client, scope: { type: 'all' }, isStale: () => false });
    expect(loaded?.partial).toBe(true);
    expect(loaded?.clips.map((c) => c.meetingId)).toEqual(['m1', 'm3']);
  });

  it('fails when no clips are loaded yet or when a later meeting throws an auth, step-up or module-off error', async () => {
    const firstFailed = {
      meetings: {
        list: async () => [meeting],
        highlight: {
          list: async () => {
            throw Object.assign(new Error('boom'), { status: 500 });
          },
        },
        transcript: { get: async () => ({ segments }) },
      },
    } as unknown as LudyClient;
    await expect(loadHighlightReel({ client: firstFailed, scope: { type: 'all' }, isStale: () => false })).rejects.toThrow('boom');

    for (const err of [
      Object.assign(new Error('auth'), { code: 'UNAUTHENTICATED', status: 401 }),
      Object.assign(new Error('step'), { code: 'STEP_UP_REQUIRED', status: 403 }),
      Object.assign(new Error('off'), { code: 'MODULE_DISABLED', status: 404 }),
    ]) {
      const client = {
        meetings: {
          list: async () => [meeting, { ...meeting, id: 'm2' }],
          highlight: {
            list: async ({ meetingId }: { meetingId: string }) => {
              if (meetingId === 'm2') throw err;
              return { meetingId, highlights: [{ id: 'h1', startSeconds: 5, endSeconds: 7, mine: false, markedBy: null }] };
            },
          },
          transcript: { get: async () => ({ segments }) },
        },
      } as unknown as LudyClient;
      await expect(loadHighlightReel({ client, scope: { type: 'all' }, isStale: () => false })).rejects.toThrow(err.message);
    }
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

  it('resets wantsPlay when manually stepping onto a clip without audio', () => {
    const list = [clip(true), clip(false), clip(true)];
    expect(stepReelSelection({ clips: list, index: 0, direction: 1, wantsPlay: true })).toEqual({ index: 1, wantsPlay: false });
    expect(stepReelSelection({ clips: list, index: 2, direction: -1, wantsPlay: true })).toEqual({ index: 1, wantsPlay: false });
    expect(stepReelSelection({ clips: list, index: 1, direction: 1, wantsPlay: false })).toEqual({ index: 2, wantsPlay: false });
    expect(stepReelSelection({ clips: [clip(true), clip(true)], index: 0, direction: 1, wantsPlay: true })).toEqual({
      index: 1,
      wantsPlay: true,
    });
    expect(stepReelSelection({ clips: list, index: 0, direction: -1, wantsPlay: true })).toBeNull();
    expect(stepReelSelection({ clips: list, index: 2, direction: 1, wantsPlay: true })).toBeNull();
  });

  it('detects mid-clip external OS pause for single-tap resume', () => {
    const base = {
      wantsPlay: true,
      armedForKey: 'm:h',
      playKey: 'm:h',
      snapshot: { status: 'paused', meetingId: 'm', currentSeconds: 4, didJustFinish: false },
      clip: clip(true),
      decisionAction: 'none',
    };
    expect(isExternalClipPause(base)).toBe(true);
    expect(isExternalClipPause({ ...base, decisionAction: 'stop' })).toBe(false);
    expect(isExternalClipPause({ ...base, snapshot: { ...base.snapshot, currentSeconds: 9 } })).toBe(false);
    expect(isExternalClipPause({ ...base, snapshot: { ...base.snapshot, currentSeconds: 12 } })).toBe(false);
    expect(isExternalClipPause({ ...base, snapshot: { ...base.snapshot, didJustFinish: true } })).toBe(false);
    expect(isExternalClipPause({ ...base, snapshot: { ...base.snapshot, status: 'playing' } })).toBe(false);
    expect(isExternalClipPause({ ...base, snapshot: { ...base.snapshot, meetingId: 'other' } })).toBe(false);
    expect(isExternalClipPause({ ...base, armedForKey: null })).toBe(false);
    expect(isExternalClipPause({ ...base, armedForKey: 'm:other' })).toBe(false);
    expect(isExternalClipPause({ ...base, wantsPlay: false })).toBe(false);
  });

  it('disarms during reload recovery so playing -> loading -> ready -> paused -> playing does not stop', () => {
    const activeClip = clip(true);
    expect(shouldDisarmForReload('loading')).toBe(true);
    expect(shouldDisarmForReload('ready')).toBe(true);
    expect(shouldDisarmForReload('paused')).toBe(false);
    expect(shouldDisarmForReload('playing')).toBe(false);
    // After loading/ready clears armedForKey to null, the intermediate paused tick is ignored.
    const armedAfterReload = shouldDisarmForReload('loading') ? null : 'm:h';
    expect(
      isExternalClipPause({
        wantsPlay: true,
        armedForKey: armedAfterReload,
        playKey: 'm:h',
        snapshot: { status: 'paused', meetingId: 'm', currentSeconds: 4, didJustFinish: false },
        clip: activeClip,
        decisionAction: 'none',
      }),
    ).toBe(false);
  });

  it('suppresses native auto-resume after OS pause while wantsPlay is false', () => {
    const activeClip = clip(true);
    // 1. OS pauses an armed clip mid-clip: JS transitions wantsPlay -> false.
    const paused = isExternalClipPause({
      wantsPlay: true,
      armedForKey: 'm:h',
      playKey: 'm:h',
      snapshot: { status: 'paused', meetingId: 'm', currentSeconds: 4, didJustFinish: false },
      clip: activeClip,
      decisionAction: 'none',
    });
    expect(paused).toBe(true);
    // 2. Native player resumes on foreground/interruption end while wantsPlay is false: must pause immediately.
    expect(
      shouldPauseUnexpectedPlay({
        wantsPlay: false,
        clip: activeClip,
        snapshot: { status: 'playing', meetingId: 'm' },
      }),
    ).toBe(true);
    // 3. Normal playback, paused snapshot, different meeting, or no clip must not trigger a spurious pause.
    expect(
      shouldPauseUnexpectedPlay({
        wantsPlay: true,
        clip: activeClip,
        snapshot: { status: 'playing', meetingId: 'm' },
      }),
    ).toBe(false);
    expect(
      shouldPauseUnexpectedPlay({
        wantsPlay: false,
        clip: activeClip,
        snapshot: { status: 'paused', meetingId: 'm' },
      }),
    ).toBe(false);
    expect(
      shouldPauseUnexpectedPlay({
        wantsPlay: false,
        clip: activeClip,
        snapshot: { status: 'playing', meetingId: 'other' },
      }),
    ).toBe(false);
    expect(
      shouldPauseUnexpectedPlay({
        wantsPlay: false,
        clip: null,
        snapshot: { status: 'playing', meetingId: 'm' },
      }),
    ).toBe(false);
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
