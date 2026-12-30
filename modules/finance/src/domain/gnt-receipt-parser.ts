// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic Vietnamese GNT (Giay nop tien vao NSNN) Tax Payment Receipt parser (Wave 7B-2A, #10904):
// parses both eTax / TCT GNT XML (with strict non-XXE, zero-DOCTYPE single-pass scanner) and extracted PDF text.
// Pure functions: zero DB, zero network, zero AI, strict decimal.js arithmetic, bounded input sizes, ReDoS-safe.
import { isCalendarDate } from '@ludy/kernel-contract';
import { Decimal, type DecimalValue } from '@ludy/l10n-vn';
import { AMOUNT_LIMIT } from './money.ts';
import type { TaxFilingReturnKind } from './tax-filing-receipt.ts';

export const GNT_MAX_XML_BYTES = 2 * 1024 * 1024;
export const GNT_MAX_TEXT_CHARS = 500_000;
export const GNT_MAX_XML_NODES = 10_000;
export const GNT_MAX_XML_DEPTH = 64;
export const GNT_MAX_ITEMS = 100;
export const GNT_MAX_LINES = 5_000;
export const GNT_MAX_LINE_CHARS = 2_000;

export const GNT_TAX_TYPES = [
  'vat',
  'pit',
  'cit',
  'business_license',
  'late_interest',
  'other',
] as const;
export type GntTaxType = (typeof GNT_TAX_TYPES)[number];

export interface GntSubcodeInfo {
  subcode: string;
  taxType: GntTaxType;
  label: string;
  suggestedReturnKind: TaxFilingReturnKind | null;
}

/**
 * Vietnamese State Budget economic subcode (Tieu muc / NDKT) table for SME tax payments.
 */
export const GNT_SUBCODE_TABLE: Readonly<Record<string, GntSubcodeInfo>> = Object.freeze({
  '1701': {
    subcode: '1701',
    taxType: 'vat',
    label: 'Thuế GTGT hàng sản xuất, kinh doanh trong nước (VAT/GTGT)',
    suggestedReturnKind: 'vat_01_gtgt',
  },
  '1001': {
    subcode: '1001',
    taxType: 'pit',
    label: 'Thuế thu nhập cá nhân từ tiền lương, tiền công (PIT/TNCN)',
    suggestedReturnKind: 'pit_05_kk',
  },
  '1052': {
    subcode: '1052',
    taxType: 'cit',
    label: 'Thuế thu nhập doanh nghiệp (CIT/TNDN)',
    suggestedReturnKind: 'cit_03_tndn',
  },
  '2862': {
    subcode: '2862',
    taxType: 'business_license',
    label: 'Lệ phí môn bài bậc 1 (Môn bài)',
    suggestedReturnKind: null,
  },
  '2863': {
    subcode: '2863',
    taxType: 'business_license',
    label: 'Lệ phí môn bài bậc 2 (Môn bài)',
    suggestedReturnKind: null,
  },
  '2864': {
    subcode: '2864',
    taxType: 'business_license',
    label: 'Lệ phí môn bài bậc 3 (Môn bài)',
    suggestedReturnKind: null,
  },
  '4911': {
    subcode: '4911',
    taxType: 'late_interest',
    label: 'Tiền chậm nộp các khoản khác do ngành thuế quản lý (Late-payment interest)',
    suggestedReturnKind: null,
  },
  '4917': {
    subcode: '4917',
    taxType: 'late_interest',
    label: 'Tiền chậm nộp thuế TNCN (PIT late-payment interest)',
    suggestedReturnKind: 'pit_05_kk',
  },
  '4918': {
    subcode: '4918',
    taxType: 'late_interest',
    label: 'Tiền chậm nộp thuế TNDN (CIT late-payment interest)',
    suggestedReturnKind: 'cit_03_tndn',
  },
  '4931': {
    subcode: '4931',
    taxType: 'late_interest',
    label: 'Tiền chậm nộp thuế GTGT (VAT late-payment interest)',
    suggestedReturnKind: 'vat_01_gtgt',
  },
});

export function lookupGntSubcode(rawSubcode: string): GntSubcodeInfo {
  const code = rawSubcode.trim().slice(0, 20);
  const known = GNT_SUBCODE_TABLE[code];
  if (known) return known;
  return {
    subcode: code,
    taxType: 'other',
    label: `Tiểu mục NSNN ${code}`.slice(0, 200),
    suggestedReturnKind: null,
  };
}

export interface GntSubcodeItem {
  subcode: string;
  taxType: GntTaxType;
  taxTypeLabel: string;
  suggestedReturnKind: TaxFilingReturnKind | null;
  chapterCode: string | null;
  taxPeriod: string | null;
  amount: string;
  description: string | null;
}

export type GntParseConfidence = 'high' | 'medium' | 'low';

export interface GntReceiptParseResult {
  recognized: boolean;
  sourceFormat: 'xml' | 'pdf_text';
  receiptNumber: string | null;
  paymentDate: string | null;
  amount: string | null;
  currency: string;
  taxpayerTaxCode: string | null;
  taxpayerName: string | null;
  treasuryName: string | null;
  bankName: string | null;
  subcode: string | null;
  taxType: GntTaxType | null;
  taxTypeLabel: string | null;
  suggestedReturnKind: TaxFilingReturnKind | null;
  taxPeriod: string | null;
  items: GntSubcodeItem[];
  confidence: GntParseConfidence;
  warnings: string[];
}

const FIRST_DAY = '2000-01-01';
const LAST_DAY = '2099-12-31';

function foldAscii(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/gi, 'd')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function canonicalDecimal(value: DecimalValue): string {
  return value.isZero() ? '0' : value.toFixed();
}

const INTL_BOTH_RE = /^[1-9]\d{0,2}(?:,\d{3})+\.\d{1,2}$/;
const VN_BOTH_RE = /^[1-9]\d{0,2}(?:\.\d{3})+,\d{1,2}$/;
const DOT_GROUPED_RE = /^[1-9]\d{0,2}(?:\.\d{3})+$/;
const COMMA_GROUPED_RE = /^[1-9]\d{0,2}(?:,\d{3})+$/;
const DOT_DECIMAL_RE = /^\d{1,16}\.\d{1,2}$/;
const COMMA_DECIMAL_RE = /^\d{1,16},\d{1,2}$/;
const PLAIN_INT_RE = /^\d{1,16}$/;

