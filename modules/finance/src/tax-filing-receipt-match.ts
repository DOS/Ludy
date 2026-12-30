// SPDX-License-Identifier: AGPL-3.0-only
// Read-only eTax email receipt & GNT match preview (Wave 39-4b, #13900):
// - Reuses deterministic gnt-receipt-parser.ts for GNT XML/PDF text extraction.
// - Safely classifies GDT eTax TB01 / TB01/AC / rejection notices with strict XXE rejection,
//   linear-time markup/comment stripping, CDATA rejection scanning, and negative-notice priority
//   (never misclassifies "khong chap nhan" / "tu choi" as accepted).
// - Strictly preserves #8257 upload-only tax_filing_receipt enforcement: never writes to DB, never
//   mutates or expands TAX_FILING_RECEIPT_ALLOWED_FILE_SOURCES, never ingests email attachments.
// - Zero stored GDT credentials or CAPTCHA handling (ADR-0036 O3).
import { sql } from 'kysely';
import { z } from 'zod';
import type { LegalEntityKind, MemberRole } from '@ludy/db';
import {
  isCalendarDate,
  normalizeTaxCode,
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
import { prefixConditionSql } from './account-prefix-sql.ts';
import {
  normalizeGntTaxPeriod,
  parseGntDate,
  parseGntReceiptPdfText,
  parseGntReceiptXml,
  type GntReceiptParseResult,
} from './domain/gnt-receipt-parser.ts';
import {
  TAX_FILING_RECEIPT_ALLOWED_FILE_SOURCES,
  TAX_FILING_RECEIPT_MAX_BYTES,
  type TaxFilingReturnKind,
} from './domain/tax-filing-receipt.ts';
import {
  parseProvisionalCitTaxYear,
  provisionalCitPaymentCutoff,
  sumProvisionalCitPayments3334,
} from './domain/tax-risk-audit.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { latestRevision } from './source-entry.ts';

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

function foldAsciiLines(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/gi, 'd')
    .toLowerCase()
    .split(/\r?\n/)
    .slice(0, 5_000)
    .map((line) => line.replace(/[ \t\f\v]+/g, ' ').trim().slice(0, 2_000))
    .join('\n');
}

const HTML_NAMED_ENTITIES: Readonly<Record<string, string>> = Object.freeze({
  nbsp: ' ',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  aacute: 'á',
  agrave: 'à',
  acirc: 'â',
  atilde: 'ã',
  auml: 'ä',
  aring: 'å',
  eacute: 'é',
  egrave: 'è',
  ecirc: 'ê',
  euml: 'ë',
  iacute: 'í',
  igrave: 'ì',
  icirc: 'î',
  iuml: 'ï',
  oacute: 'ó',
  ograve: 'ò',
  ocirc: 'ô',
  otilde: 'õ',
  ouml: 'ö',
  uacute: 'ú',
  ugrave: 'ù',
  ucirc: 'û',
  uuml: 'ü',
  yacute: 'ý',
  dstrok: 'đ',
});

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
    .replace(/&([A-Za-z][A-Za-z0-9]{1,15});/g, (full, name: string) => {
      const lower = name.toLowerCase();
      const mapped = HTML_NAMED_ENTITIES[lower];
      if (mapped === undefined) return full;
      // Preserve uppercase for capital accented letters (e.g. &Ocirc; -> Ô).
      if (name[0] === name[0]?.toUpperCase() && lower !== 'nbsp' && lower !== 'amp' && lower !== 'lt' && lower !== 'gt' && lower !== 'quot' && lower !== 'apos') {
        return mapped.toUpperCase();
      }
      return mapped;
    });
}

const UNRESOLVED_ENTITY_RE = /&[A-Za-z][A-Za-z0-9]{1,15};/;

/**
 * Strips XML/HTML comments in linear time (ReDoS-safe).
 */
function stripCommentsLinear(input: string): string {
  let out = '';
  let i = 0;
  const len = input.length;
  while (i < len) {
    const start = input.indexOf('<!--', i);
    if (start === -1) {
      out += input.slice(i);
      break;
    }
    out += input.slice(i, start) + ' ';
    const end = input.indexOf('-->', start + 4);
    if (end === -1) break;
    i = end + 3;
  }
  return out;
}

/**
 * Strips leading BOM, whitespace, and XML comments linearly to detect XML declarations / DOCTYPE safely.
 */
function stripLeadingComments(input: string): string {
  let i = input.charCodeAt(0) === 0xfeff ? 1 : 0;
  const len = input.length;
  while (i < len) {
    while (i < len && /\s/.test(input[i] ?? '')) i += 1;
    if (input.startsWith('<!--', i)) {
      const end = input.indexOf('-->', i + 4);
      if (end === -1) return '';
      i = end + 3;
      continue;
    }
    break;
  }
  return input.slice(i);
}

