// SPDX-License-Identifier: AGPL-3.0-only
// Pure TypeScript VNACCS customs declaration parser (.xml, .xlsx, .csv, structured).
// Zero external XML/ZIP libraries: uses a strict single-pass non-XXE XML scanner and a
// bounded central-directory ZIP reader (via caller-supplied inflateRaw) to safely handle
// untrusted uploads. All money math uses decimal.js, never JS numbers (Refs #13836).
import { createHash } from 'node:crypto';
import {
  CUSTOMS_MAX_DECLARATIONS,
  CUSTOMS_MAX_FILE_BYTES,
  CUSTOMS_MAX_HS_LINES,
  canonicalVnaccsDeclarationKey,
  isCalendarDate,
  zVnaccsDeclaration,
  type CustomsDirection,
  type CustomsHsLine,
  type CustomsParseTotals,
  type CustomsSourceFormat,
  type VnaccsDeclaration,
} from '@ludy/kernel-contract';
import { Decimal, type DecimalValue } from '@ludy/l10n-vn';
import { AMOUNT_LIMIT } from './money.ts';
import { vatPeriod } from './vat-return.ts';

export const VNACCS_MAX_ROWS = 5_000;
export const VNACCS_MAX_COLS = 64;
export const VNACCS_MAX_XML_NODES = 120_000;
export const VNACCS_MAX_XML_DEPTH = 48;
export const VNACCS_MAX_ZIP_ENTRIES = 200;
export const VNACCS_MAX_ZIP_ENTRY_BYTES = 16 * 1024 * 1024;
export const VNACCS_MAX_ZIP_TOTAL_BYTES = 32 * 1024 * 1024;
export const VNACCS_MAX_ZIP_RATIO = 200;

const HEADER_VS_LINES_TOLERANCE_VND = new Decimal(10);
const CIF_CONVERSION_TOLERANCE_VND = new Decimal(100);
const FORBIDDEN_DTD_RE = /<!\s*(?:DOCTYPE|ENTITY|ELEMENT|ATTLIST|NOTATION)\b/i;
const FORMULA_TRIGGER_RE = /^[=+\-@\t\r]/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const CURRENCY_RE = /^[A-Z]{3}$/;
const TAX_CODE_RE = /^(?:\d{10}(?:-\d{3})?|\d{12})$/;
const HS_CODE_RE = /^\d{4,12}$/;
const VI_INT_THOUSANDS_RE = /^\d{1,3}(?:\.\d{3})+$/;
const INTL_BOTH_RE = /^[1-9]\d{0,2}(?:,\d{3})+\.\d{1,10}$/;
const VN_BOTH_RE = /^[1-9]\d{0,2}(?:\.\d{3})+,\d{1,10}$/;
const DOT_GROUPED_RE = /^[1-9]\d{0,2}(?:\.\d{3})+$/;
const COMMA_GROUPED_RE = /^[1-9]\d{0,2}(?:,\d{3})+$/;
const DOT_DECIMAL_RE = /^\d{1,16}\.\d{1,10}$/;
const COMMA_DECIMAL_RE = /^\d{1,16},\d{1,10}$/;
const PLAIN_INT_RE = /^\d{1,16}$/;

export const VNACCS_IMPORT_CODES: ReadonlySet<string> = new Set([
  'a11', 'a12', 'a21', 'a31', 'a41', 'a42', 'a43', 'a44',
  'e11', 'e13', 'e15', 'e21', 'e23', 'e31', 'e33', 'e41',
  'g11', 'g12', 'g13', 'g14', 'g51', 'h11', 'c11', 'c21',
]);

export const VNACCS_EXPORT_CODES: ReadonlySet<string> = new Set([
  'b11', 'b12', 'b13',
  'e42', 'e52', 'e54', 'e56', 'e62', 'e82',
  'g21', 'g22', 'g23', 'g24', 'g61', 'h21', 'c12', 'c22',
]);

export type CustomsParseErrorCode =
  | 'UNSUPPORTED_FORMAT'
  | 'PAYLOAD_TOO_LARGE'
  | 'XXE_FORBIDDEN'
  | 'INVALID_XML'
  | 'ZIP_SECURITY_VIOLATION'
  | 'MISSING_REQUIRED_FIELD'
  | 'INVALID_DATE'
  | 'INVALID_MONEY'
  | 'INVALID_EXCHANGE_RATE'
  | 'INVALID_CURRENCY'
  | 'INVALID_TAX_CODE'
  | 'TENANT_TAX_CODE_MISMATCH'
  | 'DUPLICATE_DECLARATION'
  | 'OUT_OF_PERIOD'
  | 'EMPTY_DECLARATION';

export class CustomsParseError extends Error {
  readonly code: CustomsParseErrorCode;

  constructor(code: CustomsParseErrorCode, message: string) {
    super(message);
    this.name = 'CustomsParseError';
    this.code = code;
  }
}

export type CustomsNumberLocale = 'auto' | 'vi' | 'en';
export type CustomsOutOfPeriodPolicy = 'reject' | 'skip';

export interface StructuredCustomsHsLineInput {
  readonly lineNo?: number | undefined;
  readonly hsCode?: string | undefined;
  readonly description?: string | undefined;
  readonly quantity?: string | undefined;
  readonly unit?: string | undefined;
  readonly originCountry?: string | undefined;
  readonly cifForeign?: string | undefined;
  readonly cifVnd?: string | undefined;
  readonly importDutyRatePct?: string | undefined;
  readonly importDutyVnd?: string | undefined;
  readonly sctRatePct?: string | undefined;
  readonly sctVnd?: string | undefined;
  readonly envTaxVnd?: string | undefined;
  readonly vatRatePct?: string | undefined;
  readonly importVatVnd?: string | undefined;
}

export interface StructuredCustomsDeclarationInput {
  readonly declarationNo?: string | undefined;
  readonly direction?: string | undefined;
  readonly clearanceDate?: string | undefined;
  readonly registrationDate?: string | undefined;
  readonly importerTaxCode?: string | undefined;
  readonly supplierName?: string | undefined;
  readonly customsOfficeCode?: string | undefined;
  readonly currencyCode?: string | undefined;
  readonly customsExchangeRate?: string | undefined;
  readonly cifForeign?: string | undefined;
  readonly cifVnd?: string | undefined;
  readonly importDutyVnd?: string | undefined;
  readonly sctVnd?: string | undefined;
  readonly envTaxVnd?: string | undefined;
  readonly importVatVnd?: string | undefined;
  readonly hsLines?: readonly StructuredCustomsHsLineInput[] | undefined;
}

export type VnaccsCustomsInputSource =
  | {
      readonly kind: 'file';
      readonly filename: string;
      readonly content: string | Uint8Array;
      readonly mimeType?: string | undefined;
    }
  | {
      readonly kind: 'structured';
      readonly filename?: string | undefined;
      readonly declarations: readonly StructuredCustomsDeclarationInput[];
    };

export interface ParseVnaccsCustomsOptions {
  readonly orgId: string;
  readonly legalEntityId?: string | undefined;
  readonly period: string;
  readonly clientTaxCode?: string | undefined;
  readonly numberLocale?: CustomsNumberLocale | undefined;
  readonly outOfPeriodPolicy?: CustomsOutOfPeriodPolicy | undefined;
  readonly sheetName?: string | undefined;
  readonly sheetIndex?: number | undefined;
  readonly maxBytes?: number | undefined;
  readonly inflateRaw?: ((data: Uint8Array, options: { maxOutputLength: number }) => Uint8Array) | undefined;
}

export interface VnaccsCustomsParseResult {
  readonly declarations: readonly VnaccsDeclaration[];
  readonly skippedOutOfPeriodCount: number;
  readonly totals: CustomsParseTotals;
  readonly warnings: readonly string[];
}

// ---------------------------------------------------------------------------
// Text, tax code, date, and strict decimal.js helpers
// ---------------------------------------------------------------------------

/**
 * Strips control characters and neutralizes spreadsheet formula-injection prefixes
 * (`=`, `+`, `-`, `@`, tab, CR) with a leading apostrophe.
 */
export function sanitizeCustomsText(raw: string, maxLength = 300): string {
  const cleaned = raw.replace(CONTROL_CHAR_RE, '').trim();
  if (!cleaned) return '';
  const trimmedStart = cleaned.trimStart();
  const neutralized =
    FORMULA_TRIGGER_RE.test(cleaned) || FORMULA_TRIGGER_RE.test(trimmedStart)
      ? `'${cleaned}`
      : cleaned;
  return neutralized.length <= maxLength
    ? neutralized
    : neutralized.slice(0, maxLength).trimEnd();
}

