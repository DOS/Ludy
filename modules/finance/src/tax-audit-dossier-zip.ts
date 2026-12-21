// SPDX-License-Identifier: AGPL-3.0-only
// Zero-dependency node:zlib deterministic ZIP packer, parser, and SHA-256 manifest verifier
// for the 5-Folder Tax-Audit Dossier (Wave 8B-1, issue #11096).
// Kept outside domain/ to honor dependency-cruiser's domain-pure rule (matching modules/sign/src/dossier-zip.ts).
import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib';
import {
  zTaxAuditDossierManifest,
  type TaxAuditDossierFolderCountsContract,
  type TaxAuditDossierManifestContract,
} from '@ludy/kernel-contract';
import { DomainError } from '@ludy/kernel-runtime';
import {
  TAX_AUDIT_DOSSIER_MAX_ENTRIES,
  TAX_AUDIT_DOSSIER_MAX_RAW_BYTES,
  compareCodePoints,
  computeTaxAuditDossierManifestSha256,
  dedupeTaxDossierPath,
  isSafeTaxDossierZipPath,
  prepareTaxAuditDossierPlan,
  sanitizeTaxDossierZipPath,
  sha256Hex,
  type TaxAuditDossierBuildInput,
} from './domain/tax-audit-dossier-zip.ts';

export * from './domain/tax-audit-dossier-zip.ts';

const DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1;
const DOS_TIME = 0;
const UTF8_FLAG = 0x0800;
const STORE_EXTENSIONS = new Set(['.pdf', '.png', '.jpg', '.jpeg', '.zip']);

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
      'EXPORT_TOO_LARGE',
      400,
      `Số lượng tệp trong hồ sơ kiểm tra thuế vượt quá giới hạn ${maxEntries}`,
    );
  }

  let totalRawBytes = 0;
  for (const entry of rawEntries) {
    totalRawBytes += entry.data.byteLength;
    if (totalRawBytes > maxRawBytes) {
      throw new DomainError(
        'EXPORT_TOO_LARGE',
        413,
        'Tổng dung lượng hồ sơ kiểm tra thuế vượt quá giới hạn 20 MiB; hãy tắt đính kèm bản gốc hoặc xuất theo từng tháng',
      );
    }
  }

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
    .map((item) => {
      const deduped = dedupeTaxDossierPath(item.sanitized, usedLower, maxEntries);
      if (!deduped) {
        throw new DomainError(
          'EXPORT_TOO_LARGE',
          400,
          'Quá nhiều tệp trùng tên trong hồ sơ kiểm tra thuế',
        );
      }
      return {
        path: deduped,
        data: item.data,
        compression: item.compression,
      };
    })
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
      throw new DomainError('INVALID', 400, 'Đường dẫn tệp trong hồ sơ nén quá dài');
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
 * Pure ZIP reader (STORE & DEFLATE) with strict central-directory and local-header bounds checks.
 */
