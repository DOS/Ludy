// SPDX-License-Identifier: AGPL-3.0-only
// Behavioral unit tests for MeetingAudioPlayerPort: authenticated range streaming, playback controls,
// rate cycling, seek clamping, temp-file cleanup, error handling, and tenant/unmount/sign-out lifecycle (issue #4889, Slice 3g).

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AUDIO_SKIP_SECONDS,
  AUDIO_UPDATE_INTERVAL_MS,
  buildMeetingAudioUrl,
  clampAudioSeconds,
  createMeetingAudioPlayerPort,
  formatPlaybackRateLabel,
  MEETING_PLAYBACK_RATES,
  nextPlaybackRate,
  type ExpoAudioPlaybackModuleLike,
  type ExpoAudioPlaybackSource,
  type ExpoAudioPlayerInstance,
  type ExpoAudioPlayerStatusLike,
} from '../src/platform/audio-player.ts';
import { jsonResponse, SERVER } from './helpers.ts';

const MEETING_1 = '00000000-0000-4000-8000-000000000101';
const MEETING_2 = '00000000-0000-4000-8000-000000000102';
const ORG_A = 'acme-co';

interface FakeAudioPlayerController {
  mod: ExpoAudioPlaybackModuleLike;
  createdSources: Array<{ source: ExpoAudioPlaybackSource | string | null | undefined; options: unknown }>;
  audioModes: Array<Record<string, unknown>>;
  players: Array<{
    instance: ExpoAudioPlayerInstance;
    playCalls: number;
    pauseCalls: number;
    seekCalls: number[];
    rateCalls: number[];
    removed: boolean;
    released: boolean;
    emitStatus: (status: ExpoAudioPlayerStatusLike) => void;
    setLoaded: (loaded: boolean) => void;
  }>;
}

function createFakeExpoPlayback(options?: {
  initiallyLoaded?: boolean;
  duration?: number;
  omitSetAudioMode?: boolean;
  throwOnCreate?: boolean;
}): FakeAudioPlayerController {
  const createdSources: FakeAudioPlayerController['createdSources'] = [];
  const audioModes: Array<Record<string, unknown>> = [];
  const players: FakeAudioPlayerController['players'] = [];

  const mod: ExpoAudioPlaybackModuleLike = {
    ...(options?.omitSetAudioMode
      ? {}
      : {
          async setAudioModeAsync(mode) {
            audioModes.push({ ...mode });
          },
        }),
    createAudioPlayer(source, playerOptions) {
      if (options?.throwOnCreate) {
        throw new Error('native audio init failed');
      }
      createdSources.push({ source, options: playerOptions });
      const listeners = new Set<(status: ExpoAudioPlayerStatusLike) => void>();
      let loaded = options?.initiallyLoaded ?? true;
      let playing = false;
      let currentTime = 0;
      const duration = options?.duration ?? 120;
      let rate = 1;

      const record = {
        playCalls: 0,
        pauseCalls: 0,
        seekCalls: [] as number[],
        rateCalls: [] as number[],
        removed: false,
        released: false,
        instance: null as unknown as ExpoAudioPlayerInstance,
        emitStatus(status: ExpoAudioPlayerStatusLike) {
          if (typeof status.isLoaded === 'boolean') loaded = status.isLoaded;
          if (typeof status.playing === 'boolean') playing = status.playing;
          if (typeof status.currentTime === 'number') currentTime = status.currentTime;
          for (const listener of listeners) {
            listener(status);
          }
        },
        setLoaded(next: boolean) {
          loaded = next;
        },
      };

      const instance: ExpoAudioPlayerInstance = {
        get currentTime() {
          return currentTime;
        },
        get duration() {
          return duration;
        },
        get playing() {
          return playing;
        },
        get isLoaded() {
          return loaded;
        },
        get playbackRate() {
          return rate;
        },
        play() {
          record.playCalls += 1;
          playing = true;
        },
        pause() {
          record.pauseCalls += 1;
          playing = false;
        },
        async seekTo(seconds: number) {
          record.seekCalls.push(seconds);
          currentTime = seconds;
        },
        setPlaybackRate(nextRate: number) {
          record.rateCalls.push(nextRate);
          rate = nextRate;
        },
        addListener(_eventName, listener) {
          listeners.add(listener);
          return {
            remove() {
              listeners.delete(listener);
            },
          };
        },
        remove() {
          record.removed = true;
          listeners.clear();
        },
        release() {
          record.released = true;
        },
      };
      record.instance = instance;
      players.push(record);
      return instance;
    },
  };

  return { mod, createdSources, audioModes, players };
}

