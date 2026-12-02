// SPDX-License-Identifier: AGPL-3.0-only
// Platform port for mobile in-person meeting audio recording with background / lock-screen control configuration and graceful fallback (issue #4889, Slice 3b).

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
 * Minimal structural interface matching Expo's `expo-audio` module so TypeScript compiles cleanly
 * without linking native `expo-audio` in `package.json` or breaking unit tests.
 */
export interface ExpoAudioRecorderInstance {
  uri?: string | null;
  isRecording?: boolean;
  prepareToRecordAsync(options?: unknown): Promise<void>;
  record(): void;
  pause(): void;
  stop(): Promise<void>;
  getStatus?(): { isRecording?: boolean; durationMillis?: number; url?: string | null };
  setActiveForLockScreen?(
    active: boolean,
    metadata?: { title?: string; artist?: string },
    options?: { showSeekForward?: boolean; showSeekBackward?: boolean },
  ): void;
  remove?(): void;
}

export interface ExpoAudioModuleLike {
  requestRecordingPermissionsAsync(): Promise<{ granted: boolean }>;
  setAudioModeAsync?(mode: {
    allowsRecording?: boolean;
    playsInSilentMode?: boolean;
    shouldPlayInBackground?: boolean;
    interruptionMode?: string;
    shouldRouteThroughEarpiece?: boolean;
  }): Promise<void>;
  AudioRecorder?: new (options: unknown) => ExpoAudioRecorderInstance;
  createAudioRecorder?(options: unknown): ExpoAudioRecorderInstance;
  RecordingPresets?: {
    HIGH_QUALITY?: unknown;
  };
  deleteLocalAudioFileAsync?(uri: string): Promise<void>;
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
};

function defaultExpoAudioLoader(): Promise<ExpoAudioModuleLike | null> {
  const pkgName: string = 'expo-audio';
  return import(pkgName)
    .then((mod) => {
      if (!mod || typeof mod !== 'object') return null;
      const candidate = mod as Partial<ExpoAudioModuleLike>;
      if (typeof candidate.requestRecordingPermissionsAsync !== 'function') return null;
      if (typeof candidate.AudioRecorder !== 'function' && typeof candidate.createAudioRecorder !== 'function') {
        return null;
      }
      return candidate as ExpoAudioModuleLike;
    })
    .catch(() => null);
}