/**
 * Parses a positive tax payment amount using strict decimal.js arithmetic.
 */
export function parseGntAmount(raw: string): DecimalValue | null {
  const compact = raw
    .trim()
    .replace(/[\s\u00a0\u202f]+/g, '')
    .replace(/(?:VND|VNĐ|đ|₫)$/i, '');
  if (!compact || compact.length > 32 || /[a-zA-Z]/.test(compact) || compact.startsWith('-')) {
    return null;
  }

  let normalized: string | null = null;
  const hasDot = compact.includes('.');
  const hasComma = compact.includes(',');

  if (hasDot && hasComma) {
    const lastDot = compact.lastIndexOf('.');
    const lastComma = compact.lastIndexOf(',');
    if (lastDot > lastComma && INTL_BOTH_RE.test(compact)) {
      normalized = compact.replace(/,/g, '');
    } else if (lastComma > lastDot && VN_BOTH_RE.test(compact)) {
      normalized = compact.replace(/\./g, '').replace(',', '.');
    } else {
      return null;
    }
  } else if (hasDot) {
    if (DOT_GROUPED_RE.test(compact)) {
      normalized = compact.replace(/\./g, '');
    } else if (DOT_DECIMAL_RE.test(compact)) {
      normalized = compact;
    } else {
      return null;
    }
  } else if (hasComma) {
    if (COMMA_GROUPED_RE.test(compact)) {
      normalized = compact.replace(/,/g, '');
    } else if (COMMA_DECIMAL_RE.test(compact)) {
      normalized = compact.replace(',', '.');
    } else {
      return null;
    }
  } else if (PLAIN_INT_RE.test(compact)) {
    normalized = compact;
  } else {
    return null;
  }

  const value = new Decimal(normalized);
  if (!value.isFinite() || value.isNegative() || value.greaterThanOrEqualTo(AMOUNT_LIMIT) || value.decimalPlaces() > 2) {
    return null;
  }
  return value;
}

/**
 * Parses Vietnamese / ISO payment dates into YYYY-MM-DD.
 */
export function parseGntDate(raw: string): string | null {
  const text = raw.trim();
  if (!text || text.length > 64) return null;

  const isoMatch = /^(\d{4})-(\d{2})-(\d{2})(?:[T\s].*)?$/.exec(text);
  if (isoMatch?.[1] && isoMatch[2] && isoMatch[3]) {
    const iso = `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}`;
    return isCalendarDate(iso) && iso >= FIRST_DAY && iso <= LAST_DAY ? iso : null;
  }

  const vnMatch = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})(?:[T\s].*)?$/.exec(text);
  if (vnMatch?.[1] && vnMatch[2] && vnMatch[3]) {
    const iso = `${vnMatch[3]}-${vnMatch[2].padStart(2, '0')}-${vnMatch[1].padStart(2, '0')}`;
    return isCalendarDate(iso) && iso >= FIRST_DAY && iso <= LAST_DAY ? iso : null;
  }

  const folded = foldAscii(text);
  const wordsMatch = /ngay\s+(\d{1,2})\s+thang\s+(\d{1,2})\s+nam\s+(\d{4})/.exec(folded);
  if (wordsMatch?.[1] && wordsMatch[2] && wordsMatch[3]) {
    const iso = `${wordsMatch[3]}-${wordsMatch[2].padStart(2, '0')}-${wordsMatch[1].padStart(2, '0')}`;
    return isCalendarDate(iso) && iso >= FIRST_DAY && iso <= LAST_DAY ? iso : null;
  }

  return null;
}

const ROMAN_QUARTER: Readonly<Record<string, string>> = Object.freeze({
  i: '1',
  ii: '2',
  iii: '3',
  iv: '4',
});

/**
 * Normalizes Vietnamese eTax / GNT tax period strings into canonical YYYY-MM, YYYY-Q#, or YYYY.
 * Handles TCT formats such as "00/09/2026", "09/2026", "Q3/2026", "00/Q3/2026", "Quy III/2026", "00/CN/2026".
 */
export function normalizeGntTaxPeriod(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64) return null;
  const folded = foldAscii(trimmed);

  // Already canonical: YYYY-MM, YYYY-Q#, YYYY
  const canonicalMonth = /^(20\d{2}|2100)-(0[1-9]|1[0-2])$/.exec(trimmed);
  if (canonicalMonth) return trimmed;
  const canonicalQuarter = /^(20\d{2}|2100)-Q([1-4])$/i.exec(trimmed);
  if (canonicalQuarter?.[1] && canonicalQuarter[2]) return `${canonicalQuarter[1]}-Q${canonicalQuarter[2]}`;
  const canonicalYear = /^(20\d{2}|2100)$/.exec(trimmed);
  if (canonicalYear) return trimmed;

  // Quarter patterns: Q3/2026, Q03/2026, 00/Q3/2026, Quy 3/2026, Quy III/2026, Quy 3 nam 2026
  const qNum = /(?:^|\/|\s)(?:q|quy\s*)0?([1-4])(?:\s*\/\s*|\s+nam\s+|\s*-\s*)(20\d{2}|2100)\b/.exec(folded);
  if (qNum?.[1] && qNum[2]) {
    return `${qNum[2]}-Q${qNum[1]}`;
  }
  const qRoman = /quy\s+(iv|iii|ii|i)(?:\s*\/\s*|\s+nam\s+|\s*-\s*)(20\d{2}|2100)\b/.exec(folded);
  if (qRoman?.[1] && qRoman[2]) {
    const q = ROMAN_QUARTER[qRoman[1]];
    if (q) return `${qRoman[2]}-Q${q}`;
  }

  // Annual patterns: 00/CN/2026, CN/2026, Nam 2026
  const annual = /(?:^|\/|\s)(?:cn|nam)(?:\s*\/\s*|\s+)(20\d{2}|2100)\b/.exec(folded);
  if (annual?.[1]) return annual[1];

  // TCT eTax annual format: 00/00/2026
  const dmyZero = /^00\/00\/(20\d{2}|2100)$/.exec(trimmed);
  if (dmyZero?.[1]) return dmyZero[1];

  // TCT eTax monthly format: 00/09/2026 or DD/MM/YYYY
  const dmy = /^(\d{2})\/(\d{2})\/(20\d{2}|2100)$/.exec(trimmed);
  if (dmy?.[2] && dmy[3]) {
    const monthNum = Number.parseInt(dmy[2], 10);
    if (monthNum >= 1 && monthNum <= 12) return `${dmy[3]}-${dmy[2]}`;
  }

  // MM/YYYY or Thang MM/YYYY or Thang MM nam YYYY
  const my = /(?:^|thang\s+)0?(1[0-2]|[1-9])(?:\s*\/\s*|\s+nam\s+|\s*-\s*)(20\d{2}|2100)\b/.exec(folded);
  if (my?.[1] && my[2]) {
    return `${my[2]}-${my[1].padStart(2, '0')}`;
  }

  return null;
}

