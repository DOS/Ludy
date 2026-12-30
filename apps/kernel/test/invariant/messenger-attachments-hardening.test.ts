// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Messenger attachment hardening (#13911):
// 1. sweepMessengerAttachmentBlobs / sweepBlobBatchQueue expire retention tag forwarding
// 2. inspectGif pure bounded parser (single-frame, animated, embedded 0x2C in extension, frame/pixel/block caps, malformed)
// 3. assertMessengerMessageImagePixelBudget per-image and per-message aggregate pixel budget
// Part of the invariant suite (docs/security/invariant-suite.md): imports only code under test.
import { describe, expect, it } from 'vitest';
import type { Db } from '@ludy/db';
import {
  MESSENGER_GIF_MAX_FRAMES,
  MESSENGER_GIF_MAX_TOTAL_PIXELS,
  MESSENGER_INLINE_IMAGE_MAX_PIXELS,
  MESSENGER_MESSAGE_IMAGE_MAX_PIXELS,
} from '@ludy/kernel-contract';
import type { BlobDeleteOptions, BlobStore } from '@ludy/kernel-runtime';
import { assertMessengerMessageImagePixelBudget } from '@ludy/mod-messenger';
import { sweepBlobBatchQueue } from '../../src/blob-sweep.ts';
import { inspectGif } from '../../src/messenger-attachments-http.ts';
import { sweepMessengerAttachmentBlobs } from '../../src/messenger-attachments-worker.ts';

function buildGif(options: {
  signature?: 'GIF87a' | 'GIF89a';
  width: number;
  height: number;
  globalColorTableEntries?: number;
  commentPayload?: Uint8Array;
  frames: Array<{
    width?: number;
    height?: number;
    localColorTableEntries?: number;
    dataSubBlocks?: Uint8Array[];
  }>;
  omitTrailer?: boolean;
}): Buffer {
  const parts: Buffer[] = [];
  parts.push(Buffer.from(options.signature ?? 'GIF89a', 'ascii'));

  const gctFlag = options.globalColorTableEntries ? 0x80 : 0x00;
  const gctSizeField = options.globalColorTableEntries
    ? Math.max(0, Math.min(7, Math.ceil(Math.log2(options.globalColorTableEntries)) - 1))
    : 0;
  const lsd = Buffer.alloc(7);
  lsd.writeUInt16LE(options.width, 0);
  lsd.writeUInt16LE(options.height, 2);
  lsd[4] = gctFlag | gctSizeField;
  lsd[5] = 0;
  lsd[6] = 0;
  parts.push(lsd);

  if (options.globalColorTableEntries) {
    parts.push(Buffer.alloc(3 * (1 << (gctSizeField + 1)), 0x11));
  }

  if (options.commentPayload) {
    parts.push(Buffer.from([0x21, 0xfe]));
    let offset = 0;
    while (offset < options.commentPayload.byteLength) {
      const chunk = options.commentPayload.subarray(offset, offset + 255);
      parts.push(Buffer.from([chunk.byteLength]));
      parts.push(Buffer.from(chunk));
      offset += chunk.byteLength;
    }
    parts.push(Buffer.from([0x00]));
  }

  for (const frame of options.frames) {
    const fw = frame.width ?? options.width;
    const fh = frame.height ?? options.height;
    const lctFlag = frame.localColorTableEntries ? 0x80 : 0x00;
    const lctSizeField = frame.localColorTableEntries
      ? Math.max(0, Math.min(7, Math.ceil(Math.log2(frame.localColorTableEntries)) - 1))
      : 0;
    const desc = Buffer.alloc(10);
    desc[0] = 0x2c;
    desc.writeUInt16LE(0, 1);
    desc.writeUInt16LE(0, 3);
    desc.writeUInt16LE(fw, 5);
    desc.writeUInt16LE(fh, 7);
    desc[9] = lctFlag | lctSizeField;
    parts.push(desc);

    if (frame.localColorTableEntries) {
      parts.push(Buffer.alloc(3 * (1 << (lctSizeField + 1)), 0x22));
    }

    parts.push(Buffer.from([0x02]));
    const subBlocks = frame.dataSubBlocks ?? [Buffer.from([0x44, 0x01])];
    for (const block of subBlocks) {
      parts.push(Buffer.from([block.byteLength]));
      parts.push(Buffer.from(block));
    }
    parts.push(Buffer.from([0x00]));
  }

  if (!options.omitTrailer) {
    parts.push(Buffer.from([0x3b]));
  }

  return Buffer.concat(parts);
}

