// SPDX-License-Identifier: AGPL-3.0-only
// The logo of a quote's letterhead as the PDF writer takes it (issue #2814, plan docs/plan/crm-quotes.md section 4.6). This is the one place the writer meets a file a member supplied, so it is
// kept small and strict: it validates a JPEG's marker and scan structure plus EXIF orientation (the file goes into the PDF as it is, never re-encoded) and verifies PNG chunk CRCs before
// decoding a PNG into plain pixels, and it gives up quietly (null: the document is made without a logo) on anything it does not take. It never throws, never reads beyond the bytes it is
// given, and bounds what it allocates by the image's own size, which is capped before anything is inflated, so a small file that claims a huge picture costs nothing.
//
// Taken: a baseline, extended or progressive JPEG of one or three 8-bit components with valid quantization/Huffman tables, scans and EOI; a PNG of 8 bits per sample, not interlaced, with
// valid chunk CRCs, as gray, gray and alpha, RGB, RGBA or palette (with its transparency). Not taken, so no logo on the PDF (the page and the screen are not affected): a 16-bit or
// interlaced PNG, a PNG with a bad chunk CRC, a CMYK or lossless or arithmetic-coded or truncated JPEG, a picture over MAX_SIDE on a side or MAX_PIXELS in all (1024 and 1 Mpixel).
import { inflateSync } from 'node:zlib';
import { QUOTE_LOGO_MAX_PIXELS, QUOTE_LOGO_MAX_SIDE } from '@ludy/kernel-contract';

// The size the settings allow (the command refuses a bigger logo): a PNG is decoded on the API's thread, about 80 ms for the most this allows.
export const MAX_SIDE = QUOTE_LOGO_MAX_SIDE;
export const MAX_PIXELS = QUOTE_LOGO_MAX_PIXELS;

// EXIF orientation values 1 to 8 (1 = upright; 5 to 8 swap visual width and height).
export type ExifOrientation = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;

// What the writer embeds: the picture's raw coded size, and its colour as either a JPEG file (written as is, DCTDecode) or plain 8-bit samples (written deflated), with an optional
// 8-bit alpha plane and optional EXIF orientation.
export interface PdfImage {
  readonly width: number;
  readonly height: number;
  readonly space: 'DeviceGray' | 'DeviceRGB';
  readonly colour: { readonly kind: 'jpeg'; readonly data: Uint8Array } | { readonly kind: 'raw'; readonly data: Uint8Array };
  readonly alpha: Uint8Array | null;
  readonly orientation?: ExifOrientation;
}

const fits = (width: number, height: number): boolean => width >= 1 && height >= 1 && width <= MAX_SIDE && height <= MAX_SIDE && width * height <= MAX_PIXELS;

// Precomputed IEEE 802.3 CRC-32 table (polynomial 0xedb88320, ISO/IEC 15948 Annex D) for PNG chunk verification.
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = (CRC32_TABLE[(crc ^ (bytes[i] as number)) & 0xff] as number) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

// Reads the EXIF orientation tag (0x0112, SHORT count 1) from an APP1 segment payload, returning null if absent or not valid EXIF.
function readExifOrientation(payload: Uint8Array): ExifOrientation | null {
  // Needs 6-byte "Exif\0\0" header plus 8-byte TIFF header.
  if (payload.length < 14) return null;
  if (payload[0] !== 0x45 || payload[1] !== 0x78 || payload[2] !== 0x69 || payload[3] !== 0x66 || payload[4] !== 0x00 || payload[5] !== 0x00) return null;
  const tiff = payload.subarray(6);
  const little = tiff[0] === 0x49 && tiff[1] === 0x49;
  const big = tiff[0] === 0x4d && tiff[1] === 0x4d;
  if (!little && !big) return null;
  const view = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength);
  if (view.getUint16(2, little) !== 42) return null;
  const ifdOffset = view.getUint32(4, little);
  if (ifdOffset < 8 || ifdOffset + 2 > tiff.length) return null;
  const count = view.getUint16(ifdOffset, little);
  const maxEntries = Math.min(count, Math.floor((tiff.length - (ifdOffset + 2)) / 12));
  for (let i = 0; i < maxEntries; i++) {
    const entry = ifdOffset + 2 + i * 12;
    if (view.getUint16(entry, little) !== 0x0112) continue;
    const type = view.getUint16(entry + 2, little);
    const values = view.getUint32(entry + 4, little);
    if (type !== 3 || values !== 1) return null;
    const value = view.getUint16(entry + 8, little);
    return value >= 1 && value <= 8 ? (value as ExifOrientation) : null;
  }
  return null;
}

