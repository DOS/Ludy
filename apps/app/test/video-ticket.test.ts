// SPDX-License-Identifier: AGPL-3.0-only
// The meeting video player's ticket handling (#2703): the stream URL, the refresh at 80% of the ticket's life, and the swap on
// a media error that keeps the position and whether it was playing.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_ERROR_REFRESHES, createVideoTicketPlayer, videoStreamUrl, type VideoElementLike } from '../src/lib/video-ticket.ts';

class FakeVideo implements VideoElementLike {
  src = '';
  currentTime = 0;
  paused = true;
  ended = false;
  plays = 0;
  removedListeners = 0;
  private loaded: Array<() => void> = [];
  play() {
    this.plays += 1;
    this.paused = false;
  }
  addEventListener(_type: 'loadedmetadata', listener: () => void) {
    this.loaded.push(listener);
  }
  removeEventListener(_type: 'loadedmetadata', listener: () => void) {
    const idx = this.loaded.indexOf(listener);
    if (idx >= 0) {
      this.loaded.splice(idx, 1);
      this.removedListeners += 1;
    }
  }
  // The browser loading the new source.
  load() {
    const listeners = this.loaded;
    this.loaded = [];
    this.currentTime = 0;
    for (const l of listeners) l();
  }
}

describe('videoStreamUrl', () => {
  it('names the stream route with the ticket in the query, on the API origin', () => {
    expect(videoStreamUrl('m-1', 'v1.a.b', '')).toBe('/api/meetings/m-1/video/stream?ticket=v1.a.b');
    expect(videoStreamUrl('m-1', 'v1.a.b', 'https://api.example.com')).toBe('https://api.example.com/api/meetings/m-1/video/stream?ticket=v1.a.b');
    expect(videoStreamUrl('a/b', 'x y&z', '')).toBe('/api/meetings/a%2Fb/video/stream?ticket=x%20y%26z');
  });
});

