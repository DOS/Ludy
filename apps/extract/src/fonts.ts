// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';
import * as fontkitModule from '@pdf-lib/fontkit';
import { degrees, type Color, type PDFDocument, type PDFFont, type PDFPage } from 'pdf-lib';

export type FontWeight = 'regular' | 'bold';
export type PageRotation = 0 | 90 | 180 | 270;

type PrimaryFontSubset = 'latin' | 'vietnamese' | 'latin-ext';
type CjkFontSubset = 'cjk-sc' | 'cjk-tc' | 'cjk-jp' | 'cjk-kr';
type FontSubset = PrimaryFontSubset | CjkFontSubset;
type FontKey = `${FontWeight}:${FontSubset}`;
type FontkitInstance = Parameters<PDFDocument['registerFontkit']>[0];

interface FontSpec {
  readonly dir: 'primary' | 'cjk';
  readonly file: string;
  readonly sha256: string;
}

const FONT_DIR = fileURLToPath(new URL('../assets/fonts/be-vietnam-pro', import.meta.url));
const CJK_FONT_DIR = fileURLToPath(new URL('../assets/fonts/noto-sans-cjk', import.meta.url));
const PRIMARY_SUBSET_ORDER: readonly PrimaryFontSubset[] = ['latin', 'vietnamese', 'latin-ext'];
const CJK_SUBSET_ORDER: readonly CjkFontSubset[] = ['cjk-sc', 'cjk-tc', 'cjk-jp', 'cjk-kr'];
const SUBSET_ORDER: readonly FontSubset[] = [...PRIMARY_SUBSET_ORDER, ...CJK_SUBSET_ORDER];

const FONT_FILES: Record<FontKey, FontSpec> = {
  'regular:latin': {
    dir: 'primary',
    file: 'be-vietnam-pro-latin-400-normal.woff',
    sha256: 'c0190200223755a3c52bb47b9cf6c3604f19288599cfbbe5026904d5d439f7d7',
  },
  'regular:latin-ext': {
    dir: 'primary',
    file: 'be-vietnam-pro-latin-ext-400-normal.woff',
    sha256: 'efff7513dcb30c597007e5d55f8fe5563d0023b276b120b711fad71e0845a9d5',
  },
  'regular:vietnamese': {
    dir: 'primary',
    file: 'be-vietnam-pro-vietnamese-400-normal.woff',
    sha256: '4d50c7991ca377aef28fb1fb24d4ce7ea64d69f6bd2661e7e74fb9d9fef11dc0',
  },
  'bold:latin': {
    dir: 'primary',
    file: 'be-vietnam-pro-latin-700-normal.woff',
    sha256: 'f44cc3417bd1fcbddaaec0c02d5383dfcf34a16ef1fc32f8cf179ea4a468861b',
  },
  'bold:latin-ext': {
    dir: 'primary',
    file: 'be-vietnam-pro-latin-ext-700-normal.woff',
    sha256: 'f3e8165ac1f16aa7967f7368ebc2b1189acc54abf540312ff97463ed9205af21',
  },
  'bold:vietnamese': {
    dir: 'primary',
    file: 'be-vietnam-pro-vietnamese-700-normal.woff',
    sha256: '4fa311d11645e588ac98d0e665920fd55eb0eb624c600d9e5dd007f4b9d5159c',
  },
  'regular:cjk-sc': {
    dir: 'cjk',
    file: 'noto-sans-sc-chinese-simplified-400-normal.woff',
    sha256: 'dc20a86875ff056a6332c353bc9a82d199bb2e5aae1d444f912c1fbff783bfa5',
  },
  'bold:cjk-sc': {
    dir: 'cjk',
    file: 'noto-sans-sc-chinese-simplified-700-normal.woff',
    sha256: '22c4ff81e88902b3768f2f1d8b5cf8aa7de0bc134e4238792e3ac0a3ecdec11a',
  },
  'regular:cjk-tc': {
    dir: 'cjk',
    file: 'noto-sans-tc-chinese-traditional-400-normal.woff',
    sha256: 'e7db2b36ecbc23a70db88a67fc4d21c6d82b4f672e0668b3e1577f4b218f35e0',
  },
  'bold:cjk-tc': {
    dir: 'cjk',
    file: 'noto-sans-tc-chinese-traditional-700-normal.woff',
    sha256: '9c47d3457e1fbf9057d48a68d6f176d23cf9c64addf71cc46b930bb2687477fe',
  },
  'regular:cjk-jp': {
    dir: 'cjk',
    file: 'noto-sans-jp-japanese-400-normal.woff',
    sha256: '4623842dba69d1ef22e320c24eb9be35aa1e019d20084bb89590275d325b6baf',
  },
  'bold:cjk-jp': {
    dir: 'cjk',
    file: 'noto-sans-jp-japanese-700-normal.woff',
    sha256: '25d79d95fa97738e81d9ffa15e242c09c16d4458256de837806c983b7696e30f',
  },
  'regular:cjk-kr': {
    dir: 'cjk',
    file: 'noto-sans-kr-korean-400-normal.woff',
    sha256: '07fd06c95c93e8a1a6f5e7044751b8d05b1747a8939f577e738d13876aad2b7b',
  },
  'bold:cjk-kr': {
    dir: 'cjk',
    file: 'noto-sans-kr-korean-700-normal.woff',
    sha256: 'ecd9994c8d35fef9b7a411b7593bea2d3ed3556a8515a4011de34cd7070fbcaf',
  },
};

