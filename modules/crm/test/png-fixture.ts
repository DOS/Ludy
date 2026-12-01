// SPDX-License-Identifier: AGPL-3.0-only
// Test fixtures for the letterhead's logo (#2814): PNG files built here from plain samples, with every row filtered by one of the five PNG filters in turn so the reader's
// unfiltering is exercised, and JPEG headers (only the markers a reader of the frame header looks at; no picture). Not a product encoder.
import { deflateSync } from 'node:zlib';

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let k = 0; k < 8; k++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type: string, body: Uint8Array): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length, 0);
  head.write(type, 4, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), body])), 0);
  return Buffer.concat([head, Buffer.from(body), crc]);
}

const paeth = (a: number, b: number, c: number): number => {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
};

export interface PngOptions {
  width: number;
  height: number;
  colorType: 0 | 2 | 3 | 4 | 6;
  // Samples per pixel of the colour type, row after row (no filter bytes).
  samples: Uint8Array;
  palette?: Uint8Array;
  transparency?: Uint8Array;
  depth?: number;
  interlace?: number;
  // The filter of row y is filters[y % filters.length]; default none.
  filters?: number[];
  // Optional extra chunks inserted before IEND (e.g. ancillary tEXt).
  extraChunks?: ReadonlyArray<{ type: string; body: Uint8Array }>;
}

export const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

