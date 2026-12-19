// SPDX-License-Identifier: AGPL-3.0-only
// Behavioral unit tests for apps/desktop/src/capture/ui/pcm-worklet.ts (#10405):
// 1. Mono downmix, uneven stereo channel lengths, extra surround channel zeroing, and [-1, 1] clamping.
// 2. Crash-proof onmessage payload validation (null/malformed/fake/SharedArrayBuffer/zero-byte/detached) preserving tailBytes.
// 3. OOM-safe bounded windowing (<= MAX_QUEUED_BYTES) on oversized chunks with exact 0..3 tailBytes carry-over.
// 4. { type: 'stop' } lifecycle termination and O(1) headIndex queue cursor with amortized compaction (0 Array.prototype.shift calls).
// 5. Defensive registerPcmWorklet() guards (missing globals, NotSupportedError swallow, non-NotSupported rethrow, repeated registration).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MAX_QUEUED_SAMPLES, PCM_WORKLET_NAME, registerPcmWorklet } from '../src/capture/ui/pcm-worklet.ts';

const MAX_QUEUED_BYTES = MAX_QUEUED_SAMPLES * 2;

interface FakeWorkletInstance {
  port: { onmessage: ((ev: unknown) => void) | null };
  process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean;
}

function createWorkletProcessor(): { proc: FakeWorkletInstance; restore: () => void } {
  const g = globalThis as Record<string, unknown>;
  const prevProc = g.AudioWorkletProcessor;
  const prevReg = g.registerProcessor;

  class FakeAudioWorkletProcessor {
    port: { onmessage: ((ev: unknown) => void) | null } = { onmessage: null };
  }

  const registration: { ctor: (new () => FakeWorkletInstance) | null } = { ctor: null };
  g.AudioWorkletProcessor = FakeAudioWorkletProcessor;
  g.registerProcessor = (name: string, ctor: new () => FakeWorkletInstance) => {
    if (name === PCM_WORKLET_NAME) registration.ctor = ctor;
  };

  registerPcmWorklet();
  const RegisteredCtor = registration.ctor;
  if (!RegisteredCtor) {
    g.AudioWorkletProcessor = prevProc;
    g.registerProcessor = prevReg;
    throw new Error('registerPcmWorklet() did not register processor');
  }
  const proc = new RegisteredCtor();

  return {
    proc,
    restore: () => {
      g.AudioWorkletProcessor = prevProc;
      g.registerProcessor = prevReg;
    },
  };
}

