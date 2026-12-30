// SPDX-License-Identifier: AGPL-3.0-only
// Read-only eTax email receipt & GNT match preview (Wave 39-4b, #13900):
// - Reuses deterministic gnt-receipt-parser.ts for GNT XML/PDF text extraction.
// - Safely classifies GDT eTax TB01 / TB01/AC / rejection notices with strict XXE rejection and
//   negative-notice priority (never misclassifies "khong chap nhan" / "tu choi" as accepted).
// - Strictly preserves #8257 upload-only tax_filing_receipt enforcement: never writes to DB, never
//   mutates or expands TAX_FILING_RECEIPT_ALLOWED_FILE_SOURCES, never ingests email attachments.
// - Zero stored GDT credentials or CAPTCHA handling (ADR-0036 O3).
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import {
  isCalendarDate,
  zEtaxReceiptMatchPreviewAsk,
  zId,
  type EtaxMatchCheckValue,
  type EtaxNoticeKind,
  type EtaxReceiptMatchPreviewAsk,
  type EtaxReceiptMatchPreviewOut,
  type EtaxReceiptMatchStatus,
} from '@ludy/kernel-contract';
import { defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { money } from '@ludy/l10n-vn';
import {
  normalizeGntTaxPeriod,
  parseGntDate,
  parseGntReceiptPdfText,
  parseGntReceiptXml,
  type GntReceiptParseResult,
} from './domain/gnt-receipt-parser.ts';
import {
  TAX_FILING_RECEIPT_ALLOWED_FILE_SOURCES,
  type TaxFilingReturnKind,
} from './domain/tax-filing-receipt.ts';
import { resolveLegalEntity } from './legal-entity.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const MAX_ETAX_PREVIEW_CHARS = 128_000;
const FORBIDDEN_DTD_RE = /<!\s*(?:DOCTYPE|ENTITY|ELEMENT|ATTLIST|NOTATION)\b/i;

function foldAscii(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/gi, 'd')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function decodeNumericXmlEntities(input: string): string {
  if (!input.includes('&')) return input;
  return input
    .replace(/&#x([0-9a-fA-F]{1,6});/g, (_m, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)
        ? String.fromCodePoint(code)
        : '';
    })
    .replace(/&#(\d{1,7});/g, (_m, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)
        ? String.fromCodePoint(code)
        : '';
    })
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

/**
 * Strips HTML/XML comments and tags in linear time (ReDoS-safe) for plain-text inspection.
 */
function stripMarkupLinear(input: string): string {
  let out = '';
  let i = 0;
  const len = input.length;
  while (i < len) {
    if (input.startsWith('<!--', i)) {
      const end = input.indexOf('-->', i + 4);
      i = end === -1 ? len : end + 3;
      out += ' ';
      continue;
    }
    if (input[i] === '<') {
      const close = input.indexOf('>', i + 1);
      if (close === -1) break;
      i = close + 1;
      out += ' ';
      continue;
    }
    out += input[i];
    i += 1;
  }
  return out;
}

function normalizeTaxCode(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/\s+/g, '');
  const match = /^(\d{10})(?:-?(\d{3}))?$/.exec(cleaned);
  if (!match?.[1]) return null;
  return match[2] ? `${match[1]}-${match[2]}` : match[1];
}

function canonicalTaxCode(raw: string | null | undefined): string | null {
  const norm = normalizeTaxCode(raw);
  return norm ? norm.replace(/-/g, '') : null;
}

function extractXmlTagSimple(xml: string, tagNames: readonly string[]): string | null {
  const withoutComments = xml.replace(/<!--[\s\S]*?-->/g, '');
  for (const tag of tagNames) {
    const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const cdataRe = new RegExp(
      `<(?:[A-Za-z0-9_]+:)?${escaped}(?:\\s[^>]*)?>\\s*<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>\\s*</(?:[A-Za-z0-9_]+:)?${escaped}>`,
      'i',
    );
    const cdataMatch = cdataRe.exec(withoutComments);
    if (cdataMatch?.[1]?.trim()) return cdataMatch[1].trim().slice(0, 500);

    const textRe = new RegExp(
      `<(?:[A-Za-z0-9_]+:)?${escaped}(?:\\s[^>]*)?>([^<]+)</(?:[A-Za-z0-9_]+:)?${escaped}>`,
      'i',
    );
    const textMatch = textRe.exec(withoutComments);
    if (textMatch?.[1]?.trim()) return decodeNumericXmlEntities(textMatch[1].trim()).slice(0, 500);
  }
  return null;
}

