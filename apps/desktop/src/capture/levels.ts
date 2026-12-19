// SPDX-License-Identifier: AGPL-3.0-only
// Audio level calculation & silent-track detection for loopback and microphone tracks (ADR-0055 sections 4 and 6).
// Samples RMS over windows (default 500 ms) so a dead/silent loopback or mic track notifies the recorder within 3 to 5 seconds.

const DEFAULT_SILENCE_THRESHOLD = 1e-4;
const DEFAULT_TICKS_BEFORE_ALERT = 7;

export interface SilenceMonitorOptions {
  // Minimum RMS above which a frame counts as active audio.
  silenceThreshold?: number;
  // Number of silent ticks before reporting a silent track (e.g., 7 ticks * 500 ms = 3.5 s).
  ticksBeforeAlert?: number;
  checkLoopback: boolean;
  checkMic: boolean;
}

export type SilentAlertKind = 'silent-loopback' | 'silent-mic';
type TrackAudioActivity = 'active' | 'silent';

export interface SilenceSnapshot {
  loopbackSilent: boolean;
  micSilent: boolean;
  loopbackActivity: TrackAudioActivity;
  micActivity: TrackAudioActivity;
  loopbackRms: number;
  micRms: number;
  newlyTriggered: SilentAlertKind[];
  newlyRecovered: SilentAlertKind[];
}

function sanitizeRms(value: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.min(1, value) : 0;
}

function normalizeThreshold(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value >= 1) {
    return DEFAULT_SILENCE_THRESHOLD;
  }
  return value === 0 ? 0 : value;
}

function normalizeTicks(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return DEFAULT_TICKS_BEFORE_ALERT;
  }
  return Math.min(Number.MAX_SAFE_INTEGER, Math.max(1, Math.floor(value)));
}

function isUint8Array(value: unknown): value is Uint8Array {
  return ArrayBuffer.isView(value) && Object.prototype.toString.call(value) === '[object Uint8Array]';
}

function isFloat32Array(value: unknown): value is Float32Array {
  return ArrayBuffer.isView(value) && Object.prototype.toString.call(value) === '[object Float32Array]';
}

export function rmsInt16Interleaved(pcm: Uint8Array): number {
  if (!isUint8Array(pcm)) return 0;
  const sampleCount = Math.floor(pcm.byteLength / 2);
  if (sampleCount === 0) return 0;
  const view = new DataView(pcm.buffer, pcm.byteOffset, sampleCount * 2);
  let sumSq = 0;
  for (let i = 0; i < sampleCount; i++) {
    const norm = view.getInt16(i * 2, true) / 32768;
    sumSq += norm * norm;
  }
  return sanitizeRms(Math.sqrt(sumSq / sampleCount));
}

export function rmsFloat32(samples: Float32Array): number {
  if (!isFloat32Array(samples) || samples.length === 0) return 0;
  let sumSq = 0;
  let validCount = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i];
    if (v === undefined || !Number.isFinite(v)) continue;
    const clamped = Math.max(-1, Math.min(1, v));
    sumSq += clamped * clamped;
    validCount += 1;
  }
  if (validCount === 0) return 0;
  return sanitizeRms(Math.sqrt(sumSq / validCount));
}

export function createSilenceMonitor(options: SilenceMonitorOptions) {
  const threshold = normalizeThreshold(options.silenceThreshold);
  const ticksBeforeAlert = normalizeTicks(options.ticksBeforeAlert);
  const checkLoopback = options.checkLoopback === true;
  const checkMic = options.checkMic === true;
  let loopbackSilentTicks = 0;
  let micSilentTicks = 0;
  let loopbackAlerted = false;
  let micAlerted = false;
  let paused = false;

  const resetCounts = (): void => {
    loopbackSilentTicks = 0;
    micSilentTicks = 0;
    loopbackAlerted = false;
    micAlerted = false;
  };

  return {
    recordTick(loopbackRms: number, micRms: number): SilenceSnapshot {
      const safeLoopbackRms = sanitizeRms(loopbackRms);
      const safeMicRms = sanitizeRms(micRms);
      if (paused) {
        return {
          loopbackSilent: false,
          micSilent: false,
          loopbackActivity: 'active',
          micActivity: 'active',
          loopbackRms: safeLoopbackRms,
          micRms: safeMicRms,
          newlyTriggered: [],
          newlyRecovered: [],
        };
      }
      const newlyTriggered: SilentAlertKind[] = [];
      const newlyRecovered: SilentAlertKind[] = [];
      if (checkLoopback) {
        if (!(safeLoopbackRms > threshold)) {
          if (loopbackSilentTicks < ticksBeforeAlert) {
            loopbackSilentTicks += 1;
          }
          if (!loopbackAlerted && loopbackSilentTicks >= ticksBeforeAlert) {
            loopbackAlerted = true;
            newlyTriggered.push('silent-loopback');
          }
        } else {
          if (loopbackAlerted) {
            newlyRecovered.push('silent-loopback');
          }
          loopbackSilentTicks = 0;
          loopbackAlerted = false;
        }
      }
      if (checkMic) {
        if (!(safeMicRms > threshold)) {
          if (micSilentTicks < ticksBeforeAlert) {
            micSilentTicks += 1;
          }
          if (!micAlerted && micSilentTicks >= ticksBeforeAlert) {
            micAlerted = true;
            newlyTriggered.push('silent-mic');
          }
        } else {
          if (micAlerted) {
            newlyRecovered.push('silent-mic');
          }
          micSilentTicks = 0;
          micAlerted = false;
        }
      }
      return {
        loopbackSilent: loopbackAlerted,
        micSilent: micAlerted,
        loopbackActivity: loopbackAlerted ? 'silent' : 'active',
        micActivity: micAlerted ? 'silent' : 'active',
        loopbackRms: safeLoopbackRms,
        micRms: safeMicRms,
        newlyTriggered,
        newlyRecovered,
      };
    },
    setPaused(nextPaused: boolean): void {
      const normalizedPaused = nextPaused === true;
      if (paused === normalizedPaused) return;
      paused = normalizedPaused;
      resetCounts();
    },
    isPaused(): boolean {
      return paused;
    },
    reset(): void {
      resetCounts();
    },
  };
}