const WOFF_SIGNATURE = 0x774f4646; // 'wOFF'
const WOFF_HEADER_BYTES = 44;
const WOFF_TABLE_ENTRY_BYTES = 20;
const SFNT_HEADER_BYTES = 12;
const SFNT_TABLE_RECORD_BYTES = 16;
const MAX_SFNT_BYTES = 4 * 1024 * 1024;
const MAX_TABLES = 64;

const FALLBACK_CHAR_MAP: Record<string, string> = {
  '\u00a0': ' ',
  '\u2013': '-',
  '\u2014': '-',
  '\u2015': '-',
  '\u2212': '-',
  '\u2018': "'",
  '\u2019': "'",
  '\u201a': ',',
  '\u201c': '"',
  '\u201d': '"',
  '\u201e': '"',
  '\u2026': '...',
  '\u2022': '*',
  '\u2713': 'x',
  '\u2714': 'x',
  '\u2715': 'x',
  '\u2717': 'x',
};

const NO_LINE_START_PUNCTUATION = new Set([
  '\uff0c', // ，
  '\u3002', // 。
  '\u3001', // 、
  '\uff1b', // ；
  '\uff1a', // ：
  '\uff01', // ！
  '\uff1f', // ？
  '\uff09', // ）
  '\u300b', // 》
  '\u3011', // 】
  '\u300d', // 」
  '\u300f', // 』
  '\u201d', // ”
  '\u2019', // ’
  '\u3009', // 〉
  '\u3015', // 〕
  '\u3017', // 〗
  '\u3019', // 〙
  '\u301b', // 〛
  '\uff0e', // ．
  '\uff3d', // ］
  '\uff5d', // ｝
  '\u30fc', // ー
  '\u3005', // 々
  '\u309d', // ゝ
  '\u309e', // ゞ
  '\u30fd', // ヽ
  '\u30fe', // ヾ
  '.',
  ',',
  ';',
  ':',
  '!',
  '?',
  ')',
  ']',
  '}',
]);

const ASCII_OPEN_PUNCTUATION = new Set(['(', '[', '{']);

const NO_LINE_END_PUNCTUATION = new Set([
  '\uff08', // （
  '\u300a', // 《
  '\u3010', // 【
  '\u300c', // 「
  '\u300e', // 『
  '\u201c', // “
  '\u2018', // ‘
  '\u3008', // 〈
  '\u3014', // 〔
  '\u3016', // 〖
  '\u3018', // 〘
  '\u301a', // 〚
  '\uff3b', // ［
  '\uff5b', // ｛
]);

function isPrivateUseCodePoint(cp: number): boolean {
  return (
    (cp >= 0xe000 && cp <= 0xf8ff) ||
    (cp >= 0xf0000 && cp <= 0xffffd) ||
    (cp >= 0x100000 && cp <= 0x10fffd)
  );
}

function isHangulCodePoint(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x11ff) ||
    (cp >= 0x3130 && cp <= 0x318f) ||
    (cp >= 0xa960 && cp <= 0xa97f) ||
    (cp >= 0xac00 && cp <= 0xd7ff)
  );
}