function makeStereoFrames(pairs: ReadonlyArray<readonly [number, number]>): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(pairs.length * 4);
  const dv = new DataView(bytes.buffer);
  for (let i = 0; i < pairs.length; i++) {
    const pair = pairs[i];
    if (!pair) continue;
    dv.setInt16(i * 4, pair[0], true);
    dv.setInt16(i * 4 + 2, pair[1], true);
  }
  return bytes;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('pcm-worklet.ts mono downmix, uneven stereo, surround zeroing, and clamping (#10405)', () => {
  it('downmixes stereo L/R via (l + r) * 0.5 when output has only 1 channel (mono)', () => {
    const { proc, restore } = createWorkletProcessor();
    try {
      const pcm = makeStereoFrames([
        [0, 16384], // right-only signal: (0 + 0.5) * 0.5 = 0.25
        [16384, 16384], // equal: (0.5 + 0.5) * 0.5 = 0.5
        [16384, -16384], // cancellation: (0.5 - 0.5) * 0.5 = 0
        [-32768, -32768], // full-scale negative: (-1 + -1) * 0.5 = -1
      ]);
      proc.port.onmessage?.({ data: pcm.buffer });

      const mono = new Float32Array(5).fill(0.99);
      const keepAlive = proc.process([], [[mono]]);
      expect(keepAlive).toBe(true);
      expect(mono[0]).toBeCloseTo(0.25, 5);
      expect(mono[1]).toBeCloseTo(0.5, 5);
      expect(Object.is(mono[2], 0)).toBe(true);
      expect(mono[3]).toBeCloseTo(-1, 5);
      expect(Object.is(mono[4], 0)).toBe(true);
    } finally {
      restore();
    }
  });

  it('guards uneven stereo lengths and zeroes extra channels ch >= 2 on 4ch and 6ch surround outputs', () => {
    const { proc, restore } = createWorkletProcessor();
    try {
      const pcm = makeStereoFrames([
        [16384, -16384],
        [8192, -8192],
        [4096, -4096],
        [2048, -2048],
      ]);
      proc.port.onmessage?.({ data: pcm.buffer });

      // Case 1: right shorter than left (4 frames vs 2 frames), plus 4ch surround extra channels.
      const leftLong = new Float32Array(4).fill(0.5);
      const rightShort = new Float32Array(2).fill(0.5);
      const ch2 = new Float32Array(4).fill(0.75);
      const ch3 = new Float32Array(4).fill(-0.75);
      expect(proc.process([], [[leftLong, rightShort, ch2, ch3]])).toBe(true);

      expect(leftLong[0]).toBeCloseTo(0.5, 5);
      expect(leftLong[1]).toBeCloseTo(0.25, 5);
      expect(leftLong[2]).toBeCloseTo(0.125, 5);
      expect(leftLong[3]).toBeCloseTo(0.0625, 5);
      expect(rightShort[0]).toBeCloseTo(-0.5, 5);
      expect(rightShort[1]).toBeCloseTo(-0.25, 5);
      expect(Array.from(ch2)).toEqual([0, 0, 0, 0]);
      expect(Array.from(ch3)).toEqual([0, 0, 0, 0]);

      // Case 2: right longer than left (2 frames vs 4 frames) and 6ch surround: trailing right and ch2..ch5 zeroed.
      const pcm2 = makeStereoFrames([
        [32767, -32768],
        [-32768, 32767],
      ]);
      proc.port.onmessage?.({ data: pcm2.buffer });

      const leftShort = new Float32Array(2);
      const rightLong = new Float32Array(4).fill(0.8);
      const surround = [
        new Float32Array(2).fill(0.5),
        new Float32Array(2).fill(-0.5),
        new Float32Array(2).fill(0.25),
        new Float32Array(2).fill(-0.25),
      ];
      expect(proc.process([], [[leftShort, rightLong, ...surround]])).toBe(true);

      expect(leftShort[0]).toBeGreaterThanOrEqual(-1);
      expect(leftShort[0]).toBeLessThanOrEqual(1);
      expect(leftShort[0]).toBeCloseTo(32767 / 32768, 5);
      expect(rightLong[0]).toBe(-1);
      expect(leftShort[1]).toBe(-1);
      expect(rightLong[1]).toBeCloseTo(32767 / 32768, 5);
      expect(rightLong[2]).toBe(0);
      expect(rightLong[3]).toBe(0);
      for (const extra of surround) {
        expect(Array.from(extra)).toEqual([0, 0]);
      }
    } finally {
      restore();
    }
  });
});

describe('pcm-worklet.ts crash-proof onmessage payload validation (#10405)', () => {
  it('ignores null, malformed, fake byteLength, SharedArrayBuffer, zero-byte, and detached buffers without throwing or corrupting tailBytes', () => {
    const { proc, restore } = createWorkletProcessor();
    try {
      const frame = makeStereoFrames([[16384, -8192]]);
      // Prime tailBytes with first 2 bytes of the stereo frame.
      proc.port.onmessage?.({ data: frame.slice(0, 2).buffer });

      // Prepare detached ArrayBuffer and a TypedArray view backed by a detached buffer.
      const toDetach1 = new ArrayBuffer(8);
      structuredClone(toDetach1, { transfer: [toDetach1] });

      const toDetach2 = new ArrayBuffer(8);
      const detachedView = new Uint8Array(toDetach2, 0, 8);
      structuredClone(toDetach2, { transfer: [toDetach2] });

      const sharedBuf = new SharedArrayBuffer(8);
      const sharedView = new Uint8Array(sharedBuf);

      const throwingDataEvent = Object.defineProperty({}, 'data', {
        get() {
          throw new Error('DATA_GETTER_BOOM');
        },
      });
      const throwingTypeMsg = Object.defineProperty({}, 'type', {
        get() {
          throw new Error('TYPE_GETTER_BOOM');
        },
      });

      const invalidEvents: unknown[] = [
        null,
        undefined,
        42,
        'not-an-event',
        throwingDataEvent,
        { data: null },
        { data: undefined },
        { data: 123 },
        { data: 'pcm' },
        { data: {} },
        { data: { type: 'unknown' } },
        { data: throwingTypeMsg },
        { data: { byteLength: 16 } },
        { data: { byteLength: 8, length: 8 } },
        { data: { buffer: new ArrayBuffer(8), byteOffset: 0, byteLength: 8 } },
        { data: sharedBuf },
        { data: sharedView },
        { data: new ArrayBuffer(0) },
        { data: new Uint8Array(0) },
        { data: toDetach1 },
        { data: detachedView },
      ];

      for (const ev of invalidEvents) {
        expect(() => proc.port.onmessage?.(ev)).not.toThrow();
      }

      // Queue must still be empty because no valid frame completed yet.
      const preL = new Float32Array(1);
      const preR = new Float32Array(1);
      proc.process([], [[preL, preR]]);
      expect(preL[0]).toBe(0);
      expect(preR[0]).toBe(0);

      // Sending the remaining 2 bytes must combine cleanly with the untouched 2-byte tail.
      proc.port.onmessage?.({ data: frame.slice(2, 4).buffer });
      const outL = new Float32Array(1);
      const outR = new Float32Array(1);
      proc.process([], [[outL, outR]]);
      expect(outL[0]).toBeCloseTo(0.5, 5);
      expect(outR[0]).toBeCloseTo(-0.25, 5);
    } finally {
      restore();
    }
  });

  it('accepts valid Int16Array and DataView views backed by ArrayBuffer', () => {
    const { proc, restore } = createWorkletProcessor();
    try {
      const bytes = makeStereoFrames([
        [16384, -16384],
        [8192, -8192],
      ]);
      const int16View = new Int16Array(bytes.buffer, 0, 2);
      const dataView = new DataView(bytes.buffer, 4, 4);

      proc.port.onmessage?.({ data: int16View });
      proc.port.onmessage?.({ data: dataView });

      const outL = new Float32Array(2);
      const outR = new Float32Array(2);
      proc.process([], [[outL, outR]]);
      expect(outL[0]).toBeCloseTo(0.5, 5);
      expect(outR[0]).toBeCloseTo(-0.5, 5);
      expect(outL[1]).toBeCloseTo(0.25, 5);
      expect(outR[1]).toBeCloseTo(-0.25, 5);
    } finally {
      restore();
    }
  });
});