function normalizeTaxCode(raw: string | null): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/\s+/g, '');
  if (/^\d{12}$/.test(cleaned)) return cleaned;
  const match = /^(\d{10})(?:-?(\d{3}))?$/.exec(cleaned);
  if (!match?.[1]) return null;
  return match[2] ? `${match[1]}-${match[2]}` : match[1];
}

// ---------------------------------------------------------------------------
// Safe non-XXE single-pass XML scanner (zero DOCTYPE, zero external entities)
// ---------------------------------------------------------------------------

interface XmlNode {
  tag: string;
  tagLower: string;
  text: string;
  children: XmlNode[];
}

const FORBIDDEN_DTD_RE = /<!\s*(?:DOCTYPE|ENTITY|ELEMENT|ATTLIST|NOTATION)\b/i;

function decodeSafeXmlEntities(raw: string): string {
  if (!raw.includes('&')) return raw;
  return raw.replace(/&(?:#x([0-9a-fA-F]{1,6})|#(\d{1,7})|(amp|lt|gt|quot|apos));/g, (full, hex, dec, named) => {
    if (named === 'amp') return '&';
    if (named === 'lt') return '<';
    if (named === 'gt') return '>';
    if (named === 'quot') return '"';
    if (named === 'apos') return "'";
    const codePoint = hex ? Number.parseInt(hex, 16) : Number.parseInt(dec, 10);
    if (
      !Number.isFinite(codePoint) ||
      codePoint <= 0 ||
      codePoint > 0x10ffff ||
      (codePoint >= 0xd800 && codePoint <= 0xdfff)
    ) {
      return '';
    }
    return String.fromCodePoint(codePoint);
  });
}

function stripNamespacePrefix(name: string): string {
  const colon = name.indexOf(':');
  return colon >= 0 ? name.slice(colon + 1) : name;
}

function parseSafeXmlTree(xml: string): { ok: true; root: XmlNode } | { ok: false; error: string } {
  const byteLength = Buffer.byteLength(xml, 'utf8');
  if (byteLength === 0) return { ok: false, error: 'XML payload is empty' };
  if (byteLength > GNT_MAX_XML_BYTES) {
    return { ok: false, error: `XML payload exceeds ${GNT_MAX_XML_BYTES} bytes limit` };
  }
  if (xml.includes('\u0000')) {
    return { ok: false, error: 'XML payload contains illegal NUL byte' };
  }
  if (FORBIDDEN_DTD_RE.test(xml)) {
    return { ok: false, error: 'XML DOCTYPE/ENTITY declarations are rejected for XXE safety' };
  }

  // Strip optional UTF-8 BOM.
  const src = xml.charCodeAt(0) === 0xfeff ? xml.slice(1) : xml;
  const len = src.length;
  let pos = 0;
  let nodeCount = 0;
  const stack: XmlNode[] = [];
  let root: XmlNode | null = null;

  while (pos < len) {
    const lt = src.indexOf('<', pos);
    if (lt === -1) {
      // Trailing text outside root: must be whitespace only.
      if (stack.length > 0) return { ok: false, error: 'Malformed XML: unclosed element' };
      if (src.slice(pos).trim().length > 0) return { ok: false, error: 'Malformed XML: trailing content' };
      break;
    }

    if (lt > pos && stack.length > 0) {
      const parent = stack[stack.length - 1];
      if (parent && parent.text.length < 4_000) {
        parent.text += decodeSafeXmlEntities(src.slice(pos, lt)).slice(0, 4_000 - parent.text.length);
      }
    }

    // Comment <!-- ... -->
    if (src.startsWith('<!--', lt)) {
      const end = src.indexOf('-->', lt + 4);
      if (end === -1) return { ok: false, error: 'Malformed XML: unclosed comment' };
      pos = end + 3;
      continue;
    }

    // Processing instruction <? ... ?>
    if (src.startsWith('<?', lt)) {
      const end = src.indexOf('?>', lt + 2);
      if (end === -1) return { ok: false, error: 'Malformed XML: unclosed processing instruction' };
      pos = end + 2;
      continue;
    }

    // CDATA <![CDATA[ ... ]]>
    if (src.startsWith('<![CDATA[', lt)) {
      const end = src.indexOf(']]>', lt + 9);
      if (end === -1) return { ok: false, error: 'Malformed XML: unclosed CDATA section' };
      const parent = stack[stack.length - 1];
      if (parent && parent.text.length < 4_000) {
        parent.text += src.slice(lt + 9, end).slice(0, 4_000 - parent.text.length);
      }
      pos = end + 3;
      continue;
    }

    // Reject any other <! declaration.
    if (src.startsWith('<!', lt)) {
      return { ok: false, error: 'Unsupported XML declaration rejected' };
    }

    // Find closing '>' respecting quoted attribute values.
    let gt = -1;
    let quote: string | null = null;
    for (let i = lt + 1; i < len; i += 1) {
      const ch = src[i];
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        gt = i;
        break;
      }
    }
    if (gt === -1) return { ok: false, error: 'Malformed XML: unclosed tag' };

    const inner = src.slice(lt + 1, gt).trim();
    if (!inner) return { ok: false, error: 'Malformed XML: empty tag' };

    // Closing tag </Tag>
    if (inner.startsWith('/')) {
      const closeName = stripNamespacePrefix(inner.slice(1).trim()).toLowerCase();
      const top = stack.pop();
      if (!top || top.tagLower !== closeName) {
        return { ok: false, error: `Malformed XML: mismatched closing tag </${closeName.slice(0, 60)}>` };
      }
      pos = gt + 1;
      continue;
    }

    const selfClosing = inner.endsWith('/');
    const header = selfClosing ? inner.slice(0, -1).trim() : inner;
    let nameEnd = 0;
    while (nameEnd < header.length && !/\s/.test(header[nameEnd] ?? '')) {
      nameEnd += 1;
    }
    const rawTag = header.slice(0, nameEnd);
    if (!/^[A-Za-z_][A-Za-z0-9_.:-]*$/.test(rawTag)) {
      return { ok: false, error: 'Malformed XML: invalid element name' };
    }

    nodeCount += 1;
    if (nodeCount > GNT_MAX_XML_NODES) {
      return { ok: false, error: `XML node count exceeds ${GNT_MAX_XML_NODES} limit` };
    }
    if (stack.length >= GNT_MAX_XML_DEPTH) {
      return { ok: false, error: `XML nesting depth exceeds ${GNT_MAX_XML_DEPTH} limit` };
    }

    const tag = stripNamespacePrefix(rawTag);
    const node: XmlNode = {
      tag,
      tagLower: tag.toLowerCase(),
      text: '',
      children: [],
    };

    if (stack.length === 0) {
      if (root !== null) return { ok: false, error: 'Malformed XML: multiple root elements' };
      root = node;
    } else {
      stack[stack.length - 1]?.children.push(node);
    }

    if (!selfClosing) {
      stack.push(node);
    }
    pos = gt + 1;
  }

  if (stack.length > 0 || !root) {
    return { ok: false, error: 'Malformed XML: incomplete document' };
  }
  return { ok: true, root };
}

