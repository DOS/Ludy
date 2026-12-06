// SPDX-License-Identifier: AGPL-3.0-only
// The generated QR PNG read back by a real QR decoder (#6709, the condition for switching the reminder QR on): the image a customer's banking app would scan must decode to exactly the payload
// buildVietQrPayload made, with a valid CRC-16. jsQR (pure JavaScript, no network, no native build) is a dev dependency of this package only; the PNG is read here with node:zlib, no PNG library.
import { createRequire } from 'node:module';
import { inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { buildVietQrPayload, crc16Ccitt, qrPng } from '../src/index.ts';

// jsQR is a CommonJS package whose published typings do not fit a default import under NodeNext, so it is loaded with require and given the one signature used here.
type JsQr = (data: Uint8ClampedArray, width: number, height: number, options?: { inversionAttempts?: 'dontInvert' | 'onlyInvert' | 'attemptBoth' }) => { data: string } | null;
const require = createRequire(import.meta.url);
const jsQR = require('jsqr') as JsQr;

// 970436 is the example BIN of these tests (the bank list holds the checked BINs themselves).
const EXAMPLE_BIN = '970436';

interface Decoded {
  width: number;
  height: number;
  rgba: Uint8ClampedArray;
}

// Reads a 1-bit grayscale PNG (what qrPng writes): chunk checksums are not re-checked here (qr-png.test.ts does that), the pixels are.
function readPng(png: Uint8Array): Decoded {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  let width = 0;
  let height = 0;
  const idat: Uint8Array[] = [];
  for (let at = 8; at < png.length; ) {
    const length = view.getUint32(at);
    const type = new TextDecoder().decode(png.subarray(at + 4, at + 8));
    const data = png.subarray(at + 8, at + 8 + length);
    if (type === 'IHDR') {
      width = view.getUint32(at + 8);
      height = view.getUint32(at + 12);
      expect([...data.subarray(8)]).toEqual([1, 0, 0, 0, 0]);
    }
    if (type === 'IDAT') idat.push(data);
    at += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const rowBytes = Math.ceil(width / 8);
  expect(raw.length).toBe((rowBytes + 1) * height);
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    expect(raw[y * (rowBytes + 1)]).toBe(0);
    for (let x = 0; x < width; x += 1) {
      const white = ((raw[y * (rowBytes + 1) + 1 + (x >> 3)]! >> (7 - (x & 7))) & 1) === 1;
      const at = (y * width + x) * 4;
      const value = white ? 255 : 0;
      rgba[at] = value;
      rgba[at + 1] = value;
      rgba[at + 2] = value;
      rgba[at + 3] = 255;
    }
  }
  return { width, height, rgba };
}

function decode(text: string, scale?: number): string | null {
  const png = qrPng(text, scale);
  if (png === null) return null;
  const { width, height, rgba } = readPng(png);
  return jsQR(rgba, width, height, { inversionAttempts: 'dontInvert' })?.data ?? null;
}

// The payloads one per shape the reminder can make: a typical one, the longest amount with the longest account, and the shortest.
const GOLDEN = [
  { name: 'typical (amount, LN note, example BIN)', input: { bin: EXAMPLE_BIN, accountNumber: '0011223344', amount: '1734567', memo: 'LNABCD2345' } },
  { name: 'longest amount and a long account number', input: { bin: EXAMPLE_BIN, accountNumber: 'ABCD1234EFGH5678IJKL9012MNOP3456', amount: '9999999999999', memo: 'LNZZZZ9999' } },
  { name: 'shortest amount and account', input: { bin: EXAMPLE_BIN, accountNumber: '1234', amount: '1', memo: 'LN234567AB' } },
] as const;

describe('the reminder QR PNG, decoded back', () => {
  for (const { name, input } of GOLDEN) {
    it(`reads back as exactly the payload with a valid CRC-16: ${name}`, () => {
      const payload = buildVietQrPayload(input);
      expect(payload).not.toBeNull();
      const decoded = decode(payload!);
      expect(decoded).toBe(payload);
      // The checksum field closes the text: tag 63, length 04, four hex digits over everything before them.
      expect(decoded!.slice(-8, -4)).toBe('6304');
      expect(decoded!.slice(-4)).toBe(crc16Ccitt(decoded!.slice(0, -4)));
      // The bank and account sit in field 38 as the NAPAS 247 transfer names them.
      expect(decoded).toContain(`0006${EXAMPLE_BIN}`);
      expect(decoded).toContain('QRIBFTTA');
      expect(decoded).toContain(`0810${input.memo}`);
    });
  }

  it('reads back at a smaller module size too, so a mail client that shrinks the image still scans', () => {
    const payload = buildVietQrPayload(GOLDEN[0].input)!;
    expect(decode(payload, 4)).toBe(payload);
  });

  it('does not read back as another payload: a changed amount is a different image and a different text', () => {
    const a = buildVietQrPayload(GOLDEN[0].input)!;
    const b = buildVietQrPayload({ ...GOLDEN[0].input, amount: '1734568' })!;
    expect(decode(a)).not.toBe(decode(b));
    expect(decode(b)).toBe(b);
  });
});