const ETAX_RETURN_KIND_ALIASES: ReadonlyArray<readonly [RegExp, TaxFilingReturnKind]> = [
  [/\b01\s*\/\s*gtgt\b|\b01[-_]gtgt\b/, 'vat_01_gtgt'],
  [/\b01\s*\/\s*cnkd\b|\b01[-_]cnkd\b/, 'vat_01_cnkd'],
  [/\b05\s*\/\s*kk[-_\s]*tncn\b|\b05[-_]kk\b/, 'pit_05_kk'],
  [/\b05\s*\/\s*qtt[-_\s]*tncn\b|\b05[-_]qtt\b/, 'pit_05_qtt'],
  [/\b03\s*\/\s*tndn\b|\b03[-_]tndn\b/, 'cit_03_tndn'],
  [/\b01\s*\/\s*ntnn\b|\b01[-_]ntnn\b/, 'fct_01_ntnn'],
  [/\bbctc\b|\bb01[a-z]?[-_\s]*dnn\b/, 'fs_annual'],
];

const RESERVED_NOTICE_TOKENS = new Set(['TB01', 'TB01/AC', 'TB-AC', 'TB_AC', 'AC', 'TB01/TB-TDT']);

function detectReturnKindFromText(folded: string): TaxFilingReturnKind | null {
  for (const [re, kind] of ETAX_RETURN_KIND_ALIASES) {
    if (re.test(folded)) return kind;
  }
  return null;
}

function normalizeNoticeNumber(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/[,;.)]+$/, '');
  if (!cleaned || RESERVED_NOTICE_TOKENS.has(cleaned.toUpperCase())) return null;
  if (/^[A-Za-z0-9./_-]{4,64}$/.test(cleaned) && /\d/.test(cleaned)) {
    return cleaned;
  }
  return null;
}

function isNegativeNoticeText(folded: string): boolean {
  return /(?:^|[^a-z0-9])(?:(?:khong|chua)[-_\s]+(?:duoc[-_\s]+)?chap[-_\s]+nhan|tu[-_\s]+choi|khong[-_\s]+tiep[-_\s]+nhan|khong[-_\s]+hop[-_\s]+le|kcn|rejected|not[-_\s]+accepted|refused|denied)(?=$|[^a-z0-9])/.test(
    folded,
  );
}

export interface EtaxNoticeClassification {
  noticeKind: EtaxNoticeKind;
  xxeBlocked: boolean;
  receiptNumber: string | null;
  paymentDate: string | null;
  taxpayerTaxCode: string | null;
  taxPeriod: string | null;
  returnKind: TaxFilingReturnKind | null;
  warnings: string[];
}

/**
 * Pure XXE-safe classifier for Vietnamese GDT eTax email/XML notices (TB01, TB01/AC, rejections).
 * Rejects DOCTYPE/ENTITY declarations fail-closed and checks negative notices before positive ones.
 */