function collectNodesByTags(root: XmlNode, tagSet: ReadonlySet<string>): XmlNode[] {
  const out: XmlNode[] = [];
  const queue: XmlNode[] = [root];
  let head = 0;
  while (head < queue.length) {
    const current = queue[head++];
    if (!current) break;
    if (tagSet.has(current.tagLower)) {
      out.push(current);
    }
    for (const child of current.children) {
      queue.push(child);
    }
  }
  return out;
}

function hasDescendantInTags(node: XmlNode, tagSet: ReadonlySet<string>): boolean {
  const queue: XmlNode[] = [...node.children];
  let head = 0;
  while (head < queue.length) {
    const current = queue[head++];
    if (!current) break;
    if (tagSet.has(current.tagLower)) return true;
    for (const child of current.children) {
      queue.push(child);
    }
  }
  return false;
}

function findFirstText(
  root: XmlNode,
  candidateTags: readonly string[],
  excludedSubtrees?: ReadonlySet<string>,
): string | null {
  const tagSet = new Set(candidateTags.map((t) => t.toLowerCase()));
  const queue: XmlNode[] = [root];
  let head = 0;
  const foundByTag = new Map<string, string>();
  while (head < queue.length) {
    const current = queue[head++];
    if (!current) break;
    if (current !== root && excludedSubtrees?.has(current.tagLower)) {
      continue;
    }
    if (tagSet.has(current.tagLower) && !foundByTag.has(current.tagLower)) {
      const val = current.text.trim();
      if (val.length > 0) foundByTag.set(current.tagLower, val.slice(0, 500));
    }
    for (const child of current.children) {
      queue.push(child);
    }
  }
  for (const tag of candidateTags) {
    const val = foundByTag.get(tag.toLowerCase());
    if (val) return val;
  }
  return null;
}

function clampWarnings(warnings: readonly string[]): string[] {
  return warnings.slice(0, 50).map((w) => w.slice(0, 500));
}

function buildEmptyGntResult(sourceFormat: 'xml' | 'pdf_text', warnings: string[]): GntReceiptParseResult {
  return {
    recognized: false,
    sourceFormat,
    receiptNumber: null,
    paymentDate: null,
    amount: null,
    currency: 'VND',
    taxpayerTaxCode: null,
    taxpayerName: null,
    treasuryName: null,
    bankName: null,
    subcode: null,
    taxType: null,
    taxTypeLabel: null,
    suggestedReturnKind: null,
    taxPeriod: null,
    items: [],
    confidence: 'low',
    warnings: clampWarnings(warnings),
  };
}

function computeConfidence(fields: {
  recognized: boolean;
  receiptNumber: string | null;
  paymentDate: string | null;
  amount: string | null;
  subcode: string | null;
  hasMismatch: boolean;
}): GntParseConfidence {
  if (!fields.recognized) return 'low';
  const count = [fields.receiptNumber, fields.paymentDate, fields.amount, fields.subcode].filter(Boolean).length;
  if (count === 4 && !fields.hasMismatch) return 'high';
  if (count >= 2) return 'medium';
  return 'low';
}

// Explicit GNT-specific markers only (excludes generic envelope HSoThueDTu shared with HTKK financial statements).
const GNT_XML_MARKER_TAGS = new Set([
  'giaynoptien',
  'gnt',
  'chungtunoptien',
  'ndunggnt',
  'ctietnoptien',
  'chitietnoptien',
  'tieumuc',
  'mandkt',
  'matieumuc',
  'ndkt',
  'tenkbnn',
  'khobac',
]);

const GNT_ITEM_CONTAINER_TAGS = new Set([
  'ctietnoptien',
  'chitietnoptien',
  'bkctiet',
  'dongctiet',
  'khoannop',
  'ndktitem',
  'chitiet',
  'dong',
  'item',
]);

/**
 * Deterministically parses Vietnamese eTax / TCT GNT XML receipt using a safe non-XXE parser.
 */
