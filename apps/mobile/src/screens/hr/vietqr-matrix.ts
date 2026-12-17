// SPDX-License-Identifier: AGPL-3.0-only
// Dependency-free ISO/IEC 18004 QR Code encoder (Byte mode, ECC Level L, Versions 1..10)
// and uncompressed 24-bit BMP base64 data-URI builder for local Micro-SME VietQR display
// on mobile (issue #9664). Zero npm dependencies, zero Node byte-buffer globals, zero external URLs.

interface QrVersionSpec {
  version: number;
  size: number;
  totalCodewords: number;
  dataCodewords: number;
  ecPerBlock: number;
  blocksGroup1: number;
  dataPerGroup1: number;
  blocksGroup2: number;
  dataPerGroup2: number;
  alignments: readonly number[];
}

export const QR_MAX_UTF8_BYTES = 271;
export const DEFAULT_QR_QUIET_ZONE = 4;
export const DEFAULT_QR_PIXEL_SCALE = 4;

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const BASE64_CHUNK_BYTES = 12_288;

// Level L specs for Byte mode Versions 1..10 (covers up to 271 UTF-8 bytes; VietQR is ~85..150 ASCII bytes).
const VERSION_SPECS: readonly QrVersionSpec[] = [
  { version: 1, size: 21, totalCodewords: 26, dataCodewords: 19, ecPerBlock: 7, blocksGroup1: 1, dataPerGroup1: 19, blocksGroup2: 0, dataPerGroup2: 0, alignments: [] },
  { version: 2, size: 25, totalCodewords: 44, dataCodewords: 34, ecPerBlock: 10, blocksGroup1: 1, dataPerGroup1: 34, blocksGroup2: 0, dataPerGroup2: 0, alignments: [6, 18] },
  { version: 3, size: 29, totalCodewords: 70, dataCodewords: 55, ecPerBlock: 15, blocksGroup1: 1, dataPerGroup1: 55, blocksGroup2: 0, dataPerGroup2: 0, alignments: [6, 22] },
  { version: 4, size: 33, totalCodewords: 100, dataCodewords: 80, ecPerBlock: 20, blocksGroup1: 1, dataPerGroup1: 80, blocksGroup2: 0, dataPerGroup2: 0, alignments: [6, 26] },
  { version: 5, size: 37, totalCodewords: 134, dataCodewords: 108, ecPerBlock: 26, blocksGroup1: 1, dataPerGroup1: 108, blocksGroup2: 0, dataPerGroup2: 0, alignments: [6, 30] },
  { version: 6, size: 41, totalCodewords: 172, dataCodewords: 136, ecPerBlock: 18, blocksGroup1: 2, dataPerGroup1: 68, blocksGroup2: 0, dataPerGroup2: 0, alignments: [6, 34] },
  { version: 7, size: 45, totalCodewords: 196, dataCodewords: 156, ecPerBlock: 20, blocksGroup1: 2, dataPerGroup1: 78, blocksGroup2: 0, dataPerGroup2: 0, alignments: [6, 22, 38] },
  { version: 8, size: 49, totalCodewords: 242, dataCodewords: 194, ecPerBlock: 24, blocksGroup1: 2, dataPerGroup1: 97, blocksGroup2: 0, dataPerGroup2: 0, alignments: [6, 24, 42] },
  { version: 9, size: 53, totalCodewords: 292, dataCodewords: 232, ecPerBlock: 30, blocksGroup1: 2, dataPerGroup1: 116, blocksGroup2: 0, dataPerGroup2: 0, alignments: [6, 26, 46] },
  { version: 10, size: 57, totalCodewords: 346, dataCodewords: 274, ecPerBlock: 18, blocksGroup1: 2, dataPerGroup1: 68, blocksGroup2: 2, dataPerGroup2: 69, alignments: [6, 28, 50] },
];

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);

(() => {
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) {
    GF_EXP[i] = GF_EXP[i - 255] ?? 0;
  }
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[(GF_LOG[a] ?? 0) + (GF_LOG[b] ?? 0)] ?? 0;
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly: Uint8Array = new Uint8Array([1]);
  for (let i = 0; i < degree; i += 1) {
    const next = new Uint8Array(poly.length + 1);
    const factor = GF_EXP[i] ?? 0;
    for (let j = 0; j < poly.length; j += 1) {
      const val = poly[j] ?? 0;
      next[j] = (next[j] ?? 0) ^ val;
      next[j + 1] = (next[j + 1] ?? 0) ^ gfMul(val, factor);
    }
    poly = next;
  }
  return poly;
}

