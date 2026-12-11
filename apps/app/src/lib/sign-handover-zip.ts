// SPDX-License-Identifier: AGPL-3.0-only
// Pure-TS zero-dependency browser ZIP STORE (method 0) builder for eSign customer handover packages (#8021, Slice 48).
// Bundles 00_README_BAN_GIAO.txt, parent sealed PDF (+ certificate JSON), and completed sealed non-confidential
// linked protocols (acceptance/liquidation/addendum/renewal) with IEEE CRC-32, UTF-8 flags, strict path
// sanitization, SHA-256 verification checksums, and 100 MiB / 25-document guardrails.
import { Decimal } from '@ludy/l10n-vn';
import {
  downloadSignPdfBytes,
  signApi,
  type SignEnvelopeDetail,
  type SignEnvelopeInstallmentRecordContract,
  type SignEnvelopeLineageNode,
} from './sign-api.ts';

export const HANDOVER_MAX_LINKED_DOCS = 25;
export const HANDOVER_MAX_RAW_BYTES = 100 * 1024 * 1024;
const HANDOVER_FETCH_CONCURRENCY = 3;
const MAX_SEGMENT_LENGTH = 100;
const MAX_PATH_LENGTH = 240;

const CONFIDENTIAL_SOURCE_KINDS = new Set(['hr_contract', 'meeting_minutes']);

type DecimalValue = InstanceType<typeof Decimal>;

export interface HandoverEnvelopeLike {
  id: string;
  title: string;
  status: string;
  sealStatus: string | null;
  sourceKind: string;
  certificateCode?: string | null | undefined;
  sealedFileId?: string | null | undefined;
  sealedSha256?: string | null | undefined;
  certificateFileId?: string | null | undefined;
  certificateSha256?: string | null | undefined;
  completedAt?: string | null | undefined;
}

interface ZipStoreEntryInput {
  path: string;
  bytes: Uint8Array;
  modifiedAt?: Date | string | undefined;
}

interface HandoverManifestFileItem {
  archivePath: string;
  sizeBytes: number;
  sha256: string;
}

interface HandoverReadmeInput {
  contractTitle: string;
  certificateCode: string | null;
  completedAt: string | null;
  verifyOrigin?: string | null | undefined;
  files: readonly HandoverManifestFileItem[];
  installments?: readonly Pick<SignEnvelopeInstallmentRecordContract, 'amount' | 'status'>[] | undefined;
  skippedCount?: number | undefined;
  truncatedCount?: number | undefined;
}

export interface HandoverProgress {
  completed: number;
  total: number;
}

interface BuildSignHandoverZipOptions {
  envelope: HandoverEnvelopeLike;
  descendants: readonly SignEnvelopeLineageNode[];
  installments?: readonly Pick<SignEnvelopeInstallmentRecordContract, 'amount' | 'status'>[] | undefined;
  verifyOrigin?: string | null | undefined;
  fetchEnvelopeDetail?: ((envelopeId: string) => Promise<SignEnvelopeDetail>) | undefined;
  fetchFileBytes?: ((fileId: string) => Promise<Uint8Array>) | undefined;
  onProgress?: ((progress: HandoverProgress) => void) | undefined;
  maxRawBytes?: number | undefined;
  maxLinkedDocs?: number | undefined;
}

interface BuildSignHandoverZipResult {
  zipBytes: Uint8Array;
  filename: string;
  fileCount: number;
  bundledDocCount: number;
  totalRawBytes: number;
  skippedCount: number;
  truncatedCount: number;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let bit = 0; bit < 8; bit += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.byteLength; i += 1) {
    const byte = bytes[i] ?? 0;
    crc = (CRC32_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
  }
  return (~crc) >>> 0;
}

