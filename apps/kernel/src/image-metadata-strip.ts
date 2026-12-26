// SPDX-License-Identifier: AGPL-3.0-only
// Zero-dependency binary metadata scrubber for site log photo uploads (#12339):
// strips EXIF/GPS/device/XMP/IPTC/comment metadata from JPEG, PNG, and WebP containers
// while preserving visual rendering data (including JPEG EXIF orientation via a minimal
// 1-tag APP1 segment) and failing closed (415) on malformed or truncated containers.
import { DomainError } from '@ludy/kernel-runtime';

export type SiteLogPhotoMime = 'image/jpeg' | 'image/png' | 'image/webp';
export type ExifOrientation = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;

const MAX_JPEG_SEGMENTS = 4096;
const MAX_PNG_CHUNKS = 8192;
const MAX_WEBP_CHUNKS = 4096;

const JPEG_SOI = Uint8Array.of(0xff, 0xd8);
const JPEG_EOI = Uint8Array.of(0xff, 0xd9);
const JPEG_TEM = Uint8Array.of(0xff, 0x01);
const PNG_SIGNATURE = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);

const PNG_ALLOWED_CHUNKS = new Set([
  'IHDR',
  'PLTE',
  'IDAT',
  'IEND',
  'tRNS',
  'gAMA',
  'cHRM',
  'sRGB',
  'iCCP',
  'cICP',
  'mDCV',
  'cLLI',
  'sBIT',
  'bKGD',
  'pHYs',
  'acTL',
  'fcTL',
  'fdAT',
]);

const WEBP_VP8X_ALLOWED_CHUNKS = new Set([
  'ICCP',
  'ANIM',
  'ANMF',
  'ALPH',
  'VP8 ',
  'VP8L',
]);