function rsRemainder(data: readonly number[], ecLen: number): number[] {
  const gen = rsGeneratorPoly(ecLen);
  const res = new Uint8Array(data.length + ecLen);
  res.set(data, 0);
  for (let i = 0; i < data.length; i += 1) {
    const coeff = res[i] ?? 0;
    if (coeff !== 0) {
      for (let j = 0; j < gen.length; j += 1) {
        res[i + j] = (res[i + j] ?? 0) ^ gfMul(gen[j] ?? 0, coeff);
      }
    }
  }
  return Array.from(res.slice(data.length));
}

/** Pure-TS UTF-8 encoder (Hermes-safe, zero Node globals). */
export function encodeUtf8Bytes(text: string): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    let cp = text.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        cp = 0x10000 + ((cp - 0xd800) << 10) + (next - 0xdc00);
        i += 1;
      }
    }
    if (cp <= 0x7f) {
      out.push(cp);
    } else if (cp <= 0x7ff) {
      out.push(0xc0 | (cp >>> 6), 0x80 | (cp & 0x3f));
    } else if (cp <= 0xffff) {
      out.push(0xe0 | (cp >>> 12), 0x80 | ((cp >>> 6) & 0x3f), 0x80 | (cp & 0x3f));
    } else {
      out.push(
        0xf0 | (cp >>> 18),
        0x80 | ((cp >>> 12) & 0x3f),
        0x80 | ((cp >>> 6) & 0x3f),
        0x80 | (cp & 0x3f),
      );
    }
  }
  return Uint8Array.from(out);
}

/** Pure-TS chunked RFC 4648 base64 encoder (Hermes-safe, zero Node byte-buffer globals). */
export function encodeBytesToBase64(
  bytes: Uint8Array,
  chunkBytes: number = BASE64_CHUNK_BYTES,
): string {
  const len = bytes.byteLength;
  if (len === 0) return '';
  const safeChunk =
    Number.isFinite(chunkBytes) && chunkBytes >= 3 ? chunkBytes : BASE64_CHUNK_BYTES;
  const alignedChunk = Math.max(3, Math.floor(safeChunk / 3) * 3);
  const chunks: string[] = [];

  for (let offset = 0; offset < len; offset += alignedChunk) {
    const end = Math.min(offset + alignedChunk, len);
    let out = '';
    for (let i = offset; i < end; i += 3) {
      const b0 = bytes[i] ?? 0;
      const hasB1 = i + 1 < len;
      const hasB2 = i + 2 < len;
      const b1 = hasB1 ? (bytes[i + 1] ?? 0) : 0;
      const b2 = hasB2 ? (bytes[i + 2] ?? 0) : 0;
      const triple = (b0 << 16) | (b1 << 8) | b2;
      out +=
        (BASE64_ALPHABET[(triple >>> 18) & 0x3f] ?? '') +
        (BASE64_ALPHABET[(triple >>> 12) & 0x3f] ?? '') +
        (hasB1 ? (BASE64_ALPHABET[(triple >>> 6) & 0x3f] ?? '') : '=') +
        (hasB2 ? (BASE64_ALPHABET[triple & 0x3f] ?? '') : '=');
    }
    chunks.push(out);
  }
  return chunks.join('');
}

function pushBits(bits: number[], value: number, count: number): void {
  for (let i = count - 1; i >= 0; i -= 1) {
    bits.push((value >>> i) & 1);
  }
}

function pickVersionSpec(byteLength: number): QrVersionSpec | null {
  if (byteLength <= 0) return null;
  for (const spec of VERSION_SPECS) {
    const headerBits = 4 + (spec.version <= 9 ? 8 : 16);
    const capacityBytes = Math.floor((spec.dataCodewords * 8 - headerBits) / 8);
    if (byteLength <= capacityBytes) return spec;
  }
  return null;
}