export function isCjkBreakableCodePoint(cp: number): boolean {
  return (
    (cp >= 0x2e80 && cp <= 0x312f) ||
    (cp >= 0x3190 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) ||
    (cp >= 0xff00 && cp <= 0xffef) ||
    (cp >= 0x20000 && cp <= 0x323af) ||
    isHangulCodePoint(cp)
  );
}

export function isNoLineStartPunctuation(ch: string): boolean {
  return NO_LINE_START_PUNCTUATION.has(ch);
}

export function isNoLineEndPunctuation(ch: string): boolean {
  return NO_LINE_END_PUNCTUATION.has(ch);
}

export function isAsciiOpenPunctuation(ch: string): boolean {
  return ASCII_OPEN_PUNCTUATION.has(ch);
}

function isEnclosedHangulCodePoint(cp: number): boolean {
  return (
    (cp >= 0x3200 && cp <= 0x321e) || // Parenthesized Hangul (includes U+321C ㈜)
    (cp >= 0x3260 && cp <= 0x327f) || // Circled Hangul and Korean standard symbol
    (cp >= 0xffa0 && cp <= 0xffdc) // Halfwidth Hangul compatibility jamo
  );
}

function candidateCjkSubsetsForCodePoint(cp: number): readonly CjkFontSubset[] {
  if (isPrivateUseCodePoint(cp)) return [];
  if (isHangulCodePoint(cp)) return ['cjk-kr'];
  if (isEnclosedHangulCodePoint(cp)) return ['cjk-kr', 'cjk-sc', 'cjk-tc', 'cjk-jp'];
  if (isCjkBreakableCodePoint(cp)) return CJK_SUBSET_ORDER;
  if (cp >= 0x0080 && cp <= 0xffff) return ['cjk-sc'];
  return [];
}

export function tokenizeBreakableText(raw: string, trailingNextIsCjk = false): string[] {
  if (raw.length === 0) return [];
  const tokens: string[] = [];
  let pendingPrefix = '';
  let current = '';
  let cachedOpenScanEnd = -1;
  let cachedOpenScanResult = false;

  const flushCurrent = (): void => {
    if (current.length > 0) {
      tokens.push(current);
      current = '';
    }
  };

  // Memoize forward opener scans so long runs of ASCII openers stay O(n).
  const openLeadsToCjk = (afterIdx: number): boolean => {
    if (afterIdx <= cachedOpenScanEnd) return cachedOpenScanResult;
    let pos = afterIdx;
    while (pos < raw.length) {
      const nextCp = raw.codePointAt(pos)!;
      const nextCh = String.fromCodePoint(nextCp);
      if (isNoLineEndPunctuation(nextCh) || ASCII_OPEN_PUNCTUATION.has(nextCh)) {
        pos += nextCh.length;
        continue;
      }
      cachedOpenScanEnd = pos;
      cachedOpenScanResult = isCjkBreakableCodePoint(nextCp);
      return cachedOpenScanResult;
    }
    cachedOpenScanEnd = raw.length;
    cachedOpenScanResult = trailingNextIsCjk;
    return cachedOpenScanResult;
  };

  let idx = 0;
  while (idx < raw.length) {
    const cp = raw.codePointAt(idx)!;
    const ch = String.fromCodePoint(cp);
    idx += ch.length;

    if (
      isNoLineEndPunctuation(ch) ||
      (ASCII_OPEN_PUNCTUATION.has(ch) && openLeadsToCjk(idx))
    ) {
      flushCurrent();
      pendingPrefix += ch;
      continue;
    }

    if (isNoLineStartPunctuation(ch)) {
      if (current.length > 0) {
        current += ch;
      } else if (pendingPrefix.length > 0) {
        current = pendingPrefix + ch;
        pendingPrefix = '';
      } else if (tokens.length > 0) {
        const lastIdx = tokens.length - 1;
        tokens[lastIdx] = `${tokens[lastIdx]!}${ch}`;
      } else {
        current = ch;
      }
      continue;
    }

    if (isCjkBreakableCodePoint(cp)) {
      flushCurrent();
      tokens.push(pendingPrefix + ch);
      pendingPrefix = '';
      continue;
    }

    if (pendingPrefix.length > 0) {
      flushCurrent();
      current = pendingPrefix + ch;
      pendingPrefix = '';
    } else {
      current += ch;
    }
  }

  if (pendingPrefix.length > 0) {
    current += pendingPrefix;
  }
  flushCurrent();
  return tokens;
}

