// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic 5-Folder Tax-Audit Dossier ZIP builder & SHA-256 manifest verifier
// (Wave 8B-1, issue #11096).
// - Zero external dependencies: uses Node built-in node:zlib (crc32, deflateRawSync, inflateRawSync)
//   and node:crypto (createHash).
// - Fixed DOS timestamp (2026-01-01 00:00:00), UTF-8 flag 0x0800, code-point sorted entry order.
// - Zip-Slip traversal guard & Windows reserved filename guard (CON/PRN/AUX/NUL/COM1-9/LPT1-9).
// - RFC 4180 CSV builder with UTF-8 BOM and formula-injection neutralization (preserving ISO dates
//   and signed numbers).
// - Hard caps: maxEntries = 2000, maxRawBytes = 20 MiB, maxOriginalFileBytes = 2 MiB.
// - Explicit DECLARATION_NOT_SENT non-filing status and pure verifyTaxAuditDossierManifest().
import { createHash } from 'node:crypto';
import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib';
import {
  INVISIBLE_PATTERN,
  TAX_AUDIT_DOSSIER_NON_FILING_BANNER_VI,
  TAX_AUDIT_DOSSIER_SCHEMA_VERSION,
  TAX_AUDIT_DOSSIER_STATUS,
  TB_SUPPORTING_ACCOUNT_CODES,
  zTaxAuditDossierManifest,
  type BankAccountBalanceCheck,
  type TaxAuditDossierFolderCountsContract,
  type TaxAuditDossierManifestContract,
  type TaxAuditDossierManifestEntryContract,
  type TaxAuditDossierMissingSourceFindingContract,
  type TaxAuditDossierPeriodStatusContract,
  type TaxAuditDossierScopeContract,
  type TbSupportingRollForwardOut,
} from '@ludy/kernel-contract';
import { DomainError } from '@ludy/kernel-runtime';
import { money } from '@ludy/l10n-vn';
import type { CitEvidenceChecklistResult } from './cit-expense-evidence.ts';

export const TAX_AUDIT_DOSSIER_MAX_ENTRIES = 2_000;
export const TAX_AUDIT_DOSSIER_MAX_RAW_BYTES = 20 * 1024 * 1024;
export const TAX_AUDIT_DOSSIER_MAX_ORIGINAL_FILE_BYTES = 2 * 1024 * 1024;
export const TAX_AUDIT_DOSSIER_MAX_ORIGINAL_TOTAL_BYTES = 16 * 1024 * 1024;

export const TAX_AUDIT_DOSSIER_INDEX_HEADER = [
  'Đường dẫn tệp',
  'Thư mục',
  'Nhóm hồ sơ',
  'Kỳ kế toán',
  'Kích thước (bytes)',
  'SHA-256',
] as const;

const DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1;
const DOS_TIME = 0;
const UTF8_FLAG = 0x0800;
const MAX_SEGMENT_CHARS = 80;
const MAX_PATH_CHARS = 180;
const STORE_EXTENSIONS = new Set(['.pdf', '.png', '.jpg', '.jpeg', '.zip']);
const INVISIBLE_RE = new RegExp(INVISIBLE_PATTERN, 'gu');
const UNSAFE_CHAR_RE = /[<>:"|?*]/g;
const UNSAFE_CHAR_TEST_RE = /[<>:"|?*]/;
const WINDOWS_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_MONTH_RE = /^\d{4}-\d{2}$/;
const SIGNED_NUMBER_RE = /^[+-]?\d+(?:\.\d+)?$/;
const FORMULA_PREFIX_RE = /^[=+\-@\t\r]/;

export function compareCodePoints(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

export function sha256Hex(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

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
      const stem = Array.from(segment.slice(0, dot))
        .slice(0, stemBudget)
        .join('')
        .replace(/[. ]+$/g, '');
      return `${stem || 'file'}${ext}`;
    }
  }
  return chars.slice(0, maxChars).join('').replace(/[. ]+$/g, '') || 'file';
}

function guardWindowsReservedSegment(segment: string): string {
  if (WINDOWS_RESERVED_RE.test(segment)) {
    return `_${segment}`;
  }
  return segment;
}

export function sanitizeTaxDossierSegment(
  raw: string,
  fallback = 'item',
  maxChars = MAX_SEGMENT_CHARS,
): string {
  const cleaned = stripControlChars(raw.replace(INVISIBLE_RE, ''))
    .replace(/[\\/]+/g, '-')
    .replace(UNSAFE_CHAR_RE, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+|[. ]+$/g, '')
    .trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return fallback;
  }
  const guarded = guardWindowsReservedSegment(cleaned);
  return truncatePreserveExt(guarded, maxChars);
}

/**
 * Sanitizes a ZIP entry path against Zip-Slip traversal, Windows drive prefixes, control chars,
 * and Windows reserved filenames (CON/PRN/AUX/NUL/COM1-9/LPT1-9).
 */
export function sanitizeTaxDossierZipPath(rawPath: string): string {
  const stripped = stripControlChars(rawPath.replace(INVISIBLE_RE, '')).replace(/\\/g, '/');
  const rawSegments = stripped.split('/');
  const cleanSegments: string[] = [];

  for (const rawSeg of rawSegments) {
    const trimmed = rawSeg.trim();
    if (!trimmed || trimmed === '.' || trimmed === '..') continue;
    const withoutDrive = cleanSegments.length === 0 ? trimmed.replace(/^[A-Za-z]:/, '') : trimmed;
    const cleaned = withoutDrive
      .replace(UNSAFE_CHAR_RE, '-')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^\.+|[. ]+$/g, '')
      .trim();
    if (!cleaned || cleaned === '.' || cleaned === '..') continue;
    const guarded = guardWindowsReservedSegment(cleaned);
    cleanSegments.push(truncatePreserveExt(guarded, MAX_SEGMENT_CHARS));
  }

  if (cleanSegments.length === 0) return 'file';

  let joined = cleanSegments.join('/');
  if (Array.from(joined).length > MAX_PATH_CHARS) {
    const last = cleanSegments[cleanSegments.length - 1]!;
    const prefixSegments = cleanSegments.slice(0, -1);
    const maxLeaf = Math.min(Array.from(last).length, 64);
    const leaf = guardWindowsReservedSegment(truncatePreserveExt(last, maxLeaf));
    const remaining = MAX_PATH_CHARS - Array.from(leaf).length - (prefixSegments.length > 0 ? 1 : 0);
    if (remaining <= 8 || prefixSegments.length === 0) {
      joined = guardWindowsReservedSegment(truncatePreserveExt(leaf, MAX_PATH_CHARS));
    } else {
      const prefix = Array.from(prefixSegments.join('/'))
        .slice(0, remaining)
        .join('')
        .replace(/\/+$/g, '');
      joined = prefix ? `${prefix}/${leaf}` : leaf;
    }
  }
  return joined || 'file';
}

