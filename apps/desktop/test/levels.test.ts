// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for desktop capture/levels hardening (#10336): RMS NaN/Infinity/spike guards,
// Int16 malformed/odd/subarray handling, silence-monitor option bounds, mutation isolation, and snapshot clamping.
import { describe, expect, it } from 'vitest';
import {
  createSilenceMonitor,
  rmsFloat32,
  rmsInt16Interleaved,
  type SilenceMonitorOptions,
} from '../src/capture/levels.ts';

function makeInt16Pcm(samples: readonly number[]): Uint8Array {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < samples.length; i += 1) {
    view.setInt16(i * 2, samples[i] ?? 0, true);
  }
  return bytes;
}

describe('rmsFloat32 hardening (#10336)', () => {
  it('returns 0 for empty, silent, or malformed non-Float32Array inputs', () => {
    expect(Object.is(rmsFloat32(new Float32Array(0)), 0)).toBe(true);
    expect(Object.is(rmsFloat32(new Float32Array([0, -0, 0])), 0)).toBe(true);
    expect(rmsFloat32(null as unknown as Float32Array)).toBe(0);
    expect(rmsFloat32(undefined as unknown as Float32Array)).toBe(0);
    expect(rmsFloat32({} as unknown as Float32Array)).toBe(0);
    expect(rmsFloat32(Object.create(Float32Array.prototype) as Float32Array)).toBe(0);
    expect(rmsFloat32(new Uint8Array(4) as unknown as Float32Array)).toBe(0);
    const floatBuf = new ArrayBuffer(8);
    const detachedFloat = new Float32Array(floatBuf);
    floatBuf.transfer();
    expect(rmsFloat32(detachedFloat)).toBe(0);
  });

  it('ignores NaN, Infinity, and -Infinity samples and returns 0 for all-non-finite buffers', () => {
    const allNonFinite = new Float32Array([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]);
    expect(Object.is(rmsFloat32(allNonFinite), 0)).toBe(true);

    const mixed = new Float32Array([
      Number.NaN,
      0.5,
      Number.POSITIVE_INFINITY,
      -0.5,
      Number.NEGATIVE_INFINITY,
    ]);
    const rms = rmsFloat32(mixed);
    expect(Number.isFinite(rms)).toBe(true);
    expect(rms).toBeCloseTo(0.5, 6);
  });

  it('clamps finite out-of-range sample spikes to [-1, 1] before squaring', () => {
    expect(rmsFloat32(new Float32Array([2.5, -10, 100]))).toBe(1);
    expect(rmsFloat32(new Float32Array([1, -1]))).toBe(1);

    const mixedSpikes = new Float32Array([Number.NaN, 5, 0, -5, Number.POSITIVE_INFINITY]);
    const rms = rmsFloat32(mixedSpikes);
    expect(Number.isFinite(rms)).toBe(true);
    expect(rms).toBeGreaterThanOrEqual(0);
    expect(rms).toBeLessThanOrEqual(1);
    expect(rms).toBeCloseTo(Math.sqrt(2 / 3), 6);
  });
});