export function parseDeterministicZip(zipBytes: Uint8Array): ParsedZipEntry[] {
  const buf = Buffer.from(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  if (buf.length < 22) {
    throw new Error('ZIP archive truncated: smaller than EOCD header');
  }
  let eocdOffset = -1;
  let sawEocdSignature = false;
  const searchStart = Math.max(0, buf.length - 65_557);
  for (let i = buf.length - 22; i >= searchStart; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      sawEocdSignature = true;
      const eocdCommentLen = buf.readUInt16LE(i + 20);
      if (eocdCommentLen === buf.length - (i + 22)) {
        eocdOffset = i;
        break;
      }
    }
  }
  if (eocdOffset < 0) {
    throw new Error(
      sawEocdSignature ? 'ZIP EOCD comment length invalid' : 'ZIP EOCD signature not found',
    );
  }

  const diskNumber = buf.readUInt16LE(eocdOffset + 4);
  const cdStartDisk = buf.readUInt16LE(eocdOffset + 6);
  if (diskNumber !== 0 || cdStartDisk !== 0) {
    throw new Error('Multi-disk ZIP archives are not supported');
  }
  const diskEntries = buf.readUInt16LE(eocdOffset + 8);
  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  if (diskEntries !== totalEntries) {
    throw new Error('ZIP EOCD entry count mismatch');
  }
  if (totalEntries > TAX_AUDIT_DOSSIER_MAX_ENTRIES) {
    throw new Error(`ZIP entry count exceeds maximum of ${TAX_AUDIT_DOSSIER_MAX_ENTRIES}`);
  }
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (cdOffset + cdSize > eocdOffset) {
    throw new Error('ZIP central directory bounds invalid');
  }

  const entries: ParsedZipEntry[] = [];
  const occupiedRanges: Array<{ start: number; end: number }> = [];
  let cumulativeRawBytes = 0;
  let cursor = cdOffset;
  for (let i = 0; i < totalEntries; i += 1) {
    if (cursor + 46 > cdOffset + cdSize || buf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error(`Invalid central directory header at index ${i}`);
    }
    const flags = buf.readUInt16LE(cursor + 8);
    const method = buf.readUInt16LE(cursor + 10);
    const expectedCrc = buf.readUInt32LE(cursor + 16);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    if (cursor + 46 + nameLen + extraLen + commentLen > cdOffset + cdSize) {
      throw new Error(`Central directory entry out of bounds at index ${i}`);
    }
    const localOffset = buf.readUInt32LE(cursor + 42);
    const nameBytes = buf.subarray(cursor + 46, cursor + 46 + nameLen);
    const name = nameBytes.toString('utf8');
    cursor += 46 + nameLen + extraLen + commentLen;

    if (localOffset + 30 > cdOffset || buf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error(`Invalid local file header for entry ${name}`);
    }
    const localFlags = buf.readUInt16LE(localOffset + 6);
    const localMethod = buf.readUInt16LE(localOffset + 8);
    const localCrc = buf.readUInt32LE(localOffset + 14);
    const localCompressedSize = buf.readUInt32LE(localOffset + 18);
    const localUncompressedSize = buf.readUInt32LE(localOffset + 22);
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataStart > cdOffset || dataEnd > cdOffset) {
      throw new Error(`Compressed data out of bounds for entry ${name}`);
    }

    const localNameBytes = buf.subarray(localOffset + 30, localOffset + 30 + localNameLen);
    if (
      localFlags !== flags ||
      localMethod !== method ||
      localCrc !== expectedCrc ||
      localCompressedSize !== compressedSize ||
      localUncompressedSize !== uncompressedSize ||
      localNameLen !== nameLen ||
      !localNameBytes.equals(nameBytes)
    ) {
      throw new Error(`Local file header mismatch for entry ${name}`);
    }

    let lo = 0;
    let hi = occupiedRanges.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (occupiedRanges[mid]!.start < localOffset) lo = mid + 1;
      else hi = mid;
    }
    if (
      (lo > 0 && occupiedRanges[lo - 1]!.end > localOffset) ||
      (lo < occupiedRanges.length && occupiedRanges[lo]!.start < dataEnd)
    ) {
      throw new Error(`Overlapping ZIP entry data range for entry ${name}`);
    }
    occupiedRanges.splice(lo, 0, { start: localOffset, end: dataEnd });

    const remaining = TAX_AUDIT_DOSSIER_MAX_RAW_BYTES - cumulativeRawBytes;
    if (uncompressedSize > remaining) {
      throw new Error(
        `ZIP archive exceeds maximum uncompressed size of ${TAX_AUDIT_DOSSIER_MAX_RAW_BYTES} bytes`,
      );
    }

    const compressed = buf.subarray(dataStart, dataEnd);
    let data: Buffer;
    if (method === 0) {
      if (compressedSize !== uncompressedSize) {
        throw new Error(`Stored entry size mismatch for ${name}`);
      }
      data = Buffer.from(compressed);
    } else if (method === 8) {
      const maxOutputLength = Math.max(1, Math.min(uncompressedSize, remaining));
      data = inflateRawSync(compressed, { maxOutputLength });
    } else {
      throw new Error(`Unsupported ZIP compression method ${method} for ${name}`);
    }
    if (data.length !== uncompressedSize) {
      throw new Error(`Uncompressed size mismatch for ${name}`);
    }
    cumulativeRawBytes += data.length;
    if (cumulativeRawBytes > TAX_AUDIT_DOSSIER_MAX_RAW_BYTES) {
      throw new Error(
        `ZIP archive exceeds maximum uncompressed size of ${TAX_AUDIT_DOSSIER_MAX_RAW_BYTES} bytes`,
      );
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
  if (cursor !== cdOffset + cdSize) {
    throw new Error('ZIP central directory size mismatch');
  }
  return entries;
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

/**
 * Builds the complete deterministic 5-Folder Tax-Audit Dossier ZIP archive with root INDEX.csv
 * and MANIFEST.sha256.json. Identical inputs always produce byte-for-byte identical ZIP bytes.
 */
export function buildTaxAuditDossierArchive(
  input: TaxAuditDossierBuildInput,
): TaxAuditDossierBuildOutput {
  const plan = prepareTaxAuditDossierPlan(input);
  const built = buildDeterministicZip(plan.zipEntries, input.caps);
  return {
    zipBytes: built.bytes,
    zipSha256: sha256Hex(built.bytes),
    manifestSha256: plan.manifestSha256,
    fileName: plan.fileName,
    entryCount: built.entries.length,
    folderCounts: plan.folderCounts,
    manifest: plan.manifest,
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