// A JPEG: validates the full marker stream through frame header, tables, entropy-coded scans and EOI, and extracts EXIF orientation when present.
function readJpeg(bytes: Uint8Array): PdfImage | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  const u16 = (at: number) => ((bytes[at] as number) << 8) | (bytes[at + 1] as number);
  let orientation: ExifOrientation | null = null;
  let frame: { width: number; height: number; components: 1 | 3; marker: number; compIds: Set<number> } | null = null;
  let sawDqt = false;
  let sawDht = false;
  const scannedComps = new Set<number>();
  let scans = 0;
  let ended = false;
  let at = 2;
  while (at + 2 <= bytes.length) {
    if (bytes[at] !== 0xff) return null;
    // Fill bytes before a marker.
    while (at + 2 < bytes.length && bytes[at + 1] === 0xff) at += 1;
    const marker = bytes[at + 1] as number;
    if (marker === 0x00 || marker === 0xff) return null;
    if (marker === 0xd9) {
      ended = true;
      break;
    }
    // TEM (0x01) is the only standalone marker allowed outside an entropy-coded scan.
    if (marker === 0x01) {
      at += 2;
      continue;
    }
    // RST0..RST7 outside a scan, repeated SOI, reserved markers (0x02..0xbf), unsupported SOF/DAC/JPG/hierarchical markers.
    if (
      marker < 0xc0 ||
      (marker >= 0xc3 && marker <= 0xcf && marker !== 0xc4) ||
      (marker >= 0xd0 && marker <= 0xd8) ||
      marker === 0xde ||
      marker === 0xdf ||
      (marker >= 0xf0 && marker <= 0xfd)
    ) {
      return null;
    }
    if (at + 4 > bytes.length) return null;
    const length = u16(at + 2);
    if (length < 2 || at + 2 + length > bytes.length) return null;

    if (marker === 0xe1 && orientation === null) {
      orientation = readExifOrientation(bytes.subarray(at + 4, at + 2 + length));
      at += 2 + length;
      continue;
    }

    if (marker === 0xdb) {
      // Quantization table(s): each table is 1 header byte (Pq in 0..1, Tq in 0..3) plus 64 (8-bit) or 128 (16-bit) values.
      let pos = at + 4;
      const end = at + 2 + length;
      if (pos === end) return null;
      while (pos < end) {
        const pqTq = bytes[pos] as number;
        const pq = pqTq >> 4;
        const tq = pqTq & 0x0f;
        if (pq > 1 || tq > 3) return null;
        pos += 1 + (pq === 0 ? 64 : 128);
        if (pos > end) return null;
      }
      sawDqt = true;
      at += 2 + length;
      continue;
    }

    if (marker === 0xc4) {
      // Huffman table(s): 1 header byte (Tc in 0..1, Th in 0..3), 16 code-length counts, then the symbols.
      let pos = at + 4;
      const end = at + 2 + length;
      if (pos === end) return null;
      while (pos < end) {
        if (pos + 17 > end) return null;
        const tcTh = bytes[pos] as number;
        if ((tcTh >> 4) > 1 || (tcTh & 0x0f) > 3) return null;
        let symbols = 0;
        for (let i = 1; i <= 16; i++) symbols += bytes[pos + i] as number;
        if (symbols > 256) return null;
        pos += 17 + symbols;
        if (pos > end) return null;
      }
      sawDht = true;
      at += 2 + length;
      continue;
    }

    if (marker === 0xdc || marker === 0xdd) {
      if (length !== 4) return null;
      at += 2 + length;
      continue;
    }

    // The frame header: baseline (C0), extended sequential (C1), progressive (C2).
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (frame !== null || length < 8) return null;
      const precision = bytes[at + 4] as number;
      const height = u16(at + 5);
      const width = u16(at + 7);
      const components = bytes[at + 9] as number;
      if (precision !== 8 || (components !== 1 && components !== 3) || !fits(width, height)) return null;
      if (length !== 8 + components * 3) return null;
      const compIds = new Set<number>();
      for (let i = 0; i < components; i++) {
        const base = at + 10 + i * 3;
        const id = bytes[base] as number;
        const hv = bytes[base + 1] as number;
        const h = hv >> 4;
        const v = hv & 0x0f;
        const tq = bytes[base + 2] as number;
        if (compIds.has(id) || h < 1 || h > 4 || v < 1 || v > 4 || tq > 3) return null;
        compIds.add(id);
      }
      frame = { width, height, components, marker, compIds };
      at += 2 + length;
      continue;
    }

    if (marker === 0xda) {
      // Start of Scan: validate header, then walk entropy-coded data up to the next marker.
      if (!frame || !sawDqt || !sawDht || length < 8) return null;
      const ns = bytes[at + 4] as number;
      if (ns < 1 || ns > frame.components || length !== 6 + ns * 2) return null;
      const inScan = new Set<number>();
      for (let i = 0; i < ns; i++) {
        const cs = bytes[at + 5 + i * 2] as number;
        const tdTa = bytes[at + 6 + i * 2] as number;
        if (!frame.compIds.has(cs) || inScan.has(cs)) return null;
        if ((tdTa >> 4) > 3 || (tdTa & 0x0f) > 3) return null;
        inScan.add(cs);
        scannedComps.add(cs);
      }
      const ss = bytes[at + 5 + ns * 2] as number;
      const se = bytes[at + 6 + ns * 2] as number;
      const ahAl = bytes[at + 7 + ns * 2] as number;
      if (frame.marker === 0xc2) {
        if (ss > 63 || se > 63 || ss > se || (ahAl >> 4) > 13 || (ahAl & 0x0f) > 13) return null;
      } else if (ss !== 0 || se !== 63 || ahAl !== 0) {
        return null;
      }
      at += 2 + length;
      const scanStart = at;
      let foundNextMarker = false;
      while (at < bytes.length) {
        if (bytes[at] !== 0xff) {
          at += 1;
          continue;
        }
        let next = at + 1;
        while (next < bytes.length && bytes[next] === 0xff) next += 1;
        if (next >= bytes.length) return null;
        const code = bytes[next] as number;
        if (code === 0x00) {
          // Stuffed literal 0xff in entropy-coded data must be a single 0xff followed by 0x00.
          if (next !== at + 1) return null;
          at = next + 1;
          continue;
        }
        if (code >= 0xd0 && code <= 0xd7) {
          // Restart marker RST0..RST7 inside entropy-coded data.
          at = next + 1;
          continue;
        }
        if (at === scanStart) return null;
        at = next - 1;
        foundNextMarker = true;
        break;
      }
      if (!foundNextMarker) return null;
      scans += 1;
      continue;
    }

    at += 2 + length;
  }
  if (!frame || !ended || scans === 0 || scannedComps.size !== frame.components) return null;
  return {
    width: frame.width,
    height: frame.height,
    space: frame.components === 1 ? 'DeviceGray' : 'DeviceRGB',
    colour: { kind: 'jpeg', data: bytes },
    alpha: null,
    orientation: orientation ?? 1,
  };
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

