// SPDX-License-Identifier: AGPL-3.0-only
// Browser-only CSV/TSV/XLSX parsing, VN/EN column mapping heuristics, deterministic recipient validation,
// template eligibility checks, and formula-safe CSV generation for eSign Slice 8b (#6297).
import {
  SIGN_BULK_CHECK_HEADERS_MAX,
  SIGN_BULK_MAX_RECIPIENTS,
  SIGN_DOCX_MAX_VAR_VALUE_CHARS,
  isMailAddress,
  sanitizeBulkMergeValue,
  sanitizeBulkSingleLineText,
  type SignBulkRecipientInput,
  type SignBulkRecipientSummary,
  type SignBulkRowIssue,
} from '@ludy/kernel-contract';
import { foldHeader, sheetToTable, type ParsedCsv } from './contact-csv.ts';
import type { SignDeliveryMode, SignTemplateDetail, SignTemplateRoleRecord } from './sign-api.ts';
import { MAX_XLSX_BYTES, XlsxError, readFirstSheet } from './xlsx.ts';

export type BulkTargetField = 'name' | 'email' | 'phone' | `var:${string}`;

export type BulkFileParseErrorCode =
  | 'empty'
  | 'too_large'
  | 'macro'
  | 'formula'
  | 'not_xlsx'
  | 'unsupported_xlsx'
  | 'unterminated_csv'
  | 'too_wide'
  | 'no_rows'
  | 'too_many_rows'
  | 'too_many_headers';

export class BulkFileParseError extends Error {
  readonly code: BulkFileParseErrorCode;

  constructor(code: BulkFileParseErrorCode, message: string) {
    super(message);
    this.name = 'BulkFileParseError';
    this.code = code;
  }
}

export interface BulkDraftRowInput {
  rowIndex: number;
  name: string;
  email: string;
  phone: string;
  crmPartyId: string | null;
  mergeValues: Record<string, string>;
  rawCells: Record<string, string>;
}

export interface BulkValidatedRow extends BulkDraftRowInput {
  sanitizedName: string;
  sanitizedEmail: string | null;
  sanitizedPhone: string | null;
  sanitizedMergeValues: Record<string, string>;
  errors: SignBulkRowIssue[];
  warnings: SignBulkRowIssue[];
  isValid: boolean;
}

export interface BulkValidationSummary {
  totalRows: number;
  validRows: number;
  invalidRows: number;
  duplicateEmailCount: number;
  missingEmailCount: number;
  invalidEmailCount: number;
  missingNameCount: number;
  missingMergeVarCount: number;
  tagInjectionSanitizedCount: number;
  invalidPhoneCount: number;
  rows: BulkValidatedRow[];
  issues: SignBulkRowIssue[];
  validRecipients: SignBulkRecipientInput[];
}

export type BulkTemplateEligibilityReason =
  | 'ok'
  | 'not_active'
  | 'not_inspected'
  | 'invalid_roles'
  | 'missing_signature_field'
  | 'merge_vars_no_docx';

export interface BulkTemplateEligibility {
  eligible: boolean;
  reason: BulkTemplateEligibilityReason;
  targetRole: SignTemplateRoleRecord | null;
  hasSourceDocx: boolean;
  mergeVariables: string[];
}

const PERSON_NAME_ALIASES: readonly string[] = [
  'ho ten',
  'ho va ten',
  'ten',
  'ten nguoi nhan',
  'ten nguoi ky',
  'nguoi nhan',
  'nguoi ky',
  'khach hang',
  'ten khach hang',
  'full name',
  'name',
  'recipient',
  'recipient name',
  'signer',
  'signer name',
  'contact',
  'contact name',
];

const COMPANY_FALLBACK_ALIASES: readonly string[] = [
  'ten cong ty',
  'cong ty',
  'company',
  'company name',
  'don vi',
  'ten don vi',
  'to chuc',
  'organization',
  'organisation',
];

