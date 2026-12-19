// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it, vi } from 'vitest';
import { HELD_STREAM_CLEANUP_TIMEOUT_MS, HELD_STREAM_FAILSAFE_MS, heldStream } from '../src/http.ts';
import { createVideoStreamProbe, hasVideoTrack, sniffVideo, videoDurationMs } from '../src/media-probe.ts';
import { isMediaUpload } from '../src/upload-timeouts.ts';

const u32 = (n: number): number[] => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
const u64 = (n: number): number[] => {
  const hi = Math.floor(n / 2 ** 32);
  const lo = n >>> 0;
  return [...u32(hi), ...u32(lo)];
};
const box = (type: string, body: number[]): number[] => [...u32(8 + body.length), ...Buffer.from(type), ...body];
const ftypBox = (major = 'isom', compat = 'isomavc1') => box('ftyp', [...Buffer.from(major), ...u32(0), ...Buffer.from(compat)]);
const mvhdBox = (durationMs: number) =>
  box('mvhd', [0, 0, 0, 0, ...u32(0), ...u32(0), ...u32(1000), ...u32(durationMs), ...Array.from({ length: 80 }, () => 0)]);
const trakBox = (handler: string) =>
  box('trak', box('mdia', box('hdlr', [0, 0, 0, 0, ...u32(0), ...Buffer.from(handler), ...Array.from({ length: 12 }, () => 0)])));

describe('createVideoStreamProbe (#414)', () => {
  it('matches in-memory sniffVideo/videoDurationMs/hasVideoTrack on faststart MP4 split into tiny chunks', () => {
    const mp4 = Uint8Array.from([
      ...ftypBox('isom', 'isomavc1'),
      ...box('moov', [...mvhdBox(45_250), ...trakBox('vide')]),
      ...box('mdat', Array.from({ length: 1024 }, (_, i) => i & 0xff)),
    ]);

    const probe = createVideoStreamProbe();
    for (let at = 0; at < mp4.byteLength; at += 13) {
      probe.push(mp4.subarray(at, Math.min(mp4.byteLength, at + 13)));
    }
    const result = probe.finish();
    expect(result).toEqual({
      contentType: sniffVideo(mp4),
      durationMs: videoDurationMs(mp4),
      hasVideoTrack: hasVideoTrack(mp4),
      moovTooLarge: false,
    });
    expect(result.contentType).toBe('video/mp4');
    expect(result.durationMs).toBe(45_250);
    expect(result.hasVideoTrack).toBe(true);
  });

  it('skips over >100 MB mdat payload in O(1) memory and parses trailing moov cleanly', () => {
    const probe = createVideoStreamProbe();
    const ftyp = Uint8Array.from(ftypBox('mp42', 'mp42isom'));
    expect(probe.push(ftyp)).toBe('video/mp4');

    // Simulate a 120 MiB mdat box using a single reused 1 MiB zero chunk (never allocates 120 MiB).
    const mdatPayloadBytes = 120 * 1024 * 1024;
    const mdatHeader = Uint8Array.from([...u32(1), ...Buffer.from('mdat'), ...u64(16 + mdatPayloadBytes)]);
    probe.push(mdatHeader);
    const oneMb = new Uint8Array(1024 * 1024);
    for (let i = 0; i < 120; i += 1) {
      probe.push(oneMb);
    }

    const moov = Uint8Array.from(box('moov', [...mvhdBox(185_000), ...trakBox('vide')]));
    probe.push(moov);

    expect(probe.finish()).toEqual({
      contentType: 'video/mp4',
      durationMs: 185_000,
      hasVideoTrack: true,
      moovTooLarge: false,
    });
  });

  it('detects QuickTime MOV containers and rejects audio-only MP4 or non-video files on the leading chunk', () => {
    const mov = Uint8Array.from([...ftypBox('qt  ', 'qt  '), ...box('moov', [...mvhdBox(9_000), ...trakBox('vide')])]);
    const movProbe = createVideoStreamProbe();
    expect(movProbe.push(mov)).toBe('video/quicktime');
    expect(movProbe.finish()).toEqual({ contentType: 'video/quicktime', durationMs: 9_000, hasVideoTrack: true, moovTooLarge: false });

    const audioOnly = Uint8Array.from([...ftypBox('isom', 'isomavc1'), ...box('moov', [...mvhdBox(9_000), ...trakBox('soun')])]);
    const audioProbe = createVideoStreamProbe();
    audioProbe.push(audioOnly);
    expect(audioProbe.finish()).toMatchObject({ contentType: 'video/mp4', durationMs: 9_000, hasVideoTrack: false });

    // Non-video files fail immediately on chunk 0.
    for (const bad of [
      new TextEncoder().encode('%PDF-1.7\n1 0 obj'),
      Uint8Array.from(ftypBox('M4A ', 'isommp42')),
      new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0, 0, 0, 0]),
    ]) {
      const p = createVideoStreamProbe();
      expect(p.push(bad)).toBe('invalid');
      expect(p.finish().contentType).toBeNull();
    }
  });

  it('caps moov buffering so a hostile oversized moov box cannot OOM the process', () => {
    const probe = createVideoStreamProbe(1024);
    probe.push(Uint8Array.from(ftypBox()));
    probe.push(Uint8Array.from([...u32(8 + 2048), ...Buffer.from('moov')]));
    probe.push(new Uint8Array(2048));
    expect(probe.finish()).toEqual({
      contentType: 'video/mp4',
      durationMs: null,
      hasVideoTrack: false,
      moovTooLarge: true,
    });
  });
});