const ROTATION_TRIG: Record<PageRotation, { readonly cos: number; readonly sin: number }> = {
  0: { cos: 1, sin: 0 },
  90: { cos: 0, sin: 1 },
  180: { cos: -1, sin: 0 },
  270: { cos: 0, sin: -1 },
};

// Cached decoded SFNT buffers and fontkit faces across requests; every source WOFF file is verified by SHA-256 on first load.
const cachedSfnt = new Map<FontKey, Uint8Array>();

interface FontkitGlyph {
  readonly bbox?: {
    readonly minY?: number;
    readonly maxY?: number;
  };
}

interface FontkitFace {
  readonly unitsPerEm?: number;
  readonly capHeight?: number;
  readonly ascent?: number;
  readonly characterSet?: readonly number[];
  glyphForCodePoint?(codePoint: number): FontkitGlyph;
}

const cachedFontkitFaces = new Map<FontKey, FontkitFace>();
const cachedCodePoints = new Map<FontKey, Set<number>>();

interface FontkitModuleShape {
  create?: FontkitInstance['create'];
  default?: FontkitInstance;
}

function resolveFontkit(): FontkitInstance {
  const mod = fontkitModule as FontkitModuleShape;
  if (typeof mod.create === 'function') {
    return { create: mod.create };
  }
  if (mod.default && typeof mod.default.create === 'function') {
    return mod.default;
  }
  throw new Error('Be Vietnam Pro fonts require @pdf-lib/fontkit');
}

interface WoffTable {
  readonly tagBytes: Uint8Array;
  readonly tagSortKey: number;
  readonly offset: number;
  readonly compLength: number;
  readonly origLength: number;
  readonly origChecksum: number;
}

function unwrapWoffToSfnt(woff: Uint8Array, fileName: string): Uint8Array {
  if (woff.byteLength < WOFF_HEADER_BYTES) {
    throw new Error(`Invalid WOFF font header: ${fileName}`);
  }
  const view = new DataView(woff.buffer, woff.byteOffset, woff.byteLength);
  const signature = view.getUint32(0, false);
  const flavor = view.getUint32(4, false);
  const totalWoffLength = view.getUint32(8, false);
  const numTables = view.getUint16(12, false);
  const reserved = view.getUint16(14, false);
  const totalSfntSize = view.getUint32(16, false);

  if (
    signature !== WOFF_SIGNATURE ||
    reserved !== 0 ||
    totalWoffLength !== woff.byteLength ||
    numTables < 1 ||
    numTables > MAX_TABLES ||
    totalSfntSize < SFNT_HEADER_BYTES + numTables * SFNT_TABLE_RECORD_BYTES ||
    totalSfntSize > MAX_SFNT_BYTES
  ) {
    throw new Error(`Invalid WOFF structure: ${fileName}`);
  }

  const directoryEnd = WOFF_HEADER_BYTES + numTables * WOFF_TABLE_ENTRY_BYTES;
  if (directoryEnd > woff.byteLength) {
    throw new Error(`Truncated WOFF table directory: ${fileName}`);
  }

  const tables: WoffTable[] = [];
  for (let i = 0; i < numTables; i++) {
    const entryOffset = WOFF_HEADER_BYTES + i * WOFF_TABLE_ENTRY_BYTES;
    const tagBytes = woff.subarray(entryOffset, entryOffset + 4);
    const tagSortKey = view.getUint32(entryOffset, false);
    const offset = view.getUint32(entryOffset + 4, false);
    const compLength = view.getUint32(entryOffset + 8, false);
    const origLength = view.getUint32(entryOffset + 12, false);
    const origChecksum = view.getUint32(entryOffset + 16, false);

    if (
      compLength > origLength ||
      offset < directoryEnd ||
      offset + compLength > woff.byteLength ||
      origLength > totalSfntSize
    ) {
      throw new Error(`Corrupt WOFF table entry: ${fileName}`);
    }
    tables.push({ tagBytes, tagSortKey, offset, compLength, origLength, origChecksum });
  }

  tables.sort((a, b) => a.tagSortKey - b.tagSortKey);

  const sfnt = new Uint8Array(totalSfntSize);
  const sfntView = new DataView(sfnt.buffer);
  const entrySelector = Math.floor(Math.log2(numTables));
  const searchRange = (1 << entrySelector) * 16;
  const rangeShift = numTables * 16 - searchRange;

  sfntView.setUint32(0, flavor, false);
  sfntView.setUint16(4, numTables, false);
  sfntView.setUint16(6, searchRange, false);
  sfntView.setUint16(8, entrySelector, false);
  sfntView.setUint16(10, rangeShift, false);

  let recordOffset = SFNT_HEADER_BYTES;
  let dataOffset = SFNT_HEADER_BYTES + numTables * SFNT_TABLE_RECORD_BYTES;

  for (const table of tables) {
    const rawSlice = woff.subarray(table.offset, table.offset + table.compLength);
    const tableData =
      table.compLength < table.origLength ? inflateSync(rawSlice, { maxOutputLength: table.origLength }) : rawSlice;
    if (tableData.byteLength !== table.origLength) {
      throw new Error(`Unexpected SFNT table size in ${fileName}`);
    }
    const paddedLength = (table.origLength + 3) & ~3;
    if (dataOffset + paddedLength > sfnt.byteLength) {
      throw new Error(`SFNT table exceeds declared total size in ${fileName}`);
    }

    sfnt.set(table.tagBytes, recordOffset);
    sfntView.setUint32(recordOffset + 4, table.origChecksum, false);
    sfntView.setUint32(recordOffset + 8, dataOffset, false);
    sfntView.setUint32(recordOffset + 12, table.origLength, false);
    sfnt.set(tableData, dataOffset);

    recordOffset += SFNT_TABLE_RECORD_BYTES;
    dataOffset += paddedLength;
  }

  return sfnt;
}

