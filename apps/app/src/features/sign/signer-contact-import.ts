// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic CSV/TSV parser, Vietnam MST bulk validator, duplicate email detector,
// org-scoped contact-book persistence, and #12657 scope-fenced importer (#12859, Wave 50A Slice 169).
// 100% AI-off, zero React imports.
import { isMailAddress } from '@ludy/kernel-contract';
import {
  validateVietnamMst,
  type VietnamMstErrorCode,
  type VietnamMstKind,
} from './vietnam-mst.ts';

export const SIGNER_CONTACT_IMPORT_MAX_ROWS = 500;
export const SIGNER_CONTACT_IMPORT_MAX_BYTES = 2 * 1024 * 1024;
export const SIGNER_CONTACT_BOOK_MAX_ITEMS = 500;
export const SIGNER_CONTACT_NAME_MAX_CHARS = 200;
export const SIGNER_CONTACT_EMAIL_MAX_CHARS = 320;
export const SIGNER_CONTACT_PHONE_MAX_CHARS = 32;
export const SIGNER_CONTACT_ROLE_MAX_CHARS = 100;
export const SIGNER_CONTACT_COMPANY_MAX_CHARS = 160;

export const SIGNER_CONTACT_IMPORT_FIELDS = [
  'name',
  'email',
  'phone',
  'role',
  'company',
  'mst',
] as const;

export type SignerContactImportField = (typeof SIGNER_CONTACT_IMPORT_FIELDS)[number];
export type SignerContactImportDelimiter = ',' | ';' | '\t';
export type SignerContactImportRowStatus = 'valid' | 'duplicate' | 'error';

export type SignerContactImportIssueCode =
  | 'missing_name'
  | 'name_too_long'
  | 'missing_contact_channel'
  | 'invalid_email'
  | 'invalid_phone'
  | 'invalid_mst'
  | 'mst_checksum_warning'
  | 'duplicate_email_in_batch'
  | 'duplicate_email_existing';

export interface SignerContactImportIssue {
  readonly code: SignerContactImportIssueCode;
  readonly field: SignerContactImportField;
  readonly severity: 'error' | 'warning';
  readonly detail?: string | undefined;
  readonly duplicateOfRowIndex?: number | undefined;
  readonly mstErrorCode?: VietnamMstErrorCode | undefined;
}

export interface ParsedSignerContactRow {
  readonly rowIndex: number;
  readonly name: string;
  readonly email: string;
  readonly phone: string;
  readonly role: string;
  readonly company: string;
  readonly mst: string;
  readonly mstKind: VietnamMstKind | null;
  readonly mstChecksumValid: boolean | null;
  readonly status: SignerContactImportRowStatus;
  readonly duplicateSource: 'batch' | 'existing' | null;
  readonly duplicateOfRowIndex: number | null;
  readonly errors: readonly SignerContactImportIssue[];
  readonly warnings: readonly SignerContactImportIssue[];
}

export interface SignerContactImportResult {
  readonly delimiter: SignerContactImportDelimiter;
  readonly hasHeaderRow: boolean;
  readonly detectedHeaders: readonly string[];
  readonly columnMapping: Readonly<Record<SignerContactImportField, number | null>>;
  readonly totalRows: number;
  readonly validCount: number;
  readonly duplicateCount: number;
  readonly errorCount: number;
  readonly warningCount: number;
  readonly truncatedRowCount: number;
  readonly unterminatedQuote: boolean;
  readonly rows: readonly ParsedSignerContactRow[];
  readonly validRows: readonly ParsedSignerContactRow[];
  readonly duplicateRows: readonly ParsedSignerContactRow[];
  readonly errorRows: readonly ParsedSignerContactRow[];
}

export interface ImportedSignerContact {
  readonly id: string;
  readonly name: string;
  readonly email: string | null;
  readonly phone: string | null;
  readonly role: string | null;
  readonly company: string | null;
  readonly mst: string | null;
  readonly importedAt: string;
}

export interface SaveImportedSignerContactsResult {
  readonly contacts: readonly ImportedSignerContact[];
  readonly addedCount: number;
  readonly skippedDuplicateCount: number;
  readonly skippedCapacityCount: number;
  readonly persisted: boolean;
}

export interface ParseSignerContactImportOptions {
  readonly existingEmails?: readonly string[] | undefined;
  readonly existingContactIds?: readonly string[] | undefined;
  readonly maxRows?: number | undefined;
}

export interface ScopedSignerContactImportInput {
  readonly contacts: readonly ImportedSignerContact[];
  readonly isScopeCurrent: () => boolean;
  readonly persist: (
    contacts: readonly ImportedSignerContact[],
  ) =>
    | Promise<{ addedCount: number; skippedDuplicateCount?: number | undefined } | void>
    | { addedCount: number; skippedDuplicateCount?: number | undefined }
    | void;
  readonly formatError?: ((error: unknown) => string) | undefined;
}

export interface ScopedSignerContactImportOutcome {
  readonly status: 'imported' | 'aborted' | 'error';
  readonly addedCount: number;
  readonly skippedDuplicateCount: number;
  readonly errorMessage?: string | undefined;
}

const CONTROL_CHARS_RE = /[\p{Cc}\p{Cf}]/gu;
const HTML_TAG_RE = /<[^<>]*>/g;
const ANGLE_BRACKETS_RE = /[<>]/g;
const LEADING_FORMULA_TRIGGER_RE = /^[=+\-@\s]+/;
const MULTI_SPACE_RE = /\s+/g;
const PHONE_ALLOWED_CHARS_RE = /^[+\d\s().-]+$/;
const PHONE_DIGITS_RE = /\d/g;
const VN_PHONE_COMPACT_RE = /^(?:0[235789]\d{8,9}|(?:84|0084)[235789]\d{8,9}|1[89]00\d{4,6})$/;
const NON_TEXT_COLUMN_CELL_RE = new RegExp('^[\\d\\s.+()/-]+$');
const MAX_CELL_SANITIZE_INPUT = 4096;
const STORAGE_KEY_PREFIX = 'ludy:sign:signer-contact-book:v1:';