const EMAIL_ALIASES: readonly string[] = [
  'email',
  'e mail',
  'mail',
  'thu dien tu',
  'dia chi email',
  'email nguoi nhan',
  'email nguoi ky',
  'recipient email',
  'signer email',
];

const PHONE_ALIASES: readonly string[] = [
  'so dien thoai',
  'dien thoai',
  'sdt',
  'phone',
  'phone number',
  'mobile',
  'tel',
  'di dong',
  'zalo',
  'so zalo',
];

const MERGE_VAR_ALIAS_GROUPS: ReadonlyArray<{ candidates: readonly string[]; aliases: readonly string[] }> = [
  { candidates: ['ten_cong_ty', 'cong_ty', 'company', 'company_name'], aliases: COMPANY_FALLBACK_ALIASES },
  { candidates: ['ma_so_thue', 'mst', 'tax_code', 'tax_id'], aliases: ['mst', 'ma so thue', 'tax code', 'tax id', 'vat id'] },
  { candidates: ['dia_chi', 'address'], aliases: ['dia chi', 'address', 'dia chi cong ty'] },
  { candidates: ['so_tien', 'gia_tri', 'amount', 'contract_value', 'tong_tien'], aliases: ['so tien', 'gia tri', 'gia tri hop dong', 'amount', 'contract value', 'total'] },
  { candidates: ['ho_ten', 'ten_khach_hang', 'nguoi_dai_dien', 'full_name'], aliases: PERSON_NAME_ALIASES },
  { candidates: ['so_hop_dong', 'contract_no', 'contract_number'], aliases: ['so hop dong', 'ma hop dong', 'contract no', 'contract number'] },
  { candidates: ['ngay_ky', 'ngay_hieu_luc', 'effective_date'], aliases: ['ngay ky', 'ngay hieu luc', 'effective date', 'start date'] },
];

const PHONE_DIGIT_PATTERN = /\d/g;
const PHONE_ALLOWED_CHARS = /^[+\d\s().-]+$/;
const PLAIN_SIGNED_VALUE = /^(?:[+-]\d+(?:\.\d+)?|\+\d+(?: \d+)+)$/;
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

export function csvCell(value: string): string {
  const safe = /^[=+\-@\t\r]/.test(value) && !PLAIN_SIGNED_VALUE.test(value) ? `'${value}` : value;
  return `"${safe.replace(/"/g, '""')}"`;
}

export function isBulkSpreadsheetXlsx(file: Pick<File, 'name' | 'type'>): boolean {
  const name = file.name.trim().toLowerCase();
  const type = file.type.trim().toLowerCase();
  return name.endsWith('.xlsx') || type === XLSX_MIME;
}

function detectCsvDelimiter(sample: string): string {
  const lines = sample.split(/\r?\n/).filter((l) => l.trim() !== '').slice(0, 20);
  const counts = (d: string) =>
    lines.map((line) => {
      let n = 0;
      let quoted = false;
      for (const ch of line) {
        if (ch === '"') quoted = !quoted;
        else if (ch === d && !quoted) n += 1;
      }
      return n;
    });
  const scored = [',', ';', '\t'].map((d) => {
    const n = counts(d);
    const head = n[0] ?? 0;
    return { d, head, consistent: head > 0 && n.every((x) => x === head) };
  });
  scored.sort((a, b) => Number(b.consistent) - Number(b.consistent) || b.head - a.head);
  return scored[0]?.d ?? ',';
}

