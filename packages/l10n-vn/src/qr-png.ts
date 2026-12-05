// SPDX-License-Identifier: AGPL-3.0-only
// A QR code as a PNG image (#6709), written in-house so a mail can carry the code without a hosted QR link (which would send the account and the amount to a third party) and without a new dependency.
// The image is 1-bit grayscale, so a code is a few kilobytes; the deflate stream uses stored blocks (no compression), which every PNG reader accepts.
import { encodeQrMatrix, QR_MAX_UTF8_BYTES } from './qr.ts';

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** CRC-32 of the bytes, as PNG chunks use it (the check value of "123456789" is 0xCBF43926). */
export function pngCrc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function adler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (const byte of bytes) {
    a = (a + byte) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

function be32(value: number): Uint8Array {
  return new Uint8Array([(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff]);
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const typeBytes = new TextEncoder().encode(type);
  return concat([be32(data.length), typeBytes, data, be32(pngCrc32(concat([typeBytes, data])))]);
}

// zlib stream of stored (uncompressed) deflate blocks of at most 65535 bytes.
function zlibStored(raw: Uint8Array): Uint8Array {
  const parts: Uint8Array[] = [new Uint8Array([0x78, 0x01])];
  for (let at = 0; at < raw.length || at === 0; at += 65535) {
    const block = raw.subarray(at, Math.min(at + 65535, raw.length));
    const last = at + 65535 >= raw.length;
    parts.push(new Uint8Array([last ? 1 : 0, block.length & 0xff, block.length >>> 8, ~block.length & 0xff, (~block.length >>> 8) & 0xff]), block);
    if (last) break;
  }
  parts.push(be32(adler32(raw)));
  return concat(parts);
}

const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** A QR matrix as a 1-bit grayscale PNG: `scale` pixels a module, `quietZone` empty modules around it (the QR standard asks for 4). */
export function qrMatrixPng(matrix: readonly (readonly boolean[])[], scale = 6, quietZone = 4): Uint8Array {
  const n = matrix.length;
  const side = (n + quietZone * 2) * scale;
  const rowBytes = Math.ceil(side / 8);
  const raw = new Uint8Array((rowBytes + 1) * side);
  for (let y = 0; y < side; y += 1) {
    const base = y * (rowBytes + 1);
    raw[base] = 0; // filter: none
    const row = matrix[Math.floor(y / scale) - quietZone];
    for (let byte = 0; byte < rowBytes; byte += 1) {
      let bits = 0;
      for (let bit = 0; bit < 8; bit += 1) {
        const x = byte * 8 + bit;
        // A white pixel is 1; the padding bits of the last byte stay white.
        const dark = x < side && row !== undefined && row[Math.floor(x / scale) - quietZone] === true;
        if (!dark) bits |= 0x80 >> bit;
      }
      raw[base + 1 + byte] = bits;
    }
  }
  const header = concat([be32(side), be32(side), new Uint8Array([1, 0, 0, 0, 0])]); // 1 bit, grayscale, deflate, adaptive filter, no interlace
  return concat([PNG_SIGNATURE, chunk('IHDR', header), chunk('IDAT', zlibStored(raw)), chunk('IEND', new Uint8Array(0))]);
}

/** The PNG of a QR code for the text, or null when the text is empty or too long for a code (never throws). */
export function qrPng(text: string, scale = 6, quietZone = 4): Uint8Array | null {
  const length = new TextEncoder().encode(text).byteLength;
  if (length === 0 || length > QR_MAX_UTF8_BYTES) return null;
  try {
    return qrMatrixPng(encodeQrMatrix(text), scale, quietZone);
  } catch {
    return null;
  }
}