const HEADER_ALIASES: Readonly<Record<SignerContactImportField, readonly string[]>> = {
  name: [
    'name',
    'full name',
    'fullname',
    'signer',
    'signer name',
    'recipient',
    'recipient name',
    'contact',
    'contact name',
    'ho ten',
    'ho va ten',
    'ten',
    'ten nguoi ky',
    'ten khach hang',
    'ten lien he',
    'ten doi tac',
    'nguoi ky',
    'nguoi nhan',
    'lien he',
  ],
  email: [
    'email',
    'e mail',
    'mail',
    'email address',
    'signer email',
    'dia chi email',
    'email nguoi ky',
    'thu dien tu',
  ],
  phone: [
    'phone',
    'phone number',
    'mobile',
    'tel',
    'telephone',
    'sdt',
    'so dt',
    'dt',
    'so dien thoai',
    'dien thoai',
    'di dong',
    'zalo',
    'so zalo',
    'hotline',
  ],
  role: [
    'role',
    'role label',
    'title',
    'job title',
    'position',
    'chuc vu',
    'chuc danh',
    'vai tro',
  ],
  company: [
    'company',
    'company name',
    'organization',
    'org',
    'business',
    'enterprise',
    'department',
    'cong ty',
    'ten cong ty',
    'don vi',
    'to chuc',
    'doanh nghiep',
    'phong ban',
  ],
  mst: [
    'mst',
    'tax code',
    'taxcode',
    'tax id',
    'taxid',
    'tin',
    'vat',
    'vat code',
    'ma so thue',
    'ma thue',
    'ma so doanh nghiep',
    'ma doanh nghiep',
    'msdn',
    'mst doanh nghiep',
    'mst cong ty',
  ],
};

function stripDiacritics(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd');
}

export function normalizeHeaderToken(raw: string): string {
  return stripDiacritics(raw)
    .replace(CONTROL_CHARS_RE, ' ')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/**
 * Neutralizes untrusted text cells (name, role, company) by stripping control/bidi chars,
 * HTML tags, angle brackets, and leading spreadsheet formula-injection triggers (=, +, -, @),
 * then collapsing whitespace and clamping to `maxChars`.
 */
export function neutralizeContactText(
  raw: string | null | undefined,
  maxChars: number = SIGNER_CONTACT_NAME_MAX_CHARS,
): string {
  if (typeof raw !== 'string') return '';
  const bounded = raw.length > MAX_CELL_SANITIZE_INPUT ? raw.slice(0, MAX_CELL_SANITIZE_INPUT) : raw;
  let text = bounded
    .replace(CONTROL_CHARS_RE, ' ')
    .replace(HTML_TAG_RE, '')
    .replace(ANGLE_BRACKETS_RE, '')
    .replace(MULTI_SPACE_RE, ' ')
    .trim();
  text = text.replace(LEADING_FORMULA_TRIGGER_RE, '').trim();
  if (maxChars > 0 && text.length > maxChars) {
    return text.slice(0, maxChars).trimEnd();
  }
  return text;
}

export function sanitizeContactEmail(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return '';
  const bounded = raw.length > MAX_CELL_SANITIZE_INPUT ? raw.slice(0, MAX_CELL_SANITIZE_INPUT) : raw;
  const angleMatch = /<\s*([^<>\s@]+@[^<>\s@]+)\s*>/.exec(bounded);
  const candidate = angleMatch ? angleMatch[1]! : bounded;
  return candidate
    .replace(CONTROL_CHARS_RE, '')
    .replace(HTML_TAG_RE, '')
    .replace(ANGLE_BRACKETS_RE, '')
    .replace(MULTI_SPACE_RE, '')
    .trim()
    .toLowerCase();
}

export function sanitizeContactPhone(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return '';
  const bounded = raw.length > MAX_CELL_SANITIZE_INPUT ? raw.slice(0, MAX_CELL_SANITIZE_INPUT) : raw;
  const cleaned = bounded
    .replace(CONTROL_CHARS_RE, ' ')
    .replace(HTML_TAG_RE, '')
    .replace(ANGLE_BRACKETS_RE, '')
    .replace(MULTI_SPACE_RE, ' ')
    .trim();
  // Restore leading zero for 9-digit Vietnam mobile numbers stripped by Excel numeric formatting.
  if (/^[35789]\d{8}$/.test(cleaned)) {
    return `0${cleaned}`;
  }
  return cleaned;
}

export function isValidContactPhone(phone: string): boolean {
  if (!phone) return false;
  if (phone.length > SIGNER_CONTACT_PHONE_MAX_CHARS) return false;
  if (!PHONE_ALLOWED_CHARS_RE.test(phone)) return false;
  const digitCount = phone.match(PHONE_DIGITS_RE)?.length ?? 0;
  return digitCount >= 7 && digitCount <= 15;
}

export function detectImportDelimiter(raw: string): SignerContactImportDelimiter {
  const cleaned = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const lines = cleaned
    .split('\n')
    .filter((line) => line.trim() !== '')
    .slice(0, 20);
  if (lines.length === 0) return ',';

  const candidates: readonly SignerContactImportDelimiter[] = ['\t', ',', ';'];
  const countInLine = (line: string, delimiter: SignerContactImportDelimiter): number => {
    let count = 0;
    let inQuotes = false;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (ch === '"') {
        inQuotes = !inQuotes;
      } else if (ch === delimiter && !inQuotes) {
        count += 1;
      }
    }
    return count;
  };

  const scored = candidates.map((delimiter) => {
    const counts = lines.map((line) => countInLine(line, delimiter));
    const head = counts[0] ?? 0;
    const consistent = head > 0 && counts.every((n) => n === head);
    const total = counts.reduce((sum, n) => sum + n, 0);
    return { delimiter, head, consistent, total };
  });

  scored.sort(
    (a, b) =>
      Number(b.consistent) - Number(a.consistent) ||
      b.head - a.head ||
      b.total - a.total,
  );

  const best = scored[0];
  return best && best.total > 0 ? best.delimiter : ',';
}

