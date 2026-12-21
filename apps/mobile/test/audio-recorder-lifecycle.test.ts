// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  createAudioRecorderPort,
  type ExpoAudioModuleLike,
  type ExpoAudioRecorderInstance,
} from '../src/platform/audio-recorder.ts';

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('createAudioRecorderPort lifecycle hardening (#9970)', () => {
  it('coalesces overlapping double-tap stop() calls, never deletes the finished audio file, and blocks pause/resume/start while stop is in flight', async () => {
    let nowMs = 5_000;
    let nativeStopCalls = 0;
    let nativePauseCalls = 0;
    let nativeRecordCalls = 0;
    const deletedUris: string[] = [];
    const audioModes: unknown[] = [];

    const stopGate = deferred<void>();
    const enteredStop = deferred<void>();
    const probeGate = deferred<number>();
    const enteredProbe = deferred<void>();

    let recorderRun = 0;
    const fakeModule: ExpoAudioModuleLike = {
      async requestRecordingPermissionsAsync() {
        return { granted: true };
      },
      async setAudioModeAsync(mode) {
        audioModes.push(mode);
      },
      createAudioRecorder(): ExpoAudioRecorderInstance {
        recorderRun += 1;
        const currentRun = recorderRun;
        return {
          uri: `file:///var/mobile/double-stop-${currentRun}.m4a`,
          async prepareToRecordAsync() {},
          record() {
            nativeRecordCalls += 1;
          },
          pause() {
            nativePauseCalls += 1;
          },
          async stop() {
            nativeStopCalls += 1;
            if (currentRun === 1) {
              if (nativeStopCalls > 1) {
                throw new Error('Native recorder already stopped');
              }
              enteredStop.resolve();
              await stopGate.promise;
            }
          },
        };
      },
    };

    const port = createAudioRecorderPort({
      loadModule: async () => fakeModule,
      now: () => nowMs,
      filePort: {
        async deleteFile(uri) {
          deletedUris.push(uri);
        },
      },
      probeSizeBytes: async () => {
        if (recorderRun === 1) {
          enteredProbe.resolve();
          return probeGate.promise;
        }
        return 4_096;
      },
    });

    expect(await port.start({ enableBackgroundRecording: true })).toEqual({ ok: true });
    expect(nativeRecordCalls).toBe(1);
    nowMs += 8_000;

    // Overlapping double-tap stop() while native stop() is in flight.
    const stop1 = port.stop();
    const stop2 = port.stop();
    await enteredStop.promise;

    // Concurrent pause(), resume(), and start() are blocked while stopInFlight is active.
    expect(await port.pause()).toEqual({ ok: false });
    expect(await port.resume()).toEqual({ ok: false });
    expect(await port.start({ enableBackgroundRecording: false })).toEqual({ ok: false, reason: 'busy' });
    expect(nativePauseCalls).toBe(0);
    expect(nativeRecordCalls).toBe(1);

    stopGate.resolve();
    await enteredProbe.promise;

    // Even after trackers reset and while probeSizeBytes is still awaiting, start() stays busy and stop() coalesces.
    expect(await port.start({ enableBackgroundRecording: false })).toEqual({ ok: false, reason: 'busy' });
    const stop3 = port.stop();

    probeGate.resolve(32_768);
    const [res1, res2, res3] = await Promise.all([stop1, stop2, stop3]);

    const expected = {
      ok: true as const,
      asset: {
        uri: 'file:///var/mobile/double-stop-1.m4a',
        filename: 'meeting-recording.m4a',
        mimeType: 'audio/mp4',
        sizeBytes: 32_768,
        durationMs: 8_000,
      },
    };
    expect(res1).toEqual(expected);
    expect(res2).toEqual(expected);
    expect(res3).toEqual(expected);
    expect(nativeStopCalls).toBe(1);
    expect(deletedUris).toEqual([]);
    expect(audioModes.at(-1)).toMatchObject({
      allowsRecording: false,
      allowsBackgroundRecording: false,
      shouldPlayInBackground: false,
    });

    // Once stop finishes, a new stop returns not-recording and a new recording can start cleanly.
    expect(await port.stop()).toEqual({ ok: false, reason: 'not-recording' });
    expect(await port.start({ enableBackgroundRecording: false })).toEqual({ ok: true });
    expect(await port.stop()).toMatchObject({
      ok: true,
      asset: { uri: 'file:///var/mobile/double-stop-2.m4a', sizeBytes: 4_096 },
    });
  });

  it('blocks resume() from paused state while stop() is in flight', async () => {
    let recordCalls = 0;
    const stopGate = deferred<void>();
    const enteredStop = deferred<void>();

    const port = createAudioRecorderPort({
      loadModule: async () => ({
        async requestRecordingPermissionsAsync() {
          return { granted: true };
        },
        createAudioRecorder(): ExpoAudioRecorderInstance {
          return {
            uri: 'file:///var/mobile/paused-stop.m4a',
            async prepareToRecordAsync() {},
            record() {
              recordCalls += 1;
            },
            pause() {},
            async stop() {
              enteredStop.resolve();
              await stopGate.promise;
            },
          };
        },
      }),
      probeSizeBytes: async () => 2_048,
    });

    expect(await port.start({ enableBackgroundRecording: false })).toEqual({ ok: true });
    expect(await port.pause()).toEqual({ ok: true });
    expect(recordCalls).toBe(1);

    const stopPromise = port.stop();
    await enteredStop.promise;

    expect(await port.resume()).toEqual({ ok: false });
    expect(recordCalls).toBe(1);

    stopGate.resolve();
    expect(await stopPromise).toMatchObject({
      ok: true,
      asset: { uri: 'file:///var/mobile/paused-stop.m4a', sizeBytes: 2_048 },
    });
  });

  it('treats throwing setActiveForLockScreen(false) as best-effort in stop() and cleanupAbortedRecorder() without leaking mic or deleting finished recordings', async () => {
    const audioModes: unknown[] = [];
    const deletedUris: string[] = [];
    let stopCalls = 0;
    let removeCalls = 0;
    let releaseCalls = 0;

    const port = createAudioRecorderPort({
      loadModule: async () => ({
        async requestRecordingPermissionsAsync() {
          return { granted: true };
        },
        async setAudioModeAsync(mode) {
          audioModes.push(mode);
        },
        createAudioRecorder(): ExpoAudioRecorderInstance {
          return {
            uri: 'file:///var/mobile/lockscreen-throw.m4a',
            async prepareToRecordAsync() {},
            record() {},
            pause() {},
            async stop() {
              stopCalls += 1;
            },
            setActiveForLockScreen(active) {
              if (!active) {
                throw new Error('MediaSession deactivated error');
              }
            },
            remove() {
              removeCalls += 1;
            },
            release() {
              releaseCalls += 1;
            },
          };
        },
      }),
      filePort: {
        async deleteFile(uri) {
          deletedUris.push(uri);
        },
      },
      probeSizeBytes: async () => 16_384,
    });

    // Case 1: stop() preserves recording, stops & releases recorder, and resets audio mode.
    expect(await port.start({ enableBackgroundRecording: true, lockScreenTitle: 'Hop giao ban' })).toEqual({
      ok: true,
    });
    const stopRes = await port.stop();
    expect(stopRes).toMatchObject({
      ok: true,
      asset: {
        uri: 'file:///var/mobile/lockscreen-throw.m4a',
        sizeBytes: 16_384,
      },
    });
    expect(stopCalls).toBe(1);
    expect(removeCalls).toBe(1);
    expect(releaseCalls).toBe(1);
    expect(deletedUris).toEqual([]);
    expect(audioModes.at(-1)).toMatchObject({
      allowsRecording: false,
      allowsBackgroundRecording: false,
      shouldPlayInBackground: false,
    });

    // Case 2: dispose() -> cleanupAbortedRecorder() still stops, releases, cleans up temp file, and resets audio mode.
    expect(await port.start({ enableBackgroundRecording: true })).toEqual({ ok: true });
    await port.dispose();
    expect(stopCalls).toBe(2);
    expect(removeCalls).toBe(2);
    expect(releaseCalls).toBe(2);
    expect(deletedUris).toEqual(['file:///var/mobile/lockscreen-throw.m4a']);
    expect(audioModes.at(-1)).toMatchObject({
      allowsRecording: false,
      allowsBackgroundRecording: false,
      shouldPlayInBackground: false,
    });
  });

  it('guards throwing recorder.getStatus() in currentDurationMs() and stop(), falling back to wall-clock duration and preserving audio', async () => {
    let nowMs = 10_000;
    const audioModes: unknown[] = [];
    const deletedUris: string[] = [];

    const port = createAudioRecorderPort({
      loadModule: async () => ({
        async requestRecordingPermissionsAsync() {
          return { granted: true };
        },
        async setAudioModeAsync(mode) {
          audioModes.push(mode);
        },
        createAudioRecorder(): ExpoAudioRecorderInstance {
          return {
            uri: 'file:///var/mobile/status-throw.m4a',
            async prepareToRecordAsync() {},
            record() {},
            pause() {},
            async stop() {},
            getStatus() {
              throw new Error('Native getStatus failed');
            },
          };
        },
      }),
      now: () => nowMs,
      filePort: {
        async deleteFile(uri) {
          deletedUris.push(uri);
        },
      },
      probeSizeBytes: async () => 9_216,
    });

    expect(await port.start({ enableBackgroundRecording: true })).toEqual({ ok: true });
    nowMs += 4_500;
    expect(await port.getStatus()).toEqual({
      state: 'recording',
      durationMs: 4_500,
      canPause: true,
      backgroundEnabled: true,
    });

    expect(await port.pause()).toEqual({ ok: true });
    nowMs += 3_000; // Paused time must not accrue.
    expect(await port.getStatus()).toEqual({
      state: 'paused',
      durationMs: 4_500,
      canPause: true,
      backgroundEnabled: true,
    });

    expect(await port.resume()).toEqual({ ok: true });
    nowMs += 2_500;

    const stopRes = await port.stop();
    expect(stopRes).toEqual({
      ok: true,
      asset: {
        uri: 'file:///var/mobile/status-throw.m4a',
        filename: 'meeting-recording.m4a',
        mimeType: 'audio/mp4',
        sizeBytes: 9_216,
        durationMs: 7_000,
      },
    });
    expect(deletedUris).toEqual([]);
    expect(audioModes.at(-1)).toMatchObject({
      allowsRecording: false,
      allowsBackgroundRecording: false,
      shouldPlayInBackground: false,
    });
  });

  it('resets audio mode via cleanupAbortedRecorder when recorder factory is missing after setAudioModeAsync', async () => {
    const audioModes: unknown[] = [];

    const port = createAudioRecorderPort({
      loadModule: async () => ({
        async requestRecordingPermissionsAsync() {
          return { granted: true };
        },
        async setAudioModeAsync(mode) {
          audioModes.push(mode);
        },
      }),
    });

    expect(await port.start({ enableBackgroundRecording: true })).toEqual({
      ok: false,
      reason: 'unavailable',
    });

    expect(audioModes).toHaveLength(2);
    expect(audioModes[0]).toMatchObject({
      allowsRecording: true,
      allowsBackgroundRecording: true,
      shouldPlayInBackground: true,
    });
    expect(audioModes[1]).toMatchObject({
      allowsRecording: false,
      allowsBackgroundRecording: false,
      shouldPlayInBackground: false,
    });
  });
});
