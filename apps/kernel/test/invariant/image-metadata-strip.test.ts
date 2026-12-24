// SPDX-License-Identifier: AGPL-3.0-only
// Invariant suite (Decision 7): site log photo binary metadata scrubber (#12339).
// Verifies EXIF/GPS/device/XMP/IPTC/comment stripping across JPEG, PNG, and WebP,
// EXIF orientation preservation (2..8 for JPEG and WebP, II/MM), PNG HDR color chunks,
// progressive scans, ICC/Adobe color retention, and fail-closed 415 rejection on malformed containers.
// Keep this directory self-contained: no imports or fixtures from outside test/invariant/ besides code under test.
import { describe, expect, it } from 'vitest';
import { DomainError } from '@ludy/kernel-runtime';
import {
  readJpegExifOrientation,
  readWebpExifOrientation,
  stripSiteLogPhotoMetadata,
  type ExifOrientation,
} from '../../src/image-metadata-strip.ts';

const enc = new TextEncoder();

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function containsAscii(bytes: Uint8Array, needle: string): boolean {
  const target = enc.encode(needle);
  if (target.byteLength === 0 || target.byteLength > bytes.byteLength) return false;
  outer: for (let i = 0; i <= bytes.byteLength - target.byteLength; i += 1) {
    for (let j = 0; j < target.byteLength; j += 1) {
      if (bytes[i + j] !== target[j]) continue outer;
    }
    return true;
  }
  return false;
}

function expectUnsupportedImage(fn: () => unknown): void {
  try {
    fn();
    expect.fail('expected DomainError UNSUPPORTED_FILE_TYPE (415)');
  } catch (err) {
    expect(err).toBeInstanceOf(DomainError);
    const domainErr = err as DomainError;
    expect(domainErr.code).toBe('UNSUPPORTED_FILE_TYPE');
    expect(domainErr.status).toBe(415);
  }
}

function readPngIhdrDims(bytes: Uint8Array): { width: number; height: number } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { width: view.getUint32(16, false), height: view.getUint32(20, false) };
}

function readWebpCanvasDims(bytes: Uint8Array): { width: number; height: number } {
  const fourcc = String.fromCharCode(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!);
  if (fourcc === 'VP8X') {
    const w = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16));
    const h = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16));
    return { width: w, height: h };
  }
  const w = (bytes[26]! | (bytes[27]! << 8)) & 0x3fff;
  const h = (bytes[28]! | (bytes[29]! << 8)) & 0x3fff;
  return { width: w, height: h };
}

function listWebpChunks(bytes: Uint8Array): Array<{ fourcc: string; size: number }> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const riffEnd = 8 + view.getUint32(4, true);
  const chunks: Array<{ fourcc: string; size: number }> = [];
  let offset = 12;
  while (offset + 8 <= riffEnd) {
    const fourcc = String.fromCharCode(bytes[offset]!, bytes[offset + 1]!, bytes[offset + 2]!, bytes[offset + 3]!);
    const size = view.getUint32(offset + 4, true);
    chunks.push({ fourcc, size });
    offset += 8 + size + (size & 1);
  }
  return chunks;
}

// --- JPEG fixture helpers ---

function jpegSegment(marker: number, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(4 + payload.byteLength);
  out[0] = 0xff;
  out[1] = marker;
  new DataView(out.buffer, out.byteOffset, out.byteLength).setUint16(2, payload.byteLength + 2, false);
  out.set(payload, 4);
  return out;
}