export function parseDelimitedRows(
  raw: string,
  delimiter: SignerContactImportDelimiter,
  maxParsedRows?: number | undefined,
): { rows: string[][]; unterminatedQuote: boolean; truncatedByCap: boolean; skippedRowCount: number } {
  const text = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const rows: string[][] = [];
  let currentRow: string[] = [];
  let currentValue = '';
  let inQuotes = false;
  let truncatedByCap = false;
  let skippedRowCount = 0;
  const rowCap =
    typeof maxParsedRows === 'number' && Number.isFinite(maxParsedRows) && maxParsedRows > 0
      ? Math.floor(maxParsedRows)
      : Number.POSITIVE_INFINITY;

  const pushCell = () => {
    if (!truncatedByCap) {
      currentRow.push(currentValue);
    }
    currentValue = '';
  };

  const pushRow = () => {
    pushCell();
    if (truncatedByCap) {
      if (currentRow.some((cell) => cell.trim() !== '') || currentValue.trim() !== '') {
        skippedRowCount += 1;
      }
      currentRow = [];
      return;
    }
    if (currentRow.some((cell) => cell.trim() !== '')) {
      if (rows.length >= rowCap) {
        truncatedByCap = true;
        skippedRowCount += 1;
        currentRow = [];
        return;
      }
      rows.push(currentRow);
    }
    currentRow = [];
  };

  let skippedRowHasContent = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (truncatedByCap) {
      if (inQuotes) {
        if (ch === '"' && text[i + 1] === '"') {
          i += 1;
        } else if (ch === '"') {
          inQuotes = false;
        } else if (ch.trim() !== '') {
          skippedRowHasContent = true;
        }
      } else if (ch === '"') {
        inQuotes = true;
        skippedRowHasContent = true;
      } else if (ch === '\n') {
        if (skippedRowHasContent) {
          skippedRowCount += 1;
          skippedRowHasContent = false;
        }
      } else if (ch !== '\r' && ch !== delimiter && ch.trim() !== '') {
        skippedRowHasContent = true;
      }
      continue;
    }
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') {
        currentValue += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        currentValue += ch;
      }
    } else if (ch === '"' && currentValue === '') {
      inQuotes = true;
    } else if (ch === delimiter) {
      pushCell();
    } else if (ch === '\n') {
      pushRow();
    } else if (ch !== '\r') {
      currentValue += ch;
    }
  }

  if (truncatedByCap) {
    if (skippedRowHasContent) {
      skippedRowCount += 1;
    }
  } else if (currentValue !== '' || currentRow.length > 0) {
    pushRow();
  }

  return { rows, unterminatedQuote: inQuotes, truncatedByCap, skippedRowCount };
}

function emptyColumnMapping(): Record<SignerContactImportField, number | null> {
  return {
    name: null,
    email: null,
    phone: null,
    role: null,
    company: null,
    mst: null,
  };
}

function matchHeaderFieldExact(cell: string): SignerContactImportField | null {
  const normalized = normalizeHeaderToken(cell);
  if (!normalized) return null;

  for (const field of SIGNER_CONTACT_IMPORT_FIELDS) {
    if (HEADER_ALIASES[field].includes(normalized)) {
      return field;
    }
  }
  return null;
}

function matchHeaderFieldFuzzy(cell: string): SignerContactImportField | null {
  const normalized = normalizeHeaderToken(cell);
  if (!normalized) return null;

  if (normalized.includes('email') || /\bmail\b/.test(normalized)) return 'email';
  if (normalized.includes('mst') || normalized.includes('ma so thue') || normalized.includes('tax')) return 'mst';
  if (normalized.includes('phone') || normalized.includes('dien thoai') || normalized.includes('sdt') || normalized.includes('zalo')) {
    return 'phone';
  }
  if (normalized.includes('chuc vu') || normalized.includes('chuc danh') || normalized.includes('role') || normalized.includes('title')) {
    return 'role';
  }
  if (normalized.includes('cong ty') || normalized.includes('company') || normalized.includes('don vi') || normalized.includes('doanh nghiep')) {
    return 'company';
  }
  if (normalized.includes('ho ten') || normalized.includes('ho va ten') || normalized.includes('name')) {
    return 'name';
  }
  return null;
}

function detectHeaderRow(
  firstRow: readonly string[],
): { isHeaderRow: boolean; mapping: Record<SignerContactImportField, number | null> } {
  const mapping = emptyColumnMapping();
  let matchedCount = 0;

  for (let colIdx = 0; colIdx < firstRow.length; colIdx += 1) {
    const cell = firstRow[colIdx]?.trim() ?? '';
    if (!cell) continue;
    // A real header row never contains an email address, a valid phone number, or a valid 10/13-digit MST.
    if (
      cell.includes('@') ||
      isValidContactPhone(sanitizeContactPhone(cell)) ||
      validateVietnamMst(cell).valid
    ) {
      return { isHeaderRow: false, mapping: emptyColumnMapping() };
    }
  }

  // Pass 1: exact alias matches across all header cells so "Email" beats fuzzy columns like "Mailing Address".
  const usedCols = new Set<number>();
  for (let colIdx = 0; colIdx < firstRow.length; colIdx += 1) {
    const cell = firstRow[colIdx]?.trim() ?? '';
    if (!cell) continue;
    const matched = matchHeaderFieldExact(cell);
    if (matched && mapping[matched] === null) {
      mapping[matched] = colIdx;
      usedCols.add(colIdx);
      matchedCount += 1;
    }
  }

  // Pass 2: fuzzy substring matches for any remaining unmapped columns/fields.
  for (let colIdx = 0; colIdx < firstRow.length; colIdx += 1) {
    if (usedCols.has(colIdx)) continue;
    const cell = firstRow[colIdx]?.trim() ?? '';
    if (!cell) continue;
    const matched = matchHeaderFieldFuzzy(cell);
    if (matched && mapping[matched] === null) {
      mapping[matched] = colIdx;
      usedCols.add(colIdx);
      matchedCount += 1;
    }
  }

  return {
    isHeaderRow: matchedCount > 0,
    mapping: matchedCount > 0 ? mapping : emptyColumnMapping(),
  };
}

