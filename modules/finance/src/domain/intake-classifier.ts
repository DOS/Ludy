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
}

export interface IntakeClassifyInput {
  filename: string;
  contentType: string;
  extractedHeaders?: readonly string[] | undefined;
  extractedSnippet?: string | undefined;
  extractedTaxCodes?: readonly string[] | undefined;
  extractedPreview?: IntakeExtractedPreview | null | undefined;
  ownTaxCodes?: readonly string[] | undefined;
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
      return {
        targetKind: isSale ? 'sale_invoice' : 'purchase_invoice',
        direction: isSale ? 'sale' : 'purchase',
        confidenceTier: 'high',
        classifierTier: 'tier1_deterministic',
        reason: isSale ? 'Hóa đơn điện tử ND123 (bán ra)' : 'Hóa đơn điện tử ND123 (mua vào)',
        matchedRuleId: null,
        warnings,
      };
    }
    return {
      targetKind: 'purchase_invoice',
      direction: 'purchase',
      confidenceTier: 'medium',
      classifierTier: 'tier1_deterministic',
      reason: 'Tệp XML hóa đơn điện tử (chưa đối chiếu mã số thuế)',
      matchedRuleId: null,
      warnings,
    };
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
      return {
        targetKind: 'portal_list',
        direction: 'sale',
        confidenceTier: 'high',
        classifierTier: 'tier1_deterministic',
        reason: 'Bảng kê hóa đơn bán ra từ Cổng CQT',
        matchedRuleId: null,
        warnings: [],
      };
    }
    if (isPurchase && !isSale) {
      return {
        targetKind: 'portal_list',
        direction: 'purchase',
        confidenceTier: 'high',
        classifierTier: 'tier1_deterministic',
        reason: 'Bảng kê hóa đơn mua vào từ Cổng CQT',
        matchedRuleId: null,
        warnings: [],
      };
    }
    return {
      targetKind: 'portal_list',
      direction: null,
      confidenceTier: 'medium',
      classifierTier: 'tier1_deterministic',
      reason: 'Bảng kê hóa đơn từ Cổng CQT (chưa rõ chiều mua vào hay bán ra)',
      matchedRuleId: null,
      warnings: [],
    };
  }

  // 3. Bank statement CSV/XLSX
  if (preview?.kind === 'bank_statement' || (isSpreadsheet && BANK_STATEMENT_MARKERS.filter((m) => combinedText.includes(m)).length >= 2)) {
    return {
      targetKind: 'bank_statement',
      direction: null,
      confidenceTier: 'high',
      classifierTier: 'tier1_deterministic',
      reason: preview?.bankTemplate ? `Sao kê ngân hàng (${preview.bankTemplate})` : 'Sao kê ngân hàng CSV/Excel',
      matchedRuleId: null,
      warnings: [],
    };
  }

  // 4. PDF invoice with lookup hints or Vietnamese e-invoice markers
  const isPdf = lowerName.endsWith('.pdf') || lowerType === 'application/pdf';
  if (preview?.kind === 'invoice_pdf' || isPdf) {
    const markerHits = PDF_INVOICE_MARKERS.filter((m) => combinedText.includes(m)).length;
    const hasLookup = (preview?.lookupHintsCount ?? 0) > 0;
    if (preview?.kind === 'invoice_pdf' || hasLookup || markerHits >= 2) {
      const isSale = hasOwnTaxCode(preview?.sellerTaxCode, ownTaxCodes);
      const hasTax = Boolean(preview?.sellerTaxCode || (input.extractedTaxCodes && input.extractedTaxCodes.length > 0));
      return {
        targetKind: isSale ? 'sale_invoice' : 'purchase_invoice',
        direction: isSale ? 'sale' : 'purchase',
        confidenceTier: hasLookup || hasTax ? 'high' : 'medium',
        classifierTier: 'tier1_deterministic',
        reason: hasLookup ? 'Hóa đơn PDF có mã tra cứu hóa đơn điện tử' : 'Hóa đơn PDF nhận diện theo mẫu hóa đơn GTGT',
        matchedRuleId: null,
        warnings: [],
      };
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