function foldLabel(raw: string): string {
  return raw
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/gi, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function canonical(value: DecimalValue): string {
  return value.isZero() ? '0' : value.toFixed();
}

function roundVnd(value: DecimalValue): DecimalValue {
  return value.toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
}

function normalizeTaxCode(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const unwrapped = unwrapNumericHint(raw, 'auto');
  let cleaned = unwrapped.text.replace(/[\s.]/g, '').trim();
  if (!cleaned) return undefined;
  // Excel numeric cells strip the leading zero from 10-digit Vietnamese tax codes (e.g. 0101234564 -> 101234564).
  if (unwrapped.locale === 'en' && /^\d{9}$/.test(cleaned)) {
    cleaned = `0${cleaned}`;
  }
  if (!TAX_CODE_RE.test(cleaned)) {
    throw new CustomsParseError('INVALID_TAX_CODE', `Invalid Vietnamese tax code "${sanitizeCustomsText(unwrapped.text, 40)}"`);
  }
  return cleaned;
}

const NUMERIC_TAG = '\u0001num:';

function unwrapNumericHint(raw: string, locale: CustomsNumberLocale): { text: string; locale: CustomsNumberLocale } {
  if (raw.startsWith(NUMERIC_TAG)) {
    return { text: raw.slice(NUMERIC_TAG.length), locale: 'en' };
  }
  return { text: raw, locale };
}

function parseLocaleDecimal(raw: string, locale: CustomsNumberLocale, currencyCode: string, fieldName: string): DecimalValue {
  const unwrapped = unwrapNumericHint(raw, locale);
  locale = unwrapped.locale;
  const compact = unwrapped.text
    .trim()
    .replace(/[\s\u00a0\u202f]+/g, '')
    .replace(/(?:VND|USD|EUR|JPY|CNY|KRW|GBP|SGD|AUD|THB|VNĐ|đ|₫)$/i, '');
  if (/^\d+(?:\.\d+)?[eE][+-]?\d{1,3}$/.test(compact)) {
    const sci = new Decimal(compact);
    if (!sci.isFinite() || sci.isNegative() || sci.greaterThanOrEqualTo(AMOUNT_LIMIT)) {
      throw new CustomsParseError('INVALID_MONEY', `Out-of-range value "${sanitizeCustomsText(raw, 40)}" for ${fieldName}`);
    }
    return sci;
  }
  if (!compact || compact.length > 36 || /[a-zA-Z]/.test(compact)) {
    throw new CustomsParseError('INVALID_MONEY', `Invalid numeric value "${sanitizeCustomsText(raw, 40)}" for ${fieldName}`);
  }
  if (compact.startsWith('-')) {
    throw new CustomsParseError('INVALID_MONEY', `Negative value is not allowed for ${fieldName}`);
  }
  if (compact.startsWith('+')) {
    throw new CustomsParseError('INVALID_MONEY', `Leading plus sign is not allowed for ${fieldName}`);
  }

  const hasDot = compact.includes('.');
  const hasComma = compact.includes(',');
  let normalized: string | null = null;

  if (hasDot && hasComma) {
    const lastDot = compact.lastIndexOf('.');
    const lastComma = compact.lastIndexOf(',');
    if (lastDot > lastComma && INTL_BOTH_RE.test(compact)) {
      normalized = compact.replace(/,/g, '');
    } else if (lastComma > lastDot && VN_BOTH_RE.test(compact)) {
      normalized = compact.replace(/\./g, '').replace(',', '.');
    }
  } else if (hasDot) {
    if (locale === 'vi' && DOT_GROUPED_RE.test(compact)) {
      normalized = compact.replace(/\./g, '');
    } else if (locale === 'en' && DOT_DECIMAL_RE.test(compact)) {
      normalized = compact;
    } else if (locale === 'auto') {
      const zeroDecCurrency = currencyCode === 'VND' || currencyCode === 'JPY' || currencyCode === 'KRW';
      const multiDotThousands = /^\d{1,3}(?:\.\d{3}){2,}$/.test(compact);
      if (DOT_GROUPED_RE.test(compact) && (zeroDecCurrency || multiDotThousands)) {
        normalized = compact.replace(/\./g, '');
      } else if (DOT_DECIMAL_RE.test(compact)) {
        normalized = compact;
      }
    } else if (DOT_DECIMAL_RE.test(compact)) {
      normalized = compact;
    }
  } else if (hasComma) {
    if (locale === 'en' && COMMA_GROUPED_RE.test(compact)) {
      normalized = compact.replace(/,/g, '');
    } else if (locale === 'vi' && COMMA_DECIMAL_RE.test(compact)) {
      normalized = compact.replace(',', '.');
    } else if (locale === 'auto') {
      if (COMMA_GROUPED_RE.test(compact)) {
        normalized = compact.replace(/,/g, '');
      } else if (COMMA_DECIMAL_RE.test(compact)) {
        normalized = compact.replace(',', '.');
      }
    }
  } else if (PLAIN_INT_RE.test(compact)) {
    normalized = compact;
  }

  if (normalized === null) {
    throw new CustomsParseError('INVALID_MONEY', `Ambiguous or malformed number "${sanitizeCustomsText(raw, 40)}" for ${fieldName}`);
  }
  const value = new Decimal(normalized);
  if (!value.isFinite() || value.isNegative() || value.greaterThanOrEqualTo(AMOUNT_LIMIT)) {
    throw new CustomsParseError('INVALID_MONEY', `Out-of-range value "${sanitizeCustomsText(raw, 40)}" for ${fieldName}`);
  }
  return value;
}

function parseOptionalMoney(
  raw: string | undefined,
  locale: CustomsNumberLocale,
  currencyCode: string,
  fieldName: string,
): DecimalValue | undefined {
  if (!raw || raw.trim() === '') return undefined;
  const trimmed = raw.trim();
  if (/^-{1,2}$/.test(trimmed)) {
    throw new CustomsParseError('INVALID_MONEY', `Invalid placeholder "${trimmed}" for ${fieldName}`);
  }
  return parseLocaleDecimal(trimmed, locale, currencyCode, fieldName);
}

const LOW_UNIT_CURRENCIES: ReadonlySet<string> = new Set([
  'VND', 'JPY', 'KRW', 'IDR', 'CLP', 'HUF', 'LAK', 'KHR', 'IRR',
]);

function parsePositiveRate(raw: string | undefined, currencyCode: string, locale: CustomsNumberLocale): DecimalValue {
  if (currencyCode === 'VND' && (!raw || raw.trim() === '')) {
    return new Decimal(1);
  }
  if (!raw || raw.trim() === '') {
    throw new CustomsParseError('INVALID_EXCHANGE_RATE', `Non-VND declaration (${currencyCode}) requires a positive customsExchangeRate`);
  }
  const unwrapped = unwrapNumericHint(raw.trim(), locale);
  const trimmed = unwrapped.text;
  const isLowUnitCommaDecimal =
    unwrapped.locale === 'auto' &&
    currencyCode !== 'VND' &&
    LOW_UNIT_CURRENCIES.has(currencyCode) &&
    /^\d{1,3},\d{3}$/.test(trimmed);
  const effectiveLocale: CustomsNumberLocale = isLowUnitCommaDecimal
    ? 'vi'
    : unwrapped.locale === 'auto' && VI_INT_THOUSANDS_RE.test(trimmed) && !LOW_UNIT_CURRENCIES.has(currencyCode)
      ? 'vi'
      : unwrapped.locale;
  const parsed = parseLocaleDecimal(trimmed, effectiveLocale, effectiveLocale === 'vi' ? 'VND' : 'USD', 'customsExchangeRate');
  if (!parsed.isPositive() || parsed.isZero()) {
    throw new CustomsParseError('INVALID_EXCHANGE_RATE', 'Customs exchange rate must be greater than zero');
  }
  if (currencyCode === 'VND' && !parsed.equals(1)) {
    throw new CustomsParseError('INVALID_EXCHANGE_RATE', `VND declaration must use exchange rate 1 (got ${canonical(parsed)})`);
  }
  return parsed;
}

function parseOptionalPct(raw: string | undefined, locale: CustomsNumberLocale, fieldName: string): DecimalValue | undefined {
  if (!raw || raw.trim() === '') return undefined;
  const cleaned = raw.replace(/%/g, '').trim();
  if (!cleaned) return undefined;
  const val = parseLocaleDecimal(cleaned, locale, 'USD', fieldName);
  if (val.greaterThan(1000)) {
    throw new CustomsParseError('INVALID_MONEY', `Tax rate percentage ${canonical(val)} out of valid range for ${fieldName}`);
  }
  return val;
}

function parseCustomsDate(raw: string | undefined, fieldName: string): string | undefined {
  if (!raw || raw.trim() === '') return undefined;
  const text = raw.trim();
  const compact = /^(\d{4})(\d{2})(\d{2})$/.exec(text);
  if (compact?.[1] && compact[2] && compact[3]) {
    const iso = `${compact[1]}-${compact[2]}-${compact[3]}`;
    if (isCalendarDate(iso)) return iso;
  }
  const isoMatch = /^(\d{4})-(\d{2})-(\d{2})(?:[T\s].*)?$/.exec(text);
  if (isoMatch?.[1] && isoMatch[2] && isoMatch[3]) {
    const iso = `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}`;
    if (isCalendarDate(iso)) return iso;
  }
  const vnMatch = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})(?:[T\s].*)?$/.exec(text);
  if (vnMatch?.[1] && vnMatch[2] && vnMatch[3]) {
    const iso = `${vnMatch[3]}-${vnMatch[2].padStart(2, '0')}-${vnMatch[1].padStart(2, '0')}`;
    if (isCalendarDate(iso)) return iso;
  }
  throw new CustomsParseError('INVALID_DATE', `Invalid calendar date "${sanitizeCustomsText(raw, 40)}" for ${fieldName}`);
}

function normalizeDirection(raw: string | undefined): { direction: CustomsDirection; typeCode?: string } {
  if (!raw || raw.trim() === '') return { direction: 'import' };
  const folded = foldLabel(raw);
  const token = folded.split(/\s+/)[0] ?? '';
  if (VNACCS_EXPORT_CODES.has(token)) return { direction: 'export', typeCode: token.toUpperCase() };
  if (VNACCS_IMPORT_CODES.has(token)) return { direction: 'import', typeCode: token.toUpperCase() };
  if (folded === 'export' || folded === 'xk' || folded.includes('xuat khau')) return { direction: 'export' };
  if (folded === 'import' || folded === 'nk' || folded.includes('nhap khau')) return { direction: 'import' };
  throw new CustomsParseError(
    'MISSING_REQUIRED_FIELD',
    `Unrecognized or ambiguous VNACCS declaration type "${sanitizeCustomsText(raw, 40)}"`,
  );
}

function normalizeCurrencyCode(raw: string | undefined): string {
  const cleaned = (raw ?? 'VND').trim().toUpperCase();
  if (!cleaned) return 'VND';
  if (!CURRENCY_RE.test(cleaned)) {
    throw new CustomsParseError('INVALID_CURRENCY', `Invalid ISO-4217 currency code "${sanitizeCustomsText(raw ?? '', 20)}"`);
  }
  return cleaned;
}

// ---------------------------------------------------------------------------
// Safe non-XXE single-pass XML scanner (zero DOCTYPE, zero external entities)
// ---------------------------------------------------------------------------

interface XmlNode {
  tag: string;
  tagLower: string;
  attrs: Map<string, string>;
  text: string;
  children: XmlNode[];
}

function decodeSafeEntities(raw: string): string {
  if (!raw.includes('&')) return raw;
  return raw.replace(/&(?:#x([0-9a-fA-F]{1,6})|#(\d{1,7})|(amp|lt|gt|quot|apos));/g, (_m, hex, dec, named) => {
    if (named === 'amp') return '&';
    if (named === 'lt') return '<';
    if (named === 'gt') return '>';
    if (named === 'quot') return '"';
    if (named === 'apos') return "'";
    const cp = hex ? Number.parseInt(hex, 16) : Number.parseInt(dec, 10);
    if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return '';
    return String.fromCodePoint(cp);
  });
}

function stripNs(name: string): string {
  const idx = name.indexOf(':');
  return idx >= 0 ? name.slice(idx + 1) : name;
}

const MAX_ATTR_TEXT_CHARS = 16_384;
const ATTR_NAME_CHAR_RE = /[A-Za-z0-9_.:-]/;
const ATTR_NAME_START_RE = /[A-Za-z_]/;

// Linear single-pass attribute scanner (O(n), zero ReDoS risk on malformed tags).
function parseAttributes(attrText: string): Map<string, string> {
  if (attrText.length > MAX_ATTR_TEXT_CHARS) {
    throw new CustomsParseError('INVALID_XML', 'XML tag attribute section exceeds length limit');
  }
  const attrs = new Map<string, string>();
  const len = attrText.length;
  let i = 0;
  let count = 0;

  while (i < len) {
    while (i < len && /\s/.test(attrText[i] ?? '')) i += 1;
    if (i >= len) break;
    if (!ATTR_NAME_START_RE.test(attrText[i] ?? '')) {
      throw new CustomsParseError('INVALID_XML', 'Malformed XML attribute name');
    }
    const nameStart = i;
    while (i < len && ATTR_NAME_CHAR_RE.test(attrText[i] ?? '')) i += 1;
    const rawName = attrText.slice(nameStart, i);
    while (i < len && /\s/.test(attrText[i] ?? '')) i += 1;
    if (attrText[i] !== '=') {
      throw new CustomsParseError('INVALID_XML', 'Malformed XML attribute missing "="');
    }
    i += 1;
    while (i < len && /\s/.test(attrText[i] ?? '')) i += 1;
    const quote = attrText[i];
    if (quote !== '"' && quote !== "'") {
      throw new CustomsParseError('INVALID_XML', 'Malformed XML attribute missing quotes');
    }
    i += 1;
    const valStart = i;
    while (i < len && attrText[i] !== quote) i += 1;
    if (i >= len) {
      throw new CustomsParseError('INVALID_XML', 'Malformed XML attribute unclosed quote');
    }
    if (count >= 64) {
      throw new CustomsParseError('INVALID_XML', 'XML element exceeds maximum attribute count (64)');
    }
    const rawVal = attrText.slice(valStart, i);
    i += 1;
    count += 1;
    attrs.set(stripNs(rawName), decodeSafeEntities(rawVal));
  }
  return attrs;
}