describe('rmsInt16Interleaved hardening (#10336)', () => {
  it('returns 0 for nullish, non-Uint8Array, empty, or 1-byte buffers', () => {
    expect(rmsInt16Interleaved(null as unknown as Uint8Array)).toBe(0);
    expect(rmsInt16Interleaved(undefined as unknown as Uint8Array)).toBe(0);
    expect(rmsInt16Interleaved({} as unknown as Uint8Array)).toBe(0);
    expect(rmsInt16Interleaved(Object.create(Uint8Array.prototype) as Uint8Array)).toBe(0);
    expect(rmsInt16Interleaved(new Float32Array(4) as unknown as Uint8Array)).toBe(0);
    expect(rmsInt16Interleaved(new Uint8Array(0))).toBe(0);
    expect(rmsInt16Interleaved(new Uint8Array([0xff]))).toBe(0);
    const pcmBuf = new ArrayBuffer(8);
    const detachedPcm = new Uint8Array(pcmBuf);
    pcmBuf.transfer();
    expect(rmsInt16Interleaved(detachedPcm)).toBe(0);
  });

  it('computes clamped [0, 1] RMS across full-scale Int16, odd-length buffers, and non-zero byteOffset subarrays', () => {
    const minScale = makeInt16Pcm([-32768, -32768]);
    expect(rmsInt16Interleaved(minScale)).toBe(1);

    const maxScale = makeInt16Pcm([32767, -32767]);
    const maxRms = rmsInt16Interleaved(maxScale);
    expect(maxRms).toBeGreaterThan(0.9999);
    expect(maxRms).toBeLessThanOrEqual(1);

    // Odd-length buffer: 2 valid Int16 samples (16384, -16384) + 1 trailing ignored byte.
    const oddBytes = new Uint8Array(5);
    oddBytes.set(makeInt16Pcm([16384, -16384]), 0);
    oddBytes[4] = 0x7f;
    expect(rmsInt16Interleaved(oddBytes)).toBeCloseTo(0.5, 5);

    // Non-zero byteOffset subarray inside a larger buffer filled with full-scale noise around it.
    const parent = makeInt16Pcm([32767, 16384, -16384, -32768]);
    const slice = parent.subarray(2, 6);
    expect(slice.byteOffset).toBe(2);
    expect(rmsInt16Interleaved(slice)).toBeCloseTo(0.5, 5);

    // Node Buffer (Uint8Array subclass) is accepted cleanly.
    const nodeBuf = Buffer.from(makeInt16Pcm([16384, -16384]));
    expect(rmsInt16Interleaved(nodeBuf)).toBeCloseTo(0.5, 5);
  });
});

describe('createSilenceMonitor option validation & mutation isolation (#10336)', () => {
  it('falls back to default silenceThreshold (1e-4) for NaN, negative, Infinity, or >= 1 values', () => {
    const invalidThresholds = [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      -0.01,
      -1e-9,
      1,
      1.5,
    ];

    for (const silenceThreshold of invalidThresholds) {
      const monitor = createSilenceMonitor({
        silenceThreshold,
        ticksBeforeAlert: 1,
        checkLoopback: true,
        checkMic: false,
      });

      // Below default 1e-4 -> silent and triggers on tick 1.
      const silentSnap = monitor.recordTick(5e-5, 0);
      expect(silentSnap.loopbackSilent).toBe(true);
      expect(silentSnap.newlyTriggered).toEqual(['silent-loopback']);

      // Above default 1e-4 -> active and recovers cleanly.
      const activeSnap = monitor.recordTick(2e-4, 0);
      expect(activeSnap.loopbackSilent).toBe(false);
      expect(activeSnap.newlyRecovered).toEqual(['silent-loopback']);
    }
  });

  it('honors valid silenceThreshold including 0 (exact digital silence)', () => {
    const zeroThresholdMonitor = createSilenceMonitor({
      silenceThreshold: 0,
      ticksBeforeAlert: 1,
      checkLoopback: true,
      checkMic: false,
    });

    expect(zeroThresholdMonitor.recordTick(0, 0).newlyTriggered).toEqual(['silent-loopback']);
    expect(zeroThresholdMonitor.recordTick(1e-9, 0).newlyRecovered).toEqual(['silent-loopback']);

    const customMonitor = createSilenceMonitor({
      silenceThreshold: 0.05,
      ticksBeforeAlert: 1,
      checkLoopback: true,
      checkMic: false,
    });
    expect(customMonitor.recordTick(0.05, 0).newlyTriggered).toEqual(['silent-loopback']);
    expect(customMonitor.recordTick(0.051, 0).newlyRecovered).toEqual(['silent-loopback']);
  });

  it('falls back to default ticksBeforeAlert (7) for non-finite or <= 0 values and floors positive fractions', () => {
    const invalidTicks = [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      0,
      -0,
      -1,
      -50,
    ];

    for (const ticksBeforeAlert of invalidTicks) {
      const monitor = createSilenceMonitor({
        ticksBeforeAlert,
        checkLoopback: true,
        checkMic: false,
      });

      for (let i = 0; i < 6; i += 1) {
        const snap = monitor.recordTick(0, 0);
        expect(snap.loopbackSilent).toBe(false);
        expect(snap.newlyTriggered).toEqual([]);
      }
      const seventh = monitor.recordTick(0, 0);
      expect(seventh.loopbackSilent).toBe(true);
      expect(seventh.newlyTriggered).toEqual(['silent-loopback']);
    }

    // Positive sub-1 fraction clamps to 1 tick.
    const subOne = createSilenceMonitor({
      ticksBeforeAlert: 0.4,
      checkLoopback: true,
      checkMic: false,
    });
    expect(subOne.recordTick(0, 0).newlyTriggered).toEqual(['silent-loopback']);

    // Positive > 1 fraction floors to integer (2.9 -> 2 ticks).
    const fractional = createSilenceMonitor({
      ticksBeforeAlert: 2.9,
      checkLoopback: true,
      checkMic: false,
    });
    expect(fractional.recordTick(0, 0).newlyTriggered).toEqual([]);
    expect(fractional.recordTick(0, 0).newlyTriggered).toEqual(['silent-loopback']);
  });

  it('isolates monitor behavior from post-creation mutation of the options object', () => {
    const opts: SilenceMonitorOptions = {
      silenceThreshold: 1e-4,
      ticksBeforeAlert: 2,
      checkLoopback: true,
      checkMic: false,
    };
    const monitor = createSilenceMonitor(opts);

    // Mutate every property after construction.
    opts.checkLoopback = false;
    opts.checkMic = true;
    opts.silenceThreshold = 0.9;
    opts.ticksBeforeAlert = 1;

    // Tick 1: loopback silent, mic silent -> neither alerts yet (ticksBeforeAlert stayed 2).
    const tick1 = monitor.recordTick(0, 0);
    expect(tick1.newlyTriggered).toEqual([]);

    // Tick 2: loopback alerts (checkLoopback stayed true); mic stays ignored (checkMic stayed false).
    const tick2 = monitor.recordTick(0, 0);
    expect(tick2.loopbackSilent).toBe(true);
    expect(tick2.micSilent).toBe(false);
    expect(tick2.newlyTriggered).toEqual(['silent-loopback']);

    // Loopback recovers at 0.01 (threshold stayed 1e-4, not mutated 0.9).
    const tick3 = monitor.recordTick(0.01, 0);
    expect(tick3.loopbackSilent).toBe(false);
    expect(tick3.newlyRecovered).toEqual(['silent-loopback']);
  });
});