function makeFakeDb(keys: string[]) {
  let claimed = false;
  const doneKeys: string[][] = [];
  const db = {
    getExecutor: () => ({
      transformQuery: (node: unknown) => node,
      compileQuery: (node: unknown) => ({ sql: JSON.stringify(node), parameters: [], query: node }),
      executeQuery: async (compiled: { sql: string }) => {
        if (compiled.sql.includes('message_attachment_blob_claim')) {
          if (claimed) return { rows: [] };
          claimed = true;
          return { rows: keys.map((blob_key) => ({ blob_key })) };
        }
        if (compiled.sql.includes('message_attachment_blob_done')) {
          doneKeys.push([...keys]);
          return { rows: [] };
        }
        return { rows: [] };
      },
      withPlugins: () => db.getExecutor(),
    }),
  };
  return { db: db as unknown as Db, doneKeys };
}

describe('sweepBlobBatchQueue and sweepMessengerAttachmentBlobs (#13911)', () => {
  it('passes { retention: "expire" } from sweepMessengerAttachmentBlobs', async () => {
    const deleteCalls: Array<{ key: string; options?: BlobDeleteOptions }> = [];
    const store: BlobStore = {
      put: async () => 'content:x',
      get: async () => new Uint8Array(),
      delete: async (key, options) => {
        deleteCalls.push(options === undefined ? { key } : { key, options });
      },
    };
    const keyA = 'messenger/00000000-0000-4000-8000-000000000001/00000000-0000-4000-8000-0000000000aa';
    const { db, doneKeys } = makeFakeDb([keyA]);

    const count = await sweepMessengerAttachmentBlobs({
      workerDb: db,
      store,
      force: true,
    });

    expect(count).toBe(1);
    expect(deleteCalls).toEqual([{ key: keyA, options: { retention: 'expire' } }]);
    expect(doneKeys).toEqual([[keyA]]);
  });

  it('omits options when deleteOptions is not provided to sweepBlobBatchQueue', async () => {
    const argLengths: number[] = [];
    const store: BlobStore = {
      put: async () => 'content:x',
      get: async () => new Uint8Array(),
      delete: async (...args) => {
        argLengths.push(args.length);
      },
    };
    let once = false;
    const count = await sweepBlobBatchQueue({
      store,
      label: 'test-default',
      claim: async () => {
        if (once) return [];
        once = true;
        return ['k1'];
      },
      markDone: async () => {},
    });
    expect(count).toBe(1);
    expect(argLengths).toEqual([1]);
  });
});