function parseSafeXml(xml: string, maxNodes = VNACCS_MAX_XML_NODES): XmlNode {
  if (!xml || xml.trim().length === 0) {
    throw new CustomsParseError('INVALID_XML', 'XML payload is empty');
  }
  if (xml.includes('\u0000')) {
    throw new CustomsParseError('INVALID_XML', 'XML payload contains illegal NUL byte');
  }
  if (FORBIDDEN_DTD_RE.test(xml)) {
    throw new CustomsParseError('XXE_FORBIDDEN', 'XML DOCTYPE/ENTITY declarations are rejected for security');
  }

  const src = xml.charCodeAt(0) === 0xfeff ? xml.slice(1) : xml;
  const len = src.length;
  let pos = 0;
  let nodeCount = 0;
  const stack: XmlNode[] = [];
  let root: XmlNode | null = null;

  while (pos < len) {
    const lt = src.indexOf('<', pos);
    if (lt === -1) {
      if (stack.length > 0) throw new CustomsParseError('INVALID_XML', 'Malformed XML: unclosed element');
      if (src.slice(pos).trim().length > 0) throw new CustomsParseError('INVALID_XML', 'Malformed XML: trailing text');
      break;
    }
    if (lt > pos && stack.length > 0) {
      const parent = stack[stack.length - 1];
      if (parent && parent.text.length < 16_000) {
        parent.text += decodeSafeEntities(src.slice(pos, lt)).slice(0, 16_000 - parent.text.length);
      }
    }
    if (src.startsWith('<!--', lt)) {
      const end = src.indexOf('-->', lt + 4);
      if (end === -1) throw new CustomsParseError('INVALID_XML', 'Malformed XML: unclosed comment');
      pos = end + 3;
      continue;
    }
    if (src.startsWith('<?', lt)) {
      const end = src.indexOf('?>', lt + 2);
      if (end === -1) throw new CustomsParseError('INVALID_XML', 'Malformed XML: unclosed processing instruction');
      pos = end + 2;
      continue;
    }
    if (src.startsWith('<![CDATA[', lt)) {
      const end = src.indexOf(']]>', lt + 9);
      if (end === -1) throw new CustomsParseError('INVALID_XML', 'Malformed XML: unclosed CDATA');
      const parent = stack[stack.length - 1];
      if (parent && parent.text.length < 16_000) {
        parent.text += src.slice(lt + 9, end).slice(0, 16_000 - parent.text.length);
      }
      pos = end + 3;
      continue;
    }
    if (src.startsWith('<!', lt)) {
      throw new CustomsParseError('XXE_FORBIDDEN', 'Unsupported XML declaration rejected');
    }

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
    if (gt === -1) throw new CustomsParseError('INVALID_XML', 'Malformed XML: unclosed tag');

    const inner = src.slice(lt + 1, gt).trim();
    if (!inner) throw new CustomsParseError('INVALID_XML', 'Malformed XML: empty tag');

    if (inner.startsWith('/')) {
      const closeName = stripNs(inner.slice(1).trim()).toLowerCase();
      const top = stack.pop();
      if (!top || top.tagLower !== closeName) {
        throw new CustomsParseError('INVALID_XML', `Malformed XML: mismatched closing tag </${closeName.slice(0, 40)}>`);
      }
      pos = gt + 1;
      continue;
    }

    const selfClosing = inner.endsWith('/');
    const header = selfClosing ? inner.slice(0, -1).trim() : inner;
    let nameEnd = 0;
    while (nameEnd < header.length && !/\s/.test(header[nameEnd] ?? '')) nameEnd += 1;
    const rawTag = header.slice(0, nameEnd);
    if (!/^[A-Za-z_][A-Za-z0-9_.:-]*$/.test(rawTag)) {
      throw new CustomsParseError('INVALID_XML', 'Malformed XML: invalid element name');
    }

    nodeCount += 1;
    if (nodeCount > maxNodes) {
      throw new CustomsParseError('INVALID_XML', `XML node count exceeds ${maxNodes} limit`);
    }
    if (stack.length >= VNACCS_MAX_XML_DEPTH) {
      throw new CustomsParseError('INVALID_XML', `XML nesting depth exceeds ${VNACCS_MAX_XML_DEPTH} limit`);
    }

    const tag = stripNs(rawTag);
    const node: XmlNode = {
      tag,
      tagLower: tag.toLowerCase(),
      attrs: nameEnd < header.length ? parseAttributes(header.slice(nameEnd)) : new Map(),
      text: '',
      children: [],
    };
    if (stack.length === 0) {
      if (root !== null) throw new CustomsParseError('INVALID_XML', 'Malformed XML: multiple root elements');
      root = node;
    } else {
      stack[stack.length - 1]?.children.push(node);
    }
    if (!selfClosing) stack.push(node);
    pos = gt + 1;
  }

  if (stack.length > 0 || !root) {
    throw new CustomsParseError('INVALID_XML', 'Malformed XML: incomplete document');
  }
  return root;
}

function collectNodes(root: XmlNode, tagLowerSet: ReadonlySet<string>): XmlNode[] {
  const out: XmlNode[] = [];
  const queue: XmlNode[] = [root];
  let head = 0;
  while (head < queue.length) {
    const node = queue[head++];
    if (!node) break;
    if (tagLowerSet.has(node.tagLower)) out.push(node);
    for (const child of node.children) queue.push(child);
  }
  return out;
}

function findText(node: XmlNode, candidates: readonly string[], excluded?: ReadonlySet<string>): string | undefined {
  const wanted = new Set(candidates.map((c) => c.toLowerCase()));
  const queue: XmlNode[] = [node];
  let head = 0;
  const found = new Map<string, string>();
  while (head < queue.length) {
    const curr = queue[head++];
    if (!curr) break;
    if (curr !== node && excluded?.has(curr.tagLower)) continue;
    if (wanted.has(curr.tagLower) && !found.has(curr.tagLower)) {
      const val = curr.text.trim();
      if (val) found.set(curr.tagLower, val);
    }
    for (const child of curr.children) queue.push(child);
  }
  for (const cand of candidates) {
    const v = found.get(cand.toLowerCase());
    if (v !== undefined) return v;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Bounded pure-TS ZIP reader for untrusted .xlsx files (zero external deps)
// ---------------------------------------------------------------------------

interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

function isZipMagic(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07)
  );
}

function readU16(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8);
}

function readU32(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] ?? 0) |
      ((bytes[offset + 1] ?? 0) << 8) |
      ((bytes[offset + 2] ?? 0) << 16) |
      ((bytes[offset + 3] ?? 0) << 24)) >>>
    0
  );
}

function isSafeZipEntryName(name: string): boolean {
  if (!name || name.includes('\0') || name.includes('\\')) return false;
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name)) return false;
  const parts = name.split('/');
  return parts.every((p) => p !== '..');
}

function readSafeZipEntries(bytes: Uint8Array, maxBytes: number): Map<string, ZipEntry> {
  if (bytes.byteLength > maxBytes) {
    throw new CustomsParseError('PAYLOAD_TOO_LARGE', `XLSX file exceeds ${maxBytes} bytes limit`);
  }
  if (bytes.byteLength < 22) {
    throw new CustomsParseError('ZIP_SECURITY_VIOLATION', 'Truncated or invalid XLSX archive');
  }
  const minOffset = Math.max(0, bytes.byteLength - 65557);
  let eocd = -1;
  for (let i = bytes.byteLength - 22; i >= minOffset; i -= 1) {
    if (readU32(bytes, i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd === -1) {
    throw new CustomsParseError('ZIP_SECURITY_VIOLATION', 'Missing ZIP end-of-central-directory record');
  }
  const disk = readU16(bytes, eocd + 4);
  const cdDisk = readU16(bytes, eocd + 6);
  const entryCount = readU16(bytes, eocd + 10);
  const cdSize = readU32(bytes, eocd + 12);
  const cdOffset = readU32(bytes, eocd + 16);
  if (disk !== 0 || cdDisk !== 0) {
    throw new CustomsParseError('ZIP_SECURITY_VIOLATION', 'Multi-disk ZIP archives are forbidden');
  }
  if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new CustomsParseError('ZIP_SECURITY_VIOLATION', 'ZIP64 archives are forbidden for customs uploads');
  }
  if (entryCount > VNACCS_MAX_ZIP_ENTRIES) {
    throw new CustomsParseError('ZIP_SECURITY_VIOLATION', `XLSX archive has too many entries (${entryCount} > ${VNACCS_MAX_ZIP_ENTRIES})`);
  }
  if (cdOffset + cdSize > eocd) {
    throw new CustomsParseError('ZIP_SECURITY_VIOLATION', 'Corrupt ZIP central directory bounds');
  }

  const maxTotalUncompressed = Math.min(
    VNACCS_MAX_ZIP_TOTAL_BYTES,
    Math.max(8 * 1024 * 1024, bytes.byteLength * VNACCS_MAX_ZIP_RATIO),
  );
  const entries = new Map<string, ZipEntry>();
  const decoder = new TextDecoder('utf-8', { fatal: false });
  let totalUncompressed = 0;
  let pos = cdOffset;

  for (let i = 0; i < entryCount; i += 1) {
    if (pos + 46 > cdOffset + cdSize || readU32(bytes, pos) !== 0x02014b50) {
      throw new CustomsParseError('ZIP_SECURITY_VIOLATION', 'Invalid ZIP central directory entry');
    }
    const flags = readU16(bytes, pos + 8);
    if ((flags & 0x01) !== 0) {
      throw new CustomsParseError('ZIP_SECURITY_VIOLATION', 'Encrypted XLSX archives are forbidden');
    }
    const method = readU16(bytes, pos + 10);
    if (method !== 0 && method !== 8) {
      throw new CustomsParseError('ZIP_SECURITY_VIOLATION', `Unsupported ZIP compression method ${method}`);
    }
    const compressedSize = readU32(bytes, pos + 20);
    const uncompressedSize = readU32(bytes, pos + 24);
    const nameLen = readU16(bytes, pos + 28);
    const extraLen = readU16(bytes, pos + 30);
    const commentLen = readU16(bytes, pos + 32);
    const extAttr = readU32(bytes, pos + 38);
    const localHeaderOffset = readU32(bytes, pos + 42);
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localHeaderOffset === 0xffffffff) {
      throw new CustomsParseError('ZIP_SECURITY_VIOLATION', 'ZIP64 entry sizes are forbidden');
    }
    if (pos + 46 + nameLen + extraLen + commentLen > cdOffset + cdSize) {
      throw new CustomsParseError('ZIP_SECURITY_VIOLATION', 'Truncated ZIP central directory metadata');
    }
    const fileType = (extAttr >>> 16) & 0xf000;
    if (fileType === 0xa000) {
      throw new CustomsParseError('ZIP_SECURITY_VIOLATION', 'Symlink entries are forbidden in XLSX archives');
    }
    const name = decoder.decode(bytes.subarray(pos + 46, pos + 46 + nameLen));
    if (!isSafeZipEntryName(name)) {
      throw new CustomsParseError('ZIP_SECURITY_VIOLATION', 'Unsafe path in XLSX archive');
    }
    if (entries.has(name)) {
      throw new CustomsParseError('ZIP_SECURITY_VIOLATION', `Duplicate entry "${name}" in XLSX archive`);
    }
    if (uncompressedSize > VNACCS_MAX_ZIP_ENTRY_BYTES) {
      throw new CustomsParseError('ZIP_SECURITY_VIOLATION', `Entry "${name}" exceeds uncompressed size cap`);
    }
    if (method === 0 && compressedSize !== uncompressedSize) {
      throw new CustomsParseError('ZIP_SECURITY_VIOLATION', `Stored entry "${name}" size mismatch`);
    }
    if (method === 8 && compressedSize === 0 && uncompressedSize > 0) {
      throw new CustomsParseError('ZIP_SECURITY_VIOLATION', `Deflated entry "${name}" has invalid zero compressed size`);
    }
    if (compressedSize > 0 && uncompressedSize / compressedSize > VNACCS_MAX_ZIP_RATIO) {
      throw new CustomsParseError('ZIP_SECURITY_VIOLATION', `Suspicious compression ratio on "${name}"`);
    }
    totalUncompressed += uncompressedSize;
    if (totalUncompressed > maxTotalUncompressed) {
      throw new CustomsParseError('ZIP_SECURITY_VIOLATION', 'XLSX archive exceeds uncompressed size limit');
    }
    entries.set(name, { name, method, compressedSize, uncompressedSize, localHeaderOffset });
    pos += 46 + nameLen + extraLen + commentLen;
  }

  return entries;
}