describe('createSilenceMonitor recordTick sanitization, clamping, and lifecycle (#10336)', () => {
  it('sanitizes NaN, Infinity, -Infinity, negative, and > 1 RMS in active ticks and never lets Infinity clear alerts', () => {
    const monitor = createSilenceMonitor({
      silenceThreshold: 1e-4,
      ticksBeforeAlert: 2,
      checkLoopback: true,
      checkMic: true,
    });

    // Infinity and NaN sanitize to 0 and count toward silence rather than active audio.
    const t1 = monitor.recordTick(Number.POSITIVE_INFINITY, Number.NaN);
    expect(Object.is(t1.loopbackRms, 0)).toBe(true);
    expect(Object.is(t1.micRms, 0)).toBe(true);
    expect(t1.newlyTriggered).toEqual([]);

    const t2 = monitor.recordTick(Number.NEGATIVE_INFINITY, -0.5);
    expect(Object.is(t2.loopbackRms, 0)).toBe(true);
    expect(Object.is(t2.micRms, 0)).toBe(true);
    expect(t2.loopbackSilent).toBe(true);
    expect(t2.micSilent).toBe(true);
    expect(t2.newlyTriggered).toEqual(['silent-loopback', 'silent-mic']);

    // Passing Infinity while alerted MUST NOT clear an active silence alert.
    const t3 = monitor.recordTick(Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY);
    expect(Object.is(t3.loopbackRms, 0)).toBe(true);
    expect(Object.is(t3.micRms, 0)).toBe(true);
    expect(t3.loopbackSilent).toBe(true);
    expect(t3.micSilent).toBe(true);
    expect(t3.loopbackActivity).toBe('silent');
    expect(t3.micActivity).toBe('silent');
    expect(t3.newlyTriggered).toEqual([]);
    expect(t3.newlyRecovered).toEqual([]);

    // Finite out-of-range values > 1 clamp to 1 in the snapshot and recover alerts cleanly.
    const t4 = monitor.recordTick(2.5, 100);
    expect(t4.loopbackRms).toBe(1);
    expect(t4.micRms).toBe(1);
    expect(t4.loopbackSilent).toBe(false);
    expect(t4.micSilent).toBe(false);
    expect(t4.newlyRecovered).toEqual(['silent-loopback', 'silent-mic']);

    // -0 normalizes to +0; runtime non-numeric IPC payloads sanitize safely to 0.
    const t5 = monitor.recordTick(-0, 0.25);
    expect(Object.is(t5.loopbackRms, 0)).toBe(true);
    expect(t5.micRms).toBe(0.25);

    const t6 = monitor.recordTick(undefined as unknown as number, '0.5' as unknown as number);
    expect(Object.is(t6.loopbackRms, 0)).toBe(true);
    expect(Object.is(t6.micRms, 0)).toBe(true);
  });

  it('sanitizes and clamps loopbackRms and micRms on the paused early-return path', () => {
    const monitor = createSilenceMonitor({
      silenceThreshold: 1e-4,
      ticksBeforeAlert: 1,
      checkLoopback: true,
      checkMic: true,
    });
    monitor.setPaused(true);

    const bad = monitor.recordTick(Number.NaN, Number.POSITIVE_INFINITY);
    expect(Object.is(bad.loopbackRms, 0)).toBe(true);
    expect(Object.is(bad.micRms, 0)).toBe(true);
    expect(bad.loopbackSilent).toBe(false);
    expect(bad.micSilent).toBe(false);
    expect(bad.loopbackActivity).toBe('active');
    expect(bad.micActivity).toBe('active');
    expect(bad.newlyTriggered).toEqual([]);
    expect(bad.newlyRecovered).toEqual([]);

    const clamped = monitor.recordTick(-0.75, 4.2);
    expect(Object.is(clamped.loopbackRms, 0)).toBe(true);
    expect(clamped.micRms).toBe(1);
  });

  it('bounds long silence runs cleanly and handles recovery, pause/resume, and reset cycles', () => {
    const monitor = createSilenceMonitor({
      silenceThreshold: 1e-4,
      ticksBeforeAlert: 3,
      checkLoopback: true,
      checkMic: true,
    });

    // Run 500 consecutive silent ticks: triggers once on tick 3 and stays stably silent.
    let triggerCount = 0;
    for (let i = 0; i < 500; i += 1) {
      const snap = monitor.recordTick(0, 0);
      triggerCount += snap.newlyTriggered.length;
      if (i === 2) {
        expect(snap.newlyTriggered).toEqual(['silent-loopback', 'silent-mic']);
      } else {
        expect(snap.newlyTriggered).toEqual([]);
      }
      expect(snap.newlyRecovered).toEqual([]);
    }
    expect(triggerCount).toBe(2);

    // Recovers on first active tick and requires a full 3-tick window to re-trigger.
    const recovered = monitor.recordTick(0.1, 0.2);
    expect(recovered.newlyRecovered).toEqual(['silent-loopback', 'silent-mic']);
    expect(monitor.recordTick(0, 0).newlyTriggered).toEqual([]);
    expect(monitor.recordTick(0, 0).newlyTriggered).toEqual([]);
    // No-op setPaused(false) while already unpaused does not reset the countdown.
    monitor.setPaused(false);
    expect(monitor.recordTick(0, 0).newlyTriggered).toEqual(['silent-loopback', 'silent-mic']);

    // Pause clears active silence state; resume requires full 3 ticks again.
    monitor.setPaused(true);
    expect(monitor.isPaused()).toBe(true);
    monitor.setPaused(true);
    expect(monitor.recordTick(0, 0).loopbackSilent).toBe(false);

    monitor.setPaused(false);
    expect(monitor.isPaused()).toBe(false);
    expect(monitor.recordTick(0, 0).newlyTriggered).toEqual([]);
    expect(monitor.recordTick(0, 0).newlyTriggered).toEqual([]);

    // Explicit reset() clears partial countdown so 3 fresh silent ticks are needed again.
    monitor.reset();
    expect(monitor.recordTick(0, 0).newlyTriggered).toEqual([]);
    expect(monitor.recordTick(0, 0).newlyTriggered).toEqual([]);
    expect(monitor.recordTick(0, 0).newlyTriggered).toEqual(['silent-loopback', 'silent-mic']);
  });
});