function readVerifiedSfnt(key: FontKey): Uint8Array {
  const existing = cachedSfnt.get(key);
  if (existing) return existing;

  const spec = FONT_FILES[key];
  const baseDir = spec.dir === 'cjk' ? CJK_FONT_DIR : FONT_DIR;
  const filePath = join(baseDir, spec.file);
  const woff = new Uint8Array(readFileSync(filePath));
  const digest = createHash('sha256').update(woff).digest('hex');
  if (digest !== spec.sha256) {
    throw new Error(`Font integrity check failed for ${spec.file}`);
  }
  return unwrapWoffToSfnt(woff, spec.file);
}

function loadSfntBytes(key: FontKey): Uint8Array {
  const existing = cachedSfnt.get(key);
  if (existing) return existing;

  const sfnt = readVerifiedSfnt(key);
  cachedSfnt.set(key, sfnt);
  return sfnt;
}

function loadFontkitFace(key: FontKey): FontkitFace {
  const existing = cachedFontkitFaces.get(key);
  if (existing) return existing;
  const sfnt = loadSfntBytes(key);
  const face = resolveFontkit().create(sfnt) as unknown as FontkitFace;
  cachedFontkitFaces.set(key, face);
  return face;
}

function loadSubsetCodePoints(key: FontKey): Set<number> {
  const existing = cachedCodePoints.get(key);
  if (existing) return existing;
  const cachedFace = cachedFontkitFaces.get(key);
  if (cachedFace) {
    const codePoints = new Set<number>(cachedFace.characterSet ?? []);
    cachedCodePoints.set(key, codePoints);
    return codePoints;
  }
  // Probe via a temporary buffer/face so unused CJK subsets are not pinned in process memory.
  const sfnt = readVerifiedSfnt(key);
  const face = resolveFontkit().create(sfnt) as unknown as FontkitFace;
  const codePoints = new Set<number>(face.characterSet ?? []);
  cachedCodePoints.set(key, codePoints);
  return codePoints;
}

interface LoadedSubsetFont {
  readonly font: PDFFont;
  readonly face: FontkitFace;
  readonly codePoints: Set<number>;
}

export interface VerticalTextExtents {
  readonly ascentPt: number;
  readonly descentPt: number;
}

export interface FontRun {
  readonly text: string;
  readonly font: PDFFont;
}