function stripInvisibleAndControlChars(input: string): string {
  let out = '';
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (
      code <= 0x1f ||
      code === 0x7f ||
      (code >= 0x200b && code <= 0x200f) ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2060 && code <= 0x206f) ||
      code === 0xfeff
    ) {
      continue;
    }
    out += input[i] ?? '';
  }
  return out;
}

function truncatePreservingExtension(segment: string, maxLen: number): string {
  if (segment.length <= maxLen) return segment;
  const lastDot = segment.lastIndexOf('.');
  if (lastDot > 0 && lastDot < segment.length - 1) {
    const ext = segment.slice(lastDot);
    if (ext.length < maxLen - 1) {
      const stem = segment.slice(0, maxLen - ext.length).replace(/[. ]+$/, '');
      return `${stem || 'file'}${ext}`;
    }
  }
  return segment.slice(0, maxLen).replace(/[. ]+$/, '') || 'file';
}

export function sanitizeZipEntryPath(rawPath: string): string {
  const cleaned = stripInvisibleAndControlChars(rawPath).replace(/\\/g, '/').trim();
  if (!cleaned) {
    throw new Error('ZIP entry path is empty.');
  }
  if (cleaned.startsWith('/') || /^[a-zA-Z]:/.test(cleaned)) {
    throw new Error(`ZIP entry path must be relative: ${rawPath}`);
  }
  const rawSegments = cleaned.split('/');
  const safeSegments: string[] = [];
  for (const rawSeg of rawSegments) {
    const trimmed = rawSeg.trim();
    if (!trimmed || trimmed === '.') {
      continue;
    }
    if (trimmed === '..') {
      throw new Error(`ZIP entry path contains traversal segment: ${rawPath}`);
    }
    const safeSeg = trimmed.replace(/[<>:"|?*]/g, '_').replace(/[. ]+$/, '');
    if (!safeSeg || safeSeg === '.' || safeSeg === '..') {
      throw new Error(`ZIP entry path contains invalid segment: ${rawPath}`);
    }
    safeSegments.push(truncatePreservingExtension(safeSeg, MAX_SEGMENT_LENGTH));
  }
  if (safeSegments.length === 0) {
    throw new Error(`ZIP entry path has no valid segments: ${rawPath}`);
  }
  let joined = safeSegments.join('/');
  if (joined.length > MAX_PATH_LENGTH) {
    const lastIdx = safeSegments.length - 1;
    const prefix = safeSegments.slice(0, lastIdx).join('/');
    const budget = Math.max(12, MAX_PATH_LENGTH - (prefix ? prefix.length + 1 : 0));
    const truncatedLeaf = truncatePreservingExtension(safeSegments[lastIdx] ?? 'file', budget);
    joined = prefix ? `${prefix}/${truncatedLeaf}` : truncatedLeaf;
  }
  return joined;
}

function deduplicateZipEntryPath(path: string, seenLower: Set<string>): string {
  const normalized = sanitizeZipEntryPath(path);
  const lower = normalized.toLowerCase();
  if (!seenLower.has(lower)) {
    seenLower.add(lower);
    return normalized;
  }
  const slashIdx = normalized.lastIndexOf('/');
  const dir = slashIdx >= 0 ? normalized.slice(0, slashIdx + 1) : '';
  const leaf = slashIdx >= 0 ? normalized.slice(slashIdx + 1) : normalized;
  const dotIdx = leaf.lastIndexOf('.');
  const stem = dotIdx > 0 ? leaf.slice(0, dotIdx) : leaf;
  const ext = dotIdx > 0 ? leaf.slice(dotIdx) : '';

  let counter = 2;
  while (counter < 10_000) {
    const candidateLeaf = truncatePreservingExtension(`${stem}-${String(counter)}${ext}`, MAX_SEGMENT_LENGTH);
    const candidate = `${dir}${candidateLeaf}`;
    const candidateLower = candidate.toLowerCase();
    if (!seenLower.has(candidateLower)) {
      seenLower.add(candidateLower);
      return candidate;
    }
    counter += 1;
  }
  throw new Error(`Unable to deduplicate ZIP entry path: ${path}`);
}

function encodeDosDateTime(input?: Date | string): { dosTime: number; dosDate: number } {
  let date: Date;
  if (input instanceof Date) {
    date = input;
  } else if (typeof input === 'string' && input.trim().length > 0) {
    const parsed = new Date(input);
    date = Number.isNaN(parsed.getTime()) ? new Date() : parsed;
  } else {
    date = new Date();
  }
  const year = Math.min(2107, Math.max(1980, date.getUTCFullYear()));
  const month = date.getUTCMonth() + 1;
  const day = date.getUTCDate();
  const hours = date.getUTCHours();
  const minutes = date.getUTCMinutes();
  const seconds = Math.floor(date.getUTCSeconds() / 2);

  const dosTime = ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f);
  return { dosTime, dosDate };
}

export function buildZipStore(
  entries: readonly ZipStoreEntryInput[],
  options?: { maxRawBytes?: number | undefined },
): Uint8Array {
  const maxRawBytes = options?.maxRawBytes ?? HANDOVER_MAX_RAW_BYTES;
  const encoder = new TextEncoder();
  const seenLower = new Set<string>();

  interface PreparedEntry {
    nameBytes: Uint8Array;
    bytes: Uint8Array;
    crc: number;
    dosTime: number;
    dosDate: number;
    localHeaderOffset: number;
  }

  let totalRawBytes = 0;
  let localSectionSize = 0;
  let centralDirSize = 0;
  const prepared: PreparedEntry[] = [];

  for (const entry of entries) {
    const uniquePath = deduplicateZipEntryPath(entry.path, seenLower);
    const nameBytes = encoder.encode(uniquePath);
    totalRawBytes += entry.bytes.byteLength;
    if (totalRawBytes > maxRawBytes) {
      throw new Error(
        `Handover package exceeds maximum size limit (${String(maxRawBytes)} bytes).`,
      );
    }
    const { dosTime, dosDate } = encodeDosDateTime(entry.modifiedAt);
    const localHeaderOffset = localSectionSize;
    const crc = crc32(entry.bytes);
    prepared.push({
      nameBytes,
      bytes: entry.bytes,
      crc,
      dosTime,
      dosDate,
      localHeaderOffset,
    });
    localSectionSize += 30 + nameBytes.byteLength + entry.bytes.byteLength;
    centralDirSize += 46 + nameBytes.byteLength;
  }

  const totalSize = localSectionSize + centralDirSize + 22;
  const out = new Uint8Array(totalSize);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);

  let offset = 0;
  for (const item of prepared) {
    // Local File Header (PK\x03\x04)
    view.setUint32(offset, 0x04034b50, true);
    view.setUint16(offset + 4, 20, true); // version needed: 2.0
    view.setUint16(offset + 6, 0x0800, true); // UTF-8 filename flag
    view.setUint16(offset + 8, 0, true); // method 0 (STORE)
    view.setUint16(offset + 10, item.dosTime, true);
    view.setUint16(offset + 12, item.dosDate, true);
    view.setUint32(offset + 14, item.crc, true);
    view.setUint32(offset + 18, item.bytes.byteLength, true);
    view.setUint32(offset + 22, item.bytes.byteLength, true);
    view.setUint16(offset + 26, item.nameBytes.byteLength, true);
    view.setUint16(offset + 28, 0, true); // extra field length
    offset += 30;

    out.set(item.nameBytes, offset);
    offset += item.nameBytes.byteLength;

    out.set(item.bytes, offset);
    offset += item.bytes.byteLength;
  }

  const centralDirOffset = offset;
  for (const item of prepared) {
    // Central Directory File Header (PK\x01\x02)
    view.setUint32(offset, 0x02014b50, true);
    view.setUint16(offset + 4, 20, true); // version made by
    view.setUint16(offset + 6, 20, true); // version needed
    view.setUint16(offset + 8, 0x0800, true); // UTF-8 filename flag
    view.setUint16(offset + 10, 0, true); // method 0 (STORE)
    view.setUint16(offset + 12, item.dosTime, true);
    view.setUint16(offset + 14, item.dosDate, true);
    view.setUint32(offset + 16, item.crc, true);
    view.setUint32(offset + 20, item.bytes.byteLength, true);
    view.setUint32(offset + 24, item.bytes.byteLength, true);
    view.setUint16(offset + 28, item.nameBytes.byteLength, true);
    view.setUint16(offset + 30, 0, true); // extra length
    view.setUint16(offset + 32, 0, true); // comment length
    view.setUint16(offset + 34, 0, true); // disk number start
    view.setUint16(offset + 36, 0, true); // internal attrs
    view.setUint32(offset + 38, 0, true); // external attrs
    view.setUint32(offset + 42, item.localHeaderOffset, true);
    offset += 46;

    out.set(item.nameBytes, offset);
    offset += item.nameBytes.byteLength;
  }

  // End of Central Directory Record (PK\x05\x06)
  view.setUint32(offset, 0x06054b50, true);
  view.setUint16(offset + 4, 0, true); // disk number
  view.setUint16(offset + 6, 0, true); // central dir disk
  view.setUint16(offset + 8, prepared.length, true);
  view.setUint16(offset + 10, prepared.length, true);
  view.setUint32(offset + 12, centralDirSize, true);
  view.setUint32(offset + 16, centralDirOffset, true);
  view.setUint16(offset + 20, 0, true); // comment length

  return out;
}

