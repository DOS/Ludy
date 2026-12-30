// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic Tier 1 & Tier 1.5 document intake classifier (Wave 66a, issue #7989, Refs #7895).
// Zero DB access, zero network calls, zero XML/HTML parsing (T12 compliant): operates solely on
// structured metadata and sandbox-extracted JSON previews.
import { foldVietnamese } from './portal-status.ts';

export type IntakeTargetKind =
  | 'purchase_invoice'
  | 'sale_invoice'
  | 'bank_statement'
  | 'cash_voucher'
  | 'portal_list'
  | 'supporting_doc'
  | 'unknown';

export type IntakeRuleTargetKind = Exclude<IntakeTargetKind, 'unknown'>;
export type IntakeConfidenceTier = 'high' | 'medium' | 'low';
export type IntakeClassifierTier = 'tier1_deterministic' | 'tier1_5_memory' | 'tier2_ai' | 'manual';
export type IntakeRuleMatchKind = 'tax_code' | 'filename_keyword' | 'header_keyword';
export type IntakeDirection = 'purchase' | 'sale' | null;

export interface IntakeRuleRow {
  id: string;
  matchKind: IntakeRuleMatchKind;
  matchText: string;
  targetKind: IntakeRuleTargetKind;
  direction: IntakeDirection;
}

export interface IntakeExtractedPreview {
  kind?: 'einvoice_xml' | 'portal_list' | 'bank_statement' | 'invoice_pdf' | 'other' | undefined;
  series?: string | undefined;
  number?: string | undefined;
  issueDate?: string | undefined;
  currency?: string | undefined;
  taxAuthorityCode?: string | undefined;
  sellerName?: string | undefined;
  sellerTaxCode?: string | undefined;
  buyerName?: string | undefined;
  buyerTaxCode?: string | undefined;
  subtotal?: string | undefined;
  vatAmount?: string | undefined;
  total?: string | undefined;
  signatureVerified?: boolean | undefined;
  bankTemplate?: string | undefined;
  portalDirection?: 'purchase' | 'sale' | undefined;
  lookupHintsCount?: number | undefined;
  accountingPeriod?: string | undefined;
  detectedPeriods?: readonly string[] | undefined;
  mismatchedPeriods?: readonly string[] | undefined;
}

export interface IntakeClassifyInput {
  filename: string;
  contentType: string;
  extractedHeaders?: readonly string[] | undefined;
  extractedSnippet?: string | undefined;
  extractedTaxCodes?: readonly string[] | undefined;
  extractedPreview?: IntakeExtractedPreview | null | undefined;
  ownTaxCodes?: readonly string[] | undefined;
  accountingPeriod?: string | undefined;
  lockedThrough?: string | null | undefined;
}

export interface IntakeClassificationOutcome {
  targetKind: IntakeTargetKind;
  direction: IntakeDirection;
  confidenceTier: IntakeConfidenceTier;
  classifierTier: IntakeClassifierTier;
  reason: string;
  matchedRuleId: string | null;
  warnings: string[];
}

export const INTAKE_UNRESOLVED_REASON_VI = 'Cần chọn loại chứng từ thủ công';

export const PERIOD_MISMATCH_WARNING = 'period_mismatch';
export const PERIOD_MISMATCH_LOCKED_WARNING = 'period_mismatch_locked';
export const PERIOD_MISMATCH_AMBIGUOUS_WARNING = 'period_mismatch_ambiguous';
export const PERIOD_MISMATCH_PROTECTED_WARNING = 'period_mismatch_protected';
export const PERIOD_MISMATCH_WARNINGS = [
  PERIOD_MISMATCH_WARNING,
  PERIOD_MISMATCH_LOCKED_WARNING,
  PERIOD_MISMATCH_AMBIGUOUS_WARNING,
] as const;
export type PeriodMismatchWarning = (typeof PERIOD_MISMATCH_WARNINGS)[number];

const PERIOD_MISMATCH_WARNING_SET = new Set<string>(PERIOD_MISMATCH_WARNINGS);
const PERIOD_YM_RE = /^(20\d{2})-(0[1-9]|1[0-2])$/;
const ISO_DATE_PREFIX_RE = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T\s])/;
const VN_DATE_RE = /^(\d{2})\/(\d{2})\/(\d{4})$/;
const MAX_DETECTED_PERIODS = 24;

