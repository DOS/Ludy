// SPDX-License-Identifier: AGPL-3.0-only
// Platform port for mobile in-person meeting audio recording with background / lock-screen control configuration and graceful fallback (issue #4889, Slice 3b).

import { createExpoAudioFilePort } from './audio-file-port.ts';
import { isSafeLocalReceiptUri } from './media.ts';

export type AudioPermissionResult = 'granted' | 'denied' | 'unavailable';

export interface StartAudioRecordingOptions {
  enableBackgroundRecording: boolean;
  lockScreenTitle?: string;
  lockScreenSubtitle?: string;
}

export type StartAudioRecordingResult =
  | { ok: true }
  | { ok: false; reason: 'unavailable' | 'permission-denied' | 'busy' | 'error' };

export interface RecordedMeetingAudio {
  uri: string | null;
  bytes?: Uint8Array | null;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  durationMs: number;
}

export type StopAudioRecordingResult =
  | { ok: true; asset: RecordedMeetingAudio }
  | { ok: false; reason: 'not-recording' | 'empty' | 'unavailable' | 'error' };

export interface AudioRecorderStatus {
  state: 'idle' | 'recording' | 'paused' | 'unavailable';
  durationMs: number;
  canPause: boolean;
  backgroundEnabled: boolean;
}

export interface LocalAudioFileEntry {
  uri: string;
  // When the file last changed, or null when the platform does not say (such a file is never judged by age).
  modifiedMs: number | null;
}

export interface LocalAudioFilePort {
  getSizeBytes?(uri: string): Promise<number | null>;
  deleteFile?(uri: string): Promise<void>;
  // The recordings the recorder left in its own folder, and nothing outside it: the sweep of files no queue entry names (#5867).
  listFiles?(): Promise<LocalAudioFileEntry[]>;
}

export interface AudioRecorderPort {
  checkAvailability(): Promise<boolean>;
  requestPermission(): Promise<AudioPermissionResult>;
  start(options: StartAudioRecordingOptions): Promise<StartAudioRecordingResult>;
  pause(): Promise<{ ok: boolean }>;
  resume(): Promise<{ ok: boolean }>;
  stop(): Promise<StopAudioRecordingResult>;
  getStatus(): Promise<AudioRecorderStatus>;
  deleteLocalFile(uri: string): Promise<void>;
  dispose(): Promise<void>;
}

/**
 * Minimal structural interface matching Expo SDK 58 `expo-audio` module so unit tests can inject
 * fake implementations without native bindings while production dynamically imports `expo-audio`.
 */
export interface ExpoAudioRecorderInstance {
  uri?: string | null;
  isRecording?: boolean;
  prepareToRecordAsync(options?: unknown): Promise<void>;
  record(): void;
  pause(): void;
  stop(): Promise<void>;
  getStatus?(): { isRecording?: boolean; durationMillis?: number; fileSize?: number; url?: string | null };
  setActiveForLockScreen?(
    active: boolean,
    metadata?: { title?: string; artist?: string },
    options?: { showSeekForward?: boolean; showSeekBackward?: boolean },
  ): void;
  remove?(): void;
  release?(): void;
}

export interface ExpoAudioModuleLike {
  requestRecordingPermissionsAsync(): Promise<{ granted: boolean }>;
  setAudioModeAsync?(mode: {
    allowsRecording?: boolean;
    playsInSilentMode?: boolean;
    shouldPlayInBackground?: boolean;
    allowsBackgroundRecording?: boolean;
    interruptionMode?: string;
    shouldRouteThroughEarpiece?: boolean;
  }): Promise<void>;
  AudioRecorder?: new (options: unknown) => ExpoAudioRecorderInstance;
  createAudioRecorder?(options: unknown): ExpoAudioRecorderInstance;
  AudioModule?: {
    AudioRecorder?: new (options: unknown) => ExpoAudioRecorderInstance;
  };
  RecordingPresets?: {
    HIGH_QUALITY?: unknown;
  };
}

export type ExpoAudioLoader = () => Promise<ExpoAudioModuleLike | null>;

