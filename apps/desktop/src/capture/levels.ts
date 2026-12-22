// SPDX-License-Identifier: AGPL-3.0-only
// Audio level calculation & silent-track detection for loopback and microphone tracks (ADR-0055 sections 4 and 6).
// Samples RMS over windows (default 500 ms) so a dead/silent loopback or mic track notifies the recorder within 3 to 5 seconds.

const DEFAULT_SILENCE_THRESHOLD = 1e-4;
const DEFAULT_TICKS_BEFORE_ALERT = 7;

// Realistic upper bounds to prevent unbounded PCM scanning or runaway silence thresholds.
export const MAX_TICKS_BEFORE_ALERT = 600;
export const MAX_RMS_SAMPLES = 262_144;

type PropertyReadResult = { readonly ok: true; readonly value: unknown } | { readonly ok: false };

function isOptionsRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  try {
    return !Array.isArray(value);
  } catch {
    return false;
  }
}

function readOwnPropertySafe(obj: Record<string, unknown>, key: string): PropertyReadResult {
  try {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) {
      return { ok: true, value: undefined };
    }
    return { ok: true, value: obj[key] };
  } catch {
    return { ok: false };
  }
}

const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype) as object | null;
const typedArrayBufferGetter = typedArrayPrototype
  ? Object.getOwnPropertyDescriptor(typedArrayPrototype, 'buffer')?.get
  : undefined;
const typedArrayByteOffsetGetter = typedArrayPrototype
  ? Object.getOwnPropertyDescriptor(typedArrayPrototype, 'byteOffset')?.get
  : undefined;
const typedArrayByteLengthGetter = typedArrayPrototype
  ? Object.getOwnPropertyDescriptor(typedArrayPrototype, 'byteLength')?.get
  : undefined;
const typedArrayLengthGetter = typedArrayPrototype
  ? Object.getOwnPropertyDescriptor(typedArrayPrototype, 'length')?.get
  : undefined;
const typedArrayToStringTagGetter = typedArrayPrototype
  ? Object.getOwnPropertyDescriptor(typedArrayPrototype, Symbol.toStringTag)?.get
  : undefined;
const arrayBufferDetachedGetter = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'detached')?.get;
const arrayBufferByteLengthGetter = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')?.get;
const sharedArrayBufferByteLengthGetter =
  typeof SharedArrayBuffer !== 'undefined'
    ? Object.getOwnPropertyDescriptor(SharedArrayBuffer.prototype, 'byteLength')?.get
    : undefined;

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
  return Math.min(MAX_TICKS_BEFORE_ALERT, Math.max(1, Math.floor(value)));
}

