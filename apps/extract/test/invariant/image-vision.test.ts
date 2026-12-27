// SPDX-License-Identifier: AGPL-3.0-only
// The image a vision model may see (#13114 Phase 2): rebuilt without metadata, bounded, and refused when it is not a plain image.
import { describe, expect, it } from 'vitest';
import { EXTRACT_LIMITS } from '@ludy/extract-contract';
import { prepareImageForVision } from '../../src/image-vision.ts';
import { parse } from '../../src/parse.ts';

const SECRET = 'GPS 10.7769N 106.7009E Nguyen Van A';
const text = (value: string) => Buffer.from(value, 'latin1');
const u16 = (value: number) => Buffer.from([value >> 8, value & 0xff]);
const u32 = (value: number) => {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(value);
  return out;
};
const u32le = (value: number) => {
  const out = Buffer.alloc(4);
  out.writeUInt32LE(value);
  return out;
};

const pngChunk = (type: string, data: Uint8Array = Buffer.alloc(0)) => Buffer.concat([u32(data.byteLength), text(type), data, Buffer.alloc(4)]);
const ihdr = (width: number, height: number) => pngChunk('IHDR', Buffer.concat([u32(width), u32(height), Buffer.from([8, 2, 0, 0, 0])]));
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const segment = (marker: number, data: Uint8Array) => Buffer.concat([Buffer.from([0xff, marker]), u16(data.byteLength + 2), data]);
const SOI = Buffer.from([0xff, 0xd8]);
const EOI = Buffer.from([0xff, 0xd9]);
const sof = (width: number, height: number, marker = 0xc0) => segment(marker, Buffer.concat([Buffer.from([8]), u16(height), u16(width), Buffer.from([1, 1, 0x11, 0])]));
// Coded bytes with a stuffed 0xFF and a restart marker inside, which must not end the scan.
const scan = Buffer.concat([segment(0xda, Buffer.from([1, 1, 0, 0, 63, 0])), Buffer.from([0x12, 0xff, 0x00, 0x34, 0xff, 0xd0, 0x56])]);
const exif = (orientation: number) =>
  segment(0xe1, Buffer.concat([
    text('Exif\0\0II'), Buffer.from([42, 0, 8, 0, 0, 0]),
    Buffer.from([1, 0, 0x12, 0x01, 3, 0, 1, 0, 0, 0, orientation, 0, 0, 0, 0, 0, 0, 0]),
    text(SECRET),
  ]));

const webpChunk = (type: string, data: Uint8Array) => Buffer.concat([text(type), u32le(data.byteLength), data, Buffer.alloc(data.byteLength % 2)]);
const webp = (...chunks: Uint8Array[]) => {
  const body = Buffer.concat([text('WEBP'), ...chunks]);
  return Buffer.concat([text('RIFF'), u32le(body.byteLength), body]);
};
const vp8 = (width: number, height: number) => webpChunk('VP8 ', Buffer.from([0, 0, 0, 0x9d, 0x01, 0x2a, width & 0xff, width >> 8, height & 0xff, height >> 8, 7]));

const output = (bytes: Uint8Array) => {
  const res = prepareImageForVision(bytes);
  return { ...res, image: Buffer.from(res.imageBase64, 'base64') };
};