export interface DrawTextOptions {
  readonly weight: FontWeight;
  readonly sizePt: number;
  readonly color: Color;
  readonly x: number;
  readonly y: number;
  readonly rotateDeg?: PageRotation | undefined;
}

export class PdfFontContext {
  private readonly pdfDoc: PDFDocument;
  private readonly fonts = new Map<FontKey, LoadedSubsetFont>();
  private readonly replacedCodePoints = new Set<number>();

  private constructor(pdfDoc: PDFDocument) {
    this.pdfDoc = pdfDoc;
  }

  getUnsupportedCodePoints(): number[] {
    return [...this.replacedCodePoints].sort((a, b) => a - b);
  }

  hasUnsupportedGlyphs(): boolean {
    return this.replacedCodePoints.size > 0;
  }

  static async create(pdfDoc: PDFDocument): Promise<PdfFontContext> {
    pdfDoc.registerFontkit(resolveFontkit());
    const ctx = new PdfFontContext(pdfDoc);
    // Warm the primary Latin and Vietnamese subsets upfront so font fallback never fails.
    await ctx.getSubset('regular', 'latin');
    await ctx.getSubset('regular', 'vietnamese');
    await ctx.getSubset('regular', 'latin-ext');
    return ctx;
  }

  private async getSubset(weight: FontWeight, subset: FontSubset): Promise<LoadedSubsetFont> {
    const key: FontKey = `${weight}:${subset}`;
    const existing = this.fonts.get(key);
    if (existing) return existing;

    const sfnt = loadSfntBytes(key);
    const font = await this.pdfDoc.embedFont(sfnt, { subset: true });
    const face = loadFontkitFace(key);
    const codePoints = new Set(font.getCharacterSet());
    cachedCodePoints.set(key, codePoints);
    const loaded: LoadedSubsetFont = { font, face, codePoints };
    this.fonts.set(key, loaded);
    return loaded;
  }

  async preloadWeight(weight: FontWeight): Promise<void> {
    // Only preload primary Be Vietnam Pro subsets; CJK fallback fonts load lazily on demand.
    for (const subset of PRIMARY_SUBSET_ORDER) {
      await this.getSubset(weight, subset);
    }
  }

  private pickPrimarySubsetForCodePoint(weight: FontWeight, codePoint: number): LoadedSubsetFont | undefined {
    for (const subset of PRIMARY_SUBSET_ORDER) {
      const loaded = this.fonts.get(`${weight}:${subset}`);
      if (loaded && loaded.codePoints.has(codePoint)) {
        return loaded;
      }
    }
    return undefined;
  }

  private async ensureCjkSubsetForCodePoint(weight: FontWeight, codePoint: number): Promise<boolean> {
    // Fast path: check CJK subsets already embedded in this document.
    for (const subset of CJK_SUBSET_ORDER) {
      const loaded = this.fonts.get(`${weight}:${subset}`);
      if (loaded && loaded.codePoints.has(codePoint)) {
        return true;
      }
    }

    // Probe candidate CJK fontkit faces lazily without embedding unused fonts into the PDF.
    const candidates = candidateCjkSubsetsForCodePoint(codePoint);
    for (const subset of candidates) {
      const key: FontKey = `${weight}:${subset}`;
      if (this.fonts.has(key)) continue;
      if (loadSubsetCodePoints(key).has(codePoint)) {
        await this.getSubset(weight, subset);
        return true;
      }
    }
    return false;
  }

  private pickSubsetForCodePoint(weight: FontWeight, codePoint: number): LoadedSubsetFont | undefined {
    for (const subset of SUBSET_ORDER) {
      const loaded = this.fonts.get(`${weight}:${subset}`);
      if (loaded && loaded.codePoints.has(codePoint)) {
        return loaded;
      }
    }
    return undefined;
  }

  private pickFontForCodePoint(weight: FontWeight, codePoint: number): PDFFont | undefined {
    return this.pickSubsetForCodePoint(weight, codePoint)?.font;
  }

  private defaultSubset(weight: FontWeight): LoadedSubsetFont {
    const loaded = this.fonts.get(`${weight}:latin`);
    if (!loaded) {
      throw new Error(`Font weight not preloaded: ${weight}`);
    }
    return loaded;
  }