export interface IntakePeriodMismatchResult {
  accountingPeriod: string | undefined;
  detectedPeriods: string[];
  mismatchedPeriods: string[];
  lockedPeriods: string[];
  ambiguous: boolean;
  warnings: PeriodMismatchWarning[];
}

function isValidCalendarDay(year: number, month: number, day: number): boolean {
  if (year < 2000 || year > 2099 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day;
}

export function normalizePeriodYm(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  return PERIOD_YM_RE.test(trimmed) ? trimmed : null;
}

export function extractPeriodFromDate(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  const iso = ISO_DATE_PREFIX_RE.exec(trimmed);
  if (iso) {
    const year = Number.parseInt(iso[1]!, 10);
    const month = Number.parseInt(iso[2]!, 10);
    const day = Number.parseInt(iso[3]!, 10);
    if (!isValidCalendarDay(year, month, day)) return null;
    return `${iso[1]}-${iso[2]}`;
  }
  const vn = VN_DATE_RE.exec(trimmed);
  if (vn) {
    const day = Number.parseInt(vn[1]!, 10);
    const month = Number.parseInt(vn[2]!, 10);
    const year = Number.parseInt(vn[3]!, 10);
    if (!isValidCalendarDay(year, month, day)) return null;
    return `${vn[3]}-${vn[2]}`;
  }
  return normalizePeriodYm(trimmed);
}

export function extractValidPeriodsFromText(text: string | null | undefined): string[] {
  if (!text) return [];
  const found = new Set<string>();
  const ymMatches = text.matchAll(/(?<=^|[^0-9])(20\d{2})-(0[1-9]|1[0-2])(?:-(\d{2}))?(?=$|[^0-9])/g);
  for (const m of ymMatches) {
    const year = Number.parseInt(m[1]!, 10);
    const month = Number.parseInt(m[2]!, 10);
    if (m[3] !== undefined) {
      const day = Number.parseInt(m[3], 10);
      if (!isValidCalendarDay(year, month, day)) continue;
    }
    const p = normalizePeriodYm(`${m[1]}-${m[2]}`);
    if (p) found.add(p);
    if (found.size >= MAX_DETECTED_PERIODS) break;
  }
  if (found.size < MAX_DETECTED_PERIODS) {
    const vnMatches = text.matchAll(/(?<=^|[^0-9])(0[1-9]|[12]\d|3[01])\/(0[1-9]|1[0-2])\/(20\d{2})(?=$|[^0-9])/g);
    for (const m of vnMatches) {
      const p = extractPeriodFromDate(`${m[1]}/${m[2]}/${m[3]}`);
      if (p) found.add(p);
      if (found.size >= MAX_DETECTED_PERIODS) break;
    }
  }
  return Array.from(found).sort();
}

export function isPeriodLockedByThrough(periodYm: string, lockedThrough: string | null | undefined): boolean {
  const normalized = normalizePeriodYm(periodYm);
  if (!normalized || !lockedThrough) return false;
  const throughPeriod = extractPeriodFromDate(lockedThrough);
  if (!throughPeriod) return false;
  return normalized <= throughPeriod;
}

export function hasPeriodMismatchWarning(warnings: readonly string[]): boolean {
  return warnings.some((w) => PERIOD_MISMATCH_WARNING_SET.has(w));
}

export function clearPeriodMismatchWarnings(warnings: readonly string[]): string[] {
  return warnings.filter((w) => !PERIOD_MISMATCH_WARNING_SET.has(w));
}

export function detectIntakePeriodMismatch(params: {
  accountingPeriod?: string | null | undefined;
  extractedPreview?: IntakeExtractedPreview | null | undefined;
  filename?: string | undefined;
  extractedSnippet?: string | undefined;
  lockedThrough?: string | null | undefined;
}): IntakePeriodMismatchResult {
  const preview = params.extractedPreview ?? null;
  const accountingPeriod =
    normalizePeriodYm(params.accountingPeriod) ?? normalizePeriodYm(preview?.accountingPeriod) ?? undefined;

  // Prefer structured dates/periods over free text so a filename naming the upload month does not
  // falsely mark a single-date invoice as ambiguous.
  const structuredSet = new Set<string>();
  for (const rawPeriod of preview?.detectedPeriods ?? []) {
    const normalized = normalizePeriodYm(rawPeriod);
    if (normalized) structuredSet.add(normalized);
  }
  const issuePeriod = extractPeriodFromDate(preview?.issueDate);
  if (issuePeriod) structuredSet.add(issuePeriod);

  const detectedSet = new Set<string>(structuredSet);
  if (detectedSet.size === 0) {
    for (const p of extractValidPeriodsFromText(params.filename)) detectedSet.add(p);
    for (const p of extractValidPeriodsFromText(params.extractedSnippet)) detectedSet.add(p);
  }
  const detectedPeriods = Array.from(detectedSet).sort().slice(0, MAX_DETECTED_PERIODS);

  if (!accountingPeriod) {
    return {
      accountingPeriod: undefined,
      detectedPeriods,
      mismatchedPeriods: [],
      lockedPeriods: [],
      ambiguous: false,
      warnings: [],
    };
  }

  const mismatchedPeriods = detectedPeriods.filter((p) => p !== accountingPeriod);
  if (mismatchedPeriods.length === 0) {
    return {
      accountingPeriod,
      detectedPeriods,
      mismatchedPeriods: [],
      lockedPeriods: [],
      ambiguous: false,
      warnings: [],
    };
  }

  const ambiguous = detectedPeriods.length > 1;
  const candidatePeriods = [accountingPeriod, ...mismatchedPeriods];
  const lockedPeriods = candidatePeriods.filter((p) => isPeriodLockedByThrough(p, params.lockedThrough));
  const warnings: PeriodMismatchWarning[] = [];
  if (lockedPeriods.length > 0) {
    warnings.push(PERIOD_MISMATCH_LOCKED_WARNING);
  }
  if (ambiguous) {
    warnings.push(PERIOD_MISMATCH_AMBIGUOUS_WARNING);
  } else if (lockedPeriods.length === 0) {
    warnings.push(PERIOD_MISMATCH_WARNING);
  }

  return {
    accountingPeriod,
    detectedPeriods,
    mismatchedPeriods,
    lockedPeriods,
    ambiguous,
    warnings,
  };
}

export function applyPeriodMoveToPreview(
  preview: IntakeExtractedPreview | null | undefined,
  targetPeriod: string,
): IntakeExtractedPreview {
  const base: IntakeExtractedPreview = preview ? { ...preview } : {};
  const existingDetected =
    base.detectedPeriods && base.detectedPeriods.length > 0 ? [...base.detectedPeriods] : undefined;
  return {
    ...base,
    accountingPeriod: targetPeriod,
    ...(existingDetected ? { detectedPeriods: existingDetected } : {}),
    mismatchedPeriods: [],
  };
}

export type IntakeMoveBlockReason = 'posted' | 'protected' | 'ambiguous';

export function getIntakeItemMoveBlockReason(item: {
  status: string;
  routedEntityId?: string | null | undefined;
  warnings: readonly string[];
  extractedPreview?: IntakeExtractedPreview | null | undefined;
}): IntakeMoveBlockReason | null {
  if (item.status === 'approved' || item.status === 'routed' || item.routedEntityId != null) {
    return 'posted';
  }
  if (
    item.status === 'rejected' ||
    item.status === 'failed' ||
    item.warnings.includes(PERIOD_MISMATCH_PROTECTED_WARNING)
  ) {
    return 'protected';
  }
  if (
    item.warnings.includes(PERIOD_MISMATCH_AMBIGUOUS_WARNING) ||
    (item.extractedPreview?.detectedPeriods?.length ?? 0) > 1
  ) {
    return 'ambiguous';
  }
  return null;
}

function appendUniqueWarnings(base: string[], extra: readonly string[]): string[] {
  if (extra.length === 0) return base;
  const out = [...base];
  for (const w of extra) {
    if (!out.includes(w)) out.push(w);
  }
  return out;
}

// Only direct document uploads are allowed in universal intake (excludes eSign artifacts, HR contracts,
// meeting media, social media, portal imports, invoice-correction agreements, and inbound emails; #8276).
export const INTAKE_ALLOWED_FILE_SOURCES = ['upload'] as const;
export type IntakeAllowedFileSource = (typeof INTAKE_ALLOWED_FILE_SOURCES)[number];

const INTAKE_SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const INTAKE_CONTROL_OR_FORMAT_RE = /[\p{Cc}\p{Cf}]/u;

export function isAllowedIntakeFileSource(source: string): source is IntakeAllowedFileSource {
  return (INTAKE_ALLOWED_FILE_SOURCES as readonly string[]).includes(source);
}

export function isValidIntakeSha256(hash: string): boolean {
  return INTAKE_SHA256_HEX_RE.test(hash);
}

export function isValidIntakeTargetDirection(
  targetKind: IntakeRuleTargetKind,
  direction: IntakeDirection,
): boolean {
  switch (targetKind) {
    case 'purchase_invoice':
      return direction === 'purchase';
    case 'sale_invoice':
      return direction === 'sale';
    case 'portal_list':
      return direction === null || direction === 'purchase' || direction === 'sale';
    case 'bank_statement':
    case 'cash_voucher':
    case 'supporting_doc':
      return direction === null;
  }
}

export function isValidIntakeAiReason(reason: string): boolean {
  const trimmed = reason.trim();
  return trimmed.length >= 1 && trimmed.length <= 300 && !INTAKE_CONTROL_OR_FORMAT_RE.test(reason);
}

export function canManageIntakeRules(role: string | null | undefined): boolean {
  return role === 'owner' || role === 'admin';
}

const PORTAL_LIST_MARKERS = [
  'danh sach hoa don',
  'bang ke hoa don',
  'ky hieu mau so',
  'ma co quan thue',
  'hoadondientu',
  'cqt',
];

const BANK_STATEMENT_MARKERS = [
  'sao ke',
  'so du',
  'ngay giao dich',
  'ghi no',
  'ghi co',
  'so tai khoan',
  'transaction date',
  'running balance',
  'debit',
  'credit',
];

const PDF_INVOICE_MARKERS = [
  'hoa don gia tri gia tang',
  'hoa don ban hang',
  'ky hieu',
  'so hoa don',
  'ma so thue',
];

export function normalizeIntakeMatchText(raw: string): string {
  return foldVietnamese(raw)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .slice(0, 200);
}

export function normalizeIntakeTaxCode(raw: string): string {
  return raw.replace(/[^0-9-]/g, '').trim().slice(0, 32);
}

function hasOwnTaxCode(taxCode: string | undefined, ownTaxCodes: readonly string[]): boolean {
  if (!taxCode) return false;
  const normalized = normalizeIntakeTaxCode(taxCode);
  if (!normalized) return false;
  return ownTaxCodes.some((own) => normalizeIntakeTaxCode(own) === normalized);
}

export function classifyIntakeTier1(input: IntakeClassifyInput): IntakeClassificationOutcome | null {
  const mismatch =
    input.accountingPeriod || input.extractedPreview?.accountingPeriod
      ? detectIntakePeriodMismatch({
          accountingPeriod: input.accountingPeriod,
          extractedPreview: input.extractedPreview,
          filename: input.filename,
          extractedSnippet: input.extractedSnippet,
          lockedThrough: input.lockedThrough,
        })
      : null;
  const withMismatch = (outcome: IntakeClassificationOutcome): IntakeClassificationOutcome =>
    mismatch && mismatch.warnings.length > 0
      ? { ...outcome, warnings: appendUniqueWarnings(outcome.warnings, mismatch.warnings) }
      : outcome;

  const filenameNorm = normalizeIntakeMatchText(input.filename);
  const lowerName = input.filename.toLowerCase();
  const lowerType = input.contentType.toLowerCase();
  const headersNorm = (input.extractedHeaders ?? []).map(normalizeIntakeMatchText).join(' ');
  const snippetNorm = input.extractedSnippet ? normalizeIntakeMatchText(input.extractedSnippet) : '';
  const combinedText = `${filenameNorm} ${headersNorm} ${snippetNorm}`.trim();
  const ownTaxCodes = input.ownTaxCodes ?? [];
  const preview = input.extractedPreview ?? null;

  // 1. ND123 e-invoice XML (structured preview from crove-extract or XML file metadata)
  const isXmlMime = lowerType === 'application/xml' || lowerType === 'text/xml' || lowerType.endsWith('+xml');
  if (preview?.kind === 'einvoice_xml' || lowerName.endsWith('.xml') || isXmlMime) {
    const isSale = hasOwnTaxCode(preview?.sellerTaxCode, ownTaxCodes);
    const warnings: string[] = [];
    if (preview?.signatureVerified === false) {
      warnings.push('invalid_xml_signature');
    }
    if (preview?.kind === 'einvoice_xml') {
      return withMismatch({
        targetKind: isSale ? 'sale_invoice' : 'purchase_invoice',
        direction: isSale ? 'sale' : 'purchase',
        confidenceTier: 'high',
        classifierTier: 'tier1_deterministic',
        reason: isSale ? 'Hóa đơn điện tử ND123 (bán ra)' : 'Hóa đơn điện tử ND123 (mua vào)',
        matchedRuleId: null,
        warnings,
      });
    }
    return withMismatch({
      targetKind: 'purchase_invoice',
      direction: 'purchase',
      confidenceTier: 'medium',
      classifierTier: 'tier1_deterministic',
      reason: 'Tệp XML hóa đơn điện tử (chưa đối chiếu mã số thuế)',
      matchedRuleId: null,
      warnings,
    });
  }

  // 2. GDT portal Excel export
  const isSpreadsheet =
    lowerName.endsWith('.xlsx') ||
    lowerName.endsWith('.xls') ||
    lowerName.endsWith('.csv') ||
    lowerType.includes('spreadsheet') ||
    lowerType.includes('excel') ||
    lowerType.includes('csv');

  if (preview?.kind === 'portal_list' || (isSpreadsheet && PORTAL_LIST_MARKERS.some((m) => combinedText.includes(m)))) {
    const isSale = preview?.portalDirection === 'sale' || combinedText.includes('ban ra');
    const isPurchase = preview?.portalDirection === 'purchase' || combinedText.includes('mua vao');
    if (isSale && !isPurchase) {
      return withMismatch({
        targetKind: 'portal_list',
        direction: 'sale',
        confidenceTier: 'high',
        classifierTier: 'tier1_deterministic',
        reason: 'Bảng kê hóa đơn bán ra từ Cổng CQT',
        matchedRuleId: null,
        warnings: [],
      });
    }
    if (isPurchase && !isSale) {
      return withMismatch({
        targetKind: 'portal_list',
        direction: 'purchase',
        confidenceTier: 'high',
        classifierTier: 'tier1_deterministic',
        reason: 'Bảng kê hóa đơn mua vào từ Cổng CQT',
        matchedRuleId: null,
        warnings: [],
      });
    }
    return withMismatch({
      targetKind: 'portal_list',
      direction: null,
      confidenceTier: 'medium',
      classifierTier: 'tier1_deterministic',
      reason: 'Bảng kê hóa đơn từ Cổng CQT (chưa rõ chiều mua vào hay bán ra)',
      matchedRuleId: null,
      warnings: [],
    });
  }

  // 3. Bank statement CSV/XLSX
  if (preview?.kind === 'bank_statement' || (isSpreadsheet && BANK_STATEMENT_MARKERS.filter((m) => combinedText.includes(m)).length >= 2)) {
    return withMismatch({
      targetKind: 'bank_statement',
      direction: null,
      confidenceTier: 'high',
      classifierTier: 'tier1_deterministic',
      reason: preview?.bankTemplate ? `Sao kê ngân hàng (${preview.bankTemplate})` : 'Sao kê ngân hàng CSV/Excel',
      matchedRuleId: null,
      warnings: [],
    });
  }

  // 4. PDF invoice with lookup hints or Vietnamese e-invoice markers
  const isPdf = lowerName.endsWith('.pdf') || lowerType === 'application/pdf';
  if (preview?.kind === 'invoice_pdf' || isPdf) {
    const markerHits = PDF_INVOICE_MARKERS.filter((m) => combinedText.includes(m)).length;
    const hasLookup = (preview?.lookupHintsCount ?? 0) > 0;
    if (preview?.kind === 'invoice_pdf' || hasLookup || markerHits >= 2) {
      const isSale = hasOwnTaxCode(preview?.sellerTaxCode, ownTaxCodes);
      const hasTax = Boolean(preview?.sellerTaxCode || (input.extractedTaxCodes && input.extractedTaxCodes.length > 0));
      return withMismatch({
        targetKind: isSale ? 'sale_invoice' : 'purchase_invoice',
        direction: isSale ? 'sale' : 'purchase',
        confidenceTier: hasLookup || hasTax ? 'high' : 'medium',
        classifierTier: 'tier1_deterministic',
        reason: hasLookup ? 'Hóa đơn PDF có mã tra cứu hóa đơn điện tử' : 'Hóa đơn PDF nhận diện theo mẫu hóa đơn GTGT',
        matchedRuleId: null,
        warnings: [],
      });
    }
  }

  return null;
}

export function classifyIntakeTier1_5(
  input: IntakeClassifyInput,
  rules: readonly IntakeRuleRow[],
): IntakeClassificationOutcome | null {
  if (rules.length === 0) return null;
  const taxCodes = new Set<string>();
  for (const tc of input.extractedTaxCodes ?? []) {
    const n = normalizeIntakeTaxCode(tc);
    if (n) taxCodes.add(n);
  }
  if (input.extractedPreview?.sellerTaxCode) {
    const n = normalizeIntakeTaxCode(input.extractedPreview.sellerTaxCode);
    if (n) taxCodes.add(n);
  }

  // Priority 1: tax_code (exact normalized match -> high confidence)
  for (const rule of rules) {
    if (rule.matchKind !== 'tax_code') continue;
    const key = normalizeIntakeTaxCode(rule.matchText);
    if (key && taxCodes.has(key)) {
      return {
        targetKind: rule.targetKind,
        direction: rule.direction,
        confidenceTier: 'high',
        classifierTier: 'tier1_5_memory',
        reason: 'Khớp quy tắc tổ chức theo mã số thuế',
        matchedRuleId: rule.id,
        warnings: [],
      };
    }
  }

  // Priority 2: header_keyword (plain substring match on normalized headers/snippet -> high confidence)
  const headerPool = normalizeIntakeMatchText(
    [...(input.extractedHeaders ?? []), input.extractedSnippet ?? ''].join(' '),
  );
  if (headerPool) {
    for (const rule of rules) {
      if (rule.matchKind !== 'header_keyword') continue;
      const key = normalizeIntakeMatchText(rule.matchText);
      if (key && headerPool.includes(key)) {
        return {
          targetKind: rule.targetKind,
          direction: rule.direction,
          confidenceTier: 'high',
          classifierTier: 'tier1_5_memory',
          reason: 'Khớp quy tắc tổ chức theo tiêu đề chứng từ',
          matchedRuleId: rule.id,
          warnings: [],
        };
      }
    }
  }

  // Priority 3: filename_keyword (plain substring match on normalized filename -> medium confidence)
  const filenameNorm = normalizeIntakeMatchText(input.filename);
  if (filenameNorm) {
    for (const rule of rules) {
      if (rule.matchKind !== 'filename_keyword') continue;
      const key = normalizeIntakeMatchText(rule.matchText);
      if (key && filenameNorm.includes(key)) {
        return {
          targetKind: rule.targetKind,
          direction: rule.direction,
          confidenceTier: 'medium',
          classifierTier: 'tier1_5_memory',
          reason: 'Khớp quy tắc tổ chức theo từ khóa tên tệp',
          matchedRuleId: rule.id,
          warnings: [],
        };
      }
    }
  }

  return null;
}

export function isCleanHighConfidenceItem(item: {
  status: string;
  targetKind: IntakeTargetKind;
  confidenceTier: IntakeConfidenceTier;
  warnings: readonly string[];
}): boolean {
  return (
    item.status === 'classified' &&
    item.confidenceTier === 'high' &&
    item.targetKind !== 'unknown' &&
    item.warnings.length === 0
  );
}

export function routedCommandForTargetKind(targetKind: IntakeRuleTargetKind): string {
  switch (targetKind) {
    case 'purchase_invoice':
    case 'sale_invoice':
      return 'finance.purchase.extract';
    case 'bank_statement':
      return 'finance.bank_statement.import';
    case 'portal_list':
      return 'finance.portal_list.import';
    case 'cash_voucher':
      return 'finance.cash_voucher.attach';
    case 'supporting_doc':
      return 'finance.supporting_doc.attach';
  }
}