function parseBoundedBulkCsv(raw: string): ParsedCsv {
  const text = raw.replace(/^\uFEFF/, '');
  const delimiter = detectCsvDelimiter(text.slice(0, 65_536));
  const lines: string[][] = [];
  let row: string[] = [];
  let value = '';
  let quoted = false;

  const endCell = () => {
    row.push(value);
    value = '';
    if (lines.length === 0 && row.length > SIGN_BULK_CHECK_HEADERS_MAX) {
      throw new BulkFileParseError(
        'too_many_headers',
        `At most ${SIGN_BULK_CHECK_HEADERS_MAX} columns are supported`,
      );
    }
    if (lines.length > 0 && row.length > SIGN_BULK_CHECK_HEADERS_MAX) {
      throw new BulkFileParseError('too_wide', 'Spreadsheet has too many columns');
    }
  };

  const endRow = () => {
    endCell();
    if (row.some((c) => c.trim() !== '')) {
      lines.push(row);
      if (lines.length > SIGN_BULK_MAX_RECIPIENTS + 1) {
        throw new BulkFileParseError(
          'too_many_rows',
          `At most ${SIGN_BULK_MAX_RECIPIENTS} recipients are allowed per batch`,
        );
      }
    }
    row = [];
  };

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] as string;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        value += '"';
        i += 1;
      } else if (ch === '"') {
        quoted = false;
      } else {
        value += ch;
      }
    } else if (ch === '"' && value === '') {
      quoted = true;
    } else if (ch === delimiter) {
      endCell();
    } else if (ch === '\n') {
      endRow();
    } else if (ch !== '\r') {
      value += ch;
    }
  }
  if (value !== '' || row.length > 0) {
    endRow();
  }
  const [header = [], ...rows] = lines;
  return {
    header: header.map((h) => h.trim()),
    rows,
    ...(quoted ? { unterminated: true as const } : {}),
  };
}

export async function parseBulkSpreadsheetFile(file: File): Promise<ParsedCsv> {
  if (file.size === 0) {
    throw new BulkFileParseError('empty', 'Selected file is empty');
  }
  if (file.size > MAX_XLSX_BYTES) {
    throw new BulkFileParseError('too_large', 'Selected file exceeds the 5 MB limit');
  }

  let parsed: ParsedCsv;
  if (isBulkSpreadsheetXlsx(file)) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    try {
      const sheet = await readFirstSheet(bytes, { refuseMacros: true, refuseFormulas: true });
      parsed = sheetToTable(sheet);
    } catch (error) {
      if (error instanceof XlsxError) {
        if (error.reason === 'macro') throw new BulkFileParseError('macro', error.message);
        if (error.reason === 'formula') throw new BulkFileParseError('formula', error.message);
        if (error.reason === 'too_large') throw new BulkFileParseError('too_large', error.message);
        if (error.reason === 'unsupported') throw new BulkFileParseError('unsupported_xlsx', error.message);
        throw new BulkFileParseError('not_xlsx', error.message);
      }
      throw new BulkFileParseError('not_xlsx', 'Could not read Excel file');
    }
    if (parsed.tooWide) {
      throw new BulkFileParseError('too_wide', 'Spreadsheet has too many columns');
    }
  } else {
    const text = await file.text();
    parsed = parseBoundedBulkCsv(text);
    if (parsed.unterminated) {
      throw new BulkFileParseError('unterminated_csv', 'CSV file has an unclosed quote');
    }
  }

  if (parsed.header.length === 0 || parsed.rows.length === 0) {
    throw new BulkFileParseError('no_rows', 'File contains no recipient data rows');
  }
  if (parsed.header.length > SIGN_BULK_CHECK_HEADERS_MAX) {
    throw new BulkFileParseError('too_many_headers', `At most ${SIGN_BULK_CHECK_HEADERS_MAX} columns are supported`);
  }
  if (parsed.rows.length > SIGN_BULK_MAX_RECIPIENTS) {
    throw new BulkFileParseError('too_many_rows', `At most ${SIGN_BULK_MAX_RECIPIENTS} recipients are allowed per batch`);
  }
  return parsed;
}