/**
 * Strips XML/HTML comments and tags in linear time (ReDoS-safe) while preserving CDATA text content.
 * Call decodeNumericXmlEntities AFTER this function so encoded `<`/`>` cannot erase rejection wording.
 * When `isXml` is false, an unclosed `<` is emitted verbatim instead of truncating trailing text.
 */
const BLOCK_BREAK_TAG_RE = /^\/?(?:br|tr|p|div|li)(?:[\s/>]|$)/i;

function stripMarkupLinear(input: string, isXml: boolean): string {
  let out = '';
  let i = 0;
  let cachedGt = -1;
  const len = input.length;
  while (i < len) {
    if (input.startsWith('<!--', i)) {
      const end = input.indexOf('-->', i + 4);
      if (end === -1) {
        if (!isXml) {
          out += input.slice(i);
        }
        break;
      }
      out += ' ';
      i = end + 3;
      continue;
    }
    if (input.startsWith('<![CDATA[', i)) {
      const end = input.indexOf(']]>', i + 9);
      if (end === -1) {
        out += input.slice(i + 9);
        break;
      }
      out += ' ' + input.slice(i + 9, end) + ' ';
      i = end + 3;
      continue;
    }
    if (input[i] === '<') {
      // In non-XML mode, check the next character BEFORE searching for '>' so '<'.repeat(N)+'>' stays O(n).
      if (!isXml) {
        const next = input[i + 1] ?? '';
        if (!((next >= 'A' && next <= 'Z') || (next >= 'a' && next <= 'z') || next === '/' || next === '?' || next === '!')) {
          out += '<';
          i += 1;
          continue;
        }
      }
      if (cachedGt <= i) {
        cachedGt = input.indexOf('>', i + 1);
      }
      if (cachedGt === -1) {
        if (!isXml) {
          out += input.slice(i);
        }
        break;
      }
      const tagPreview = input.slice(i + 1, Math.min(cachedGt + 1, i + 12));
      out += BLOCK_BREAK_TAG_RE.test(tagPreview) ? '\n' : ' ';
      i = cachedGt + 1;
      continue;
    }
    out += input[i];
    i += 1;
  }
  return out;
}

function canonicalTaxCode(raw: string | null | undefined): string | null {
  const norm = normalizeTaxCode(raw);
  return norm ? norm.replace(/-/g, '') : null;
}

/**
 * Extracts ALL occurrences of the given tag names from comment-stripped XML using a single
 * linear forward indexOf scanner (zero regex backtracking, supports CDATA and numeric entities).
 */
function extractAllXmlTagValues(commentFreeXml: string, tagNames: readonly string[]): string[] {
  const wanted = new Set(tagNames.map((t) => t.toLowerCase()));
  const results: string[] = [];
  const len = commentFreeXml.length;
  let pos = 0;

  while (pos < len && results.length < 40) {
    const lt = commentFreeXml.indexOf('<', pos);
    if (lt === -1) break;

    const next = commentFreeXml[lt + 1];
    if (next === '/' || next === '?' || next === '!') {
      const gtSkip = commentFreeXml.indexOf('>', lt + 1);
      if (gtSkip === -1) break;
      pos = gtSkip + 1;
      continue;
    }

    // Parse opening tag name and find closing '>' in one forward scan.
    let nameEnd = lt + 1;
    while (nameEnd < len) {
      const ch = commentFreeXml[nameEnd] ?? '';
      if (
        (ch >= 'A' && ch <= 'Z') ||
        (ch >= 'a' && ch <= 'z') ||
        (ch >= '0' && ch <= '9') ||
        ch === '_' ||
        ch === ':' ||
        ch === '.' ||
        ch === '-'
      ) {
        nameEnd += 1;
      } else {
        break;
      }
    }
    if (nameEnd === lt + 1) {
      pos = lt + 1;
      continue;
    }
    const rawName = commentFreeXml.slice(lt + 1, nameEnd);
    const colon = rawName.indexOf(':');
    const localName = (colon >= 0 ? rawName.slice(colon + 1) : rawName).toLowerCase();

    // Advance to '>' of opening tag (respecting quotes).
    let gt = -1;
    let quote: string | null = null;
    for (let i = nameEnd; i < len; i += 1) {
      const ch = commentFreeXml[i];
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        gt = i;
        break;
      } else if (ch === '<') {
        // Malformed unclosed opening tag: restart scan at this '<' instead of rescanning quadratically.
        pos = i;
        gt = -2;
        break;
      }
    }
    if (gt === -2) continue;
    if (gt === -1) break;

    const selfClosing = commentFreeXml.slice(nameEnd, gt).trimEnd().endsWith('/');
    pos = gt + 1;
    if (selfClosing || !wanted.has(localName)) continue;

    // Collect text/CDATA content until the next '<' (or closing tag for CDATA).
    const bodyStart = pos;
    let wsPos = bodyStart;
    while (wsPos < len && /\s/.test(commentFreeXml[wsPos] ?? '')) wsPos += 1;
    if (commentFreeXml.startsWith('<![CDATA[', wsPos)) {
      const cdataEnd = commentFreeXml.indexOf(']]>', wsPos + 9);
      if (cdataEnd === -1) break;
      const val = commentFreeXml.slice(wsPos + 9, cdataEnd).trim();
      if (val) results.push(val.slice(0, 500));
      pos = cdataEnd + 3;
      continue;
    }

    const nextLt = commentFreeXml.indexOf('<', bodyStart);
    if (nextLt === -1) break;
    const text = commentFreeXml.slice(bodyStart, nextLt).trim();
    if (text) results.push(decodeNumericXmlEntities(text).slice(0, 500));
    pos = nextLt;
  }

  return results;
}

