// SPDX-License-Identifier: AGPL-3.0-only
// Zero-dependency ZIP archive builder for eSign audit dossiers (#5965).
// Uses strictly Node built-in node:zlib (crc32, deflateRawSync), matching modules/meetings/src/minutes-docx-file.ts.
// - Method 0 (STORE) for already-compressed binary files (.pdf, .png, .jpg, .jpeg)
// - Method 8 (DEFLATE) for structured text files (.csv, .json, .txt)
// - Strict entry path sanitization, deterministic deduplication, <= 65,535 entries, and <= 150 MiB raw byte budget.
import { crc32, deflateRawSync } from 'node:zlib';
import {
  INVISIBLE_PATTERN,
  SIGN_DOSSIER_MAX_ENTRIES,
  SIGN_DOSSIER_MAX_RAW_BYTES,
} from '@ludy/kernel-contract';
import { DomainError } from '@ludy/kernel-runtime';

export interface DossierZipEntryInput {
  readonly name: string;
  readonly data: Uint8Array;
  readonly compression?: 'store' | 'deflate';
}

export interface DossierZipManifestEntry {
  readonly path: string;
  readonly method: 'store' | 'deflate';
  readonly rawBytes: number;
  readonly compressedBytes: number;
  readonly crc32Hex: string;
}

export interface DossierZipBuildResult {
  readonly bytes: Uint8Array;
  readonly entries: readonly DossierZipManifestEntry[];
  readonly totalRawBytes: number;
}

const DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1;
const DOS_TIME = 0;
const UTF8_NAMES = 0x0800;
const MAX_SEGMENT_CHARS = 80;
const MAX_PATH_CHARS = 180;
const STORE_EXTENSIONS = new Set(['.pdf', '.png', '.jpg', '.jpeg']);
const INVISIBLE_RE = new RegExp(INVISIBLE_PATTERN, 'gu');
const UNSAFE_CHAR_RE = /[<>:"|?*]/g;

function stripControlChars(value: string): string {
  let out = '';
  for (const ch of value) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp <= 0x1f || cp === 0x7f) continue;
    out += ch;
  }
  return out;
}

function truncatePreserveExt(segment: string, maxChars: number): string {
  const chars = Array.from(segment);
  if (chars.length <= maxChars) return segment;
  const dot = segment.lastIndexOf('.');
  if (dot > 0 && dot < segment.length - 1) {
    const ext = segment.slice(dot);
    const extChars = Array.from(ext);
    if (extChars.length <= 12 && maxChars > extChars.length + 2) {
      const stemBudget = maxChars - extChars.length;
      const stem = Array.from(segment.slice(0, dot)).slice(0, stemBudget).join('').replace(/[. ]+$/g, '');
      return `${stem || 'file'}${ext}`;
    }
  }
  return chars.slice(0, maxChars).join('').replace(/[. ]+$/g, '') || 'file';
}

export function sanitizeZipSegment(raw: string, fallback = 'item', maxChars = MAX_SEGMENT_CHARS): string {
  const cleaned = stripControlChars(raw.replace(INVISIBLE_RE, ''))
    .replace(/[\\/]+/g, '-')
    .replace(UNSAFE_CHAR_RE, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+|\.+$/g, '')
    .trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return fallback;
  }
  return truncatePreserveExt(cleaned, maxChars);
}

export function sanitizeZipEntryPath(rawPath: string): string {
  const stripped = stripControlChars(rawPath.replace(INVISIBLE_RE, ''))
    .replace(/\\/g, '/');

  const rawSegments = stripped.split('/');
  const cleanSegments: string[] = [];
  for (let i = 0; i < rawSegments.length; i += 1) {
    const seg = rawSegments[i] ?? '';
    const trimmed = seg.trim();
    if (!trimmed || trimmed === '.' || trimmed === '..') continue;
    // Strip Windows drive letter prefixes like "C:" if present on the first segment.
    const withoutDrive = cleanSegments.length === 0 ? trimmed.replace(/^[A-Za-z]:/, '') : trimmed;
    const cleaned = withoutDrive
      .replace(UNSAFE_CHAR_RE, '-')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^\.+|\.+$/g, '')
      .trim();
    if (!cleaned || cleaned === '.' || cleaned === '..') continue;
    cleanSegments.push(truncatePreserveExt(cleaned, MAX_SEGMENT_CHARS));
  }

  if (cleanSegments.length === 0) {
    return 'file';
  }

  let joined = cleanSegments.join('/');
  if (Array.from(joined).length > MAX_PATH_CHARS) {
    const last = cleanSegments[cleanSegments.length - 1]!;
    const prefixSegments = cleanSegments.slice(0, -1);
    const maxLeaf = Math.min(Array.from(last).length, 64);
    const leaf = truncatePreserveExt(last, maxLeaf);
    const remaining = MAX_PATH_CHARS - Array.from(leaf).length - (prefixSegments.length > 0 ? 1 : 0);
    if (remaining <= 8 || prefixSegments.length === 0) {
      joined = truncatePreserveExt(leaf, MAX_PATH_CHARS);
    } else {
      const prefix = Array.from(prefixSegments.join('/')).slice(0, remaining).join('').replace(/\/+$/g, '');
      joined = prefix ? `${prefix}/${leaf}` : leaf;
    }
  }

  return joined || 'file';
}