function buildExifTiff(opts: {
  endian: 'II' | 'MM';
  orientation?: number;
  make?: string;
  model?: string;
  gpsText?: string;
}): Uint8Array {
  const little = opts.endian === 'II';
  const makeBytes = enc.encode(`${opts.make ?? 'Apple'}\0`);
  const modelBytes = enc.encode(`${opts.model ?? 'iPhone 16 Pro'}\0`);
  const gpsBytes = enc.encode(`${opts.gpsText ?? 'GPS:10.7769N,106.7009E,HOME_ADDR'}\0`);

  const entries: Array<{ tag: number; type: number; count: number; valueOrOffset: number; isShortValue?: boolean }> = [];
  const hasOrientation = opts.orientation !== undefined;
  const entryCount = 3 + (hasOrientation ? 1 : 0);
  const dataStart = 8 + 2 + entryCount * 12 + 4;

  const makeOffset = dataStart;
  const modelOffset = makeOffset + makeBytes.byteLength;
  const gpsOffset = modelOffset + modelBytes.byteLength;

  entries.push({ tag: 0x010f, type: 2, count: makeBytes.byteLength, valueOrOffset: makeOffset });
  entries.push({ tag: 0x0110, type: 2, count: modelBytes.byteLength, valueOrOffset: modelOffset });
  if (hasOrientation) {
    entries.push({ tag: 0x0112, type: 3, count: 1, valueOrOffset: opts.orientation!, isShortValue: true });
  }
  entries.push({ tag: 0x8825, type: 4, count: 1, valueOrOffset: gpsOffset });

  const tiffLen = gpsOffset + gpsBytes.byteLength;
  const tiff = new Uint8Array(tiffLen);
  tiff[0] = little ? 0x49 : 0x4d;
  tiff[1] = little ? 0x49 : 0x4d;
  const view = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength);
  view.setUint16(2, 42, little);
  view.setUint32(4, 8, little);
  view.setUint16(8, entries.length, little);

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    const pos = 10 + i * 12;
    view.setUint16(pos, entry.tag, little);
    view.setUint16(pos + 2, entry.type, little);
    view.setUint32(pos + 4, entry.count, little);
    if (entry.isShortValue) {
      view.setUint16(pos + 8, entry.valueOrOffset, little);
      view.setUint16(pos + 10, 0, little);
    } else {
      view.setUint32(pos + 8, entry.valueOrOffset, little);
    }
  }
  view.setUint32(10 + entries.length * 12, 0, little);
  tiff.set(makeBytes, makeOffset);
  tiff.set(modelBytes, modelOffset);
  tiff.set(gpsBytes, gpsOffset);
  return tiff;
}

function buildExifApp1(opts: {
  endian: 'II' | 'MM';
  orientation?: number;
  make?: string;
  model?: string;
  gpsText?: string;
}): Uint8Array {
  return jpegSegment(0xe1, concatBytes(enc.encode('Exif\0\0'), buildExifTiff(opts)));
}

function buildMinimalJpeg(opts?: {
  width?: number;
  height?: number;
  progressive?: boolean;
  preSofSegments?: Uint8Array[];
  betweenScansSegments?: Uint8Array[];
  trailingBytes?: Uint8Array;
}): Uint8Array {
  const width = opts?.width ?? 16;
  const height = opts?.height ?? 8;
  const dqtPayload = new Uint8Array(65);
  dqtPayload[0] = 0x00;
  dqtPayload.fill(1, 1);

  const sofPayload = new Uint8Array(9);
  const sofView = new DataView(sofPayload.buffer, sofPayload.byteOffset, sofPayload.byteLength);
  sofPayload[0] = 8; // precision
  sofView.setUint16(1, height, false);
  sofView.setUint16(3, width, false);
  sofPayload[5] = 1; // components
  sofPayload[6] = 1; // component id
  sofPayload[7] = 0x11; // H=1, V=1
  sofPayload[8] = 0; // quant table 0

  const dhtPayload = new Uint8Array(19);
  dhtPayload[0] = 0x00;
  dhtPayload[2] = 2;
  dhtPayload[17] = 0x00;
  dhtPayload[18] = 0x01;

  const sosHeader = jpegSegment(0xda, Uint8Array.of(0x01, 0x01, 0x00, 0x00, 0x3f, 0x00));
  const scan1Data = Uint8Array.of(0xaa, 0xff, 0x00, 0xbb, 0xff, 0xd0, 0xcc);

  const parts: Uint8Array[] = [
    Uint8Array.of(0xff, 0xd8),
    ...(opts?.preSofSegments ?? []),
    jpegSegment(0xdb, dqtPayload),
    jpegSegment(opts?.progressive ? 0xc2 : 0xc0, sofPayload),
    jpegSegment(0xc4, dhtPayload),
    sosHeader,
    scan1Data,
  ];

  if (opts?.progressive) {
    parts.push(...(opts.betweenScansSegments ?? []));
    parts.push(jpegSegment(0xc4, dhtPayload));
    parts.push(jpegSegment(0xda, Uint8Array.of(0x01, 0x01, 0x00, 0x01, 0x3f, 0x00)));
    parts.push(Uint8Array.of(0x11, 0x22, 0xff, 0x00, 0x33));
  }

  parts.push(Uint8Array.of(0xff, 0xd9));
  if (opts?.trailingBytes) {
    parts.push(opts.trailingBytes);
  }
  return concatBytes(...parts);
}