/**
 * Checks whether a ZIP path is already safe (used by verifyTaxAuditDossierManifest).
 */
export function isSafeTaxDossierZipPath(path: string): boolean {
  if (!path || path.startsWith('/') || path.endsWith('/') || path.includes('\\')) return false;
  if (path.includes('\0') || /^[A-Za-z]:/.test(path)) return false;
  const segments = path.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') return false;
    if (WINDOWS_RESERVED_RE.test(seg)) return false;
    if (UNSAFE_CHAR_TEST_RE.test(seg)) return false;
  }
  return true;
}

/**
 * Neutralizes CSV formula injection (leading =, +, -, @, \t, \r) while preserving ISO dates,
 * ISO YYYY-MM periods, and signed decimal numbers.
 */
export function neutralizeCsvCell(raw: string | number | boolean | null | undefined): string {
  if (raw === null || raw === undefined) return '';
  const text = String(raw);
  if (text.length === 0) return '';
  if (ISO_DATE_RE.test(text) || ISO_MONTH_RE.test(text) || SIGNED_NUMBER_RE.test(text)) {
    return text;
  }
  const trimmedStart = text.trimStart();
  if (FORMULA_PREFIX_RE.test(text) || FORMULA_PREFIX_RE.test(trimmedStart)) {
    return `'${text}`;
  }
  return text;
}

function escapeCsvField(raw: string | number | boolean | null | undefined): string {
  const safe = neutralizeCsvCell(raw);
  if (safe.includes(',') || safe.includes('"') || safe.includes('\n') || safe.includes('\r')) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

/**
 * Builds a deterministic UTF-8 BOM CSV byte buffer with formula-injection neutralization.
 */
export function buildNeutralizedCsvBytes(
  headers: readonly string[],
  rows: ReadonlyArray<ReadonlyArray<string | number | boolean | null | undefined>>,
): Uint8Array {
  const lines: string[] = [headers.map((h) => escapeCsvField(h)).join(',')];
  for (const row of rows) {
    lines.push(row.map((cell) => escapeCsvField(cell)).join(','));
  }
  return Buffer.from(`\uFEFF${lines.join('\n')}\n`, 'utf8');
}

/**
 * Canonical deterministic JSON serialization with recursively code-point sorted object keys.
 */
export function canonicalJsonStringify(value: unknown): string {
  const sortValue = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sortValue);
    if (v !== null && typeof v === 'object') {
      const obj = v as Record<string, unknown>;
      const sorted: Record<string, unknown> = {};
      for (const key of Object.keys(obj).sort(compareCodePoints)) {
        const val = obj[key];
        if (val !== undefined) {
          sorted[key] = sortValue(val);
        }
      }
      return sorted;
    }
    return v;
  };
  return `${JSON.stringify(sortValue(value), null, 2)}\n`;
}

export function computeTaxAuditDossierManifestSha256(
  manifestWithoutHash: Omit<TaxAuditDossierManifestContract, 'manifestSha256'>,
): string {
  return sha256Hex(Buffer.from(canonicalJsonStringify(manifestWithoutHash), 'utf8'));
}

export interface DeterministicZipEntryInput {
  readonly path: string;
  readonly data: Uint8Array;
  readonly compression?: 'store' | 'deflate';
}

export interface DeterministicZipBuildResult {
  readonly bytes: Uint8Array;
  readonly entries: readonly {
    readonly path: string;
    readonly sizeBytes: number;
    readonly sha256: string;
    readonly crc32Hex: string;
    readonly method: 'store' | 'deflate';
  }[];
  readonly totalRawBytes: number;
}

function dedupePath(sanitizedPath: string, usedLower: Set<string>, maxEntries: number): string {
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

  for (let n = 2; n <= maxEntries + 1; n += 1) {
    const suffix = `-${n}${ext}`;
    const maxStem = Math.max(1, MAX_SEGMENT_CHARS - suffix.length);
    const clipped = Array.from(stem).slice(0, maxStem).join('');
    const candidate = `${dir}${guardWindowsReservedSegment(`${clipped}${suffix}`)}`;
    if (!usedLower.has(candidate.toLowerCase())) {
      usedLower.add(candidate.toLowerCase());
      return candidate;
    }
  }
  throw new DomainError(
    'TAX_DOSSIER_TOO_MANY_ENTRIES',
    400,
    'Quá nhiều tệp trùng tên trong hồ sơ kiểm tra thuế',
  );
}

function resolveCompressionMethod(path: string, explicit?: 'store' | 'deflate'): 0 | 8 {
  if (explicit === 'store') return 0;
  if (explicit === 'deflate') return 8;
  const dot = path.lastIndexOf('.');
  if (dot >= 0 && STORE_EXTENSIONS.has(path.slice(dot).toLowerCase())) return 0;
  return 8;
}

/**
 * Zero-dependency deterministic ZIP archive builder (fixed DOS timestamp 2026-01-01, UTF-8 0x0800,
 * code-point sorted entry order, strict entry & raw byte caps).
 */