export function isHandoverPackageEligible(envelope: HandoverEnvelopeLike): boolean {
  return (
    envelope.status === 'completed' &&
    envelope.sealStatus === 'sealed' &&
    !CONFIDENTIAL_SOURCE_KINDS.has(envelope.sourceKind) &&
    Boolean(envelope.sealedFileId)
  );
}

export function filterEligibleHandoverDescendants(
  descendants: readonly SignEnvelopeLineageNode[],
  maxCount: number = HANDOVER_MAX_LINKED_DOCS,
): {
  eligible: SignEnvelopeLineageNode[];
  skippedCount: number;
  truncatedCount: number;
} {
  const qualified: SignEnvelopeLineageNode[] = [];
  let skippedCount = 0;

  for (const node of descendants) {
    if (
      node.status === 'completed' &&
      node.sealStatus === 'sealed' &&
      !CONFIDENTIAL_SOURCE_KINDS.has(node.sourceKind)
    ) {
      qualified.push(node);
    } else {
      skippedCount += 1;
    }
  }

  qualified.sort((a, b) => {
    if (a.depth !== b.depth) return a.depth - b.depth;
    const timeA = a.completedAt ?? a.createdAt;
    const timeB = b.completedAt ?? b.createdAt;
    if (timeA !== timeB) return timeA.localeCompare(timeB);
    return a.id.localeCompare(b.id);
  });

  const cap = Math.max(0, maxCount);
  const eligible = qualified.slice(0, cap);
  const truncatedCount = Math.max(0, qualified.length - eligible.length);
  return { eligible, skippedCount, truncatedCount };
}