describe('pcm-worklet.ts OOM-safe bounded windowing for oversized chunks (#10405)', () => {
  it('caps temporary Uint8Array allocation at <= MAX_QUEUED_BYTES for multi-MB chunks with non-zero tailBytes while preserving exact 0..3 trailing bytes', () => {
    const { proc, restore } = createWorkletProcessor();
    const OrigUint8Array = globalThis.Uint8Array;
    try {
      // Build a 1.2 MB logical stream: 300,000 stereo frames (1,200,000 bytes) + 1 trailing frame (4 bytes) = 1,200,004 bytes.
      // Send byte 0 first (tailLen = 1), then send bytes [1 .. 1_200_002] (oversized chunk with remBytes = 2 trailing bytes),
      // then send bytes [1_200_002 .. 1_200_004] (2 bytes) to verify the 2-byte tail completes the final frame cleanly.
      const totalFrames = 300_001;
      const totalStreamBytes = totalFrames * 4; // 1,200,004 bytes (> 3 * MAX_QUEUED_BYTES)
      const stream = new OrigUint8Array(totalStreamBytes);
      const dv = new DataView(stream.buffer);
      const keptFrames = MAX_QUEUED_SAMPLES / 2; // 96,000 frames
      const firstKeptFrame = 300_000 - keptFrames; // frame 204,000

      // Fill older frames with sentinel 1024/-1024, kept window first/last with distinct values, and final trailing frame with 24576/-24576.
      for (let f = 0; f < firstKeptFrame; f++) {
        dv.setInt16(f * 4, 1024, true);
        dv.setInt16(f * 4 + 2, -1024, true);
      }
      for (let f = firstKeptFrame; f < 300_000; f++) {
        const val = f === firstKeptFrame ? 8192 : f === 299_999 ? 16384 : 4096;
        dv.setInt16(f * 4, val, true);
        dv.setInt16(f * 4 + 2, -val, true);
      }
      dv.setInt16(300_000 * 4, 24576, true);
      dv.setInt16(300_000 * 4 + 2, -24576, true);

      // Seed 1-byte tail.
      proc.port.onmessage?.({ data: stream.slice(0, 1).buffer });

      // Oversized chunk: bytes [1 .. 1_200_002) -> incomingLen = 1,200,001; totalBytes = 1,200,002; alignedBytes = 1,200,000; remBytes = 2.
      const oversizedChunk = stream.slice(1, 300_000 * 4 + 2).buffer;

      let maxUint8Alloc = 0;
      const TrackedUint8Array = new Proxy(OrigUint8Array, {
        construct(target, argArray) {
          if (typeof argArray[0] === 'number') {
            maxUint8Alloc = Math.max(maxUint8Alloc, argArray[0]);
          }
          return Reflect.construct(target, argArray, target) as Uint8Array;
        },
      });
      globalThis.Uint8Array = TrackedUint8Array;
      try {
        proc.port.onmessage?.({ data: oversizedChunk });
      } finally {
        globalThis.Uint8Array = OrigUint8Array;
      }

      // Peak allocation MUST be bounded to <= MAX_QUEUED_BYTES (384,000), never alignedBytes (1,200,000).
      expect(maxUint8Alloc).toBeGreaterThan(0);
      expect(maxUint8Alloc).toBeLessThanOrEqual(MAX_QUEUED_BYTES);

      // Drain the kept 96,000 frames + 1 extra silence check.
      const outL = new Float32Array(keptFrames + 1);
      const outR = new Float32Array(keptFrames + 1);
      proc.process([], [[outL, outR]]);
      expect(outL[0]).toBeCloseTo(8192 / 32768, 5);
      expect(outR[0]).toBeCloseTo(-8192 / 32768, 5);
      expect(outL[1]).toBeCloseTo(4096 / 32768, 5);
      expect(outR[1]).toBeCloseTo(-4096 / 32768, 5);
      expect(outL[keptFrames - 1]).toBeCloseTo(16384 / 32768, 5);
      expect(outR[keptFrames - 1]).toBeCloseTo(-16384 / 32768, 5);
      expect(outL[keptFrames]).toBe(0);
      expect(outR[keptFrames]).toBe(0);

      // Feed the remaining 2 bytes of frame 300,000 to verify the 2-byte tail was preserved intact.
      proc.port.onmessage?.({ data: stream.slice(300_000 * 4 + 2).buffer });
      const tailL = new Float32Array(1);
      const tailR = new Float32Array(1);
      proc.process([], [[tailL, tailR]]);
      expect(tailL[0]).toBeCloseTo(24576 / 32768, 5);
      expect(tailR[0]).toBeCloseTo(-24576 / 32768, 5);
    } finally {
      globalThis.Uint8Array = OrigUint8Array;
      restore();
    }
  });

  it('uses zero-copy Int16Array path (0 byte temporary Uint8Array alloc) for even-aligned oversized chunk with empty tail', () => {
    const { proc, restore } = createWorkletProcessor();
    const OrigUint8Array = globalThis.Uint8Array;
    try {
      // 150,000 frames (600,000 bytes > MAX_QUEUED_BYTES) + 3 trailing bytes.
      const oversized = new OrigUint8Array(600_003);
      const dv = new DataView(oversized.buffer);
      const keptFrames = MAX_QUEUED_SAMPLES / 2;
      const firstKeptFrame = 150_000 - keptFrames;
      dv.setInt16(firstKeptFrame * 4, 12288, true);
      dv.setInt16(firstKeptFrame * 4 + 2, -12288, true);
      // Write first 3 bytes of trailing frame (L = 16384 = 0x4000, R = -16384 = 0xC000 -> bytes [0x00, 0x40, 0x00, 0xC0]).
      oversized[600_000] = 0x00;
      oversized[600_001] = 0x40;
      oversized[600_002] = 0x00;

      let maxUint8Alloc = 0;
      globalThis.Uint8Array = new Proxy(OrigUint8Array, {
        construct(target, argArray) {
          if (typeof argArray[0] === 'number') {
            maxUint8Alloc = Math.max(maxUint8Alloc, argArray[0]);
          }
          return Reflect.construct(target, argArray, target) as Uint8Array;
        },
      });
      try {
        proc.port.onmessage?.({ data: oversized.buffer });
      } finally {
        globalThis.Uint8Array = OrigUint8Array;
      }

      expect(maxUint8Alloc).toBe(0);

      const outL = new Float32Array(keptFrames);
      const outR = new Float32Array(keptFrames);
      proc.process([], [[outL, outR]]);
      expect(outL[0]).toBeCloseTo(12288 / 32768, 5);
      expect(outR[0]).toBeCloseTo(-12288 / 32768, 5);

      // Final 1 byte completes the 3-byte tail.
      proc.port.onmessage?.({ data: new OrigUint8Array([0xc0]).buffer });
      const tailL = new Float32Array(1);
      const tailR = new Float32Array(1);
      proc.process([], [[tailL, tailR]]);
      expect(tailL[0]).toBeCloseTo(0.5, 5);
      expect(tailR[0]).toBeCloseTo(-0.5, 5);
    } finally {
      globalThis.Uint8Array = OrigUint8Array;
      restore();
    }
  });
});