function inferHeaderlessMapping(
  sampleRows: readonly (readonly string[])[],
): Record<SignerContactImportField, number | null> {
  const mapping = emptyColumnMapping();
  const sample = sampleRows.slice(0, SIGNER_CONTACT_IMPORT_MAX_ROWS);
  const maxCols = sample.reduce((max, row) => Math.max(max, row.length), 0);
  if (maxCols === 0) return mapping;

  const usedCols = new Set<number>();

  // 1. Email column
  let bestEmailCol = -1;
  let bestEmailHits = 0;
  for (let c = 0; c < maxCols; c += 1) {
    let hits = 0;
    for (const row of sample) {
      const cell = sanitizeContactEmail(row[c]);
      if (cell && cell.includes('@')) hits += 1;
    }
    if (hits > bestEmailHits) {
      bestEmailHits = hits;
      bestEmailCol = c;
    }
  }
  if (bestEmailCol >= 0) {
    mapping.email = bestEmailCol;
    usedCols.add(bestEmailCol);
  }

  // 2. Score remaining columns for clear phone, clear MST, and ambiguous 10-digit 0[35789] values.
  const colStats: Array<{
    col: number;
    nonEmpty: number;
    clearPhoneHits: number;
    anyPhoneHits: number;
    clearMstHits: number;
    nonMobileMstFail: number;
    ambiguousMstPass: number;
    ambiguousMstFail: number;
    allNonText: boolean;
  }> = [];

  for (let c = 0; c < maxCols; c += 1) {
    if (usedCols.has(c)) continue;
    let nonEmpty = 0;
    let clearPhoneHits = 0;
    let anyPhoneHits = 0;
    let clearMstHits = 0;
    let nonMobileMstFail = 0;
    let ambiguousMstPass = 0;
    let ambiguousMstFail = 0;
    let nonTextHits = 0;

    for (const row of sample) {
      const raw = (row[c] ?? '').trim();
      if (!raw) continue;
      nonEmpty += 1;

      if (NON_TEXT_COLUMN_CELL_RE.test(raw)) {
        nonTextHits += 1;
      }

      const phoneClean = sanitizeContactPhone(raw);
      const validPhone = Boolean(phoneClean && isValidContactPhone(phoneClean));
      const compactDigits = raw.replace(/[\s().-]/g, '');
      const hasPlusPrefix = raw.startsWith('+');
      const mstCheck = validateVietnamMst(raw);

      // Exclude 12-digit personal CCCD from phone inference so national IDs are never mapped as phone numbers.
      if (!hasPlusPrefix && mstCheck.errorCode === 'individual_not_allowed') {
        continue;
      }

      // Handle 9-digit Excel cells that lost their leading zero before generic phone matching.
      if (!hasPlusPrefix && /^\d{9}$/.test(compactDigits)) {
        const paddedCheck = validateVietnamMst(`0${compactDigits}`);
        if (/^[35789]\d{8}$/.test(compactDigits)) {
          anyPhoneHits += 1;
          if (paddedCheck.valid && paddedCheck.checksumValid === true) {
            ambiguousMstPass += 1;
          } else {
            ambiguousMstFail += 1;
          }
          continue;
        }
        if (paddedCheck.valid && paddedCheck.checksumValid === true) {
          clearMstHits += 1;
          continue;
        }
      }

      const matchesVnPhoneShape = VN_PHONE_COMPACT_RE.test(phoneClean.replace(/[\s().-]/g, ''));
      if (hasPlusPrefix && validPhone) {
        anyPhoneHits += 1;
        clearPhoneHits += 1;
        continue;
      }

      if (mstCheck.valid && mstCheck.kind === 'branch') {
        clearMstHits += 1;
        continue;
      }

      if (mstCheck.valid && mstCheck.kind === 'enterprise') {
        // 1800/1900 10-digit hotlines are phone numbers (treat checksum-passing ones as ambiguous).
        if (/^1[89]00\d{6}$/.test(compactDigits)) {
          anyPhoneHits += 1;
          if (mstCheck.checksumValid === true) {
            ambiguousMstPass += 1;
          } else {
            clearPhoneHits += 1;
          }
          continue;
        }
        // 03/05/07/08/09 prefixes overlap between Vietnam mobile numbers and provincial MSTs
        // (e.g. 03 HCMC, 07 Ha Nam, 08 Hai Duong, 09 Hung Yen).
        if (/^0[35789]\d{8}$/.test(compactDigits)) {
          anyPhoneHits += 1;
          if (mstCheck.checksumValid === true) {
            ambiguousMstPass += 1;
          } else {
            ambiguousMstFail += 1;
          }
        } else if (mstCheck.checksumValid === true) {
          clearMstHits += 1;
        } else {
          // Non-mobile 10-digit MST with failed checksum (e.g. typo on 01xxxxxxxx): never treated as a mobile phone.
          nonMobileMstFail += 1;
        }
        continue;
      }

      if (validPhone && matchesVnPhoneShape) {
        anyPhoneHits += 1;
        clearPhoneHits += 1;
      }
    }

    colStats.push({
      col: c,
      nonEmpty,
      clearPhoneHits,
      anyPhoneHits,
      clearMstHits,
      nonMobileMstFail,
      ambiguousMstPass,
      ambiguousMstFail,
      allNonText: nonEmpty > 0 && nonTextHits === nonEmpty,
    });
  }

  // Step A: Assign clear MST column (13-digit branch or checksum-valid non-0[35789] 10-digit enterprise MST)
  // only when MST evidence outweighs phone evidence in the same column.
  const bestClearMst = [...colStats]
    .filter((s) => s.clearMstHits > 0 && s.clearMstHits > s.clearPhoneHits + s.ambiguousMstFail)
    .sort((a, b) => b.clearMstHits - a.clearMstHits || b.col - a.col)[0];
  if (bestClearMst) {
    mapping.mst = bestClearMst.col;
    usedCols.add(bestClearMst.col);
  }

  // Step B: Assign clear phone column (formatted phone, non-10-digit phone, or 0[35789] column with majority checksum failures).
  const bestClearPhone = [...colStats]
    .filter(
      (s) =>
        !usedCols.has(s.col) &&
        (s.clearPhoneHits > 0 || (s.ambiguousMstFail > 0 && s.ambiguousMstFail >= s.ambiguousMstPass)),
    )
    .sort(
      (a, b) =>
        b.clearPhoneHits - a.clearPhoneHits ||
        b.ambiguousMstFail - a.ambiguousMstFail ||
        a.ambiguousMstPass - b.ambiguousMstPass ||
        a.col - b.col,
    )[0];
  if (bestClearPhone) {
    mapping.phone = bestClearPhone.col;
    usedCols.add(bestClearPhone.col);
  }

  // Step C: Resolve remaining ambiguous 0[35789] columns.
  const ambiguousCols = colStats.filter(
    (s) => !usedCols.has(s.col) && (s.ambiguousMstPass > 0 || s.ambiguousMstFail > 0),
  );

  if (mapping.phone === null && mapping.mst === null) {
    if (ambiguousCols.length >= 2) {
      // Two ambiguous columns: highest checksum-pass count (ties go to rightmost) -> MST, leftmost -> phone.
      const sortedForMst = [...ambiguousCols].sort(
        (a, b) =>
          b.ambiguousMstPass - a.ambiguousMstPass ||
          a.ambiguousMstFail - b.ambiguousMstFail ||
          b.col - a.col,
      );
      const mstChoice = sortedForMst[0]!;
      mapping.mst = mstChoice.col;
      usedCols.add(mstChoice.col);
      const phoneChoice = ambiguousCols.find((s) => s.col !== mstChoice.col);
      if (phoneChoice) {
        mapping.phone = phoneChoice.col;
        usedCols.add(phoneChoice.col);
      }
    } else if (ambiguousCols.length === 1) {
      const lone = ambiguousCols[0]!;
      // Multiple rows where strict majority (>= 2) pass mod-11 checksum -> MST; single ambiguous row defaults to phone.
      if (lone.ambiguousMstPass >= 2 && lone.ambiguousMstPass > lone.ambiguousMstFail) {
        mapping.mst = lone.col;
        usedCols.add(lone.col);
      } else {
        mapping.phone = lone.col;
        usedCols.add(lone.col);
      }
    }
  } else if (mapping.mst === null && ambiguousCols.length > 0) {
    const mstChoice = [...ambiguousCols]
      .filter((s) => s.ambiguousMstPass > 0 && s.ambiguousMstPass >= s.ambiguousMstFail)
      .sort((a, b) => b.ambiguousMstPass - a.ambiguousMstPass || b.col - a.col)[0];
    if (mstChoice) {
      mapping.mst = mstChoice.col;
      usedCols.add(mstChoice.col);
    }
  } else if (mapping.phone === null && ambiguousCols.length > 0) {
    const phoneChoice = [...ambiguousCols].sort((a, b) => b.anyPhoneHits - a.anyPhoneHits || a.col - b.col)[0]!;
    mapping.phone = phoneChoice.col;
    usedCols.add(phoneChoice.col);
  }

  // Step C2: Allow a remaining non-mobile MST column (e.g. 01xxxxxxxx with checksum typos) with zero phone hits.
  if (mapping.mst === null) {
    const nonMobileMstChoice = [...colStats]
      .filter((s) => !usedCols.has(s.col) && s.anyPhoneHits === 0 && s.clearMstHits + s.nonMobileMstFail > 0)
      .sort((a, b) => b.clearMstHits + b.nonMobileMstFail - (a.clearMstHits + a.nonMobileMstFail) || b.col - a.col)[0];
    if (nonMobileMstChoice) {
      mapping.mst = nonMobileMstChoice.col;
      usedCols.add(nonMobileMstChoice.col);
    }
  }

  // Fallback phone column if still unmapped
  if (mapping.phone === null) {
    const bestFallbackPhone = [...colStats]
      .filter((s) => !usedCols.has(s.col) && s.anyPhoneHits > 0)
      .sort((a, b) => b.anyPhoneHits - a.anyPhoneHits || a.col - b.col)[0];
    if (bestFallbackPhone) {
      mapping.phone = bestFallbackPhone.col;
      usedCols.add(bestFallbackPhone.col);
    }
  }

  // 4. Remaining text columns in positional order: exclude blank and numeric/date/ID columns (e.g. STT, CCCD, bank accounts)
  // and map only name, role, company (never blindly map extra text columns into mst/phone/email).
  const excludedCols = new Set(colStats.filter((s) => s.nonEmpty === 0 || s.allNonText).map((s) => s.col));
  const remainingCols: number[] = [];
  for (let c = 0; c < maxCols; c += 1) {
    if (!usedCols.has(c) && !excludedCols.has(c)) remainingCols.push(c);
  }
  const fallbackOrder: readonly SignerContactImportField[] = ['name', 'role', 'company'];
  for (const field of fallbackOrder) {
    if (mapping[field] !== null) continue;
    const nextCol = remainingCols.shift();
    if (nextCol === undefined) break;
    mapping[field] = nextCol;
  }

  return mapping;
}