function slugifySegment(raw: string | null | undefined, fallback: string): string {
  const cleaned = stripInvisibleAndControlChars(raw ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[\u0111\u0110]/g, 'd')
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, 60);
  return cleaned.length > 0 ? cleaned : fallback;
}

function toNonNegativeDecimal(raw: string | null | undefined): DecimalValue {
  if (!raw) return new Decimal(0);
  const trimmed = raw.trim();
  if (!/^(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/.test(trimmed)) {
    return new Decimal(0);
  }
  try {
    const dec = new Decimal(trimmed);
    if (!dec.isFinite() || dec.isNegative()) return new Decimal(0);
    return dec;
  } catch {
    return new Decimal(0);
  }
}

function formatVndInteger(dec: DecimalValue): string {
  const rounded = dec.toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toFixed(0);
  return rounded.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

export async function computeSha256Hex(
  bytes: Uint8Array,
  fallbackHex?: string | null,
): Promise<string> {
  try {
    const subtle = globalThis.crypto?.subtle;
    if (subtle) {
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const digest = await subtle.digest('SHA-256', copy.buffer);
      const hashBytes = new Uint8Array(digest);
      let hex = '';
      for (let i = 0; i < hashBytes.byteLength; i += 1) {
        hex += (hashBytes[i] ?? 0).toString(16).padStart(2, '0');
      }
      return hex;
    }
  } catch {
    // Fall through to metadata fallback in non-WebCrypto environments.
  }
  const trimmedFallback = fallbackHex?.trim();
  return trimmedFallback && trimmedFallback.length > 0 ? trimmedFallback : 'unavailable';
}

export function buildHandoverReadmeText(input: HandoverReadmeInput): string {
  const lines: string[] = [
    '====================================================================',
    'GOI HO SO BAN GIAO HOP DONG DIEN TU / CUSTOMER HANDOVER PACKAGE',
    '====================================================================',
    '',
    `Hop dong / Contract: ${stripInvisibleAndControlChars(input.contractTitle).trim()}`,
    `Ma chung thu / Certificate code: ${input.certificateCode ?? 'N/A'}`,
    `Thoi diem hoan tat & dong dau / Sealed at: ${input.completedAt ?? 'N/A'}`,
    '',
  ];

  const installments = input.installments ?? [];
  if (installments.length > 0) {
    let totalDec = new Decimal(0);
    let paidDec = new Decimal(0);
    let pendingDec = new Decimal(0);
    let paidCount = 0;
    let pendingCount = 0;
    let waivedCount = 0;

    for (const item of installments) {
      const amt = toNonNegativeDecimal(item.amount);
      if (item.status === 'paid') {
        totalDec = totalDec.plus(amt);
        paidDec = paidDec.plus(amt);
        paidCount += 1;
      } else if (item.status === 'pending') {
        totalDec = totalDec.plus(amt);
        pendingDec = pendingDec.plus(amt);
        pendingCount += 1;
      } else if (item.status === 'waived') {
        waivedCount += 1;
      }
    }

    lines.push(
      '--- TOM TAT QUYET TOAN / SETTLEMENT SUMMARY ---',
      `Tong gia tri dot thanh toan / Active total: ${formatVndInteger(totalDec)} VND`,
      `Da thanh toan / Paid (${String(paidCount)}): ${formatVndInteger(paidDec)} VND`,
      `Con lai / Remaining (${String(pendingCount)}): ${formatVndInteger(pendingDec)} VND`,
      ...(waivedCount > 0 ? [`Mien giam / Waived: ${String(waivedCount)}`] : []),
      '',
    );
  }

  lines.push('--- DANH SACH TAI LIEU TRONG GOI / BUNDLED FILES ---');
  for (const file of input.files) {
    lines.push(`- ${file.archivePath} (${String(file.sizeBytes)} bytes)`);
    lines.push(`  SHA-256: ${file.sha256}`);
  }
  lines.push('');

  if ((input.skippedCount ?? 0) > 0) {
    lines.push(
      `Luu y: Da bo qua ${String(input.skippedCount)} tai lieu lien ket chua dong dau, chua hoan tat hoac thuoc nhom bao mat.`,
    );
  }
  if ((input.truncatedCount ?? 0) > 0) {
    lines.push(
      `Luu y: Gioi han toi da ${String(HANDOVER_MAX_LINKED_DOCS)} tai lieu lien ket; ${String(input.truncatedCount)} tai lieu khac khong nam trong goi nay.`,
    );
  }
  if ((input.skippedCount ?? 0) > 0 || (input.truncatedCount ?? 0) > 0) {
    lines.push('');
  }

  const verifyUrl = input.verifyOrigin
    ? `${input.verifyOrigin.replace(/\/+$/, '')}/-/verify`
    : '/-/verify';

  lines.push(
    '--- HUONG DAN XAC THUC / VERIFICATION GUIDE ---',
    `1. Truy cap cong xac thuc cong khai: ${verifyUrl}`,
    '2. Tai len file *-sealed.pdf hoac nhap ma chung thu de doi chieu tinh toan ven.',
    '3. So sanh ma SHA-256 cua file voi bang kiem tra o tren.',
    '',
  );

  return lines.join('\r\n');
}

async function runWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = Array.from({ length: items.length }) as R[];
  let nextIndex = 0;

  async function runLane(): Promise<void> {
    while (nextIndex < items.length) {
      const current = nextIndex;
      nextIndex += 1;
      const item = items[current];
      if (item === undefined) break;
      results[current] = await worker(item, current);
    }
  }

  const laneCount = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(Array.from({ length: laneCount }, () => runLane()));
  return results;
}

export async function buildSignHandoverZipPackage(
  options: BuildSignHandoverZipOptions,
): Promise<BuildSignHandoverZipResult> {
  const {
    envelope,
    descendants,
    installments,
    verifyOrigin,
    onProgress,
    maxRawBytes = HANDOVER_MAX_RAW_BYTES,
    maxLinkedDocs = HANDOVER_MAX_LINKED_DOCS,
  } = options;

  if (!isHandoverPackageEligible(envelope) || !envelope.sealedFileId) {
    throw new Error('Envelope is not eligible for handover package export.');
  }

  const fetchEnvelopeDetail = options.fetchEnvelopeDetail ?? ((id: string) => signApi.getEnvelope(id));
  const fetchFileBytes = options.fetchFileBytes ?? ((fileId: string) => downloadSignPdfBytes(fileId));

  const { eligible, skippedCount, truncatedCount } = filterEligibleHandoverDescendants(
    descendants,
    maxLinkedDocs,
  );

  const totalDocs = 1 + eligible.length;
  let completedDocs = 0;
  let cumulativeBytes = 0;
  const assertWithinCap = (additionalBytes: number) => {
    cumulativeBytes += additionalBytes;
    if (cumulativeBytes > maxRawBytes) {
      throw new Error(
        `Handover package exceeds maximum size limit (${String(maxRawBytes)} bytes).`,
      );
    }
  };

  onProgress?.({ completed: 0, total: totalDocs });

  const parentSlug = slugifySegment(envelope.certificateCode ?? envelope.title, 'hop-dong-chinh');
  const parentPdfBytes = await fetchFileBytes(envelope.sealedFileId);
  assertWithinCap(parentPdfBytes.byteLength);

  const collectedEntries: {
    path: string;
    bytes: Uint8Array;
    modifiedAt?: string | undefined;
    sha256: string;
  }[] = [];

  const parentPdfPath = sanitizeZipEntryPath(`01_Hop_dong_chinh/${parentSlug}-sealed.pdf`);
  collectedEntries.push({
    path: parentPdfPath,
    bytes: parentPdfBytes,
    modifiedAt: envelope.completedAt ?? undefined,
    sha256: await computeSha256Hex(parentPdfBytes, envelope.sealedSha256),
  });

  if (envelope.certificateFileId) {
    const certBytes = await fetchFileBytes(envelope.certificateFileId);
    assertWithinCap(certBytes.byteLength);
    collectedEntries.push({
      path: sanitizeZipEntryPath(`01_Hop_dong_chinh/${parentSlug}-certificate.json`),
      bytes: certBytes,
      modifiedAt: envelope.completedAt ?? undefined,
      sha256: await computeSha256Hex(certBytes, envelope.certificateSha256),
    });
  }

  completedDocs += 1;
  onProgress?.({ completed: completedDocs, total: totalDocs });

  let extraSkipped = 0;

  const childBuckets = await runWithConcurrency(
    eligible,
    HANDOVER_FETCH_CONCURRENCY,
    async (node, idx) => {
      const detail = await fetchEnvelopeDetail(node.id);
      const childEnv = detail.envelope;
      if (!isHandoverPackageEligible(childEnv) || !childEnv.sealedFileId) {
        extraSkipped += 1;
        completedDocs += 1;
        onProgress?.({ completed: completedDocs, total: totalDocs });
        return [];
      }

      const indexPrefix = String(idx + 1).padStart(2, '0');
      const relSlug = slugifySegment(node.relationshipKind ?? childEnv.relationshipKind ?? 'linked', 'linked');
      const childSlug = slugifySegment(childEnv.certificateCode ?? childEnv.title, `doc-${indexPrefix}`);
      const basePrefix = `02_Ho_so_lien_ket/${indexPrefix}_${relSlug}_${childSlug}`;

      const bucket: {
        path: string;
        bytes: Uint8Array;
        modifiedAt?: string | undefined;
        sha256: string;
      }[] = [];

      const childPdfBytes = await fetchFileBytes(childEnv.sealedFileId);
      assertWithinCap(childPdfBytes.byteLength);
      bucket.push({
        path: sanitizeZipEntryPath(`${basePrefix}-sealed.pdf`),
        bytes: childPdfBytes,
        modifiedAt: childEnv.completedAt ?? undefined,
        sha256: await computeSha256Hex(childPdfBytes, childEnv.sealedSha256),
      });

      if (childEnv.certificateFileId) {
        const childCertBytes = await fetchFileBytes(childEnv.certificateFileId);
        assertWithinCap(childCertBytes.byteLength);
        bucket.push({
          path: sanitizeZipEntryPath(`${basePrefix}-certificate.json`),
          bytes: childCertBytes,
          modifiedAt: childEnv.completedAt ?? undefined,
          sha256: await computeSha256Hex(childCertBytes, childEnv.certificateSha256),
        });
      }

      completedDocs += 1;
      onProgress?.({ completed: completedDocs, total: totalDocs });
      return bucket;
    },
  );

  let bundledLinkedDocs = 0;
  for (const bucket of childBuckets) {
    if (bucket.length > 0) {
      bundledLinkedDocs += 1;
      collectedEntries.push(...bucket);
    }
  }

  const totalSkipped = skippedCount + extraSkipped;
  const readmeText = buildHandoverReadmeText({
    contractTitle: envelope.title,
    certificateCode: envelope.certificateCode ?? null,
    completedAt: envelope.completedAt ?? null,
    verifyOrigin,
    files: collectedEntries.map((item) => ({
      archivePath: item.path,
      sizeBytes: item.bytes.byteLength,
      sha256: item.sha256,
    })),
    installments,
    skippedCount: totalSkipped,
    truncatedCount,
  });

  const readmeBytes = new TextEncoder().encode(readmeText);
  assertWithinCap(readmeBytes.byteLength);

  const zipEntries: ZipStoreEntryInput[] = [
    {
      path: '00_README_BAN_GIAO.txt',
      bytes: readmeBytes,
      modifiedAt: envelope.completedAt ?? undefined,
    },
    ...collectedEntries.map((item) => ({
      path: item.path,
      bytes: item.bytes,
      modifiedAt: item.modifiedAt,
    })),
  ];

  const zipBytes = buildZipStore(zipEntries, { maxRawBytes });
  const filename = `${parentSlug}-handover-package.zip`;

  return {
    zipBytes,
    filename,
    fileCount: zipEntries.length,
    bundledDocCount: 1 + bundledLinkedDocs,
    totalRawBytes: cumulativeBytes,
    skippedCount: totalSkipped,
    truncatedCount,
  };
}