function extractFirstXmlTag(commentFreeXml: string, tagNames: readonly string[]): string | null {
  const vals = extractAllXmlTagValues(commentFreeXml, tagNames);
  return vals[0] ?? null;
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

// Note: "kcn" is intentionally excluded from free-text checks because it commonly means "Khu cong nghiep" (Industrial Park).
function isNegativeNoticeText(folded: string): boolean {
  return /(?:^|[^a-z0-9])(?:(?:khong|chua)[-_\s]+(?:duoc[-_\s]+)?(?:[a-z0-9]+[-_\s]+){0,5}(?:chap|tiep)[-_\s]+nhan|khong[-_\s]+du[-_\s]+dieu[-_\s]+kien[-_\s]+tiep[-_\s]+nhan|tu[-_\s]+choi|khong[-_\s]+hop[-_\s]+le|rejected|not[-_\s]+accepted|refused|denied)(?=$|[^a-z0-9])/.test(
    folded,
  );
}

function isNegativeNoticeCode(foldedCode: string): boolean {
  return (
    foldedCode === 'kcn' ||
    /(?:^|[^a-z0-9])kcn(?=$|[^a-z0-9])/.test(foldedCode) ||
    isNegativeNoticeText(foldedCode)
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
  metadata?: {
    readonly filename?: string | undefined;
    readonly subject?: string | undefined;
    readonly format?: 'auto' | 'xml' | 'text' | undefined;
  },
): EtaxNoticeClassification {
  const bounded = rawText.length > MAX_ETAX_PREVIEW_CHARS ? rawText.slice(0, MAX_ETAX_PREVIEW_CHARS) : rawText;
  const warnings: string[] = [];
  if (rawText.length > MAX_ETAX_PREVIEW_CHARS) {
    warnings.push(`Input truncated to ${MAX_ETAX_PREVIEW_CHARS} characters for preview safety.`);
  }

  const leadingStripped = stripLeadingComments(bounded);
  const looksLikeXml =
    metadata?.format === 'xml' ||
    Boolean(metadata?.filename?.toLowerCase().endsWith('.xml')) ||
    /^(?:<\?xml\b|<!\s*(?:DOCTYPE|ENTITY)\b|<(?:[A-Za-z0-9_]+:)?(?:tbaothuedtu|hsotbao|tbao|giaynoptien|gnt|hsothuedtu)\b)/i.test(
      leadingStripped,
    );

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

  const commentFree = stripCommentsLinear(bounded);
  // Strip markup BEFORE decoding numeric XML entities so encoded `<`/`>` cannot erase rejection text.
  const plainBody = decodeNumericXmlEntities(stripMarkupLinear(commentFree, looksLikeXml));
  const combinedMeta = `${metadata?.filename ?? ''} ${metadata?.subject ?? ''}`;
  const folded = foldAscii(`${combinedMeta} ${plainBody}`);
  const foldedLines = foldAsciiLines(`${metadata?.subject ?? ''}\n${plainBody}`);

  const xmlNoticeCodes = looksLikeXml ? extractAllXmlTagValues(commentFree, ['maTBao', 'loaiTBao']) : [];
  const xmlNoticeDescs = looksLikeXml
    ? extractAllXmlTagValues(commentFree, [
        'tenTBao',
        'moTaTBao',
        'moTa',
        'noiDung',
        'trangThai',
        'ketQua',
        'lyDo',
        'chiTietLoi',
      ])
    : [];
  const foldedNoticeCodes = xmlNoticeCodes.map((v) => foldAscii(decodeNumericXmlEntities(v)));
  const foldedNoticeDescs = xmlNoticeDescs.map((v) => foldAscii(decodeNumericXmlEntities(v)));

  const isEtaxNotice =
    /<(?:[A-Za-z0-9_]+:)?(?:tbaothuedtu|hsotbao|tbao)\b/i.test(commentFree) ||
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

  // Negative notices MUST be checked across ALL code/description/CDATA fields BEFORE positive acceptance checks.
  const hasUnresolvedEntity = UNRESOLVED_ENTITY_RE.test(`${metadata?.subject ?? ''} ${plainBody}`);
  let noticeKind: EtaxNoticeKind = 'unknown';
  if (
    foldedNoticeCodes.some(isNegativeNoticeCode) ||
    foldedNoticeDescs.some(isNegativeNoticeText) ||
    isNegativeNoticeText(folded)
  ) {
    noticeKind = 'rejected';
    warnings.push('GDT eTax notice indicates rejection or non-acceptance; do not mark return as accepted.');
  } else if (hasUnresolvedEntity && !looksLikeXml) {
    // Fail closed if unresolved HTML named entities remain in non-XML input so a hidden rejection is never marked accepted.
    noticeKind = 'unknown';
    warnings.push('Notice contains unresolved HTML named entities; verify acceptance status manually.');
  } else if (
    foldedNoticeCodes.some((c) => c.includes('tb01/ac') || c === 'ac' || c.includes('chap nhan')) ||
    /\btb01\s*\/\s*ac\b|\btb[-_]ac\b/.test(folded) ||
    folded.includes('thong bao chap nhan') ||
    folded.includes('chap nhan ho so') ||
    folded.includes('da duoc chap nhan')
  ) {
    noticeKind = 'ac_accepted';
  } else if (
    foldedNoticeCodes.some((c) => c.includes('tb01') || c.includes('tiep nhan')) ||
    /\btb01\b/.test(folded) ||
    folded.includes('thong bao tiep nhan') ||
    folded.includes('tiep nhan ho so')
  ) {
    noticeKind = 'tb01_received';
  }

  const rawReceiptNo = looksLikeXml
    ? extractFirstXmlTag(commentFree, ['soTBao', 'maGiaoDich', 'soThongBao', 'soChungTu'])
    : null;
  const textReceiptMatch =
    /(?:so (?:thong bao|tb|giao dich)|ma giao dich)[\s:#-]{0,8}([A-Za-z0-9./_-]{4,64})/i.exec(
      foldedLines,
    );
  const receiptNumber = normalizeNoticeNumber(
    rawReceiptNo ?? (textReceiptMatch?.[1] ? textReceiptMatch[1].toUpperCase() : null),
  );

  const rawDate = looksLikeXml
    ? extractFirstXmlTag(commentFree, ['ngayTBao', 'ngayTiepNhan', 'ngayChapNhan', 'ngayGui'])
    : null;
  const textDateMatch =
    /(?:ngay (?:thong bao|tiep nhan|chap nhan|gui))[\s:#-]{0,8}([0-9]{1,4}[/.-][0-9]{1,2}[/.-][0-9]{2,4})/i.exec(
      foldedLines,
    );
  const parsedDate = parseGntDate(rawDate ?? textDateMatch?.[1] ?? '');
  const paymentDate = parsedDate && isCalendarDate(parsedDate) ? parsedDate : null;

  const rawTaxCode = looksLikeXml ? extractFirstXmlTag(commentFree, ['mst', 'maSoThue', 'mstNNT']) : null;
  const textTaxCodeMatch =
    /(?:ma so thue|\bmst\b)[\s:#-]{0,8}(\d{12}|\d{10}(?:-?\d{3})?)(?!\d)/i.exec(foldedLines);
  const taxpayerTaxCode = normalizeTaxCode(rawTaxCode ?? textTaxCodeMatch?.[1]);

  const rawPeriod = looksLikeXml ? extractFirstXmlTag(commentFree, ['kyKKhai', 'kyThue', 'kyTinhThue']) : null;
  const textPeriodMatch = /(?:ky (?:ke khai|tinh thue|thue))[\s:#-]{0,8}([^\n|;]{2,40})/i.exec(foldedLines);
  const taxPeriod = normalizeGntTaxPeriod(rawPeriod ?? textPeriodMatch?.[1] ?? '');

  const rawForm = looksLikeXml ? extractFirstXmlTag(commentFree, ['tenTKhai', 'maTKhai']) : null;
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

// Household 01/CNKD payments use domestic VAT subcode 1701 (mapped to vat_01_gtgt in GNT table)
// or household business PIT subcode 1003.
const HOUSEHOLD_CNKD_COMPATIBLE_SUBCODES = new Set(['1701', '1003']);

function isReturnKindCompatible(
  expected: TaxFilingReturnKind,
  parsed: TaxFilingReturnKind | null,
  subcode: string | null,
): boolean {
  if (parsed === expected) return true;
  if (expected === 'vat_01_cnkd') {
    if (parsed === 'vat_01_gtgt' && subcode === '1701') return true;
    if (subcode !== null && HOUSEHOLD_CNKD_COMPATIBLE_SUBCODES.has(subcode)) return true;
  }
  return false;
}

export interface ParsedCandidate {
  notice: EtaxNoticeClassification;
  gnt: GntReceiptParseResult;
  receiptNumber: string | null;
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
  preParsed?: ParsedCandidate | undefined;
}

function parseCandidate(input: Pick<EvaluateEtaxReceiptMatchInput, 'rawText' | 'subject' | 'filename' | 'format'>): ParsedCandidate {
  const boundedText =
    input.rawText.length > MAX_ETAX_PREVIEW_CHARS ? input.rawText.slice(0, MAX_ETAX_PREVIEW_CHARS) : input.rawText;
  const notice = parseEtaxNoticeTextOrXml(boundedText, {
    filename: input.filename,
    subject: input.subject,
    format: input.format,
  });

  const tryXml =
    input.format === 'xml' ||
    (input.format !== 'text' &&
      (Boolean(input.filename?.toLowerCase().endsWith('.xml')) ||
        stripLeadingComments(boundedText).startsWith('<')));

  let gnt: GntReceiptParseResult;
  if (notice.xxeBlocked) {
    gnt = parseGntReceiptPdfText('');
  } else if (tryXml) {
    gnt = parseGntReceiptXml(boundedText);
    // Fallback for pasted HTML email snippets starting with '<' that contain GNT plain text.
    if (!gnt.recognized && notice.noticeKind === 'unknown' && input.format !== 'xml') {
      const htmlText = decodeNumericXmlEntities(stripMarkupLinear(stripCommentsLinear(boundedText), false));
      const textGnt = parseGntReceiptPdfText(htmlText);
      if (textGnt.recognized) gnt = textGnt;
    }
  } else {
    gnt = parseGntReceiptPdfText(boundedText);
  }

  return {
    notice,
    gnt,
    receiptNumber: gnt.receiptNumber ?? notice.receiptNumber,
  };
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
      parsedCurrency: null,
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

  const { notice, gnt, receiptNumber } = input.preParsed ?? parseCandidate(input);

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
      parsedCurrency: null,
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

  const noticeKind: EtaxNoticeKind =
    notice.noticeKind !== 'unknown'
      ? notice.noticeKind
      : gnt.recognized
        ? 'gnt_payment'
        : 'unknown';

  // Only merge GNT parser failure warnings when GNT was recognized or no eTax notice was recognized.
  const warnings = [
    ...notice.warnings,
    ...(gnt.recognized || notice.noticeKind === 'unknown' ? gnt.warnings : []),
  ];

  // Exclude late-payment interest lines (e.g. 4918/4931/4917/4911) from principal tax amount comparisons.
  const principalItems = gnt.items.filter((it) => it.taxType !== 'late_interest');
  const hasLateInterestLines = principalItems.length !== gnt.items.length;
  const lateInterestOnly = hasLateInterestLines && principalItems.length === 0;
  const activeGntItems = hasLateInterestLines && principalItems.length > 0 ? principalItems : gnt.items;
  if (lateInterestOnly) {
    warnings.push('Late-payment interest only receipt; no principal tax payment detected.');
  } else if (hasLateInterestLines && principalItems.length > 0) {
    warnings.push('Late-payment interest lines excluded from principal tax amount comparison.');
  }

  // For multi-item GNT receipts, avoid pairing the whole-document total with only the first subcode line.
  const isMultiItemGnt = gnt.items.length > 1;
  let parsedReturnKind: TaxFilingReturnKind | null =
    (activeGntItems[0]?.suggestedReturnKind ?? gnt.suggestedReturnKind) ?? notice.returnKind;
  let parsedPeriod: string | null = (activeGntItems[0]?.taxPeriod ?? gnt.taxPeriod) ?? notice.taxPeriod;
  let parsedAmount: string | null = lateInterestOnly ? '0' : gnt.amount;
  if (hasLateInterestLines && principalItems.length > 0) {
    let sumPrincipal = money(0);
    for (const it of principalItems) sumPrincipal = sumPrincipal.plus(money(it.amount));
    parsedAmount = sumPrincipal.isZero() ? '0' : sumPrincipal.toFixed();
  }
  let parsedCurrency: string | null = gnt.recognized ? gnt.currency : null;
  let subcode: string | null = activeGntItems[0]?.subcode ?? gnt.subcode;
  let taxType: string | null = activeGntItems[0]?.taxType ?? gnt.taxType;

  if (isMultiItemGnt && activeGntItems.length > 1) {
    // Include null return kinds as distinct keys so 1052 (CIT) + 2862 (business license) is treated as mixed.
    const distinctKinds = new Set(
      activeGntItems.map((it) => it.suggestedReturnKind ?? `__subcode:${it.subcode}`),
    );
    const distinctPeriods = new Set(activeGntItems.map((it) => it.taxPeriod ?? '__missing_period'));
    const hasMixedLines = distinctKinds.size > 1 || distinctPeriods.size > 1;

    if (hasMixedLines) {
      if (input.expectedReturnKind || input.expectedPeriod) {
        const matchedItems = activeGntItems.filter((it) => {
          const kindOk =
            !input.expectedReturnKind ||
            isReturnKindCompatible(input.expectedReturnKind, it.suggestedReturnKind, it.subcode);
          const periodOk = !input.expectedPeriod || it.taxPeriod === input.expectedPeriod;
          return kindOk && periodOk;
        });
        if (matchedItems.length > 0) {
          let sumMatched = money(0);
          for (const it of matchedItems) sumMatched = sumMatched.plus(money(it.amount));
          parsedAmount = sumMatched.isZero() ? '0' : sumMatched.toFixed();
          parsedReturnKind = matchedItems[0]?.suggestedReturnKind ?? null;
          parsedPeriod = matchedItems[0]?.taxPeriod ?? null;
          subcode = matchedItems[0]?.subcode ?? null;
          taxType = matchedItems[0]?.taxType ?? null;
          warnings.push('Multi-item GNT receipt matched by filtered subcode lines; verify allocation manually.');
        } else {
          parsedAmount = null;
          parsedReturnKind = null;
          parsedPeriod = null;
          warnings.push('Multi-item GNT receipt has mixed subcodes/periods with no matching line.');
        }
      } else {
        parsedAmount = null;
        warnings.push('Multi-item GNT receipt has mixed subcodes/periods; specify expected return and period.');
      }
    }
  }

  const parsedTaxCode = gnt.taxpayerTaxCode ?? notice.taxpayerTaxCode;
  const paymentDate = gnt.paymentDate ?? notice.paymentDate;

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
      parsedCurrency,
      amountDelta: null,
      receiptNumber,
      paymentDate,
      subcode,
      taxType,
      confidence: 'low',
      existingReceiptIds: [],
      warnings:
        warnings.length > 0
          ? warnings.slice(0, 60)
          : ['Could not recognize GDT eTax notice or GNT payment receipt.'],
    };
  }

  // Tax code check (supports 10, 12, and 13 digits via shared @ludy/kernel-contract normalizeTaxCode).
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

  // Return kind check (household 01/CNKD accepts domestic VAT 1701 and household PIT 1003 GNT subcodes).
  let returnKindCheck: EtaxMatchCheckValue = 'not_applicable';
  if (input.expectedReturnKind) {
    if (!parsedReturnKind && !subcode) returnKindCheck = 'missing';
    else returnKindCheck = isReturnKindCompatible(input.expectedReturnKind, parsedReturnKind, subcode) ? 'match' : 'mismatch';
  }

  // Amount check via strict decimal.js (only when currency is VND; non-payment TB01/TB01-AC notices are not_applicable).
  let amountCheck: EtaxMatchCheckValue = 'not_applicable';
  let amountDelta: string | null = null;
  const isNonPaymentNotice =
    (noticeKind === 'tb01_received' || noticeKind === 'ac_accepted') && !gnt.recognized;
  if (input.expectedAmount !== undefined && !isNonPaymentNotice) {
    if (!parsedAmount) {
      amountCheck = 'missing';
    } else if (parsedCurrency && parsedCurrency.toUpperCase() !== 'VND') {
      amountCheck = 'mismatch';
      warnings.push(`Non-VND currency (${parsedCurrency}) cannot be compared directly against VND expected amount.`);
    } else {
      const diff = money(parsedAmount).minus(money(input.expectedAmount));
      amountDelta = diff.isZero() ? '0' : diff.toFixed();
      amountCheck = diff.isZero() ? 'match' : 'mismatch';
    }
  }

  // Duplicate check against already-archived valid upload-only receipts for this org + legal entity.
  const duplicateMatches = receiptNumber
    ? input.existingReceipts.filter(
        (r) =>
          r.receiptNumber !== null &&
          r.receiptNumber.trim().toLowerCase() === receiptNumber.trim().toLowerCase(),
      )
    : [];
  const duplicateCheck: 'none' | 'duplicate' | 'not_applicable' = receiptNumber
    ? duplicateMatches.length > 0
      ? 'duplicate'
      : 'none'
    : 'not_applicable';

  let matchStatus: EtaxReceiptMatchStatus;
  if (noticeKind === 'rejected') {
    matchStatus = 'rejected_notice';
  } else if (duplicateCheck === 'duplicate') {
    matchStatus = 'duplicate';
    warnings.push('Receipt number already exists in archived tax filing receipts for this legal entity.');
  } else if (lateInterestOnly) {
    matchStatus = 'partial_match';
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
  if (amountCheck === 'mismatch' && amountDelta !== null) {
    warnings.push(`Parsed amount differs from expected amount by ${amountDelta}.`);
  }

  const confidence: 'high' | 'medium' | 'low' = gnt.recognized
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
    parsedCurrency,
    amountDelta,
    receiptNumber,
    paymentDate,
    subcode,
    taxType,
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
      .select(['tax_code', 'is_default'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', legalEntityId)
      .executeTakeFirstOrThrow();

    // Only fall back to tenant tax_code when the legal entity is the default entity.
    let expectedTaxCode: string | null = entityRow.tax_code ?? null;
    if (!expectedTaxCode && entityRow.is_default) {
      const tenantRow = await ctx.trx
        .selectFrom('ludy_kernel.tenant')
        .select(['tax_code'])
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirst();
      expectedTaxCode = tenantRow?.tax_code ?? null;
    }

    // Parse candidate receiptNumber first so duplicate lookup filters in SQL before LIMIT (and skips DB query when null).
    const preParsed = parseCandidate(input);
    const normalizedReceiptNo = preParsed.receiptNumber?.trim().toLowerCase() ?? null;

    const existingRows =
      normalizedReceiptNo && !preParsed.notice.xxeBlocked
        ? await ctx.trx
            .selectFrom('ludy_finance.tax_filing_receipt as r')
            .innerJoin('ludy_kernel.file as f', (join) =>
              join.onRef('f.org_id', '=', 'r.org_id').onRef('f.id', '=', 'r.file_id'),
            )
            .select(['r.id', 'r.receipt_number', 'r.period', 'r.return_kind'])
            .where('r.org_id', '=', ctx.orgId)
            .where('r.legal_entity_id', '=', legalEntityId)
            .where('r.receipt_number', 'is not', null)
            .where(sql<boolean>`lower(pg_catalog.btrim(r.receipt_number)) = ${normalizedReceiptNo}`)
            .where('f.source', 'in', [...TAX_FILING_RECEIPT_ALLOWED_FILE_SOURCES])
            .where('f.created_by', 'is not', null)
            .where((eb) => eb('f.created_by', '=', eb.ref('r.recorded_by')))
            .where('f.original_deleted_at', 'is', null)
            .where(sql<boolean>`lower(f.sha256) = lower(r.file_sha256)`)
            .where(sql<boolean>`f.size_bytes > 0 AND f.size_bytes <= ${TAX_FILING_RECEIPT_MAX_BYTES}`)
            .where((eb) =>
              eb.or([
                eb.and([
                  eb('r.content_type', '=', 'application/pdf'),
                  eb('f.content_type', '=', 'application/pdf'),
                ]),
                eb.and([
                  eb('r.content_type', 'in', ['application/xml', 'text/xml']),
                  eb('f.content_type', 'in', ['application/xml', 'text/xml']),
                ]),
              ]),
            )
            .where((eb) =>
              eb.or([
                eb('f.upload_entity_id', 'is', null),
                eb('f.upload_entity_id', '=', eb.ref('r.legal_entity_id')),
              ]),
            )
            .orderBy('r.created_at', 'desc')
            .limit(20)
            .execute()
        : [];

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
      preParsed,
    });
  },
});

export interface EntityTaxpayerInfo {
  legalEntityId: string;
  kind: LegalEntityKind;
  name: string;
  taxCode: string | null;
  address: string | null;
}

/**
 * Read-only query returning taxpayer metadata scoped to the caller's authorized legal entity
 * for drafting 03/TNDN HTKK XML. Only falls back to org-level tax_code/address when is_default=true.
 */
export const financeTaxEntityTaxpayer = defineQuery({
  name: 'finance.tax.entity_taxpayer',
  input: z.object({ legalEntityId: zId.optional() }),
  access: ALL,
  handler: async (ctx: QueryContext, input: { legalEntityId?: string | undefined }): Promise<EntityTaxpayerInfo> => {
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const entity = await ctx.trx
      .selectFrom('ludy_kernel.legal_entity')
      .select(['name', 'tax_code', 'kind', 'is_default'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', legalEntityId)
      .executeTakeFirstOrThrow();

    if (!entity.is_default) {
      return {
        legalEntityId,
        kind: entity.kind,
        name: entity.name,
        taxCode: entity.tax_code ?? null,
        address: null,
      };
    }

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

export interface CitProvisionalPaidResult {
  legalEntityId: string;
  year: number;
  // Payments attributable to `year` posted by (year + 1)-01-30 (Decree 91/2022 80% test).
  paidByJan30: string;
  // Payments attributable to `year` posted by (year + 1)-03-31 (annual filing deadline, ctG1).
  paidByFilingDeadline: string;
  // Count of post-year-end (Jan-Mar) 3334 debits with no tax year in description.
  unattributedPostYearEndCount: number;
}

/**
 * Read-only query computing provisional CIT paid on TK 3334 for `year` using both the
 * Decree 91/2022 30 Jan cutoff (ctHShortfall) and the 31 Mar annual filing deadline (ctG1).
 */
export const financeTaxCitProvisionalPaid = defineQuery({
  name: 'finance.tax.cit_provisional_paid',
  input: z.object({
    legalEntityId: zId.optional(),
    year: z.number().int().min(2025).max(2100),
  }),
  access: ALL,
  handler: async (
    ctx: QueryContext,
    input: { legalEntityId?: string | undefined; year: number },
  ): Promise<CitProvisionalPaidResult> => {
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const yearStart = `${input.year}-01-01`;
    const periodLastDate = `${input.year}-12-31`;
    const jan30Cutoff = provisionalCitPaymentCutoff(input.year, 12, periodLastDate);
    const filingDeadlineCutoff = `${input.year + 1}-03-31`;

    const rows = await ctx.trx
      .selectFrom('ludy_finance.journal_line as l')
      .innerJoin('ludy_finance.journal_entry as e', (join) =>
        join.onRef('e.org_id', '=', 'l.org_id').onRef('e.id', '=', 'l.entry_id'),
      )
      .select([
        sql<string>`e.entry_date::text`.as('entry_date'),
        sql<string>`l.debit::text`.as('debit'),
        sql<string>`COALESCE(e.description, '')`.as('description'),
      ])
      .where('l.org_id', '=', ctx.orgId)
      .where('l.legal_entity_id', '=', legalEntityId)
      .where(prefixConditionSql(sql.ref('l.account_code'), '3334'))
      .where('l.debit', '>', '0')
      .where('e.source_type', '<>', 'finance.opening_balance')
      .where('e.entry_date', '>=', yearStart)
      .where('e.entry_date', '<=', filingDeadlineCutoff)
      .where('e.reverses_entry_id', 'is', null)
      .where(sql<boolean>`${latestRevision('e')}`)
      .where(
        sql<boolean>`NOT EXISTS (SELECT 1 FROM ludy_finance.journal_entry r WHERE r.org_id = e.org_id AND r.reverses_entry_id = e.id)`,
      )
      // Count only cash/bank CIT payments (offset 111*/112*), never accrual reductions (Dr 3334 / Cr 821*) or closing entries (911*).
      .where(
        sql<boolean>`EXISTS (SELECT 1 FROM ludy_finance.journal_line cb WHERE cb.org_id = e.org_id AND cb.entry_id = e.id AND cb.credit > 0 AND (${prefixConditionSql(sql.ref('cb.account_code'), '111')} OR ${prefixConditionSql(sql.ref('cb.account_code'), '112')}))`,
      )
      .where(
        sql<boolean>`NOT EXISTS (SELECT 1 FROM ludy_finance.journal_line cx WHERE cx.org_id = e.org_id AND cx.entry_id = e.id AND (${prefixConditionSql(sql.ref('cx.account_code'), '821')} OR ${prefixConditionSql(sql.ref('cx.account_code'), '911')}))`,
      )
      .execute();

    const earlyYearEndCutoff = `${input.year}-03-31`;
    const attributedEntries: Array<{ entryDate: string; debit: string; description: string }> = [];
    let unattributedPostYearEndCount = 0;

    for (const r of rows) {
      const entryDate = r.entry_date.slice(0, 10);
      const attributedYear = parseProvisionalCitTaxYear(r.description);
      // Exclude unattributed Jan-Mar debits in either `year` or `year + 1` (ambiguous prior-year settlement) and warn.
      const isAmbiguousEarlyYear =
        (entryDate >= yearStart && entryDate <= earlyYearEndCutoff) ||
        (entryDate > periodLastDate && entryDate <= filingDeadlineCutoff);
      if (isAmbiguousEarlyYear && attributedYear === null) {
        unattributedPostYearEndCount += 1;
        continue;
      }
      attributedEntries.push({ entryDate, debit: r.debit, description: r.description });
    }

    const paidByJan30 = sumProvisionalCitPayments3334({
      year: input.year,
      monthNumber: 12,
      periodLastDate,
      entries: attributedEntries,
    });

    let byDeadlineTotal = money(paidByJan30);
    for (const entry of attributedEntries) {
      if (
        entry.entryDate > jan30Cutoff &&
        entry.entryDate <= filingDeadlineCutoff &&
        parseProvisionalCitTaxYear(entry.description) === input.year
      ) {
        byDeadlineTotal = byDeadlineTotal.plus(money(entry.debit));
      }
    }

    return {
      legalEntityId,
      year: input.year,
      paidByJan30,
      paidByFilingDeadline: byDeadlineTotal.isZero() ? '0' : byDeadlineTotal.toFixed(),
      unattributedPostYearEndCount,
    };
  },
});

export const taxFilingReceiptMatchQueries = [
  taxFilingReceiptMatchPreview,
  financeTaxEntityTaxpayer,
  financeTaxCitProvisionalPaid,
] as const;