function emptyImportResult(): SignerContactImportResult {
  return {
    delimiter: ',',
    hasHeaderRow: false,
    detectedHeaders: [],
    columnMapping: emptyColumnMapping(),
    totalRows: 0,
    validCount: 0,
    duplicateCount: 0,
    errorCount: 0,
    warningCount: 0,
    truncatedRowCount: 0,
    unterminatedQuote: false,
    rows: [],
    validRows: [],
    duplicateRows: [],
    errorRows: [],
  };
}

/**
 * Parses raw CSV/TSV text (from clipboard paste or file upload), auto-detects headers,
 * validates name, email, phone, and 10/13-digit Vietnam MST, neutralizes untrusted text,
 * and flags duplicate emails both within the batch and against existing org contacts.
 */
export function parseAndValidateSignerContacts(
  rawText: string,
  options: ParseSignerContactImportOptions = {},
): SignerContactImportResult {
  if (!rawText || !rawText.trim()) {
    return emptyImportResult();
  }

  const maxRows =
    typeof options.maxRows === 'number' && Number.isFinite(options.maxRows) && options.maxRows > 0
      ? Math.min(Math.floor(options.maxRows), SIGNER_CONTACT_IMPORT_MAX_ROWS)
      : SIGNER_CONTACT_IMPORT_MAX_ROWS;

  const existingEmailSet = new Set<string>();
  for (const rawEmail of options.existingEmails ?? []) {
    const clean = sanitizeContactEmail(rawEmail);
    if (clean) existingEmailSet.add(clean);
  }
  const existingContactIdSet = new Set<string>();
  for (const rawId of options.existingContactIds ?? []) {
    const clean = rawId.trim();
    if (clean) existingContactIdSet.add(clean);
  }

  const delimiter = detectImportDelimiter(rawText);
  const parsed = parseDelimitedRows(rawText, delimiter, maxRows + 1);
  if (parsed.rows.length === 0) {
    return emptyImportResult();
  }

  const firstRow = parsed.rows[0]!;
  const headerDetection = detectHeaderRow(firstRow);
  const hasHeaderRow = headerDetection.isHeaderRow;
  const detectedHeaders = hasHeaderRow ? firstRow.map((h) => neutralizeContactText(h, 80)) : [];
  const allDataRows = hasHeaderRow ? parsed.rows.slice(1) : parsed.rows;
  const columnMapping = hasHeaderRow ? headerDetection.mapping : inferHeaderlessMapping(allDataRows);

  const truncatedRowCount = Math.max(0, allDataRows.length - maxRows) + parsed.skippedRowCount;
  const dataRows = allDataRows.slice(0, maxRows);

  const cellOf = (row: readonly string[], field: SignerContactImportField): string => {
    const idx = columnMapping[field];
    if (idx === null || idx < 0 || idx >= row.length) return '';
    return row[idx] ?? '';
  };

  // Pass 1: Sanitize and validate non-duplicate fields for every row.
  const draftRows = dataRows.map((rawRow, idx) => {
    const rowIndex = idx + 1;
    const rawName = cellOf(rawRow, 'name');
    const rawNameCollapsed = rawName
      .replace(CONTROL_CHARS_RE, ' ')
      .replace(HTML_TAG_RE, '')
      .replace(ANGLE_BRACKETS_RE, '')
      .replace(MULTI_SPACE_RE, ' ')
      .trim()
      .replace(LEADING_FORMULA_TRIGGER_RE, '')
      .trim();
    const nameTooLong = rawNameCollapsed.length > SIGNER_CONTACT_NAME_MAX_CHARS;
    const name = neutralizeContactText(rawName, SIGNER_CONTACT_NAME_MAX_CHARS);

    const email = sanitizeContactEmail(cellOf(rawRow, 'email'));
    const phone = sanitizeContactPhone(cellOf(rawRow, 'phone'));
    const role = neutralizeContactText(cellOf(rawRow, 'role'), SIGNER_CONTACT_ROLE_MAX_CHARS);
    const company = neutralizeContactText(cellOf(rawRow, 'company'), SIGNER_CONTACT_COMPANY_MAX_CHARS);
    const rawMst = cellOf(rawRow, 'mst').replace(CONTROL_CHARS_RE, '').trim();

    const errors: SignerContactImportIssue[] = [];
    const warnings: SignerContactImportIssue[] = [];

    if (!name) {
      errors.push({
        code: 'missing_name',
        field: 'name',
        severity: 'error',
      });
    } else if (nameTooLong) {
      errors.push({
        code: 'name_too_long',
        field: 'name',
        severity: 'error',
      });
    }

    let emailValid = false;
    if (email) {
      if (email.length <= SIGNER_CONTACT_EMAIL_MAX_CHARS && isMailAddress(email)) {
        emailValid = true;
      } else {
        errors.push({
          code: 'invalid_email',
          field: 'email',
          severity: 'error',
          detail: email,
        });
      }
    }

    if (phone && !isValidContactPhone(phone)) {
      errors.push({
        code: 'invalid_phone',
        field: 'phone',
        severity: 'error',
        detail: phone,
      });
    }

    if (!email && !phone) {
      errors.push({
        code: 'missing_contact_channel',
        field: 'email',
        severity: 'error',
      });
    }

    let normalizedMst = '';
    let mstKind: VietnamMstKind | null = null;
    let mstChecksumValid: boolean | null = null;

    if (rawMst) {
      let mstCheck = validateVietnamMst(rawMst);
      // Restore leading zero for 9-digit enterprise or 12-digit branch Excel numeric MST cells only when mod-11 checksum passes.
      if (!mstCheck.valid && /^\d{9}$/.test(rawMst)) {
        const paddedCheck = validateVietnamMst(`0${rawMst}`);
        if (paddedCheck.valid && paddedCheck.checksumValid === true) {
          mstCheck = paddedCheck;
        }
      } else if (!mstCheck.valid && /^[1-9]\d{11}$/.test(rawMst)) {
        const paddedBranch = validateVietnamMst(`0${rawMst}`);
        if (paddedBranch.valid && paddedBranch.kind === 'branch' && paddedBranch.checksumValid === true) {
          mstCheck = paddedBranch;
        }
      }
      if (mstCheck.valid) {
        normalizedMst = mstCheck.normalized;
        mstKind = mstCheck.kind;
        mstChecksumValid = mstCheck.checksumValid;
        if (mstCheck.checksumValid === false) {
          warnings.push({
            code: 'mst_checksum_warning',
            field: 'mst',
            severity: 'warning',
            detail: mstCheck.normalized,
          });
        }
      } else {
        normalizedMst = neutralizeContactText(rawMst, 40);
        errors.push({
          code: 'invalid_mst',
          field: 'mst',
          severity: 'error',
          detail: normalizedMst,
          mstErrorCode: mstCheck.errorCode,
        });
      }
    }

    return {
      rowIndex,
      name,
      email,
      emailValid,
      phone,
      role,
      company,
      mst: normalizedMst,
      mstKind,
      mstChecksumValid,
      errors,
      warnings,
      hasFieldErrors: errors.length > 0,
    };
  });

  // Pass 2: Pick winning row per valid email or phone-only contact identity
  // (prefer first row without field errors) and flag batch & existing-book duplicates.
  const winnerByKey = new Map<string, { rowIndex: number; hasFieldErrors: boolean }>();
  const dedupeKeyOf = (draft: (typeof draftRows)[number]): string | null => {
    if (draft.emailValid) return `email:${draft.email}`;
    if (!draft.email && draft.phone && draft.name) {
      return buildImportedContactId({ email: null, phone: draft.phone, name: draft.name });
    }
    return null;
  };

  for (const row of draftRows) {
    const key = dedupeKeyOf(row);
    if (!key) continue;
    const existing = winnerByKey.get(key);
    if (!existing) {
      winnerByKey.set(key, {
        rowIndex: row.rowIndex,
        hasFieldErrors: row.hasFieldErrors,
      });
    } else if (existing.hasFieldErrors && !row.hasFieldErrors) {
      winnerByKey.set(key, {
        rowIndex: row.rowIndex,
        hasFieldErrors: false,
      });
    }
  }

  const rows: ParsedSignerContactRow[] = draftRows.map((draft) => {
    const errors = [...draft.errors];
    const warnings = [...draft.warnings];
    let duplicateSource: 'batch' | 'existing' | null = null;
    let duplicateOfRowIndex: number | null = null;

    const dedupeKey = dedupeKeyOf(draft);
    if (draft.emailValid) {
      if (existingEmailSet.has(draft.email)) {
        duplicateSource = 'existing';
        warnings.push({
          code: 'duplicate_email_existing',
          field: 'email',
          severity: 'warning',
          detail: draft.email,
        });
      } else if (dedupeKey) {
        const winner = winnerByKey.get(dedupeKey);
        if (winner && winner.rowIndex !== draft.rowIndex) {
          duplicateSource = 'batch';
          duplicateOfRowIndex = winner.rowIndex;
          warnings.push({
            code: 'duplicate_email_in_batch',
            field: 'email',
            severity: 'warning',
            detail: draft.email,
            duplicateOfRowIndex: winner.rowIndex,
          });
        }
      }
    } else if (dedupeKey) {
      if (existingContactIdSet.has(dedupeKey)) {
        duplicateSource = 'existing';
        warnings.push({
          code: 'duplicate_email_existing',
          field: 'phone',
          severity: 'warning',
          detail: draft.phone,
        });
      } else {
        const winner = winnerByKey.get(dedupeKey);
        if (winner && winner.rowIndex !== draft.rowIndex) {
          duplicateSource = 'batch';
          duplicateOfRowIndex = winner.rowIndex;
          warnings.push({
            code: 'duplicate_email_in_batch',
            field: 'phone',
            severity: 'warning',
            detail: draft.phone,
            duplicateOfRowIndex: winner.rowIndex,
          });
        }
      }
    }

    const status: SignerContactImportRowStatus =
      errors.length > 0 ? 'error' : duplicateSource !== null ? 'duplicate' : 'valid';

    return {
      rowIndex: draft.rowIndex,
      name: draft.name,
      email: draft.email,
      phone: draft.phone,
      role: draft.role,
      company: draft.company,
      mst: draft.mst,
      mstKind: draft.mstKind,
      mstChecksumValid: draft.mstChecksumValid,
      status,
      duplicateSource,
      duplicateOfRowIndex,
      errors,
      warnings,
    };
  });

  const validRows = rows.filter((row) => row.status === 'valid');
  const duplicateRows = rows.filter((row) => row.status === 'duplicate');
  const errorRows = rows.filter((row) => row.status === 'error');
  const warningCount = validRows.filter((row) => row.warnings.length > 0).length;

  return {
    delimiter,
    hasHeaderRow,
    detectedHeaders,
    columnMapping,
    totalRows: rows.length,
    validCount: validRows.length,
    duplicateCount: duplicateRows.length,
    errorCount: errorRows.length,
    warningCount,
    truncatedRowCount,
    unterminatedQuote: parsed.unterminatedQuote,
    rows,
    validRows,
    duplicateRows,
    errorRows,
  };
}