function encodeCodewords(bytes: Uint8Array, spec: QrVersionSpec): number[] {
  const bits: number[] = [];
  pushBits(bits, 0b0100, 4);
  pushBits(bits, bytes.length, spec.version <= 9 ? 8 : 16);
  for (const b of bytes) {
    pushBits(bits, b, 8);
  }

  const totalDataBits = spec.dataCodewords * 8;
  const terminator = Math.min(4, totalDataBits - bits.length);
  for (let i = 0; i < terminator; i += 1) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const codewords: number[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let b = 0; b < 8; b += 1) {
      byte = (byte << 1) | (bits[i + b] ?? 0);
    }
    codewords.push(byte);
  }

  const padBytes = [0xec, 0x11] as const;
  let padIdx = 0;
  while (codewords.length < spec.dataCodewords) {
    codewords.push(padBytes[padIdx % 2] ?? 0xec);
    padIdx += 1;
  }

  const dataBlocks: number[][] = [];
  const ecBlocks: number[][] = [];
  let offset = 0;
  for (let i = 0; i < spec.blocksGroup1; i += 1) {
    const slice = codewords.slice(offset, offset + spec.dataPerGroup1);
    offset += spec.dataPerGroup1;
    dataBlocks.push(slice);
    ecBlocks.push(rsRemainder(slice, spec.ecPerBlock));
  }
  for (let i = 0; i < spec.blocksGroup2; i += 1) {
    const slice = codewords.slice(offset, offset + spec.dataPerGroup2);
    offset += spec.dataPerGroup2;
    dataBlocks.push(slice);
    ecBlocks.push(rsRemainder(slice, spec.ecPerBlock));
  }

  const out: number[] = [];
  const maxDataLen = Math.max(spec.dataPerGroup1, spec.dataPerGroup2);
  for (let i = 0; i < maxDataLen; i += 1) {
    for (const blk of dataBlocks) {
      if (i < blk.length) out.push(blk[i] ?? 0);
    }
  }
  for (let i = 0; i < spec.ecPerBlock; i += 1) {
    for (const blk of ecBlocks) {
      out.push(blk[i] ?? 0);
    }
  }
  return out;
}

function createMatrix(size: number): { modules: (boolean | null)[][]; reserved: boolean[][] } {
  const modules = Array.from({ length: size }, () => Array<boolean | null>(size).fill(null));
  const reserved = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  return { modules, reserved };
}

function setFunction(
  modules: (boolean | null)[][],
  reserved: boolean[][],
  row: number,
  col: number,
  dark: boolean,
): void {
  const modRow = modules[row];
  const resRow = reserved[row];
  if (!modRow || !resRow || col < 0 || col >= modRow.length) return;
  modRow[col] = dark;
  resRow[col] = true;
}

function placeFinder(
  modules: (boolean | null)[][],
  reserved: boolean[][],
  top: number,
  left: number,
): void {
  for (let dr = -1; dr <= 7; dr += 1) {
    for (let dc = -1; dc <= 7; dc += 1) {
      const r = top + dr;
      const c = left + dc;
      if (r < 0 || c < 0 || r >= modules.length || c >= modules.length) continue;
      const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
      const dark =
        inOuter &&
        (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
      setFunction(modules, reserved, r, c, dark);
    }
  }
}

function placeAlignment(
  modules: (boolean | null)[][],
  reserved: boolean[][],
  centerR: number,
  centerC: number,
): void {
  for (let dr = -2; dr <= 2; dr += 1) {
    for (let dc = -2; dc <= 2; dc += 1) {
      const dark = Math.abs(dr) === 2 || Math.abs(dc) === 2 || (dr === 0 && dc === 0);
      setFunction(modules, reserved, centerR + dr, centerC + dc, dark);
    }
  }
}

function computeBchFormatInfo(mask: number): number {
  // ECC Level L = 01 (2 bits) + mask (3 bits)
  const data = (0b01 << 3) | mask;
  let d = data << 10;
  const gen = 0x537;
  for (let i = 4; i >= 0; i -= 1) {
    if ((d >>> (i + 10)) & 1) d ^= gen << i;
  }
  return ((data << 10) | d) ^ 0x5412;
}

function computeBchVersionInfo(version: number): number {
  let d = version << 12;
  const gen = 0x1f25;
  for (let i = 5; i >= 0; i -= 1) {
    if ((d >>> (i + 12)) & 1) d ^= gen << i;
  }
  return (version << 12) | d;
}

function applyMaskPattern(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0:
      return (r + c) % 2 === 0;
    case 1:
      return r % 2 === 0;
    case 2:
      return c % 3 === 0;
    case 3:
      return (r + c) % 3 === 0;
    case 4:
      return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5:
      return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6:
      return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    default:
      return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
  }
}