function readZipEntryBytes(
  archive: Uint8Array,
  entry: ZipEntry,
  inflateRaw?: (data: Uint8Array, options: { maxOutputLength: number }) => Uint8Array,
): Uint8Array {
  const lh = entry.localHeaderOffset;
  if (lh + 30 > archive.byteLength || readU32(archive, lh) !== 0x04034b50) {
    throw new CustomsParseError('ZIP_SECURITY_VIOLATION', `Invalid local header for "${entry.name}"`);
  }
  const flags = readU16(archive, lh + 6);
  if ((flags & 0x01) !== 0) {
    throw new CustomsParseError('ZIP_SECURITY_VIOLATION', 'Encrypted entry in XLSX archive');
  }
  const nameLen = readU16(archive, lh + 26);
  const extraLen = readU16(archive, lh + 28);
  const dataStart = lh + 30 + nameLen + extraLen;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > archive.byteLength) {
    throw new CustomsParseError('ZIP_SECURITY_VIOLATION', `Truncated data for "${entry.name}"`);
  }
  const raw = archive.subarray(dataStart, dataEnd);
  if (entry.method === 0) {
    if (raw.byteLength > VNACCS_MAX_ZIP_ENTRY_BYTES) {
      throw new CustomsParseError('ZIP_SECURITY_VIOLATION', `Entry "${entry.name}" exceeds size limit`);
    }
    return raw;
  }
  if (!inflateRaw) {
    throw new CustomsParseError('ZIP_SECURITY_VIOLATION', 'Deflated XLSX decompression requires an inflateRaw handler');
  }
  const cap = Math.min(VNACCS_MAX_ZIP_ENTRY_BYTES, Math.max(entry.uncompressedSize + 1024, 65_536));
  try {
    const inflated = inflateRaw(raw, { maxOutputLength: cap });
    return new Uint8Array(inflated.buffer, inflated.byteOffset, inflated.byteLength);
  } catch (error) {
    throw new CustomsParseError(
      'ZIP_SECURITY_VIOLATION',
      `Failed to safely inflate XLSX entry "${entry.name}": ${error instanceof Error ? error.message : 'corrupt stream'}`,
    );
  }
}

// ---------------------------------------------------------------------------
// Spreadsheet cell reader (.xlsx via safe ZIP+XML, .csv via bounded RFC4180)
// ---------------------------------------------------------------------------

interface TabularCell {
  readonly text: string;
  readonly isPercent?: boolean;
  readonly isNumeric?: boolean;
}

function colRefToIndex(ref: string): number {
  let letters = '';
  for (let i = 0; i < ref.length; i += 1) {
    const ch = ref.charCodeAt(i);
    if ((ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122)) letters += ref[i];
    else break;
  }
  let idx = 0;
  for (let i = 0; i < letters.length; i += 1) {
    idx = idx * 26 + (letters.toUpperCase().charCodeAt(i) - 64);
  }
  return idx > 0 ? idx - 1 : 0;
}

function excelSerialToIso(serial: string, date1904: boolean): string | undefined {
  if (!/^\d{1,6}(?:\.\d+)?$/.test(serial.trim())) return undefined;
  const days = Math.floor(Number(serial));
  if (!Number.isFinite(days) || days < 1 || days > 2958465) return undefined;
  const epochMs = date1904
    ? Date.UTC(1904, 0, 1)
    : Date.UTC(1899, 11, 30);
  const dt = new Date(epochMs + days * 86_400_000);
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  const iso = `${y}-${m}-${d}`;
  return isCalendarDate(iso) ? iso : undefined;
}

function isDateNumFmt(numFmtId: number, fmtCode: string | undefined): boolean {
  if ((numFmtId >= 14 && numFmtId <= 22) || (numFmtId >= 45 && numFmtId <= 47)) return true;
  if (!fmtCode) return false;
  const stripped = fmtCode.replace(/"[^"]*"/g, '').replace(/\\./g, '').toLowerCase();
  return /[yd]/.test(stripped) && /m/.test(stripped) && !stripped.includes('%');
}

function isPercentNumFmt(numFmtId: number, fmtCode: string | undefined): boolean {
  if (numFmtId === 9 || numFmtId === 10) return true;
  if (!fmtCode) return false;
  const stripped = fmtCode.replace(/"[^"]*"/g, '').replace(/\\./g, '');
  return stripped.includes('%');
}

function readXlsxRows(
  bytes: Uint8Array,
  options: {
    maxBytes: number;
    sheetName?: string | undefined;
    sheetIndex?: number | undefined;
    inflateRaw?: ((data: Uint8Array, options: { maxOutputLength: number }) => Uint8Array) | undefined;
  },
): TabularCell[][] {
  const entries = readSafeZipEntries(bytes, options.maxBytes);
  const decoder = new TextDecoder('utf-8');

  const readXml = (path: string): XmlNode | undefined => {
    const entry = entries.get(path);
    if (!entry) return undefined;
    return parseSafeXml(decoder.decode(readZipEntryBytes(bytes, entry, options.inflateRaw)));
  };

  // Shared strings
  const sharedStrings: string[] = [];
  const sst = readXml('xl/sharedStrings.xml');
  if (sst) {
    for (const si of sst.children) {
      if (si.tagLower !== 'si') continue;
      let buf = '';
      const walk = (n: XmlNode) => {
        if (buf.length >= MAX_XLSX_CELL_CHARS) return;
        if (n.tagLower === 't') buf += n.text;
        for (const c of n.children) {
          if (buf.length >= MAX_XLSX_CELL_CHARS) break;
          walk(c);
        }
      };
      walk(si);
      sharedStrings.push(buf.length > MAX_XLSX_CELL_CHARS ? buf.slice(0, MAX_XLSX_CELL_CHARS) : buf);
      if (sharedStrings.length > 50_000) break;
    }
  }

  // Styles: identify percent & date cellXfs
  const numFmts = new Map<number, string>();
  const styleKinds: Array<'percent' | 'date' | 'plain'> = [];
  const styles = readXml('xl/styles.xml');
  if (styles) {
    for (const nf of collectNodes(styles, new Set(['numfmt']))) {
      const id = Number(nf.attrs.get('numFmtId'));
      const code = nf.attrs.get('formatCode');
      if (Number.isInteger(id) && code) numFmts.set(id, code);
    }
    const cellXfs = collectNodes(styles, new Set(['cellxfs']))[0];
    if (cellXfs) {
      for (const xf of cellXfs.children) {
        if (xf.tagLower !== 'xf') continue;
        const id = Number(xf.attrs.get('numFmtId') ?? '0');
        const code = numFmts.get(id);
        if (isPercentNumFmt(id, code)) styleKinds.push('percent');
        else if (isDateNumFmt(id, code)) styleKinds.push('date');
        else styleKinds.push('plain');
      }
    }
  }

  // Workbook metadata & sheet target lookup
  const wb = readXml('xl/workbook.xml');
  if (!wb) {
    throw new CustomsParseError('ZIP_SECURITY_VIOLATION', 'XLSX archive is missing xl/workbook.xml');
  }
  const wbPr = collectNodes(wb, new Set(['workbookpr']))[0];
  const date1904 = wbPr ? wbPr.attrs.get('date1904') === '1' || wbPr.attrs.get('date1904') === 'true' : false;
  const sheetNodes = collectNodes(wb, new Set(['sheet']));
  if (sheetNodes.length === 0) {
    throw new CustomsParseError('EMPTY_DECLARATION', 'XLSX workbook contains no worksheets');
  }
  const chosenSheet = options.sheetName
    ? sheetNodes.find((s) => s.attrs.get('name') === options.sheetName)
    : sheetNodes[options.sheetIndex ?? 0];
  if (!chosenSheet) {
    throw new CustomsParseError('EMPTY_DECLARATION', `Worksheet not found in XLSX workbook`);
  }

  const relId = chosenSheet.attrs.get('id');
  let sheetPath = 'xl/worksheets/sheet1.xml';
  const rels = readXml('xl/_rels/workbook.xml.rels');
  if (rels && relId) {
    for (const rel of collectNodes(rels, new Set(['relationship']))) {
      if (rel.attrs.get('Id') === relId) {
        const target = rel.attrs.get('Target') ?? '';
        const cleaned = target.replace(/^\/+/, '');
        const candidate = cleaned.startsWith('xl/') ? cleaned : `xl/${cleaned}`;
        if (!isSafeZipEntryName(candidate)) {
          throw new CustomsParseError('ZIP_SECURITY_VIOLATION', 'Unsafe worksheet relationship target');
        }
        sheetPath = candidate;
        break;
      }
    }
  }

  const sheetXml = readXml(sheetPath);
  if (!sheetXml) {
    throw new CustomsParseError('EMPTY_DECLARATION', `Worksheet XML "${sheetPath}" missing`);
  }

  const rows: TabularCell[][] = [];
  for (const rowNode of collectNodes(sheetXml, new Set(['row']))) {
    if (rows.length >= VNACCS_MAX_ROWS) {
      throw new CustomsParseError('PAYLOAD_TOO_LARGE', `Worksheet exceeds ${VNACCS_MAX_ROWS} row limit`);
    }
    const row: TabularCell[] = [];
    for (const cell of rowNode.children) {
      if (cell.tagLower !== 'c') continue;
      const ref = cell.attrs.get('r') ?? '';
      const colIdx = ref ? colRefToIndex(ref) : row.length;
      if (colIdx >= VNACCS_MAX_COLS) continue;
      const cellType = cell.attrs.get('t') ?? '';
      const styleIdx = Number(cell.attrs.get('s') ?? '-1');
      const styleKind = styleIdx >= 0 ? styleKinds[styleIdx] : undefined;
      let text = '';
      let isPercent = false;
      let isNumeric = false;

      if (cellType === 'inlineStr') {
        const walk = (n: XmlNode) => {
          if (text.length >= MAX_XLSX_CELL_CHARS) return;
          if (n.tagLower === 't') text += n.text;
          for (const c of n.children) {
            if (text.length >= MAX_XLSX_CELL_CHARS) break;
            walk(c);
          }
        };
        walk(cell);
        if (text.length > MAX_XLSX_CELL_CHARS) text = text.slice(0, MAX_XLSX_CELL_CHARS);
      } else {
        const vNode = cell.children.find((c) => c.tagLower === 'v');
        const rawV = vNode?.text ?? '';
        if (cellType === 's') {
          const sIdx = Number(rawV);
          if (Number.isInteger(sIdx) && sIdx >= 0 && sIdx < sharedStrings.length) {
            text = sharedStrings[sIdx] ?? '';
          }
        } else if (cellType === 'b') {
          text = rawV === '1' ? 'true' : 'false';
        } else if (cellType === 'str') {
          text = rawV.length > MAX_XLSX_CELL_CHARS ? rawV.slice(0, MAX_XLSX_CELL_CHARS) : rawV;
        } else if (rawV) {
          if (styleKind === 'date') {
            text = excelSerialToIso(rawV, date1904) ?? rawV;
          } else if (styleKind === 'percent') {
            isPercent = true;
            isNumeric = true;
            text = normalizeRawExcelNumber(rawV);
          } else {
            isNumeric = true;
            text = normalizeRawExcelNumber(rawV);
          }
        }
      }

      while (row.length < colIdx) row.push({ text: '' });
      row[colIdx] = {
        text: text.trim(),
        ...(isPercent ? { isPercent: true } : {}),
        ...(isNumeric ? { isNumeric: true } : {}),
      };
    }
    if (row.some((c) => c.text !== '')) rows.push(row);
  }
  return rows;
}