export function normalizePhoneForIdentity(phone: string | null | undefined): string {
  const digits = (phone ?? '').replace(/\D/g, '');
  if (digits.startsWith('0084') && digits.length >= 12) {
    return `0${digits.slice(4)}`;
  }
  if (digits.startsWith('84') && digits.length >= 10) {
    return `0${digits.slice(2)}`;
  }
  return digits;
}

export function buildImportedContactId(input: {
  readonly email: string | null;
  readonly phone: string | null;
  readonly name: string;
}): string {
  if (input.email) {
    return `imported:email:${input.email.toLowerCase()}`;
  }
  const phoneDigits = normalizePhoneForIdentity(input.phone);
  return `imported:phone:${phoneDigits}|${input.name.toLowerCase()}`;
}

export function buildImportedSignerContacts(
  rows: readonly ParsedSignerContactRow[],
  nowIso: string = new Date().toISOString(),
): ImportedSignerContact[] {
  const result: ImportedSignerContact[] = [];
  const seenIds = new Set<string>();

  for (const row of rows) {
    if (row.status !== 'valid') continue;
    const email = row.email || null;
    const phone = row.phone || null;
    const id = buildImportedContactId({ email, phone, name: row.name });
    if (seenIds.has(id)) continue;
    seenIds.add(id);
    result.push({
      id,
      name: row.name,
      email,
      phone,
      role: row.role || null,
      company: row.company || null,
      mst: row.mst || null,
      importedAt: nowIso,
    });
  }

  return result;
}