  private defaultFont(weight: FontWeight): PDFFont {
    return this.defaultSubset(weight).font;
  }

  private normalizeControlChars(raw: string, preserveNewlines: boolean): string {
    const unified = raw.normalize('NFC').replace(/\r\n?|[\u2028\u2029]/g, '\n');
    let out = '';
    for (const ch of unified) {
      const cp = ch.codePointAt(0);
      if (cp === undefined) continue;
      if (ch === '\n') {
        out += preserveNewlines ? '\n' : ' ';
        continue;
      }
      if (ch === '\t') {
        out += ' ';
        continue;
      }
      // Strip C0/C1 control characters and directional/zero-width formatting characters.
      if (
        cp <= 0x1f ||
        (cp >= 0x7f && cp <= 0x9f) ||
        (cp >= 0x200b && cp <= 0x200f) ||
        (cp >= 0x202a && cp <= 0x202e) ||
        (cp >= 0x2066 && cp <= 0x2069) ||
        cp === 0xfeff
      ) {
        continue;
      }
      out += ch;
    }
    return out;
  }

  async sanitize(raw: string, weight: FontWeight, preserveNewlines = false): Promise<string> {
    await this.preloadWeight(weight);
    const cleaned = this.normalizeControlChars(raw, preserveNewlines);
    let out = '';
    for (const ch of cleaned) {
      if (ch === '\n') {
        out += '\n';
        continue;
      }
      const cp = ch.codePointAt(0);
      if (cp === undefined) continue;
      if (this.pickPrimarySubsetForCodePoint(weight, cp)) {
        out += ch;
        continue;
      }
      const mapped = FALLBACK_CHAR_MAP[ch];
      if (mapped !== undefined) {
        out += mapped;
        continue;
      }
      if (await this.ensureCjkSubsetForCodePoint(weight, cp)) {
        out += ch;
        continue;
      }
      this.replacedCodePoints.add(cp);
      out += '?';
    }
    return out;
  }

  private segmentSanitized(text: string, weight: FontWeight): FontRun[] {
    if (text.length === 0) return [];

    const fallback = this.defaultFont(weight);
    const runs: FontRun[] = [];
    let currentFont: PDFFont | undefined;
    let currentText = '';

    for (const ch of text) {
      const cp = ch.codePointAt(0) ?? 0x3f;
      const font = this.pickFontForCodePoint(weight, cp) ?? fallback;
      if (font === currentFont) {
        currentText += ch;
      } else {
        if (currentFont && currentText.length > 0) {
          runs.push({ text: currentText, font: currentFont });
        }
        currentFont = font;
        currentText = ch;
      }
    }
    if (currentFont && currentText.length > 0) {
      runs.push({ text: currentText, font: currentFont });
    }
    return runs;
  }

  async segment(raw: string, weight: FontWeight): Promise<FontRun[]> {
    const text = await this.sanitize(raw, weight, false);
    return this.segmentSanitized(text, weight);
  }

  // Callers must pass text already returned by sanitize() so required subsets are embedded and ? fallbacks are recorded.
  measureSanitizedWidth(text: string, weight: FontWeight, sizePt: number): number {
    const runs = this.segmentSanitized(text, weight);
    let width = 0;
    for (const run of runs) {
      width += run.font.widthOfTextAtSize(run.text, sizePt);
    }
    return width;
  }

  async measureWidth(raw: string, weight: FontWeight, sizePt: number): Promise<number> {
    const runs = await this.segment(raw, weight);
    let width = 0;
    for (const run of runs) {
      width += run.font.widthOfTextAtSize(run.text, sizePt);
    }
    return width;
  }