export function parseGntReceiptXml(xml: string): GntReceiptParseResult {
  const parsed = parseSafeXmlTree(xml);
  if (!parsed.ok) {
    return buildEmptyGntResult('xml', [parsed.error]);
  }

  const root = parsed.root;
  const warnings: string[] = [];

  // Verify GNT XML markers so arbitrary XML (e.g. e-invoice <HDon>) is not misread as GNT.
  const allMarkerNodes = collectNodesByTags(root, GNT_XML_MARKER_TAGS);
  const isEInvoice = root.tagLower === 'hdon' || collectNodesByTags(root, new Set(['hdon'])).length > 0;
  if (allMarkerNodes.length === 0 || (isEInvoice && collectNodesByTags(root, new Set(['giaynoptien', 'gnt', 'tieumuc', 'mandkt'])).length === 0)) {
    return buildEmptyGntResult('xml', ['XML does not contain Vietnamese GNT (Giay nop tien vao NSNN) elements']);
  }

  const receiptNumber =
    findFirstText(
      root,
      ['soChungTu', 'soCT', 'maThamChieu', 'soGNT', 'soThamChieu', 'soGiaoDich', 'soThongBao', 'soTBao'],
      GNT_ITEM_CONTAINER_TAGS,
    )?.slice(0, 120) ?? null;

  const rawDate = findFirstText(
    root,
    ['ngayNop', 'ngayLap', 'ngayChungTu', 'ngayCT', 'ngayGiaoDich', 'ngayHachToan', 'ngayNopTien', 'ngay'],
    GNT_ITEM_CONTAINER_TAGS,
  );
  const paymentDate = rawDate ? parseGntDate(rawDate) : null;
  if (rawDate && !paymentDate) {
    warnings.push(`Could not parse payment date "${rawDate.slice(0, 40)}"`);
  }

  const rawTaxCode = findFirstText(
    root,
    ['mst', 'maSoThue', 'mstNNT', 'mstNguoiNop', 'mstNguoiNopThue'],
    GNT_ITEM_CONTAINER_TAGS,
  );
  const taxpayerTaxCode = normalizeTaxCode(rawTaxCode);
  if (rawTaxCode && !taxpayerTaxCode) {
    warnings.push('Taxpayer tax code (MST) format is invalid');
  }

  const taxpayerName =
    findFirstText(root, ['tenNNT', 'tenNguoiNop', 'tenNguoiNopThue', 'nguoiNopThue'], GNT_ITEM_CONTAINER_TAGS)?.slice(0, 200) ?? null;
  const treasuryName =
    findFirstText(root, ['tenKBNN', 'tenKhoBac', 'khoBac', 'tenCQThu', 'coQuanThu'], GNT_ITEM_CONTAINER_TAGS)?.slice(0, 200) ?? null;
  const bankName =
    findFirstText(root, ['tenNHTrichNo', 'nganHangTrichNo', 'tenNganHang', 'tenNH', 'nganHang'], GNT_ITEM_CONTAINER_TAGS)?.slice(0, 200) ?? null;

  const rawCurrency = findFirstText(root, ['loaiTien', 'maNT', 'dvtte', 'currency'], GNT_ITEM_CONTAINER_TAGS);
  const currency = rawCurrency && /^[A-Z]{3}$/i.test(rawCurrency.trim()) ? rawCurrency.trim().toUpperCase() : 'VND';

  const headerPeriodRaw = findFirstText(root, ['kyThue', 'kyTinhThue'], GNT_ITEM_CONTAINER_TAGS);
  const headerPeriod = headerPeriodRaw ? normalizeGntTaxPeriod(headerPeriodRaw) : null;

  // Parse leaf budget subcode line items only so parent wrappers (<BKCTiet><CTietNopTien>...) never double-count item #1.
  const containerNodes = collectNodesByTags(root, GNT_ITEM_CONTAINER_TAGS).filter(
    (node) => !hasDescendantInTags(node, GNT_ITEM_CONTAINER_TAGS),
  );
  const items: GntSubcodeItem[] = [];
  let truncated = false;

  for (const container of containerNodes) {
    const rawSubcode = findFirstText(container, ['tieuMuc', 'maNDKT', 'maTieuMuc', 'ndkt', 'subcode']);
    const rawItemAmount = findFirstText(container, ['soTien', 'soTienVND', 'soTienNop', 'soTienNT', 'amount']);
    if (!rawSubcode && !rawItemAmount) continue;

    const subcodeDigits = rawSubcode?.replace(/\D/g, '') ?? '';
    if (subcodeDigits.length > 20) {
      warnings.push(`Budget subcode "${subcodeDigits.slice(0, 20)}..." exceeds 20 digits and was skipped`);
      continue;
    }
    const itemAmountVal = rawItemAmount ? parseGntAmount(rawItemAmount) : null;
    if (!subcodeDigits || !itemAmountVal || itemAmountVal.isZero()) {
      continue;
    }

    if (items.length >= GNT_MAX_ITEMS) {
      truncated = true;
      warnings.push(`Item count exceeded maximum limit of ${GNT_MAX_ITEMS}`);
      break;
    }

    const info = lookupGntSubcode(subcodeDigits);
    if (info.taxType === 'other') {
      warnings.push(`Unrecognized budget subcode "${subcodeDigits}"; verify tax type manually`);
    }
    const itemPeriodRaw = findFirstText(container, ['kyThue', 'kyTinhThue']);
    const itemPeriod = (itemPeriodRaw ? normalizeGntTaxPeriod(itemPeriodRaw) : null) ?? headerPeriod;
    const chapterRaw = findFirstText(container, ['maChuong', 'chuong']);
    const chapterCode = chapterRaw ? chapterRaw.replace(/\D/g, '').slice(0, 10) || null : null;
    const description = findFirstText(container, ['noiDung', 'ndungKT', 'tenTieuMuc', 'dienGiai'])?.slice(0, 300) ?? null;

    items.push({
      subcode: info.subcode,
      taxType: info.taxType,
      taxTypeLabel: info.label,
      suggestedReturnKind: info.suggestedReturnKind,
      chapterCode,
      taxPeriod: itemPeriod,
      amount: canonicalDecimal(itemAmountVal),
      description,
    });
  }

  // Fallback for flat GNT XML where subcode & amount sit directly under root without an item wrapper.
  if (items.length === 0) {
    const flatSubcode = findFirstText(root, ['tieuMuc', 'maNDKT', 'maTieuMuc', 'ndkt', 'subcode'])?.replace(/\D/g, '') ?? '';
    if (flatSubcode.length > 20) {
      warnings.push(`Budget subcode "${flatSubcode.slice(0, 20)}..." exceeds 20 digits and was skipped`);
    } else {
      const flatAmountRaw = findFirstText(root, ['soTien', 'soTienVND', 'soTienNop', 'tongTien', 'tongSoTien']);
      const flatAmountVal = flatAmountRaw ? parseGntAmount(flatAmountRaw) : null;
      if (flatSubcode && flatAmountVal && !flatAmountVal.isZero()) {
        const info = lookupGntSubcode(flatSubcode);
        if (info.taxType === 'other') {
          warnings.push(`Unrecognized budget subcode "${flatSubcode}"; verify tax type manually`);
        }
        const chapterRaw = findFirstText(root, ['maChuong', 'chuong']);
        items.push({
          subcode: info.subcode,
          taxType: info.taxType,
          taxTypeLabel: info.label,
          suggestedReturnKind: info.suggestedReturnKind,
          chapterCode: chapterRaw ? chapterRaw.replace(/\D/g, '').slice(0, 10) || null : null,
          taxPeriod: headerPeriod,
          amount: canonicalDecimal(flatAmountVal),
          description: findFirstText(root, ['noiDung', 'ndungKT', 'tenTieuMuc', 'dienGiai'])?.slice(0, 300) ?? null,
        });
      }
    }
  }

  // Compute and cross-check total amount via strict decimal.js (header total excludes item containers).
  const headerTotalTags =
    items.length > 0
      ? ['tongTien', 'tongSoTien', 'tongCong', 'tongSoTienNop']
      : ['tongTien', 'tongSoTien', 'tongCong', 'tongSoTienNop', 'soTienNop'];
  const headerTotalRaw = findFirstText(root, headerTotalTags, GNT_ITEM_CONTAINER_TAGS);
  const headerTotalVal = headerTotalRaw ? parseGntAmount(headerTotalRaw) : null;
  let totalAmount: string | null = null;
  let hasAmountMismatch = false;

  if (items.length > 0) {
    let sumItems: DecimalValue = new Decimal(0);
    for (const item of items) {
      sumItems = sumItems.plus(new Decimal(item.amount));
    }
    if (headerTotalVal && !headerTotalVal.isZero() && !sumItems.equals(headerTotalVal)) {
      hasAmountMismatch = true;
      warnings.push(
        `Header total (${canonicalDecimal(headerTotalVal)}) differs from sum of subcode items (${canonicalDecimal(sumItems)}); verify before saving`,
      );
    }
    totalAmount = headerTotalVal && !headerTotalVal.isZero() ? canonicalDecimal(headerTotalVal) : canonicalDecimal(sumItems);
  } else if (headerTotalVal && !headerTotalVal.isZero()) {
    totalAmount = canonicalDecimal(headerTotalVal);
  }

  const primary = items[0] ?? null;
  const taxPeriod = primary?.taxPeriod ?? headerPeriod;

  if (!receiptNumber) warnings.push('Receipt number (So chung tu / Ma tham chieu) was not found');
  if (!paymentDate) warnings.push('Payment date (Ngay nop) was not found');
  if (!totalAmount) warnings.push('Payment amount was not found');
  if (!primary) warnings.push('Budget subcode (Tieu muc) was not found');

  const recognized = Boolean(receiptNumber || paymentDate || totalAmount || primary);
  const confidence = computeConfidence({
    recognized,
    receiptNumber,
    paymentDate,
    amount: totalAmount,
    subcode: primary?.subcode ?? null,
    hasMismatch: hasAmountMismatch || truncated,
  });

  return {
    recognized,
    sourceFormat: 'xml',
    receiptNumber,
    paymentDate,
    amount: totalAmount,
    currency,
    taxpayerTaxCode,
    taxpayerName,
    treasuryName,
    bankName,
    subcode: primary?.subcode ?? null,
    taxType: primary?.taxType ?? null,
    taxTypeLabel: primary?.taxTypeLabel ?? null,
    suggestedReturnKind: primary?.suggestedReturnKind ?? null,
    taxPeriod,
    items,
    confidence,
    warnings: clampWarnings(warnings),
  };
}