export function signerContactBookStorageKey(
  orgSlug: string | null | undefined,
  userId: string | null | undefined,
): string | null {
  const normalizedOrg = typeof orgSlug === 'string' ? orgSlug.trim().toLowerCase() : '';
  const normalizedUser = typeof userId === 'string' ? userId.trim().toLowerCase() : '';
  if (!normalizedOrg || !normalizedUser) return null;
  return `${STORAGE_KEY_PREFIX}${normalizedOrg}:${normalizedUser}`;
}

export function clearAllSignerContactBooks(): void {
  const storage = getBrowserLocalStorage();
  if (!storage) return;
  try {
    const keysToRemove: string[] = [];
    for (let i = 0; i < storage.length; i += 1) {
      const k = storage.key(i);
      if (k && k.startsWith(STORAGE_KEY_PREFIX)) {
        keysToRemove.push(k);
      }
    }
    for (const k of keysToRemove) {
      storage.removeItem(k);
    }
  } catch {
    // Ignore storage access errors during sign-out cleanup.
  }
}

function getBrowserLocalStorage(): Storage | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

function parseStoredContactItem(raw: unknown): ImportedSignerContact | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const name = neutralizeContactText(typeof record.name === 'string' ? record.name : '', SIGNER_CONTACT_NAME_MAX_CHARS);
  if (!name) return null;
  const emailRaw = sanitizeContactEmail(typeof record.email === 'string' ? record.email : '');
  const email = emailRaw && isMailAddress(emailRaw) ? emailRaw : null;
  const phoneRaw = sanitizeContactPhone(typeof record.phone === 'string' ? record.phone : '');
  const phone = phoneRaw && isValidContactPhone(phoneRaw) ? phoneRaw : null;
  if (!email && !phone) return null;

  const role = neutralizeContactText(typeof record.role === 'string' ? record.role : '', SIGNER_CONTACT_ROLE_MAX_CHARS) || null;
  const company = neutralizeContactText(typeof record.company === 'string' ? record.company : '', SIGNER_CONTACT_COMPANY_MAX_CHARS) || null;
  const mstRaw = typeof record.mst === 'string' ? record.mst : '';
  const mstCheck = mstRaw ? validateVietnamMst(mstRaw) : null;
  const mst = mstCheck?.valid ? mstCheck.normalized : null;
  const importedAt =
    typeof record.importedAt === 'string' && record.importedAt.trim()
      ? record.importedAt.trim()
      : new Date(0).toISOString();

  return {
    id: buildImportedContactId({ email, phone, name }),
    name,
    email,
    phone,
    role,
    company,
    mst,
    importedAt,
  };
}