function matchesFinderLike(line: readonly boolean[], start: number): boolean {
  // 10111010000 or 00001011101
  const a =
    line[start] === true &&
    line[start + 1] === false &&
    line[start + 2] === true &&
    line[start + 3] === true &&
    line[start + 4] === true &&
    line[start + 5] === false &&
    line[start + 6] === true &&
    line[start + 7] === false &&
    line[start + 8] === false &&
    line[start + 9] === false &&
    line[start + 10] === false;
  if (a) return true;
  return (
    line[start] === false &&
    line[start + 1] === false &&
    line[start + 2] === false &&
    line[start + 3] === false &&
    line[start + 4] === true &&
    line[start + 5] === false &&
    line[start + 6] === true &&
    line[start + 7] === true &&
    line[start + 8] === true &&
    line[start + 9] === false &&
    line[start + 10] === true
  );
}

function penaltyScore(grid: readonly (readonly boolean[])[]): number {
  const n = grid.length;
  let score = 0;

  // Rule 1 & Rule 3 across rows
  for (let r = 0; r < n; r += 1) {
    const row = grid[r];
    if (!row) continue;
    let runColor = row[0] ?? false;
    let runLen = 1;
    for (let c = 1; c < n; c += 1) {
      const cell = row[c] ?? false;
      if (cell === runColor) {
        runLen += 1;
        if (runLen === 5) score += 3;
        else if (runLen > 5) score += 1;
      } else {
        runColor = cell;
        runLen = 1;
      }
    }
    for (let c = 0; c <= n - 11; c += 1) {
      if (matchesFinderLike(row, c)) score += 40;
    }
  }

  // Rule 1 & Rule 3 across columns
  const colBuf = Array.from<boolean>({ length: n }).fill(false);
  for (let c = 0; c < n; c += 1) {
    for (let r = 0; r < n; r += 1) {
      colBuf[r] = grid[r]?.[c] ?? false;
    }
    let runColor = colBuf[0] ?? false;
    let runLen = 1;
    for (let r = 1; r < n; r += 1) {
      const cell = colBuf[r] ?? false;
      if (cell === runColor) {
        runLen += 1;
        if (runLen === 5) score += 3;
        else if (runLen > 5) score += 1;
      } else {
        runColor = cell;
        runLen = 1;
      }
    }
    for (let r = 0; r <= n - 11; r += 1) {
      if (matchesFinderLike(colBuf, r)) score += 40;
    }
  }

  // Rule 2: 2x2 same-color blocks
  for (let r = 0; r < n - 1; r += 1) {
    const row = grid[r];
    const nextRow = grid[r + 1];
    if (!row || !nextRow) continue;
    for (let c = 0; c < n - 1; c += 1) {
      const v = row[c] ?? false;
      if (row[c + 1] === v && nextRow[c] === v && nextRow[c + 1] === v) {
        score += 3;
      }
    }
  }

  // Rule 4: dark ratio balance
  let darkCount = 0;
  for (const row of grid) {
    for (const cell of row) {
      if (cell) darkCount += 1;
    }
  }
  const pct = (darkCount * 100) / (n * n);
  const k = Math.floor(Math.abs(pct - 50) / 5);
  score += k * 10;
  return score;
}

export interface QrMatrixResult {
  version: number;
  size: number;
  modules: boolean[][];
}

