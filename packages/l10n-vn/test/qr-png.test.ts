// SPDX-License-Identifier: AGPL-3.0-only
// The in-house QR PNG (#6709): the checksum against its published check value, the file structure chunk by chunk, and the pixels against the QR matrix the encoder gives.
import { inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { QR_MAX_UTF8_BYTES, pngCrc32, encodeQrMatrix, qrMatrixPng, qrPng } from '../src/index.ts';

const TEXT = '00020101021138570010A000000727012700069700010113012345678900208QRIBFTTA53037045405150000580254VN62100806LNABC2345';

function chunks(png: Uint8Array): Array<{ type: string; data: Uint8Array; crc: number }> {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const out: Array<{ type: string; data: Uint8Array; crc: number }> = [];
  for (let at = 8; at < png.length; ) {
    const length = view.getUint32(at);
    const type = new TextDecoder().decode(png.subarray(at + 4, at + 8));
    out.push({ type, data: png.subarray(at + 8, at + 8 + length), crc: view.getUint32(at + 8 + length) });
    at += 12 + length;
  }
  return out;
}

describe('pngCrc32', () => {
  it('gives the check value of CRC-32', () => {
    expect(pngCrc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926);
    expect(pngCrc32(new Uint8Array(0))).toBe(0);
  });
});

describe('qrPng', () => {
  it('writes a valid PNG: signature, IHDR, IDAT, IEND, every chunk with its checksum', () => {
    const png = qrPng(TEXT)!;
    expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const list = chunks(png);
    expect(list.map((c) => c.type)).toEqual(['IHDR', 'IDAT', 'IEND']);
    for (const c of list) expect(pngCrc32(new Uint8Array([...new TextEncoder().encode(c.type), ...c.data]))).toBe(c.crc);
    const ihdr = new DataView(list[0]!.data.buffer, list[0]!.data.byteOffset, 13);
    const side = ihdr.getUint32(0);
    expect(ihdr.getUint32(4)).toBe(side);
    expect([...list[0]!.data.subarray(8)]).toEqual([1, 0, 0, 0, 0]);
    const modules = encodeQrMatrix(TEXT).length;
    expect(side).toBe((modules + 8) * 6);
  });

  it('draws exactly the modules of the encoder: dark module black, quiet zone and gaps white', () => {
    const matrix = encodeQrMatrix(TEXT);
    const scale = 3;
    const quiet = 4;
    const png = qrMatrixPng(matrix, scale, quiet);
    const raw = inflateSync(chunks(png).find((c) => c.type === 'IDAT')!.data);
    const side = (matrix.length + quiet * 2) * scale;
    const rowBytes = Math.ceil(side / 8);
    expect(raw.length).toBe((rowBytes + 1) * side);
    const pixelWhite = (x: number, y: number) => ((raw[y * (rowBytes + 1) + 1 + (x >> 3)]! >> (7 - (x & 7))) & 1) === 1;
    for (let y = 0; y < side; y += 1) {
      expect(raw[y * (rowBytes + 1)]).toBe(0);
      for (let x = 0; x < side; x += 1) {
        const dark = matrix[Math.floor(y / scale) - quiet]?.[Math.floor(x / scale) - quiet] === true;
        expect(pixelWhite(x, y)).toBe(!dark);
      }
    }
  });

  it('is deterministic and small', () => {
    expect([...qrPng(TEXT)!]).toEqual([...qrPng(TEXT)!]);
    expect(qrPng(TEXT)!.length).toBeLessThan(40_000);
  });

  it('answers null for an empty or a too long text, never throws', () => {
    expect(qrPng('')).toBeNull();
    expect(qrPng('A'.repeat(QR_MAX_UTF8_BYTES + 1))).toBeNull();
    expect(qrPng('A'.repeat(QR_MAX_UTF8_BYTES))).not.toBeNull();
  });
});