export function buildDeterministicZip(
  rawEntries: readonly DeterministicZipEntryInput[],
  caps: { maxEntries?: number; maxRawBytes?: number } = {},
): DeterministicZipBuildResult {
  const maxEntries = caps.maxEntries ?? TAX_AUDIT_DOSSIER_MAX_ENTRIES;
  const maxRawBytes = caps.maxRawBytes ?? TAX_AUDIT_DOSSIER_MAX_RAW_BYTES;

  if (rawEntries.length > maxEntries) {
    throw new DomainError(
      'TAX_DOSSIER_TOO_MANY_ENTRIES',
      400,
      `Số lượng tệp trong hồ sơ kiểm tra thuế vượt quá giới hạn ${maxEntries}`,
    );
  }

  let totalRawBytes = 0;
  for (const entry of rawEntries) {
    totalRawBytes += entry.data.byteLength;
    if (totalRawBytes > maxRawBytes) {
      throw new DomainError(
        'TAX_DOSSIER_TOO_LARGE',
        413,
        'Tổng dung lượng hồ sơ kiểm tra thuế vượt quá giới hạn 20 MiB; hãy tắt đính kèm bản gốc hoặc xuất theo từng tháng',
      );
    }
  }

  // Sanitize, sort deterministically by sanitized path before deduplication, then dedupe and final-sort.
  const prepared = rawEntries
    .map((entry, idx) => ({
      sanitized: sanitizeTaxDossierZipPath(entry.path),
      idx,
      data: entry.data,
      compression: entry.compression,
    }))
    .sort((a, b) => compareCodePoints(a.sanitized, b.sanitized) || a.idx - b.idx);

  const usedLower = new Set<string>();
  const resolved = prepared
    .map((item) => ({
      path: dedupePath(item.sanitized, usedLower, maxEntries),
      data: item.data,
      compression: item.compression,
    }))
    .sort((a, b) => compareCodePoints(a.path, b.path));

  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  const manifestEntries: Array<{
    readonly path: string;
    readonly sizeBytes: number;
    readonly sha256: string;
    readonly crc32Hex: string;
    readonly method: 'store' | 'deflate';
  }> = [];

  let offset = 0;
  for (const entry of resolved) {
    const nameBuf = Buffer.from(entry.path, 'utf8');
    if (nameBuf.length > 0xffff) {
      throw new DomainError('TAX_DOSSIER_INVALID_ENTRY_NAME', 400, 'Đường dẫn tệp trong hồ sơ nén quá dài');
    }
    const rawBuf = Buffer.from(entry.data.buffer, entry.data.byteOffset, entry.data.byteLength);
    const method = resolveCompressionMethod(entry.path, entry.compression);
    const payload = method === 0 ? rawBuf : deflateRawSync(rawBuf);
    const crc = crc32(rawBuf) >>> 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(UTF8_FLAG, 6);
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
    head.writeUInt16LE(UTF8_FLAG, 8);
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
    manifestEntries.push({
      path: entry.path,
      sizeBytes: rawBuf.length,
      sha256: sha256Hex(rawBuf),
      crc32Hex: crc.toString(16).padStart(8, '0'),
      method: method === 0 ? 'store' : 'deflate',
    });
  }

  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(resolved.length, 8);
  end.writeUInt16LE(resolved.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);

  return {
    bytes: Buffer.concat([...parts, directory, end]),
    entries: manifestEntries,
    totalRawBytes,
  };
}

export interface ParsedZipEntry {
  readonly path: string;
  readonly method: number;
  readonly data: Buffer;
  readonly crc32Hex: string;
}

/**
 * Minimal pure ZIP reader (supports STORE & DEFLATE) for deterministic verification tests and
 * verifyTaxAuditDossierManifest().
 */