  async measureVerticalExtents(raw: string, weight: FontWeight, sizePt: number): Promise<VerticalTextExtents> {
    await this.preloadWeight(weight);
    const text = await this.sanitize(raw, weight, false);
    let maxYEm = Number.NEGATIVE_INFINITY;
    let minYEm = Number.POSITIVE_INFINITY;

    for (const ch of text) {
      const cp = ch.codePointAt(0) ?? 0x3f;
      const subset = this.pickSubsetForCodePoint(weight, cp) ?? this.defaultSubset(weight);
      const upem = subset.face.unitsPerEm && subset.face.unitsPerEm > 0 ? subset.face.unitsPerEm : 1000;
      const bbox = subset.face.glyphForCodePoint?.(cp)?.bbox;
      if (
        bbox &&
        typeof bbox.maxY === 'number' &&
        Number.isFinite(bbox.maxY) &&
        typeof bbox.minY === 'number' &&
        Number.isFinite(bbox.minY) &&
        bbox.maxY >= bbox.minY
      ) {
        const topEm = bbox.maxY / upem;
        const botEm = bbox.minY / upem;
        if (topEm > maxYEm) maxYEm = topEm;
        if (botEm < minYEm) minYEm = botEm;
      }
    }

    if (!Number.isFinite(maxYEm) || !Number.isFinite(minYEm)) {
      const fallback = this.defaultSubset(weight).face;
      const upem = fallback.unitsPerEm && fallback.unitsPerEm > 0 ? fallback.unitsPerEm : 1000;
      const capEm = (fallback.capHeight && fallback.capHeight > 0 ? fallback.capHeight : (fallback.ascent ?? 740)) / upem;
      return { ascentPt: capEm * sizePt, descentPt: 0 };
    }

    return {
      ascentPt: Math.max(0, maxYEm) * sizePt,
      descentPt: Math.max(0, -minYEm) * sizePt,
    };
  }

  async wrapLines(raw: string, weight: FontWeight, sizePt: number, maxWidthPt: number): Promise<string[]> {
    const cleaned = await this.sanitize(raw, weight, true);
    const paragraphs = cleaned.split('\n');
    const lines: string[] = [];
    const safeMax = Math.max(sizePt * 0.75, maxWidthPt);

    for (const paragraph of paragraphs) {
      const trimmed = paragraph.trim();
      if (trimmed.length === 0) {
        lines.push('');
        continue;
      }
      const words = trimmed.split(/\s+/);
      let current = '';

      for (let wIdx = 0; wIdx < words.length; wIdx++) {
        const word = words[wIdx]!;
        const tokens = tokenizeBreakableText(word);
        for (let tIdx = 0; tIdx < tokens.length; tIdx++) {
          const token = tokens[tIdx]!;
          const needsSpace = current.length > 0 && tIdx === 0;
          const candidate = needsSpace ? `${current} ${token}` : current + token;
          if (this.measureSanitizedWidth(candidate, weight, sizePt) <= safeMax) {
            current = candidate;
            continue;
          }
          if (current.length > 0) {
            lines.push(current);
            current = '';
          }
          if (this.measureSanitizedWidth(token, weight, sizePt) <= safeMax) {
            current = token;
            continue;
          }
          // Break an unbroken token (for example a SHA-256 hex digest) on codepoint boundaries.
          let chunk = '';
          for (const ch of token) {
            const next = chunk + ch;
            if (chunk.length > 0 && this.measureSanitizedWidth(next, weight, sizePt) > safeMax) {
              const chunkChars = Array.from(chunk);
              if (
                isNoLineStartPunctuation(ch) &&
                chunkChars.length > 1 &&
                !isNoLineEndPunctuation(chunkChars[chunkChars.length - 1]!)
              ) {
                const carry = chunkChars.pop()!;
                lines.push(chunkChars.join(''));
                chunk = carry + ch;
              } else {
                lines.push(chunk);
                chunk = ch;
              }
            } else {
              chunk = next;
            }
          }
          current = chunk;
        }
      }

      if (current.length > 0) {
        lines.push(current);
      }
    }

    return lines.length > 0 ? lines : [''];
  }

  async drawText(page: PDFPage, raw: string, options: DrawTextOptions): Promise<number> {
    const runs = await this.segment(raw, options.weight);
    const rot = options.rotateDeg ?? 0;
    const trig = ROTATION_TRIG[rot];
    let x = options.x;
    let y = options.y;
    let totalWidth = 0;

    for (const run of runs) {
      const runWidth = run.font.widthOfTextAtSize(run.text, options.sizePt);
      page.drawText(run.text, {
        x,
        y,
        size: options.sizePt,
        font: run.font,
        color: options.color,
        rotate: degrees(rot),
      });
      x += runWidth * trig.cos;
      y += runWidth * trig.sin;
      totalWidth += runWidth;
    }
    return totalWidth;
  }
}