export function loadSavedSignerContacts(
  orgSlug: string | null | undefined,
  userId: string | null | undefined,
): ImportedSignerContact[] {
  const key = signerContactBookStorageKey(orgSlug, userId);
  if (!key) return [];
  const storage = getBrowserLocalStorage();
  if (!storage) return [];

  try {
    const raw = storage.getItem(key);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const deduped = new Map<string, ImportedSignerContact>();
    for (const item of parsed) {
      const contact = parseStoredContactItem(item);
      if (!contact) continue;
      if (!deduped.has(contact.id)) {
        deduped.set(contact.id, contact);
      }
      if (deduped.size >= SIGNER_CONTACT_BOOK_MAX_ITEMS) break;
    }
    return Array.from(deduped.values());
  } catch {
    return [];
  }
}

export function saveImportedSignerContacts(
  orgSlug: string | null | undefined,
  userId: string | null | undefined,
  incoming: readonly ImportedSignerContact[],
): SaveImportedSignerContactsResult {
  const key = signerContactBookStorageKey(orgSlug, userId);
  if (!key) {
    return {
      contacts: [],
      addedCount: 0,
      skippedDuplicateCount: 0,
      skippedCapacityCount: 0,
      persisted: false,
    };
  }

  const storage = getBrowserLocalStorage();
  if (!storage) {
    return {
      contacts: [],
      addedCount: 0,
      skippedDuplicateCount: 0,
      skippedCapacityCount: 0,
      persisted: false,
    };
  }

  const existing = loadSavedSignerContacts(orgSlug, userId);
  const existingIds = new Set(existing.map((c) => c.id));
  const existingEmails = new Set(
    existing
      .map((c) => c.email?.toLowerCase() ?? '')
      .filter((email) => email.length > 0),
  );

  const merged = [...existing];
  let addedCount = 0;
  let skippedDuplicateCount = 0;
  let skippedCapacityCount = 0;

  for (const contact of incoming) {
    const emailLower = contact.email?.toLowerCase() ?? '';
    if (existingIds.has(contact.id) || (emailLower && existingEmails.has(emailLower))) {
      skippedDuplicateCount += 1;
      continue;
    }
    if (merged.length >= SIGNER_CONTACT_BOOK_MAX_ITEMS) {
      skippedCapacityCount += 1;
      continue;
    }
    existingIds.add(contact.id);
    if (emailLower) existingEmails.add(emailLower);
    merged.push(contact);
    addedCount += 1;
  }

  try {
    storage.setItem(key, JSON.stringify(merged));
  } catch {
    return {
      contacts: existing,
      addedCount: 0,
      skippedDuplicateCount: 0,
      skippedCapacityCount: 0,
      persisted: false,
    };
  }

  return {
    contacts: merged,
    addedCount,
    skippedDuplicateCount,
    skippedCapacityCount,
    persisted: true,
  };
}

/**
 * #12657 session fencing predicate: only abort an in-flight import on a real sign-out
 * or session switch (same-session SIGNED_IN or TOKEN_REFRESHED stays valid).
 */
export function shouldAbortContactImportSession(
  event: string,
  nextSessionId: string | null,
  pinnedSessionId: string | null | undefined,
): boolean {
  if (event === 'SIGNED_OUT') return true;
  if (event === 'TOKEN_REFRESHED') return false;
  if (pinnedSessionId === undefined) return false;
  if (nextSessionId === null) return true;
  return pinnedSessionId !== nextSessionId;
}

function defaultFormatImportError(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error);
}

/**
 * Executes an async or sync contact import with strict #12657 org/session scope fencing:
 * verifies `isScopeCurrent()` before and after persisting so stale org/session/modal writes
 * are aborted without mutating the active view.
 */
export async function executeScopedSignerContactImport(
  input: ScopedSignerContactImportInput,
): Promise<ScopedSignerContactImportOutcome> {
  if (!input.isScopeCurrent()) {
    return { status: 'aborted', addedCount: 0, skippedDuplicateCount: 0 };
  }

  try {
    const res = await input.persist(input.contacts);
    if (!input.isScopeCurrent()) {
      return { status: 'aborted', addedCount: 0, skippedDuplicateCount: 0 };
    }
    const addedCount =
      res && typeof res.addedCount === 'number' && Number.isFinite(res.addedCount)
        ? Math.max(0, Math.floor(res.addedCount))
        : input.contacts.length;
    const skippedDuplicateCount =
      res && typeof res.skippedDuplicateCount === 'number' && Number.isFinite(res.skippedDuplicateCount)
        ? Math.max(0, Math.floor(res.skippedDuplicateCount))
        : 0;
    return {
      status: 'imported',
      addedCount,
      skippedDuplicateCount,
    };
  } catch (error) {
    if (!input.isScopeCurrent()) {
      return { status: 'aborted', addedCount: 0, skippedDuplicateCount: 0 };
    }
    const formatErr = input.formatError ?? defaultFormatImportError;
    return {
      status: 'error',
      addedCount: 0,
      skippedDuplicateCount: 0,
      errorMessage: formatErr(error),
    };
  }
}
