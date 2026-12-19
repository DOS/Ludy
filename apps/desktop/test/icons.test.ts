// SPDX-License-Identifier: AGPL-3.0-only
import { crc32, inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { trayIconPng } from '../src/icons.ts';
import type { TrayIcon } from '../src/tray-model.ts';

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

const ALL_STATES: readonly TrayIcon[] = ['signed-out', 'signed-in', 'recording', 'paused', 'update', 'error'];

const EXPECTED_BASE_RGB: Readonly<Record<TrayIcon, readonly [number, number, number]>> = {
  'signed-out': [138, 143, 152],
  'signed-in': [31, 163, 91],
  recording: [225, 29, 72],
  paused: [217, 119, 6],
  update: [47, 111, 237],
  error: [214, 69, 69],
};

interface ParsedChunk {
  type: string;
  data: Buffer;
}

interface ParsedPng {
  width: number;
  height: number;
  bitDepth: number;
  colorType: number;
  chunks: ParsedChunk[];
  raw: Buffer;
  pixel(x: number, y: number): [number, number, number, number];
}

function parseAndVerifyPng(buf: Buffer): ParsedPng {
  expect([...buf.subarray(0, 8)]).toEqual([...PNG_SIGNATURE]);

  const chunks: ParsedChunk[] = [];
  let offset = 8;
  while (offset < buf.length) {
    expect(offset + 12).toBeLessThanOrEqual(buf.length);
    const length = buf.readUInt32BE(offset);
    expect(length).toBeLessThanOrEqual(0x7fff_ffff);
    expect(offset + 12 + length).toBeLessThanOrEqual(buf.length);

    const typeBytes = buf.subarray(offset + 4, offset + 8);
    const type = typeBytes.toString('ascii');
    expect(type).toMatch(/^[A-Za-z]{4}$/);

    const data = buf.subarray(offset + 8, offset + 8 + length);
    const storedCrc = buf.readUInt32BE(offset + 8 + length);
    const computedCrc = crc32(buf.subarray(offset + 4, offset + 8 + length)) >>> 0;
    expect(storedCrc).toBe(computedCrc);

    chunks.push({ type, data });
    offset += 12 + length;
  }
  expect(offset).toBe(buf.length);
  expect(chunks.map((c) => c.type)).toEqual(['IHDR', 'IDAT', 'IEND']);

  const [ihdrChunk, idatChunk, iendChunk] = chunks;
  if (!ihdrChunk || !idatChunk || !iendChunk) {
    throw new Error('Expected IHDR, IDAT, and IEND chunks');
  }

  const ihdr = ihdrChunk.data;
  expect(ihdr.length).toBe(13);
  const width = ihdr.readUInt32BE(0);
  const height = ihdr.readUInt32BE(4);
  const bitDepth = ihdr.readUInt8(8);
  const colorType = ihdr.readUInt8(9);
  expect(bitDepth).toBe(8);
  expect(colorType).toBe(6);
  expect(ihdr.readUInt8(10)).toBe(0);
  expect(ihdr.readUInt8(11)).toBe(0);
  expect(ihdr.readUInt8(12)).toBe(0);

  const iend = iendChunk.data;
  expect(iend.length).toBe(0);

  const idat = idatChunk.data;
  const raw = inflateSync(idat);
  const stride = width * 4 + 1;
  expect(raw.length).toBe(stride * height);
  for (let y = 0; y < height; y++) {
    expect(raw.readUInt8(y * stride)).toBe(0);
  }

  return {
    width,
    height,
    bitDepth,
    colorType,
    chunks,
    raw,
    pixel(x: number, y: number): [number, number, number, number] {
      const at = y * stride + 1 + x * 4;
      return [raw.readUInt8(at), raw.readUInt8(at + 1), raw.readUInt8(at + 2), raw.readUInt8(at + 3)];
    },
  };
}

describe('trayIconPng', () => {
  it('makes valid, deterministic, distinct PNGs with verified CRCs for all 6 states at sizes 16 and 32', () => {
    for (const size of [16, 32] as const) {
      const rendered = new Map<TrayIcon, Buffer>();
      for (const kind of ALL_STATES) {
        const png = trayIconPng(kind, size);
        const pngAgain = trayIconPng(kind, size);
        expect(png.equals(pngAgain)).toBe(true);
        rendered.set(kind, png);

        const parsed = parseAndVerifyPng(png);
        expect(parsed.width).toBe(size);
        expect(parsed.height).toBe(size);

        // Corners are transparent with zeroed RGB to prevent HiDPI bilinear halo bleed.
        for (const [cx, cy] of [
          [0, 0],
          [size - 1, 0],
          [0, size - 1],
          [size - 1, size - 1],
        ] as const) {
          expect(parsed.pixel(cx, cy)).toEqual([0, 0, 0, 0]);
        }

        // Every fully transparent pixel in the image has zeroed RGB channels.
        for (let y = 0; y < size; y++) {
          for (let x = 0; x < size; x++) {
            const [r, g, b, a] = parsed.pixel(x, y);
            if (a === 0) {
              expect([r, g, b, a]).toEqual([0, 0, 0, 0]);
            }
          }
        }

        // Center pixel is fully opaque with expected state color (or pure white for recording).
        const center = size / 2;
        const expectedCenter: readonly [number, number, number] =
          kind === 'recording' ? [255, 255, 255] : EXPECTED_BASE_RGB[kind];
        expect(parsed.pixel(center, center)).toEqual([...expectedCenter, 255]);
        expect(parsed.pixel(center - 1, center - 1)).toEqual([...expectedCenter, 255]);
      }

      // All 6 states produce mutually distinct PNG buffers.
      const uniqueHex = new Set([...rendered.values()].map((b) => b.toString('hex')));
      expect(uniqueHex.size).toBe(ALL_STATES.length);
    }
  });

  it('smoothly anti-aliases the recording inner white dot onto base crimson RGB', () => {
    const parsed32 = parseAndVerifyPng(trayIconPng('recording', 32));
    const [baseR, baseG, baseB] = EXPECTED_BASE_RGB.recording;

    // Pure white at the center, pure base crimson in the outer ring.
    expect(parsed32.pixel(15, 15)).toEqual([255, 255, 255, 255]);
    expect(parsed32.pixel(16, 16)).toEqual([255, 255, 255, 255]);
    expect(parsed32.pixel(15, 6)).toEqual([baseR, baseG, baseB, 255]);

    // Smooth blended transition pixels exist strictly between crimson and white along the inner dot edge.
    let blendedCount = 0;
    for (let y = 0; y < 32; y++) {
      for (let x = 0; x < 32; x++) {
        const [r, g, b, a] = parsed32.pixel(x, y);
        if (a === 255 && r > baseR && r < 255 && g > baseG && g < 255 && b > baseB && b < 255) {
          blendedCount += 1;
        }
      }
    }
    expect(blendedCount).toBeGreaterThan(0);

    // Size 16 also preserves pure white center, pure crimson outer ring, and blended edge pixels.
    const parsed16 = parseAndVerifyPng(trayIconPng('recording', 16));
    expect(parsed16.pixel(7, 7)).toEqual([255, 255, 255, 255]);
    expect(parsed16.pixel(7, 3)).toEqual([baseR, baseG, baseB, 255]);
    const [edgeR, edgeG, edgeB, edgeA] = parsed16.pixel(7, 5);
    expect(edgeA).toBe(255);
    expect(edgeR).toBeGreaterThan(baseR);
    expect(edgeR).toBeLessThan(255);
    expect(edgeG).toBeGreaterThan(baseG);
    expect(edgeG).toBeLessThan(255);
    expect(edgeB).toBeGreaterThan(baseB);
    expect(edgeB).toBeLessThan(255);
  });

  it('supports boundary integer sizes 1 and 512', () => {
    const minSignedIn = parseAndVerifyPng(trayIconPng('signed-in', 1));
    expect(minSignedIn.width).toBe(1);
    expect(minSignedIn.height).toBe(1);
    expect(minSignedIn.pixel(0, 0)[3]).toBeGreaterThan(0);
    expect(trayIconPng('recording', 1).equals(trayIconPng('signed-in', 1))).toBe(false);

    const maxSignedOut = parseAndVerifyPng(trayIconPng('signed-out', 512));
    expect(maxSignedOut.width).toBe(512);
    expect(maxSignedOut.height).toBe(512);
    expect(maxSignedOut.pixel(0, 0)).toEqual([0, 0, 0, 0]);
    expect(maxSignedOut.pixel(256, 256)).toEqual([...EXPECTED_BASE_RGB['signed-out'], 255]);
  });

  it('throws RangeError for unknown, prototype, and non-string icon keys', () => {
    const invalidIcons: unknown[] = [
      '',
      'unknown',
      'RECORDING',
      'constructor',
      'toString',
      'valueOf',
      'hasOwnProperty',
      '__proto__',
      null,
      undefined,
      42,
      {},
      Object.create(null),
      Symbol('recording'),
      { toString: () => 'error' },
    ];
    for (const bad of invalidIcons) {
      expect(() => trayIconPng(bad as TrayIcon, 32)).toThrow(RangeError);
    }
  });

  it('throws RangeError for zero, negative, non-integer, non-finite, and oversized sizes', () => {
    const invalidSizes: unknown[] = [
      0,
      -0,
      -1,
      -32,
      0.5,
      15.5,
      32.1,
      513,
      1024,
      100_000,
      Number.MAX_SAFE_INTEGER,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      '32',
      null,
      undefined,
      {},
    ];
    for (const bad of invalidSizes) {
      expect(() => trayIconPng('signed-in', bad as number)).toThrow(RangeError);
    }
  });
});