describe('audio-player pure URL, seek clamping, and playback rate helpers', () => {
  it('validates and builds kernel meeting audio streaming URLs safely', () => {
    expect(buildMeetingAudioUrl(SERVER, MEETING_1)).toBe(`${SERVER}/api/meetings/${MEETING_1}/audio`);
    expect(buildMeetingAudioUrl('http://localhost:8080/', MEETING_1)).toBe(
      `http://localhost:8080/api/meetings/${MEETING_1}/audio`,
    );
    expect(buildMeetingAudioUrl('http://evil.example', MEETING_1)).toBeNull();
    expect(buildMeetingAudioUrl('https://user:pass@api.example.test', MEETING_1)).toBeNull();
    expect(buildMeetingAudioUrl(`${SERVER}/extra`, MEETING_1)).toBeNull();
    expect(buildMeetingAudioUrl('javascript:alert(1)', MEETING_1)).toBeNull();
    expect(buildMeetingAudioUrl(SERVER, 'not-a-uuid')).toBeNull();
    expect(buildMeetingAudioUrl(SERVER, null)).toBeNull();
  });

  it('clamps seek targets and cycles playback rates cleanly (1x -> 1.25x -> 1.5x -> 2x -> 1x)', () => {
    expect(AUDIO_SKIP_SECONDS).toBe(15);
    expect(MEETING_PLAYBACK_RATES).toEqual([1, 1.25, 1.5, 2]);
    expect(clampAudioSeconds(-10, 120)).toBe(0);
    expect(clampAudioSeconds(Number.NaN, 120)).toBe(0);
    expect(clampAudioSeconds(45.5, 120)).toBe(45.5);
    expect(clampAudioSeconds(150, 120)).toBe(120);
    expect(clampAudioSeconds(45, 0)).toBe(45);

    expect(nextPlaybackRate(1)).toBe(1.25);
    expect(nextPlaybackRate(1.25)).toBe(1.5);
    expect(nextPlaybackRate(1.5)).toBe(2);
    expect(nextPlaybackRate(2)).toBe(1);
    expect(formatPlaybackRateLabel(1)).toBe('1x');
    expect(formatPlaybackRateLabel(1.25)).toBe('1.25x');
    expect(formatPlaybackRateLabel(1.5)).toBe('1.5x');
    expect(formatPlaybackRateLabel(2)).toBe('2x');
  });
});