describe('isMediaUpload route timeout matching (#414)', () => {
  it('allows only raw Social video streaming uploads on POST /api/files?purpose=social while keeping multipart and bare /api/files bounded', () => {
    expect(isMediaUpload({ method: 'POST', url: '/api/files?purpose=social&filename=clip.mp4', headers: { 'content-type': 'video/mp4' } })).toBe(true);
    expect(isMediaUpload({ method: 'POST', url: '/api/files?filename=clip.mov&purpose=social', headers: { 'content-type': 'video/quicktime' } })).toBe(true);
    expect(isMediaUpload({ method: 'POST', url: '/api/files?purpose=social&filename=clip.mp4', headers: { 'content-type': 'application/octet-stream' } })).toBe(true);
    expect(isMediaUpload({ method: 'POST', url: '/api/files?purpose=social', headers: { 'content-type': 'multipart/form-data; boundary=abc' } })).toBe(false);
    expect(isMediaUpload({ method: 'POST', url: '/api/files?purpose=social' })).toBe(false);
    expect(isMediaUpload({ method: 'POST', url: '/api/files', headers: { 'content-type': 'video/mp4' } })).toBe(false);
    expect(isMediaUpload({ method: 'POST', url: '/api/files?purpose=document', headers: { 'content-type': 'video/mp4' } })).toBe(false);
    expect(isMediaUpload({ method: 'POST', url: '/api/files?purpose=other&purpose=social', headers: { 'content-type': 'video/mp4' } })).toBe(false);
    expect(isMediaUpload({ method: 'POST', url: '/api/files?purpose=social&purpose=other', headers: { 'content-type': 'video/mp4' } })).toBe(true);
    expect(isMediaUpload({ method: 'GET', url: '/api/files?purpose=social', headers: { 'content-type': 'video/mp4' } })).toBe(false);
  });
});