export function guessBulkColumnMapping(
  headers: readonly string[],
  mergeVariables: readonly string[],
): (BulkTargetField | null)[] {
  const folded = headers.map(foldHeader);
  const hasPersonHeader = folded.some((h) => PERSON_NAME_ALIASES.includes(h));
  const mergeVarFolded = new Map<string, string>();
  for (const v of mergeVariables) {
    mergeVarFolded.set(foldHeader(v), v);
  }

  const taken = new Set<BulkTargetField>();

  return folded.map((h) => {
    if (!h) return null;

    if (!taken.has('email') && EMAIL_ALIASES.includes(h)) {
      taken.add('email');
      return 'email';
    }
    if (!taken.has('phone') && PHONE_ALIASES.includes(h)) {
      taken.add('phone');
      return 'phone';
    }
    const nameMatches = hasPersonHeader
      ? PERSON_NAME_ALIASES.includes(h)
      : PERSON_NAME_ALIASES.includes(h) || COMPANY_FALLBACK_ALIASES.includes(h);
    if (!taken.has('name') && nameMatches) {
      taken.add('name');
      return 'name';
    }

    const directVar = mergeVarFolded.get(h);
    if (directVar) {
      const target: BulkTargetField = `var:${directVar}`;
      if (!taken.has(target)) {
        taken.add(target);
        return target;
      }
    }

    for (const group of MERGE_VAR_ALIAS_GROUPS) {
      if (!group.aliases.includes(h)) continue;
      const matchedVar = group.candidates.find(
        (candidate) => mergeVariables.includes(candidate) && !taken.has(`var:${candidate}`),
      );
      if (matchedVar) {
        const target: BulkTargetField = `var:${matchedVar}`;
        taken.add(target);
        return target;
      }
    }

    return null;
  });
}

export function applyServerHeaderSuggestions(
  headers: readonly string[],
  currentMapping: readonly (BulkTargetField | null)[],
  suggestions: ReadonlyArray<{ header: string; targetField: string }>,
  mergeVariables: readonly string[],
): (BulkTargetField | null)[] {
  const mergeSet = new Set(mergeVariables);
  const exactCounts = new Map<string, number>();
  for (const h of headers) {
    const key = h.trim().slice(0, 120);
    if (key) {
      exactCounts.set(key, (exactCounts.get(key) ?? 0) + 1);
    }
  }

  const byExactHeader = new Map<string, BulkTargetField>();
  for (const s of suggestions) {
    const cleanTarget = s.targetField.startsWith('mergeValues.')
      ? s.targetField.slice('mergeValues.'.length)
      : s.targetField;
    let mapped: BulkTargetField | null = null;
    if (cleanTarget === 'name' || cleanTarget === 'email' || cleanTarget === 'phone') {
      mapped = cleanTarget;
    } else if (mergeSet.has(cleanTarget)) {
      mapped = `var:${cleanTarget}`;
    }
    const headerKey = s.header.trim().slice(0, 120);
    if (mapped && headerKey && exactCounts.get(headerKey) === 1 && !byExactHeader.has(headerKey)) {
      byExactHeader.set(headerKey, mapped);
    }
  }

  const next: (BulkTargetField | null)[] = [...currentMapping];
  const taken = new Set<BulkTargetField>();

  // Pass 1: apply approved server suggestions first so they supersede conflicting earlier columns.
  headers.forEach((h, idx) => {
    const headerKey = h.trim().slice(0, 120);
    const suggested = byExactHeader.get(headerKey);
    if (suggested && !taken.has(suggested)) {
      next[idx] = suggested;
      taken.add(suggested);
    } else {
      next[idx] = null;
    }
  });

  // Pass 2: preserve existing manual/guessed mappings for columns without an approved override.
  headers.forEach((_h, idx) => {
    if (next[idx] !== null) return;
    const prev = currentMapping[idx] ?? null;
    if (prev && !taken.has(prev)) {
      next[idx] = prev;
      taken.add(prev);
    }
  });
  return next;
}