describe('pcm-worklet.ts { type: "stop" } lifecycle and O(1) queue cursor (#10405)', () => {
  it('clears queue/tail on { type: "stop" }, zeroes all output channels, returns false from process(), and ignores subsequent messages', () => {
    const { proc, restore } = createWorkletProcessor();
    try {
      // Seed queue + 2-byte tail.
      const seeded = new Uint8Array(6);
      const dv = new DataView(seeded.buffer);
      dv.setInt16(0, 16384, true);
      dv.setInt16(2, -16384, true);
      dv.setInt16(4, 32767, true);
      proc.port.onmessage?.({ data: seeded.buffer });

      proc.port.onmessage?.({ data: { type: 'stop' } });

      const left = new Float32Array(4).fill(0.5);
      const right = new Float32Array(4).fill(-0.5);
      const extra = new Float32Array(4).fill(0.25);
      expect(proc.process([], [[left, right, extra]])).toBe(false);
      expect(Array.from(left)).toEqual([0, 0, 0, 0]);
      expect(Array.from(right)).toEqual([0, 0, 0, 0]);
      expect(Array.from(extra)).toEqual([0, 0, 0, 0]);

      // Subsequent buffers and clear messages must be ignored after stop.
      proc.port.onmessage?.({ data: { type: 'clear' } });
      proc.port.onmessage?.({ data: makeStereoFrames([[16384, -16384]]).buffer });

      const leftAfter = new Float32Array(2).fill(0.9);
      const rightAfter = new Float32Array(2).fill(-0.9);
      expect(proc.process([], [[leftAfter, rightAfter]])).toBe(false);
      expect(Array.from(leftAfter)).toEqual([0, 0]);
      expect(Array.from(rightAfter)).toEqual([0, 0]);
    } finally {
      restore();
    }
  });

  it('consumes and trims queued chunks with O(1) headIndex cursor and amortized compaction without calling Array.prototype.shift', () => {
    const { proc, restore } = createWorkletProcessor();
    try {
      // Pre-build buffers before spying on Array.prototype.shift so only worklet calls are measured.
      const firstBatch: ArrayBuffer[] = [];
      for (let i = 0; i < 200; i++) {
        firstBatch.push(makeStereoFrames([[100 + i, -(100 + i)]]).buffer);
      }
      const secondBatch: ArrayBuffer[] = [];
      for (let i = 0; i < 50; i++) {
        secondBatch.push(makeStereoFrames([[300 + i, -(300 + i)]]).buffer);
      }
      const trimBatch: ArrayBuffer[] = [];
      for (let c = 0; c < 200; c++) {
        const buf = new ArrayBuffer(2000 * 2);
        const view = new Int16Array(buf);
        const sampleVal = 100 + c;
        for (let i = 0; i < 2000; i += 2) {
          view[i] = sampleVal;
          view[i + 1] = -sampleVal;
        }
        trimBatch.push(buf);
      }

      const first100: Array<{ ok: boolean; l: number; r: number }> = [];
      const remL = new Float32Array(151);
      const remR = new Float32Array(151);
      let remOk = false;
      const trimL = new Float32Array(1);
      const trimR = new Float32Array(1);
      let shiftCalls = 0;

      const shiftSpy = vi.spyOn(Array.prototype, 'shift');
      try {
        for (const buf of firstBatch) {
          proc.port.onmessage?.({ data: buf });
        }
        for (let i = 0; i < 100; i++) {
          const l = new Float32Array(1);
          const r = new Float32Array(1);
          const ok = proc.process([], [[l, r]]);
          first100.push({ ok, l: l[0] ?? 0, r: r[0] ?? 0 });
        }
        for (const buf of secondBatch) {
          proc.port.onmessage?.({ data: buf });
        }
        remOk = proc.process([], [[remL, remR]]);

        // Exercise backlog trimming + compaction across 200 chunks exceeding MAX_QUEUED_SAMPLES (200 * 2000 = 400,000 > 192,000).
        for (const buf of trimBatch) {
          proc.port.onmessage?.({ data: buf });
        }
        proc.process([], [[trimL, trimR]]);
        shiftCalls = shiftSpy.mock.calls.length;
      } finally {
        shiftSpy.mockRestore();
      }

      expect(shiftCalls).toBe(0);
      for (let i = 0; i < 100; i++) {
        const item = first100[i];
        expect(item?.ok).toBe(true);
        expect(item?.l).toBeCloseTo((100 + i) / 32768, 5);
        expect(item?.r).toBeCloseTo(-(100 + i) / 32768, 5);
      }
      expect(remOk).toBe(true);
      expect(remL[0]).toBeCloseTo(200 / 32768, 5);
      expect(remR[0]).toBeCloseTo(-200 / 32768, 5);
      expect(remL[99]).toBeCloseTo(299 / 32768, 5);
      expect(remR[99]).toBeCloseTo(-299 / 32768, 5);
      expect(remL[100]).toBeCloseTo(300 / 32768, 5);
      expect(remR[100]).toBeCloseTo(-300 / 32768, 5);
      expect(remL[149]).toBeCloseTo(349 / 32768, 5);
      expect(remR[149]).toBeCloseTo(-349 / 32768, 5);
      expect(remL[150]).toBe(0);
      expect(remR[150]).toBe(0);

      // 400,000 - 192,000 = 208,000 samples trimmed = exactly 104 chunks trimmed (crosses compaction threshold); oldest surviving chunk is c = 104 (val 204).
      expect(trimL[0]).toBeCloseTo(204 / 32768, 5);
      expect(trimR[0]).toBeCloseTo(-204 / 32768, 5);
    } finally {
      restore();
    }
  });
});

