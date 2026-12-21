// SPDX-License-Identifier: AGPL-3.0-only
// The tray icons, drawn in code: a filled dot whose colour is the state (grey signed out, green signed in, bright crimson
// ring when actively recording, amber when paused, blue update ready, red problem). No binary asset sits in the repository.
import { crc32, deflateSync } from 'node:zlib';
import type { TrayIcon } from './tray-model.ts';

type Rgb = readonly [number, number, number];

const MIN_ICON_SIZE = 1;
const MAX_ICON_SIZE = 512;
const MAX_PNG_CHUNK_LENGTH = 0x7fff_ffff;
const PNG_CHUNK_TYPE_RE = /^[A-Za-z]{4}$/;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const EMPTY_BUFFER = Buffer.alloc(0);

const COLORS: Readonly<Record<TrayIcon, Rgb>> = Object.freeze(
  Object.assign(Object.create(null) as Record<TrayIcon, Rgb>, {
    'signed-out': Object.freeze([138, 143, 152] as const),
    'signed-in': Object.freeze([31, 163, 91] as const),
    recording: Object.freeze([225, 29, 72] as const),
    paused: Object.freeze([217, 119, 6] as const),
    update: Object.freeze([47, 111, 237] as const),
    error: Object.freeze([214, 69, 69] as const),
  } satisfies Record<TrayIcon, Rgb>),
);

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function chunk(type: string, data: Uint8Array): Buffer {
  if (!PNG_CHUNK_TYPE_RE.test(type)) {
    throw new RangeError(`Invalid PNG chunk type: ${JSON.stringify(type)}`);
  }
  if (data.byteLength > MAX_PNG_CHUNK_LENGTH) {
    throw new RangeError(`PNG chunk ${type} exceeds maximum length ${MAX_PNG_CHUNK_LENGTH}`);
  }
  const out = Buffer.alloc(data.byteLength + 12);
  out.writeUInt32BE(data.byteLength, 0);
  out.write(type, 4, 4, 'ascii');
  out.set(data, 8);
  const crc = crc32(out.subarray(4, 8 + data.byteLength)) >>> 0;
  out.writeUInt32BE(crc, 8 + data.byteLength);
  return out;
}

// A square PNG of `size` pixels: a dot with a soft edge on a transparent background (and a distinct bright center dot while recording).
export function trayIconPng(icon: TrayIcon, size: number): Buffer {
  const rawIcon: unknown = icon;
  if (typeof rawIcon !== 'string' || !Object.hasOwn(COLORS, rawIcon)) {
    const label =
      typeof rawIcon === 'string'
        ? JSON.stringify(rawIcon.length > 64 ? `${rawIcon.slice(0, 64)}...` : rawIcon)
        : rawIcon === null
          ? 'null'
          : typeof rawIcon;
    throw new RangeError(`Unknown tray icon state: ${label}`);
  }
  if (!Number.isInteger(size) || size < MIN_ICON_SIZE || size > MAX_ICON_SIZE) {
    throw new RangeError(`Tray icon size must be an integer between ${MIN_ICON_SIZE} and ${MAX_ICON_SIZE}`);
  }

  const [r, g, b] = COLORS[icon];
  const rowStride = size * 4 + 1;
  const rows = Buffer.alloc(rowStride * size);
  const centre = (size - 1) / 2;
  const radius = size * 0.42;
  const innerRadius = size * 0.16;
  for (let y = 0; y < size; y++) {
    const row = y * rowStride;
    rows[row] = 0;
    for (let x = 0; x < size; x++) {
      const distance = Math.hypot(x - centre, y - centre);
      const alpha = clamp(radius + 0.5 - distance, 0, 1);
      const alphaByte = Math.round(alpha * 255);
      const at = row + 1 + x * 4;
      if (alphaByte === 0) {
        rows[at] = 0;
        rows[at + 1] = 0;
        rows[at + 2] = 0;
        rows[at + 3] = 0;
        continue;
      }
      if (icon === 'recording') {
        const innerMix = clamp(innerRadius + 0.5 - distance, 0, 1);
        rows[at] = Math.round(r + (255 - r) * innerMix);
        rows[at + 1] = Math.round(g + (255 - g) * innerMix);
        rows[at + 2] = Math.round(b + (255 - b) * innerMix);
      } else {
        rows[at] = r;
        rows[at + 1] = g;
        rows[at + 2] = b;
      }
      rows[at + 3] = alphaByte;
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8; // bit depth
  header[9] = 6; // RGBA
  return Buffer.concat([
    PNG_SIGNATURE,
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', EMPTY_BUFFER),
  ]);
}