export function buildMappedBulkDraftRows(
  parsed: ParsedCsv,
  mapping: readonly (BulkTargetField | null)[],
  mergeVariables: readonly string[],
): BulkDraftRowInput[] {
  const mergeSet = new Set(mergeVariables);
  return parsed.rows.map((cells, rowOffset) => {
    let name = '';
    let email = '';
    let phone = '';
    const mergeValues: Record<string, string> = {};
    const rawCells: Record<string, string> = {};

    parsed.header.forEach((colHeader, colIdx) => {
      const raw = (cells[colIdx] ?? '').trim();
      const key = colHeader.trim().slice(0, 120);
      if (key && raw) {
        rawCells[key] = raw.slice(0, 500);
      }
      const target = mapping[colIdx] ?? null;
      if (!target) return;

      const isNumericXlsx = parsed.numeric?.[rowOffset]?.[colIdx] === true;
      const cellValue =
        target === 'phone' && isNumericXlsx && /^(?:\d{9}|[2-8]\d{9})$/.test(raw) ? `0${raw}` : raw;

      if (target === 'name') name = cellValue;
      else if (target === 'email') email = cellValue;
      else if (target === 'phone') phone = cellValue;
      else if (target.startsWith('var:')) {
        const varKey = target.slice(4);
        if (mergeSet.has(varKey)) {
          mergeValues[varKey] = cellValue;
        }
      }
    });

    return {
      rowIndex: rowOffset + 1,
      name,
      email,
      phone,
      crmPartyId: null,
      mergeValues,
      rawCells,
    };
  });
}