function dedupeZipEntryPath(sanitizedPath: string, usedLower: Set<string>): string {
  if (!usedLower.has(sanitizedPath.toLowerCase())) {
    usedLower.add(sanitizedPath.toLowerCase());
    return sanitizedPath;
  }
  const slash = sanitizedPath.lastIndexOf('/');
  const dir = slash >= 0 ? sanitizedPath.slice(0, slash + 1) : '';
  const base = slash >= 0 ? sanitizedPath.slice(slash + 1) : sanitizedPath;
  const dot = base.lastIndexOf('.');
  const stem = dot > 0 && dot < base.length - 1 ? base.slice(0, dot) : base;
  const ext = dot > 0 && dot < base.length - 1 ? base.slice(dot) : '';

  for (let n = 2; n <= SIGN_DOSSIER_MAX_ENTRIES + 1; n += 1) {
    const suffix = `-${n}${ext}`;
    const maxStem = Math.max(1, MAX_SEGMENT_CHARS - suffix.length);
    const clippedStem = Array.from(stem).slice(0, maxStem).join('');
    const candidate = `${dir}${clippedStem}${suffix}`;
    if (!usedLower.has(candidate.toLowerCase())) {
      usedLower.add(candidate.toLowerCase());
      return candidate;
    }
  }
  throw new DomainError('SIGN_DOSSIER_TOO_MANY_ENTRIES', 400, 'Too many colliding entries in dossier archive');
}

function resolveCompressionMethod(path: string, explicit?: 'store' | 'deflate'): 0 | 8 {
  if (explicit === 'store') return 0;
  if (explicit === 'deflate') return 8;
  const dot = path.lastIndexOf('.');
  if (dot >= 0) {
    const ext = path.slice(dot).toLowerCase();
    if (STORE_EXTENSIONS.has(ext)) return 0;
  }
  return 8;
}

export function buildDossierZipWithManifest(entries: readonly DossierZipEntryInput[]): DossierZipBuildResult {
  if (entries.length > SIGN_DOSSIER_MAX_ENTRIES) {
    throw new DomainError(
      'SIGN_DOSSIER_TOO_MANY_ENTRIES',
      400,
      `Số lượng tệp trong hồ sơ nén vượt quá giới hạn ${SIGN_DOSSIER_MAX_ENTRIES}`,
    );
  }

  let totalRawBytes = 0;
  for (const entry of entries) {
    totalRawBytes += entry.data.byteLength;
    if (totalRawBytes > SIGN_DOSSIER_MAX_RAW_BYTES) {
      throw new DomainError(
        'SIGN_DOSSIER_TOO_LARGE',
        413,
        'Tổng dung lượng hồ sơ nén vượt quá giới hạn 150 MiB; hãy thu hẹp khoảng ngày hoặc bộ lọc',
      );
    }
  }

  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  const manifest: DossierZipManifestEntry[] = [];
  const usedLower = new Set<string>();
  let offset = 0;

  for (const entry of entries) {
    const cleanPath = dedupeZipEntryPath(sanitizeZipEntryPath(entry.name), usedLower);
    const nameBuf = Buffer.from(cleanPath, 'utf8');
    if (nameBuf.length > 0xffff) {
      throw new DomainError('SIGN_DOSSIER_INVALID_ENTRY_NAME', 400, 'Tên đường dẫn tệp trong hồ sơ nén quá dài');
    }

    const rawBuf = Buffer.from(entry.data.buffer, entry.data.byteOffset, entry.data.byteLength);
    const method = resolveCompressionMethod(cleanPath, entry.compression);
    const payload = method === 0 ? rawBuf : deflateRawSync(rawBuf);
    const crc = crc32(rawBuf) >>> 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(UTF8_NAMES, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(rawBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    parts.push(local, nameBuf, payload);

    const head = Buffer.alloc(46);
    head.writeUInt32LE(0x02014b50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(20, 6);
    head.writeUInt16LE(UTF8_NAMES, 8);
    head.writeUInt16LE(method, 10);
    head.writeUInt16LE(DOS_TIME, 12);
    head.writeUInt16LE(DOS_DATE, 14);
    head.writeUInt32LE(crc, 16);
    head.writeUInt32LE(payload.length, 20);
    head.writeUInt32LE(rawBuf.length, 24);
    head.writeUInt16LE(nameBuf.length, 28);
    head.writeUInt32LE(offset, 42);
    central.push(head, nameBuf);

    offset += local.length + nameBuf.length + payload.length;
    manifest.push({
      path: cleanPath,
      method: method === 0 ? 'store' : 'deflate',
      rawBytes: rawBuf.length,
      compressedBytes: payload.length,
      crc32Hex: crc.toString(16).padStart(8, '0'),
    });
  }

  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);

  return {
    bytes: new Uint8Array(Buffer.concat([...parts, directory, end])),
    entries: manifest,
    totalRawBytes,
  };
}

export function buildDossierZip(entries: readonly DossierZipEntryInput[]): Uint8Array {
  return buildDossierZipWithManifest(entries).bytes;
}