// Undoes the PNG filters of every row, in place: `data` is height rows of one filter byte and `rowBytes` samples; the result is height rows of samples.
function unfilter(data: Uint8Array, rowBytes: number, height: number, bytesPerPixel: number): Uint8Array | null {
  const out = new Uint8Array(rowBytes * height);
  for (let y = 0; y < height; y++) {
    const filter = data[y * (rowBytes + 1)] as number;
    const from = y * (rowBytes + 1) + 1;
    const to = y * rowBytes;
    const above = to - rowBytes;
    for (let x = 0; x < rowBytes; x++) {
      const raw = data[from + x] as number;
      const left = x >= bytesPerPixel ? (out[to + x - bytesPerPixel] as number) : 0;
      const up = y > 0 ? (out[above + x] as number) : 0;
      const upLeft = y > 0 && x >= bytesPerPixel ? (out[above + x - bytesPerPixel] as number) : 0;
      let predictor: number;
      switch (filter) {
        case 0:
          predictor = 0;
          break;
        case 1:
          predictor = left;
          break;
        case 2:
          predictor = up;
          break;
        case 3:
          predictor = (left + up) >> 1;
          break;
        case 4: {
          const p = left + up - upLeft;
          const pa = Math.abs(p - left);
          const pb = Math.abs(p - up);
          const pc = Math.abs(p - upLeft);
          predictor = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
          break;
        }
        default:
          return null;
      }
      out[to + x] = (raw + predictor) & 0xff;
    }
  }
  return out;
}