async function measureUriBytes(uri: string): Promise<number> {
  try {
    const response = await fetch(uri);
    if (!response.ok) return 0;
    const contentLength = response.headers.get('content-length');
    if (contentLength && /^\d+$/.test(contentLength.trim())) {
      const parsed = Number(contentLength.trim());
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
    const buffer = await response.arrayBuffer();
    return buffer.byteLength;
  } catch {
    return 0;
  }
}

export function createAudioRecorderPort(options?: {
  loadModule?: ExpoAudioLoader;
  now?: () => number;
  probeSizeBytes?: (uri: string) => Promise<number>;
}): AudioRecorderPort {
  const loadModule = options?.loadModule ?? defaultExpoAudioLoader;
  const nowFn = options?.now ?? (() => Date.now());
  const probeSize = options?.probeSizeBytes ?? measureUriBytes;

  let cachedModule: ExpoAudioModuleLike | null | undefined;
  let activeRecorder: ExpoAudioRecorderInstance | null = null;
  let currentState: 'idle' | 'recording' | 'paused' = 'idle';
  let backgroundEnabled = false;
  let startedAtMs: number | null = null;
  let accumulatedMs = 0;

  async function resolveModule(): Promise<ExpoAudioModuleLike | null> {
    if (cachedModule !== undefined) return cachedModule;
    cachedModule = await loadModule().catch(() => null);
    return cachedModule;
  }

  function currentDurationMs(): number {
    const recorderStatus = activeRecorder?.getStatus?.();
    if (typeof recorderStatus?.durationMillis === 'number' && Number.isFinite(recorderStatus.durationMillis)) {
      return Math.max(0, Math.round(recorderStatus.durationMillis));
    }
    if (currentState === 'recording' && startedAtMs !== null) {
      return Math.max(0, accumulatedMs + (nowFn() - startedAtMs));
    }
    return Math.max(0, accumulatedMs);
  }

  function resetTrackers(): void {
    activeRecorder = null;
    currentState = 'idle';
    backgroundEnabled = false;
    startedAtMs = null;
    accumulatedMs = 0;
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
      const mod = await resolveModule();
      if (!mod) return { ok: false, reason: 'unavailable' };
      if (currentState !== 'idle' || activeRecorder !== null) {
        return { ok: false, reason: 'busy' };
      }

      try {
        const perm = await mod.requestRecordingPermissionsAsync();
        if (!perm.granted) {
          return { ok: false, reason: 'permission-denied' };
        }

        if (typeof mod.setAudioModeAsync === 'function') {
          await mod.setAudioModeAsync({
            allowsRecording: true,
            playsInSilentMode: true,
            shouldPlayInBackground: startOptions.enableBackgroundRecording,
            interruptionMode: 'doNotMix',
            shouldRouteThroughEarpiece: false,
          });
        }

        const preset = mod.RecordingPresets?.HIGH_QUALITY ?? DEFAULT_RECORDING_OPTIONS;
        const recorder =
          typeof mod.createAudioRecorder === 'function'
            ? mod.createAudioRecorder(preset)
            : typeof mod.AudioRecorder === 'function'
              ? new mod.AudioRecorder(preset)
              : null;

        if (!recorder) return { ok: false, reason: 'unavailable' };

        await recorder.prepareToRecordAsync(preset);
        recorder.record();

        if (startOptions.enableBackgroundRecording && typeof recorder.setActiveForLockScreen === 'function') {
          recorder.setActiveForLockScreen(
            true,
            {
              ...(startOptions.lockScreenTitle ? { title: startOptions.lockScreenTitle } : {}),
              ...(startOptions.lockScreenSubtitle ? { artist: startOptions.lockScreenSubtitle } : {}),
            },
            { showSeekForward: false, showSeekBackward: false },
          );
        }

        activeRecorder = recorder;
        currentState = 'recording';
        backgroundEnabled = startOptions.enableBackgroundRecording;
        startedAtMs = nowFn();
        accumulatedMs = 0;
        return { ok: true };
      } catch {
        resetTrackers();
        return { ok: false, reason: 'error' };
      }
    },

    async pause() {
      if (!activeRecorder || currentState !== 'recording') return { ok: false };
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
      if (!activeRecorder || currentState !== 'paused') return { ok: false };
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
      const mod = await resolveModule();
      if (!mod) return { ok: false, reason: 'unavailable' };
      if (!activeRecorder || currentState === 'idle') {
        return { ok: false, reason: 'not-recording' };
      }

      const recorder = activeRecorder;
      const durationMs = currentDurationMs();

      try {
        if (typeof recorder.setActiveForLockScreen === 'function') {
          recorder.setActiveForLockScreen(false);
        }
        await recorder.stop();
        const statusUri = recorder.getStatus?.()?.url ?? null;
        const uri = (recorder.uri ?? statusUri ?? '').trim() || null;

        if (typeof mod.setAudioModeAsync === 'function') {
          await mod.setAudioModeAsync({
            allowsRecording: false,
            shouldPlayInBackground: false,
          }).catch(() => undefined);
        }

        recorder.remove?.();
        resetTrackers();

        if (!uri) {
          return { ok: false, reason: 'empty' };
        }

        const sizeBytes = await probeSize(uri);
        if (sizeBytes <= 0) {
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
        recorder.remove?.();
        resetTrackers();
        return { ok: false, reason: 'error' };
      }
    },

    async getStatus() {
      const mod = await resolveModule();
      if (!mod) {
        return { state: 'unavailable', durationMs: 0, canPause: false, backgroundEnabled: false };
      }
      return {
        state: currentState,
        durationMs: currentState === 'idle' ? 0 : currentDurationMs(),
        canPause: currentState !== 'idle',
        backgroundEnabled,
      };
    },

    async deleteLocalFile(uri) {
      const mod = await resolveModule();
      if (!mod || typeof mod.deleteLocalAudioFileAsync !== 'function') return;
      await mod.deleteLocalAudioFileAsync(uri).catch(() => undefined);
    },

    async dispose() {
      const recorder = activeRecorder;
      const mod = cachedModule;
      resetTrackers();
      if (recorder) {
        try {
          if (typeof recorder.setActiveForLockScreen === 'function') {
            recorder.setActiveForLockScreen(false);
          }
          await recorder.stop().catch(() => undefined);
          recorder.remove?.();
        } catch {
          // Best-effort cleanup on sign-out / unmount.
        }
      }
      if (mod && typeof mod.setAudioModeAsync === 'function') {
        await mod.setAudioModeAsync({
          allowsRecording: false,
          shouldPlayInBackground: false,
        }).catch(() => undefined);
      }
    },
  };
}

export const deviceAudioRecorder: AudioRecorderPort = createAudioRecorderPort();