export function parseEtaxNoticeTextOrXml(
  rawText: string,
  metadata?: { readonly filename?: string | undefined; readonly subject?: string | undefined; readonly format?: 'auto' | 'xml' | 'text' | undefined },
): EtaxNoticeClassification {
  const bounded = rawText.length > MAX_ETAX_PREVIEW_CHARS ? rawText.slice(0, MAX_ETAX_PREVIEW_CHARS) : rawText;
  const warnings: string[] = [];
  if (rawText.length > MAX_ETAX_PREVIEW_CHARS) {
    warnings.push(`Input truncated to ${MAX_ETAX_PREVIEW_CHARS} characters for preview safety.`);
  }

  const looksLikeXml =
    metadata?.format === 'xml' ||
    Boolean(metadata?.filename?.toLowerCase().endsWith('.xml')) ||
    /^\s*(?:<\?xml\b|<(?:[A-Za-z0-9_]+:)?(?:tbaothuedtu|hsotbao|tbao|giaynoptien|gnt|hsothuedtu)\b)/i.test(bounded);

  if ((looksLikeXml && FORBIDDEN_DTD_RE.test(bounded)) || /<!\s*ENTITY\b/i.test(bounded)) {
    return {
      noticeKind: 'unknown',
      xxeBlocked: true,
      receiptNumber: null,
      paymentDate: null,
      taxpayerTaxCode: null,
      taxPeriod: null,
      returnKind: null,
      warnings: [...warnings, 'XML DOCTYPE/ENTITY declaration blocked for XXE safety.'],
    };
  }

  const plainBody = stripMarkupLinear(decodeNumericXmlEntities(bounded));
  const combinedMeta = `${metadata?.filename ?? ''} ${metadata?.subject ?? ''}`;
  const folded = foldAscii(`${combinedMeta} ${plainBody}`);

  const xmlNoticeCode = looksLikeXml ? extractXmlTagSimple(bounded, ['maTBao', 'loaiTBao']) : null;
  const xmlNoticeDesc = looksLikeXml
    ? extractXmlTagSimple(bounded, ['tenTBao', 'moTaTBao', 'moTa', 'noiDung', 'trangThai', 'ketQua', 'lyDo'])
    : null;
  const foldedNoticeCode = xmlNoticeCode ? foldAscii(decodeNumericXmlEntities(xmlNoticeCode)) : '';
  const foldedNoticeDesc = xmlNoticeDesc ? foldAscii(decodeNumericXmlEntities(xmlNoticeDesc)) : '';

  const isEtaxNotice =
    /<(?:[A-Za-z0-9_]+:)?(?:tbaothuedtu|hsotbao|tbao)\b/i.test(bounded) ||
    /\btb01\s*\/\s*ac\b|\btb[-_]ac\b|\btb01\s*\/\s*tb-tdt\b|\btb01\b/.test(folded) ||
    folded.includes('thong bao tiep nhan ho so') ||
    folded.includes('thong bao chap nhan ho so') ||
    folded.includes('thong bao khong chap nhan') ||
    folded.includes('thong bao tu choi') ||
    folded.includes('chap nhan ho so khai thue') ||
    folded.includes('tiep nhan ho so khai thue') ||
    folded.includes('thuedientu.gdt.gov.vn');

  if (!isEtaxNotice) {
    return {
      noticeKind: 'unknown',
      xxeBlocked: false,
      receiptNumber: null,
      paymentDate: null,
      taxpayerTaxCode: null,
      taxPeriod: null,
      returnKind: null,
      warnings,
    };
  }

  // Negative notices MUST be checked before positive acceptance/receipt checks.
  let noticeKind: EtaxNoticeKind = 'unknown';
  if (
    isNegativeNoticeText(foldedNoticeCode) ||
    isNegativeNoticeText(foldedNoticeDesc) ||
    isNegativeNoticeText(folded)
  ) {
    noticeKind = 'rejected';
    warnings.push('GDT eTax notice indicates rejection or non-acceptance; do not mark return as accepted.');
  } else if (
    foldedNoticeCode.includes('tb01/ac') ||
    foldedNoticeCode === 'ac' ||
    foldedNoticeCode.includes('chap nhan') ||
    /\btb01\s*\/\s*ac\b|\btb[-_]ac\b/.test(folded) ||
    folded.includes('thong bao chap nhan') ||
    folded.includes('chap nhan ho so') ||
    folded.includes('da duoc chap nhan')
  ) {
    noticeKind = 'ac_accepted';
  } else if (
    foldedNoticeCode.includes('tb01') ||
    foldedNoticeCode.includes('tiep nhan') ||
    /\btb01\b/.test(folded) ||
    folded.includes('thong bao tiep nhan') ||
    folded.includes('tiep nhan ho so')
  ) {
    noticeKind = 'tb01_received';
  }

  const rawReceiptNo = looksLikeXml
    ? extractXmlTagSimple(bounded, ['soTBao', 'maGiaoDich', 'soThongBao', 'soChungTu'])
    : null;
  const textReceiptMatch =
    /(?:so\s*(?:thong\s*bao|tb|giao\s*dich)|ma\s*giao\s*dich)\s*[:#-]?\s*([A-Za-z0-9./_-]{4,64})/i.exec(
      `${metadata?.subject ?? ''}\n${plainBody}`,
    );
  const receiptNumber = normalizeNoticeNumber(rawReceiptNo ?? textReceiptMatch?.[1]);

  const rawDate = looksLikeXml ? extractXmlTagSimple(bounded, ['ngayTBao', 'ngayTiepNhan', 'ngayChapNhan', 'ngayGui']) : null;
  const textDateMatch =
    /(?:ngay\s*(?:thong\s*bao|tiep\s*nhan|chap\s*nhan|gui))\s*[:#-]?\s*([0-9]{1,4}[/.-][0-9]{1,2}[/.-][0-9]{2,4})/i.exec(
      plainBody,
    );
  const parsedDate = parseGntDate(rawDate ?? textDateMatch?.[1] ?? '');
  const paymentDate = parsedDate && isCalendarDate(parsedDate) ? parsedDate : null;

  const rawTaxCode = looksLikeXml ? extractXmlTagSimple(bounded, ['mst', 'maSoThue', 'mstNNT']) : null;
  const textTaxCodeMatch = /(?:ma\s*so\s*thue|\bmst\b)\s*[:#-]?\s*(\d{10}(?:-?\d{3})?)(?!\d)/i.exec(plainBody);
  const taxpayerTaxCode = normalizeTaxCode(rawTaxCode ?? textTaxCodeMatch?.[1]);

  const rawPeriod = looksLikeXml ? extractXmlTagSimple(bounded, ['kyKKhai', 'kyThue', 'kyTinhThue']) : null;
  const textPeriodMatch = /(?:ky\s*(?:ke\s*khai|tinh\s*thue|thue))\s*[:#-]?\s*([^\n|;]{2,40})/i.exec(plainBody);
  const taxPeriod = normalizeGntTaxPeriod(rawPeriod ?? textPeriodMatch?.[1] ?? '');

  const rawForm = looksLikeXml ? extractXmlTagSimple(bounded, ['tenTKhai', 'maTKhai']) : null;
  const returnKind = detectReturnKindFromText(foldAscii(`${rawForm ?? ''} ${combinedMeta} ${plainBody}`));

  return {
    noticeKind,
    xxeBlocked: false,
    receiptNumber,
    paymentDate,
    taxpayerTaxCode,
    taxPeriod,
    returnKind,
    warnings,
  };
}

export interface ExistingReceiptSummary {
  id: string;
  receiptNumber: string | null;
  period: string;
  returnKind: TaxFilingReturnKind;
}

export interface EvaluateEtaxReceiptMatchInput {
  legalEntityId: string;
  expectedTaxCode: string | null;
  expectedPeriod?: string | undefined;
  expectedReturnKind?: TaxFilingReturnKind | undefined;
  expectedAmount?: string | undefined;
  rawText: string;
  subject?: string | undefined;
  filename?: string | undefined;
  format?: 'auto' | 'xml' | 'text' | undefined;
  existingReceipts: readonly ExistingReceiptSummary[];
}

/**
 * Pure read-only matcher combining gnt-receipt-parser.ts and parseEtaxNoticeTextOrXml().
 * Uses decimal.js exclusively for amount comparison and never weakens #8257 upload-only rules.
 */
export function evaluateEtaxReceiptMatch(input: EvaluateEtaxReceiptMatchInput): EtaxReceiptMatchPreviewOut {
  const boundedText =
    input.rawText.length > MAX_ETAX_PREVIEW_CHARS ? input.rawText.slice(0, MAX_ETAX_PREVIEW_CHARS) : input.rawText;
  const combinedEmpty = boundedText.trim().length === 0 && !input.subject?.trim();

  if (combinedEmpty) {
    return {
      legalEntityId: input.legalEntityId,
      matchStatus: 'no_data',
      noticeKind: 'unknown',
      xxeBlocked: false,
      manualUploadRequired: true,
      allowedFileSources: [...TAX_FILING_RECEIPT_ALLOWED_FILE_SOURCES],
      checks: {
        taxCode: 'not_applicable',
        period: 'not_applicable',
        returnKind: 'not_applicable',
        amount: 'not_applicable',
        duplicate: 'not_applicable',
      },
      expectedTaxCode: input.expectedTaxCode,
      parsedTaxCode: null,
      expectedPeriod: input.expectedPeriod ?? null,
      parsedPeriod: null,
      expectedReturnKind: input.expectedReturnKind ?? null,
      parsedReturnKind: null,
      expectedAmount: input.expectedAmount ?? null,
      parsedAmount: null,
      amountDelta: null,
      receiptNumber: null,
      paymentDate: null,
      subcode: null,
      taxType: null,
      confidence: 'low',
      existingReceiptIds: [],
      warnings: ['No eTax notice or GNT receipt text supplied.'],
    };
  }

  const notice = parseEtaxNoticeTextOrXml(boundedText, {
    filename: input.filename,
    subject: input.subject,
    format: input.format,
  });

  if (notice.xxeBlocked) {
    return {
      legalEntityId: input.legalEntityId,
      matchStatus: 'unmatched',
      noticeKind: 'unknown',
      xxeBlocked: true,
      manualUploadRequired: true,
      allowedFileSources: [...TAX_FILING_RECEIPT_ALLOWED_FILE_SOURCES],
      checks: {
        taxCode: 'missing',
        period: 'missing',
        returnKind: 'missing',
        amount: 'missing',
        duplicate: 'not_applicable',
      },
      expectedTaxCode: input.expectedTaxCode,
      parsedTaxCode: null,
      expectedPeriod: input.expectedPeriod ?? null,
      parsedPeriod: null,
      expectedReturnKind: input.expectedReturnKind ?? null,
      parsedReturnKind: null,
      expectedAmount: input.expectedAmount ?? null,
      parsedAmount: null,
      amountDelta: null,
      receiptNumber: null,
      paymentDate: null,
      subcode: null,
      taxType: null,
      confidence: 'low',
      existingReceiptIds: [],
      warnings: notice.warnings,
    };
  }

  const tryXml =
    input.format === 'xml' ||
    (input.format !== 'text' &&
      (Boolean(input.filename?.toLowerCase().endsWith('.xml')) || boundedText.trimStart().startsWith('<')));

  let gnt: GntReceiptParseResult;
  if (tryXml) {
    gnt = parseGntReceiptXml(boundedText);
  } else {
    gnt = parseGntReceiptPdfText(boundedText);
  }

  const parsedTaxCode = gnt.taxpayerTaxCode ?? notice.taxpayerTaxCode;
  const parsedPeriod = gnt.taxPeriod ?? notice.taxPeriod;
  const parsedReturnKind = gnt.suggestedReturnKind ?? notice.returnKind;
  const parsedAmount = gnt.amount;
  const receiptNumber = gnt.receiptNumber ?? notice.receiptNumber;
  const paymentDate = gnt.paymentDate ?? notice.paymentDate;
  const noticeKind: EtaxNoticeKind =
    notice.noticeKind !== 'unknown'
      ? notice.noticeKind
      : gnt.recognized
        ? 'gnt_payment'
        : 'unknown';

  const warnings = [...notice.warnings, ...gnt.warnings].slice(0, 60);

  if (noticeKind === 'unknown' && !gnt.recognized) {
    return {
      legalEntityId: input.legalEntityId,
      matchStatus: 'no_data',
      noticeKind: 'unknown',
      xxeBlocked: false,
      manualUploadRequired: true,
      allowedFileSources: [...TAX_FILING_RECEIPT_ALLOWED_FILE_SOURCES],
      checks: {
        taxCode: 'missing',
        period: 'missing',
        returnKind: 'missing',
        amount: 'missing',
        duplicate: 'not_applicable',
      },
      expectedTaxCode: input.expectedTaxCode,
      parsedTaxCode,
      expectedPeriod: input.expectedPeriod ?? null,
      parsedPeriod,
      expectedReturnKind: input.expectedReturnKind ?? null,
      parsedReturnKind,
      expectedAmount: input.expectedAmount ?? null,
      parsedAmount,
      amountDelta: null,
      receiptNumber,
      paymentDate,
      subcode: gnt.subcode,
      taxType: gnt.taxType,
      confidence: 'low',
      existingReceiptIds: [],
      warnings: warnings.length > 0 ? warnings : ['Could not recognize GDT eTax notice or GNT payment receipt.'],
    };
  }

  // Tax code check
  let taxCodeCheck: EtaxMatchCheckValue = 'not_applicable';
  const expectedMstCanon = canonicalTaxCode(input.expectedTaxCode);
  const parsedMstCanon = canonicalTaxCode(parsedTaxCode);
  if (expectedMstCanon) {
    if (!parsedMstCanon) taxCodeCheck = 'missing';
    else taxCodeCheck = expectedMstCanon === parsedMstCanon ? 'match' : 'mismatch';
  }

  // Period check
  let periodCheck: EtaxMatchCheckValue = 'not_applicable';
  if (input.expectedPeriod) {
    if (!parsedPeriod) periodCheck = 'missing';
    else periodCheck = input.expectedPeriod === parsedPeriod ? 'match' : 'mismatch';
  }

  // Return kind check
  let returnKindCheck: EtaxMatchCheckValue = 'not_applicable';
  if (input.expectedReturnKind) {
    if (!parsedReturnKind) returnKindCheck = 'missing';
    else returnKindCheck = input.expectedReturnKind === parsedReturnKind ? 'match' : 'mismatch';
  }

  // Amount check via strict decimal.js (never JS floats)
  let amountCheck: EtaxMatchCheckValue = 'not_applicable';
  let amountDelta: string | null = null;
  if (input.expectedAmount !== undefined) {
    if (!parsedAmount) {
      amountCheck = 'missing';
    } else {
      const diff = money(parsedAmount).minus(money(input.expectedAmount));
      amountDelta = diff.isZero() ? '0' : diff.toFixed();
      amountCheck = diff.isZero() ? 'match' : 'mismatch';
    }
  }

  // Duplicate check against already-archived receipts in this org + legal entity
  const duplicateMatches = receiptNumber
    ? input.existingReceipts.filter(
        (r) => r.receiptNumber !== null && r.receiptNumber.trim().toLowerCase() === receiptNumber.trim().toLowerCase(),
      )
    : [];
  const duplicateCheck: 'none' | 'duplicate' | 'not_applicable' = receiptNumber
    ? duplicateMatches.length > 0
      ? 'duplicate'
      : 'none'
    : 'not_applicable';

  // Determine overall match status
  let matchStatus: EtaxReceiptMatchStatus;
  if (noticeKind === 'rejected') {
    matchStatus = 'rejected_notice';
  } else if (duplicateCheck === 'duplicate') {
    matchStatus = 'duplicate';
    warnings.push('Receipt number already exists in archived tax filing receipts for this legal entity.');
  } else {
    const activeChecks: EtaxMatchCheckValue[] = [taxCodeCheck, periodCheck, returnKindCheck, amountCheck].filter(
      (c) => c !== 'not_applicable',
    );
    const hasMismatch = activeChecks.includes('mismatch');
    const hasMatch = activeChecks.includes('match');
    const allMatch = activeChecks.length > 0 && activeChecks.every((c) => c === 'match');

    if (hasMismatch) {
      matchStatus = hasMatch ? 'partial_match' : 'unmatched';
    } else if (allMatch) {
      matchStatus = 'matched';
    } else if (hasMatch) {
      matchStatus = 'partial_match';
    } else {
      matchStatus = 'unmatched';
    }
  }

  if (taxCodeCheck === 'mismatch') warnings.push('Parsed taxpayer tax code (MST) does not match this legal entity.');
  if (periodCheck === 'mismatch') warnings.push('Parsed tax period does not match the expected filing period.');
  if (returnKindCheck === 'mismatch') warnings.push('Parsed return kind/subcode does not match the expected return.');
  if (amountCheck === 'mismatch') warnings.push(`Parsed amount differs from expected amount by ${amountDelta ?? ''}.`);

  const confidence: 'high' | 'medium' | 'low' =
    gnt.recognized
      ? gnt.confidence
      : receiptNumber && paymentDate && parsedTaxCode
        ? 'high'
        : receiptNumber || paymentDate || parsedPeriod
          ? 'medium'
          : 'low';

  return {
    legalEntityId: input.legalEntityId,
    matchStatus,
    noticeKind,
    xxeBlocked: false,
    manualUploadRequired: true,
    allowedFileSources: [...TAX_FILING_RECEIPT_ALLOWED_FILE_SOURCES],
    checks: {
      taxCode: taxCodeCheck,
      period: periodCheck,
      returnKind: returnKindCheck,
      amount: amountCheck,
      duplicate: duplicateCheck,
    },
    expectedTaxCode: input.expectedTaxCode,
    parsedTaxCode,
    expectedPeriod: input.expectedPeriod ?? null,
    parsedPeriod,
    expectedReturnKind: input.expectedReturnKind ?? null,
    parsedReturnKind,
    expectedAmount: input.expectedAmount ?? null,
    parsedAmount,
    amountDelta,
    receiptNumber,
    paymentDate,
    subcode: gnt.subcode,
    taxType: gnt.taxType,
    confidence,
    existingReceiptIds: duplicateMatches.map((r) => r.id),
    warnings: warnings.slice(0, 60),
  };
}

/**
 * Read-only query: previews matching an eTax email notice or GNT receipt payload against
 * the caller's legal entity and existing upload-only tax_filing_receipt archive.
 * Never persists data and never weakens #8257 TAX_FILING_RECEIPT_ALLOWED_FILE_SOURCES.
 */
export const taxFilingReceiptMatchPreview = defineQuery<EtaxReceiptMatchPreviewAsk, EtaxReceiptMatchPreviewOut>({
  name: 'finance.tax_filing_receipt.match_preview',
  input: zEtaxReceiptMatchPreviewAsk,
  access: ALL,
  handler: async (ctx: QueryContext, input: EtaxReceiptMatchPreviewAsk): Promise<EtaxReceiptMatchPreviewOut> => {
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);

    const entityRow = await ctx.trx
      .selectFrom('ludy_kernel.legal_entity')
      .select(['tax_code'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', legalEntityId)
      .executeTakeFirstOrThrow();

    let expectedTaxCode: string | null = entityRow.tax_code ?? null;
    if (!expectedTaxCode) {
      const tenantRow = await ctx.trx
        .selectFrom('ludy_kernel.tenant')
        .select(['tax_code'])
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirst();
      expectedTaxCode = tenantRow?.tax_code ?? null;
    }

    const existingRows = await ctx.trx
      .selectFrom('ludy_finance.tax_filing_receipt as r')
      .innerJoin('ludy_kernel.file as f', (join) =>
        join.onRef('f.org_id', '=', 'r.org_id').onRef('f.id', '=', 'r.file_id'),
      )
      .select(['r.id', 'r.receipt_number', 'r.period', 'r.return_kind'])
      .where('r.org_id', '=', ctx.orgId)
      .where('r.legal_entity_id', '=', legalEntityId)
      .where('f.source', 'in', [...TAX_FILING_RECEIPT_ALLOWED_FILE_SOURCES])
      .where('f.original_deleted_at', 'is', null)
      .orderBy('r.created_at', 'desc')
      .limit(100)
      .execute();

    return evaluateEtaxReceiptMatch({
      legalEntityId,
      expectedTaxCode,
      expectedPeriod: input.expectedPeriod,
      expectedReturnKind: input.expectedReturnKind,
      expectedAmount: input.expectedAmount,
      rawText: input.rawText,
      subject: input.subject,
      filename: input.filename,
      format: input.format,
      existingReceipts: existingRows.map((r) => ({
        id: r.id,
        receiptNumber: r.receipt_number,
        period: r.period,
        returnKind: r.return_kind,
      })),
    });
  },
});

export interface EntityTaxpayerInfo {
  legalEntityId: string;
  kind: 'company' | 'household';
  name: string;
  taxCode: string | null;
  address: string | null;
}

/**
 * Read-only query returning taxpayer metadata scoped to the caller's authorized legal entity
 * for drafting 03/TNDN HTKK XML.
 */
export const financeTaxEntityTaxpayer = defineQuery({
  name: 'finance.tax.entity_taxpayer',
  input: z.object({ legalEntityId: zId.optional() }),
  access: ALL,
  handler: async (ctx: QueryContext, input: { legalEntityId?: string | undefined }): Promise<EntityTaxpayerInfo> => {
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const entity = await ctx.trx
      .selectFrom('ludy_kernel.legal_entity')
      .select(['name', 'tax_code', 'kind'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', legalEntityId)
      .executeTakeFirstOrThrow();
    const tenant = await ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select(['tax_code', 'address'])
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst();

    return {
      legalEntityId,
      kind: entity.kind,
      name: entity.name,
      taxCode: entity.tax_code ?? tenant?.tax_code ?? null,
      address: tenant?.address ?? null,
    };
  },
});

export const taxFilingReceiptMatchQueries = [taxFilingReceiptMatchPreview, financeTaxEntityTaxpayer] as const;