describe('heldStream failsafe teardown (#9818)', () => {
  it('invokes iterator.return() and close() before releasing the concurrency slot when the 15-minute failsafe fires on a stalled download', async () => {
    vi.useFakeTimers();
    try {
      expect(HELD_STREAM_FAILSAFE_MS).toBe(15 * 60_000);
      const events: string[] = [];
      let pulls = 0;
      const chunks: AsyncIterable<Uint8Array> = {
        [Symbol.asyncIterator]() {
          return {
            async next() {
              pulls += 1;
              if (pulls === 1) return { done: false as const, value: new Uint8Array([1, 2, 3]) };
              return new Promise<IteratorResult<Uint8Array>>(() => undefined);
            },
            async return() {
              events.push('iterator.return');
              return { done: true as const, value: undefined };
            },
          };
        },
      };

      const stream = heldStream(
        chunks,
        () => events.push('release'),
        async () => {
          events.push('close');
        },
      );
      const reader = stream.getReader();
      const first = await reader.read();
      expect(first).toEqual({ done: false, value: new Uint8Array([1, 2, 3]) });
      expect(events).toEqual([]);

      // Client stalls after reading the first chunk; advance past the 15-minute failsafe.
      await vi.advanceTimersByTimeAsync(HELD_STREAM_FAILSAFE_MS);

      expect(events).toEqual(['iterator.return', 'close', 'release']);
      await expect(reader.read()).rejects.toMatchObject({ name: 'TimeoutError' });
      // Subsequent cancel does not release the concurrency slot twice.
      await reader.cancel().catch(() => undefined);
      expect(events.filter((e) => e === 'release')).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('closes the underlying handle concurrently with iterator.return() so a pending next() unblocks before releasing the slot', async () => {
    vi.useFakeTimers();
    try {
      const events: string[] = [];
      let unblockNext: (() => void) | undefined;
      async function* stalledGenerator(): AsyncGenerator<Uint8Array> {
        try {
          await new Promise<void>((resolve) => {
            unblockNext = resolve;
          });
          yield new Uint8Array([9]);
        } finally {
          events.push('generator.finally');
        }
      }

      const stream = heldStream(
        stalledGenerator(),
        () => events.push('release'),
        async () => {
          events.push('close');
          unblockNext?.();
        },
        5_000,
      );
      const reader = stream.getReader();
      const pendingRead = reader.read().catch((err: unknown) => err);

      await vi.advanceTimersByTimeAsync(5_000);

      const error = await pendingRead;
      expect(error).toMatchObject({ name: 'TimeoutError' });
      expect(events).toContain('close');
      expect(events).toContain('generator.finally');
      expect(events.at(-1)).toBe('release');
      expect(events.filter((e) => e === 'release')).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('releases once on normal EOF and clears the failsafe timer without calling iterator.return()', async () => {
    vi.useFakeTimers();
    try {
      const events: string[] = [];
      let sent = false;
      const chunks: AsyncIterable<Uint8Array> = {
        [Symbol.asyncIterator]() {
          return {
            async next() {
              if (!sent) {
                sent = true;
                return { done: false as const, value: new Uint8Array([4, 5]) };
              }
              return { done: true as const, value: undefined };
            },
            async return() {
              events.push('iterator.return');
              return { done: true as const, value: undefined };
            },
          };
        },
      };

      const stream = heldStream(
        chunks,
        () => events.push('release'),
        async () => {
          events.push('close');
        },
      );
      const reader = stream.getReader();
      expect(await reader.read()).toEqual({ done: false, value: new Uint8Array([4, 5]) });
      expect(await reader.read()).toEqual({ done: true, value: undefined });
      expect(events).toEqual(['close', 'release']);

      await vi.advanceTimersByTimeAsync(HELD_STREAM_FAILSAFE_MS * 2);
      expect(events).toEqual(['close', 'release']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('bounds hung teardown on failsafe timeout so a stuck iterator.return() or close() never leaks the concurrency slot', async () => {
    vi.useFakeTimers();
    try {
      expect(HELD_STREAM_CLEANUP_TIMEOUT_MS).toBe(5_000);
      const events: string[] = [];
      const chunks: AsyncIterable<Uint8Array> = {
        [Symbol.asyncIterator]() {
          return {
            async next() {
              return new Promise<IteratorResult<Uint8Array>>(() => undefined);
            },
            return() {
              events.push('iterator.return');
              return new Promise<IteratorResult<Uint8Array>>(() => undefined);
            },
          };
        },
      };

      const stream = heldStream(
        chunks,
        () => events.push('release'),
        () => {
          events.push('close');
          return new Promise<void>(() => undefined);
        },
        10_000,
        2_000,
      );
      const reader = stream.getReader();
      const pendingRead = reader.read().catch((err: unknown) => err);

      await vi.advanceTimersByTimeAsync(10_000);
      expect(events).toEqual(['iterator.return', 'close']);

      await vi.advanceTimersByTimeAsync(2_000);
      expect(events).toEqual(['iterator.return', 'close', 'release']);
      expect(await pendingRead).toMatchObject({ name: 'TimeoutError' });
    } finally {
      vi.useRealTimers();
    }
  });
});