export function png(o: PngOptions): Buffer {
  const channels = CHANNELS[o.colorType] as number;
  const rowBytes = o.width * channels;
  const rows: Buffer[] = [];
  const filters = o.filters ?? [0];
  for (let y = 0; y < o.height; y++) {
    const filter = filters[y % filters.length] as number;
    const row = Buffer.alloc(rowBytes + 1);
    row[0] = filter;
    for (let x = 0; x < rowBytes; x++) {
      const raw = o.samples[y * rowBytes + x] as number;
      const left = x >= channels ? (o.samples[y * rowBytes + x - channels] as number) : 0;
      const up = y > 0 ? (o.samples[(y - 1) * rowBytes + x] as number) : 0;
      const upLeft = y > 0 && x >= channels ? (o.samples[(y - 1) * rowBytes + x - channels] as number) : 0;
      const predictor = filter === 0 ? 0 : filter === 1 ? left : filter === 2 ? up : filter === 3 ? (left + up) >> 1 : paeth(left, up, upLeft);
      row[x + 1] = (raw - predictor) & 0xff;
    }
    rows.push(row);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(o.width, 0);
  header.writeUInt32BE(o.height, 4);
  header[8] = o.depth ?? 8;
  header[9] = o.colorType;
  header[12] = o.interlace ?? 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    ...(o.palette ? [chunk('PLTE', o.palette)] : []),
    ...(o.transparency ? [chunk('tRNS', o.transparency)] : []),
    chunk('IDAT', deflateSync(Buffer.concat(rows))),
    ...(o.extraChunks ?? []).map((c) => chunk(c.type, c.body)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// The same file with the IDAT replaced by whatever bytes are given (compressed or not), for the malformed cases.
export function pngWithIdat(o: Omit<PngOptions, 'samples'>, idat: Uint8Array): Buffer {
  const base = png({ ...o, samples: new Uint8Array(o.width * o.height * (CHANNELS[o.colorType] as number)) });
  const at = base.indexOf('IDAT', 8, 'latin1') - 4;
  const length = base.readUInt32BE(at);
  return Buffer.concat([base.subarray(0, at), chunk('IDAT', idat), base.subarray(at + 12 + length)]);
}

// Builds an APP1 EXIF segment carrying a single IFD0 Orientation tag (0x0112) in little-endian (II) or big-endian (MM) byte order.
export function exifOrientationApp1(orientation: number, endian: 'II' | 'MM' = 'MM'): Buffer {
  const little = endian === 'II';
  // "Exif\0\0" (6) + TIFF header (8) + IFD0 count (2) + 1 entry (12) + next IFD offset (4) = 32 bytes.
  const payload = Buffer.alloc(32);
  payload.write('Exif\0\0', 0, 'latin1');
  payload.write(endian, 6, 'latin1');
  const writeU16 = (offset: number, value: number) => (little ? payload.writeUInt16LE(value, offset) : payload.writeUInt16BE(value, offset));
  const writeU32 = (offset: number, value: number) => (little ? payload.writeUInt32LE(value, offset) : payload.writeUInt32BE(value, offset));
  writeU16(8, 42); // TIFF magic
  writeU32(10, 8); // IFD0 offset from TIFF start
  writeU16(14, 1); // 1 directory entry
  writeU16(16, 0x0112); // Orientation tag
  writeU16(18, 3); // SHORT
  writeU32(20, 1); // count = 1
  writeU16(24, orientation); // left-aligned SHORT value
  writeU32(28, 0); // no next IFD
  const header = Buffer.alloc(4);
  header[0] = 0xff;
  header[1] = 0xe1;
  header.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([header, payload]);
}

export interface JpegOptions {
  marker?: number;
  width: number;
  height: number;
  components?: number;
  precision?: number;
  exifOrientation?: number;
  exifEndian?: 'II' | 'MM';
  extraApp1?: Uint8Array;
  omitDqt?: boolean;
  omitDht?: boolean;
  omitSos?: boolean;
  omitEoi?: boolean;
  scanBytes?: Uint8Array;
}

// A genuine minimal JPEG (baseline by default, decodable as solid mid-gray 128 by standard JPEG decoders):
// SOI, APP0 (JFIF), optional APP1 (EXIF/XMP), DQT (table 0), SOF, DHT (DC0 + AC0), SOS, Huffman-coded MCUs, EOI.
export function jpeg(o: JpegOptions): Buffer {
  const marker = o.marker ?? 0xc0;
  const components = o.components ?? 3;
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]);
  // 8-bit quantization table 0: all 1s.
  const dqt = Buffer.concat([Buffer.from([0xff, 0xdb, 0x00, 0x43, 0x00]), Buffer.alloc(64, 1)]);
  // Frame header: 8 + components * 3 bytes (H=1, V=1, quantization table 0 for every component).
  const frame = Buffer.alloc(8 + components * 3);
  frame.writeUInt16BE(frame.length, 0);
  frame[2] = o.precision ?? 8;
  frame.writeUInt16BE(o.height, 3);
  frame.writeUInt16BE(o.width, 5);
  frame[7] = components;
  for (let i = 0; i < components; i++) frame.set([i + 1, 0x11, 0], 8 + i * 3);
  // Minimal canonical DC table 0 (code '0' -> category 0, code '10' -> category 1) and AC table 0 (code '0' -> EOB, code '10' -> ZRL).
  const dhtDc = Buffer.from([0xff, 0xc4, 0x00, 0x15, 0x00, 0x01, 0x01, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x00, 0x01]);
  const dhtAc = Buffer.from([0xff, 0xc4, 0x00, 0x15, 0x10, 0x01, 0x01, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x00, 0xf0]);
  // Start of Scan header covering all frame components with DC0/AC0.
  const sos = Buffer.alloc(2 + 6 + components * 2);
  sos[0] = 0xff;
  sos[1] = 0xda;
  sos.writeUInt16BE(6 + components * 2, 2);
  sos[4] = components;
  for (let i = 0; i < components; i++) {
    sos[5 + i * 2] = i + 1;
    sos[6 + i * 2] = 0x00;
  }
  const spectralAt = 5 + components * 2;
  sos[spectralAt] = 0; // Ss
  sos[spectralAt + 1] = marker === 0xc2 ? 0 : 63; // Se (DC-only scan for progressive, full 0..63 for sequential)
  sos[spectralAt + 2] = 0; // Ah/Al
  // Entropy-coded data for solid mid-gray (level-shifted 0): 2 zero bits per block (DC cat 0 + AC EOB) for sequential, 1 zero bit per block for progressive DC scan.
  let scanData: Uint8Array;
  if (o.scanBytes !== undefined) {
    scanData = o.scanBytes;
  } else {
    const mcus = Math.max(1, Math.ceil(o.width / 8) * Math.ceil(o.height / 8));
    const totalBits = mcus * Math.max(1, components) * (marker === 0xc2 ? 1 : 2);
    const fullBytes = Math.floor(totalBits / 8);
    const rem = totalBits % 8;
    const out = Buffer.alloc(fullBytes + (rem > 0 ? 1 : 0));
    if (rem > 0) out[fullBytes] = 0xff >>> rem;
    scanData = out;
  }
  const parts: Uint8Array[] = [Buffer.from([0xff, 0xd8]), app0];
  if (o.extraApp1) parts.push(o.extraApp1);
  if (o.exifOrientation !== undefined) parts.push(exifOrientationApp1(o.exifOrientation, o.exifEndian ?? 'MM'));
  if (!o.omitDqt) parts.push(dqt);
  parts.push(Buffer.from([0xff, marker]), frame);
  if (!o.omitDht) parts.push(dhtDc, dhtAc);
  if (!o.omitSos) parts.push(sos, scanData);
  if (!o.omitEoi) parts.push(Buffer.from([0xff, 0xd9]));
  return Buffer.concat(parts);
}

// A colour that is easy to tell apart per pixel: a gradient over x and y, in `channels` samples.
export function gradient(width: number, height: number, channels: number): Uint8Array {
  const out = new Uint8Array(width * height * channels);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) for (let c = 0; c < channels; c++) out[(y * width + x) * channels + c] = (x * 37 + y * 53 + c * 91 + ((x * y) % 7)) & 0xff;
  return out;
}
