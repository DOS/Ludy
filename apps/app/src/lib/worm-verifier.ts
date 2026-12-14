// SPDX-License-Identifier: AGPL-3.0-only
// Pure-browser Offline SHA-256 WORM Verifier (#8734 BRIEF-3; Refs #8572).
// Parses downloaded `ludy-period-archive-v1` (locked-month manifest) and `crove-year-archive-v1`
// (fiscal-year archive manifest) JSON files and verifies dropped local files via Web Crypto
// `crypto.subtle.digest('SHA-256', ...)` with zero server round-trips.
import { computeFileSha256Hex } from './month-end-hub.ts';

export const SUPPORTED_WORM_MANIFEST_FORMATS = [
  'ludy-period-archive-v1',
  'crove-year-archive-v1',
] as const;
export type WormManifestFormat = (typeof SUPPORTED_WORM_MANIFEST_FORMATS)[number];

export type WormManifestItemCategory = 'part' | 'receipt' | 'document';

export interface WormManifestItem {
  category: WormManifestItemCategory;
  name: string;
  sha256: string;
  bytes?: number | undefined;
}

export interface ParsedWormManifest {
  format: WormManifestFormat;
  label: string;
  orgSlug: string | null;
  briefSha256: string | null;
  ledgerFingerprint: string | null;
  items: WormManifestItem[];
}

export type ParseWormManifestResult =
  | { ok: true; manifest: ParsedWormManifest }
  | { ok: false; error: 'invalid_json' | 'unsupported_format' | 'invalid_entries' };

export type WormItemVerifyStatus = 'matched' | 'tampered' | 'missing';

export interface WormEntryVerification {
  category: WormManifestItemCategory;
  name: string;
  expectedSha256: string;
  actualSha256: string | null;
  status: WormItemVerifyStatus;
}

export interface WormExtraFile {
  name: string;
  actualSha256: string;
}

export interface WormVerificationReport {
  manifest: ParsedWormManifest;
  entries: WormEntryVerification[];
  extraFiles: WormExtraFile[];
  matchedCount: number;
  tamperedCount: number;
  missingCount: number;
  extraCount: number;
  completeAndValid: boolean;
}

const SHA256_RE = /^[0-9a-f]{64}$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readSha256(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  return SHA256_RE.test(trimmed) ? trimmed : null;
}

function extractEntries(
  rawList: unknown,
  category: WormManifestItemCategory,
  nameKey: 'name' | 'filename',
): WormManifestItem[] | null {
  if (!Array.isArray(rawList)) return null;
  const out: WormManifestItem[] = [];
  for (const row of rawList) {
    if (!isRecord(row)) return null;
    const rawName = row[nameKey];
    const sha256 = readSha256(row.sha256);
    if (typeof rawName !== 'string' || rawName.trim().length === 0 || !sha256) {
      return null;
    }
    const bytes = typeof row.bytes === 'number' && Number.isFinite(row.bytes) ? row.bytes : undefined;
    out.push({
      category,
      name: rawName.trim(),
      sha256,
      ...(bytes !== undefined ? { bytes } : {}),
    });
  }
  return out;
}

/**
 * Parses a downloaded Ludy WORM archive manifest JSON (`ludy-period-archive-v1` or `crove-year-archive-v1`).
 */
export function parseWormManifest(rawText: string): ParseWormManifestResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { ok: false, error: 'invalid_json' };
  }
  if (!isRecord(parsed)) {
    return { ok: false, error: 'unsupported_format' };
  }
  const format = parsed.format;
  if (format !== 'ludy-period-archive-v1' && format !== 'crove-year-archive-v1') {
    return { ok: false, error: 'unsupported_format' };
  }

  const parts = extractEntries(parsed.parts, 'part', 'name');
  const documents = extractEntries(parsed.documents, 'document', 'filename');
  const receipts =
    parsed.taxFilingReceipts === undefined
      ? []
      : extractEntries(parsed.taxFilingReceipts, 'receipt', 'filename');

  if (parts === null || documents === null || receipts === null) {
    return { ok: false, error: 'invalid_entries' };
  }

  const label =
    format === 'ludy-period-archive-v1'
      ? typeof parsed.period === 'string' && parsed.period.trim().length > 0
        ? parsed.period.trim()
        : 'period'
      : typeof parsed.year === 'number' && Number.isInteger(parsed.year)
        ? String(parsed.year)
        : 'year';

  return {
    ok: true,
    manifest: {
      format,
      label,
      orgSlug: typeof parsed.orgSlug === 'string' && parsed.orgSlug.trim().length > 0 ? parsed.orgSlug.trim() : null,
      briefSha256: readSha256(parsed.briefSha256),
      ledgerFingerprint: readSha256(parsed.ledgerFingerprint),
      items: [...parts, ...receipts, ...documents],
    },
  };
}

function baseName(name: string): string {
  const parts = name.split(/[\\/]/);
  return parts[parts.length - 1] ?? name;
}

/**
 * Verifies local files against a parsed WORM archive manifest completely offline using Web Crypto SHA-256.
 */
export async function verifyLocalFilesAgainstManifest(
  manifest: ParsedWormManifest,
  files: readonly File[],
  hashFile: (file: File) => Promise<string> = computeFileSha256Hex,
): Promise<WormVerificationReport> {
  const hashedFiles: Array<{ file: File; name: string; base: string; sha256: string; matched: boolean }> = [];
  for (const file of files) {
    const sha256 = (await hashFile(file)).trim().toLowerCase();
    hashedFiles.push({
      file,
      name: file.name.trim(),
      base: baseName(file.name.trim()),
      sha256,
      matched: false,
    });
  }

  const entries: WormEntryVerification[] = manifest.items.map((item) => {
    const itemBase = baseName(item.name);
    const candidates = hashedFiles.filter((f) => f.name === item.name || f.base === itemBase);
    if (candidates.length === 0) {
      return {
        category: item.category,
        name: item.name,
        expectedSha256: item.sha256,
        actualSha256: null,
        status: 'missing',
      };
    }
    const exactMatch = candidates.find((c) => c.sha256 === item.sha256);
    if (exactMatch) {
      exactMatch.matched = true;
      return {
        category: item.category,
        name: item.name,
        expectedSha256: item.sha256,
        actualSha256: exactMatch.sha256,
        status: 'matched',
      };
    }
    const firstCandidate = candidates[0]!;
    firstCandidate.matched = true;
    return {
      category: item.category,
      name: item.name,
      expectedSha256: item.sha256,
      actualSha256: firstCandidate.sha256,
      status: 'tampered',
    };
  });

  const extraFiles: WormExtraFile[] = hashedFiles
    .filter((f) => !f.matched)
    .map((f) => ({ name: f.name, actualSha256: f.sha256 }));

  const matchedCount = entries.filter((e) => e.status === 'matched').length;
  const tamperedCount = entries.filter((e) => e.status === 'tampered').length;
  const missingCount = entries.filter((e) => e.status === 'missing').length;
  const extraCount = extraFiles.length;

  return {
    manifest,
    entries,
    extraFiles,
    matchedCount,
    tamperedCount,
    missingCount,
    extraCount,
    completeAndValid: tamperedCount === 0 && missingCount === 0 && entries.length > 0,
  };
}