function isUint8Array(value: unknown): value is Uint8Array {
  try {
    if (!ArrayBuffer.isView(value)) return false;
    if (Object.prototype.toString.call(value) !== '[object Uint8Array]') return false;
    if (typedArrayToStringTagGetter && typedArrayToStringTagGetter.call(value) !== 'Uint8Array') {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function isFloat32Array(value: unknown): value is Float32Array {
  try {
    if (!ArrayBuffer.isView(value)) return false;
    if (Object.prototype.toString.call(value) !== '[object Float32Array]') return false;
    if (typedArrayToStringTagGetter && typedArrayToStringTagGetter.call(value) !== 'Float32Array') {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function isArrayBufferDetached(buffer: unknown): boolean {
  if (buffer === null || typeof buffer !== 'object') return true;
  try {
    if ((buffer as { detached?: boolean }).detached === true) return true;
    if (arrayBufferDetachedGetter && buffer instanceof ArrayBuffer) {
      return Boolean(arrayBufferDetachedGetter.call(buffer));
    }
    return false;
  } catch {
    return true;
  }
}

function getBackingBufferByteLength(buffer: ArrayBufferLike): number | null {
  try {
    if (arrayBufferByteLengthGetter && buffer instanceof ArrayBuffer) {
      const len = arrayBufferByteLengthGetter.call(buffer);
      return typeof len === 'number' && Number.isInteger(len) && len >= 0 ? len : null;
    }
    if (
      sharedArrayBufferByteLengthGetter &&
      typeof SharedArrayBuffer !== 'undefined' &&
      buffer instanceof SharedArrayBuffer
    ) {
      const len = sharedArrayBufferByteLengthGetter.call(buffer);
      return typeof len === 'number' && Number.isInteger(len) && len >= 0 ? len : null;
    }
    const len = (buffer as { byteLength?: unknown }).byteLength;
    return typeof len === 'number' && Number.isInteger(len) && len >= 0 ? len : null;
  } catch {
    return null;
  }
}

export function rmsInt16Interleaved(pcm: Uint8Array): number {
  if (!isUint8Array(pcm)) return 0;
  try {
    const buffer = pcm.buffer;
    if (isArrayBufferDetached(buffer)) return 0;
    const intrinsicBuffer = typedArrayBufferGetter ? (typedArrayBufferGetter.call(pcm) as ArrayBufferLike) : buffer;
    if (intrinsicBuffer !== buffer || isArrayBufferDetached(intrinsicBuffer)) return 0;

    const byteOffset = pcm.byteOffset;
    const byteLength = pcm.byteLength;
    const intrinsicOffset = typedArrayByteOffsetGetter ? (typedArrayByteOffsetGetter.call(pcm) as number) : byteOffset;
    const intrinsicByteLength = typedArrayByteLengthGetter
      ? (typedArrayByteLengthGetter.call(pcm) as number)
      : byteLength;

    if (
      !Number.isInteger(byteOffset) ||
      !Number.isInteger(byteLength) ||
      byteOffset < 0 ||
      byteLength < 2 ||
      byteOffset !== intrinsicOffset ||
      byteLength !== intrinsicByteLength
    ) {
      return 0;
    }

    const bufferByteLength = getBackingBufferByteLength(buffer);
    if (bufferByteLength === null || byteOffset + byteLength > bufferByteLength) {
      return 0;
    }

    const sampleCount = Math.min(Math.floor(byteLength / 2), MAX_RMS_SAMPLES);
    if (sampleCount === 0) return 0;

    const view = new DataView(buffer, byteOffset, sampleCount * 2);
    let sumSq = 0;
    for (let i = 0; i < sampleCount; i += 1) {
      const norm = view.getInt16(i * 2, true) / 32768;
      sumSq += norm * norm;
    }
    return sanitizeRms(Math.sqrt(sumSq / sampleCount));
  } catch {
    return 0;
  }
}

export function rmsFloat32(samples: Float32Array): number {
  if (!isFloat32Array(samples)) return 0;
  try {
    const buffer = samples.buffer;
    if (isArrayBufferDetached(buffer)) return 0;
    const intrinsicBuffer = typedArrayBufferGetter
      ? (typedArrayBufferGetter.call(samples) as ArrayBufferLike)
      : buffer;
    if (intrinsicBuffer !== buffer || isArrayBufferDetached(intrinsicBuffer)) return 0;

    const length = samples.length;
    const byteOffset = samples.byteOffset;
    const byteLength = samples.byteLength;
    const intrinsicLength = typedArrayLengthGetter ? (typedArrayLengthGetter.call(samples) as number) : length;
    const intrinsicOffset = typedArrayByteOffsetGetter
      ? (typedArrayByteOffsetGetter.call(samples) as number)
      : byteOffset;
    const intrinsicByteLength = typedArrayByteLengthGetter
      ? (typedArrayByteLengthGetter.call(samples) as number)
      : byteLength;

    if (
      !Number.isInteger(length) ||
      !Number.isInteger(byteOffset) ||
      !Number.isInteger(byteLength) ||
      length <= 0 ||
      byteOffset < 0 ||
      byteLength < 4 ||
      length !== intrinsicLength ||
      byteOffset !== intrinsicOffset ||
      byteLength !== intrinsicByteLength ||
      length * 4 !== byteLength
    ) {
      return 0;
    }

    const bufferByteLength = getBackingBufferByteLength(buffer);
    if (bufferByteLength === null || byteOffset + byteLength > bufferByteLength) {
      return 0;
    }

    const scanCount = Math.min(length, MAX_RMS_SAMPLES);
    const view = new Float32Array(buffer, byteOffset, scanCount);
    let sumSq = 0;
    let validCount = 0;
    for (let i = 0; i < scanCount; i += 1) {
      const v = view[i];
      if (v === undefined || !Number.isFinite(v)) continue;
      const clamped = Math.max(-1, Math.min(1, v));
      sumSq += clamped * clamped;
      validCount += 1;
    }
    if (validCount === 0) return 0;
    return sanitizeRms(Math.sqrt(sumSq / validCount));
  } catch {
    return 0;
  }
}

export function createSilenceMonitor(options: SilenceMonitorOptions) {
  const opts = isOptionsRecord(options) ? options : null;
  const readOption = (key: string): unknown => {
    if (!opts) return undefined;
    const read = readOwnPropertySafe(opts, key);
    return read.ok ? read.value : undefined;
  };
  const rawThreshold = readOption('silenceThreshold');
  const rawTicks = readOption('ticksBeforeAlert');
  const threshold = normalizeThreshold(typeof rawThreshold === 'number' ? rawThreshold : undefined);
  const ticksBeforeAlert = normalizeTicks(typeof rawTicks === 'number' ? rawTicks : undefined);
  const checkLoopback = readOption('checkLoopback') === true;
  const checkMic = readOption('checkMic') === true;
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