describe('createVideoTicketPlayer', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function setup(expiresInSeconds = 600) {
    const video = new FakeVideo();
    let n = 0;
    const failures: unknown[] = [];
    const fetchTicket = vi.fn(async () => ({ ticket: `t${++n}`, expiresInSeconds }));
    const player = createVideoTicketPlayer({ fetchTicket, urlFor: (t) => `/s?ticket=${t}`, element: () => video, onFailure: (e) => failures.push(e) });
    return { video, fetchTicket, player, failures };
  }

  it('starts with one ticket and gives the URL to play', async () => {
    const { player, fetchTicket } = setup();
    expect(await player.start()).toBe('/s?ticket=t1');
    expect(fetchTicket).toHaveBeenCalledTimes(1);
    player.stop();
  });

  it('gets a new ticket at 80% of the life of the last, swaps the source and keeps the position and the playing state', async () => {
    const { player, fetchTicket, video } = setup(600);
    video.src = await player.start();
    video.currentTime = 123.5;
    video.paused = false;
    await vi.advanceTimersByTimeAsync(479_000);
    expect(fetchTicket).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(fetchTicket).toHaveBeenCalledTimes(2);
    expect(video.src).toBe('/s?ticket=t2');
    video.paused = true; // the browser pauses while it swaps
    video.load();
    expect(video.currentTime).toBe(123.5);
    expect(video.plays).toBe(1);
    // And again 80% later.
    await vi.advanceTimersByTimeAsync(481_000);
    expect(video.src).toBe('/s?ticket=t3');
    player.stop();
  });

  it('does not start playing a video that was paused', async () => {
    const { player, video } = setup(100);
    video.src = await player.start();
    video.currentTime = 7;
    video.paused = true;
    await vi.advanceTimersByTimeAsync(81_000);
    video.load();
    expect(video.currentTime).toBe(7);
    expect(video.plays).toBe(0);
    player.stop();
  });

  it('swaps at once on a media error, and gives up after repeated errors with no source loaded between', async () => {
    const { player, video, fetchTicket, failures } = setup();
    video.src = await player.start();
    video.currentTime = 42;
    video.paused = false;
    player.mediaError();
    await vi.advanceTimersByTimeAsync(0);
    expect(video.src).toBe('/s?ticket=t2');
    video.load();
    expect(video.currentTime).toBe(42);
    player.mediaLoaded();
    for (let i = 0; i < MAX_ERROR_REFRESHES - 1; i++) {
      player.mediaError();
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(failures).toHaveLength(0);
    const asked = fetchTicket.mock.calls.length;
    player.mediaError();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchTicket.mock.calls.length).toBe(asked);
    expect(failures).toHaveLength(1);
    player.stop();
  });

  it('gives up on a source that loads and then fails again, within the error window', async () => {
    const { player, video, fetchTicket, failures } = setup();
    video.src = await player.start();
    for (let i = 0; i < MAX_ERROR_REFRESHES; i++) {
      player.mediaError();
      await vi.advanceTimersByTimeAsync(0);
      video.load();
      player.mediaLoaded();
    }
    expect(failures).toHaveLength(0);
    const asked = fetchTicket.mock.calls.length;
    player.mediaError();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchTicket.mock.calls.length).toBe(asked);
    expect(failures).toHaveLength(1);
    player.stop();
  });

  it('asks once for two errors at the same time, reports a refused ticket and stops its timers on stop()', async () => {
    const video = new FakeVideo();
    const failures: unknown[] = [];
    let release: (() => void) | null = null;
    const fetchTicket = vi.fn(
      () =>
        new Promise<{ ticket: string; expiresInSeconds: number }>((resolve) => {
          release = () => resolve({ ticket: 'late', expiresInSeconds: 600 });
        }),
    );
    const player = createVideoTicketPlayer({ fetchTicket, urlFor: (t) => t, element: () => video, onFailure: (e) => failures.push(e) });
    player.mediaError();
    player.mediaError();
    expect(fetchTicket).toHaveBeenCalledTimes(1);
    release!();
    await vi.advanceTimersByTimeAsync(0);
    expect(video.src).toBe('late');
    player.stop();
    await vi.advanceTimersByTimeAsync(1_000_000);
    expect(fetchTicket).toHaveBeenCalledTimes(1);

    const refused = createVideoTicketPlayer({ fetchTicket: async () => Promise.reject(new Error('refused')), urlFor: (t) => t, element: () => video, onFailure: (e) => failures.push(e) });
    refused.mediaError();
    await vi.advanceTimersByTimeAsync(0);
    expect(failures).toHaveLength(1);
    refused.stop();
  });

  it('schedules zero timers if stop() is called while start() is awaiting fetchTicket()', async () => {
    const video = new FakeVideo();
    let resolveTicket: ((ticket: { ticket: string; expiresInSeconds: number }) => void) | null = null;
    const fetchTicket = vi.fn(
      () =>
        new Promise<{ ticket: string; expiresInSeconds: number }>((resolve) => {
          resolveTicket = resolve;
        }),
    );
    const setTimer = vi.fn((fn: () => void, ms: number) => setTimeout(fn, ms));
    const clearTimer = vi.fn((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
    const player = createVideoTicketPlayer({
      fetchTicket,
      urlFor: (t) => `/s?ticket=${t}`,
      element: () => video,
      onFailure: () => undefined,
      setTimer,
      clearTimer,
    });

    const pending = player.start();
    player.stop();
    resolveTicket!({ ticket: 'late-start', expiresInSeconds: 600 });
    expect(await pending).toBe('');
    expect(setTimer).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1_000_000);
    expect(fetchTicket).toHaveBeenCalledTimes(1);

    // Starting after stop() is a no-op and does not fetch again.
    expect(await player.start()).toBe('');
    expect(fetchTicket).toHaveBeenCalledTimes(1);
  });

  it('registers loadedmetadata before mutating el.src so synchronous cached loads still restore position and playback', async () => {
    const events: string[] = [];
    let currentSrc = '';
    let listener: (() => void) | null = null;
    let plays = 0;
    const syncVideo: VideoElementLike = {
      get src() {
        return currentSrc;
      },
      set src(value: string) {
        events.push('set-src');
        currentSrc = value;
        syncVideo.currentTime = 0;
        syncVideo.paused = true;
        // Simulate an already-cached source firing loadedmetadata synchronously on src assignment.
        const fn = listener;
        listener = null;
        fn?.();
      },
      currentTime: 0,
      paused: true,
      ended: false,
      play() {
        plays += 1;
        syncVideo.paused = false;
      },
      addEventListener(_type, fn) {
        events.push('add-listener');
        listener = fn;
      },
      removeEventListener(_type, fn) {
        if (listener === fn) listener = null;
      },
    };

    let n = 0;
    const player = createVideoTicketPlayer({
      fetchTicket: async () => ({ ticket: `t${++n}`, expiresInSeconds: 600 }),
      urlFor: (t) => `/s?ticket=${t}`,
      element: () => syncVideo,
      onFailure: () => undefined,
    });

    await player.start();
    syncVideo.currentTime = 91.25;
    syncVideo.paused = false;
    player.mediaError();
    await vi.advanceTimersByTimeAsync(0);

    expect(events).toEqual(['add-listener', 'set-src']);
    expect(syncVideo.src).toBe('/s?ticket=t2');
    expect(syncVideo.currentTime).toBe(91.25);
    expect(plays).toBe(1);
    player.stop();
  });

  it('removes and ignores superseded loadedmetadata listeners on stop() or a newer refresh', async () => {
    const captured: Array<() => void> = [];
    const video = new FakeVideo();
    const origAdd = video.addEventListener.bind(video);
    video.addEventListener = (type, fn) => {
      captured.push(fn);
      origAdd(type, fn);
    };

    let n = 0;
    const player = createVideoTicketPlayer({
      fetchTicket: async () => ({ ticket: `t${++n}`, expiresInSeconds: 600 }),
      urlFor: (t) => `/s?ticket=${t}`,
      element: () => video,
      onFailure: () => undefined,
    });

    video.src = await player.start();
    video.currentTime = 42;
    video.paused = false;
    player.mediaError();
    await vi.advanceTimersByTimeAsync(0);
    expect(video.src).toBe('/s?ticket=t2');
    expect(captured).toHaveLength(1);

    // A newer refresh supersedes listener #1 before loadedmetadata fires.
    video.currentTime = 88;
    video.paused = true;
    player.mediaError();
    await vi.advanceTimersByTimeAsync(0);
    expect(video.src).toBe('/s?ticket=t3');
    expect(video.removedListeners).toBe(1);
    expect(captured).toHaveLength(2);

    // Even if listener #1 is invoked directly (e.g. an element without removeEventListener), swapSeq ignores it.
    video.currentTime = 0;
    captured[0]!();
    expect(video.currentTime).toBe(0);
    expect(video.plays).toBe(0);

    // Listener #2 still applies refresh #2's snapshot.
    video.load();
    expect(video.currentTime).toBe(88);
    expect(video.plays).toBe(0);

    // Stopping after a third refresh removes listener #3 and ignores direct invocation.
    video.currentTime = 120;
    video.paused = false;
    player.mediaError();
    await vi.advanceTimersByTimeAsync(0);
    expect(captured).toHaveLength(3);
    player.stop();
    expect(video.removedListeners).toBe(2);

    video.currentTime = 0;
    captured[2]!();
    expect(video.currentTime).toBe(0);
    expect(video.plays).toBe(0);
  });
});