export function encodeVietQrMatrix(payload: string): QrMatrixResult {
  const bytes = encodeUtf8Bytes(payload);
  if (bytes.byteLength === 0) {
    throw new Error('QR payload cannot be empty');
  }
  const spec = pickVersionSpec(bytes.byteLength);
  if (!spec) {
    throw new Error(`QR payload too long (${bytes.byteLength} bytes, max ${QR_MAX_UTF8_BYTES})`);
  }

  const codewords = encodeCodewords(bytes, spec);
  const size = spec.size;
  const { modules, reserved } = createMatrix(size);

  // Finder patterns
  placeFinder(modules, reserved, 0, 0);
  placeFinder(modules, reserved, 0, size - 7);
  placeFinder(modules, reserved, size - 7, 0);

  // Alignment patterns (skip corners where finders live)
  for (const r of spec.alignments) {
    for (const c of spec.alignments) {
      if (reserved[r]?.[c]) continue;
      placeAlignment(modules, reserved, r, c);
    }
  }

  // Timing patterns
  for (let i = 8; i < size - 8; i += 1) {
    if (!reserved[6]?.[i]) setFunction(modules, reserved, 6, i, i % 2 === 0);
    if (!reserved[i]?.[6]) setFunction(modules, reserved, i, 6, i % 2 === 0);
  }

  // Dark module
  setFunction(modules, reserved, 4 * spec.version + 9, 8, true);

  // Reserve format info cells (populated per mask candidate)
  for (let i = 0; i < 9; i += 1) {
    const row8 = reserved[8];
    const rowI = reserved[i];
    if (row8 && !row8[i]) row8[i] = true;
    if (rowI && !rowI[8]) rowI[8] = true;
  }
  for (let i = size - 8; i < size; i += 1) {
    const row8 = reserved[8];
    const rowI = reserved[i];
    if (row8) row8[i] = true;
    if (rowI) rowI[8] = true;
  }

  // Version info for versions >= 7
  if (spec.version >= 7) {
    const vInfo = computeBchVersionInfo(spec.version);
    for (let i = 0; i < 18; i += 1) {
      const bit = ((vInfo >>> i) & 1) === 1;
      const r = Math.floor(i / 3);
      const c = size - 11 + (i % 3);
      setFunction(modules, reserved, r, c, bit);
      setFunction(modules, reserved, c, r, bit);
    }
  }

  // Place data bits in standard zigzag columns right-to-left skipping col 6
  const bitStream: number[] = [];
  for (const cw of codewords) pushBits(bitStream, cw, 8);
  let bitIdx = 0;
  let upward = true;
  for (let col = size - 1; col >= 1; col -= 2) {
    if (col === 6) col -= 1;
    for (let i = 0; i < size; i += 1) {
      const r = upward ? size - 1 - i : i;
      const modRow = modules[r];
      const resRow = reserved[r];
      if (!modRow || !resRow) continue;
      for (const c of [col, col - 1]) {
        if (!resRow[c]) {
          const bit = bitIdx < bitStream.length ? bitStream[bitIdx] === 1 : false;
          modRow[c] = bit;
          bitIdx += 1;
        }
      }
    }
    upward = !upward;
  }

  // Pick optimal mask
  let bestGrid: boolean[][] | null = null;
  let bestScore = Infinity;
  for (let mask = 0; mask < 8; mask += 1) {
    const candidate = modules.map((row, r) =>
      row.map((val, c) =>
        reserved[r]?.[c] ? Boolean(val) : Boolean(val) !== applyMaskPattern(mask, r, c),
      ),
    );
    const fmt = computeBchFormatInfo(mask);
    for (let k = 0; k < 15; k += 1) {
      const bit = ((fmt >>> k) & 1) === 1;
      // Copy 1 (ISO/IEC 18004 Fig. 25)
      if (k < 6) {
        const row = candidate[k];
        if (row) row[8] = bit;
      } else if (k < 8) {
        const row = candidate[k + 1];
        if (row) row[8] = bit;
      } else if (k === 8) {
        const row = candidate[8];
        if (row) row[7] = bit;
      } else {
        const row = candidate[8];
        if (row) row[14 - k] = bit;
      }

      // Copy 2 (leaves Dark Module at (size-8, 8) intact)
      if (k < 8) {
        const row = candidate[8];
        if (row) row[size - 1 - k] = bit;
      } else {
        const row = candidate[size - 15 + k];
        if (row) row[8] = bit;
      }
    }
    const s = penaltyScore(candidate);
    if (s < bestScore) {
      bestScore = s;
      bestGrid = candidate;
    }
  }

  return {
    version: spec.version,
    size,
    modules: bestGrid ?? [],
  };
}

function writeUint16LE(buf: Uint8Array, offset: number, value: number): void {
  buf[offset] = value & 0xff;
  buf[offset + 1] = (value >>> 8) & 0xff;
}

function writeUint32LE(buf: Uint8Array, offset: number, value: number): void {
  buf[offset] = value & 0xff;
  buf[offset + 1] = (value >>> 8) & 0xff;
  buf[offset + 2] = (value >>> 16) & 0xff;
  buf[offset + 3] = (value >>> 24) & 0xff;
}

/**
 * Encodes a QR boolean matrix as an uncompressed 24-bit BI_RGB bottom-up BMP byte array
 * with an ISO/IEC 18004 white quiet zone for universal React Native `<Image />` support.
 */