// ---------------------------------------------------------------------------
// Extracted PDF Text Parser for Vietnamese GNT Receipts
// ---------------------------------------------------------------------------

const GNT_PDF_MARKERS = [
  'giay nop tien vao ngan sach nha nuoc',
  'giay nop tien vao nsnn',
  'c1-02/ns',
  'thong tu 84/2016',
  'thong tu 19/2021',
  'kho bac nha nuoc',
  'ma ndkt',
  'tieu muc',
  'ma chuong',
  'nop ngan sach nha nuoc',
];

function extractAfterLabel(lines: readonly string[], labelRes: readonly RegExp[]): string | null {
  for (const line of lines) {
    for (const re of labelRes) {
      const m = re.exec(line);
      if (m?.[1]) {
        const val = m[1].trim();
        if (val.length > 0) return val;
      }
    }
  }
  return null;
}

/**
 * Deterministically parses extracted PDF text of a Vietnamese GNT tax payment receipt.
 */
export function parseGntReceiptPdfText(rawText: string): GntReceiptParseResult {
  const warnings: string[] = [];
  if (!rawText || rawText.trim().length < 20) {
    return buildEmptyGntResult('pdf_text', ['PDF text is empty or too short']);
  }

  let truncated = false;
  let boundedText = rawText;
  if (boundedText.length > GNT_MAX_TEXT_CHARS) {
    truncated = true;
    boundedText = boundedText.slice(0, GNT_MAX_TEXT_CHARS);
    warnings.push(`Input text exceeded ${GNT_MAX_TEXT_CHARS} characters and was truncated`);
  }

  const rawLines = boundedText.split(/\r?\n/);
  if (rawLines.length > GNT_MAX_LINES) {
    truncated = true;
    warnings.push(`Input exceeded ${GNT_MAX_LINES} lines and was truncated`);
  }
  const boundedRawLines = rawLines.slice(0, GNT_MAX_LINES);
  if (boundedRawLines.some((line) => line.length > GNT_MAX_LINE_CHARS)) {
    truncated = true;
    warnings.push(`One or more lines exceeded ${GNT_MAX_LINE_CHARS} characters and were truncated`);
  }
  const lines = boundedRawLines
    .map((line) => line.slice(0, GNT_MAX_LINE_CHARS).trim())
    .filter(Boolean);

  const foldedAll = foldAscii(lines.slice(0, 120).join(' '));
  const markerHits = GNT_PDF_MARKERS.filter((kw) => foldedAll.includes(kw)).length;
  if (markerHits < 2) {
    return buildEmptyGntResult('pdf_text', ['PDF text does not match Vietnamese GNT (Giay nop tien vao NSNN) format']);
  }

  // Receipt number (So chung tu / Ma tham chieu / So GNT).
  const receiptRaw = extractAfterLabel(lines, [
    /(?:Số\s*chứng\s*từ|So\s*chung\s*tu|Số\s*CT|So\s*CT|Mã\s*tham\s*chiếu|Ma\s*tham\s*chieu|Số\s*GNT|So\s*GNT|Số\s*giao\s*dịch|So\s*giao\s*dich)\s*[:#-]?\s*([A-Za-z0-9._/-]{3,80})/i,
  ]);
  const receiptNumber = receiptRaw ? receiptRaw.slice(0, 120) : null;

  // Payment date (Ngay nop / Ngay lap / Ngay chung tu / Ngay DD thang MM nam YYYY).
  let paymentDate: string | null = null;
  const dateRaw = extractAfterLabel(lines, [
    /(?:Ngày\s*nộp(?:\s*tiền)?|Ngay\s*nop(?:\s*tien)?|Ngày\s*lập|Ngay\s*lap|Ngày\s*chứng\s*từ|Ngay\s*chung\s*tu|Ngày\s*giao\s*dịch|Ngay\s*giao\s*dich)\s*[:#-]?\s*([0-9]{1,4}[/.-][0-9]{1,2}[/.-][0-9]{2,4})/i,
  ]);
  if (dateRaw) {
    paymentDate = parseGntDate(dateRaw);
  }
  if (!paymentDate) {
    for (const line of lines.slice(0, 60)) {
      const wordsDate = parseGntDate(line);
      if (wordsDate) {
        paymentDate = wordsDate;
        break;
      }
    }
  }

  // Taxpayer MST (supports 10-digit MST, 12-digit personal ID, and 13-digit branch MST with or without hyphen).
  const mstRaw = extractAfterLabel(lines, [
    /(?:Mã\s*số\s*thuế|Ma\s*so\s*thue|\bMST\b)\s*[:#-]?\s*(\d{12}|\d{10}(?:-?\d{3})?)(?!\d)/i,
  ]);
  const taxpayerTaxCode = normalizeTaxCode(mstRaw);

  // Taxpayer name.
  const taxpayerName =
    extractAfterLabel(lines, [
      /(?:Người\s*nộp\s*thuế|Nguoi\s*nop\s*thue|Tên\s*người\s*nộp\s*thuế|Ten\s*nguoi\s*nop\s*thue)\s*[:#-]?\s*([^\n|]{2,180})/i,
    ])?.slice(0, 200) ?? null;

  // Treasury name (Kho bac Nha nuoc / Co quan thu).
  const treasuryName =
    extractAfterLabel(lines, [
      /(?:Kho\s*bạc\s*Nhà\s*nước|Kho\s*bac\s*Nha\s*nuoc|\bKBNN\b|Chuyển\s*cho\s*KBNN|Chuyen\s*cho\s*KBNN|Cơ\s*quan\s*quản\s*lý\s*thu|Co\s*quan\s*quan\s*ly\s*thu)\s*[:#-]?\s*([^\n|]{2,180})/i,
    ])?.slice(0, 200) ?? null;

  // Bank name (Ngan hang trich no / NHTM).
  const bankName =
    extractAfterLabel(lines, [
      /(?:Ngân\s*hàng\s*(?:trích\s*nợ|nộp\s*tiền|ủy\s*nhiệm\s*thu|phục\s*vụ)?|Ngan\s*hang\s*(?:trich\s*no|nop\s*tien|uy\s*nhiem\s*thu|phuc\s*vu)?|Tại\s*ngân\s*hàng|Tai\s*ngan\s*hang)\s*[:#-]?\s*([^\n|]{2,180})/i,
    ])?.slice(0, 200) ?? null;

  // Global tax period fallback if printed in header.
  const headerPeriodRaw = extractAfterLabel(lines, [
    /(?:Kỳ\s*thuế|Ky\s*thue|Kỳ\s*tính\s*thuế|Ky\s*tinh\s*thue)\s*[:#-]?\s*([^\n|;]{2,40})/i,
  ]);
  const headerPeriod = headerPeriodRaw ? normalizeGntTaxPeriod(headerPeriodRaw) : null;

  // Extract budget subcode items from tabular or labeled rows.
  const items: GntSubcodeItem[] = [];

  const KNOWN_SUBCODE_SET = new Set(Object.keys(GNT_SUBCODE_TABLE));
  const LABELED_SUBCODE_RE = /(?:Tiểu\s*mục|Tieu\s*muc|Mã\s*NDKT|Ma\s*NDKT|\bNDKT\b)\s*[:#-]?\s*(\d{4})\b/i;

  for (const line of lines) {
    const labeledMatch = LABELED_SUBCODE_RE.exec(line);
    // Only accept an unlabeled subcode when it occupies a standalone table cell (pipe/tab delimited)
    // so incidental 4-digit numbers in free-text descriptions never create phantom items.
    let cellSubcode: string | null = null;
    if (!labeledMatch && (line.includes('|') || line.includes('\t'))) {
      const cells = line.split(/[|\t]/).map((c) => c.trim());
      cellSubcode = cells.find((c) => KNOWN_SUBCODE_SET.has(c)) ?? null;
    }
    const subcode = labeledMatch?.[1] ?? cellSubcode ?? null;
    if (!subcode) continue;

    // Extract rightmost valid amount on this line. On pipe/tab-delimited table rows, inspect the rightmost
    // numeric cell directly so valid small payments (< 10,000 without thousands separators) are preserved.
    const tokens = line.split(/[|\t\s]+/).filter(Boolean);
    let itemAmount: DecimalValue | null = null;
    if (line.includes('|') || line.includes('\t')) {
      const cells = line.split(/[|\t]/).map((c) => c.trim()).filter(Boolean);
      for (let i = cells.length - 1; i >= 0; i -= 1) {
        const cell = cells[i] ?? '';
        if (cell === subcode) continue;
        if (/^(?:20\d{2}|2100)$/.test(cell)) continue;
        const parsedCell = parseGntAmount(cell);
        if (parsedCell && !parsedCell.isZero()) {
          itemAmount = parsedCell;
          break;
        }
      }
    }
    if (!itemAmount) {
      for (let i = tokens.length - 1; i >= 0; i -= 1) {
        const tok = tokens[i] ?? '';
        if (tok === subcode) continue;
        if (/^(?:VND|VNĐ|đ|₫)$/i.test(tok)) continue;
        const parsedAmt = parseGntAmount(tok);
        if (parsedAmt && !parsedAmt.isZero()) {
          const hasSep = tok.includes('.') || tok.includes(',');
          if (hasSep || parsedAmt.greaterThanOrEqualTo(10_000) || tok.length >= 5) {
            itemAmount = parsedAmt;
            break;
          }
        }
      }
    }

    // Extract explicit period token on the same line (skip bare years and full calendar dates DD/MM/YYYY with DD != 00).
    let linePeriod: string | null = null;
    for (const tok of tokens) {
      if (/^(20\d{2}|2100)$/.test(tok)) continue;
      const dmyCheck = /^(\d{2})\/(\d{2})\/(20\d{2}|2100)$/.exec(tok);
      if (dmyCheck && dmyCheck[1] !== '00') continue;
      const p = normalizeGntTaxPeriod(tok);
      if (p) {
        linePeriod = p;
        break;
      }
    }
    if (!linePeriod) {
      const qMatch = /(?:Quý|Quy)\s*(?:IV|III|II|I|[1-4])(?:\s*[/-]\s*|\s+)(?:năm\s*)?(20\d{2}|2100)/i.exec(line);
      if (qMatch?.[0]) linePeriod = normalizeGntTaxPeriod(qMatch[0]);
    }
    if (!linePeriod) {
      const yearMatch = /(?:Năm|Nam|\bCN)(?:\s*[/-]\s*|\s+)(20\d{2}|2100)\b/i.exec(line);
      if (yearMatch?.[1]) linePeriod = yearMatch[1];
    }

    const chapterMatch = /(?:Chương|Chuong|Mã\s*chương|Ma\s*chuong)\s*[:#-]?\s*(\d{3})\b/i.exec(line);
    const chapterCode = chapterMatch?.[1] ?? null;

    if (itemAmount) {
      if (items.length >= GNT_MAX_ITEMS) {
        truncated = true;
        warnings.push(`Item count exceeded maximum limit of ${GNT_MAX_ITEMS}`);
        break;
      }
      const info = lookupGntSubcode(subcode);
      if (info.taxType === 'other') {
        warnings.push(`Unrecognized budget subcode "${subcode}"; verify tax type manually`);
      }
      items.push({
        subcode: info.subcode,
        taxType: info.taxType,
        taxTypeLabel: info.label,
        suggestedReturnKind: info.suggestedReturnKind,
        chapterCode,
        taxPeriod: linePeriod ?? headerPeriod,
        amount: canonicalDecimal(itemAmount),
        description: line.slice(0, 300),
      });
    }
  }

  // Extract total amount from explicit "Tong cong" / "Tong so tien" / "So tien" lines.
  let headerTotalVal: DecimalValue | null = null;
  for (const line of lines) {
    const folded = foldAscii(line);
    if (
      folded.includes('tong cong') ||
      folded.includes('tong so tien') ||
      folded.includes('tong tien') ||
      folded.startsWith('so tien:') ||
      folded.startsWith('so tien nop')
    ) {
      const tokens = line.split(/[|\t\s]+/).filter(Boolean);
      for (let i = tokens.length - 1; i >= 0; i -= 1) {
        const tok = tokens[i] ?? '';
        if (/^(?:VND|VNĐ|đ|₫)$/i.test(tok)) continue;
        const val = parseGntAmount(tok);
        if (val && !val.isZero()) {
          headerTotalVal = val;
          break;
        }
      }
      if (headerTotalVal) break;
    }
  }

  // If subcode appeared on one line (labeled or standalone table cell) and amount only on a total line, create a single item.
  if (items.length === 0 && headerTotalVal) {
    const fallbackSubcode =
      extractAfterLabel(lines, [LABELED_SUBCODE_RE]) ??
      lines
        .map((l) =>
          l.includes('|') || l.includes('\t')
            ? (l
                .split(/[|\t]/)
                .map((c) => c.trim())
                .find((c) => KNOWN_SUBCODE_SET.has(c)) ?? null)
            : null,
        )
        .find(Boolean) ??
      null;
    if (fallbackSubcode) {
      const info = lookupGntSubcode(fallbackSubcode);
      if (info.taxType === 'other') {
        warnings.push(`Unrecognized budget subcode "${info.subcode}"; verify tax type manually`);
      }
      items.push({
        subcode: info.subcode,
        taxType: info.taxType,
        taxTypeLabel: info.label,
        suggestedReturnKind: info.suggestedReturnKind,
        chapterCode: null,
        taxPeriod: headerPeriod,
        amount: canonicalDecimal(headerTotalVal),
        description: null,
      });
    }
  }

  let totalAmount: string | null = null;
  let hasAmountMismatch = false;
  if (items.length > 0) {
    let sumItems: DecimalValue = new Decimal(0);
    for (const item of items) {
      sumItems = sumItems.plus(new Decimal(item.amount));
    }
    if (headerTotalVal && !sumItems.equals(headerTotalVal)) {
      hasAmountMismatch = true;
      warnings.push(
        `Total amount (${canonicalDecimal(headerTotalVal)}) differs from sum of subcode items (${canonicalDecimal(sumItems)}); verify before saving`,
      );
    }
    totalAmount = headerTotalVal ? canonicalDecimal(headerTotalVal) : canonicalDecimal(sumItems);
  } else if (headerTotalVal) {
    totalAmount = canonicalDecimal(headerTotalVal);
  }

  const primary = items[0] ?? null;
  const taxPeriod = primary?.taxPeriod ?? headerPeriod;

  if (!receiptNumber) warnings.push('Receipt number (So chung tu / Ma tham chieu) was not found');
  if (!paymentDate) warnings.push('Payment date (Ngay nop) was not found');
  if (!totalAmount) warnings.push('Payment amount was not found');
  if (!primary) warnings.push('Budget subcode (Tieu muc) was not found');

  const recognized = Boolean(receiptNumber || paymentDate || totalAmount || primary);
  const confidence = computeConfidence({
    recognized,
    receiptNumber,
    paymentDate,
    amount: totalAmount,
    subcode: primary?.subcode ?? null,
    hasMismatch: hasAmountMismatch || truncated,
  });

  return {
    recognized,
    sourceFormat: 'pdf_text',
    receiptNumber,
    paymentDate,
    amount: totalAmount,
    currency: 'VND',
    taxpayerTaxCode,
    taxpayerName,
    treasuryName,
    bankName,
    subcode: primary?.subcode ?? null,
    taxType: primary?.taxType ?? null,
    taxTypeLabel: primary?.taxTypeLabel ?? null,
    suggestedReturnKind: primary?.suggestedReturnKind ?? null,
    taxPeriod,
    items,
    confidence,
    warnings: clampWarnings(warnings),
  };
}