function listJpegMarkers(bytes: Uint8Array): Array<{ marker: number; segmentLength: number }> {
  const markers: Array<{ marker: number; segmentLength: number }> = [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 2;
  while (offset + 2 <= bytes.byteLength) {
    expect(bytes[offset]).toBe(0xff);
    const marker = bytes[offset + 1]!;
    if (marker === 0xd9) {
      markers.push({ marker, segmentLength: 2 });
      break;
    }
    if (marker === 0x01) {
      markers.push({ marker, segmentLength: 2 });
      offset += 2;
      continue;
    }
    const len = view.getUint16(offset + 2, false);
    markers.push({ marker, segmentLength: len + 2 });
    if (marker === 0xda) {
      let pos = offset + 2 + len;
      while (pos < bytes.byteLength) {
        if (bytes[pos] === 0xff) {
          const next = bytes[pos + 1]!;
          if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) {
            pos += 2;
            continue;
          }
          break;
        }
        pos += 1;
      }
      offset = pos;
      continue;
    }
    offset += 2 + len;
  }
  return markers;
}

// --- PNG fixture helpers ---

const TEST_CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.byteLength);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint32(0, data.byteLength, false);
  for (let i = 0; i < 4; i += 1) {
    out[4 + i] = type.charCodeAt(i);
  }
  out.set(data, 8);
  let crc = 0xffffffff;
  for (let i = 4; i < 8 + data.byteLength; i += 1) {
    crc = TEST_CRC32_TABLE[(crc ^ out[i]!) & 0xff]! ^ (crc >>> 8);
  }
  view.setUint32(8 + data.byteLength, (crc ^ 0xffffffff) >>> 0, false);
  return out;
}

function buildTestPng(extraChunks: Uint8Array[] = [], trailing?: Uint8Array): Uint8Array {
  const sig = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
  const ihdrData = new Uint8Array(13);
  const ihdrView = new DataView(ihdrData.buffer);
  ihdrView.setUint32(0, 16, false);
  ihdrView.setUint32(4, 8, false);
  ihdrData[8] = 8;
  ihdrData[9] = 2;
  const idatData = Uint8Array.of(0x78, 0x9c, 0x63, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01);
  const parts = [sig, pngChunk('IHDR', ihdrData), ...extraChunks, pngChunk('IDAT', idatData), pngChunk('IEND', new Uint8Array(0))];
  if (trailing) parts.push(trailing);
  return concatBytes(...parts);
}

function listPngChunkTypes(bytes: Uint8Array): string[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const types: string[] = [];
  let offset = 8;
  while (offset + 12 <= bytes.byteLength) {
    const len = view.getUint32(offset, false);
    const type = String.fromCharCode(bytes[offset + 4]!, bytes[offset + 5]!, bytes[offset + 6]!, bytes[offset + 7]!);
    types.push(type);
    offset += 12 + len;
    if (type === 'IEND') break;
  }
  return types;
}

// --- WebP fixture helpers ---

function riffChunk(fourcc: string, data: Uint8Array): Uint8Array {
  const pad = data.byteLength & 1;
  const out = new Uint8Array(8 + data.byteLength + pad);
  for (let i = 0; i < 4; i += 1) {
    out[i] = fourcc.charCodeAt(i);
  }
  new DataView(out.buffer, out.byteOffset, out.byteLength).setUint32(4, data.byteLength, true);
  out.set(data, 8);
  return out;
}

function buildWebpContainer(chunks: Uint8Array[], trailing?: Uint8Array): Uint8Array {
  const body = concatBytes(...chunks);
  const header = new Uint8Array(12);
  header.set(enc.encode('RIFF'), 0);
  new DataView(header.buffer).setUint32(4, 4 + body.byteLength, true);
  header.set(enc.encode('WEBP'), 8);
  return trailing ? concatBytes(header, body, trailing) : concatBytes(header, body);
}

const VALID_VP8_PAYLOAD = Uint8Array.of(
  0x30, 0x01, 0x00, // keyframe tag (bit 0 = 0, show_frame = 1)
  0x9d, 0x01, 0x2a, // VP8 start code
  0x10, 0x00, // width = 16
  0x08, 0x00, // height = 8
  0x00, 0x34, 0x25, 0xa4, 0x00, 0x03, 0x70, 0x00, 0xfe, 0xfb, 0x94, 0x00, 0x00, 0x00, 0x00, 0x00,
);
// 11-byte odd-length VP8L payload to exercise RIFF even-byte padding.
const VALID_VP8L_PAYLOAD = Uint8Array.of(0x2f, 0x0f, 0xc0, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00);