const CRC32_TABLE = (() => {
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

function invalidImage(): never {
  throw new DomainError(
    'UNSUPPORTED_FILE_TYPE',
    415,
    'Tệp ảnh công trường không hợp lệ hoặc bị hỏng',
  );
}

function crc32(bytes: Uint8Array, start: number, end: number): number {
  let crc = 0xffffffff;
  for (let i = start; i < end; i += 1) {
    crc = CRC32_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function asciiAt(bytes: Uint8Array, offset: number, expected: string): boolean {
  if (offset + expected.length > bytes.byteLength) return false;
  for (let i = 0; i < expected.length; i += 1) {
    if (bytes[offset + i] !== expected.charCodeAt(i)) return false;
  }
  return true;
}

function readAscii4(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(
    bytes[offset]!,
    bytes[offset + 1]!,
    bytes[offset + 2]!,
    bytes[offset + 3]!,
  );
}

function isAsciiLetter(byte: number): boolean {
  return (byte >= 0x41 && byte <= 0x5a) || (byte >= 0x61 && byte <= 0x7a);
}

function isPrintableAscii(byte: number): boolean {
  return byte >= 0x20 && byte <= 0x7e;
}

function concatParts(parts: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) {
    total += part.byteLength;
  }
  const out = new Uint8Array(total);
  let pos = 0;
  for (const part of parts) {
    out.set(part, pos);
    pos += part.byteLength;
  }
  return out;
}

// Reads IFD0 EXIF Orientation tag (0x0112, SHORT, count 1) from a raw TIFF block ("II" or "MM").
// Returns null if absent or malformed.
function readExifOrientationFromTiff(tiff: Uint8Array): ExifOrientation | null {
  if (tiff.byteLength < 8) return null;
  const little = tiff[0] === 0x49 && tiff[1] === 0x49;
  const big = tiff[0] === 0x4d && tiff[1] === 0x4d;
  if (!little && !big) return null;

  const view = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength);
  if (view.getUint16(2, little) !== 42) return null;
  const ifdOffset = view.getUint32(4, little);
  if (ifdOffset < 8 || ifdOffset + 2 > tiff.byteLength) return null;

  const entryCount = view.getUint16(ifdOffset, little);
  const maxEntries = Math.min(entryCount, 512, Math.floor((tiff.byteLength - (ifdOffset + 2)) / 12));
  for (let i = 0; i < maxEntries; i += 1) {
    const entry = ifdOffset + 2 + i * 12;
    if (view.getUint16(entry, little) !== 0x0112) continue;
    const fieldType = view.getUint16(entry + 2, little);
    const valueCount = view.getUint32(entry + 4, little);
    if (fieldType !== 3 || valueCount !== 1) return null;
    const value = view.getUint16(entry + 8, little);
    return value >= 1 && value <= 8 ? (value as ExifOrientation) : null;
  }
  return null;
}

// Reads IFD0 EXIF Orientation tag (0x0112, SHORT, count 1) from a JPEG APP1 payload ("Exif\0\0" + TIFF).
function readExifOrientationFromPayload(payload: Uint8Array): ExifOrientation | null {
  if (payload.byteLength < 14) return null;
  if (
    payload[0] !== 0x45 ||
    payload[1] !== 0x78 ||
    payload[2] !== 0x69 ||
    payload[3] !== 0x66 ||
    payload[4] !== 0x00 ||
    payload[5] !== 0x00
  ) {
    return null;
  }
  return readExifOrientationFromTiff(payload.subarray(6));
}

// Reads IFD0 EXIF Orientation tag from a WebP EXIF chunk payload (raw TIFF "II"/"MM" or optional "Exif\0\0" prefix).
function readExifOrientationFromWebpChunk(payload: Uint8Array): ExifOrientation | null {
  if (payload.byteLength >= 6 && asciiAt(payload, 0, 'Exif\0\0')) {
    return readExifOrientationFromTiff(payload.subarray(6));
  }
  return readExifOrientationFromTiff(payload);
}

// Builds a canonical 26-byte big-endian ("MM") TIFF block containing ONLY IFD0 tag 0x0112 (Orientation).
function buildMinimalOrientationTiff(orientation: ExifOrientation): Uint8Array {
  return Uint8Array.of(
    0x4d, 0x4d, // TIFF big-endian ("MM")
    0x00, 0x2a, // TIFF magic 42
    0x00, 0x00, 0x00, 0x08, // IFD0 offset = 8
    0x00, 0x01, // IFD0 entry count = 1
    0x01, 0x12, // tag = Orientation (0x0112)
    0x00, 0x03, // type = SHORT (3)
    0x00, 0x00, 0x00, 0x01, // count = 1
    0x00, orientation, 0x00, 0x00, // value (left-justified SHORT in 4-byte field)
    0x00, 0x00, 0x00, 0x00, // next IFD offset = 0
  );
}

// Builds a canonical 36-byte EXIF APP1 segment containing ONLY IFD0 tag 0x0112 (Orientation).
function buildMinimalOrientationApp1(orientation: ExifOrientation): Uint8Array {
  return concatParts([
    Uint8Array.of(
      0xff, 0xe1, // APP1 marker
      0x00, 0x22, // segment length = 34 (2 length bytes + 32 payload bytes)
      0x45, 0x78, 0x69, 0x66, 0x00, 0x00, // "Exif\0\0"
    ),
    buildMinimalOrientationTiff(orientation),
  ]);
}

// Builds a canonical 34-byte WebP EXIF RIFF chunk containing ONLY IFD0 tag 0x0112 (Orientation).
function buildMinimalWebpExifChunk(orientation: ExifOrientation): Uint8Array {
  const tiff = buildMinimalOrientationTiff(orientation);
  const out = new Uint8Array(8 + tiff.byteLength);
  out[0] = 0x45; // E
  out[1] = 0x58; // X
  out[2] = 0x49; // I
  out[3] = 0x46; // F
  new DataView(out.buffer, out.byteOffset, out.byteLength).setUint32(4, tiff.byteLength, true);
  out.set(tiff, 8);
  return out;
}

// Extracts EXIF orientation from a WebP VP8X container's EXIF chunk without decoding pixel data.
export function readWebpExifOrientation(bytes: Uint8Array): ExifOrientation | null {
  if (bytes.byteLength < 30 || !asciiAt(bytes, 0, 'RIFF') || !asciiAt(bytes, 8, 'WEBP')) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const riffSize = view.getUint32(4, true);
  if (riffSize < 12 || riffSize > bytes.byteLength - 8) return null;
  const riffEnd = 8 + riffSize;
  if (readAscii4(bytes, 12) !== 'VP8X' || view.getUint32(16, true) !== 10) return null;
  let offset = 30;
  for (let count = 0; offset + 8 <= riffEnd && count < MAX_WEBP_CHUNKS; count += 1) {
    const fourcc = readAscii4(bytes, offset);
    const chunkSize = view.getUint32(offset + 4, true);
    const padded = chunkSize + (chunkSize & 1);
    if (chunkSize > riffEnd - (offset + 8) || padded > riffEnd - (offset + 8)) return null;
    if (fourcc === 'EXIF') {
      const orientation = readExifOrientationFromWebpChunk(bytes.subarray(offset + 8, offset + 8 + chunkSize));
      if (orientation !== null) return orientation;
    }
    offset += 8 + padded;
  }
  return null;
}

// Extracts EXIF orientation from a JPEG buffer without decoding pixel data (used by tests and callers).
export function readJpegExifOrientation(bytes: Uint8Array): ExifOrientation | null {
  if (bytes.byteLength < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 2;
  for (let seen = 0; offset + 2 <= bytes.byteLength && seen < MAX_JPEG_SEGMENTS; seen += 1) {
    if (bytes[offset] !== 0xff) return null;
    while (offset + 2 < bytes.byteLength && bytes[offset + 1] === 0xff) offset += 1;
    const marker = bytes[offset + 1]!;
    if (marker === 0x00 || marker === 0xff || marker === 0xd9 || marker === 0xda) return null;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    if (offset + 4 > bytes.byteLength) return null;
    const segLen = view.getUint16(offset + 2, false);
    if (segLen < 2 || offset + 2 + segLen > bytes.byteLength) return null;
    if (marker === 0xe1) {
      const orientation = readExifOrientationFromPayload(bytes.subarray(offset + 4, offset + 2 + segLen));
      if (orientation !== null) return orientation;
    }
    offset += 2 + segLen;
  }
  return null;
}

function isJpegSofMarker(marker: number): boolean {
  return marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
}

function sanitizeJfifApp0(payload: Uint8Array): Uint8Array | null {
  // Keep only a thumbnail-free 14-byte JFIF header (drops JFXX thumbnails and any embedded RGB thumbnail bytes).
  if (payload.byteLength < 14 || !asciiAt(payload, 0, 'JFIF\0')) return null;
  const out = new Uint8Array(18);
  out[0] = 0xff;
  out[1] = 0xe0;
  out[2] = 0x00;
  out[3] = 0x10; // length = 16 (2 length bytes + 14 payload bytes)
  out.set(payload.subarray(0, 12), 4);
  out[16] = 0; // Xthumbnail = 0
  out[17] = 0; // Ythumbnail = 0
  return out;
}

function stripJpegMetadata(bytes: Uint8Array): Uint8Array {
  if (bytes.byteLength < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    invalidImage();
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 2;
  let orientation: ExifOrientation | null = null;
  let jfifSegment: Uint8Array | null = null;
  const keptSegments: Uint8Array[] = [];
  let sawSof = false;
  let sawSos = false;
  let sawEoi = false;

  for (let seen = 0; offset < bytes.byteLength; seen += 1) {
    if (seen >= MAX_JPEG_SEGMENTS) invalidImage();
    if (offset + 2 > bytes.byteLength || bytes[offset] !== 0xff) invalidImage();

    // Skip optional 0xFF fill bytes before a marker.
    while (offset + 2 < bytes.byteLength && bytes[offset + 1] === 0xff) {
      offset += 1;
    }
    const marker = bytes[offset + 1]!;
    if (marker === 0x00 || marker === 0xff) invalidImage();

    if (marker === 0xd9) {
      sawEoi = true;
      break;
    }

    if (marker === 0x01) {
      keptSegments.push(JPEG_TEM);
      offset += 2;
      continue;
    }

    // RST0..RST7 outside a scan or repeated SOI is invalid.
    if (marker >= 0xd0 && marker <= 0xd8) {
      invalidImage();
    }

    if (offset + 4 > bytes.byteLength) invalidImage();
    const segLen = view.getUint16(offset + 2, false);
    if (segLen < 2 || offset + 2 + segLen > bytes.byteLength) invalidImage();
    const segEnd = offset + 2 + segLen;
    const payload = bytes.subarray(offset + 4, segEnd);

    if (marker === 0xe1) {
      // APP1 (EXIF / XMP): read orientation before dropping the metadata segment.
      if (orientation === null) {
        orientation = readExifOrientationFromPayload(payload);
      }
      offset = segEnd;
      continue;
    }

    if (marker === 0xe0) {
      // APP0: keep at most one sanitized thumbnail-free JFIF header; drop JFXX/other APP0.
      if (jfifSegment === null) {
        jfifSegment = sanitizeJfifApp0(payload);
      }
      offset = segEnd;
      continue;
    }

    if (marker === 0xe2) {
      // APP2: keep ONLY ICC_PROFILE\0 color profile segments; drop MPF and all other APP2.
      if (
        payload.byteLength >= 14 &&
        asciiAt(payload, 0, 'ICC_PROFILE\0') &&
        payload[12]! >= 1 &&
        payload[13]! >= payload[12]!
      ) {
        keptSegments.push(bytes.subarray(offset, segEnd));
      }
      offset = segEnd;
      continue;
    }

    if (marker === 0xee) {
      // APP14: keep standard 12-byte Adobe color-transform marker so CMYK/YCCK/RGB colors do not shift.
      if (payload.byteLength === 12 && asciiAt(payload, 0, 'Adobe')) {
        keptSegments.push(bytes.subarray(offset, segEnd));
      }
      offset = segEnd;
      continue;
    }

    // Drop all other APP markers (APP3..APP13, APP15) and COM (0xFE) comments.
    if ((marker >= 0xe3 && marker <= 0xed) || marker === 0xef || marker === 0xfe) {
      offset = segEnd;
      continue;
    }

    if (isJpegSofMarker(marker)) {
      if (segLen < 8) invalidImage();
      const width = view.getUint16(offset + 7, false);
      const components = bytes[offset + 9]!;
      if (width < 1 || components < 1 || segLen !== 8 + components * 3) invalidImage();
      sawSof = true;
      keptSegments.push(bytes.subarray(offset, segEnd));
      offset = segEnd;
      continue;
    }

    if (marker === 0xc4 || marker === 0xcc || marker === 0xdb || marker === 0xde || marker === 0xdf) {
      keptSegments.push(bytes.subarray(offset, segEnd));
      offset = segEnd;
      continue;
    }

    if (marker === 0xdc || marker === 0xdd) {
      if (segLen !== 4) invalidImage();
      keptSegments.push(bytes.subarray(offset, segEnd));
      offset = segEnd;
      continue;
    }

    if (marker === 0xda) {
      // SOS (Start of Scan): validate header, then copy scan header + entropy-coded data up to next marker.
      if (!sawSof || segLen < 8) invalidImage();
      const ns = bytes[offset + 4]!;
      if (ns < 1 || segLen !== 6 + ns * 2) invalidImage();
      sawSos = true;

      let pos = segEnd;
      let scanEnd = -1;
      let nextMarkerOffset = -1;
      while (pos < bytes.byteLength) {
        if (bytes[pos] !== 0xff) {
          pos += 1;
          continue;
        }
        if (pos + 1 >= bytes.byteLength) invalidImage();
        const next = bytes[pos + 1]!;
        if (next === 0x00) {
          // Byte-stuffed literal 0xFF inside entropy-coded scan data.
          pos += 2;
          continue;
        }
        if (next >= 0xd0 && next <= 0xd7) {
          // Restart marker RST0..RST7 inside entropy-coded scan data.
          pos += 2;
          continue;
        }
        if (next === 0xff) {
          let mPos = pos + 1;
          while (mPos < bytes.byteLength && bytes[mPos] === 0xff) {
            mPos += 1;
          }
          if (mPos >= bytes.byteLength) invalidImage();
          const code = bytes[mPos]!;
          if (code === 0x00) invalidImage();
          if (code >= 0xd0 && code <= 0xd7) {
            pos = mPos + 1;
            continue;
          }
          scanEnd = pos;
          nextMarkerOffset = mPos - 1;
          break;
        }
        scanEnd = pos;
        nextMarkerOffset = pos;
        break;
      }
      if (scanEnd < 0 || scanEnd === segEnd) invalidImage();
      keptSegments.push(bytes.subarray(offset, scanEnd));
      offset = nextMarkerOffset;
      continue;
    }

    // Fail closed on unknown/reserved markers.
    invalidImage();
  }

  if (!sawEoi || !sawSof || !sawSos) {
    invalidImage();
  }

  const parts: Uint8Array[] = [JPEG_SOI];
  if (jfifSegment !== null) {
    parts.push(jfifSegment);
  }
  if (orientation !== null && orientation >= 2 && orientation <= 8) {
    parts.push(buildMinimalOrientationApp1(orientation));
  }
  for (const segment of keptSegments) {
    parts.push(segment);
  }
  parts.push(JPEG_EOI);
  return concatParts(parts);
}

function stripPngMetadata(bytes: Uint8Array): Uint8Array {
  if (bytes.byteLength < 8) invalidImage();
  for (let i = 0; i < PNG_SIGNATURE.length; i += 1) {
    if (bytes[i] !== PNG_SIGNATURE[i]) invalidImage();
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const parts: Uint8Array[] = [PNG_SIGNATURE];
  let offset = 8;
  let chunkIndex = 0;
  let sawIhdr = false;
  let sawIdat = false;
  let sawIend = false;

  while (offset < bytes.byteLength) {
    if (chunkIndex >= MAX_PNG_CHUNKS) invalidImage();
    if (offset + 12 > bytes.byteLength) invalidImage();

    const length = view.getUint32(offset, false);
    if (length > 0x7fffffff || length > bytes.byteLength - (offset + 12)) {
      invalidImage();
    }

    const typeOffset = offset + 4;
    for (let i = 0; i < 4; i += 1) {
      if (!isAsciiLetter(bytes[typeOffset + i]!)) invalidImage();
    }
    const type = readAscii4(bytes, typeOffset);
    const dataOffset = offset + 8;
    const crcOffset = dataOffset + length;
    const chunkEnd = crcOffset + 4;

    const expectedCrc = view.getUint32(crcOffset, false);
    if (crc32(bytes, typeOffset, crcOffset) !== expectedCrc) {
      invalidImage();
    }

    if (chunkIndex === 0) {
      if (type !== 'IHDR' || length !== 13) invalidImage();
      const width = view.getUint32(dataOffset, false);
      const height = view.getUint32(dataOffset + 4, false);
      if (width < 1 || width > 0x7fffffff || height < 1 || height > 0x7fffffff) invalidImage();
      sawIhdr = true;
    } else if (type === 'IHDR') {
      invalidImage();
    }

    if (type === 'IDAT') {
      sawIdat = true;
    }

    if (type === 'IEND') {
      if (length !== 0) invalidImage();
      parts.push(bytes.subarray(offset, chunkEnd));
      sawIend = true;
      // Stop immediately at IEND to drop any trailing bytes.
      break;
    }

    if (PNG_ALLOWED_CHUNKS.has(type)) {
      parts.push(bytes.subarray(offset, chunkEnd));
    } else {
      // Unknown critical chunks (uppercase first byte) cannot be safely stripped.
      const isCritical = (bytes[typeOffset]! & 0x20) === 0;
      if (isCritical) invalidImage();
    }

    offset = chunkEnd;
    chunkIndex += 1;
  }

  if (!sawIhdr || !sawIdat || !sawIend) {
    invalidImage();
  }

  return concatParts(parts);
}

function validateVp8Payload(bytes: Uint8Array, dataOffset: number, size: number): void {
  // Require 10-byte VP8 uncompressed keyframe header plus at least 1 byte of compressed frame data.
  if (size <= 10) invalidImage();
  // VP8 intra keyframe: bit 0 of frame tag is 0, followed by 3-byte start code 9D 01 2A.
  if (
    (bytes[dataOffset]! & 1) !== 0 ||
    bytes[dataOffset + 3] !== 0x9d ||
    bytes[dataOffset + 4] !== 0x01 ||
    bytes[dataOffset + 5] !== 0x2a
  ) {
    invalidImage();
  }
  const width = (bytes[dataOffset + 6]! | (bytes[dataOffset + 7]! << 8)) & 0x3fff;
  const height = (bytes[dataOffset + 8]! | (bytes[dataOffset + 9]! << 8)) & 0x3fff;
  if (width < 1 || height < 1) invalidImage();
}

function validateVp8lPayload(bytes: Uint8Array, dataOffset: number, size: number): void {
  // Require 5-byte VP8L header (0x2F signature + 4-byte image size/flags) plus compressed bitstream data.
  if (size <= 5 || bytes[dataOffset] !== 0x2f) {
    invalidImage();
  }
}

function validateAnmfPayload(bytes: Uint8Array, view: DataView, dataOffset: number, size: number): void {
  if (size < 16) invalidImage();
  const anmfEnd = dataOffset + size;
  let subOffset = dataOffset + 16;
  let hasFrameImage = false;

  for (let subCount = 0; subOffset < anmfEnd; subCount += 1) {
    if (subCount >= 16 || subOffset + 8 > anmfEnd) invalidImage();
    const subFourcc = readAscii4(bytes, subOffset);
    const subSize = view.getUint32(subOffset + 4, true);
    const remaining = anmfEnd - (subOffset + 8);
    if (subSize > remaining) invalidImage();

    if (subFourcc === 'VP8 ') {
      validateVp8Payload(bytes, subOffset + 8, subSize);
      hasFrameImage = true;
    } else if (subFourcc === 'VP8L') {
      validateVp8lPayload(bytes, subOffset + 8, subSize);
      hasFrameImage = true;
    } else if (subFourcc === 'ALPH') {
      if (subSize < 1) invalidImage();
    } else {
      // Fail closed on EXIF, XMP, or unknown sub-chunks hidden inside ANMF.
      invalidImage();
    }

    const subPadded = subSize + (subSize & 1);
    const step = subPadded <= remaining ? subPadded : subSize;
    subOffset += 8 + step;
  }

  if (!hasFrameImage) invalidImage();
}

function copyRiffChunk(bytes: Uint8Array, offset: number, chunkSize: number): Uint8Array {
  const pad = chunkSize & 1;
  const out = new Uint8Array(8 + chunkSize + pad);
  out.set(bytes.subarray(offset, offset + 8 + chunkSize), 0);
  return out;
}

function writeRiffHeader(riffBodySize: number): Uint8Array {
  const header = new Uint8Array(12);
  header[0] = 0x52; // R
  header[1] = 0x49; // I
  header[2] = 0x46; // F
  header[3] = 0x46; // F
  new DataView(header.buffer, header.byteOffset, header.byteLength).setUint32(4, riffBodySize, true);
  header[8] = 0x57; // W
  header[9] = 0x45; // E
  header[10] = 0x42; // B
  header[11] = 0x50; // P
  return header;
}

function stripWebpMetadata(bytes: Uint8Array): Uint8Array {
  if (bytes.byteLength < 20 || !asciiAt(bytes, 0, 'RIFF') || !asciiAt(bytes, 8, 'WEBP')) {
    invalidImage();
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const riffSize = view.getUint32(4, true);
  if (riffSize < 12 || riffSize > bytes.byteLength - 8) {
    invalidImage();
  }
  const riffEnd = 8 + riffSize;

  const firstFourcc = readAscii4(bytes, 12);
  const firstSize = view.getUint32(16, true);
  const firstPad = firstSize & 1;
  const firstPadded = firstSize + firstPad;
  if (firstSize > riffEnd - 20 || firstPadded > riffEnd - 20) {
    invalidImage();
  }

  if (firstFourcc === 'VP8 ' || firstFourcc === 'VP8L') {
    if (firstFourcc === 'VP8 ') {
      validateVp8Payload(bytes, 20, firstSize);
    } else {
      validateVp8lPayload(bytes, 20, firstSize);
    }
    const chunk = copyRiffChunk(bytes, 12, firstSize);
    const riffBodySize = 4 + chunk.byteLength;
    return concatParts([writeRiffHeader(riffBodySize), chunk]);
  }

  if (firstFourcc !== 'VP8X' || firstSize !== 10) {
    invalidImage();
  }

  const vp8xChunk = new Uint8Array(18);
  vp8xChunk.set(bytes.subarray(12, 30), 0);
  // Clear EXIF (bit 3, 0x08) and XMP (bit 2, 0x04) flags in VP8X payload byte 0; EXIF bit is re-enabled
  // below only when a minimal orientation-only EXIF chunk (orientations 2..8) is emitted.
  vp8xChunk[8] = vp8xChunk[8]! & ~0x0c;

  const keptChunks: Uint8Array[] = [vp8xChunk];
  let webpOrientation: ExifOrientation | null = null;
  let hasImagePayload = false;
  let offset = 30;

  for (let chunkCount = 0; offset < riffEnd; chunkCount += 1) {
    if (chunkCount >= MAX_WEBP_CHUNKS || offset + 8 > riffEnd) invalidImage();
    for (let i = 0; i < 4; i += 1) {
      if (!isPrintableAscii(bytes[offset + i]!)) invalidImage();
    }
    const fourcc = readAscii4(bytes, offset);
    const chunkSize = view.getUint32(offset + 4, true);
    const pad = chunkSize & 1;
    const padded = chunkSize + pad;
    if (chunkSize > riffEnd - (offset + 8) || padded > riffEnd - (offset + 8)) {
      invalidImage();
    }

    if (fourcc === 'VP8X') {
      invalidImage();
    }

    if (fourcc === 'EXIF') {
      if (webpOrientation === null) {
        webpOrientation = readExifOrientationFromWebpChunk(bytes.subarray(offset + 8, offset + 8 + chunkSize));
      }
      offset += 8 + padded;
      continue;
    }

    if (WEBP_VP8X_ALLOWED_CHUNKS.has(fourcc)) {
      if (fourcc === 'VP8 ') {
        validateVp8Payload(bytes, offset + 8, chunkSize);
        hasImagePayload = true;
      } else if (fourcc === 'VP8L') {
        validateVp8lPayload(bytes, offset + 8, chunkSize);
        hasImagePayload = true;
      } else if (fourcc === 'ANMF') {
        validateAnmfPayload(bytes, view, offset + 8, chunkSize);
        hasImagePayload = true;
      } else if (fourcc === 'ANIM') {
        if (chunkSize !== 6) invalidImage();
      } else if (chunkSize < 1) {
        invalidImage();
      }
      keptChunks.push(copyRiffChunk(bytes, offset, chunkSize));
    }
    // Drops XMP  and any unknown metadata chunks.

    offset += 8 + padded;
  }

  if (!hasImagePayload) {
    invalidImage();
  }

  if (webpOrientation !== null && webpOrientation >= 2 && webpOrientation <= 8) {
    vp8xChunk[8] = vp8xChunk[8]! | 0x08;
    keptChunks.push(buildMinimalWebpExifChunk(webpOrientation));
  }

  let bodyBytes = 4; // "WEBP"
  for (const chunk of keptChunks) {
    bodyBytes += chunk.byteLength;
  }
  return concatParts([writeRiffHeader(bodyBytes), ...keptChunks]);
}

export function stripSiteLogPhotoMetadata(
  bytes: Uint8Array,
  contentType: SiteLogPhotoMime,
): Uint8Array {
  if (contentType === 'image/jpeg') {
    return stripJpegMetadata(bytes);
  }
  if (contentType === 'image/png') {
    return stripPngMetadata(bytes);
  }
  if (contentType === 'image/webp') {
    return stripWebpMetadata(bytes);
  }
  invalidImage();
}