const DEFAULT_RECORDING_OPTIONS = {
  extension: '.m4a',
  sampleRate: 44100,
  numberOfChannels: 1,
  bitRate: 128000,
  android: {
    extension: '.m4a',
    outputFormat: 'mpeg4',
    audioEncoder: 'aac',
  },
  ios: {
    extension: '.m4a',
    outputFormat: 'aac ',
    audioQuality: 96,
    linearPCMBitDepth: 16,
    linearPCMIsBigEndian: false,
    linearPCMIsFloat: false,
  },
  web: {
    mimeType: 'audio/webm',
    bitsPerSecond: 128000,
  },
};

function defaultExpoAudioLoader(): Promise<ExpoAudioModuleLike | null> {
  return import('expo-audio')
    .then((mod) => {
      if (!mod || typeof mod !== 'object') return null;
      const candidate = mod as unknown as Partial<ExpoAudioModuleLike>;
      if (typeof candidate.requestRecordingPermissionsAsync !== 'function') return null;
      const hasRecorderFactory =
        typeof candidate.AudioRecorder === 'function' ||
        typeof candidate.createAudioRecorder === 'function' ||
        typeof candidate.AudioModule?.AudioRecorder === 'function';
      if (!hasRecorderFactory) {
        return null;
      }
      return candidate as ExpoAudioModuleLike;
    })
    .catch(() => null);
}

async function resolvePlatformOs(): Promise<string | null> {
  const pkgName: string = 'react-native';
  try {
    const mod = (await import(pkgName)) as { Platform?: { OS?: unknown } } | null;
    return typeof mod?.Platform?.OS === 'string' ? mod.Platform.OS : null;
  } catch {
    return null;
  }
}

function flattenRecordingOptionsForNative(options: unknown, platformOs: string | null): unknown {
  if (!options || typeof options !== 'object') return options;
  const obj = options as Record<string, unknown>;
  const common: Record<string, unknown> = {
    extension: obj['extension'],
    sampleRate: obj['sampleRate'],
    numberOfChannels: obj['numberOfChannels'],
    bitRate: obj['bitRate'],
    isMeteringEnabled: typeof obj['isMeteringEnabled'] === 'boolean' ? obj['isMeteringEnabled'] : false,
  };
  if (obj['directory'] !== undefined) common['directory'] = obj['directory'];
  if (obj['fileName'] !== undefined) common['fileName'] = obj['fileName'];

  const platformKey = platformOs === 'ios' || platformOs === 'android' || platformOs === 'web' ? platformOs : 'ios';
  const platformSpecific = obj[platformKey];
  if (platformSpecific && typeof platformSpecific === 'object') {
    return { ...common, ...(platformSpecific as Record<string, unknown>) };
  }
  return options;
}

/**
 * Probes local audio size via optional `LocalAudioFilePort` first, falling back to `HEAD` `content-length`
 * without buffering up to 300 MiB into JS memory.
 */