function detectCsvDelimiter(src: string): ',' | ';' {
  let commas = 0;
  let semis = 0;
  let inQuotes = false;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') i += 1;
        else inQuotes = false;
      }
      continue;
    }
    if (ch === '"') inQuotes = true;
    else if (ch === ',') commas += 1;
    else if (ch === ';') semis += 1;
    else if (ch === '\n' || ch === '\r') break;
  }
  return semis > commas ? ';' : ',';
}

function parseCsvRows(text: string): TabularCell[][] {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const delimiter = detectCsvDelimiter(src);
  const rows: TabularCell[][] = [];
  let row: TabularCell[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      if (row.length < VNACCS_MAX_COLS) row.push({ text: field.trim() });
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i += 1;
      if (row.length < VNACCS_MAX_COLS) row.push({ text: field.trim() });
      field = '';
      if (row.some((c) => c.text !== '')) {
        rows.push(row);
        if (rows.length >= VNACCS_MAX_ROWS) {
          throw new CustomsParseError('PAYLOAD_TOO_LARGE', `CSV exceeds ${VNACCS_MAX_ROWS} row limit`);
        }
      }
      row = [];
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    if (row.length < VNACCS_MAX_COLS) row.push({ text: field.trim() });
    if (row.some((c) => c.text !== '')) rows.push(row);
  }
  return rows;
}

// ---------------------------------------------------------------------------
// Spreadsheet column synonym matching
// ---------------------------------------------------------------------------

type CustomsTableCol =
  | 'declarationNo'
  | 'direction'
  | 'clearanceDate'
  | 'registrationDate'
  | 'importerTaxCode'
  | 'supplierName'
  | 'customsOfficeCode'
  | 'currencyCode'
  | 'customsExchangeRate'
  | 'cifForeign'
  | 'cifVnd'
  | 'hsCode'
  | 'description'
  | 'quantity'
  | 'unit'
  | 'originCountry'
  | 'importDutyRatePct'
  | 'importDutyVnd'
  | 'sctRatePct'
  | 'sctVnd'
  | 'envTaxVnd'
  | 'vatRatePct'
  | 'importVatVnd';

const COLUMN_SYNONYMS: Readonly<Record<CustomsTableCol, readonly string[]>> = {
  declarationNo: ['so to khai', 'to khai', 'declaration no', 'declaration number', 'ma to khai'],
  direction: ['loai hinh', 'ma loai hinh', 'direction', 'type code'],
  clearanceDate: ['ngay thong quan', 'clearance date', 'ngay thuc nhap', 'ngay chap nhan'],
  registrationDate: ['ngay dang ky', 'registration date', 'ngay tk'],
  importerTaxCode: ['mst nguoi nhap khau', 'mst', 'ma so thue', 'importer tax code', 'tax code'],
  supplierName: ['ten doi tac', 'nha cung cap', 'nguoi xuat khau', 'supplier', 'exporter'],
  customsOfficeCode: ['ma chi cuc', 'chi cuc hai quan', 'customs office'],
  currencyCode: ['loai tien', 'nguyen te', 'ma nt', 'currency', 'currency code'],
  customsExchangeRate: ['ty gia', 'ty gia hai quan', 'exchange rate', 'customs rate', 'customs exchange rate'],
  cifForeign: ['tri gia nguyen te', 'gia cif nguyen te', 'cif foreign', 'cif usd'],
  cifVnd: ['tri gia tinh thue', 'tri gia cif vnd', 'gia tri cif', 'tri gia cif', 'cif vnd'],
  hsCode: ['ma hs', 'hs code', 'ma so hang hoa'],
  description: ['ten hang', 'mo ta hang hoa', 'mo ta', 'description'],
  quantity: ['so luong', 'quantity', 'qty'],
  unit: ['dvt', 'don vi tinh', 'unit'],
  originCountry: ['xuat xu', 'nuoc xuat xu', 'origin', 'origin country'],
  importDutyRatePct: ['thue suat nk', 'import duty rate'],
  importDutyVnd: ['thue nk', 'thue nhap khau', 'tien thue nk', 'import duty', 'tk 3333'],
  sctRatePct: ['thue suat ttdb', 'sct rate'],
  sctVnd: ['thue ttdb', 'tien thue ttdb', 'sct', 'import sct', 'tk 3332'],
  envTaxVnd: ['thue bvmt', 'tien thue bvmt', 'env tax', 'tk 33381'],
  vatRatePct: ['thue suat gtgt', 'thue suat vat', 'vat rate'],
  importVatVnd: [
    'thue gtgt nk',
    'thue gtgt hang nk',
    'thue gtgt',
    'tien thue gtgt',
    'tien thue gtgt nk',
    'thue vat nk',
    'tien thue vat',
    'tien thue vat nk',
    'import vat',
    'tk 33312',
  ],
};

const MAX_XLSX_CELL_CHARS = 2_000;
const HEADER_CURRENCY_SUFFIXES: ReadonlySet<string> = new Set(['vnd', 'dong', 'd']);

function stripHeaderCurrencySuffix(folded: string): string {
  if (!folded) return '';
  const tokens = folded.split(' ');
  while (tokens.length > 0 && HEADER_CURRENCY_SUFFIXES.has(tokens[tokens.length - 1] ?? '')) {
    tokens.pop();
  }
  return tokens.join(' ');
}

function matchColumn(header: string): CustomsTableCol | undefined {
  if (header.length > 200) return undefined;
  const exact = foldLabel(header);
  if (!exact) return undefined;
  const stripped = stripHeaderCurrencySuffix(exact);
  for (const [col, aliases] of Object.entries(COLUMN_SYNONYMS) as Array<[CustomsTableCol, readonly string[]]>) {
    if (aliases.includes(exact) || (stripped && stripped !== exact && aliases.includes(stripped))) return col;
  }
  return undefined;
}

function findHeaderRow(rows: readonly (readonly TabularCell[])[]): {
  headerIndex: number;
  colMap: Map<CustomsTableCol, number>;
} {
  const limit = Math.min(rows.length, 20);
  let bestIdx = -1;
  let bestMap = new Map<CustomsTableCol, number>();
  for (let i = 0; i < limit; i += 1) {
    const row = rows[i] ?? [];
    const candidate = new Map<CustomsTableCol, number>();
    for (let c = 0; c < row.length; c += 1) {
      const matched = matchColumn(row[c]?.text ?? '');
      if (matched && !candidate.has(matched)) candidate.set(matched, c);
    }
    if (candidate.has('declarationNo') && candidate.has('clearanceDate') && candidate.size > bestMap.size) {
      bestIdx = i;
      bestMap = candidate;
    }
  }
  if (bestIdx === -1) {
    throw new CustomsParseError(
      'MISSING_REQUIRED_FIELD',
      'Customs spreadsheet must contain declarationNo and clearanceDate headers within the first 20 rows',
    );
  }
  return { headerIndex: bestIdx, colMap: bestMap };
}

function normalizeRawExcelNumber(rawV: string): string {
  const trimmed = rawV.trim();
  if (!/^-?\d+(?:\.\d+)?(?:[eE][+-]?\d{1,3})?$/.test(trimmed)) return trimmed;
  try {
    const d = new Decimal(trimmed);
    if (!d.isFinite()) return trimmed;
    const rounded = d.toDecimalPlaces(10, Decimal.ROUND_HALF_UP);
    return rounded.isZero() ? '0' : rounded.toFixed();
  } catch {
    return trimmed;
  }
}

function normalizePercentCell(cell: TabularCell | undefined): string | undefined {
  if (!cell || !cell.text) return undefined;
  if (!cell.isPercent) return cell.text;
  if (!/^\d+(?:\.\d+)?$/.test(cell.text)) return cell.text;
  return canonical(new Decimal(cell.text).times(100));
}