export function qrMatrixToBmpBytes(
  modules: readonly (readonly boolean[])[],
  options?: { scale?: number; quietZone?: number },
): { bytes: Uint8Array; width: number; height: number } {
  const n = modules.length;
  const rawScale = options?.scale ?? DEFAULT_QR_PIXEL_SCALE;
  const scale = Number.isFinite(rawScale) ? Math.min(12, Math.max(1, Math.trunc(rawScale))) : DEFAULT_QR_PIXEL_SCALE;
  const rawQuiet = options?.quietZone ?? DEFAULT_QR_QUIET_ZONE;
  const quietZone = Number.isFinite(rawQuiet) ? Math.min(8, Math.max(0, Math.trunc(rawQuiet))) : DEFAULT_QR_QUIET_ZONE;

  const totalModules = n + quietZone * 2;
  const width = totalModules * scale;
  const height = width;
  const rowStride = (width * 3 + 3) & ~3;
  const pixelDataSize = rowStride * height;
  const headerSize = 54;
  const fileSize = headerSize + pixelDataSize;

  const bytes = new Uint8Array(fileSize);

  // BITMAPFILEHEADER (14 bytes)
  bytes[0] = 0x42; // 'B'
  bytes[1] = 0x4d; // 'M'
  writeUint32LE(bytes, 2, fileSize);
  writeUint32LE(bytes, 6, 0);
  writeUint32LE(bytes, 10, headerSize);

  // BITMAPINFOHEADER (40 bytes)
  writeUint32LE(bytes, 14, 40);
  writeUint32LE(bytes, 18, width);
  writeUint32LE(bytes, 22, height); // positive height = bottom-up canonical BMP
  writeUint16LE(bytes, 26, 1); // planes
  writeUint16LE(bytes, 28, 24); // 24-bit RGB
  writeUint32LE(bytes, 30, 0); // BI_RGB uncompressed
  writeUint32LE(bytes, 34, pixelDataSize);
  writeUint32LE(bytes, 38, 2835); // 72 DPI
  writeUint32LE(bytes, 42, 2835); // 72 DPI
  writeUint32LE(bytes, 46, 0);
  writeUint32LE(bytes, 50, 0);

  // Fill pixel area with white (0xFF), keeping row padding zeroed by default after writing dark pixels.
  for (let y = 0; y < height; y += 1) {
    const bmpRow = height - 1 - y;
    const rowStart = headerSize + bmpRow * rowStride;
    const modY = Math.floor(y / scale) - quietZone;
    const modRow = modY >= 0 && modY < n ? modules[modY] : undefined;

    for (let x = 0; x < width; x += 1) {
      const modX = Math.floor(x / scale) - quietZone;
      const isDark = modRow !== undefined && modX >= 0 && modX < n && modRow[modX] === true;
      const color = isDark ? 0x00 : 0xff;
      const px = rowStart + x * 3;
      bytes[px] = color;
      bytes[px + 1] = color;
      bytes[px + 2] = color;
    }
  }

  return { bytes, width, height };
}

export type VietQrBmpResult =
  | {
      ok: true;
      uri: string;
      version: number;
      moduleCount: number;
      width: number;
      height: number;
      byteLength: number;
    }
  | {
      ok: false;
      reason: 'empty' | 'too-long';
      byteLength: number;
      maxBytes: number;
    };

/**
 * Safely encodes an EMVCo/NAPAS 247 VietQR payload string into a local `data:image/bmp;base64,...` URI.
 * Never calls external URLs, never writes to disk, and never throws on oversized or empty inputs.
 */
export function buildVietQrBmpDataUri(
  payload: string,
  options?: { scale?: number; quietZone?: number },
): VietQrBmpResult {
  const utf8 = encodeUtf8Bytes(payload);
  const byteLength = utf8.byteLength;
  if (byteLength === 0) {
    return { ok: false, reason: 'empty', byteLength: 0, maxBytes: QR_MAX_UTF8_BYTES };
  }
  if (byteLength > QR_MAX_UTF8_BYTES) {
    return { ok: false, reason: 'too-long', byteLength, maxBytes: QR_MAX_UTF8_BYTES };
  }
  try {
    const matrix = encodeVietQrMatrix(payload);
    const bmp = qrMatrixToBmpBytes(matrix.modules, options);
    const b64 = encodeBytesToBase64(bmp.bytes);
    return {
      ok: true,
      uri: `data:image/bmp;base64,${b64}`,
      version: matrix.version,
      moduleCount: matrix.size,
      width: bmp.width,
      height: bmp.height,
      byteLength,
    };
  } catch {
    return { ok: false, reason: 'too-long', byteLength, maxBytes: QR_MAX_UTF8_BYTES };
  }
}