async function measureUriBytes(
  uri: string,
  filePort?: LocalAudioFilePort,
  fetchFn: typeof fetch = (input, init) => fetch(input, init),
): Promise<number> {
  if (!isSafeLocalReceiptUri(uri)) return 0;
  if (filePort?.getSizeBytes) {
    try {
      const size = await filePort.getSizeBytes(uri);
      if (typeof size === 'number' && Number.isFinite(size) && size > 0) {
        return Math.trunc(size);
      }
    } catch {
      // Fall back to HEAD content-length below.
    }
  }
  try {
    const response = await fetchFn(uri, { method: 'HEAD' });
    if (!response.ok) return 0;
    const contentLength = response.headers.get('content-length');
    if (contentLength && /^\d+$/.test(contentLength.trim())) {
      const parsed = Number(contentLength.trim());
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
    return 0;
  } catch {
    return 0;
  }
}

export function createAudioRecorderPort(options?: {
  loadModule?: ExpoAudioLoader;
  filePort?: LocalAudioFilePort;
  fetchFn?: typeof fetch;
  now?: () => number;
  probeSizeBytes?: (uri: string) => Promise<number>;
}): AudioRecorderPort {
  const loadModule = options?.loadModule ?? defaultExpoAudioLoader;
  const filePort = options?.filePort;
  const nowFn = options?.now ?? (() => Date.now());
  const probeSize = options?.probeSizeBytes ?? ((uri: string) => measureUriBytes(uri, filePort, options?.fetchFn));

  let cachedModule: ExpoAudioModuleLike | null | undefined;
  let activeRecorder: ExpoAudioRecorderInstance | null = null;
  let currentState: 'idle' | 'recording' | 'paused' = 'idle';
  let backgroundEnabled = false;
  let startedAtMs: number | null = null;
  let accumulatedMs = 0;
  let startInFlight = false;
  let stopInFlight = false;
  let stopPromise: Promise<StopAudioRecordingResult> | null = null;
  let disposeEpoch = 0;

  async function resolveModule(): Promise<ExpoAudioModuleLike | null> {
    if (cachedModule !== undefined) return cachedModule;
    cachedModule = await loadModule().catch(() => null);
    return cachedModule;
  }

  function currentDurationMs(): number {
    let recorderStatus: ReturnType<NonNullable<ExpoAudioRecorderInstance['getStatus']>> | undefined;
    try {
      recorderStatus = activeRecorder?.getStatus?.();
    } catch {
      recorderStatus = undefined;
    }
    if (typeof recorderStatus?.durationMillis === 'number' && Number.isFinite(recorderStatus.durationMillis)) {
      return Math.max(0, Math.round(recorderStatus.durationMillis));
    }
    if (currentState === 'recording' && startedAtMs !== null) {
      return Math.max(0, accumulatedMs + (nowFn() - startedAtMs));
    }
    return Math.max(0, accumulatedMs);
  }

  function readRecorderUriSafely(recorder: ExpoAudioRecorderInstance): string | null {
    try {
      const directUri = recorder.uri;
      if (typeof directUri === 'string' && directUri.trim()) {
        return directUri.trim();
      }
    } catch {
      // Fall back to getStatus()?.url below.
    }
    try {
      const statusUri = recorder.getStatus?.()?.url;
      if (typeof statusUri === 'string' && statusUri.trim()) {
        return statusUri.trim();
      }
    } catch {
      return null;
    }
    return null;
  }

  function resetTrackers(): void {
    activeRecorder = null;
    currentState = 'idle';
    backgroundEnabled = false;
    startedAtMs = null;
    accumulatedMs = 0;
  }

  async function deleteSafeLocalFile(uri: string | null | undefined): Promise<void> {
    if (!uri || !isSafeLocalReceiptUri(uri)) return;
    if (filePort?.deleteFile) {
      await filePort.deleteFile(uri).catch(() => undefined);
    }
  }

  async function cleanupAbortedRecorder(
    recorder: ExpoAudioRecorderInstance | null,
    mod: ExpoAudioModuleLike | null,
  ): Promise<void> {
    if (recorder) {
      try {
        if (typeof recorder.setActiveForLockScreen === 'function') {
          try {
            recorder.setActiveForLockScreen(false);
          } catch {
            // Best-effort lock-screen teardown; continue stopping and releasing the recorder.
          }
        }
        try {
          await recorder.stop();
        } catch {
          // Best-effort stop during abort cleanup.
        }
        const uri = readRecorderUriSafely(recorder);
        try {
          recorder.remove?.();
        } catch {
          // Best-effort cleanup.
        }
        try {
          recorder.release?.();
        } catch {
          // Best-effort cleanup.
        }
        await deleteSafeLocalFile(uri);
      } catch {
        // Best-effort cleanup.
      }
    }
    if (mod && typeof mod.setAudioModeAsync === 'function') {
      try {
        await mod.setAudioModeAsync({
          allowsRecording: false,
          allowsBackgroundRecording: false,
          shouldPlayInBackground: false,
        });
      } catch {
        // Best-effort audio mode reset.
      }
    }
  }

  return {
    async checkAvailability() {
      const mod = await resolveModule();
      return mod !== null;
    },

    async requestPermission() {
      const mod = await resolveModule();
      if (!mod) return 'unavailable';
      try {
        const res = await mod.requestRecordingPermissionsAsync();
        return res.granted ? 'granted' : 'denied';
      } catch {
        return 'unavailable';
      }
    },

    async start(startOptions) {
      if (startInFlight || stopInFlight || currentState !== 'idle' || activeRecorder !== null) {
        return { ok: false, reason: 'busy' };
      }

      startInFlight = true;
      const myDisposeEpoch = disposeEpoch;
      let createdRecorder: ExpoAudioRecorderInstance | null = null;
      let mod: ExpoAudioModuleLike | null = null;

      try {
        mod = await resolveModule();
        if (disposeEpoch !== myDisposeEpoch) return { ok: false, reason: 'error' };
        if (!mod) return { ok: false, reason: 'unavailable' };

        const perm = await mod.requestRecordingPermissionsAsync();
        if (disposeEpoch !== myDisposeEpoch) return { ok: false, reason: 'error' };
        if (!perm.granted) {
          return { ok: false, reason: 'permission-denied' };
        }

        if (typeof mod.setAudioModeAsync === 'function') {
          await mod.setAudioModeAsync({
            allowsRecording: true,
            playsInSilentMode: true,
            allowsBackgroundRecording: startOptions.enableBackgroundRecording,
            shouldPlayInBackground: startOptions.enableBackgroundRecording,
            interruptionMode: 'doNotMix',
            shouldRouteThroughEarpiece: false,
          });
          if (disposeEpoch !== myDisposeEpoch) {
            await cleanupAbortedRecorder(null, mod);
            return { ok: false, reason: 'error' };
          }
        }

        const preset = mod.RecordingPresets?.HIGH_QUALITY ?? DEFAULT_RECORDING_OPTIONS;
        let constructedFromNativeModule = false;
        if (typeof mod.createAudioRecorder === 'function') {
          createdRecorder = mod.createAudioRecorder(preset);
        } else if (typeof mod.AudioRecorder === 'function') {
          createdRecorder = new mod.AudioRecorder(preset);
        } else if (typeof mod.AudioModule?.AudioRecorder === 'function') {
          const platformOs = await resolvePlatformOs();
          if (disposeEpoch !== myDisposeEpoch) {
            await cleanupAbortedRecorder(null, mod);
            return { ok: false, reason: 'error' };
          }
          createdRecorder = new mod.AudioModule.AudioRecorder(flattenRecordingOptionsForNative(preset, platformOs));
          constructedFromNativeModule = true;
        }

        if (!createdRecorder) {
          await cleanupAbortedRecorder(null, mod);
          return { ok: false, reason: 'unavailable' };
        }

        await createdRecorder.prepareToRecordAsync(constructedFromNativeModule ? undefined : preset);
        if (disposeEpoch !== myDisposeEpoch) {
          await cleanupAbortedRecorder(createdRecorder, mod);
          return { ok: false, reason: 'error' };
        }

        createdRecorder.record();

        if (startOptions.enableBackgroundRecording && typeof createdRecorder.setActiveForLockScreen === 'function') {
          createdRecorder.setActiveForLockScreen(
            true,
            {
              ...(startOptions.lockScreenTitle ? { title: startOptions.lockScreenTitle } : {}),
              ...(startOptions.lockScreenSubtitle ? { artist: startOptions.lockScreenSubtitle } : {}),
            },
            { showSeekForward: false, showSeekBackward: false },
          );
        }

        activeRecorder = createdRecorder;
        currentState = 'recording';
        backgroundEnabled = startOptions.enableBackgroundRecording;
        startedAtMs = nowFn();
        accumulatedMs = 0;
        return { ok: true };
      } catch {
        await cleanupAbortedRecorder(createdRecorder, mod);
        resetTrackers();
        return { ok: false, reason: 'error' };
      } finally {
        startInFlight = false;
      }
    },

    async pause() {
      if (stopInFlight || !activeRecorder || currentState !== 'recording') return { ok: false };
      try {
        activeRecorder.pause();
        if (startedAtMs !== null) {
          accumulatedMs += Math.max(0, nowFn() - startedAtMs);
        }
        startedAtMs = null;
        currentState = 'paused';
        return { ok: true };
      } catch {
        return { ok: false };
      }
    },

    async resume() {
      if (stopInFlight || !activeRecorder || currentState !== 'paused') return { ok: false };
      try {
        activeRecorder.record();
        startedAtMs = nowFn();
        currentState = 'recording';
        return { ok: true };
      } catch {
        return { ok: false };
      }
    },

    async stop() {
      if (stopPromise) return stopPromise;
      stopInFlight = true;
      const myDisposeEpoch = disposeEpoch;

      const pending = Promise.resolve()
        .then(async (): Promise<StopAudioRecordingResult> => {
          const mod = await resolveModule();
          if (disposeEpoch !== myDisposeEpoch) return { ok: false, reason: 'error' };
          if (!mod) return { ok: false, reason: 'unavailable' };
          if (!activeRecorder || currentState === 'idle') {
            return { ok: false, reason: 'not-recording' };
          }

          const recorder = activeRecorder;
          const durationMs = currentDurationMs();

          const safeReleaseRecorder = (): void => {
            try {
              recorder.remove?.();
            } catch {
              // Best-effort cleanup; SharedObject may already be released by concurrent dispose().
            }
            try {
              recorder.release?.();
            } catch {
              // Best-effort cleanup; SharedObject may already be released by concurrent dispose().
            }
          };

          const resetAudioMode = async (): Promise<void> => {
            if (typeof mod.setAudioModeAsync === 'function') {
              try {
                await mod.setAudioModeAsync({
                  allowsRecording: false,
                  allowsBackgroundRecording: false,
                  shouldPlayInBackground: false,
                });
              } catch {
                // Best-effort audio mode reset.
              }
            }
          };

          try {
            if (typeof recorder.setActiveForLockScreen === 'function') {
              try {
                recorder.setActiveForLockScreen(false);
              } catch {
                // Best-effort lock-screen teardown; continue stopping and preserving the recording.
              }
            }
            await recorder.stop();

            if (disposeEpoch !== myDisposeEpoch) {
              const disposedUri = readRecorderUriSafely(recorder);
              safeReleaseRecorder();
              resetTrackers();
              await resetAudioMode();
              await deleteSafeLocalFile(disposedUri);
              return { ok: false, reason: 'error' };
            }

            const uri = readRecorderUriSafely(recorder);

            // Release/remove the recorder before resetting audio mode so Android's
            // AudioRecorder.sharedObjectDidRelease() still sees useForegroundService = true
            // and unbinds/cleans up AudioRecordingServiceConnection.
            safeReleaseRecorder();
            resetTrackers();

            await resetAudioMode();

            if (disposeEpoch !== myDisposeEpoch) {
              await deleteSafeLocalFile(uri);
              return { ok: false, reason: 'error' };
            }

            if (!uri) {
              return { ok: false, reason: 'empty' };
            }

            const sizeBytes = await probeSize(uri);
            if (disposeEpoch !== myDisposeEpoch) {
              await deleteSafeLocalFile(uri);
              return { ok: false, reason: 'error' };
            }
            if (sizeBytes <= 0) {
              await deleteSafeLocalFile(uri);
              return { ok: false, reason: 'empty' };
            }

            return {
              ok: true,
              asset: {
                uri,
                filename: 'meeting-recording.m4a',
                mimeType: 'audio/mp4',
                sizeBytes,
                durationMs,
              },
            };
          } catch {
            const uri = readRecorderUriSafely(recorder);
            safeReleaseRecorder();
            resetTrackers();
            await resetAudioMode();
            await deleteSafeLocalFile(uri);
            return { ok: false, reason: 'error' };
          }
        })
        .finally(() => {
          if (stopPromise === pending) {
            stopPromise = null;
            stopInFlight = false;
          }
        });

      stopPromise = pending;
      return pending;
    },

    async getStatus() {
      const mod = await resolveModule();
      if (!mod) {
        return { state: 'unavailable', durationMs: 0, canPause: false, backgroundEnabled: false };
      }
      return {
        state: currentState,
        durationMs: currentState === 'idle' ? 0 : currentDurationMs(),
        canPause: !stopInFlight && currentState !== 'idle',
        backgroundEnabled,
      };
    },

    async deleteLocalFile(uri) {
      await deleteSafeLocalFile(uri);
    },

    async dispose() {
      disposeEpoch += 1;
      const recorder = activeRecorder;
      const mod = cachedModule ?? null;
      resetTrackers();
      await cleanupAbortedRecorder(recorder, mod);
    },
  };
}

export const deviceAudioFilePort: LocalAudioFilePort = createExpoAudioFilePort();

export const deviceAudioRecorder: AudioRecorderPort = createAudioRecorderPort({ filePort: deviceAudioFilePort });