export function validateBulkDraftRows(
  rows: readonly BulkDraftRowInput[],
  options: {
    deliveryMode: SignDeliveryMode;
    requireEmailOtp: boolean;
    mergeVariables: readonly string[];
    requireMergeValues: boolean;
  },
): BulkValidationSummary {
  const needEmail = options.deliveryMode === 'email' || options.requireEmailOtp;
  const emailRowIndices = new Map<string, number[]>();

  const preliminary = rows.map((row) => {
    const sanitizedName = sanitizeBulkSingleLineText(row.name);
    const sanitizedEmail = sanitizeBulkSingleLineText(row.email).toLowerCase() || null;
    const sanitizedPhone = sanitizeBulkSingleLineText(row.phone) || null;
    if (sanitizedEmail) {
      const list = emailRowIndices.get(sanitizedEmail) ?? [];
      list.push(row.rowIndex);
      emailRowIndices.set(sanitizedEmail, list);
    }
    return { row, sanitizedName, sanitizedEmail, sanitizedPhone };
  });

  let duplicateEmailCount = 0;
  let missingEmailCount = 0;
  let invalidEmailCount = 0;
  let missingNameCount = 0;
  let missingMergeVarCount = 0;
  let tagInjectionSanitizedCount = 0;
  let invalidPhoneCount = 0;
  const allIssues: SignBulkRowIssue[] = [];

  const validatedRows: BulkValidatedRow[] = preliminary.map(({ row, sanitizedName, sanitizedEmail, sanitizedPhone }) => {
    const errors: SignBulkRowIssue[] = [];
    const warnings: SignBulkRowIssue[] = [];

    if (!sanitizedName || sanitizedName.length > 200) {
      missingNameCount += 1;
      errors.push({
        rowIndex: row.rowIndex,
        code: 'missing_name',
        field: 'name',
        detail: 'Missing or invalid recipient name',
      });
    }

    if (!sanitizedEmail) {
      if (needEmail) {
        missingEmailCount += 1;
        errors.push({
          rowIndex: row.rowIndex,
          code: 'missing_email',
          field: 'email',
          detail: 'Email is required for email delivery or OTP verification',
        });
      }
    } else {
      if (sanitizedEmail.length > 320 || !isMailAddress(sanitizedEmail)) {
        invalidEmailCount += 1;
        errors.push({
          rowIndex: row.rowIndex,
          code: 'invalid_email',
          field: 'email',
          detail: sanitizedEmail,
        });
      }
      if ((emailRowIndices.get(sanitizedEmail)?.length ?? 0) > 1) {
        duplicateEmailCount += 1;
        errors.push({
          rowIndex: row.rowIndex,
          code: 'duplicate_email',
          field: 'email',
          detail: sanitizedEmail,
        });
      }
    }

    if (sanitizedPhone) {
      if (sanitizedPhone.length > 40) {
        invalidPhoneCount += 1;
        errors.push({
          rowIndex: row.rowIndex,
          code: 'invalid_phone',
          field: 'phone',
          detail: 'Phone exceeds 40 characters',
        });
      } else {
        const digits = sanitizedPhone.match(PHONE_DIGIT_PATTERN)?.length ?? 0;
        if (!PHONE_ALLOWED_CHARS.test(sanitizedPhone) || digits < 7) {
          invalidPhoneCount += 1;
          warnings.push({
            rowIndex: row.rowIndex,
            code: 'invalid_phone',
            field: 'phone',
            detail: sanitizedPhone,
          });
        }
      }
    }

    const sanitizedMergeValues: Record<string, string> = {};
    for (const varKey of options.mergeVariables) {
      const rawValue = row.mergeValues[varKey] ?? '';
      const cleaned = sanitizeBulkMergeValue(rawValue);
      if (cleaned.hadTagInjection) {
        tagInjectionSanitizedCount += 1;
        warnings.push({
          rowIndex: row.rowIndex,
          code: 'tag_injection_stripped',
          field: varKey,
          detail: varKey,
        });
      }
      if (cleaned.value.length > SIGN_DOCX_MAX_VAR_VALUE_CHARS) {
        errors.push({
          rowIndex: row.rowIndex,
          code: 'merge_var_too_long',
          field: varKey,
          detail: varKey,
        });
      } else if (options.requireMergeValues && !cleaned.value) {
        missingMergeVarCount += 1;
        errors.push({
          rowIndex: row.rowIndex,
          code: 'missing_merge_var',
          field: varKey,
          detail: varKey,
        });
      }
      if (cleaned.value) {
        sanitizedMergeValues[varKey] = cleaned.value.slice(0, SIGN_DOCX_MAX_VAR_VALUE_CHARS);
      }
    }

    allIssues.push(...errors, ...warnings);

    return {
      ...row,
      sanitizedName,
      sanitizedEmail,
      sanitizedPhone,
      sanitizedMergeValues,
      errors,
      warnings,
      isValid: errors.length === 0,
    };
  });

  const validRowsList = validatedRows.filter((r) => r.isValid);
  const validRecipients: SignBulkRecipientInput[] = validRowsList.map((r) => ({
    name: r.sanitizedName,
    ...(r.sanitizedEmail ? { email: r.sanitizedEmail } : {}),
    ...(r.sanitizedPhone ? { phone: r.sanitizedPhone } : {}),
    ...(r.crmPartyId ? { crmPartyId: r.crmPartyId } : {}),
    ...(Object.keys(r.sanitizedMergeValues).length > 0 ? { mergeValues: r.sanitizedMergeValues } : {}),
  }));

  return {
    totalRows: validatedRows.length,
    validRows: validRowsList.length,
    invalidRows: validatedRows.length - validRowsList.length,
    duplicateEmailCount,
    missingEmailCount,
    invalidEmailCount,
    missingNameCount,
    missingMergeVarCount,
    tagInjectionSanitizedCount,
    invalidPhoneCount,
    rows: validatedRows,
    issues: allIssues,
    validRecipients,
  };
}

