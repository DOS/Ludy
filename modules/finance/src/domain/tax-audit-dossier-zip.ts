// SPDX-License-Identifier: AGPL-3.0-only
// Pure domain builders & integrity helpers for the 5-Folder Tax-Audit Dossier ZIP
// (Wave 8B-1, issue #11096).
// Strictly domain-pure (dependency-cruiser): imports only node:crypto, @ludy/kernel-contract,
// @ludy/l10n-vn, and sibling domain/ files. Binary node:zlib packing and DomainError enforcement
// live in ../tax-audit-dossier-zip.ts.
import { createHash } from 'node:crypto';
import {
  INVISIBLE_PATTERN,
  TAX_AUDIT_DOSSIER_NON_FILING_BANNER_GLOBAL_EN,
  TAX_AUDIT_DOSSIER_NON_FILING_BANNER_VI,
  TAX_AUDIT_DOSSIER_SCHEMA_VERSION,
  TAX_AUDIT_DOSSIER_STATUS,
  TB_SUPPORTING_ACCOUNT_CODES,
  isInternationalRegime,
  type AccountingRegime,
  type BankAccountBalanceCheck,
  type TaxAuditDossierFolderCountsContract,
  type TaxAuditDossierManifestContract,
  type TaxAuditDossierManifestEntryContract,
  type TaxAuditDossierMissingSourceFindingContract,
  type TaxAuditDossierPeriodStatusContract,
  type TaxAuditDossierScopeContract,
  type TbSupportingRollForwardOut,
} from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import { accountFor } from './account-map.ts';
import type { CitEvidenceChecklistResult } from './cit-expense-evidence.ts';
import { getTrackedAccountForRegime } from './tb-supporting-rollforward.ts';

export const TAX_AUDIT_DOSSIER_MAX_ENTRIES = 2_000;
export const TAX_AUDIT_DOSSIER_MAX_ORIGINAL_FILES = TAX_AUDIT_DOSSIER_MAX_ENTRIES - 100;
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

export const TAX_AUDIT_DOSSIER_INDEX_HEADER_GLOBAL = [
  'File path',
  'Folder',
  'Group',
  'Period',
  'Size (bytes)',
  'SHA-256',
] as const;

export const ACCOUNTANT_READINESS_SUMMARY_PATH_GLOBAL = '00_Accountant_Readiness_Summary.csv';
export const ACCOUNTANT_READINESS_SUMMARY_PATH_VI = '00_TomTatSanSangKiemToan.csv';

export const ACCOUNTANT_READINESS_SUMMARY_HEADER_GLOBAL = [
  'Section',
  'Metric',
  'Value',
  'Status',
  'Notes',
] as const;

export const ACCOUNTANT_READINESS_SUMMARY_HEADER_VI = [
  'Hạng mục',
  'Chỉ tiêu',
  'Giá trị',
  'Trạng thái',
  'Ghi chú',
] as const;

export const TAX_DOSSIER_MAX_SEGMENT_CHARS = 80;
const MAX_PATH_CHARS = 180;
const INVISIBLE_RE = new RegExp(INVISIBLE_PATTERN, 'gu');
const INVISIBLE_TEST_RE = new RegExp(INVISIBLE_PATTERN, 'u');
const LEADING_INVISIBLE_RE = new RegExp(`^(?:${INVISIBLE_PATTERN})+`, 'u');
const UNSAFE_CHAR_RE = /[<>:"|?*]/g;
const UNSAFE_CHAR_TEST_RE = /[<>:"|?*]/;
const WINDOWS_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\s*(?:\..*)?)?$/i;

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

export function guardWindowsReservedSegment(segment: string): string {
  if (WINDOWS_RESERVED_RE.test(segment)) {
    return `_${segment}`;
  }
  return segment;
}

export function sanitizeTaxDossierSegment(
  raw: string,
  fallback = 'item',
  maxChars = TAX_DOSSIER_MAX_SEGMENT_CHARS,
): string {
  const cleaned = stripControlChars(raw.replace(INVISIBLE_RE, ''))
    .replace(/[\\/]+/g, '-')
    .replace(UNSAFE_CHAR_RE, '-')
    .replace(/\.{2,}/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+|[. ]+$/g, '')
    .replace(/^-+|-+$/g, '')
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
      .replace(/\.{2,}/g, '-')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^\.+|[. ]+$/g, '')
      .trim();
    if (!cleaned || cleaned === '.' || cleaned === '..') continue;
    const guarded = guardWindowsReservedSegment(cleaned);
    cleanSegments.push(truncatePreserveExt(guarded, TAX_DOSSIER_MAX_SEGMENT_CHARS));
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
      const slicedPrefix = Array.from(prefixSegments.join('/'))
        .slice(0, remaining)
        .join('')
        .replace(/\/+$/g, '');
      const prefixParts = slicedPrefix.split('/').filter((s) => s.length > 0);
      if (prefixParts.length > 0) {
        const tailIdx = prefixParts.length - 1;
        const tailCleaned = prefixParts[tailIdx]!
          .trim()
          .replace(/^\.+|[. ]+$/g, '')
          .trim();
        if (!tailCleaned || tailCleaned === '.' || tailCleaned === '..') {
          prefixParts.pop();
        } else {
          let safeTail = guardWindowsReservedSegment(tailCleaned);
          const rebuiltLen = Array.from(
            [...prefixParts.slice(0, tailIdx), safeTail, leaf].join('/'),
          ).length;
          if (rebuiltLen > MAX_PATH_CHARS) {
            const overflow = rebuiltLen - MAX_PATH_CHARS;
            const tailChars = Array.from(safeTail);
            if (tailChars.length > overflow) {
              const trimmed = tailChars
                .slice(0, tailChars.length - overflow)
                .join('')
                .replace(/[. ]+$/g, '')
                .trim();
              safeTail =
                trimmed && trimmed !== '.' && trimmed !== '..'
                  ? guardWindowsReservedSegment(trimmed)
                  : '';
            } else {
              safeTail = '';
            }
          }
          if (
            !safeTail ||
            safeTail === '.' ||
            safeTail === '..' ||
            Array.from([...prefixParts.slice(0, tailIdx), safeTail, leaf].join('/')).length >
              MAX_PATH_CHARS
          ) {
            prefixParts.pop();
          } else {
            prefixParts[tailIdx] = safeTail;
          }
        }
      }
      const prefix = prefixParts.join('/');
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
  if (/^[A-Za-z]:/.test(path)) return false;
  if (Array.from(path).length > MAX_PATH_CHARS) return false;
  if (INVISIBLE_TEST_RE.test(path)) return false;
  for (const ch of path) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp <= 0x1f || cp === 0x7f) return false;
  }
  const segments = path.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') return false;
    if (seg !== seg.trim() || seg.endsWith('.')) return false;
    const strippedSeg = seg.trim().replace(/[. ]+$/g, '');
    if (!strippedSeg || strippedSeg === '.' || strippedSeg === '..') return false;
    if (WINDOWS_RESERVED_RE.test(seg) || WINDOWS_RESERVED_RE.test(strippedSeg)) return false;
    if (UNSAFE_CHAR_TEST_RE.test(seg)) return false;
  }
  return true;
}