describe('inspectGif (#13911)', () => {
  it('accepts valid single-frame GIF87a and GIF89a with global and local color tables', () => {
    const gif87 = buildGif({
      signature: 'GIF87a',
      width: 120,
      height: 80,
      globalColorTableEntries: 4,
      frames: [{ localColorTableEntries: 2 }],
    });
    expect(inspectGif(gif87)).toEqual({
      width: 120,
      height: 80,
      frames: 1,
      totalFramePixels: 9_600,
      exceeded: null,
    });

    const gif89 = buildGif({
      signature: 'GIF89a',
      width: 32,
      height: 32,
      frames: [{}],
    });
    expect(inspectGif(gif89)).toEqual({
      width: 32,
      height: 32,
      frames: 1,
      totalFramePixels: 1_024,
      exceeded: null,
    });
  });

  it('ignores 0x2C bytes embedded inside extension sub-blocks', () => {
    const payload = Buffer.from([0x2c, 0x00, 0x00, 0x00, 0x00, 0xff, 0xff, 0xff, 0xff, 0x00, 0x2c, 0x2c]);
    const gif = buildGif({
      width: 10,
      height: 10,
      commentPayload: payload,
      frames: [{}],
    });
    expect(inspectGif(gif)).toEqual({
      width: 10,
      height: 10,
      frames: 1,
      totalFramePixels: 100,
      exceeded: null,
    });
  });

  it('accepts animated GIFs within frame and cumulative pixel limits', () => {
    const gif = buildGif({
      width: 800,
      height: 600,
      frames: Array.from({ length: 10 }, () => ({})),
    });
    expect(inspectGif(gif)).toEqual({
      width: 800,
      height: 600,
      frames: 10,
      totalFramePixels: 4_800_000,
      exceeded: null,
    });
  });

  it('rejects animated GIFs exceeding MESSENGER_GIF_MAX_FRAMES', () => {
    const gif = buildGif({
      width: 2,
      height: 2,
      frames: Array.from({ length: MESSENGER_GIF_MAX_FRAMES + 1 }, () => ({})),
    });
    const res = inspectGif(gif);
    expect(res?.exceeded).toBe('frames');
    expect(res?.frames).toBe(MESSENGER_GIF_MAX_FRAMES + 1);
  });

  it('rejects animated GIFs exceeding MESSENGER_GIF_MAX_TOTAL_PIXELS', () => {
    const gif = buildGif({
      width: 5_000,
      height: 4_000, // 20 MP per frame -> 3 frames = 60 MP > 40 MP
      frames: [{}, {}, {}],
    });
    const res = inspectGif(gif);
    expect(res?.exceeded).toBe('frame_pixels');
    expect(res?.totalFramePixels).toBeGreaterThan(MESSENGER_GIF_MAX_TOTAL_PIXELS);
  });

  it('rejects animated GIFs with a large logical screen and tiny 1x1 sub-frames', () => {
    const gif = buildGif({
      width: 5_000,
      height: 5_000, // 25 MP logical screen -> 2 frames charge 50 MP > 40 MP
      frames: [
        { width: 1, height: 1 },
        { width: 1, height: 1 },
      ],
    });
    const res = inspectGif(gif);
    expect(res?.exceeded).toBe('frame_pixels');
    expect(res?.totalFramePixels).toBe(50_000_000);
  });

  it('rejects GIFs with a tiny logical screen and an oversized frame descriptor', () => {
    const gif = buildGif({
      width: 1,
      height: 1,
      frames: [{ width: 6_000, height: 5_000 }], // 30 MP > 25 MP single-image cap
    });
    const res = inspectGif(gif);
    expect(res?.exceeded).toBe('dimensions');
  });

  it('reports effective max frame dimensions so a 1x1 screen cannot under-report budget', () => {
    const gif = buildGif({
      width: 1,
      height: 1,
      frames: [{ width: 5_000, height: 5_000 }], // 25 MP within single-image cap
    });
    const res = inspectGif(gif);
    expect(res).toEqual({
      width: 5_000,
      height: 5_000,
      frames: 1,
      totalFramePixels: 25_000_000,
      exceeded: null,
    });
    // Three such GIFs total 75 MP > 64 MP per-message budget.
    expect(() => assertMessengerMessageImagePixelBudget([res!, res!, res!])).toThrow(/per-message limit/i);
  });

  it('rejects GIFs exceeding the block scan bound', () => {
    const gif = buildGif({
      width: 1,
      height: 1,
      frames: [{ dataSubBlocks: [Buffer.from([1]), Buffer.from([2]), Buffer.from([3]), Buffer.from([4])] }],
    });
    expect(inspectGif(gif, { maxBlocks: 3 })?.exceeded).toBe('blocks');
  });

  it('returns null for malformed, truncated, zero-frame, and trailer-less GIFs', () => {
    expect(inspectGif(Buffer.from('GIF89a'))).toBeNull();
    expect(inspectGif(Buffer.from('PNG89a\x01\x00\x01\x00\x00\x00\x00;'))).toBeNull();
    expect(inspectGif(buildGif({ width: 0, height: 10, frames: [{}] }))).toBeNull();
    expect(inspectGif(buildGif({ width: 10, height: 10, frames: [] }))).toBeNull();
    expect(inspectGif(buildGif({ width: 10, height: 10, frames: [{}], omitTrailer: true }))).toBeNull();
  });
});

describe('assertMessengerMessageImagePixelBudget (#13911)', () => {
  it('allows five 12.2 MP smartphone photos (60.96 MP total <= 64 MP)', () => {
    const fivePhones = Array.from({ length: 5 }, () => ({ width: 4032, height: 3024 }));
    expect(5 * 4032 * 3024).toBeLessThanOrEqual(MESSENGER_MESSAGE_IMAGE_MAX_PIXELS);
    expect(() => assertMessengerMessageImagePixelBudget(fivePhones)).not.toThrow();
  });

  it('rejects a single image exceeding MESSENGER_INLINE_IMAGE_MAX_PIXELS', () => {
    expect(5_500 * 5_000).toBeGreaterThan(MESSENGER_INLINE_IMAGE_MAX_PIXELS);
    expect(() => assertMessengerMessageImagePixelBudget([{ width: 5_500, height: 5_000 }])).toThrow(
      /limit/i,
    );
  });

  it('rejects aggregate inline images exceeding MESSENGER_MESSAGE_IMAGE_MAX_PIXELS', () => {
    // Three 24 MP images = 72 MP > 64 MP
    expect(() =>
      assertMessengerMessageImagePixelBudget([
        { width: 6_000, height: 4_000 },
        { width: 6_000, height: 4_000 },
        { width: 6_000, height: 4_000 },
      ]),
    ).toThrow(/per-message limit/i);
  });
});