function rowsToStructured(rows: readonly (readonly TabularCell[])[]): StructuredCustomsDeclarationInput[] {
  const { headerIndex, colMap } = findHeaderRow(rows);
  const headerRow = rows[headerIndex] ?? [];
  const mappedCols = new Set(colMap.values());
  const unmatchedTaxCols: string[] = [];
  for (let c = 0; c < headerRow.length; c += 1) {
    if (mappedCols.has(c)) continue;
    const rawHeader = headerRow[c]?.text.trim() ?? '';
    const folded = stripHeaderCurrencySuffix(foldLabel(rawHeader.length > 200 ? rawHeader.slice(0, 200) : rawHeader));
    if (!folded || !/\b(thue|tax|duty|tri gia|vat|gtgt|sct|ttdb|bvmt|cif)\b/.test(folded)) continue;
    if (/^(tong thue|tong tien thue|total tax|total taxes|total taxes vnd)$/.test(folded)) continue;
    const hasData = rows.slice(headerIndex + 1).some((r) => (r[c]?.text.trim() ?? '') !== '');
    if (hasData) unmatchedTaxCols.push(sanitizeCustomsText(rawHeader, 40));
  }
  if (unmatchedTaxCols.length > 0) {
    throw new CustomsParseError(
      'MISSING_REQUIRED_FIELD',
      `Unrecognized non-empty tax/value column(s): ${unmatchedTaxCols.join(', ')}`,
    );
  }
  const cellOf = (row: readonly TabularCell[], col: CustomsTableCol): TabularCell | undefined => {
    const idx = colMap.get(col);
    return idx === undefined ? undefined : row[idx];
  };
  const val = (row: readonly TabularCell[], col: CustomsTableCol): string | undefined => {
    const text = cellOf(row, col)?.text.trim();
    return text ? text : undefined;
  };

  const grouped = new Map<string, { header: StructuredCustomsDeclarationInput; lines: StructuredCustomsHsLineInput[] }>();
  const order: string[] = [];
  let lastDeclNo: string | null = null;

  for (let r = headerIndex + 1; r < rows.length; r += 1) {
    const row = rows[r] ?? [];
    const hsCode = val(row, 'hsCode');
    const explicitDeclNo = val(row, 'declarationNo');
    const clearanceVal = val(row, 'clearanceDate');
    const supplierCol = colMap.get('supplierName');
    const descCol = colMap.get('description');
    const isTotalRow =
      !hsCode &&
      !clearanceVal &&
      row.some((c, idx) => {
        if (idx === supplierCol || idx === descCol) return false;
        if (c.text.length > 40) return false;
        return /^(tong cong|tong|cong|total|grand total)$/.test(foldLabel(c.text));
      });
    if (isTotalRow) continue;
    let declNo = explicitDeclNo;
    if (!declNo) {
      if (hsCode) {
        if (!lastDeclNo) {
          throw new CustomsParseError(
            'MISSING_REQUIRED_FIELD',
            `HS line "${hsCode}" at row ${r + 1} has no declarationNo and no preceding declaration`,
          );
        }
        declNo = lastDeclNo;
      } else {
        const hasMoney =
          val(row, 'cifForeign') !== undefined ||
          val(row, 'cifVnd') !== undefined ||
          val(row, 'importDutyVnd') !== undefined ||
          val(row, 'sctVnd') !== undefined ||
          val(row, 'envTaxVnd') !== undefined ||
          val(row, 'importVatVnd') !== undefined;
        if (hasMoney) {
          throw new CustomsParseError(
            'MISSING_REQUIRED_FIELD',
            `Spreadsheet row ${r + 1} has monetary amounts but is missing both declarationNo and hsCode`,
          );
        }
        continue;
      }
    }
    lastDeclNo = declNo;
    const existing = grouped.get(declNo);
    const numStr = (col: CustomsTableCol): string | undefined => {
      const cell = cellOf(row, col);
      const t = cell?.text.trim();
      if (!t) return undefined;
      return cell?.isNumeric ? `${NUMERIC_TAG}${t}` : t;
    };
    const line: StructuredCustomsHsLineInput | null = hsCode
      ? {
          hsCode,
          description: val(row, 'description'),
          quantity: numStr('quantity'),
          unit: val(row, 'unit'),
          originCountry: val(row, 'originCountry'),
          cifForeign: numStr('cifForeign'),
          cifVnd: numStr('cifVnd'),
          importDutyRatePct: normalizePercentCell(cellOf(row, 'importDutyRatePct')),
          importDutyVnd: numStr('importDutyVnd'),
          sctRatePct: normalizePercentCell(cellOf(row, 'sctRatePct')),
          sctVnd: numStr('sctVnd'),
          envTaxVnd: numStr('envTaxVnd'),
          vatRatePct: normalizePercentCell(cellOf(row, 'vatRatePct')),
          importVatVnd: numStr('importVatVnd'),
        }
      : null;

    if (existing) {
      if (explicitDeclNo) {
        const checkSame = (field: keyof StructuredCustomsDeclarationInput, nextVal: string | undefined) => {
          const prevVal = existing.header[field];
          if (typeof prevVal === 'string' && nextVal !== undefined && prevVal !== nextVal) {
            throw new CustomsParseError(
              'DUPLICATE_DECLARATION',
              `Duplicate declarationNo "${declNo}" has conflicting ${String(field)} values ("${prevVal}" vs "${nextVal}")`,
            );
          }
        };
        checkSame('clearanceDate', val(row, 'clearanceDate'));
        checkSame('direction', val(row, 'direction'));
        checkSame('importerTaxCode', numStr('importerTaxCode'));
        checkSame('currencyCode', val(row, 'currencyCode'));
        checkSame('customsExchangeRate', numStr('customsExchangeRate'));
      }
      if (!line) {
        throw new CustomsParseError(
          'DUPLICATE_DECLARATION',
          `Duplicate header-only row for declarationNo "${declNo}"`,
        );
      }
      if (existing.lines.length >= CUSTOMS_MAX_HS_LINES) {
        throw new CustomsParseError('PAYLOAD_TOO_LARGE', `Declaration ${declNo} exceeds ${CUSTOMS_MAX_HS_LINES} HS lines`);
      }
      existing.lines.push(line);
      continue;
    }

    if (order.length >= CUSTOMS_MAX_DECLARATIONS) {
      throw new CustomsParseError('PAYLOAD_TOO_LARGE', `File exceeds ${CUSTOMS_MAX_DECLARATIONS} declarations limit`);
    }
    order.push(declNo);
    grouped.set(declNo, {
      header: {
        declarationNo: declNo,
        direction: val(row, 'direction'),
        clearanceDate: val(row, 'clearanceDate'),
        registrationDate: val(row, 'registrationDate'),
        importerTaxCode: numStr('importerTaxCode'),
        supplierName: val(row, 'supplierName'),
        customsOfficeCode: val(row, 'customsOfficeCode'),
        currencyCode: val(row, 'currencyCode'),
        customsExchangeRate: numStr('customsExchangeRate'),
        cifForeign: hsCode ? undefined : numStr('cifForeign'),
        cifVnd: hsCode ? undefined : numStr('cifVnd'),
        importDutyVnd: hsCode ? undefined : numStr('importDutyVnd'),
        sctVnd: hsCode ? undefined : numStr('sctVnd'),
        envTaxVnd: hsCode ? undefined : numStr('envTaxVnd'),
        importVatVnd: hsCode ? undefined : numStr('importVatVnd'),
      },
      lines: line ? [line] : [],
    });
  }

  return order.map((key) => {
    const item = grouped.get(key)!;
    return {
      ...item.header,
      ...(item.lines.length > 0 ? { hsLines: item.lines } : {}),
    };
  });
}

// ---------------------------------------------------------------------------
// VNACCS XML extraction
// ---------------------------------------------------------------------------

const DECL_CONTAINER_TAGS = new Set([
  'declaration',
  'tokhai',
  'tokhaihq',
  'tokhaichitiet',
  'vnaccsdeclaration',
  'ecusdeclaration',
  'ida',
  'eda',
]);

const HS_LINE_TAGS = new Set([
  'hsline',
  'item',
  'hanghoa',
  'donghang',
  'chitiet',
  'goodsitem',
  'commodity',
]);

const DECL_NO_TAGS = ['declarationNo', 'soToKhai', 'maToKhai', 'declarationNumber'] as const;

function collectDeclarationNodes(root: XmlNode, tagLowerSet: ReadonlySet<string>): XmlNode[] {
  const out: XmlNode[] = [];
  const walk = (node: XmlNode): boolean => {
    let foundDescendant = false;
    for (const child of node.children) {
      if (walk(child)) foundDescendant = true;
    }
    if (tagLowerSet.has(node.tagLower) && !foundDescendant) {
      if (findDirectOrShallowText(node, DECL_NO_TAGS, HS_LINE_TAGS) !== undefined) {
        out.push(node);
        return true;
      }
      const hasBodyFields =
        findDirectOrShallowText(
          node,
          ['clearanceDate', 'ngayThongQuan', 'cifVnd', 'tongTriGiaTinhThue', 'importVatVnd', 'tongThueGTGT'],
          HS_LINE_TAGS,
        ) !== undefined;
      if (hasBodyFields) {
        throw new CustomsParseError('MISSING_REQUIRED_FIELD', `XML declaration <${node.tag}> is missing declarationNo`);
      }
    }
    return foundDescendant;
  };
  walk(root);
  return out;
}

function findDirectOrShallowText(
  node: XmlNode,
  candidates: readonly string[],
  excluded?: ReadonlySet<string>,
): string | undefined {
  const wanted = new Set(candidates.map((c) => c.toLowerCase()));
  for (const child of node.children) {
    if (excluded?.has(child.tagLower)) continue;
    if (wanted.has(child.tagLower)) {
      const val = child.text.trim();
      if (val) return val;
    }
  }
  return findText(node, candidates, excluded);
}

function findDirectChildText(node: XmlNode, candidates: readonly string[]): string | undefined {
  const wanted = new Set(candidates.map((c) => c.toLowerCase()));
  for (const cand of candidates) {
    const target = cand.toLowerCase();
    for (const child of node.children) {
      if (child.tagLower === target && wanted.has(child.tagLower)) {
        const val = child.text.trim();
        if (val) return val;
      }
    }
  }
  return undefined;
}

function collectLeafHsLines(root: XmlNode, tagLowerSet: ReadonlySet<string>, maxLines: number): XmlNode[] {
  const out: XmlNode[] = [];
  const walk = (node: XmlNode): boolean => {
    let descendantMatched = false;
    for (const child of node.children) {
      if (walk(child)) descendantMatched = true;
    }
    const hasHs = findText(node, ['hsCode', 'maHS', 'maSoHangHoa']) !== undefined;
    const isLine = node !== root && tagLowerSet.has(node.tagLower) && hasHs;
    const hasLineAmountsWithoutHs =
      node !== root &&
      tagLowerSet.has(node.tagLower) &&
      !descendantMatched &&
      !hasHs &&
      findText(node, ['cifVnd', 'cifForeign', 'triGiaTinhThue', 'triGiaNT', 'importVatVnd', 'thueGTGT']) !== undefined;
    if (hasLineAmountsWithoutHs) {
      throw new CustomsParseError('MISSING_REQUIRED_FIELD', `XML goods line <${node.tag}> contains monetary amounts without an HS code`);
    }
    if (isLine && !descendantMatched) {
      if (out.length >= maxLines) {
        throw new CustomsParseError('PAYLOAD_TOO_LARGE', `Declaration exceeds ${maxLines} HS lines`);
      }
      out.push(node);
      return true;
    }
    return isLine || descendantMatched;
  };
  walk(root);
  return out;
}

function extractXmlDeclarations(xml: string): StructuredCustomsDeclarationInput[] {
  const root = parseSafeXml(xml);
  let declNodes = collectDeclarationNodes(root, DECL_CONTAINER_TAGS);
  if (declNodes.length === 0) {
    // Allow a single flat declaration root if declarationNo is present
    if (findDirectChildText(root, DECL_NO_TAGS)) {
      declNodes = [root];
    } else {
      throw new CustomsParseError('EMPTY_DECLARATION', 'No VNACCS declaration elements found in XML');
    }
  }
  if (declNodes.length > CUSTOMS_MAX_DECLARATIONS) {
    throw new CustomsParseError('PAYLOAD_TOO_LARGE', `XML exceeds ${CUSTOMS_MAX_DECLARATIONS} declarations limit`);
  }

  return declNodes.map((node) => {
    const lineNodes = collectLeafHsLines(node, HS_LINE_TAGS, CUSTOMS_MAX_HS_LINES);
    const strayHs = findText(node, ['hsCode', 'maHS', 'maSoHangHoa'], HS_LINE_TAGS);
    if (strayHs !== undefined) {
      throw new CustomsParseError(
        'MISSING_REQUIRED_FIELD',
        `XML contains HS code "${sanitizeCustomsText(strayHs, 24)}" outside a recognized goods line container`,
      );
    }
    const hsLines: StructuredCustomsHsLineInput[] = lineNodes.map((ln, idx) => ({
      lineNo: idx + 1,
      hsCode: findText(ln, ['hsCode', 'maHS', 'maSoHangHoa']),
      description: findText(ln, ['description', 'tenHang', 'moTa', 'moTaHangHoa']),
      quantity: findText(ln, ['quantity', 'soLuong', 'qty']),
      unit: findText(ln, ['unit', 'dvt', 'donViTinh']),
      originCountry: findText(ln, ['originCountry', 'xuatXu', 'nuocXuatXu', 'origin']),
      cifForeign: findText(ln, ['cifForeign', 'triGiaNT', 'triGiaNguyenTe']),
      cifVnd: findText(ln, ['cifVnd', 'triGiaTinhThue', 'triGiaVND', 'giaTriCIF']),
      importDutyRatePct: findText(ln, ['importDutyRatePct', 'thueSuatNK']),
      importDutyVnd: findText(ln, ['importDutyVnd', 'thueNK', 'tienThueNK', 'importDuty']),
      sctRatePct: findText(ln, ['sctRatePct', 'thueSuatTTDB']),
      sctVnd: findText(ln, ['sctVnd', 'thueTTDB', 'tienThueTTDB', 'sct']),
      envTaxVnd: findText(ln, ['envTaxVnd', 'thueBVMT', 'tienThueBVMT', 'envTax']),
      vatRatePct: findText(ln, ['vatRatePct', 'thueSuatGTGT', 'vatRate']),
      importVatVnd: findText(ln, ['importVatVnd', 'thueGTGTNK', 'thueGTGT', 'tienThueGTGT', 'importVat']),
    }));

    return {
      declarationNo: findText(node, ['declarationNo', 'soToKhai', 'maToKhai', 'declarationNumber'], HS_LINE_TAGS),
      direction: findText(node, ['direction', 'declarationType', 'maLoaiHinh', 'loaiHinh'], HS_LINE_TAGS),
      clearanceDate: findText(node, ['clearanceDate', 'ngayThongQuan', 'ngayThucNhap', 'ngayChapNhan'], HS_LINE_TAGS),
      registrationDate: findText(node, ['registrationDate', 'ngayDangKy', 'ngayTK'], HS_LINE_TAGS),
      importerTaxCode: findText(node, ['importerTaxCode', 'mstNguoiNhapKhau', 'maSoThue', 'mst'], HS_LINE_TAGS),
      supplierName: findText(node, ['supplierName', 'tenDoiTac', 'nhaCungCap', 'exporterName'], HS_LINE_TAGS),
      customsOfficeCode: findText(node, ['customsOfficeCode', 'maChiCuc', 'chiCucHaiQuan'], HS_LINE_TAGS),
      currencyCode: findText(node, ['currencyCode', 'loaiTien', 'maNT', 'currency'], HS_LINE_TAGS),
      customsExchangeRate: findText(node, ['customsExchangeRate', 'tyGia', 'tyGiaHaiQuan', 'exchangeRate'], HS_LINE_TAGS),
      cifForeign: findText(node, ['cifForeign', 'tongTriGiaNT'], HS_LINE_TAGS) ?? findDirectChildText(node, ['triGiaNT']),
      cifVnd:
        findText(node, ['cifVnd', 'tongTriGiaTinhThue', 'tongTriGiaVND'], HS_LINE_TAGS) ??
        findDirectChildText(node, ['triGiaTinhThue']),
      importDutyVnd:
        findText(node, ['importDutyVnd', 'tongThueNK'], HS_LINE_TAGS) ??
        findDirectChildText(node, ['thueNK', 'tienThueNK', 'importDuty']),
      sctVnd:
        findText(node, ['sctVnd', 'tongThueTTDB'], HS_LINE_TAGS) ??
        findDirectChildText(node, ['thueTTDB', 'tienThueTTDB', 'sct']),
      envTaxVnd:
        findText(node, ['envTaxVnd', 'tongThueBVMT'], HS_LINE_TAGS) ??
        findDirectChildText(node, ['thueBVMT', 'tienThueBVMT', 'envTax']),
      importVatVnd:
        findText(node, ['importVatVnd', 'tongThueGTGT'], HS_LINE_TAGS) ??
        findDirectChildText(node, ['thueGTGTNK', 'thueGTGT', 'tienThueGTGT', 'importVat']),
      ...(hsLines.length > 0 ? { hsLines } : {}),
    };
  });
}