function stripLeadingFormulaMasks(text: string): string {
  let cur = text;
  while (cur.length > 0) {
    const before = cur;
    let idx = 0;
    while (idx < cur.length) {
      const cp = cur.codePointAt(idx) ?? 0;
      if (cp <= 0x1f || cp === 0x7f || /\s/.test(cur[idx]!)) {
        idx += cp > 0xffff ? 2 : 1;
      } else {
        break;
      }
    }
    cur = cur.slice(idx).replace(LEADING_INVISIBLE_RE, '');
    if (cur === before) break;
  }
  return cur;
}

/**
 * Neutralizes CSV formula injection (leading =, +, -, @, \t, \r, including after leading
 * ASCII control chars, whitespace, or invisible Unicode chars) while preserving ISO dates,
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
  const unmasked = stripLeadingFormulaMasks(text);
  if (
    FORMULA_PREFIX_RE.test(text) ||
    FORMULA_PREFIX_RE.test(trimmedStart) ||
    FORMULA_PREFIX_RE.test(unmasked)
  ) {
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
 * Canonical deterministic JSON serialization with recursively code-point sorted object keys,
 * honoring custom .toJSON() methods (e.g. Date, Decimal) before sorting plain object keys.
 */
export function canonicalJsonStringify(value: unknown): string {
  const sortValue = (v: unknown): unknown => {
    if (
      v !== null &&
      typeof v === 'object' &&
      'toJSON' in v &&
      typeof (v as { toJSON?: unknown }).toJSON === 'function'
    ) {
      v = (v as { toJSON: () => unknown }).toJSON();
    }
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
  readonly foreignTotal?: string | null;
  readonly exchangeRate?: string | null;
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
  readonly regime?: AccountingRegime;
  readonly bookCurrency?: string;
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

export interface PreparedDossierEntry {
  readonly path: string;
  readonly folder: string;
  readonly group: string;
  readonly period: string;
  readonly data: Uint8Array;
  readonly compression?: 'store' | 'deflate';
}

export function dedupeTaxDossierPath(
  sanitizedPath: string,
  usedLower: Set<string>,
  maxEntries: number,
): string | null {
  if (!usedLower.has(sanitizedPath.toLowerCase())) {
    usedLower.add(sanitizedPath.toLowerCase());
    return sanitizedPath;
  }
  const slash = sanitizedPath.lastIndexOf('/');
  const dir = slash >= 0 ? sanitizedPath.slice(0, slash + 1) : '';
  const dirLen = Array.from(dir).length;
  const base = slash >= 0 ? sanitizedPath.slice(slash + 1) : sanitizedPath;
  const dot = base.lastIndexOf('.');
  const stem = dot > 0 && dot < base.length - 1 ? base.slice(0, dot) : base;
  const ext = dot > 0 && dot < base.length - 1 ? base.slice(dot) : '';

  const maxBaseForPath = Math.min(TAX_DOSSIER_MAX_SEGMENT_CHARS, MAX_PATH_CHARS - dirLen);
  for (let n = 2; n <= maxEntries + 1; n += 1) {
    const suffix = `-${n}${ext}`;
    const suffixLen = Array.from(suffix).length;
    let candidate: string;
    if (maxBaseForPath > suffixLen) {
      const maxStem = maxBaseForPath - suffixLen;
      const clipped = Array.from(stem).slice(0, maxStem).join('').replace(/[. ]+$/g, '') || 'f';
      let leaf = guardWindowsReservedSegment(`${clipped}${suffix}`);
      if (Array.from(leaf).length > maxBaseForPath) {
        const overflow = Array.from(leaf).length - maxBaseForPath;
        const trimmedStem =
          Array.from(clipped)
            .slice(0, Math.max(0, Array.from(clipped).length - overflow))
            .join('')
            .replace(/[. ]+$/g, '') || 'f';
        leaf = `${trimmedStem}${suffix}`;
      }
      candidate = `${dir}${leaf}`;
    } else {
      const maxLeafChars = Math.min(TAX_DOSSIER_MAX_SEGMENT_CHARS, 64);
      const leafStemBudget = Math.max(1, maxLeafChars - suffixLen);
      const clippedStem =
        Array.from(stem).slice(0, leafStemBudget).join('').replace(/[. ]+$/g, '') || 'f';
      let safeLeaf = guardWindowsReservedSegment(`${clippedStem}${suffix}`);
      if (Array.from(safeLeaf).length > maxLeafChars) {
        const overflow = Array.from(safeLeaf).length - maxLeafChars;
        const shrunk =
          Array.from(clippedStem)
            .slice(0, Math.max(0, Array.from(clippedStem).length - overflow))
            .join('')
            .replace(/[. ]+$/g, '') || 'f';
        safeLeaf = `${shrunk}${suffix}`;
      }
      const maxPrefixChars = MAX_PATH_CHARS - Array.from(safeLeaf).length - 1;
      if (maxPrefixChars <= 8 || !dir) {
        candidate = safeLeaf;
      } else {
        const trimmedPrefix = sanitizeTaxDossierZipPath(
          Array.from(dir.replace(/\/+$/g, '')).slice(0, maxPrefixChars).join(''),
        );
        candidate =
          trimmedPrefix && Array.from(`${trimmedPrefix}/${safeLeaf}`).length <= MAX_PATH_CHARS
            ? `${trimmedPrefix}/${safeLeaf}`
            : safeLeaf;
      }
    }
    if (Array.from(candidate).length <= MAX_PATH_CHARS && !usedLower.has(candidate.toLowerCase())) {
      usedLower.add(candidate.toLowerCase());
      return candidate;
    }
  }
  return null;
}

interface DossierBuildContext {
  readonly regime: AccountingRegime;
  readonly isIntl: boolean;
  readonly bookCurrency: string;
  readonly bankCode: string;
}

function resolveDossierBuildContext(input: TaxAuditDossierBuildInput): DossierBuildContext {
  const regime: AccountingRegime = input.regime ?? input.tbRollForwards[0]?.regime ?? 'tt133';
  const isIntl = isInternationalRegime(regime);
  const rawCurrency = (
    input.bookCurrency ??
    input.tbRollForwards[0]?.bookCurrency ??
    'VND'
  )
    .trim()
    .toUpperCase();
  const bookCurrency = /^[A-Z]{3}$/.test(rawCurrency) ? rawCurrency : 'VND';
  const bankCode = isIntl ? accountFor(regime, 'bank_account') : '112';
  return { regime, isIntl, bookCurrency, bankCode };
}

function buildFolder01Entries(
  input: TaxAuditDossierBuildInput,
  ctx: DossierBuildContext,
): { entries: PreparedDossierEntry[]; originalIncluded: number } {
  const entries: PreparedDossierEntry[] = [];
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
    ctx.isIntl
      ? inv.direction === 'purchase'
        ? 'Purchase'
        : 'Sale'
      : inv.direction === 'purchase'
        ? 'Mua vào'
        : 'Bán ra',
    inv.invoiceDate,
    inv.entryDate ?? '',
    inv.invoiceSeries,
    inv.invoiceNumber,
    inv.partyName,
    inv.partyTaxCode ?? '',
    inv.currency,
    inv.foreignTotal ?? '',
    inv.exchangeRate ?? '',
    inv.subtotal,
    inv.vatAmount,
    inv.total,
    inv.paymentMethod ?? '',
    inv.taxAuthorityCode ?? '',
    inv.hasOriginalFile ? 'yes' : 'no',
    inv.documentId,
  ]);

  entries.push({
    path: ctx.isIntl ? '01_Invoices/00_Invoices_Register.csv' : '01_Invoices/00_DanhMucHoaDon.csv',
    folder: '01_Invoices',
    group: ctx.isIntl ? 'Purchase & sales invoices register' : 'Danh mục hóa đơn mua vào & bán ra',
    period: input.period,
    data: buildNeutralizedCsvBytes(
      ctx.isIntl
        ? [
            'Period',
            'Direction',
            'Invoice date',
            'Posting date',
            'Series',
            'Invoice number',
            'Counterparty',
            'Counterparty tax ID',
            'Original currency',
            'Original total',
            'Exchange rate',
            `Subtotal (${ctx.bookCurrency})`,
            `Tax (${ctx.bookCurrency})`,
            `Total (${ctx.bookCurrency})`,
            'Payment method',
            'Tax authority code',
            'Has original file',
            'Document ID',
          ]
        : [
            'Kỳ kế toán',
            'Loại hóa đơn',
            'Ngày hóa đơn',
            'Ngày hạch toán',
            'Ký hiệu',
            'Số hóa đơn',
            'Đối tác',
            'MST đối tác',
            'Nguyên tệ',
            'Tổng nguyên tệ',
            'Tỷ giá',
            `Tiền hàng (${ctx.bookCurrency})`,
            `Tiền thuế GTGT (${ctx.bookCurrency})`,
            `Tổng thanh toán (${ctx.bookCurrency})`,
            'HTTT',
            'Mã CQT',
            'Có tệp gốc',
            'Mã chứng từ',
          ],
      invoiceRows,
    ),
    compression: 'deflate',
  });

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
    group: ctx.isIntl ? 'Invoices summary by period' : 'Tổng hợp hóa đơn theo kỳ',
    period: input.period,
    data: buildNeutralizedCsvBytes(
      ctx.isIntl
        ? [
            'Period',
            'Purchase invoice count',
            `Purchase subtotal (${ctx.bookCurrency})`,
            `Purchase tax (${ctx.bookCurrency})`,
            `Purchase total (${ctx.bookCurrency})`,
            'Sales invoice count',
            `Sales subtotal (${ctx.bookCurrency})`,
            `Sales tax (${ctx.bookCurrency})`,
            `Sales total (${ctx.bookCurrency})`,
          ]
        : [
            'Kỳ kế toán',
            'SL HĐ mua vào',
            `Tiền hàng mua vào (${ctx.bookCurrency})`,
            `Thuế GTGT mua vào (${ctx.bookCurrency})`,
            `Tổng mua vào (${ctx.bookCurrency})`,
            'SL HĐ bán ra',
            `Tiền hàng bán ra (${ctx.bookCurrency})`,
            `Thuế GTGT bán ra (${ctx.bookCurrency})`,
            `Tổng bán ra (${ctx.bookCurrency})`,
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
    const safeLeaf =
      sanitizeTaxDossierZipPath(orig.filename).split('/').pop() ?? 'invoice-original';
    const safeBase = sanitizeTaxDossierSegment(
      `${orig.direction}_${orig.invoiceSeries}_${orig.invoiceNumber}_${safeLeaf}`,
      'invoice-original',
    );
    entries.push({
      path: `01_Invoices/originals/${safeDir}/${safeBase}`,
      folder: '01_Invoices',
      group: ctx.isIntl
        ? 'Original invoice files (XML/PDF)'
        : 'Tệp gốc hóa đơn điện tử (XML/PDF)',
      period: orig.periodYm,
      data: orig.bytes,
      compression: orig.contentType === 'application/pdf' ? 'store' : 'deflate',
    });
  }

  return { entries, originalIncluded: sortedOriginals.length };
}

function buildFolder02Entries(
  input: TaxAuditDossierBuildInput,
  ctx: DossierBuildContext,
): PreparedDossierEntry[] {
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
      path: ctx.isIntl
        ? `02_Bank_Reconciliation/bank_${ctx.bankCode}_reconciliation.csv`
        : '02_Bank_Reconciliation/tk112_reconciliation.csv',
      folder: '02_Bank_Reconciliation',
      group: ctx.isIntl
        ? `Bank account (${ctx.bankCode}) reconciliation`
        : 'Đối chiếu số dư ngân hàng TK 112',
      period: input.period,
      data: buildNeutralizedCsvBytes(
        ctx.isIntl
          ? [
              'Period',
              `Bank account (${ctx.bankCode})`,
              'As-of date',
              `Statement balance (${ctx.bookCurrency})`,
              `Ledger balance (${ctx.bookCurrency})`,
              `Difference (${ctx.bookCurrency})`,
              'Status',
              'Likely cause',
            ]
          : [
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
      path: ctx.isIntl
        ? `02_Bank_Reconciliation/bank_${ctx.bankCode}_reconciliation.json`
        : '02_Bank_Reconciliation/tk112_reconciliation.json',
      folder: '02_Bank_Reconciliation',
      group: ctx.isIntl
        ? `Bank account (${ctx.bankCode}) reconciliation (JSON)`
        : 'Dữ liệu đối chiếu TK 112 (JSON)',
      period: input.period,
      data: Buffer.from(
        canonicalJsonStringify({
          schemaVersion: TAX_AUDIT_DOSSIER_SCHEMA_VERSION,
          scope: input.scope,
          period: input.period,
          ...(ctx.isIntl ? { regime: ctx.regime, bookCurrency: ctx.bookCurrency } : {}),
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
      path: ctx.isIntl
        ? `02_Bank_Reconciliation/bank_${ctx.bankCode}_summary.csv`
        : '02_Bank_Reconciliation/tk112_summary.csv',
      folder: '02_Bank_Reconciliation',
      group: ctx.isIntl
        ? 'Bank reconciliation summary by period'
        : 'Tổng hợp đối chiếu ngân hàng theo kỳ',
      period: input.period,
      data: buildNeutralizedCsvBytes(
        ctx.isIntl
          ? [
              'Period',
              `Bank accounts (${ctx.bankCode}) checked`,
              'Matched accounts',
              'Mismatched accounts',
              `Total absolute difference (${ctx.bookCurrency})`,
            ]
          : [
              'Kỳ kế toán',
              'Số TK 112 có sao kê',
              'Số TK khớp',
              'Số TK lệch',
              'Tổng giá trị lệch tuyệt đối',
            ],
        summaryRows,
      ),
      compression: 'deflate',
    },
  ];
}

function buildFolder03Entries(
  input: TaxAuditDossierBuildInput,
  ctx: DossierBuildContext,
): PreparedDossierEntry[] {
  const entries: PreparedDossierEntry[] = [];
  const sortedRfs = [...input.tbRollForwards].sort((a, b) => compareCodePoints(a.month, b.month));

  const indexRows: Array<Array<string | number>> = [];
  for (const rf of sortedRfs) {
    for (const acc of rf.accounts) {
      const displayCode = ctx.isIntl
        ? (acc.displayAccountCode ?? getTrackedAccountForRegime(acc.accountCode, ctx.regime).displayAccountCode)
        : acc.accountCode;
      indexRows.push([
        rf.month,
        displayCode,
        ctx.isIntl ? acc.accountNameEn : acc.accountNameVi,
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
        acc.evidenceTruncated ? 'yes' : 'no',
        ctx.isIntl ? acc.guidanceEn : acc.guidanceVi,
      ]);
    }
  }

  entries.push({
    path: '03_TB_Supporting_Docs/tb_supporting_index.csv',
    folder: '03_TB_Supporting_Docs',
    group: ctx.isIntl
      ? '7-account balance-sheet supporting docs index'
      : 'Bảng tổng hợp hồ sơ 7 tài khoản CĐKT',
    period: input.period,
    data: buildNeutralizedCsvBytes(
      ctx.isIntl
        ? [
            'Period',
            'Account',
            'Account name',
            'Normal side',
            `Prior closing (${ctx.bookCurrency})`,
            `Current closing (${ctx.bookCurrency})`,
            `Net delta (${ctx.bookCurrency})`,
            'Balance change',
            'Folder status',
            'Origin period',
            'Carried from period',
            'Current-period docs',
            'Carried-forward docs',
            'Total docs',
            'Evidence truncated',
            'Review guidance',
          ]
        : [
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
            'Chạm giới hạn quét',
            'Hướng dẫn kiểm tra',
          ],
      indexRows,
    ),
    compression: 'deflate',
  });

  entries.push({
    path: '03_TB_Supporting_Docs/tb_supporting_summary.json',
    folder: '03_TB_Supporting_Docs',
    group: ctx.isIntl
      ? '7-account balance-sheet roll-forward data (JSON)'
      : 'Dữ liệu roll-forward 7 tài khoản CĐKT (JSON)',
    period: input.period,
    data: Buffer.from(
      canonicalJsonStringify({
        schemaVersion: TAX_AUDIT_DOSSIER_SCHEMA_VERSION,
        scope: input.scope,
        period: input.period,
        ...(ctx.isIntl ? { regime: ctx.regime, bookCurrency: ctx.bookCurrency } : {}),
        periods: sortedRfs.map((rf) => ({
          month: rf.month,
          priorMonth: rf.priorMonth,
          asOfDate: rf.asOfDate,
          summary: rf.summary,
          accounts: rf.accounts.map((a) => ({
            accountCode: ctx.isIntl
              ? (a.displayAccountCode ?? getTrackedAccountForRegime(a.accountCode, ctx.regime).displayAccountCode)
              : a.accountCode,
            ...(ctx.isIntl ? { canonicalBucket: a.accountCode } : {}),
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
            evidenceTruncated: a.evidenceTruncated,
          })),
        })),
      }),
      'utf8',
    ),
    compression: 'deflate',
  });

  for (const code of TB_SUPPORTING_ACCOUNT_CODES) {
    const accountRows: Array<Array<string | number>> = [];
    const periodSnapshots: unknown[] = [];
    let resolvedDisplayCode = ctx.isIntl
      ? getTrackedAccountForRegime(code, ctx.regime).displayAccountCode
      : code;

    for (const rf of sortedRfs) {
      const acc = rf.accounts.find((a) => a.accountCode === code);
      if (!acc) continue;
      if (ctx.isIntl && acc.displayAccountCode) {
        resolvedDisplayCode = acc.displayAccountCode;
      }
      periodSnapshots.push({
        month: rf.month,
        priorClosingNet: acc.priorClosingNet,
        currentClosingNet: acc.currentClosingNet,
        deltaNet: acc.deltaNet,
        balanceChange: acc.balanceChange,
        folderStatus: acc.folderStatus,
        originPeriodYm: acc.originPeriodYm,
        carriedFromPeriodYm: acc.carriedFromPeriodYm,
        ...(ctx.isIntl ? { guidanceEn: acc.guidanceEn } : { guidanceVi: acc.guidanceVi }),
        evidenceCount: acc.totalEvidenceCount,
        evidenceTruncated: acc.evidenceTruncated,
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

    const folderSegment = ctx.isIntl
      ? `Account_${resolvedDisplayCode.replaceAll('/', '-')}`
      : `TK_${code}`;

    entries.push({
      path: `03_TB_Supporting_Docs/${folderSegment}/supporting_docs.csv`,
      folder: '03_TB_Supporting_Docs',
      group: ctx.isIntl
        ? `Supporting documents for account ${resolvedDisplayCode}`
        : `Chứng từ chứng minh số dư TK ${code}`,
      period: input.period,
      data: buildNeutralizedCsvBytes(
        ctx.isIntl
          ? [
              'Report period',
              'Document period',
              'Roll-forward type',
              'Source',
              'Document date',
              'Reference',
              'Summary',
              `Amount (${ctx.bookCurrency})`,
              'Status',
              'Attachment',
              'Record ID',
            ]
          : [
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
      path: `03_TB_Supporting_Docs/${folderSegment}/rollforward.json`,
      folder: '03_TB_Supporting_Docs',
      group: ctx.isIntl
        ? `Balance roll-forward for account ${resolvedDisplayCode} (JSON)`
        : `Diễn biến số dư TK ${code} (JSON)`,
      period: input.period,
      data: Buffer.from(
        canonicalJsonStringify({
          accountCode: ctx.isIntl ? resolvedDisplayCode : code,
          ...(ctx.isIntl
            ? { canonicalBucket: code, regime: ctx.regime, bookCurrency: ctx.bookCurrency }
            : {}),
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

function buildFolder04Entries(
  input: TaxAuditDossierBuildInput,
  ctx: DossierBuildContext,
): PreparedDossierEntry[] {
  const sortedChecklists = [...input.citChecklists].sort((a, b) =>
    compareCodePoints(a.month, b.month),
  );

  if (ctx.isIntl) {
    const periodRows = sortedChecklists.map((cl) => [
      cl.month,
      'not_evaluated',
      'Vietnam CIT expense-evidence rules do not apply under international accounting standards; review purchase invoices in 01_Invoices.',
    ]);
    const summaryNotEvalRows = [
      ...sortedChecklists.map((cl) => [
        cl.month,
        'not_evaluated',
        'Not evaluated under international accounting standards',
      ]),
      [
        'TOTAL',
        'not_evaluated',
        'Vietnam CIT expense-evidence rules skipped for international regime',
      ],
    ];
    return [
      {
        path: '04_CIT_Expense_Evidence/expense_evidence.csv',
        folder: '04_CIT_Expense_Evidence',
        group: 'Expense evidence status (not evaluated on Global regime)',
        period: input.period,
        data: buildNeutralizedCsvBytes(['Period', 'Status', 'Notes'], periodRows),
        compression: 'deflate',
      },
      {
        path: '04_CIT_Expense_Evidence/expense_evidence_summary.csv',
        folder: '04_CIT_Expense_Evidence',
        group: 'Expense evidence summary (not evaluated on Global regime)',
        period: input.period,
        data: buildNeutralizedCsvBytes(
          ['Period', 'Evaluation status', 'Notes'],
          summaryNotEvalRows,
        ),
        compression: 'deflate',
      },
    ];
  }

  const invoiceRows: Array<Array<string | number>> = [];
  const summaryRows: Array<Array<string | number>> = [];
  const uniqueInvoicesByDocId = new Map<
    string,
    CitEvidenceChecklistResult['invoices'][number]
  >();
  let rawScannedSum = 0;
  let duplicateFlaggedOccurrences = 0;

  for (const cl of sortedChecklists) {
    rawScannedSum += cl.summary.scannedDocumentCount;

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
      if (uniqueInvoicesByDocId.has(inv.documentId)) {
        duplicateFlaggedOccurrences += 1;
      }
      uniqueInvoicesByDocId.set(inv.documentId, inv);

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

  let grandComplete = 0;
  let grandPending = 0;
  let grandWaiting = 0;
  let grandIncomplete = 0;
  let grandRequired = 0;
  let grandUploaded = 0;
  let grandMissing = 0;
  let grandExposure = money(0);
  for (const inv of uniqueInvoicesByDocId.values()) {
    if (inv.status === 'complete') grandComplete += 1;
    else if (inv.status === 'pending_review') grandPending += 1;
    else if (inv.status === 'waiting_client') grandWaiting += 1;
    else grandIncomplete += 1;
    grandRequired += inv.requiredCount;
    grandUploaded += inv.uploadedCount;
    grandMissing += inv.missingCount;
    grandExposure = grandExposure.plus(money(inv.citExposure));
  }
  const grandFlagged = uniqueInvoicesByDocId.size;
  const grandScanned = Math.max(grandFlagged, rawScannedSum - duplicateFlaggedOccurrences);

  summaryRows.push([
    'TOTAL',
    grandScanned,
    grandFlagged,
    grandComplete,
    grandPending,
    grandWaiting,
    grandIncomplete,
    grandRequired,
    grandUploaded,
    grandMissing,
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
          `Tổng thanh toán (${ctx.bookCurrency})`,
          `Rủi ro thuế TNDN ước tính (${ctx.bookCurrency})`,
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
          `Tổng rủi ro TNDN (${ctx.bookCurrency})`,
          'Chạm giới hạn quét',
        ],
        summaryRows,
      ),
      compression: 'deflate',
    },
  ];
}

function buildFolder05Entries(
  input: TaxAuditDossierBuildInput,
  ctx: DossierBuildContext,
): PreparedDossierEntry[] {
  const entries: PreparedDossierEntry[] = [];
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
    group: ctx.isIntl
      ? 'Archived tax filing records & receipts'
      : 'Hồ sơ khai thuế & biên nhận điện tử',
    period: input.period,
    data: Buffer.from(
      canonicalJsonStringify({
        schemaVersion: TAX_AUDIT_DOSSIER_SCHEMA_VERSION,
        status: TAX_AUDIT_DOSSIER_STATUS,
        humanSigningRequired: true,
        autoSigned: false,
        autoFiled: false,
        ...(ctx.isIntl
          ? {
              regime: ctx.regime,
              bookCurrency: ctx.bookCurrency,
              nonFilingBanner: TAX_AUDIT_DOSSIER_NON_FILING_BANNER_GLOBAL_EN,
            }
          : { nonFilingBannerVi: TAX_AUDIT_DOSSIER_NON_FILING_BANNER_VI }),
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
    group: ctx.isIntl
      ? 'Archived tax filing receipts summary'
      : 'Tổng hợp biên nhận nộp tờ khai thuế',
    period: input.period,
    data: buildNeutralizedCsvBytes(
      ctx.isIntl
        ? [
            'Filing period',
            'Return kind',
            'Receipt / transaction number',
            'Submitted date',
            'Receipt filename',
            'Content type',
            'Receipt SHA-256',
            'Record ID',
          ]
        : [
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

export interface PreparedTaxAuditDossierPlan {
  readonly fileName: string;
  readonly folderCounts: TaxAuditDossierFolderCountsContract;
  readonly manifest: TaxAuditDossierManifestContract;
  readonly manifestSha256: string;
  readonly zipEntries: readonly {
    readonly path: string;
    readonly data: Uint8Array;
    readonly compression?: 'store' | 'deflate';
  }[];
}

function buildAccountantReadinessSummaryBytes(
  input: TaxAuditDossierBuildInput,
  ctx: DossierBuildContext,
  folderCounts: TaxAuditDossierFolderCountsContract,
  originalIncluded: number,
): Uint8Array {
  const totalPeriods =
    input.periodStatuses.length > 0 ? input.periodStatuses.length : input.periods.length;
  const lockedPeriods = input.periodStatuses.filter((p) => p.locked).length;
  const unlockedPeriods = input.periodStatuses
    .filter((p) => !p.locked)
    .map((p) => p.periodYm)
    .sort(compareCodePoints);
  const lockStatus =
    totalPeriods > 0 && lockedPeriods === totalPeriods
      ? 'locked'
      : lockedPeriods > 0
        ? 'partially_locked'
        : 'unlocked';

  const sortedRfs = [...input.tbRollForwards].sort((a, b) => compareCodePoints(a.month, b.month));
  const latestRf = sortedRfs[sortedRfs.length - 1];
  const tbTrackedCount = latestRf?.summary.trackedAccountCount ?? TB_SUPPORTING_ACCOUNT_CODES.length;
  const tbAttentionCount = latestRf?.summary.attentionRequiredCount ?? tbTrackedCount;
  const tbReadyCount = latestRf ? Math.max(0, tbTrackedCount - tbAttentionCount) : 0;
  const tbTotalEvidenceCount = latestRf?.summary.totalEvidenceCount ?? 0;
  const tbTotalAttentionAcrossPeriods = input.periodStatuses.reduce(
    (sum, p) => sum + p.tbAttentionCount,
    0,
  );
  const tbStatus =
    latestRf && tbAttentionCount === 0 && tbTotalAttentionAcrossPeriods === 0
      ? 'ready'
      : 'attention_required';

  const periodBankChecked = input.periodStatuses.reduce((sum, p) => sum + p.bankAccountCheckCount, 0);
  const periodBankMismatched = input.periodStatuses.reduce(
    (sum, p) => sum + p.bankMismatchedCount,
    0,
  );
  const bankCheckedCount = input.bankChecks.length > 0 ? input.bankChecks.length : periodBankChecked;
  const bankMismatchedCount =
    input.bankChecks.length > 0
      ? input.bankChecks.filter((c) => !c.check.matched).length
      : periodBankMismatched;
  const bankMatchedCount = Math.max(0, bankCheckedCount - bankMismatchedCount);
  const bankStatus =
    bankMismatchedCount > 0 ? 'mismatch' : bankCheckedCount > 0 ? 'matched' : 'no_statements';

  const sortedFindings = [...input.missingSourceFindings].sort(
    (a, b) =>
      compareCodePoints(a.folder, b.folder) ||
      compareCodePoints(a.periodYm ?? '', b.periodYm ?? '') ||
      compareCodePoints(a.code, b.code) ||
      compareCodePoints(a.severity, b.severity) ||
      compareCodePoints(ctx.isIntl ? a.messageEn : a.messageVi, ctx.isIntl ? b.messageEn : b.messageVi),
  );
  const warningFindingsCount = sortedFindings.filter((f) => f.severity === 'warning').length;
  const infoFindingsCount = sortedFindings.length - warningFindingsCount;
  const missingStatus =
    warningFindingsCount > 0 ? 'warning' : infoFindingsCount > 0 ? 'info' : 'clean';
  const sortedMissingPeriods = [...input.missingSourcePeriods].sort(compareCodePoints);

  const rows: Array<Array<string | number>> = [];

  if (ctx.isIntl) {
    rows.push(
      [
        'Pack metadata',
        'Scope & reporting period',
        `${input.scope} (${input.period})`,
        'info',
        `Covered periods (${input.periods.length}): ${input.periods.join(', ')}`,
      ],
      [
        'Pack metadata',
        'Accounting regime',
        ctx.regime,
        'info',
        `Fiscal year end month: ${input.fiscalYearEndMonth}`,
      ],
      [
        'Pack metadata',
        'Book currency',
        ctx.bookCurrency,
        'info',
        'All monetary registers and roll-forward schedules use the organization book currency.',
      ],
      [
        'Period lock',
        'Period lock state',
        `${lockedPeriods} of ${totalPeriods}`,
        lockStatus,
        lockStatus === 'locked'
          ? 'All covered periods are locked.'
          : unlockedPeriods.length > 0
            ? `Unlocked period(s): ${unlockedPeriods.join(', ')}`
            : 'Period lock status unavailable for this scope.',
      ],
      [
        'TB roll-forward',
        '7-account TB roll-forward ratio',
        `${tbReadyCount} of ${tbTrackedCount}`,
        tbStatus,
        latestRf
          ? `Latest period ${latestRf.month}: ${latestRf.summary.completeCount} complete, ${latestRf.summary.carriedForwardCount} carried forward, ${latestRf.summary.settledCount} settled, ${latestRf.summary.noBalanceCount} no balance, ${tbAttentionCount} attention required, ${tbTotalEvidenceCount} linked item(s)${sortedRfs.length > 1 ? `; total period-account alerts across scope: ${tbTotalAttentionAcrossPeriods}` : ''}.`
          : 'No trial-balance roll-forward snapshot supplied for this scope.',
      ],
      [
        'Bank reconciliation',
        `Bank account (${ctx.bankCode}) reconciliation counts`,
        `${bankMatchedCount} of ${bankCheckedCount}`,
        bankStatus,
        `Checked: ${bankCheckedCount}; matched: ${bankMatchedCount}; mismatched: ${bankMismatchedCount}.`,
      ],
      [
        'Archive contents',
        '5-folder file counts',
        folderCounts.invoices +
          folderCounts.bankReconciliation +
          folderCounts.tbSupportingDocs +
          folderCounts.citExpenseEvidence +
          folderCounts.taxFilings,
        'info',
        `01_Invoices=${folderCounts.invoices} (${input.invoices.length} invoices, ${originalIncluded} originals included, ${input.originalFilesSkippedCount} skipped); 02_Bank_Reconciliation=${folderCounts.bankReconciliation}; 03_TB_Supporting_Docs=${folderCounts.tbSupportingDocs}; 04_CIT_Expense_Evidence=${folderCounts.citExpenseEvidence}; 05_Tax_Filings=${folderCounts.taxFilings}.`,
      ],
      [
        'Missing sources',
        'Missing-source findings summary',
        `${warningFindingsCount} warning(s), ${infoFindingsCount} info`,
        missingStatus,
        sortedMissingPeriods.length > 0
          ? `Periods with missing sources: ${sortedMissingPeriods.join(', ')}`
          : 'No periods flagged with missing source data.',
      ],
    );

    for (const finding of sortedFindings) {
      rows.push([
        'Missing source finding',
        `${finding.folder} (${finding.code})`,
        finding.periodYm ?? input.period,
        finding.severity,
        finding.messageEn,
      ]);
    }

    rows.push([
      'Sign-off',
      'Human sign-off required',
      'humanSigningRequired=true; autoSigned=false; autoFiled=false',
      TAX_AUDIT_DOSSIER_STATUS,
      `${TAX_AUDIT_DOSSIER_NON_FILING_BANNER_GLOBAL_EN} Human accountant review and explicit sign-off are required before external filing or final audit handover.`,
    ]);
  } else {
    rows.push(
      [
        'Thông tin bộ hồ sơ',
        'Phạm vi & kỳ báo cáo',
        `${input.scope} (${input.period})`,
        'info',
        `Các kỳ bao gồm (${input.periods.length}): ${input.periods.join(', ')}`,
      ],
      [
        'Thông tin bộ hồ sơ',
        'Chế độ kế toán',
        ctx.regime,
        'info',
        `Tháng kết thúc năm tài chính: ${input.fiscalYearEndMonth}`,
      ],
      [
        'Thông tin bộ hồ sơ',
        'Đồng tiền ghi sổ',
        ctx.bookCurrency,
        'info',
        'Toàn bộ bảng kê và đối chiếu số dư trình bày theo đồng tiền ghi sổ của đơn vị.',
      ],
      [
        'Khóa kỳ kế toán',
        'Trạng thái khóa kỳ',
        `${lockedPeriods} trên ${totalPeriods}`,
        lockStatus,
        lockStatus === 'locked'
          ? 'Tất cả các kỳ trong phạm vi đã được khóa sổ.'
          : unlockedPeriods.length > 0
            ? `Kỳ chưa khóa sổ: ${unlockedPeriods.join(', ')}`
            : 'Chưa có dữ liệu trạng thái khóa kỳ cho phạm vi này.',
      ],
      [
        'Đối chiếu CĐKT',
        'Tỷ lệ sẵn sàng 7 tài khoản CĐKT',
        `${tbReadyCount} trên ${tbTrackedCount}`,
        tbStatus,
        latestRf
          ? `Kỳ gần nhất ${latestRf.month}: ${latestRf.summary.completeCount} đủ hồ sơ, ${latestRf.summary.carriedForwardCount} kế thừa, ${latestRf.summary.settledCount} đã tất toán, ${latestRf.summary.noBalanceCount} không số dư, ${tbAttentionCount} cần rà soát, ${tbTotalEvidenceCount} chứng từ liên kết${sortedRfs.length > 1 ? `; tổng lượt cảnh báo trong phạm vi: ${tbTotalAttentionAcrossPeriods}` : ''}.`
          : 'Chưa có dữ liệu roll-forward 7 tài khoản cho phạm vi này.',
      ],
      [
        'Đối chiếu ngân hàng',
        'Số lượng đối chiếu TK 112',
        `${bankMatchedCount} trên ${bankCheckedCount}`,
        bankStatus,
        `Đã đối chiếu: ${bankCheckedCount}; khớp: ${bankMatchedCount}; lệch: ${bankMismatchedCount}.`,
      ],
      [
        'Nội dung lưu trữ',
        'Số lượng tệp 5 thư mục',
        folderCounts.invoices +
          folderCounts.bankReconciliation +
          folderCounts.tbSupportingDocs +
          folderCounts.citExpenseEvidence +
          folderCounts.taxFilings,
        'info',
        `01_Invoices=${folderCounts.invoices} (${input.invoices.length} hóa đơn, đính kèm ${originalIncluded} tệp gốc, bỏ qua ${input.originalFilesSkippedCount}); 02_Bank_Reconciliation=${folderCounts.bankReconciliation}; 03_TB_Supporting_Docs=${folderCounts.tbSupportingDocs}; 04_CIT_Expense_Evidence=${folderCounts.citExpenseEvidence}; 05_Tax_Filings=${folderCounts.taxFilings}.`,
      ],
      [
        'Thiếu dữ liệu nguồn',
        'Tổng hợp cảnh báo thiếu nguồn',
        `${warningFindingsCount} cảnh báo, ${infoFindingsCount} thông tin`,
        missingStatus,
        sortedMissingPeriods.length > 0
          ? `Kỳ thiếu dữ liệu nguồn: ${sortedMissingPeriods.join(', ')}`
          : 'Không có kỳ nào bị đánh dấu thiếu dữ liệu nguồn.',
      ],
    );

    for (const finding of sortedFindings) {
      rows.push([
        'Chi tiết thiếu nguồn',
        `${finding.folder} (${finding.code})`,
        finding.periodYm ?? input.period,
        finding.severity,
        finding.messageVi,
      ]);
    }

    rows.push([
      'Phê duyệt & Ký nộp',
      'Bắt buộc kế toán kiểm tra và ký duyệt',
      'humanSigningRequired=true; autoSigned=false; autoFiled=false',
      TAX_AUDIT_DOSSIER_STATUS,
      `${TAX_AUDIT_DOSSIER_NON_FILING_BANNER_VI} Yêu cầu kế toán phụ trách trực tiếp kiểm tra, xác nhận và ký duyệt trước khi nộp tờ khai hoặc bàn giao kiểm toán.`,
    ]);
  }

  return buildNeutralizedCsvBytes(
    ctx.isIntl ? ACCOUNTANT_READINESS_SUMMARY_HEADER_GLOBAL : ACCOUNTANT_READINESS_SUMMARY_HEADER_VI,
    rows,
  );
}

/**
 * Pure builder for the root Accountant Readiness Summary CSV cover sheet included in every
 * 5-folder Supporting Pack / Tax-Audit Dossier ZIP.
 */
export function buildAccountantReadinessSummaryCsv(
  input: TaxAuditDossierBuildInput,
): { readonly path: string; readonly bytes: Uint8Array } {
  const ctx = resolveDossierBuildContext(input);
  const { entries: folder01, originalIncluded } = buildFolder01Entries(input, ctx);
  const folder02 = buildFolder02Entries(input, ctx);
  const folder03 = buildFolder03Entries(input, ctx);
  const folder04 = buildFolder04Entries(input, ctx);
  const folder05 = buildFolder05Entries(input, ctx);
  const folderCounts: TaxAuditDossierFolderCountsContract = {
    invoices: folder01.length,
    bankReconciliation: folder02.length,
    tbSupportingDocs: folder03.length,
    citExpenseEvidence: folder04.length,
    taxFilings: folder05.length,
  };
  return {
    path: ctx.isIntl
      ? ACCOUNTANT_READINESS_SUMMARY_PATH_GLOBAL
      : ACCOUNTANT_READINESS_SUMMARY_PATH_VI,
    bytes: buildAccountantReadinessSummaryBytes(input, ctx, folderCounts, originalIncluded),
  };
}

/**
 * Pure domain assembly of the root readiness cover sheet, all 5 folder entries, root INDEX.csv,
 * and canonical MANIFEST.sha256.json.
 */
export function prepareTaxAuditDossierPlan(
  input: TaxAuditDossierBuildInput,
): PreparedTaxAuditDossierPlan {
  const ctx = resolveDossierBuildContext(input);
  const { entries: folder01, originalIncluded } = buildFolder01Entries(input, ctx);
  const folder02 = buildFolder02Entries(input, ctx);
  const folder03 = buildFolder03Entries(input, ctx);
  const folder04 = buildFolder04Entries(input, ctx);
  const folder05 = buildFolder05Entries(input, ctx);

  const folderCounts: TaxAuditDossierFolderCountsContract = {
    invoices: folder01.length,
    bankReconciliation: folder02.length,
    tbSupportingDocs: folder03.length,
    citExpenseEvidence: folder04.length,
    taxFilings: folder05.length,
  };

  const coverSheetEntry: PreparedDossierEntry = {
    path: ctx.isIntl
      ? ACCOUNTANT_READINESS_SUMMARY_PATH_GLOBAL
      : ACCOUNTANT_READINESS_SUMMARY_PATH_VI,
    folder: 'root',
    group: ctx.isIntl
      ? 'Accountant handover & audit readiness summary'
      : 'Tóm tắt sẵn sàng bàn giao kế toán & kiểm toán',
    period: input.period,
    data: buildAccountantReadinessSummaryBytes(input, ctx, folderCounts, originalIncluded),
    compression: 'deflate',
  };

  const contentEntries = [coverSheetEntry, ...folder01, ...folder02, ...folder03, ...folder04, ...folder05];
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
    .map((item) => {
      const deduped = dedupeTaxDossierPath(item.sanitized, usedLower, maxEntries);
      if (!deduped) {
        throw new Error(`Too many colliding entries in tax-audit dossier archive (limit ${maxEntries})`);
      }
      return {
        path: deduped,
        folder: item.folder,
        group: item.group,
        period: item.period,
        data: item.data,
        compression: item.compression,
      };
    })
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
    ctx.isIntl ? TAX_AUDIT_DOSSIER_INDEX_HEADER_GLOBAL : TAX_AUDIT_DOSSIER_INDEX_HEADER,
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
    group: ctx.isIntl
      ? 'Complete index of month-end supporting pack files'
      : 'Mục lục toàn bộ tệp hồ sơ kiểm tra thuế',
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
    ...(ctx.isIntl ? { regime: ctx.regime, bookCurrency: ctx.bookCurrency } : {}),
    status: TAX_AUDIT_DOSSIER_STATUS,
    humanSigningRequired: true,
    autoSigned: false,
    autoFiled: false,
    nonFilingBannerVi: ctx.isIntl
      ? TAX_AUDIT_DOSSIER_NON_FILING_BANNER_GLOBAL_EN
      : TAX_AUDIT_DOSSIER_NON_FILING_BANNER_VI,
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

  const scopeTag = input.scope === 'fiscal_year' ? `FY${input.period}` : input.period;
  const safeScopeTag = sanitizeTaxDossierSegment(scopeTag, 'period');

  return {
    fileName: ctx.isIntl
      ? `Ludy_SupportingPack_${safeScopeTag}.zip`
      : `Ludy_TaxAuditDossier_${safeScopeTag}.zip`,
    folderCounts,
    manifest,
    manifestSha256,
    zipEntries: [
      ...finalContent.map((e) => ({
        path: e.path,
        data: e.data,
        ...(e.compression !== undefined ? { compression: e.compression } : {}),
      })),
      { path: 'INDEX.csv', data: indexCsvBytes, compression: 'deflate' },
      { path: 'MANIFEST.sha256.json', data: manifestBytes, compression: 'deflate' },
    ],
  };
}