describe('pcm-worklet.ts defensive registerPcmWorklet() guards (#10405)', () => {
  it('returns safely when registerProcessor or AudioWorkletProcessor is missing', () => {
    const g = globalThis as Record<string, unknown>;
    const prevProc = g.AudioWorkletProcessor;
    const prevReg = g.registerProcessor;
    try {
      // Missing both.
      g.AudioWorkletProcessor = undefined;
      g.registerProcessor = undefined;
      expect(() => registerPcmWorklet()).not.toThrow();

      // Missing AudioWorkletProcessor only: registerProcessor must not be invoked.
      const regSpy = vi.fn();
      g.AudioWorkletProcessor = undefined;
      g.registerProcessor = regSpy;
      expect(() => registerPcmWorklet()).not.toThrow();
      expect(regSpy).not.toHaveBeenCalled();

      // Missing registerProcessor only.
      g.AudioWorkletProcessor = class {};
      g.registerProcessor = undefined;
      expect(() => registerPcmWorklet()).not.toThrow();
    } finally {
      g.AudioWorkletProcessor = prevProc;
      g.registerProcessor = prevReg;
    }
  });

  it('catches NotSupportedError on duplicate registration, rethrows other errors, and allows repeated registrations across tests', () => {
    const g = globalThis as Record<string, unknown>;
    const prevProc = g.AudioWorkletProcessor;
    const prevReg = g.registerProcessor;
    try {
      class FakeProcessor {
        port: { onmessage: ((ev: unknown) => void) | null } = { onmessage: null };
      }
      g.AudioWorkletProcessor = FakeProcessor;

      // Duplicate registration throwing DOMException NotSupportedError is swallowed cleanly.
      g.registerProcessor = () => {
        throw new DOMException('Already registered', 'NotSupportedError');
      };
      expect(() => registerPcmWorklet()).not.toThrow();

      // Plain object NotSupportedError is also swallowed cleanly.
      g.registerProcessor = () => {
        throw { name: 'NotSupportedError', message: 'duplicate' };
      };
      expect(() => registerPcmWorklet()).not.toThrow();

      // Non-NotSupportedError is rethrown.
      g.registerProcessor = () => {
        throw new Error('UNEXPECTED_WORKLET_REGISTER_ERROR');
      };
      expect(() => registerPcmWorklet()).toThrow('UNEXPECTED_WORKLET_REGISTER_ERROR');

      // Subsequent fresh mock registrations still succeed (no sticky module-level flag).
      const firstMock = vi.fn();
      g.registerProcessor = firstMock;
      registerPcmWorklet();
      expect(firstMock).toHaveBeenCalledTimes(1);
      expect(firstMock).toHaveBeenCalledWith(PCM_WORKLET_NAME, expect.any(Function));

      const secondMock = vi.fn();
      g.registerProcessor = secondMock;
      registerPcmWorklet();
      expect(secondMock).toHaveBeenCalledTimes(1);
      expect(secondMock).toHaveBeenCalledWith(PCM_WORKLET_NAME, expect.any(Function));
    } finally {
      g.AudioWorkletProcessor = prevProc;
      g.registerProcessor = prevReg;
    }
  });
});
