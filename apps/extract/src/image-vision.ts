// SPDX-License-Identifier: AGPL-3.0-only
// Prepares a PNG, JPEG or WebP for a vision model (#13114 Phase 2): the container is rebuilt from an allow-list of the parts a
// decoder needs, so EXIF, GPS, XMP, IPTC, comments, colour profiles, embedded thumbnails and anything after the image's end
// never leave Ludy. Pixels are copied, not decoded: the sandbox ships no image codec, so an image over the pixel or byte
// limits is refused here and the turn falls back to text. apps/kernel/src/image-metadata-strip.ts does the like for other uploads,
// in the kernel; this one runs in the sandbox and also refuses what a model cannot read. Memory-only: no disk, no child process, no network.
import { EXTRACT_LIMITS, type ImageVisionResult } from '@ludy/extract-contract';

export class ImageVisionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ImageVisionError';
  }
}

interface Cleaned {
  mimeType: ImageVisionResult['mimeType'];
  width: number;
  height: number;
  parts: Uint8Array[];
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const PNG_KEPT = new Set(['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND']);

const view = (bytes: Uint8Array): DataView => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
const ascii = (bytes: Uint8Array, at: number, length: number): string => String.fromCharCode(...bytes.subarray(at, at + length));

function assertDimensions(width: number, height: number): void {
  if (width < 1 || height < 1) throw new ImageVisionError('Ảnh có kích thước không hợp lệ');
  if (width > EXTRACT_LIMITS.maxVisionImageEdge || height > EXTRACT_LIMITS.maxVisionImageEdge || width * height > EXTRACT_LIMITS.maxVisionImagePixels) {
    throw new ImageVisionError('Ảnh vượt giới hạn điểm ảnh cho phép');
  }
}

function cleanPng(bytes: Uint8Array): Cleaned {
  const data = view(bytes);
  const parts: Uint8Array[] = [bytes.subarray(0, 8)];
  let at = 8;
  let width = 0;
  let height = 0;
  let sawHeader = false;
  let sawPixels = false;
  while (at + 12 <= bytes.byteLength) {
    const length = data.getUint32(at, false);
    if (length > bytes.byteLength - at - 12) throw new ImageVisionError('Ảnh PNG bị cắt cụt');
    const type = ascii(bytes, at + 4, 4);
    const end = at + 12 + length;
    if (!sawHeader) {
      if (type !== 'IHDR' || length !== 13) throw new ImageVisionError('Ảnh PNG thiếu phần đầu');
      width = data.getUint32(at + 8, false);
      height = data.getUint32(at + 12, false);
      assertDimensions(width, height);
      sawHeader = true;
    } else if (type === 'IHDR') {
      throw new ImageVisionError('Ảnh PNG có hai phần đầu');
    }
    if (type === 'IDAT') sawPixels = true;
    if (PNG_KEPT.has(type)) parts.push(bytes.subarray(at, end));
    if (type === 'IEND') {
      if (!sawPixels || length !== 0) throw new ImageVisionError('Ảnh PNG không có dữ liệu điểm ảnh');
      return { mimeType: 'image/png', width, height, parts };
    }
    at = end;
  }
  throw new ImageVisionError('Ảnh PNG bị cắt cụt');
}

// The orientation (2 to 8) a phone wrote into the EXIF block, else null. Read so that a photo does not reach the model on its side; nothing else of the block is used.
function exifOrientation(segment: Uint8Array): number | null {
  if (segment.byteLength < 14 || ascii(segment, 0, 6) !== 'Exif\0\0') return null;
  const tiff = segment.subarray(6);
  const data = view(tiff);
  const order = ascii(tiff, 0, 2);
  if (order !== 'II' && order !== 'MM') return null;
  const little = order === 'II';
  if (data.getUint16(2, little) !== 42) return null;
  const ifd = data.getUint32(4, little);
  if (ifd + 2 > tiff.byteLength) return null;
  const count = data.getUint16(ifd, little);
  for (let i = 0; i < count; i += 1) {
    const entry = ifd + 2 + i * 12;
    if (entry + 12 > tiff.byteLength) return null;
    if (data.getUint16(entry, little) !== 0x0112) continue;
    const value = data.getUint16(entry + 8, little);
    return data.getUint16(entry + 2, little) === 3 && value >= 2 && value <= 8 ? value : null;
  }
  return null;
}

// A new EXIF block that holds the orientation and nothing else.
function orientationSegment(orientation: number): Uint8Array {
  return new Uint8Array([
    0xff, 0xe1, 0x00, 0x22, 0x45, 0x78, 0x69, 0x66, 0x00, 0x00, 0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08,
    0x00, 0x01, 0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, orientation, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  ]);
}

function cleanJpeg(bytes: Uint8Array): Cleaned {
  const data = view(bytes);
  const body: Uint8Array[] = [];
  let orientation: number | null = null;
  let width = 0;
  let height = 0;
  let sawFrame = false;
  let sawScan = false;
  let at = 2;
  while (at < bytes.byteLength) {
    if (bytes[at] !== 0xff) throw new ImageVisionError('Ảnh JPEG bị hỏng');
    while (bytes[at + 1] === 0xff) at += 1; // Fill bytes before a marker.
    const marker = bytes[at + 1];
    if (marker === undefined) break;
    if (marker === 0xd9) {
      if (!sawFrame || !sawScan) throw new ImageVisionError('Ảnh JPEG không có dữ liệu điểm ảnh');
      const head = [bytes.subarray(0, 2), ...(orientation === null ? [] : [orientationSegment(orientation)])];
      return { mimeType: 'image/jpeg', width, height, parts: [...head, ...body, bytes.subarray(at, at + 2)] };
    }
    if (at + 4 > bytes.byteLength) break;
    const length = data.getUint16(at + 2, false);
    const end = at + 2 + length;
    if (length < 2 || end > bytes.byteLength) break;
    const segment = bytes.subarray(at + 4, end);
    let keep = false;
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      // Baseline, extended and progressive frames only: what every vision model reads.
      if (sawFrame || segment.byteLength < 6) throw new ImageVisionError('Ảnh JPEG có khung không hợp lệ');
      height = data.getUint16(at + 5, false);
      width = data.getUint16(at + 7, false);
      assertDimensions(width, height);
      sawFrame = true;
      keep = true;
    } else if (marker === 0xc4 || marker === 0xdb || marker === 0xdd) {
      keep = true; // Huffman tables, quantization tables, restart interval.
    } else if (marker === 0xee && segment.byteLength === 12 && ascii(segment, 0, 5) === 'Adobe') {
      keep = true; // The colour transform of CMYK and some RGB files: 12 fixed bytes, no text.
    } else if (marker === 0xe1) {
      orientation ??= exifOrientation(segment);
    } else if (marker === 0xda) {
      if (!sawFrame) throw new ImageVisionError('Ảnh JPEG thiếu khung');
      sawScan = true;
      // The scan's coded bytes run to the next marker that is neither a stuffed 0xFF00 nor a restart marker.
      let next = end;
      for (;;) {
        next = bytes.indexOf(0xff, next);
        if (next === -1 || next + 1 >= bytes.byteLength) throw new ImageVisionError('Ảnh JPEG bị cắt cụt');
        const code = bytes[next + 1] as number;
        if (code === 0x00 || (code >= 0xd0 && code <= 0xd7)) next += 2;
        else break;
      }
      body.push(bytes.subarray(at, next));
      at = next;
      continue;
    } else if (!((marker >= 0xe0 && marker <= 0xef) || marker === 0xfe)) {
      throw new ImageVisionError('Ảnh JPEG dùng kiểu nén không được hỗ trợ');
    }
    if (keep) body.push(bytes.subarray(at, end));
    at = end;
  }
  throw new ImageVisionError('Ảnh JPEG bị cắt cụt');
}