describe('prepareImageForVision', () => {
  it('drops PNG text, EXIF, time and trailing bytes and keeps the pixels', () => {
    const pixels = pngChunk('IDAT', Buffer.from([1, 2, 3]));
    const res = output(Buffer.concat([
      PNG_SIGNATURE, ihdr(640, 480), pngChunk('tEXt', text(SECRET)), pngChunk('eXIf', text(SECRET)), pngChunk('iCCP', text(SECRET)), pixels, pngChunk('IEND'), text(SECRET),
    ]));
    expect(res).toMatchObject({ mimeType: 'image/png', width: 640, height: 480 });
    expect(res.image.equals(Buffer.concat([PNG_SIGNATURE, ihdr(640, 480), pixels, pngChunk('IEND')]))).toBe(true);
  });

  it('drops JPEG EXIF, comments, profiles and trailing bytes, and keeps every scan', () => {
    const res = output(Buffer.concat([
      SOI, segment(0xe0, text(`JFIF${SECRET}`)), exif(1), segment(0xe2, text(SECRET)), segment(0xed, text(SECRET)), segment(0xfe, text(SECRET)),
      segment(0xdb, Buffer.alloc(65)), sof(3000, 4000, 0xc2), scan, segment(0xc4, Buffer.alloc(20)), scan, EOI, text(SECRET),
    ]));
    expect(res).toMatchObject({ mimeType: 'image/jpeg', width: 3000, height: 4000 });
    expect(res.image.equals(Buffer.concat([SOI, segment(0xdb, Buffer.alloc(65)), sof(3000, 4000, 0xc2), scan, segment(0xc4, Buffer.alloc(20)), scan, EOI]))).toBe(true);
  });

  it('keeps the orientation of a phone photo and nothing else of its EXIF', () => {
    const { image } = output(Buffer.concat([SOI, exif(6), sof(40, 30), scan, EOI]));
    expect(image.includes(text(SECRET))).toBe(false);
    expect(image.subarray(2, 4)).toEqual(Buffer.from([0xff, 0xe1]));
    // The new block is well formed: its length reaches the frame, and the one entry is orientation 6.
    expect(image.subarray(4 + image.readUInt16BE(4)).subarray(0, 2)).toEqual(Buffer.from([0xff, 0xc0]));
    expect(image.subarray(12, 38).toString('hex')).toBe('4d4d002a0000000800010112000300000001000600000000' + '0000');
    // Reading its own output again finds the same orientation.
    expect(output(image).image.equals(image)).toBe(true);
  });

  it('drops WebP EXIF, XMP and profiles, and keeps an alpha plane under a new header', () => {
    const plain = output(webp(webpChunk('VP8X', Buffer.from([0x2c, 0, 0, 0, 63, 0, 0, 47, 0, 0])), webpChunk('ICCP', text(SECRET)), vp8(64, 48), webpChunk('EXIF', text(SECRET)), webpChunk('XMP ', text(SECRET))));
    expect(plain).toMatchObject({ mimeType: 'image/webp', width: 64, height: 48 });
    expect(plain.image.equals(webp(vp8(64, 48)))).toBe(true);

    const alpha = webpChunk('ALPH', Buffer.from([0, 9, 9]));
    const clear = output(webp(webpChunk('VP8X', Buffer.from([0x1c, 0, 0, 0, 63, 0, 0, 47, 0, 0])), alpha, vp8(64, 48), webpChunk('EXIF', text(SECRET))));
    expect(clear.image.equals(webp(webpChunk('VP8X', Buffer.from([0x10, 0, 0, 0, 63, 0, 0, 47, 0, 0])), alpha, vp8(64, 48)))).toBe(true);
  });

  it('refuses cut, animated, oversize and foreign files', () => {
    // Pin the vision contract caps with literals so raising EXTRACT_LIMITS fails the base-locked invariant suite.
    expect(EXTRACT_LIMITS).toMatchObject({
      maxVisionSourceBytes: 5 * 1024 * 1024,
      maxVisionImageBytes: 2 * 1024 * 1024,
      maxVisionImageEdge: 8192,
      maxVisionImagePixels: 50_000_000,
    });
    const png = Buffer.concat([PNG_SIGNATURE, ihdr(10, 10), pngChunk('IDAT', Buffer.from([1])), pngChunk('IEND')]);
    const jpeg = Buffer.concat([SOI, sof(10, 10), scan, EOI]);
    const picture = webp(vp8(10, 10));
    for (const whole of [png, jpeg, picture]) {
      expect(() => prepareImageForVision(whole)).not.toThrow();
      for (let cut = 0; cut < whole.byteLength; cut += 1) expect(() => prepareImageForVision(whole.subarray(0, cut)), `cut at ${cut}`).toThrow();
    }
    expect(() => prepareImageForVision(webp(webpChunk('ANIM', Buffer.alloc(6)), vp8(10, 10)))).toThrow(/động/);
    expect(() => prepareImageForVision(Buffer.concat([PNG_SIGNATURE, ihdr(EXTRACT_LIMITS.maxVisionImageEdge + 1, 10), pngChunk('IDAT', Buffer.from([1])), pngChunk('IEND')]))).toThrow(/điểm ảnh/);
    expect(() => prepareImageForVision(Buffer.concat([SOI, sof(8000, 8000), scan, EOI]))).toThrow(/điểm ảnh/);
    expect(() => prepareImageForVision(Buffer.concat([PNG_SIGNATURE, ihdr(10, 10), pngChunk('IDAT', Buffer.alloc(EXTRACT_LIMITS.maxVisionImageBytes)), pngChunk('IEND')]))).toThrow(/dung lượng/);
    expect(() => prepareImageForVision(text('%PDF-1.4'))).toThrow();
  });

  it('answers through the sandbox contract', async () => {
    expect(await parse('image_vision', Buffer.concat([SOI, sof(10, 20), scan, EOI]))).toMatchObject({ ok: true, kind: 'image_vision', width: 10, height: 20 });
    expect(await parse('image_vision', text('not an image'))).toMatchObject({ ok: false, code: 'invalid' });
  });
});