function readPng(bytes: Uint8Array): PdfImage | null {
  if (bytes.length < 33 || PNG_SIGNATURE.some((b, i) => bytes[i] !== b)) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let header: { width: number; height: number; colorType: number } | null = null;
  let palette: Uint8Array | null = null;
  let transparency: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let idatBytes = 0;
  let at = 8;
  let ended = false;
  while (at + 12 <= bytes.length) {
    const length = view.getUint32(at);
    const start = at + 8;
    if (length > bytes.length || start + length + 4 > bytes.length) return null;
    // Verify IEEE CRC-32 over the 4-byte chunk type and chunk body before trusting any chunk (critical or ancillary).
    if (crc32(bytes.subarray(at + 4, start + length)) !== view.getUint32(start + length)) return null;
    const type = String.fromCharCode(bytes[at + 4] as number, bytes[at + 5] as number, bytes[at + 6] as number, bytes[at + 7] as number);
    const body = bytes.subarray(start, start + length);
    if (type === 'IHDR') {
      if (length !== 13 || header) return null;
      const width = view.getUint32(start);
      const height = view.getUint32(start + 4);
      const [depth, colorType, compression, filter, interlace] = [body[8], body[9], body[10], body[11], body[12]];
      if (depth !== 8 || compression !== 0 || filter !== 0 || interlace !== 0 || colorType === undefined || CHANNELS[colorType] === undefined || !fits(width, height)) return null;
      header = { width, height, colorType };
    } else if (type === 'PLTE') {
      palette = body;
    } else if (type === 'tRNS') {
      transparency = body;
    } else if (type === 'IDAT') {
      idatBytes += length;
      if (idatBytes > bytes.length) return null;
      idat.push(body);
    } else if (type === 'IEND') {
      if (length !== 0) return null;
      ended = true;
      break;
    }
    at = start + length + 4;
  }
  if (!header || !ended || idat.length === 0) return null;
  const { width, height, colorType } = header;
  const channels = CHANNELS[colorType] as number;
  const rowBytes = width * channels;
  const expected = (rowBytes + 1) * height;
  let inflated: Uint8Array;
  try {
    // The size the header promises is the most that is allowed out: a stream that would grow beyond it is a bomb, and throws.
    inflated = inflateSync(Buffer.concat(idat), { maxOutputLength: expected });
  } catch {
    return null;
  }
  if (inflated.length !== expected) return null;
  const pixels = unfilter(inflated, rowBytes, height, channels);
  if (!pixels) return null;
  const count = width * height;
  const alphaOf = (plane: Uint8Array): Uint8Array | null => (plane.every((v) => v === 255) ? null : plane);
  if (colorType === 0 || colorType === 2) {
    // A tRNS chunk names one colour (a 16-bit value per channel; at 8 bits the low byte is the sample) that is fully transparent, so a logo with a see-through background is not drawn on white.
    const key = colorType === 0 ? (transparency && transparency.length === 2 ? [transparency[1] as number] : null) : transparency && transparency.length === 6 ? [transparency[1] as number, transparency[3] as number, transparency[5] as number] : null;
    let alpha: Uint8Array | null = null;
    if (key) {
      const plane = new Uint8Array(count).fill(255);
      for (let i = 0; i < count; i++) if (key.every((v, c) => pixels[i * channels + c] === v)) plane[i] = 0;
      alpha = alphaOf(plane);
    }
    return { width, height, space: colorType === 0 ? 'DeviceGray' : 'DeviceRGB', colour: { kind: 'raw', data: pixels }, alpha };
  }
  if (colorType === 4 || colorType === 6) {
    const colourChannels = channels - 1;
    const colour = new Uint8Array(count * colourChannels);
    const alpha = new Uint8Array(count);
    for (let i = 0; i < count; i++) {
      for (let c = 0; c < colourChannels; c++) colour[i * colourChannels + c] = pixels[i * channels + c] as number;
      alpha[i] = pixels[i * channels + colourChannels] as number;
    }
    return { width, height, space: colourChannels === 1 ? 'DeviceGray' : 'DeviceRGB', colour: { kind: 'raw', data: colour }, alpha: alphaOf(alpha) };
  }
  // A palette: every index must name an entry.
  if (!palette || palette.length === 0 || palette.length % 3 !== 0) return null;
  const entries = palette.length / 3;
  const colour = new Uint8Array(count * 3);
  const alpha = new Uint8Array(count);
  for (let i = 0; i < count; i++) {
    const index = pixels[i] as number;
    if (index >= entries) return null;
    colour[i * 3] = palette[index * 3] as number;
    colour[i * 3 + 1] = palette[index * 3 + 1] as number;
    colour[i * 3 + 2] = palette[index * 3 + 2] as number;
    alpha[i] = transparency && index < transparency.length ? (transparency[index] as number) : 255;
  }
  return { width, height, space: 'DeviceRGB', colour: { kind: 'raw', data: colour }, alpha: alphaOf(alpha) };
}

// The image of a logo file, by the type the file row says; null for anything not taken (and for bytes that are not that type).
export function readLogoImage(bytes: Uint8Array, contentType: string): PdfImage | null {
  try {
    if (contentType === 'image/jpeg') return readJpeg(bytes);
    if (contentType === 'image/png') return readPng(bytes);
    return null;
  } catch {
    return null;
  }
}