const uint24 = (bytes: Uint8Array, at: number): number => (bytes[at] ?? 0) | ((bytes[at + 1] ?? 0) << 8) | ((bytes[at + 2] ?? 0) << 16);

function cleanWebp(bytes: Uint8Array): Cleaned {
  const data = view(bytes);
  const riffEnd = data.getUint32(4, true) + 8;
  if (riffEnd > bytes.byteLength) throw new ImageVisionError('Ảnh WebP bị cắt cụt');
  let alpha: Uint8Array | null = null;
  let pixels: Uint8Array | null = null;
  let lossless = false;
  let width = 0;
  let height = 0;
  let at = 12;
  while (at + 8 <= riffEnd) {
    const type = ascii(bytes, at, 4);
    const length = data.getUint32(at + 4, true);
    const end = at + 8 + length + (length % 2);
    if (end > riffEnd) throw new ImageVisionError('Ảnh WebP bị cắt cụt');
    const start = at + 8;
    if (type === 'ANIM' || type === 'ANMF') throw new ImageVisionError('Không hỗ trợ ảnh WebP động');
    if (type === 'ALPH' && !pixels) alpha = bytes.subarray(at, end);
    if (type === 'VP8 ' || type === 'VP8L') {
      if (pixels) throw new ImageVisionError('Ảnh WebP có hai khung hình');
      lossless = type === 'VP8L';
      if (lossless) {
        if (length < 5 || bytes[start] !== 0x2f) throw new ImageVisionError('Ảnh WebP bị hỏng');
        const bits = data.getUint32(start + 1, true);
        width = (bits & 0x3fff) + 1;
        height = ((bits >>> 14) & 0x3fff) + 1;
      } else {
        if (length < 10 || uint24(bytes, start + 3) !== 0x2a019d) throw new ImageVisionError('Ảnh WebP bị hỏng');
        width = data.getUint16(start + 6, true) & 0x3fff;
        height = data.getUint16(start + 8, true) & 0x3fff;
      }
      assertDimensions(width, height);
      pixels = bytes.subarray(at, end);
    }
    at = end;
  }
  if (!pixels) throw new ImageVisionError('Ảnh WebP không có dữ liệu điểm ảnh');
  const chunks: Uint8Array[] = [];
  if (alpha && !lossless) {
    // A lossy image with an alpha plane needs the extended header: written anew, with the alpha flag alone.
    const header = new Uint8Array(18);
    header.set([0x56, 0x50, 0x38, 0x58, 10, 0, 0, 0, 0x10]);
    const w = width - 1;
    const h = height - 1;
    header.set([w & 0xff, (w >> 8) & 0xff, (w >> 16) & 0xff, h & 0xff, (h >> 8) & 0xff, (h >> 16) & 0xff], 12);
    chunks.push(header, alpha);
  }
  chunks.push(pixels);
  const riff = new Uint8Array(12);
  riff.set(bytes.subarray(0, 4));
  view(riff).setUint32(4, 4 + chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0), true);
  riff.set(bytes.subarray(8, 12), 8);
  return { mimeType: 'image/webp', width, height, parts: [riff, ...chunks] };
}

export function prepareImageForVision(bytes: Uint8Array): ImageVisionResult {
  let cleaned: Cleaned;
  if (PNG_SIGNATURE.every((byte, i) => bytes[i] === byte)) cleaned = cleanPng(bytes);
  else if (bytes[0] === 0xff && bytes[1] === 0xd8) cleaned = cleanJpeg(bytes);
  else if (bytes.byteLength >= 12 && ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP') cleaned = cleanWebp(bytes);
  else throw new ImageVisionError('Tệp không phải ảnh PNG, JPEG hoặc WebP');
  const image = Buffer.concat(cleaned.parts);
  if (image.byteLength > EXTRACT_LIMITS.maxVisionImageBytes) throw new ImageVisionError('Ảnh vượt giới hạn dung lượng để Vy xem trực tiếp');
  return {
    ok: true,
    kind: 'image_vision',
    mimeType: cleaned.mimeType,
    width: cleaned.width,
    height: cleaned.height,
    imageBase64: image.toString('base64'),
  };
}