// ---------------------------------------------------------------------------
// Normalization & strict validation
// ---------------------------------------------------------------------------

function normalizeDeclaration(
  raw: StructuredCustomsDeclarationInput,
  ctx: {
    orgId: string;
    legalEntityId?: string | undefined;
    period: string;
    periodFrom: string;
    periodTo: string;
    clientTaxCode?: string | undefined;
    numberLocale: CustomsNumberLocale;
    outOfPeriodPolicy: CustomsOutOfPeriodPolicy;
    sourceFormat: CustomsSourceFormat;
    filename?: string | undefined;
  },
): { declaration?: VnaccsDeclaration; skipped?: true } {
  const declarationNo = sanitizeCustomsText(raw.declarationNo ?? '', 60);
  if (!declarationNo) {
    throw new CustomsParseError('MISSING_REQUIRED_FIELD', 'Customs declaration is missing declarationNo');
  }
  const directionMissing = !raw.direction || raw.direction.trim() === '';
  const { direction, typeCode } = normalizeDirection(raw.direction);
  const clearanceDate = parseCustomsDate(raw.clearanceDate, 'clearanceDate');
  if (!clearanceDate) {
    throw new CustomsParseError('MISSING_REQUIRED_FIELD', `Declaration ${declarationNo} is missing clearanceDate`);
  }
  if (clearanceDate < ctx.periodFrom || clearanceDate > ctx.periodTo) {
    if (ctx.outOfPeriodPolicy === 'skip') return { skipped: true };
    throw new CustomsParseError(
      'OUT_OF_PERIOD',
      `Declaration ${declarationNo} clearanceDate ${clearanceDate} is outside period ${ctx.period} (${ctx.periodFrom}..${ctx.periodTo})`,
    );
  }
  const registrationDate = parseCustomsDate(raw.registrationDate, 'registrationDate');
  const importerTaxCode = normalizeTaxCode(raw.importerTaxCode);
  if (ctx.clientTaxCode && importerTaxCode) {
    const expectedNorm = normalizeTaxCode(ctx.clientTaxCode);
    if (expectedNorm && expectedNorm !== importerTaxCode) {
      throw new CustomsParseError(
        'TENANT_TAX_CODE_MISMATCH',
        `Declaration ${declarationNo} importer MST ${importerTaxCode} does not match organization MST ${expectedNorm}`,
      );
    }
  }

  const currencyCode = normalizeCurrencyCode(raw.currencyCode);
  const rateDecimal = parsePositiveRate(raw.customsExchangeRate, currencyCode, ctx.numberLocale);
  const warnings: string[] = [];
  if (directionMissing) {
    warnings.push(`Declaration ${declarationNo} omitted declaration direction/type code; assumed import. Verify before filing.`);
  }

  const hsLines: CustomsHsLine[] = (raw.hsLines ?? []).map((line, idx) => {
    const hsCleaned = (line.hsCode ?? '').replace(/[\s.]/g, '').trim();
    if (!HS_CODE_RE.test(hsCleaned)) {
      throw new CustomsParseError(
        'MISSING_REQUIRED_FIELD',
        `Invalid HS code "${sanitizeCustomsText(line.hsCode ?? '', 24)}" on declaration ${declarationNo} line ${idx + 1}`,
      );
    }
    const lineCifForeignRaw =
      line.cifForeign && !line.cifForeign.startsWith(NUMERIC_TAG) ? line.cifForeign.trim() : undefined;
    const lineCifForeign = parseOptionalMoney(line.cifForeign, ctx.numberLocale, currencyCode, `hsLine[${idx + 1}].cifForeign`);
    let lineCifVnd = parseOptionalMoney(line.cifVnd, ctx.numberLocale, 'VND', `hsLine[${idx + 1}].cifVnd`);
    if (
      ctx.numberLocale === 'auto' &&
      currencyCode !== 'VND' &&
      lineCifVnd === undefined &&
      lineCifForeign !== undefined &&
      lineCifForeignRaw &&
      /^\d{1,3}[.,]\d{3}$/.test(lineCifForeignRaw)
    ) {
      warnings.push(
        `Declaration ${declarationNo} HS ${hsCleaned}: ambiguous ${currencyCode} amount "${lineCifForeignRaw}" (parsed as ${canonical(lineCifForeign)}); choose numberLocale ("vi" or "en") or supply cifVnd to confirm.`,
      );
    }
    if (lineCifVnd === undefined && lineCifForeign !== undefined) {
      lineCifVnd = roundVnd(lineCifForeign.times(rateDecimal));
    } else if (lineCifVnd !== undefined && lineCifForeign !== undefined) {
      const expected = roundVnd(lineCifForeign.times(rateDecimal));
      const delta = lineCifVnd.minus(expected).abs();
      if (delta.greaterThan(CIF_CONVERSION_TOLERANCE_VND)) {
        warnings.push(
          `Declaration ${declarationNo} HS ${hsCleaned}: cifVnd (${canonical(roundVnd(lineCifVnd))}) differs from cifForeign * rate (${canonical(expected)}) by ${canonical(delta)} VND`,
        );
      }
    } else if (lineCifVnd === undefined) {
      throw new CustomsParseError(
        'MISSING_REQUIRED_FIELD',
        `Declaration ${declarationNo} HS line ${idx + 1} (${hsCleaned}) is missing both cifVnd and cifForeign`,
      );
    }

    const dutyRate = parseOptionalPct(line.importDutyRatePct, ctx.numberLocale, `hsLine[${idx + 1}].importDutyRatePct`);
    const sctRate = parseOptionalPct(line.sctRatePct, ctx.numberLocale, `hsLine[${idx + 1}].sctRatePct`);
    const vatRate = parseOptionalPct(line.vatRatePct, ctx.numberLocale, `hsLine[${idx + 1}].vatRatePct`);

    const roundedCif = roundVnd(lineCifVnd);
    const dutyVnd = roundVnd(
      parseOptionalMoney(line.importDutyVnd, ctx.numberLocale, 'VND', `hsLine[${idx + 1}].importDutyVnd`) ??
        (dutyRate ? roundedCif.times(dutyRate).div(100) : new Decimal(0)),
    );
    const sctVnd = roundVnd(
      parseOptionalMoney(line.sctVnd, ctx.numberLocale, 'VND', `hsLine[${idx + 1}].sctVnd`) ??
        (sctRate ? roundedCif.plus(dutyVnd).times(sctRate).div(100) : new Decimal(0)),
    );
    const envVnd = roundVnd(
      parseOptionalMoney(line.envTaxVnd, ctx.numberLocale, 'VND', `hsLine[${idx + 1}].envTaxVnd`) ?? new Decimal(0),
    );
    const vatBase = roundedCif.plus(dutyVnd).plus(sctVnd).plus(envVnd);
    const importVatVnd = roundVnd(
      parseOptionalMoney(line.importVatVnd, ctx.numberLocale, 'VND', `hsLine[${idx + 1}].importVatVnd`) ??
        (vatRate ? vatBase.times(vatRate).div(100) : new Decimal(0)),
    );
    const qty = parseOptionalMoney(
      line.quantity,
      ctx.numberLocale,
      ctx.numberLocale === 'vi' ? 'VND' : 'USD',
      `hsLine[${idx + 1}].quantity`,
    );

    return {
      lineNo: line.lineNo ?? idx + 1,
      hsCode: hsCleaned,
      description: sanitizeCustomsText(line.description ?? '', 500),
      ...(qty !== undefined ? { quantity: canonical(qty) } : {}),
      ...(line.unit ? { unit: sanitizeCustomsText(line.unit, 40) } : {}),
      ...(line.originCountry ? { originCountry: sanitizeCustomsText(line.originCountry, 64) } : {}),
      ...(lineCifForeign !== undefined ? { cifForeign: canonical(lineCifForeign) } : {}),
      cifVnd: canonical(roundedCif),
      ...(dutyRate !== undefined ? { importDutyRatePct: canonical(dutyRate) } : {}),
      importDutyVnd: canonical(dutyVnd),
      ...(sctRate !== undefined ? { sctRatePct: canonical(sctRate) } : {}),
      sctVnd: canonical(sctVnd),
      envTaxVnd: canonical(envVnd),
      ...(vatRate !== undefined ? { vatRatePct: canonical(vatRate) } : {}),
      importVatVnd: canonical(importVatVnd),
    };
  });

  const sumLines = (pick: (l: CustomsHsLine) => string) =>
    hsLines.reduce<DecimalValue>((acc, l) => acc.plus(new Decimal(pick(l))), new Decimal(0));
  const lineCifSum = sumLines((l) => l.cifVnd);
  const lineDutySum = sumLines((l) => l.importDutyVnd);
  const lineSctSum = sumLines((l) => l.sctVnd);
  const lineEnvSum = sumLines((l) => l.envTaxVnd);
  const lineVatSum = sumLines((l) => l.importVatVnd);

  const headerCifForeignRaw = raw.cifForeign && !raw.cifForeign.startsWith(NUMERIC_TAG) ? raw.cifForeign.trim() : undefined;
  const headerCifForeign = parseOptionalMoney(raw.cifForeign, ctx.numberLocale, currencyCode, 'cifForeign');
  const headerCifVnd = parseOptionalMoney(raw.cifVnd, ctx.numberLocale, 'VND', 'cifVnd');
  if (
    ctx.numberLocale === 'auto' &&
    currencyCode !== 'VND' &&
    headerCifVnd === undefined &&
    headerCifForeign !== undefined &&
    headerCifForeignRaw &&
    /^\d{1,3}[.,]\d{3}$/.test(headerCifForeignRaw)
  ) {
    warnings.push(
      `Declaration ${declarationNo}: ambiguous ${currencyCode} amount "${headerCifForeignRaw}" (parsed as ${canonical(headerCifForeign)}); specify numberLocale ("vi" or "en") or supply cifVnd to confirm.`,
    );
  }

  let cifVnd: DecimalValue;
  if (headerCifVnd !== undefined) {
    cifVnd = roundVnd(headerCifVnd);
    if (hsLines.length > 0) {
      const diff = cifVnd.minus(lineCifSum).abs();
      if (diff.greaterThan(HEADER_VS_LINES_TOLERANCE_VND)) {
        warnings.push(
          `Declaration ${declarationNo}: cifVnd header (${canonical(cifVnd)}) differs from HS lines sum (${canonical(lineCifSum)}) by ${canonical(diff)} VND`,
        );
      }
    }
  } else if (headerCifForeign !== undefined) {
    cifVnd = roundVnd(headerCifForeign.times(rateDecimal));
    if (hsLines.length > 0) {
      const diff = cifVnd.minus(lineCifSum).abs();
      if (diff.greaterThan(HEADER_VS_LINES_TOLERANCE_VND)) {
        warnings.push(
          `Declaration ${declarationNo}: cifForeign * rate (${canonical(cifVnd)}) differs from HS lines sum (${canonical(lineCifSum)}) by ${canonical(diff)} VND`,
        );
      }
    }
  }
  else if (hsLines.length > 0) cifVnd = roundVnd(lineCifSum);
  else {
    throw new CustomsParseError('MISSING_REQUIRED_FIELD', `Declaration ${declarationNo} must provide cifVnd, cifForeign, or HS lines`);
  }

  let cifForeign: DecimalValue;
  if (headerCifForeign !== undefined) {
    cifForeign = headerCifForeign;
    const expectedVnd = roundVnd(cifForeign.times(rateDecimal));
    const delta = cifVnd.minus(expectedVnd).abs();
    if (delta.greaterThan(CIF_CONVERSION_TOLERANCE_VND)) {
      warnings.push(
        `Declaration ${declarationNo}: cifVnd (${canonical(cifVnd)}) differs from cifForeign * customsExchangeRate (${canonical(expectedVnd)}) by ${canonical(delta)} VND`,
      );
    }
  } else if (currencyCode === 'VND') {
    cifForeign = cifVnd;
  } else {
    cifForeign = cifVnd.div(rateDecimal).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  }

  const resolveTax = (rawVal: string | undefined, lineSum: DecimalValue, fieldName: string): DecimalValue => {
    const parsed = parseOptionalMoney(rawVal, ctx.numberLocale, 'VND', fieldName);
    if (parsed !== undefined) {
      const rounded = roundVnd(parsed);
      if (hsLines.length > 0) {
        const diff = rounded.minus(lineSum).abs();
        if (diff.greaterThan(HEADER_VS_LINES_TOLERANCE_VND)) {
          warnings.push(
            `Declaration ${declarationNo}: ${fieldName} header (${canonical(rounded)}) differs from HS lines sum (${canonical(lineSum)}) by ${canonical(diff)} VND`,
          );
        }
      }
      return rounded;
    }
    return roundVnd(lineSum);
  };

  const importDutyVnd = resolveTax(raw.importDutyVnd, lineDutySum, 'importDutyVnd');
  const sctVnd = resolveTax(raw.sctVnd, lineSctSum, 'sctVnd');
  const envTaxVnd = resolveTax(raw.envTaxVnd, lineEnvSum, 'envTaxVnd');
  const importVatVnd = resolveTax(raw.importVatVnd, lineVatSum, 'importVatVnd');
  const hasExplicitVatSource =
    (raw.importVatVnd !== undefined && raw.importVatVnd.trim() !== '') ||
    (raw.hsLines ?? []).some(
      (l) =>
        (l.importVatVnd !== undefined && l.importVatVnd.trim() !== '') ||
        (l.vatRatePct !== undefined && l.vatRatePct.trim() !== ''),
    );
  if (direction === 'import' && !hasExplicitVatSource) {
    warnings.push(`Declaration ${declarationNo} has no import VAT amount or VAT rate; defaulted to 0. Verify before filing.`);
  }
  const totalTaxesVnd = importDutyVnd.plus(sctVnd).plus(envTaxVnd).plus(importVatVnd);

  const idSeed = [ctx.orgId, ctx.legalEntityId ?? '', ctx.period, declarationNo, clearanceDate, direction].join(':');
  const id = `cd_${createHash('sha256').update(idSeed).digest('hex').slice(0, 20)}`;

  const declaration = zVnaccsDeclaration.parse({
    id,
    orgId: ctx.orgId,
    ...(ctx.legalEntityId ? { legalEntityId: ctx.legalEntityId } : {}),
    period: ctx.period,
    declarationNo,
    ...(typeCode ? { declarationTypeCode: typeCode } : {}),
    direction,
    clearanceDate,
    ...(registrationDate ? { registrationDate } : {}),
    ...(importerTaxCode ? { importerTaxCode } : {}),
    ...(raw.supplierName ? { supplierName: sanitizeCustomsText(raw.supplierName, 300) } : {}),
    ...(raw.customsOfficeCode ? { customsOfficeCode: sanitizeCustomsText(raw.customsOfficeCode, 32) } : {}),
    currencyCode,
    customsExchangeRate: canonical(rateDecimal),
    cifForeign: canonical(cifForeign),
    cifVnd: canonical(cifVnd),
    importDutyVnd: canonical(importDutyVnd),
    sctVnd: canonical(sctVnd),
    envTaxVnd: canonical(envTaxVnd),
    importVatVnd: canonical(importVatVnd),
    totalTaxesVnd: canonical(totalTaxesVnd),
    hsLines,
    sourceFormat: ctx.sourceFormat,
    ...(ctx.filename ? { filename: sanitizeCustomsText(ctx.filename, 260) } : {}),
    warnings,
  });

  return { declaration };
}