export function parseDeterministicZip(zipBytes: Uint8Array): ParsedZipEntry[] {
  const buf = Buffer.from(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  if (buf.length < 22) {
    throw new Error('ZIP archive truncated: smaller than EOCD header');
  }
  let eocdOffset = -1;
  const searchStart = Math.max(0, buf.length - 65_557);
  for (let i = buf.length - 22; i >= searchStart; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('ZIP EOCD signature not found');
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (cdOffset + cdSize > eocdOffset) {
    throw new Error('ZIP central directory bounds invalid');
  }

  const entries: ParsedZipEntry[] = [];
  let cursor = cdOffset;
  for (let i = 0; i < totalEntries; i += 1) {
    if (cursor + 46 > cdOffset + cdSize || buf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error(`Invalid central directory header at index ${i}`);
    }
    const method = buf.readUInt16LE(cursor + 10);
    const expectedCrc = buf.readUInt32LE(cursor + 16);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localOffset = buf.readUInt32LE(cursor + 42);
    const name = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    cursor += 46 + nameLen + extraLen + commentLen;

    if (localOffset + 30 > cdOffset || buf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error(`Invalid local file header for entry ${name}`);
    }
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > cdOffset) {
      throw new Error(`Compressed data out of bounds for entry ${name}`);
    }
    const compressed = buf.subarray(dataStart, dataEnd);
    let data: Buffer;
    if (method === 0) {
      data = Buffer.from(compressed);
    } else if (method === 8) {
      data = inflateRawSync(compressed);
    } else {
      throw new Error(`Unsupported ZIP compression method ${method} for ${name}`);
    }
    if (data.length !== uncompressedSize) {
      throw new Error(`Uncompressed size mismatch for ${name}`);
    }
    const actualCrc = crc32(data) >>> 0;
    if (actualCrc !== expectedCrc) {
      throw new Error(`CRC-32 mismatch for ${name}`);
    }
    entries.push({
      path: name,
      method,
      data,
      crc32Hex: actualCrc.toString(16).padStart(8, '0'),
    });
  }
  return entries;
}

export interface DossierInvoiceRecord {
  readonly documentId: string;
  readonly periodYm: string;
  readonly direction: 'purchase' | 'sale';
  readonly invoiceDate: string;
  readonly entryDate: string | null;
  readonly invoiceSeries: string;
  readonly invoiceNumber: string;
  readonly partyName: string;
  readonly partyTaxCode: string | null;
  readonly currency: string;
  readonly subtotal: string;
  readonly vatAmount: string;
  readonly total: string;
  readonly paymentMethod: string | null;
  readonly taxAuthorityCode: string | null;
  readonly hasOriginalFile: boolean;
}

export interface DossierOriginalInvoiceFile {
  readonly documentId: string;
  readonly fileId: string;
  readonly periodYm: string;
  readonly direction: 'purchase' | 'sale';
  readonly invoiceSeries: string;
  readonly invoiceNumber: string;
  readonly filename: string;
  readonly contentType: string;
  readonly sha256: string;
  readonly bytes: Uint8Array;
}

export interface DossierBankCheckRecord {
  readonly periodYm: string;
  readonly check: BankAccountBalanceCheck;
}

export interface DossierTaxFilingReceiptRecord {
  readonly id: string;
  readonly period: string;
  readonly returnKind: string;
  readonly fileName: string;
  readonly contentType: string;
  readonly fileSha256: string;
  readonly receiptNumber: string | null;
  readonly submittedOn: string | null;
  readonly recordedAt: string;
}

export interface DossierVatFiledRecord {
  readonly period: string;
  readonly status: string;
  readonly source: string | null;
  readonly carriedIn: string | null;
  readonly deductible: string | null;
  readonly carriedOut: string | null;
  readonly markedAt: string;
}

export interface DossierVatDraftXmlRecord {
  readonly period: string;
  readonly xml: string;
}

export interface TaxAuditDossierBuildInput {
  readonly scope: TaxAuditDossierScopeContract;
  readonly period: string;
  readonly fiscalYearEndMonth: number;
  readonly periods: readonly string[];
  readonly legalEntityId: string;
  readonly invoices: readonly DossierInvoiceRecord[];
  readonly originalFiles: readonly DossierOriginalInvoiceFile[];
  readonly originalFilesSkippedCount: number;
  readonly bankChecks: readonly DossierBankCheckRecord[];
  readonly tbRollForwards: readonly TbSupportingRollForwardOut[];
  readonly citChecklists: readonly CitEvidenceChecklistResult[];
  readonly taxFilingReceipts: readonly DossierTaxFilingReceiptRecord[];
  readonly vatFiledReturns: readonly DossierVatFiledRecord[];
  readonly vatDraftXmls: readonly DossierVatDraftXmlRecord[];
  readonly periodStatuses: readonly TaxAuditDossierPeriodStatusContract[];
  readonly missingSourcePeriods: readonly string[];
  readonly missingSourceFindings: readonly TaxAuditDossierMissingSourceFindingContract[];
  readonly caps?: { maxEntries?: number; maxRawBytes?: number };
}

export interface TaxAuditDossierBuildOutput {
  readonly zipBytes: Uint8Array;
  readonly zipSha256: string;
  readonly manifestSha256: string;
  readonly fileName: string;
  readonly entryCount: number;
  readonly folderCounts: TaxAuditDossierFolderCountsContract;
  readonly manifest: TaxAuditDossierManifestContract;
}

interface PendingDossierEntry {
  readonly path: string;
  readonly folder: string;
  readonly group: string;
  readonly period: string;
  readonly data: Uint8Array;
  readonly compression?: 'store' | 'deflate';
}

function buildFolder01Entries(
  input: TaxAuditDossierBuildInput,
): { entries: PendingDossierEntry[]; originalIncluded: number } {
  const entries: PendingDossierEntry[] = [];
  const sortedInvoices = [...input.invoices].sort(
    (a, b) =>
      compareCodePoints(a.periodYm, b.periodYm) ||
      compareCodePoints(a.direction, b.direction) ||
      compareCodePoints(a.invoiceDate, b.invoiceDate) ||
      compareCodePoints(a.invoiceSeries, b.invoiceSeries) ||
      compareCodePoints(a.invoiceNumber, b.invoiceNumber) ||
      compareCodePoints(a.documentId, b.documentId),
  );

  const invoiceRows = sortedInvoices.map((inv) => [
    inv.periodYm,
    inv.direction === 'purchase' ? 'Mua vào' : 'Bán ra',
    inv.invoiceDate,
    inv.entryDate ?? '',
    inv.invoiceSeries,
    inv.invoiceNumber,
    inv.partyName,
    inv.partyTaxCode ?? '',
    inv.currency,
    inv.subtotal,
    inv.vatAmount,
    inv.total,
    inv.paymentMethod ?? '',
    inv.taxAuthorityCode ?? '',
    inv.hasOriginalFile ? 'yes' : 'no',
    inv.documentId,
  ]);

  entries.push({
    path: '01_Invoices/00_DanhMucHoaDon.csv',
    folder: '01_Invoices',
    group: 'Danh mục hóa đơn mua vào & bán ra',
    period: input.period,
    data: buildNeutralizedCsvBytes(
      [
        'Kỳ kế toán',
        'Loại hóa đơn',
        'Ngày hóa đơn',
        'Ngày hạch toán',
        'Ký hiệu',
        'Số hóa đơn',
        'Đối tác',
        'MST đối tác',
        'Tiền tệ',
        'Tiền hàng',
        'Tiền thuế GTGT',
        'Tổng thanh toán',
        'HTTT',
        'Mã CQT',
        'Có tệp gốc',
        'Mã chứng từ',
      ],
      invoiceRows,
    ),
    compression: 'deflate',
  });

  // Per-period summary using decimal.js
  const summaryRows: Array<Array<string | number>> = [];
  let grandPurchaseCount = 0;
  let grandSaleCount = 0;
  let grandPurchaseSubtotal = money(0);
  let grandPurchaseVat = money(0);
  let grandPurchaseTotal = money(0);
  let grandSaleSubtotal = money(0);
  let grandSaleVat = money(0);
  let grandSaleTotal = money(0);

  for (const ym of input.periods) {
    let pCount = 0;
    let sCount = 0;
    let pSub = money(0);
    let pVat = money(0);
    let pTot = money(0);
    let sSub = money(0);
    let sVat = money(0);
    let sTot = money(0);
    for (const inv of sortedInvoices) {
      if (inv.periodYm !== ym) continue;
      if (inv.direction === 'purchase') {
        pCount += 1;
        pSub = pSub.plus(money(inv.subtotal));
        pVat = pVat.plus(money(inv.vatAmount));
        pTot = pTot.plus(money(inv.total));
      } else {
        sCount += 1;
        sSub = sSub.plus(money(inv.subtotal));
        sVat = sVat.plus(money(inv.vatAmount));
        sTot = sTot.plus(money(inv.total));
      }
    }
    grandPurchaseCount += pCount;
    grandSaleCount += sCount;
    grandPurchaseSubtotal = grandPurchaseSubtotal.plus(pSub);
    grandPurchaseVat = grandPurchaseVat.plus(pVat);
    grandPurchaseTotal = grandPurchaseTotal.plus(pTot);
    grandSaleSubtotal = grandSaleSubtotal.plus(sSub);
    grandSaleVat = grandSaleVat.plus(sVat);
    grandSaleTotal = grandSaleTotal.plus(sTot);

    summaryRows.push([
      ym,
      pCount,
      pSub.toFixed(),
      pVat.toFixed(),
      pTot.toFixed(),
      sCount,
      sSub.toFixed(),
      sVat.toFixed(),
      sTot.toFixed(),
    ]);
  }
  summaryRows.push([
    'TOTAL',
    grandPurchaseCount,
    grandPurchaseSubtotal.toFixed(),
    grandPurchaseVat.toFixed(),
    grandPurchaseTotal.toFixed(),
    grandSaleCount,
    grandSaleSubtotal.toFixed(),
    grandSaleVat.toFixed(),
    grandSaleTotal.toFixed(),
  ]);

  entries.push({
    path: '01_Invoices/invoices_summary.csv',
    folder: '01_Invoices',
    group: 'Tổng hợp hóa đơn theo kỳ',
    period: input.period,
    data: buildNeutralizedCsvBytes(
      [
        'Kỳ kế toán',
        'SL HĐ mua vào',
        'Tiền hàng mua vào',
        'Thuế GTGT mua vào',
        'Tổng mua vào',
        'SL HĐ bán ra',
        'Tiền hàng bán ra',
        'Thuế GTGT bán ra',
        'Tổng bán ra',
      ],
      summaryRows,
    ),
    compression: 'deflate',
  });

  const sortedOriginals = [...input.originalFiles].sort(
    (a, b) =>
      compareCodePoints(a.periodYm, b.periodYm) ||
      compareCodePoints(a.direction, b.direction) ||
      compareCodePoints(a.documentId, b.documentId) ||
      compareCodePoints(a.fileId, b.fileId),
  );
  for (const orig of sortedOriginals) {
    const safeDir = sanitizeTaxDossierSegment(orig.periodYm, 'period');
    const safeBase = sanitizeTaxDossierSegment(
      `${orig.direction}_${orig.invoiceSeries}_${orig.invoiceNumber}_${orig.filename}`,
      'invoice-original',
    );
    entries.push({
      path: `01_Invoices/originals/${safeDir}/${safeBase}`,
      folder: '01_Invoices',
      group: 'Tệp gốc hóa đơn điện tử (XML/PDF)',
      period: orig.periodYm,
      data: orig.bytes,
      compression: orig.contentType === 'application/pdf' ? 'store' : 'deflate',
    });
  }

  return { entries, originalIncluded: sortedOriginals.length };
}

function buildFolder02Entries(input: TaxAuditDossierBuildInput): PendingDossierEntry[] {
  const sortedChecks = [...input.bankChecks].sort(
    (a, b) =>
      compareCodePoints(a.periodYm, b.periodYm) ||
      compareCodePoints(a.check.bankAccount, b.check.bankAccount),
  );

  const csvRows = sortedChecks.map(({ periodYm, check }) => [
    periodYm,
    check.bankAccount,
    check.asOfDate,
    check.statementBalance,
    check.ledgerBalance,
    check.difference,
    check.matched ? 'matched' : 'mismatch',
    check.likelyCause ?? '',
  ]);

  const summaryRows = input.periods.map((ym) => {
    const inMonth = sortedChecks.filter((c) => c.periodYm === ym);
    const matchedCount = inMonth.filter((c) => c.check.matched).length;
    const mismatchCount = inMonth.length - matchedCount;
    let totalAbsDiff = money(0);
    for (const c of inMonth) {
      totalAbsDiff = totalAbsDiff.plus(money(c.check.difference).abs());
    }
    return [ym, inMonth.length, matchedCount, mismatchCount, totalAbsDiff.toFixed()];
  });

  return [
    {
      path: '02_Bank_Reconciliation/tk112_reconciliation.csv',
      folder: '02_Bank_Reconciliation',
      group: 'Đối chiếu số dư ngân hàng TK 112',
      period: input.period,
      data: buildNeutralizedCsvBytes(
        [
          'Kỳ kế toán',
          'Tài khoản TK 112',
          'Ngày đối chiếu',
          'Số dư sao kê ngân hàng',
          'Số dư sổ kế toán',
          'Chênh lệch',
          'Trạng thái',
          'Nguyên nhân chênh lệch',
        ],
        csvRows,
      ),
      compression: 'deflate',
    },
    {
      path: '02_Bank_Reconciliation/tk112_reconciliation.json',
      folder: '02_Bank_Reconciliation',
      group: 'Dữ liệu đối chiếu TK 112 (JSON)',
      period: input.period,
      data: Buffer.from(
        canonicalJsonStringify({
          schemaVersion: TAX_AUDIT_DOSSIER_SCHEMA_VERSION,
          scope: input.scope,
          period: input.period,
          records: sortedChecks.map(({ periodYm, check }) => ({
            periodYm,
            ...check,
          })),
        }),
        'utf8',
      ),
      compression: 'deflate',
    },
    {
      path: '02_Bank_Reconciliation/tk112_summary.csv',
      folder: '02_Bank_Reconciliation',
      group: 'Tổng hợp đối chiếu ngân hàng theo kỳ',
      period: input.period,
      data: buildNeutralizedCsvBytes(
        ['Kỳ kế toán', 'Số TK 112 có sao kê', 'Số TK khớp', 'Số TK lệch', 'Tổng giá trị lệch tuyệt đối'],
        summaryRows,
      ),
      compression: 'deflate',
    },
  ];
}

function buildFolder03Entries(input: TaxAuditDossierBuildInput): PendingDossierEntry[] {
  const entries: PendingDossierEntry[] = [];
  const sortedRfs = [...input.tbRollForwards].sort((a, b) => compareCodePoints(a.month, b.month));

  const indexRows: Array<Array<string | number>> = [];
  for (const rf of sortedRfs) {
    for (const acc of rf.accounts) {
      indexRows.push([
        rf.month,
        acc.accountCode,
        acc.accountNameVi,
        acc.normalSide,
        acc.priorClosingNet,
        acc.currentClosingNet,
        acc.deltaNet,
        acc.balanceChange,
        acc.folderStatus,
        acc.originPeriodYm ?? '',
        acc.carriedFromPeriodYm ?? '',
        acc.currentPeriodEvidenceCount,
        acc.carriedEvidenceCount,
        acc.totalEvidenceCount,
        acc.guidanceVi,
      ]);
    }
  }

  entries.push({
    path: '03_TB_Supporting_Docs/tb_supporting_index.csv',
    folder: '03_TB_Supporting_Docs',
    group: 'Bảng tổng hợp hồ sơ 7 tài khoản CĐKT',
    period: input.period,
    data: buildNeutralizedCsvBytes(
      [
        'Kỳ kế toán',
        'Tài khoản',
        'Tên tài khoản',
        'Bên số dư chuẩn',
        'Số dư cuối kỳ trước',
        'Số dư cuối kỳ này',
        'Biến động ròng',
        'Phân loại biến động',
        'Trạng thái hồ sơ',
        'Kỳ phát sinh gốc',
        'Kế thừa từ kỳ',
        'Chứng từ kỳ này',
        'Chứng từ kế thừa',
        'Tổng chứng từ',
        'Hướng dẫn kiểm tra',
      ],
      indexRows,
    ),
    compression: 'deflate',
  });

  entries.push({
    path: '03_TB_Supporting_Docs/tb_supporting_summary.json',
    folder: '03_TB_Supporting_Docs',
    group: 'Dữ liệu roll-forward 7 tài khoản CĐKT (JSON)',
    period: input.period,
    data: Buffer.from(
      canonicalJsonStringify({
        schemaVersion: TAX_AUDIT_DOSSIER_SCHEMA_VERSION,
        scope: input.scope,
        period: input.period,
        periods: sortedRfs.map((rf) => ({
          month: rf.month,
          priorMonth: rf.priorMonth,
          asOfDate: rf.asOfDate,
          summary: rf.summary,
          accounts: rf.accounts.map((a) => ({
            accountCode: a.accountCode,
            normalSide: a.normalSide,
            priorClosingNet: a.priorClosingNet,
            currentClosingNet: a.currentClosingNet,
            deltaNet: a.deltaNet,
            balanceChange: a.balanceChange,
            folderStatus: a.folderStatus,
            originPeriodYm: a.originPeriodYm,
            carriedFromPeriodYm: a.carriedFromPeriodYm,
            currentPeriodEvidenceCount: a.currentPeriodEvidenceCount,
            carriedEvidenceCount: a.carriedEvidenceCount,
            totalEvidenceCount: a.totalEvidenceCount,
          })),
        })),
      }),
      'utf8',
    ),
    compression: 'deflate',
  });

  // Always emit dedicated sub-folders for all 7 tracked accounts: TK_131..TK_341
  for (const code of TB_SUPPORTING_ACCOUNT_CODES) {
    const accountRows: Array<Array<string | number>> = [];
    const periodSnapshots: unknown[] = [];

    for (const rf of sortedRfs) {
      const acc = rf.accounts.find((a) => a.accountCode === code);
      if (!acc) continue;
      periodSnapshots.push({
        month: rf.month,
        priorClosingNet: acc.priorClosingNet,
        currentClosingNet: acc.currentClosingNet,
        deltaNet: acc.deltaNet,
        balanceChange: acc.balanceChange,
        folderStatus: acc.folderStatus,
        originPeriodYm: acc.originPeriodYm,
        carriedFromPeriodYm: acc.carriedFromPeriodYm,
        guidanceVi: acc.guidanceVi,
        evidenceCount: acc.totalEvidenceCount,
      });
      for (const ev of acc.evidence) {
        accountRows.push([
          rf.month,
          ev.periodYm,
          ev.carriedForward ? 'carried_forward' : 'current_period',
          ev.source,
          ev.date,
          ev.reference,
          ev.summary,
          ev.amount ?? '',
          ev.status ?? '',
          ev.filename ?? '',
          ev.id,
        ]);
      }
    }

    entries.push({
      path: `03_TB_Supporting_Docs/TK_${code}/supporting_docs.csv`,
      folder: '03_TB_Supporting_Docs',
      group: `Chứng từ chứng minh số dư TK ${code}`,
      period: input.period,
      data: buildNeutralizedCsvBytes(
        [
          'Kỳ báo cáo',
          'Kỳ chứng từ',
          'Loại kế thừa',
          'Nguồn dữ liệu',
          'Ngày chứng từ',
          'Số hiệu',
          'Diễn giải',
          'Số tiền',
          'Trạng thái',
          'Tệp đính kèm',
          'Mã bản ghi',
        ],
        accountRows,
      ),
      compression: 'deflate',
    });

    entries.push({
      path: `03_TB_Supporting_Docs/TK_${code}/rollforward.json`,
      folder: '03_TB_Supporting_Docs',
      group: `Diễn biến số dư TK ${code} (JSON)`,
      period: input.period,
      data: Buffer.from(
        canonicalJsonStringify({
          accountCode: code,
          scope: input.scope,
          period: input.period,
          snapshots: periodSnapshots,
        }),
        'utf8',
      ),
      compression: 'deflate',
    });
  }

  return entries;
}

function buildFolder04Entries(input: TaxAuditDossierBuildInput): PendingDossierEntry[] {
  const sortedChecklists = [...input.citChecklists].sort((a, b) =>
    compareCodePoints(a.month, b.month),
  );

  const invoiceRows: Array<Array<string | number>> = [];
  const summaryRows: Array<Array<string | number>> = [];
  let grandScanned = 0;
  let grandFlagged = 0;
  let grandComplete = 0;
  let grandPending = 0;
  let grandWaiting = 0;
  let grandIncomplete = 0;
  let grandExposure = money(0);

  for (const cl of sortedChecklists) {
    grandScanned += cl.summary.scannedDocumentCount;
    grandFlagged += cl.summary.flaggedInvoiceCount;
    grandComplete += cl.summary.completeInvoiceCount;
    grandPending += cl.summary.pendingReviewInvoiceCount;
    grandWaiting += cl.summary.waitingClientInvoiceCount;
    grandIncomplete += cl.summary.incompleteInvoiceCount;
    grandExposure = grandExposure.plus(money(cl.summary.totalCitExposureVnd));

    summaryRows.push([
      cl.month,
      cl.summary.scannedDocumentCount,
      cl.summary.flaggedInvoiceCount,
      cl.summary.completeInvoiceCount,
      cl.summary.pendingReviewInvoiceCount,
      cl.summary.waitingClientInvoiceCount,
      cl.summary.incompleteInvoiceCount,
      cl.summary.totalRequiredItems,
      cl.summary.uploadedItemCount,
      cl.summary.missingItemCount,
      cl.summary.totalCitExposureVnd,
      cl.summary.sourceTruncated ? 'yes' : 'no',
    ]);

    const sortedInvoices = [...cl.invoices].sort(
      (a, b) =>
        compareCodePoints(a.invoiceDate, b.invoiceDate) ||
        compareCodePoints(a.documentId, b.documentId),
    );
    for (const inv of sortedInvoices) {
      const missingKinds = inv.items
        .filter((it) => it.state !== 'uploaded')
        .map((it) => `${it.kind}:${it.state}`)
        .join(';');
      invoiceRows.push([
        cl.month,
        inv.invoiceDate,
        inv.invoiceSeries,
        inv.invoiceNumber,
        inv.sellerName,
        inv.sellerTaxCode ?? '',
        inv.total,
        inv.citExposure,
        inv.categories.join(';'),
        inv.status,
        inv.requiredCount,
        inv.uploadedCount,
        inv.missingCount,
        missingKinds,
        inv.documentId,
      ]);
    }
  }

  summaryRows.push([
    'TOTAL',
    grandScanned,
    grandFlagged,
    grandComplete,
    grandPending,
    grandWaiting,
    grandIncomplete,
    '',
    '',
    '',
    grandExposure.toFixed(),
    sortedChecklists.some((c) => c.summary.sourceTruncated) ? 'yes' : 'no',
  ]);

  return [
    {
      path: '04_CIT_Expense_Evidence/cit_expense_evidence.csv',
      folder: '04_CIT_Expense_Evidence',
      group: 'Danh mục hồ sơ chi phí được trừ thuế TNDN',
      period: input.period,
      data: buildNeutralizedCsvBytes(
        [
          'Kỳ kế toán',
          'Ngày hóa đơn',
          'Ký hiệu',
          'Số hóa đơn',
          'Nhà cung cấp',
          'MST NCC',
          'Tổng thanh toán',
          'Rủi ro thuế TNDN ước tính',
          'Nhóm chi phí đặc thù',
          'Trạng thái hồ sơ',
          'Số mục yêu cầu',
          'Số mục đã có',
          'Số mục còn thiếu',
          'Chi tiết mục chưa đủ',
          'Mã chứng từ',
        ],
        invoiceRows,
      ),
      compression: 'deflate',
    },
    {
      path: '04_CIT_Expense_Evidence/cit_expense_evidence_summary.csv',
      folder: '04_CIT_Expense_Evidence',
      group: 'Tổng hợp hồ sơ chi phí TNDN theo kỳ',
      period: input.period,
      data: buildNeutralizedCsvBytes(
        [
          'Kỳ kế toán',
          'HĐ mua vào đã quét',
          'HĐ cần hồ sơ TNDN',
          'Đủ hồ sơ',
          'Chờ duyệt',
          'Chờ đối tác',
          'Thiếu hồ sơ',
          'Tổng mục yêu cầu',
          'Mục đã tải lên',
          'Mục còn thiếu',
          'Tổng rủi ro TNDN (VND)',
          'Chạm giới hạn quét',
        ],
        summaryRows,
      ),
      compression: 'deflate',
    },
  ];
}

function buildFolder05Entries(input: TaxAuditDossierBuildInput): PendingDossierEntry[] {
  const entries: PendingDossierEntry[] = [];
  const sortedReceipts = [...input.taxFilingReceipts].sort(
    (a, b) =>
      compareCodePoints(a.period, b.period) ||
      compareCodePoints(a.returnKind, b.returnKind) ||
      compareCodePoints(a.id, b.id),
  );
  const sortedVatFiled = [...input.vatFiledReturns].sort((a, b) =>
    compareCodePoints(a.period, b.period),
  );
  const sortedXmls = [...input.vatDraftXmls].sort((a, b) => compareCodePoints(a.period, b.period));

  entries.push({
    path: '05_Tax_Filings/filing_records.json',
    folder: '05_Tax_Filings',
    group: 'Hồ sơ khai thuế & biên nhận điện tử',
    period: input.period,
    data: Buffer.from(
      canonicalJsonStringify({
        schemaVersion: TAX_AUDIT_DOSSIER_SCHEMA_VERSION,
        status: TAX_AUDIT_DOSSIER_STATUS,
        humanSigningRequired: true,
        autoSigned: false,
        autoFiled: false,
        nonFilingBannerVi: TAX_AUDIT_DOSSIER_NON_FILING_BANNER_VI,
        scope: input.scope,
        period: input.period,
        taxFilingReceipts: sortedReceipts,
        vatFiledReturns: sortedVatFiled,
        draftVatXmlPeriods: sortedXmls.map((x) => x.period),
      }),
      'utf8',
    ),
    compression: 'deflate',
  });

  const summaryRows = sortedReceipts.map((r) => [
    r.period,
    r.returnKind,
    r.receiptNumber ?? '',
    r.submittedOn ?? '',
    r.fileName,
    r.contentType,
    r.fileSha256,
    r.id,
  ]);
  entries.push({
    path: '05_Tax_Filings/tax_filings_summary.csv',
    folder: '05_Tax_Filings',
    group: 'Tổng hợp biên nhận nộp tờ khai thuế',
    period: input.period,
    data: buildNeutralizedCsvBytes(
      [
        'Kỳ khai thuế',
        'Loại tờ khai',
        'Số biên nhận/mã giao dịch',
        'Ngày nộp',
        'Tên tệp biên nhận',
        'Định dạng',
        'SHA-256 tệp biên nhận',
        'Mã bản ghi',
      ],
      summaryRows,
    ),
    compression: 'deflate',
  });

  for (const draft of sortedXmls) {
    const safePeriod = sanitizeTaxDossierSegment(draft.period, 'period');
    entries.push({
      path: `05_Tax_Filings/HTKK_01GTGT_${safePeriod}.xml`,
      folder: '05_Tax_Filings',
      group: 'Tờ khai nháp HTKK 01/GTGT (chưa ký nộp)',
      period: draft.period,
      data: Buffer.from(draft.xml, 'utf8'),
      compression: 'deflate',
    });
  }

  return entries;
}

/**
 * Builds the complete deterministic 5-Folder Tax-Audit Dossier ZIP archive with root INDEX.csv
 * and MANIFEST.sha256.json. Identical inputs always produce byte-for-byte identical ZIP bytes.
 */
export function buildTaxAuditDossierArchive(
  input: TaxAuditDossierBuildInput,
): TaxAuditDossierBuildOutput {
  const { entries: folder01, originalIncluded } = buildFolder01Entries(input);
  const folder02 = buildFolder02Entries(input);
  const folder03 = buildFolder03Entries(input);
  const folder04 = buildFolder04Entries(input);
  const folder05 = buildFolder05Entries(input);

  const folderCounts: TaxAuditDossierFolderCountsContract = {
    invoices: folder01.length,
    bankReconciliation: folder02.length,
    tbSupportingDocs: folder03.length,
    citExpenseEvidence: folder04.length,
    taxFilings: folder05.length,
  };

  const contentEntries = [...folder01, ...folder02, ...folder03, ...folder04, ...folder05];

  // Sanitize & deduplicate content entry paths identically to buildDeterministicZip so INDEX.csv
  // and MANIFEST.sha256.json match the final archive paths 1-to-1.
  const maxEntries = input.caps?.maxEntries ?? TAX_AUDIT_DOSSIER_MAX_ENTRIES;
  const prepared = contentEntries
    .map((entry, idx) => ({
      ...entry,
      sanitized: sanitizeTaxDossierZipPath(entry.path),
      idx,
    }))
    .sort((a, b) => compareCodePoints(a.sanitized, b.sanitized) || a.idx - b.idx);

  const usedLower = new Set<string>(['index.csv', 'manifest.sha256.json']);
  const finalContent = prepared
    .map((item) => ({
      path: dedupePath(item.sanitized, usedLower, maxEntries),
      folder: item.folder,
      group: item.group,
      period: item.period,
      data: item.data,
      compression: item.compression,
    }))
    .sort((a, b) => compareCodePoints(a.path, b.path));

  const contentManifestEntries: TaxAuditDossierManifestEntryContract[] = finalContent.map((e) => ({
    path: e.path,
    folder: e.folder,
    group: e.group,
    period: e.period,
    sizeBytes: e.data.byteLength,
    sha256: sha256Hex(e.data),
  }));

  const indexCsvBytes = buildNeutralizedCsvBytes(
    TAX_AUDIT_DOSSIER_INDEX_HEADER,
    contentManifestEntries.map((e) => [
      e.path,
      e.folder,
      e.group,
      e.period,
      e.sizeBytes,
      e.sha256,
    ]),
  );

  const indexManifestEntry: TaxAuditDossierManifestEntryContract = {
    path: 'INDEX.csv',
    folder: 'root',
    group: 'Mục lục toàn bộ tệp hồ sơ kiểm tra thuế',
    period: input.period,
    sizeBytes: indexCsvBytes.byteLength,
    sha256: sha256Hex(indexCsvBytes),
  };

  const allManifestEntries = [...contentManifestEntries, indexManifestEntry].sort((a, b) =>
    compareCodePoints(a.path, b.path),
  );

  const manifestWithoutHash: Omit<TaxAuditDossierManifestContract, 'manifestSha256'> = {
    schemaVersion: TAX_AUDIT_DOSSIER_SCHEMA_VERSION,
    scope: input.scope,
    period: input.period,
    fiscalYearEndMonth: input.fiscalYearEndMonth,
    periods: [...input.periods],
    legalEntityId: input.legalEntityId,
    status: TAX_AUDIT_DOSSIER_STATUS,
    humanSigningRequired: true,
    autoSigned: false,
    autoFiled: false,
    nonFilingBannerVi: TAX_AUDIT_DOSSIER_NON_FILING_BANNER_VI,
    periodStatuses: [...input.periodStatuses],
    missingSourcePeriods: [...input.missingSourcePeriods],
    missingSourceFindings: [...input.missingSourceFindings],
    folderCounts,
    originalFilesIncludedCount: originalIncluded,
    originalFilesSkippedCount: input.originalFilesSkippedCount,
    entries: allManifestEntries,
  };

  const manifestSha256 = computeTaxAuditDossierManifestSha256(manifestWithoutHash);
  const manifest: TaxAuditDossierManifestContract = {
    ...manifestWithoutHash,
    manifestSha256,
  };
  const manifestBytes = Buffer.from(canonicalJsonStringify(manifest), 'utf8');

  const zipInputs: DeterministicZipEntryInput[] = [
    ...finalContent.map((e) => ({
      path: e.path,
      data: e.data,
      ...(e.compression !== undefined ? { compression: e.compression } : {}),
    })),
    { path: 'INDEX.csv', data: indexCsvBytes, compression: 'deflate' },
    { path: 'MANIFEST.sha256.json', data: manifestBytes, compression: 'deflate' },
  ];

  const built = buildDeterministicZip(zipInputs, input.caps);
  const scopeTag = input.scope === 'fiscal_year' ? `FY${input.period}` : input.period;
  const safeScopeTag = sanitizeTaxDossierSegment(scopeTag, 'period');

  return {
    zipBytes: built.bytes,
    zipSha256: sha256Hex(built.bytes),
    manifestSha256,
    fileName: `Ludy_TaxAuditDossier_${safeScopeTag}.zip`,
    entryCount: built.entries.length,
    folderCounts,
    manifest,
  };
}

export type VerifyTaxAuditDossierManifestResult =
  | {
      readonly ok: true;
      readonly manifest: TaxAuditDossierManifestContract;
      readonly entryCount: number;
    }
  | {
      readonly ok: false;
      readonly errors: readonly string[];
    };

/**
 * Pure verifier for an exported 5-Folder Tax-Audit Dossier ZIP archive.
 * Checks ZIP structural & CRC-32 integrity, path safety (no Zip-Slip / reserved names),
 * code-point sorted order, MANIFEST.sha256.json schema & canonical digest, DECLARATION_NOT_SENT
 * non-filing invariants, and 1-to-1 SHA-256 + byte-size verification for every archive entry.
 */
export function verifyTaxAuditDossierManifest(
  zipBytes: Uint8Array,
): VerifyTaxAuditDossierManifestResult {
  const errors: string[] = [];
  let entries: ParsedZipEntry[];
  try {
    entries = parseDeterministicZip(zipBytes);
  } catch (err) {
    return {
      ok: false,
      errors: [err instanceof Error ? err.message : 'Failed to parse ZIP archive'],
    };
  }

  const seenPaths = new Set<string>();
  const entryMap = new Map<string, ParsedZipEntry>();
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    if (!isSafeTaxDossierZipPath(entry.path)) {
      errors.push(`Unsafe ZIP entry path: ${entry.path}`);
    }
    const lower = entry.path.toLowerCase();
    if (seenPaths.has(lower)) {
      errors.push(`Duplicate ZIP entry path: ${entry.path}`);
    }
    seenPaths.add(lower);
    if (i > 0 && compareCodePoints(entries[i - 1]!.path, entry.path) > 0) {
      errors.push(`ZIP entries are not sorted in code-point order around: ${entry.path}`);
    }
    entryMap.set(entry.path, entry);
  }

  const manifestEntry = entryMap.get('MANIFEST.sha256.json');
  if (!manifestEntry) {
    return { ok: false, errors: [...errors, 'Missing root MANIFEST.sha256.json'] };
  }
  if (!entryMap.has('INDEX.csv')) {
    errors.push('Missing root INDEX.csv');
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(manifestEntry.data.toString('utf8'));
  } catch {
    return { ok: false, errors: [...errors, 'MANIFEST.sha256.json is not valid JSON'] };
  }

  const parsedManifest = zTaxAuditDossierManifest.safeParse(parsedJson);
  if (!parsedManifest.success) {
    return {
      ok: false,
      errors: [...errors, `Invalid MANIFEST.sha256.json schema: ${parsedManifest.error.message}`],
    };
  }

  const manifest = parsedManifest.data;
  const { manifestSha256, ...withoutHash } = manifest;
  const expectedManifestSha = computeTaxAuditDossierManifestSha256(withoutHash);
  if (manifestSha256 !== expectedManifestSha) {
    errors.push(
      `manifestSha256 mismatch: expected ${expectedManifestSha}, got ${manifestSha256}`,
    );
  }

  const manifestedPaths = new Set<string>();
  for (const mEntry of manifest.entries) {
    if (mEntry.path === 'MANIFEST.sha256.json') {
      errors.push('MANIFEST.sha256.json must not list itself in entries');
      continue;
    }
    if (manifestedPaths.has(mEntry.path)) {
      errors.push(`Duplicate manifest entry: ${mEntry.path}`);
      continue;
    }
    manifestedPaths.add(mEntry.path);
    const actual = entryMap.get(mEntry.path);
    if (!actual) {
      errors.push(`Manifested entry missing from ZIP: ${mEntry.path}`);
      continue;
    }
    if (actual.data.byteLength !== mEntry.sizeBytes) {
      errors.push(
        `Size mismatch for ${mEntry.path}: manifest=${mEntry.sizeBytes}, actual=${actual.data.byteLength}`,
      );
    }
    const actualSha = sha256Hex(actual.data);
    if (actualSha !== mEntry.sha256) {
      errors.push(
        `SHA-256 mismatch for ${mEntry.path}: manifest=${mEntry.sha256}, actual=${actualSha}`,
      );
    }
  }

  for (const zipPath of entryMap.keys()) {
    if (zipPath === 'MANIFEST.sha256.json') continue;
    if (!manifestedPaths.has(zipPath)) {
      errors.push(`Unmanifested extra entry in ZIP: ${zipPath}`);
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, manifest, entryCount: entries.length };
}