function buildVp8xPayload(flags: number, width = 16, height = 8): Uint8Array {
  const out = new Uint8Array(10);
  out[0] = flags;
  const w = width - 1;
  const h = height - 1;
  out[4] = w & 0xff;
  out[5] = (w >> 8) & 0xff;
  out[6] = (w >> 16) & 0xff;
  out[7] = h & 0xff;
  out[8] = (h >> 8) & 0xff;
  out[9] = (h >> 16) & 0xff;
  return out;
}

describe('stripSiteLogPhotoMetadata (#12339)', () => {
  describe('JPEG', () => {
    it('strips GPS EXIF, device model, XMP, IPTC, APP12, COM, and trailing bytes while preserving Orientation 6', () => {
      const exifApp1 = buildExifApp1({
        endian: 'II',
        orientation: 6,
        make: 'Apple',
        model: 'iPhone 16 Pro',
        gpsText: 'GPS_LAT_10.7769_LON_106.7009_HOME',
      });
      const xmpApp1 = jpegSegment(
        0xe1,
        enc.encode('http://ns.adobe.com/xap/1.0/\0<x:xmpmeta>SECRET_XMP_DEVICE_SERIAL</x:xmpmeta>'),
      );
      const iptcApp13 = jpegSegment(0xed, enc.encode('Photoshop 3.0\0SECRET_IPTC_AUTHOR'));
      const duckyApp12 = jpegSegment(0xec, enc.encode('Ducky\0SECRET_APP12'));
      const comSeg = jpegSegment(0xfe, enc.encode('SECRET_JPEG_COMMENT'));
      const trailing = enc.encode('TRAILING_MOTION_PHOTO_GPS_DATA');

      const raw = buildMinimalJpeg({
        width: 16,
        height: 8,
        preSofSegments: [xmpApp1, exifApp1, iptcApp13, duckyApp12, comSeg],
        trailingBytes: trailing,
      });

      const cleaned = stripSiteLogPhotoMetadata(raw, 'image/jpeg');

      expect(cleaned[0]).toBe(0xff);
      expect(cleaned[1]).toBe(0xd8);
      expect(cleaned[cleaned.byteLength - 2]).toBe(0xff);
      expect(cleaned[cleaned.byteLength - 1]).toBe(0xd9);

      for (const secret of [
        'GPS_LAT_10.7769_LON_106.7009_HOME',
        'Apple',
        'iPhone 16 Pro',
        'SECRET_XMP_DEVICE_SERIAL',
        'xmpmeta',
        'Photoshop',
        'SECRET_IPTC_AUTHOR',
        'SECRET_APP12',
        'SECRET_JPEG_COMMENT',
        'TRAILING_MOTION_PHOTO_GPS_DATA',
      ]) {
        expect(containsAscii(cleaned, secret)).toBe(false);
      }

      // Orientation 6 is preserved in a single minimal 36-byte APP1 segment.
      expect(readJpegExifOrientation(cleaned)).toBe(6);
      const app1s = listJpegMarkers(cleaned).filter((m) => m.marker === 0xe1);
      expect(app1s).toEqual([{ marker: 0xe1, segmentLength: 36 }]);
    });

    it('emits no APP1 for orientation 1 and preserves orientations 2..8 in both II and MM endianness', () => {
      for (const endian of ['II', 'MM'] as const) {
        const upright = buildMinimalJpeg({
          preSofSegments: [buildExifApp1({ endian, orientation: 1, gpsText: 'GPS_UPRIGHT_SECRET' })],
        });
        const cleanedUpright = stripSiteLogPhotoMetadata(upright, 'image/jpeg');
        expect(containsAscii(cleanedUpright, 'GPS_UPRIGHT_SECRET')).toBe(false);
        expect(readJpegExifOrientation(cleanedUpright)).toBeNull();
        expect(listJpegMarkers(cleanedUpright).some((m) => m.marker === 0xe1)).toBe(false);

        for (const orientation of [2, 3, 4, 5, 6, 7, 8] as const satisfies readonly ExifOrientation[]) {
          const input = buildMinimalJpeg({
            preSofSegments: [buildExifApp1({ endian, orientation, gpsText: `GPS_O${orientation}` })],
          });
          const cleaned = stripSiteLogPhotoMetadata(input, 'image/jpeg');
          expect(containsAscii(cleaned, `GPS_O${orientation}`)).toBe(false);
          expect(readJpegExifOrientation(cleaned)).toBe(orientation);
        }
      }
    });

    it('preserves ICC_PROFILE APP2, Adobe APP14, and thumbnail-free JFIF APP0 while dropping MPF APP2 and JFXX thumbnails', () => {
      // JFIF APP0 with a 2x2 embedded RGB thumbnail (12 thumbnail bytes).
      const jfifWithThumb = new Uint8Array(14 + 12);
      jfifWithThumb.set(enc.encode('JFIF\0'), 0);
      jfifWithThumb[5] = 1;
      jfifWithThumb[6] = 1;
      jfifWithThumb[12] = 2; // Xthumbnail
      jfifWithThumb[13] = 2; // Ythumbnail
      jfifWithThumb.set(enc.encode('THUMB_SECRET'), 14);

      const jfxxThumb = jpegSegment(0xe0, enc.encode('JFXX\0\x10EMBEDDED_JFXX_THUMB'));
      const iccApp2 = jpegSegment(0xe2, concatBytes(enc.encode('ICC_PROFILE\0'), Uint8Array.of(1, 1, 0x44, 0x50, 0x33)));
      const mpfApp2 = jpegSegment(0xe2, enc.encode('MPF\0SECRET_MULTI_PICTURE_THUMB'));
      const adobeApp14 = jpegSegment(0xee, concatBytes(enc.encode('Adobe'), Uint8Array.of(0, 100, 0, 0, 0, 0, 2)));

      const raw = buildMinimalJpeg({
        preSofSegments: [jpegSegment(0xe0, jfifWithThumb), jfxxThumb, iccApp2, mpfApp2, adobeApp14],
      });
      const cleaned = stripSiteLogPhotoMetadata(raw, 'image/jpeg');

      expect(containsAscii(cleaned, 'THUMB_SECRET')).toBe(false);
      expect(containsAscii(cleaned, 'EMBEDDED_JFXX_THUMB')).toBe(false);
      expect(containsAscii(cleaned, 'SECRET_MULTI_PICTURE_THUMB')).toBe(false);
      expect(containsAscii(cleaned, 'JFIF\0')).toBe(true);
      expect(containsAscii(cleaned, 'ICC_PROFILE\0')).toBe(true);
      expect(containsAscii(cleaned, 'Adobe')).toBe(true);

      const markers = listJpegMarkers(cleaned);
      expect(markers.filter((m) => m.marker === 0xe0)).toEqual([{ marker: 0xe0, segmentLength: 18 }]);
      expect(markers.filter((m) => m.marker === 0xe2)).toHaveLength(1);
      expect(markers.filter((m) => m.marker === 0xee)).toHaveLength(1);
    });

    it('handles progressive multi-scan JPEGs and strips metadata placed between scans', () => {
      const raw = buildMinimalJpeg({
        progressive: true,
        preSofSegments: [buildExifApp1({ endian: 'MM', orientation: 8, gpsText: 'GPS_PROGRESSIVE' })],
        betweenScansSegments: [jpegSegment(0xfe, enc.encode('SECRET_BETWEEN_SCANS'))],
      });
      const cleaned = stripSiteLogPhotoMetadata(raw, 'image/jpeg');
      expect(containsAscii(cleaned, 'GPS_PROGRESSIVE')).toBe(false);
      expect(containsAscii(cleaned, 'SECRET_BETWEEN_SCANS')).toBe(false);
      expect(readJpegExifOrientation(cleaned)).toBe(8);
      const markers = listJpegMarkers(cleaned);
      expect(markers.filter((m) => m.marker === 0xda)).toHaveLength(2);
      expect(markers.at(-1)?.marker).toBe(0xd9);
    });

    it('fails closed with 415 on malformed or truncated JPEGs', () => {
      const valid = buildMinimalJpeg();
      // Truncated before EOI
      expectUnsupportedImage(() => stripSiteLogPhotoMetadata(valid.subarray(0, valid.byteLength - 2), 'image/jpeg'));
      // Missing SOF / SOS (empty SOI + EOI)
      expectUnsupportedImage(() => stripSiteLogPhotoMetadata(Uint8Array.of(0xff, 0xd8, 0xff, 0xd9), 'image/jpeg'));
      // Truncated segment length
      expectUnsupportedImage(() =>
        stripSiteLogPhotoMetadata(Uint8Array.of(0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46), 'image/jpeg'),
      );
      // Unknown reserved marker 0xFF 0xF5
      expectUnsupportedImage(() =>
        stripSiteLogPhotoMetadata(
          buildMinimalJpeg({ preSofSegments: [jpegSegment(0xf5, Uint8Array.of(1, 2, 3))] }),
          'image/jpeg',
        ),
      );
      // Repeated SOI
      expectUnsupportedImage(() =>
        stripSiteLogPhotoMetadata(Uint8Array.of(0xff, 0xd8, 0xff, 0xd8, 0xff, 0xd9), 'image/jpeg'),
      );
    });
  });

  describe('PNG', () => {
    it('strips eXIf, tEXt, iTXt, zTXt, tIME, and trailing bytes while keeping rendering and HDR color chunks intact', () => {
      const srgb = pngChunk('sRGB', Uint8Array.of(0));
      const cicp = pngChunk('cICP', Uint8Array.of(9, 16, 0, 1));
      const mdcv = pngChunk('mDCV', new Uint8Array(24));
      const clli = pngChunk('cLLI', new Uint8Array(8));
      const phys = pngChunk('pHYs', Uint8Array.of(0, 0, 0x0b, 0x13, 0, 0, 0x0b, 0x13, 1));
      const exif = pngChunk('eXIf', enc.encode('MM\0*GPS_PNG_HOME_ADDR_IPHONE16'));
      const text = pngChunk('tEXt', enc.encode('Author\0SECRET_PNG_TEXT_AUTHOR'));
      const itxt = pngChunk('iTXt', enc.encode('XML:com.adobe.xmp\0\0\0\0\0<x:xmpmeta>SECRET_PNG_XMP</x:xmpmeta>'));
      const ztxt = pngChunk('zTXt', enc.encode('Comment\0\0SECRET_ZTXT_PAYLOAD'));
      const time = pngChunk('tIME', Uint8Array.of(0x07, 0xea, 12, 24, 10, 30, 0));
      const trailing = enc.encode('TRAILING_PNG_GPS_SECRET');

      const raw = buildTestPng([srgb, cicp, mdcv, clli, phys, exif, text, itxt, ztxt, time], trailing);
      const cleaned = stripSiteLogPhotoMetadata(raw, 'image/png');

      expect(listPngChunkTypes(cleaned)).toEqual(['IHDR', 'sRGB', 'cICP', 'mDCV', 'cLLI', 'pHYs', 'IDAT', 'IEND']);
      expect(readPngIhdrDims(cleaned)).toEqual({ width: 16, height: 8 });
      for (const secret of [
        'GPS_PNG_HOME_ADDR_IPHONE16',
        'SECRET_PNG_TEXT_AUTHOR',
        'SECRET_PNG_XMP',
        'SECRET_ZTXT_PAYLOAD',
        'TRAILING_PNG_GPS_SECRET',
      ]) {
        expect(containsAscii(cleaned, secret)).toBe(false);
      }
    });

    it('fails closed with 415 on truncated, corrupted-CRC, or unknown-critical-chunk PNGs', () => {
      const valid = buildTestPng();
      // Truncated
      expectUnsupportedImage(() => stripSiteLogPhotoMetadata(valid.subarray(0, 24), 'image/png'));
      // Corrupted CRC on IHDR
      const badCrc = new Uint8Array(valid);
      badCrc[32] = (badCrc[32]! ^ 0xff) & 0xff;
      expectUnsupportedImage(() => stripSiteLogPhotoMetadata(badCrc, 'image/png'));
      // Missing IDAT
      const noIdat = concatBytes(
        Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a),
        valid.subarray(8, 33),
        pngChunk('IEND', new Uint8Array(0)),
      );
      expectUnsupportedImage(() => stripSiteLogPhotoMetadata(noIdat, 'image/png'));
      // Unknown critical chunk (uppercase first byte)
      const unknownCritical = buildTestPng([pngChunk('FOOB', Uint8Array.of(1, 2, 3))]);
      expectUnsupportedImage(() => stripSiteLogPhotoMetadata(unknownCritical, 'image/png'));
    });
  });

  describe('WebP', () => {
    it('strips EXIF, XMP, unknown chunks, and trailing bytes from VP8X, clears EXIF/XMP flags, and updates RIFF size', () => {
      const vp8x = riffChunk('VP8X', buildVp8xPayload(0x2c, 16, 8)); // ICC(0x20) | EXIF(0x08) | XMP(0x04)
      const iccp = riffChunk('ICCP', Uint8Array.of(1, 2, 3, 4, 5)); // odd size to verify pad preservation
      const vp8 = riffChunk('VP8 ', VALID_VP8_PAYLOAD);
      const exif = riffChunk('EXIF', enc.encode('MM\0*GPS_WEBP_COORDS_DEVICE_PIXEL'));
      const xmp = riffChunk('XMP ', enc.encode('<x:xmpmeta>SECRET_WEBP_XMP</x:xmpmeta>'));
      const unknownMeta = riffChunk('META', enc.encode('SECRET_UNKNOWN_CHUNK'));
      const trailing = enc.encode('TRAILING_WEBP_SECRET');

      const raw = buildWebpContainer([vp8x, iccp, vp8, exif, xmp, unknownMeta], trailing);
      const cleaned = stripSiteLogPhotoMetadata(raw, 'image/webp');

      for (const secret of [
        'GPS_WEBP_COORDS_DEVICE_PIXEL',
        'SECRET_WEBP_XMP',
        'SECRET_UNKNOWN_CHUNK',
        'TRAILING_WEBP_SECRET',
      ]) {
        expect(containsAscii(cleaned, secret)).toBe(false);
      }

      const view = new DataView(cleaned.buffer, cleaned.byteOffset, cleaned.byteLength);
      expect(view.getUint32(4, true)).toBe(cleaned.byteLength - 8);
      // VP8X flags byte at offset 20 (12 RIFF header + 8 VP8X chunk header): ICC (0x20) retained, EXIF/XMP (0x0c) cleared.
      expect(cleaned[20]).toBe(0x20);
      expect(readWebpExifOrientation(cleaned)).toBeNull();
      expect(readWebpCanvasDims(cleaned)).toEqual({ width: 16, height: 8 });
    });

    it('preserves WebP EXIF orientation 2..8 (raw TIFF and Exif\\0\\0 prefix) while stripping GPS, Make/Model, and XMP', () => {
      for (const prefixExif of [false, true]) {
        for (const endian of ['II', 'MM'] as const) {
          const tiff = buildExifTiff({
            endian,
            orientation: 6,
            make: 'Google',
            model: 'Pixel 10 Pro',
            gpsText: 'GPS_WEBP_ORIENT6_HOME',
          });
          const exifPayload = prefixExif ? concatBytes(enc.encode('Exif\0\0'), tiff) : tiff;
          const vp8x = riffChunk('VP8X', buildVp8xPayload(0x2c, 16, 8)); // ICC | EXIF | XMP
          const iccp = riffChunk('ICCP', Uint8Array.of(1, 2, 3, 4, 5)); // odd-sized chunk to verify even RIFF padding
          const vp8l = riffChunk('VP8L', VALID_VP8L_PAYLOAD); // odd-sized chunk to verify even RIFF padding
          const exif = riffChunk('EXIF', exifPayload);
          const xmp = riffChunk('XMP ', enc.encode('<x:xmpmeta>SECRET_WEBP_ORIENT_XMP</x:xmpmeta>'));

          const raw = buildWebpContainer([vp8x, iccp, vp8l, exif, xmp]);
          const cleaned = stripSiteLogPhotoMetadata(raw, 'image/webp');

          for (const secret of ['GPS_WEBP_ORIENT6_HOME', 'Google', 'Pixel 10 Pro', 'SECRET_WEBP_ORIENT_XMP', 'xmpmeta']) {
            expect(containsAscii(cleaned, secret)).toBe(false);
          }

          const view = new DataView(cleaned.buffer, cleaned.byteOffset, cleaned.byteLength);
          expect(view.getUint32(4, true)).toBe(cleaned.byteLength - 8);
          expect(cleaned.byteLength % 2).toBe(0);
          // ICC (0x20) and EXIF (0x08) flags set; XMP (0x04) flag cleared.
          expect(cleaned[20]).toBe(0x28);
          expect(readWebpExifOrientation(cleaned)).toBe(6);
          expect(listWebpChunks(cleaned)).toEqual([
            { fourcc: 'VP8X', size: 10 },
            { fourcc: 'ICCP', size: 5 },
            { fourcc: 'VP8L', size: VALID_VP8L_PAYLOAD.byteLength },
            { fourcc: 'EXIF', size: 26 },
          ]);
        }
      }

      // Orientation 1 drops the EXIF chunk completely and clears the VP8X EXIF flag.
      const uprightTiff = buildExifTiff({ endian: 'II', orientation: 1, gpsText: 'GPS_WEBP_ORIENT1_SECRET' });
      const uprightRaw = buildWebpContainer([
        riffChunk('VP8X', buildVp8xPayload(0x08, 16, 8)),
        riffChunk('VP8 ', VALID_VP8_PAYLOAD),
        riffChunk('EXIF', uprightTiff),
      ]);
      const uprightClean = stripSiteLogPhotoMetadata(uprightRaw, 'image/webp');
      expect(containsAscii(uprightClean, 'GPS_WEBP_ORIENT1_SECRET')).toBe(false);
      expect(uprightClean[20]).toBe(0x00);
      expect(readWebpExifOrientation(uprightClean)).toBeNull();
      expect(listWebpChunks(uprightClean).some((c) => c.fourcc === 'EXIF')).toBe(false);
    });

    it('handles simple VP8 and odd-sized VP8L containers and strips trailing bytes', () => {
      const vp8Raw = buildWebpContainer([riffChunk('VP8 ', VALID_VP8_PAYLOAD)], enc.encode('TRAILING_VP8_GPS'));
      const vp8Clean = stripSiteLogPhotoMetadata(vp8Raw, 'image/webp');
      expect(containsAscii(vp8Clean, 'TRAILING_VP8_GPS')).toBe(false);
      expect(new DataView(vp8Clean.buffer, vp8Clean.byteOffset, vp8Clean.byteLength).getUint32(4, true)).toBe(
        vp8Clean.byteLength - 8,
      );
      expect(readWebpCanvasDims(vp8Clean)).toEqual({ width: 16, height: 8 });

      const vp8lRaw = buildWebpContainer([riffChunk('VP8L', VALID_VP8L_PAYLOAD)], enc.encode('TRAILING_VP8L_GPS'));
      const vp8lClean = stripSiteLogPhotoMetadata(vp8lRaw, 'image/webp');
      expect(containsAscii(vp8lClean, 'TRAILING_VP8L_GPS')).toBe(false);
      expect(new DataView(vp8lClean.buffer, vp8lClean.byteOffset, vp8lClean.byteLength).getUint32(4, true)).toBe(
        vp8lClean.byteLength - 8,
      );
      expect(vp8lClean.byteLength % 2).toBe(0);
    });

    it('fails closed with 415 on malformed WebP or EXIF smuggled inside ANMF', () => {
      // Truncated RIFF
      expectUnsupportedImage(() =>
        stripSiteLogPhotoMetadata(
          Uint8Array.of(0x52, 0x49, 0x46, 0x46, 0x40, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20),
          'image/webp',
        ),
      );
      // Header-only VP8 (10 bytes, zero bitstream data) and header-only VP8L (5 bytes)
      expectUnsupportedImage(() =>
        stripSiteLogPhotoMetadata(
          buildWebpContainer([riffChunk('VP8 ', VALID_VP8_PAYLOAD.subarray(0, 10))]),
          'image/webp',
        ),
      );
      expectUnsupportedImage(() =>
        stripSiteLogPhotoMetadata(
          buildWebpContainer([riffChunk('VP8L', VALID_VP8L_PAYLOAD.subarray(0, 5))]),
          'image/webp',
        ),
      );
      // VP8X with no image payload (only EXIF)
      const noImage = buildWebpContainer([
        riffChunk('VP8X', buildVp8xPayload(0x08)),
        riffChunk('EXIF', enc.encode('GPS_ONLY')),
      ]);
      expectUnsupportedImage(() => stripSiteLogPhotoMetadata(noImage, 'image/webp'));

      // ANMF smuggling an EXIF sub-chunk
      const anmfHeader = new Uint8Array(16);
      const smuggledAnmf = riffChunk(
        'ANMF',
        concatBytes(anmfHeader, riffChunk('VP8L', VALID_VP8L_PAYLOAD), riffChunk('EXIF', enc.encode('SMUGGLED_GPS'))),
      );
      const animWithSmuggledExif = buildWebpContainer([
        riffChunk('VP8X', buildVp8xPayload(0x02)),
        riffChunk('ANIM', new Uint8Array(6)),
        smuggledAnmf,
      ]);
      expectUnsupportedImage(() => stripSiteLogPhotoMetadata(animWithSmuggledExif, 'image/webp'));
    });
  });
});