function toBytes(content: string | Uint8Array): Uint8Array {
  return typeof content === 'string' ? new TextEncoder().encode(content) : content;
}

export function parseVnaccsCustomsDeclarations(
  source: VnaccsCustomsInputSource,
  options: ParseVnaccsCustomsOptions,
): VnaccsCustomsParseResult {
  const periodInfo = vatPeriod(options.period);
  const maxBytes = options.maxBytes ?? CUSTOMS_MAX_FILE_BYTES;
  const numberLocale = options.numberLocale ?? 'auto';
  const outOfPeriodPolicy = options.outOfPeriodPolicy ?? 'reject';

  let rawDeclarations: StructuredCustomsDeclarationInput[];
  let sourceFormat: CustomsSourceFormat;
  let filename: string | undefined = source.filename;

  if (source.kind === 'structured') {
    sourceFormat = 'structured';
    rawDeclarations = [...source.declarations];
  } else {
    const bytes = toBytes(source.content);
    if (bytes.byteLength === 0) {
      throw new CustomsParseError('EMPTY_DECLARATION', 'Uploaded customs file is empty');
    }
    if (bytes.byteLength > maxBytes) {
      throw new CustomsParseError('PAYLOAD_TOO_LARGE', `Customs file "${sanitizeCustomsText(source.filename, 80)}" exceeds ${maxBytes} bytes limit`);
    }
    const lowerName = source.filename.trim().toLowerCase();
    const decoder = new TextDecoder('utf-8', { fatal: false });

    if (lowerName.endsWith('.xlsx') || isZipMagic(bytes)) {
      if (!isZipMagic(bytes)) {
        throw new CustomsParseError('ZIP_SECURITY_VIOLATION', 'File claims .xlsx extension but is not a valid ZIP archive');
      }
      sourceFormat = 'xlsx';
      const rows = readXlsxRows(bytes, {
        maxBytes,
        sheetName: options.sheetName,
        sheetIndex: options.sheetIndex,
        inflateRaw: options.inflateRaw,
      });
      rawDeclarations = rowsToStructured(rows);
    } else if (lowerName.endsWith('.xml')) {
      sourceFormat = 'xml';
      rawDeclarations = extractXmlDeclarations(decoder.decode(bytes));
    } else if (lowerName.endsWith('.csv')) {
      sourceFormat = 'csv';
      rawDeclarations = rowsToStructured(parseCsvRows(decoder.decode(bytes)));
    } else {
      throw new CustomsParseError(
        'UNSUPPORTED_FORMAT',
        `Unsupported VNACCS customs format for "${sanitizeCustomsText(source.filename, 80)}"; expected .xml, .xlsx, or .csv`,
      );
    }
  }

  if (rawDeclarations.length === 0) {
    throw new CustomsParseError('EMPTY_DECLARATION', 'No VNACCS customs declarations found in input');
  }
  if (rawDeclarations.length > CUSTOMS_MAX_DECLARATIONS) {
    throw new CustomsParseError('PAYLOAD_TOO_LARGE', `Input exceeds ${CUSTOMS_MAX_DECLARATIONS} declarations limit`);
  }

  const declarations: VnaccsDeclaration[] = [];
  const seenDeclNos = new Set<string>();
  const warnings: string[] = [];
  let skippedOutOfPeriodCount = 0;

  for (const raw of rawDeclarations) {
    const res = normalizeDeclaration(raw, {
      orgId: options.orgId,
      legalEntityId: options.legalEntityId,
      period: periodInfo.period,
      periodFrom: periodInfo.from,
      periodTo: periodInfo.to,
      clientTaxCode: options.clientTaxCode,
      numberLocale,
      outOfPeriodPolicy,
      sourceFormat,
      filename,
    });
    if (res.skipped) {
      skippedOutOfPeriodCount += 1;
      continue;
    }
    if (res.declaration) {
      const declKey = canonicalVnaccsDeclarationKey(res.declaration.declarationNo);
      if (seenDeclNos.has(declKey)) {
        throw new CustomsParseError(
          'DUPLICATE_DECLARATION',
          `Duplicate or amended declarationNo "${res.declaration.declarationNo.trim()}" (base key "${declKey}") found in input; keep only the latest amended declaration.`,
        );
      }
      seenDeclNos.add(declKey);
      declarations.push(res.declaration);
      warnings.push(...res.declaration.warnings);
    }
  }

  // Deterministic code-unit ordering
  declarations.sort((a, b) =>
    a.clearanceDate < b.clearanceDate ? -1 : a.clearanceDate > b.clearanceDate ? 1 : a.declarationNo < b.declarationNo ? -1 : a.declarationNo > b.declarationNo ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  );

  let cifVnd = new Decimal(0);
  let importDutyVnd = new Decimal(0);
  let sctVnd = new Decimal(0);
  let envTaxVnd = new Decimal(0);
  let importVatVnd = new Decimal(0);
  let totalTaxesVnd = new Decimal(0);
  let importCount = 0;
  let exportCount = 0;

  for (const d of declarations) {
    if (d.direction === 'import') {
      importCount += 1;
      cifVnd = cifVnd.plus(d.cifVnd);
      importDutyVnd = importDutyVnd.plus(d.importDutyVnd);
      sctVnd = sctVnd.plus(d.sctVnd);
      envTaxVnd = envTaxVnd.plus(d.envTaxVnd);
      importVatVnd = importVatVnd.plus(d.importVatVnd);
      totalTaxesVnd = totalTaxesVnd.plus(d.totalTaxesVnd);
    } else {
      exportCount += 1;
    }
  }

  return {
    declarations,
    skippedOutOfPeriodCount,
    totals: {
      declarationCount: declarations.length,
      importCount,
      exportCount,
      cifVnd: canonical(cifVnd),
      importDutyVnd: canonical(importDutyVnd),
      sctVnd: canonical(sctVnd),
      envTaxVnd: canonical(envTaxVnd),
      importVatVnd: canonical(importVatVnd),
      totalTaxesVnd: canonical(totalTaxesVnd),
    },
    warnings,
  };
}