export function evaluateBulkTemplateEligibility(detail: SignTemplateDetail): BulkTemplateEligibility {
  const docs = detail.documents ?? [];
  const mergeSet = new Set<string>();
  const mergeVariables: string[] = [];
  for (const d of docs) {
    for (const v of d.mergeVariables ?? []) {
      if (!mergeSet.has(v)) {
        mergeSet.add(v);
        mergeVariables.push(v);
      }
    }
  }
  for (const v of detail.template.mergeVariables ?? []) {
    if (!mergeSet.has(v)) {
      mergeSet.add(v);
      mergeVariables.push(v);
    }
  }
  const hasSourceDocx = Boolean(
    detail.template.sourceDocxFileId || docs.some((d) => Boolean(d.sourceDocxFileId)),
  );

  if (detail.template.status !== 'active') {
    return { eligible: false, reason: 'not_active', targetRole: null, hasSourceDocx, mergeVariables };
  }
  if (
    detail.template.inspectStatus !== 'passed' ||
    detail.template.pageCount === null ||
    docs.some((d) => d.inspectStatus !== 'passed' || d.pageCount === null)
  ) {
    return { eligible: false, reason: 'not_inspected', targetRole: null, hasSourceDocx, mergeVariables };
  }
  if (mergeVariables.length > 0 && !hasSourceDocx) {
    return { eligible: false, reason: 'merge_vars_no_docx', targetRole: null, hasSourceDocx, mergeVariables };
  }

  const nonCc = detail.roles.filter((r) => r.signerRole !== 'cc');
  const dynamicRoles = nonCc.filter((r) => !r.fixedUserId);
  if (dynamicRoles.length !== 1) {
    return { eligible: false, reason: 'invalid_roles', targetRole: null, hasSourceDocx, mergeVariables };
  }
  const targetRole = dynamicRoles[0]!;
  const sigRoleIds = new Set(
    detail.fields
      .filter((f) => f.fieldType === 'signature' || f.fieldType === 'stamp')
      .map((f) => f.templateRoleId),
  );
  if (!nonCc.every((r) => r.signerRole !== 'signer' || sigRoleIds.has(r.id))) {
    return { eligible: false, reason: 'missing_signature_field', targetRole, hasSourceDocx, mergeVariables };
  }

  return { eligible: true, reason: 'ok', targetRole, hasSourceDocx, mergeVariables };
}

export function buildSampleBulkCsv(mergeVariables: readonly string[], locale: 'vi' | 'en'): string {
  const baseHeaders = locale === 'vi' ? ['ho_ten', 'email', 'so_dien_thoai'] : ['full_name', 'email', 'phone'];
  const header = [...baseHeaders, ...mergeVariables];
  const row1Vars = mergeVariables.map((v, idx) =>
    locale === 'vi' ? `Gia tri mau ${v} #1 (${idx + 1})` : `Sample ${v} #1`,
  );
  const row2Vars = mergeVariables.map((v, idx) =>
    locale === 'vi' ? `Gia tri mau ${v} #2 (${idx + 1})` : `Sample ${v} #2`,
  );
  const rows = [
    [locale === 'vi' ? 'Nguyễn Văn An' : 'Nguyen Van An', 'an.nguyen@example.com', '0901234567', ...row1Vars],
    [locale === 'vi' ? 'Trần Thị Bình' : 'Tran Thi Binh', 'binh.tran@example.com', '0912345678', ...row2Vars],
  ];
  const lines = [header.map(csvCell).join(','), ...rows.map((r) => r.map(csvCell).join(','))];
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

export function buildBulkResultsCsv(input: {
  recipients: readonly SignBulkRecipientSummary[];
  locale: 'vi' | 'en';
  statusLabel: (status: SignBulkRecipientSummary['status']) => string;
  errorLabel: (errorCode: string | null) => string;
}): string {
  const header =
    input.locale === 'vi'
      ? ['STT', 'Họ và tên', 'Email', 'Số điện thoại', 'Trạng thái', 'Mã lỗi / Ghi chú', 'Mã hồ sơ ký', 'Số lần thử', 'Thời điểm xử lý']
      : ['Row', 'Full name', 'Email', 'Phone', 'Status', 'Error / Note', 'Envelope ID', 'Attempts', 'Processed at'];
  const lines = [header.map(csvCell).join(',')];
  for (const r of input.recipients) {
    lines.push(
      [
        String(r.rowIndex),
        r.recipientName,
        r.recipientEmail ?? '',
        r.recipientPhone ?? '',
        input.statusLabel(r.status),
        input.errorLabel(r.errorCode),
        r.envelopeId ?? '',
        String(r.attempts),
        r.processedAt ?? '',
      ]
        .map(csvCell)
        .join(','),
    );
  }
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

export function downloadBulkCsvFile(filename: string, content: string): void {
  const blob = new Blob([content], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 100);
}