describe('createMeetingAudioPlayerPort behavior, streaming auth, errors, and cleanup', () => {
  it('preflights GET /api/meetings/:id/audio with Bearer + x-ludy-org headers, streams via expo-audio, and handles controls', async () => {
    const fake = createFakeExpoPlayback({ initiallyLoaded: true, duration: 180 });
    const fetchCalls: Array<{ url: string; init: RequestInit | undefined }> = [];
    let bodyCancelled = false;

    const port = createMeetingAudioPlayerPort({
      loadModule: async () => fake.mod,
      getAccessToken: async () => 'secret-access-token',
      isRecordingActive: () => false,
      fetchFn: (async (input, init) => {
        fetchCalls.push({ url: String(input), init });
        return {
          ok: true,
          status: 206,
          headers: new Headers(),
          body: {
            async cancel() {
              bodyCancelled = true;
            },
          },
        } as unknown as Response;
      }) as typeof fetch,
    });

    const target = {
      serverUrl: SERVER,
      orgSlug: ORG_A,
      meetingId: MEETING_1,
      durationHintSeconds: 180,
    };

    const res = await port.play({ target });
    expect(res).toEqual({ ok: true });
    expect(bodyCancelled).toBe(true);
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]?.url).toBe(`${SERVER}/api/meetings/${MEETING_1}/audio`);
    expect(fetchCalls[0]?.init).toMatchObject({
      method: 'GET',
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
    });
    const sentHeaders = fetchCalls[0]?.init?.headers as Record<string, string>;
    expect(sentHeaders['authorization']).toBe('Bearer secret-access-token');
    expect(sentHeaders['x-ludy-org']).toBe(ORG_A);
    expect(sentHeaders['range']).toBe('bytes=0-0');

    expect(fake.audioModes).toEqual([
      {
        allowsRecording: false,
        playsInSilentMode: true,
        shouldPlayInBackground: false,
        interruptionMode: 'doNotMix',
      },
    ]);
    expect(fake.createdSources).toHaveLength(1);
    expect(fake.createdSources[0]?.source).toEqual({
      uri: `${SERVER}/api/meetings/${MEETING_1}/audio`,
      headers: {
        authorization: 'Bearer secret-access-token',
        'x-ludy-org': ORG_A,
      },
    });
    expect(fake.createdSources[0]?.options).toEqual({
      updateInterval: AUDIO_UPDATE_INTERVAL_MS,
      downloadFirst: false,
      keepAudioSessionActive: false,
    });

    const p0 = fake.players[0]!;
    expect(p0.playCalls).toBe(1);
    expect(port.snapshot().status).toBe('playing');

    expect(port.cycleRate()).toBe(1.25);
    expect(port.cycleRate()).toBe(1.5);
    expect(port.snapshot().rate).toBe(1.5);
    expect(p0.rateCalls).toContain(1.5);

    await port.seekTo(50, target);
    expect(port.snapshot().currentSeconds).toBe(50);

    await port.skipBy(-AUDIO_SKIP_SECONDS, target);
    expect(port.snapshot().currentSeconds).toBe(35);

    await port.skipBy(-100, target);
    expect(port.snapshot().currentSeconds).toBe(0);

    await port.skipBy(300, target);
    expect(port.snapshot().currentSeconds).toBe(180);

    port.pause();
    expect(port.snapshot().status).toBe('paused');
    expect(p0.pauseCalls).toBe(1);

    p0.emitStatus({ currentTime: 180, duration: 180, playing: false, didJustFinish: true, isLoaded: true });
    expect(port.snapshot().didJustFinish).toBe(true);
    expect(port.snapshot().status).toBe('paused');

    // Re-tapping play after finishing rewinds cleanly to 0 before playing.
    await port.togglePlayPause(target);
    expect(p0.seekCalls[p0.seekCalls.length - 1]).toBe(0);
    expect(p0.playCalls).toBe(2);
    expect(port.snapshot().status).toBe('playing');

    await port.dispose();
    expect(p0.removed).toBe(true);
    expect(p0.released).toBe(true);
    expect(port.snapshot().status).toBe('idle');
    expect(port.snapshot().rate).toBe(1);
  });

  it('queues tap-to-seek before isLoaded and executes seek + play once loaded', async () => {
    const fake = createFakeExpoPlayback({ initiallyLoaded: false, duration: 240 });
    const port = createMeetingAudioPlayerPort({
      loadModule: async () => fake.mod,
      getAccessToken: async () => 'tok',
      fetchFn: (async () => new Response(null, { status: 206 })) as typeof fetch,
    });

    const target = {
      serverUrl: SERVER,
      orgSlug: ORG_A,
      meetingId: MEETING_1,
      durationHintSeconds: 240,
    };

    const result = await port.seekAndPlay(92, target);
    expect(result).toEqual({ ok: true });
    const p0 = fake.players[0]!;
    expect(p0.seekCalls).toEqual([]);
    expect(p0.playCalls).toBe(0);
    expect(port.snapshot().currentSeconds).toBe(92);

    // Intermediate unloading status does not flicker currentSeconds back to 0.
    p0.emitStatus({ isLoaded: false, duration: 240, currentTime: 0, playing: false });
    expect(port.snapshot().currentSeconds).toBe(92);

    p0.emitStatus({ isLoaded: true, duration: 240, currentTime: 0, playing: false });
    await Promise.resolve();
    await Promise.resolve();

    expect(p0.seekCalls).toEqual([92]);
    expect(p0.playCalls).toBe(1);
    expect(port.snapshot().status).toBe('playing');
    expect(port.snapshot().currentSeconds).toBe(92);
  });

  it('replays cleanly from 0 after Android-style STATE_ENDED where status.isLoaded is true while getter is false', async () => {
    const fake = createFakeExpoPlayback({ initiallyLoaded: true, duration: 100 });
    const port = createMeetingAudioPlayerPort({
      loadModule: async () => fake.mod,
      getAccessToken: async () => 'tok',
      fetchFn: (async () => new Response(null, { status: 206 })) as typeof fetch,
    });
    const target = { serverUrl: SERVER, orgSlug: ORG_A, meetingId: MEETING_1, durationHintSeconds: 100 };
    await port.play({ target });
    const p0 = fake.players[0]!;

    // Simulate Android ExoPlayer STATE_ENDED: player.isLoaded getter returns false while status event reports isLoaded: true & didJustFinish: true.
    p0.setLoaded(false);
    p0.emitStatus({ isLoaded: true, didJustFinish: true, playing: false, currentTime: 100, duration: 100 });
    expect(port.snapshot().didJustFinish).toBe(true);

    await port.togglePlayPause(target);
    expect(p0.seekCalls[p0.seekCalls.length - 1]).toBe(0);
    expect(p0.playCalls).toBe(2);
    expect(port.snapshot().status).toBe('playing');
  });

  it('does not override recording audio mode when a recording is active', async () => {
    const fake = createFakeExpoPlayback({ initiallyLoaded: true, duration: 60 });
    const port = createMeetingAudioPlayerPort({
      loadModule: async () => fake.mod,
      getAccessToken: async () => 'tok',
      isRecordingActive: () => true,
      fetchFn: (async () => new Response(null, { status: 206 })) as typeof fetch,
    });

    await port.load({ serverUrl: SERVER, orgSlug: ORG_A, meetingId: MEETING_1, durationHintSeconds: 60 });
    expect(fake.audioModes).toEqual([]);
  });

  it('classifies offline, 404 expired/meeting-not-found/module-disabled, 401/403 auth, 429 rate-limit, and runtime playback errors', async () => {
    const fake = createFakeExpoPlayback({ initiallyLoaded: true, duration: 60 });
    const kernelErrors: unknown[] = [];
    let nextResponse: (() => Promise<Response>) | null = null;
    let offline = false;

    const port = createMeetingAudioPlayerPort({
      loadModule: async () => fake.mod,
      getAccessToken: async () => 'tok',
      isOffline: () => offline,
      onKernelError: (err) => kernelErrors.push(err),
      fetchFn: (async () => {
        if (!nextResponse) throw new Error('unscripted');
        return nextResponse();
      }) as typeof fetch,
    });

    const target = { serverUrl: SERVER, orgSlug: ORG_A, meetingId: MEETING_1, durationHintSeconds: 60 };

    offline = true;
    expect(await port.load(target)).toEqual({ ok: false, reason: 'offline' });
    expect(port.snapshot().errorReason).toBe('offline');
    offline = false;

    nextResponse = async () => {
      throw new TypeError('Network request failed');
    };
    expect(await port.load(target)).toEqual({ ok: false, reason: 'offline', retryAfterSeconds: null });

    nextResponse = async () => jsonResponse(404, { code: 'MEDIA_KEY_SHREDDED' });
    expect(await port.load(target)).toEqual({ ok: false, reason: 'audio-expired', retryAfterSeconds: null });
    expect(port.snapshot().errorReason).toBe('audio-expired');

    nextResponse = async () => jsonResponse(404, { code: 'MEETING_NOT_FOUND' });
    expect(await port.load(target)).toEqual({ ok: false, reason: 'meeting-not-found', retryAfterSeconds: null });

    nextResponse = async () => jsonResponse(404, { code: 'MODULE_DISABLED' });
    expect(await port.load(target)).toEqual({ ok: false, reason: 'module-disabled', retryAfterSeconds: null });

    nextResponse = async () => jsonResponse(401, { code: 'UNAUTHORIZED' });
    expect(await port.load(target)).toEqual({ ok: false, reason: 'auth', retryAfterSeconds: null });
    expect(kernelErrors).toHaveLength(1);

    nextResponse = async () => jsonResponse(403, { code: 'SESSION_REVOKED_IN_ORG' });
    expect(await port.load(target)).toEqual({ ok: false, reason: 'auth', retryAfterSeconds: null });
    expect(kernelErrors).toHaveLength(2);

    nextResponse = async () => jsonResponse(403, { code: 'FORBIDDEN' });
    expect(await port.load(target)).toEqual({ ok: false, reason: 'auth', retryAfterSeconds: null });
    expect(kernelErrors).toHaveLength(2);

    nextResponse = async () =>
      new Response(JSON.stringify({ code: 'RATE_LIMITED' }), {
        status: 429,
        headers: { 'content-type': 'application/json', 'retry-after': '12' },
      });
    expect(await port.load(target)).toEqual({ ok: false, reason: 'rate-limited', retryAfterSeconds: 12 });
    expect(port.snapshot().retryAfterSeconds).toBe(12);

    nextResponse = async () => new Response(null, { status: 206 });
    expect(await port.load(target)).toEqual({ ok: true });
    const p0 = fake.players[0]!;
    p0.emitStatus({ error: 'Decoder failure' });
    expect(port.snapshot().status).toBe('error');
    expect(port.snapshot().errorReason).toBe('playback-error');
    expect(p0.removed).toBe(true);
  });

  it('strictly deletes any temp audio files on meeting change, org switch, sign-out, and dispose, and blocks stale loads', async () => {
    const fake = createFakeExpoPlayback({ initiallyLoaded: true, duration: 90 });
    const deletedTemps: string[] = [];
    let activeScope = `${SERVER}|${ORG_A}|${MEETING_1}`;
    let tempSeq = 0;

    const port = createMeetingAudioPlayerPort({
      loadModule: async () => fake.mod,
      getAccessToken: async () => 'tok',
      isActive: (scope) => `${scope.serverUrl}|${scope.orgSlug ?? ''}|${scope.meetingId}` === activeScope,
      prepareSource: async () => {
        tempSeq += 1;
        return {
          source: { uri: `file:///private/cache/temp-audio-${tempSeq}.m4a` },
          isTempFile: true,
        };
      },
      deleteTempFile: async (uri) => {
        deletedTemps.push(uri);
      },
    });

    await port.load({ serverUrl: SERVER, orgSlug: ORG_A, meetingId: MEETING_1 });
    expect(deletedTemps).toEqual([]);
    expect(fake.players).toHaveLength(1);

    // Scoped dispose for a different meeting/org must NOT kill active playback or delete its temp file.
    await port.dispose({ serverUrl: SERVER, orgSlug: ORG_A, meetingId: MEETING_2 });
    await port.dispose({ serverUrl: SERVER, orgSlug: 'other-org', meetingId: MEETING_1 });
    expect(port.snapshot().meetingId).toBe(MEETING_1);
    expect(deletedTemps).toEqual([]);
    expect(fake.players[0]?.removed).toBe(false);

    // Meeting change cleans up first temp file and player.
    activeScope = `${SERVER}|${ORG_A}|${MEETING_2}`;
    await port.load({ serverUrl: SERVER, orgSlug: ORG_A, meetingId: MEETING_2 });
    expect(deletedTemps).toEqual(['file:///private/cache/temp-audio-1.m4a']);
    expect(fake.players[0]?.removed).toBe(true);
    expect(fake.players).toHaveLength(2);

    // Dispose (unmount / org switch / sign-out) deletes active temp file.
    await port.dispose();
    expect(deletedTemps).toEqual([
      'file:///private/cache/temp-audio-1.m4a',
      'file:///private/cache/temp-audio-2.m4a',
    ]);
    expect(fake.players[1]?.removed).toBe(true);

    // Dispose resets snapshot synchronously before slow temp cleanup so a newly loaded meeting is never clobbered.
    const racingFake = createFakeExpoPlayback({ initiallyLoaded: true, duration: 90 });
    let releaseCleanup!: () => void;
    const cleanupGate = new Promise<void>((resolve) => {
      releaseCleanup = resolve;
    });
    const racingPort = createMeetingAudioPlayerPort({
      loadModule: async () => racingFake.mod,
      getAccessToken: async () => 'tok',
      prepareSource: async () => ({ source: { uri: 'file:///private/cache/temp-race.m4a' }, isTempFile: true }),
      deleteTempFile: async () => {
        await cleanupGate;
      },
    });
    await racingPort.load({ serverUrl: SERVER, orgSlug: ORG_A, meetingId: MEETING_1 });
    const disposePromise = racingPort.dispose();
    expect(racingPort.snapshot().status).toBe('idle');
    expect(racingPort.snapshot().meetingId).toBeNull();
    await racingPort.load({ serverUrl: SERVER, orgSlug: ORG_A, meetingId: MEETING_2 });
    releaseCleanup();
    await disposePromise;
    expect(racingPort.snapshot().meetingId).toBe(MEETING_2);
    expect(racingPort.snapshot().status).toBe('ready');
    await racingPort.dispose({ serverUrl: SERVER, orgSlug: ORG_A, meetingId: MEETING_2 });
    expect(racingPort.snapshot().status).toBe('idle');
    expect(racingFake.players[1]?.removed).toBe(true);

    // Org switch mid-flight prevents creating a player and cleans up the prepared temp file.
    const staleFake = createFakeExpoPlayback({ initiallyLoaded: true, duration: 90 });
    let markPrepareEntered!: () => void;
    const prepareEntered = new Promise<void>((resolve) => {
      markPrepareEntered = resolve;
    });
    let releasePrepare!: () => void;
    const blockingGate = new Promise<void>((resolve) => {
      releasePrepare = resolve;
    });

    const stalePort = createMeetingAudioPlayerPort({
      loadModule: async () => staleFake.mod,
      getAccessToken: async () => 'tok',
      isActive: (scope) => `${scope.serverUrl}|${scope.orgSlug ?? ''}|${scope.meetingId}` === activeScope,
      prepareSource: async () => {
        markPrepareEntered();
        await blockingGate;
        return {
          source: { uri: 'file:///private/cache/temp-stale.m4a' },
          isTempFile: true,
        };
      },
      deleteTempFile: async (uri) => {
        deletedTemps.push(uri);
      },
    });

    activeScope = `${SERVER}|${ORG_A}|${MEETING_1}`;
    const pendingLoad = stalePort.load({ serverUrl: SERVER, orgSlug: ORG_A, meetingId: MEETING_1 });
    await prepareEntered;
    activeScope = `${SERVER}|other-org|${MEETING_1}`;
    releasePrepare();

    expect(await pendingLoad).toEqual({ ok: false, reason: 'unavailable' });
    expect(fake.players).toHaveLength(2);
    expect(staleFake.players).toHaveLength(0);
    expect(deletedTemps).toContain('file:///private/cache/temp-stale.m4a');
  });

  it('aborts prior in-flight load synchronously on meeting switch and respects scoped dispose during slow temp cleanup', async () => {
    const fake = createFakeExpoPlayback({ initiallyLoaded: true, duration: 90 });
    const deletedTemps: string[] = [];
    const signals: AbortSignal[] = [];

    let markM1PrepareEntered!: () => void;
    const m1PrepareEntered = new Promise<void>((resolve) => {
      markM1PrepareEntered = resolve;
    });
    let releaseM1Prepare!: () => void;
    const m1PrepareGate = new Promise<void>((resolve) => {
      releaseM1Prepare = resolve;
    });

    const port = createMeetingAudioPlayerPort({
      loadModule: async () => fake.mod,
      getAccessToken: async () => 'tok',
      prepareSource: async ({ url, signal }) => {
        signals.push(signal);
        if (url.includes(MEETING_1)) {
          markM1PrepareEntered();
          await m1PrepareGate;
          return { source: { uri: 'file:///private/cache/temp-m1-late.m4a' }, isTempFile: true };
        }
        return { source: { uri: 'file:///private/cache/temp-m2.m4a' }, isTempFile: true };
      },
      deleteTempFile: async (uri) => {
        deletedTemps.push(uri);
      },
    });

    const target1 = { serverUrl: SERVER, orgSlug: ORG_A, meetingId: MEETING_1, durationHintSeconds: 90 };
    const target2 = { serverUrl: SERVER, orgSlug: ORG_A, meetingId: MEETING_2, durationHintSeconds: 90 };

    const load1 = port.load(target1);
    await m1PrepareEntered;
    expect(signals[0]?.aborted).toBe(false);

    // Switching to meeting 2 aborts meeting 1's controller synchronously before any await.
    const load2 = port.load(target2);
    expect(signals[0]?.aborted).toBe(true);
    expect(await load2).toEqual({ ok: true });

    // Even when meeting 1's blocked prepare resolves late with a temp file, it is deleted once and never replaces meeting 2.
    releaseM1Prepare();
    expect(await load1).toEqual({ ok: false, reason: 'unavailable' });
    expect(fake.players).toHaveLength(1);
    expect(fake.createdSources[0]?.source).toEqual({ uri: 'file:///private/cache/temp-m2.m4a' });
    expect(port.snapshot().meetingId).toBe(MEETING_2);
    expect(deletedTemps).toEqual(['file:///private/cache/temp-m1-late.m4a']);

    // Scoped dispose during slow cleanup of meeting 2's temp file cancels an overlapping reload for meeting 1 cleanly.
    let markCleanupStarted!: () => void;
    const cleanupStarted = new Promise<void>((resolve) => {
      markCleanupStarted = resolve;
    });
    let releaseCleanup!: () => void;
    const cleanupGate = new Promise<void>((resolve) => {
      releaseCleanup = resolve;
    });
    const slowFake = createFakeExpoPlayback({ initiallyLoaded: true, duration: 90 });
    const slowDeletes: string[] = [];
    let slowSeq = 0;

    const slowPort = createMeetingAudioPlayerPort({
      loadModule: async () => slowFake.mod,
      getAccessToken: async () => 'tok',
      prepareSource: async () => {
        slowSeq += 1;
        return { source: { uri: `file:///private/cache/slow-${slowSeq}.m4a` }, isTempFile: true };
      },
      deleteTempFile: async (uri) => {
        slowDeletes.push(uri);
        if (uri.endsWith('slow-1.m4a')) {
          markCleanupStarted();
          await cleanupGate;
        }
      },
    });

    await slowPort.load(target2);
    const reloadTarget1 = slowPort.load(target1);
    await cleanupStarted;

    // Disposing target1 while target2's temp cleanup is still awaiting cancels reloadTarget1.
    await slowPort.dispose({ serverUrl: SERVER, orgSlug: ORG_A, meetingId: MEETING_1 });
    releaseCleanup();
    expect(await reloadTarget1).toEqual({ ok: false, reason: 'unavailable' });
    expect(slowFake.players).toHaveLength(1);
    expect(slowDeletes).toEqual(['file:///private/cache/slow-1.m4a']);
    expect(slowPort.snapshot().status).toBe('idle');
  });

  it('never fires onKernelError when a preflight 401 body is interrupted by dispose or org switch', async () => {
    const fake = createFakeExpoPlayback({ initiallyLoaded: true, duration: 90 });
    const kernelErrors: unknown[] = [];
    let markJsonEntered!: () => void;
    const jsonEntered = new Promise<void>((resolve) => {
      markJsonEntered = resolve;
    });
    let releaseJson!: () => void;
    const jsonGate = new Promise<void>((resolve) => {
      releaseJson = resolve;
    });

    const port = createMeetingAudioPlayerPort({
      loadModule: async () => fake.mod,
      getAccessToken: async () => 'tok-old',
      onKernelError: (err) => kernelErrors.push(err),
      fetchFn: (async () =>
        ({
          ok: false,
          status: 401,
          headers: new Headers(),
          async json() {
            markJsonEntered();
            await jsonGate;
            return { code: 'UNAUTHORIZED' };
          },
        }) as unknown as Response) as typeof fetch,
    });

    const target = { serverUrl: SERVER, orgSlug: ORG_A, meetingId: MEETING_1, durationHintSeconds: 90 };
    const loadPromise = port.load(target);
    await jsonEntered;

    await port.dispose();
    releaseJson();
    expect(await loadPromise).toEqual({ ok: false, reason: 'unavailable' });
    expect(kernelErrors).toEqual([]);
  });

  it('reloads with a fresh rotated access token on seek and recovers from native 401 playback status errors', async () => {
    const fake = createFakeExpoPlayback({ initiallyLoaded: true, duration: 180 });
    let token = 'tok-1';
    const seenAuthHeaders: string[] = [];

    const port = createMeetingAudioPlayerPort({
      loadModule: async () => fake.mod,
      getAccessToken: async () => token,
      fetchFn: (async (_url, init) => {
        const hdrs = (init?.headers ?? {}) as Record<string, string>;
        seenAuthHeaders.push(hdrs['authorization'] ?? '');
        return new Response(null, { status: 206 });
      }) as typeof fetch,
    });

    const target = { serverUrl: SERVER, orgSlug: ORG_A, meetingId: MEETING_1, durationHintSeconds: 180 };
    await port.play({ target });
    port.cycleRate();
    expect(seenAuthHeaders).toEqual(['Bearer tok-1']);
    expect(fake.players).toHaveLength(1);

    // Simulate long-lived session token expiry & rotation before user seeks to unbuffered range.
    token = 'tok-2';
    const seekResult = await port.seekTo(75, target);
    expect(seekResult).toEqual({ ok: true });
    expect(seenAuthHeaders).toEqual(['Bearer tok-1', 'Bearer tok-2']);
    expect(fake.players).toHaveLength(2);
    expect(fake.players[0]?.removed).toBe(true);
    expect(fake.players[1]?.seekCalls).toEqual([75]);
    expect(fake.players[1]?.playCalls).toBe(1);
    expect(fake.players[1]?.rateCalls).toContain(1.25);
    expect(port.snapshot().currentSeconds).toBe(75);
    expect(port.snapshot().status).toBe('playing');

    // Simulate native 401 error mid-playback when token rotated again.
    token = 'tok-3';
    fake.players[1]!.emitStatus({ error: 'Response code: 401 Unauthorized' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(seenAuthHeaders).toEqual(['Bearer tok-1', 'Bearer tok-2', 'Bearer tok-3']);
    expect(fake.players).toHaveLength(3);
    expect(fake.players[2]?.seekCalls).toEqual([75]);
    expect(fake.players[2]?.playCalls).toBe(1);
    expect(port.snapshot().status).toBe('playing');
  });

  it('keeps audio-player and mini-player free of token logging, file-system leaks, and @ludy/kernel-contract', () => {
    const mobileRoot = join(import.meta.dirname, '..');
    const audioPlayerSrc = readFileSync(join(mobileRoot, 'src', 'platform', 'audio-player.ts'), 'utf8');
    const miniPlayerSrc = readFileSync(join(mobileRoot, 'src', 'screens', 'meetings', 'AudioMiniPlayerCard.tsx'), 'utf8');
    const detailSrc = readFileSync(join(mobileRoot, 'src', 'screens', 'meetings', 'MeetingDetailScreen.tsx'), 'utf8');
    const appSrc = readFileSync(join(mobileRoot, 'src', 'App.tsx'), 'utf8');
    const cacheSrc = readFileSync(join(mobileRoot, 'src', 'screens', 'meetings', 'cache.ts'), 'utf8');

    for (const src of [audioPlayerSrc, miniPlayerSrc]) {
      expect(src).not.toMatch(/\bconsole\.(log|info|debug|warn|error|trace)\b/);
      expect(src).not.toContain('expo-file-system');
      expect(src).not.toContain('expo-secure-store');
      expect(src).not.toContain('@ludy/kernel-contract');
    }
    expect(detailSrc).toContain('activeAudioPort.dispose(');
    expect(detailSrc).not.toContain('activeAudioPort.dispose()');
    expect(appSrc).toContain('deviceAudioPlayer.dispose()');
    expect(cacheSrc).not.toContain('audio-player');
    expect(cacheSrc).not.toContain('playbackRate');
  });
});
