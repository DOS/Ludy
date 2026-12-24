// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic client-side Bulk Send CSV/XLSX Pre-Flight Dry-Run, 1-click auto-trim & deduplicate,
// and RFC 4180 formula-injection-safe error-row CSV exporter (#12412, Wave 42D Slice 130).
import {
  SIGN_BULK_CHECK_HEADERS_MAX,
  SIGN_DOCX_MAX_VAR_VALUE_CHARS,
  isMailAddress,
  sanitizeBulkMergeValue,
  sanitizeBulkMultiLineText,
  sanitizeBulkSingleLineText,
} from '@ludy/kernel-contract';
import type { ParsedCsv } from '../../lib/contact-csv.ts';
import type { SignDeliveryMode } from '../../lib/sign-api.ts';
import type { BulkDraftRowInput, BulkTargetField } from '../../lib/sign-bulk-csv.ts';

export type BulkPreflightIssueSeverity = 'error' | 'warning';

export type BulkPreflightRowIssueCode =
  | 'missing_name'
  | 'missing_email'
  | 'invalid_email'
  | 'duplicate_email'
  | 'extra_whitespace'
  | 'invalid_phone'
  | 'phone_too_long'
  | 'missing_merge_var'
  | 'merge_var_too_long'
  | 'tag_injection_stripped';

export type BulkPreflightMissingColumnCode =
  | 'missing_name_column'
  | 'missing_email_column'
  | 'missing_merge_var_column';

export interface BulkPreflightMissingColumnIssue {
  readonly code: BulkPreflightMissingColumnCode;
  readonly field: string;
}

export interface BulkPreflightRowIssue {
  readonly rowIndex: number;
  readonly code: BulkPreflightRowIssueCode;
  readonly severity: BulkPreflightIssueSeverity;
  readonly field: string;
  readonly autoFixable: boolean;
  readonly detail?: string | undefined;
  readonly duplicateOfRowIndex?: number | undefined;
}

export interface BulkPreflightRowReport {
  readonly rowIndex: number;
  readonly rawRowOffset: number;
  readonly name: string;
  readonly email: string;
  readonly phone: string;
  readonly normalizedEmail: string | null;
  readonly mergeValues: Readonly<Record<string, string>>;
  readonly rawMergeValues: Readonly<Record<string, string>>;
  readonly errors: readonly BulkPreflightRowIssue[];
  readonly warnings: readonly BulkPreflightRowIssue[];
  readonly isDuplicateRepeat: boolean;
  readonly duplicateOfRowIndex: number | null;
  readonly hasExtraWhitespace: boolean;
  readonly whitespaceFields: readonly string[];
  readonly isReady: boolean;
}

export interface BulkPreflightReport {
  readonly totalRows: number;
  readonly readyRows: number;
  readonly errorRows: number;
  readonly warningRows: number;
  readonly duplicateEmailRows: number;
  readonly extraWhitespaceRows: number;
  readonly extraWhitespaceCellCount: number;
  readonly invalidEmailRows: number;
  readonly missingEmailRows: number;
  readonly missingNameRows: number;
  readonly missingMergeVarRows: number;
  readonly missingRequiredColumns: readonly BulkPreflightMissingColumnIssue[];
  readonly rows: readonly BulkPreflightRowReport[];
  readonly issueRows: readonly BulkPreflightRowReport[];
  readonly errorRowsList: readonly BulkPreflightRowReport[];
  readonly canAutoClean: boolean;
  readonly hasBlockingIssues: boolean;
}

export interface BulkPreflightInput {
  readonly rows: readonly BulkDraftRowInput[];
  readonly rawTable?: ParsedCsv | null | undefined;
  readonly columnMapping?: readonly (BulkTargetField | null)[] | undefined;
  readonly deliveryMode: SignDeliveryMode;
  readonly requireEmailOtp: boolean;
  readonly mergeVariables: readonly string[];
  readonly requireMergeValues: boolean;
}

export interface CleanBulkTableResult {
  readonly table: ParsedCsv;
  readonly trimmedCells: number;
  readonly trimmedRows: number;
  readonly removedDuplicateRows: number;
  readonly keptRows: number;
  readonly changed: boolean;
}

export interface CleanBulkDraftRowsResult {
  readonly rows: BulkDraftRowInput[];
  readonly trimmedFields: number;
  readonly trimmedRows: number;
  readonly removedDuplicateRows: number;
  readonly removedCrmPartyIds: readonly string[];
  readonly keptRows: number;
  readonly changed: boolean;
}

export interface BuildPreflightErrorCsvInput {
  readonly report: BulkPreflightReport;
  readonly locale: 'vi' | 'en';
  readonly formatIssue: (issue: BulkPreflightRowIssue) => string;
  readonly rawTable?: ParsedCsv | null | undefined;
  readonly columnMapping?: readonly (BulkTargetField | null)[] | undefined;
  readonly mergeVariables?: readonly string[] | undefined;
}

export interface CleanBulkOptions {
  readonly mergeVariables?: readonly string[] | undefined;
  readonly requireMergeValues?: boolean | undefined;
}

const PHONE_DIGIT_PATTERN = /\d/g;
const PHONE_ALLOWED_CHARS = /^[+\d\s().-]+$/;
// OWASP CSV formula injection triggers: leading =, +, -, @, tab, CR, or any leading whitespace before them.
const FORMULA_INJECTION_PREFIX = /^\s*[=+\-@\t\r]/;
// Plain signed numbers and international E.164/spaced phone numbers (matching sign-bulk-csv.ts) stay unprefixed
// so error-row CSVs can be edited and re-uploaded cleanly without introducing literal leading apostrophes.
export const PLAIN_SIGNED_VALUE = /^(?:[+-]\d+(?:\.\d+)?|\+\d+(?: \d+)+)$/;

function isValidDedupeEmail(normalizedEmail: string | null): normalizedEmail is string {
  return Boolean(normalizedEmail && normalizedEmail.length <= 320 && isMailAddress(normalizedEmail));
}

export function cleanSingleLineBulkCell(value: string): string {
  return sanitizeBulkSingleLineText(value);
}

export function cleanMergeBulkCell(value: string): string {
  return sanitizeBulkMultiLineText(value);
}

export function hasExtraWhitespace(value: string, allowNewlines = false): boolean {
  if (!value) return false;
  return allowNewlines ? cleanMergeBulkCell(value) !== value : cleanSingleLineBulkCell(value) !== value;
}

export function escapePreflightCsvCell(value: string): string {
  const needsNeutralization = FORMULA_INJECTION_PREFIX.test(value) && !PLAIN_SIGNED_VALUE.test(value);
  const neutralized = needsNeutralization ? `'${value}` : value;
  return `"${neutralized.replace(/"/g, '""')}"`;
}

function hasNonDuplicateBlockingError(entry: {
  readonly sanitizedName: string;
  readonly sanitizedPhone: string | null;
  readonly rawMergeValues: Readonly<Record<string, string>>;
  readonly mergeVariables: readonly string[];
  readonly requireMergeValues: boolean;
}): boolean {
  if (!entry.sanitizedName || entry.sanitizedName.length > 200) return true;
  if (entry.sanitizedPhone && entry.sanitizedPhone.length > 40) return true;
  for (const varKey of entry.mergeVariables) {
    const cleaned = sanitizeBulkMergeValue(entry.rawMergeValues[varKey] ?? '');
    if (cleaned.value.length > SIGN_DOCX_MAX_VAR_VALUE_CHARS) return true;
    if (entry.requireMergeValues && !cleaned.value) return true;
  }
  return false;
}

function selectKeptRowIndexByEmail(
  candidates: ReadonlyArray<{
    readonly rowIndex: number;
    readonly normalizedEmail: string | null;
    readonly hasOtherBlockingError: boolean;
  }>,
): Map<string, number> {
  const kept = new Map<string, { rowIndex: number; hasOtherBlockingError: boolean }>();
  for (const c of candidates) {
    if (!isValidDedupeEmail(c.normalizedEmail)) continue;
    const existing = kept.get(c.normalizedEmail);
    if (!existing) {
      kept.set(c.normalizedEmail, {
        rowIndex: c.rowIndex,
        hasOtherBlockingError: c.hasOtherBlockingError,
      });
    } else if (existing.hasOtherBlockingError && !c.hasOtherBlockingError) {
      // Prefer the first row without blocking errors so 1-click deduplication does not drop a valid row in favor of a broken one.
      kept.set(c.normalizedEmail, {
        rowIndex: c.rowIndex,
        hasOtherBlockingError: false,
      });
    }
  }
  const result = new Map<string, number>();
  for (const [email, winner] of kept.entries()) {
    result.set(email, winner.rowIndex);
  }
  return result;
}

function resolveMappedColumnIndices(
  mapping: readonly (BulkTargetField | null)[],
  mergeVariables: readonly string[],
): {
  nameColIdx: number;
  emailColIdx: number;
  phoneColIdx: number;
  mergeColIdxByVar: Map<string, number>;
} {
  let nameColIdx = -1;
  let emailColIdx = -1;
  let phoneColIdx = -1;
  const mergeSet = new Set(mergeVariables);
  const mergeColIdxByVar = new Map<string, number>();

  mapping.forEach((target, idx) => {
    if (!target) return;
    if (target === 'name') {
      nameColIdx = idx;
    } else if (target === 'email') {
      emailColIdx = idx;
    } else if (target === 'phone') {
      phoneColIdx = idx;
    } else if (target.startsWith('var:')) {
      const varKey = target.slice(4);
      if (mergeSet.has(varKey)) {
        mergeColIdxByVar.set(varKey, idx);
      }
    }
  });

  return { nameColIdx, emailColIdx, phoneColIdx, mergeColIdxByVar };
}

export function analyzeBulkPreflight(input: BulkPreflightInput): BulkPreflightReport {
  const needEmail = input.deliveryMode === 'email' || input.requireEmailOtp;
  const hasRawTable = Boolean(input.rawTable && input.columnMapping);
  const missingRequiredColumns: BulkPreflightMissingColumnIssue[] = [];

  let nameColIdx = -1;
  let emailColIdx = -1;
  let phoneColIdx = -1;
  let mergeColIdxByVar = new Map<string, number>();

  if (input.rawTable && input.columnMapping) {
    const resolved = resolveMappedColumnIndices(input.columnMapping, input.mergeVariables);
    nameColIdx = resolved.nameColIdx;
    emailColIdx = resolved.emailColIdx;
    phoneColIdx = resolved.phoneColIdx;
    mergeColIdxByVar = resolved.mergeColIdxByVar;

    if (nameColIdx === -1) {
      missingRequiredColumns.push({ code: 'missing_name_column', field: 'name' });
    }
    if (needEmail && emailColIdx === -1) {
      missingRequiredColumns.push({ code: 'missing_email_column', field: 'email' });
    }
    if (input.requireMergeValues) {
      for (const varKey of input.mergeVariables) {
        if (!mergeColIdxByVar.has(varKey)) {
          missingRequiredColumns.push({ code: 'missing_merge_var_column', field: varKey });
        }
      }
    }
  }

  const preliminary = input.rows.map((row, offset) => {
    const rawCells = hasRawTable ? (input.rawTable?.rows[offset] ?? []) : null;
    const rawName = rawCells && nameColIdx >= 0 ? (rawCells[nameColIdx] ?? '') : row.name;
    const rawEmail = rawCells && emailColIdx >= 0 ? (rawCells[emailColIdx] ?? '') : row.email;
    const rawPhone = rawCells && phoneColIdx >= 0 ? (rawCells[phoneColIdx] ?? '') : row.phone;

    const rawMergeValues: Record<string, string> = {};
    for (const varKey of input.mergeVariables) {
      const colIdx = mergeColIdxByVar.get(varKey);
      rawMergeValues[varKey] =
        rawCells && colIdx !== undefined ? (rawCells[colIdx] ?? '') : (row.mergeValues[varKey] ?? '');
    }

    const sanitizedName = cleanSingleLineBulkCell(rawName);
    const sanitizedEmail = cleanSingleLineBulkCell(rawEmail).toLowerCase() || null;
    const isNumericXlsxPhone =
      phoneColIdx >= 0 && input.rawTable?.numeric?.[offset]?.[phoneColIdx] === true;
    const effectivePhoneRaw = isNumericXlsxPhone ? row.phone : rawPhone;
    const sanitizedPhone = cleanSingleLineBulkCell(effectivePhoneRaw) || null;

    const hasOtherBlockingError = hasNonDuplicateBlockingError({
      sanitizedName,
      sanitizedPhone,
      rawMergeValues,
      mergeVariables: input.mergeVariables,
      requireMergeValues: input.requireMergeValues,
    });

    return {
      row,
      offset,
      rawName,
      rawEmail,
      rawPhone,
      rawMergeValues,
      sanitizedName,
      sanitizedEmail,
      sanitizedPhone,
      hasOtherBlockingError,
    };
  });

  const keptEmailRow = selectKeptRowIndexByEmail(
    preliminary.map((entry) => ({
      rowIndex: entry.row.rowIndex,
      normalizedEmail: entry.sanitizedEmail,
      hasOtherBlockingError: entry.hasOtherBlockingError,
    })),
  );

  let duplicateEmailRows = 0;
  let extraWhitespaceRows = 0;
  let extraWhitespaceCellCount = 0;
  let invalidEmailRows = 0;
  let missingEmailRows = 0;
  let missingNameRows = 0;
  let missingMergeVarRows = 0;

  const rowReports: BulkPreflightRowReport[] = preliminary.map((entry) => {
    const {
      row,
      offset,
      rawName,
      rawEmail,
      rawPhone,
      rawMergeValues,
      sanitizedName,
      sanitizedEmail,
      sanitizedPhone,
    } = entry;

    const errors: BulkPreflightRowIssue[] = [];
    const warnings: BulkPreflightRowIssue[] = [];
    const whitespaceFields: string[] = [];

    if (hasExtraWhitespace(rawName, false)) {
      whitespaceFields.push('name');
    }
    if (hasExtraWhitespace(rawEmail, false)) {
      whitespaceFields.push('email');
    }
    if (hasExtraWhitespace(rawPhone, false)) {
      whitespaceFields.push('phone');
    }
    for (const varKey of input.mergeVariables) {
      if (hasExtraWhitespace(rawMergeValues[varKey] ?? '', true)) {
        whitespaceFields.push(varKey);
      }
    }

    if (whitespaceFields.length > 0) {
      extraWhitespaceRows += 1;
      extraWhitespaceCellCount += whitespaceFields.length;
      warnings.push({
        rowIndex: row.rowIndex,
        code: 'extra_whitespace',
        severity: 'warning',
        field: whitespaceFields[0]!,
        autoFixable: true,
        detail: whitespaceFields.join(', '),
      });
    }

    if (!sanitizedName || sanitizedName.length > 200) {
      missingNameRows += 1;
      errors.push({
        rowIndex: row.rowIndex,
        code: 'missing_name',
        severity: 'error',
        field: 'name',
        autoFixable: false,
      });
    }

    let isDuplicateRepeat = false;
    let duplicateOfRowIndex: number | null = null;

    if (!sanitizedEmail) {
      if (needEmail) {
        missingEmailRows += 1;
        errors.push({
          rowIndex: row.rowIndex,
          code: 'missing_email',
          severity: 'error',
          field: 'email',
          autoFixable: false,
        });
      }
    } else {
      const emailValid = sanitizedEmail.length <= 320 && isMailAddress(sanitizedEmail);
      if (!emailValid) {
        invalidEmailRows += 1;
        errors.push({
          rowIndex: row.rowIndex,
          code: 'invalid_email',
          severity: 'error',
          field: 'email',
          autoFixable: false,
          detail: sanitizedEmail,
        });
      } else {
        const keptIdx = keptEmailRow.get(sanitizedEmail);
        if (keptIdx !== undefined && keptIdx !== row.rowIndex) {
          isDuplicateRepeat = true;
          duplicateOfRowIndex = keptIdx;
          duplicateEmailRows += 1;
          errors.push({
            rowIndex: row.rowIndex,
            code: 'duplicate_email',
            severity: 'error',
            field: 'email',
            autoFixable: true,
            detail: sanitizedEmail,
            duplicateOfRowIndex: keptIdx,
          });
        }
      }
    }

    if (sanitizedPhone) {
      if (sanitizedPhone.length > 40) {
        errors.push({
          rowIndex: row.rowIndex,
          code: 'phone_too_long',
          severity: 'error',
          field: 'phone',
          autoFixable: false,
        });
      } else {
        const digits = sanitizedPhone.match(PHONE_DIGIT_PATTERN)?.length ?? 0;
        if (!PHONE_ALLOWED_CHARS.test(sanitizedPhone) || digits < 7) {
          warnings.push({
            rowIndex: row.rowIndex,
            code: 'invalid_phone',
            severity: 'warning',
            field: 'phone',
            autoFixable: false,
            detail: sanitizedPhone,
          });
        }
      }
    }

    let rowMissingMergeVar = false;
    const displayMergeValues: Record<string, string> = {};
    for (const varKey of input.mergeVariables) {
      const rawVar = rawMergeValues[varKey] ?? '';
      const cleaned = sanitizeBulkMergeValue(rawVar);
      if (cleaned.hadTagInjection) {
        warnings.push({
          rowIndex: row.rowIndex,
          code: 'tag_injection_stripped',
          severity: 'warning',
          field: varKey,
          autoFixable: false,
          detail: varKey,
        });
      }
      if (cleaned.value.length > SIGN_DOCX_MAX_VAR_VALUE_CHARS) {
        errors.push({
          rowIndex: row.rowIndex,
          code: 'merge_var_too_long',
          severity: 'error',
          field: varKey,
          autoFixable: false,
          detail: varKey,
        });
      } else if (input.requireMergeValues && !cleaned.value) {
        rowMissingMergeVar = true;
        errors.push({
          rowIndex: row.rowIndex,
          code: 'missing_merge_var',
          severity: 'error',
          field: varKey,
          autoFixable: false,
          detail: varKey,
        });
      }
      if (cleaned.value) {
        displayMergeValues[varKey] = cleaned.value.slice(0, SIGN_DOCX_MAX_VAR_VALUE_CHARS);
      }
    }
    if (rowMissingMergeVar) {
      missingMergeVarRows += 1;
    }

    return {
      rowIndex: row.rowIndex,
      rawRowOffset: offset,
      name: sanitizedName,
      email: sanitizedEmail ?? '',
      phone: sanitizedPhone ?? '',
      normalizedEmail: sanitizedEmail,
      mergeValues: displayMergeValues,
      rawMergeValues,
      errors,
      warnings,
      isDuplicateRepeat,
      duplicateOfRowIndex,
      hasExtraWhitespace: whitespaceFields.length > 0,
      whitespaceFields,
      isReady: errors.length === 0,
    };
  });

  const errorRowsList = rowReports.filter((r) => r.errors.length > 0);
  const issueRows = rowReports.filter((r) => r.errors.length > 0 || r.warnings.length > 0);
  const warningRows = rowReports.filter((r) => r.errors.length === 0 && r.warnings.length > 0).length;
  const readyRows = rowReports.length - errorRowsList.length;

  return {
    totalRows: rowReports.length,
    readyRows,
    errorRows: errorRowsList.length,
    warningRows,
    duplicateEmailRows,
    extraWhitespaceRows,
    extraWhitespaceCellCount,
    invalidEmailRows,
    missingEmailRows,
    missingNameRows,
    missingMergeVarRows,
    missingRequiredColumns,
    rows: rowReports,
    issueRows,
    errorRowsList,
    canAutoClean: extraWhitespaceRows > 0 || duplicateEmailRows > 0,
    hasBlockingIssues: errorRowsList.length > 0 || missingRequiredColumns.length > 0,
  };
}

export function cleanBulkParsedTable(
  table: ParsedCsv,
  columnMapping: readonly (BulkTargetField | null)[],
  options: CleanBulkOptions = {},
): CleanBulkTableResult {
  const mergeVariables = options.mergeVariables ?? [];
  const requireMergeValues = options.requireMergeValues ?? false;
  const resolved = resolveMappedColumnIndices(columnMapping, mergeVariables);
  const { nameColIdx, emailColIdx, phoneColIdx, mergeColIdxByVar } = resolved;

  const prepared = table.rows.map((cells, rowIdx) => {
    let rowTrimmedCount = 0;
    const width = Math.max(table.header.length, cells.length);
    const cleanedCells: string[] = [];

    for (let colIdx = 0; colIdx < width; colIdx += 1) {
      const raw = cells[colIdx] ?? '';
      const target = columnMapping[colIdx] ?? null;
      let next = raw;
      if (target === 'name' || target === 'email' || target === 'phone') {
        next = cleanSingleLineBulkCell(raw);
      } else if (target && target.startsWith('var:')) {
        next = cleanMergeBulkCell(raw);
      }
      if (next !== raw) {
        rowTrimmedCount += 1;
      }
      cleanedCells.push(next);
    }

    const normalizedEmail =
      emailColIdx >= 0 ? cleanSingleLineBulkCell(cleanedCells[emailColIdx] ?? '').toLowerCase() || null : null;
    const sanitizedName = nameColIdx >= 0 ? cleanSingleLineBulkCell(cleanedCells[nameColIdx] ?? '') : '';
    const sanitizedPhone = phoneColIdx >= 0 ? cleanSingleLineBulkCell(cleanedCells[phoneColIdx] ?? '') || null : null;
    const rawMergeValues: Record<string, string> = {};
    for (const varKey of mergeVariables) {
      const colIdx = mergeColIdxByVar.get(varKey);
      rawMergeValues[varKey] = colIdx !== undefined ? (cleanedCells[colIdx] ?? '') : '';
    }
    const hasOtherBlockingError = hasNonDuplicateBlockingError({
      sanitizedName: nameColIdx >= 0 ? sanitizedName : 'mapped',
      sanitizedPhone,
      rawMergeValues,
      mergeVariables,
      requireMergeValues,
    });

    return {
      rowIdx,
      rowIndex: rowIdx + 1,
      cleanedCells,
      rowTrimmedCount,
      normalizedEmail,
      hasOtherBlockingError,
    };
  });

  const keptEmailRow = selectKeptRowIndexByEmail(
    prepared.map((p) => ({
      rowIndex: p.rowIndex,
      normalizedEmail: p.normalizedEmail,
      hasOtherBlockingError: p.hasOtherBlockingError,
    })),
  );

  const keptRows: string[][] = [];
  const keptNumeric: boolean[][] = [];
  let trimmedCells = 0;
  let trimmedRows = 0;
  let removedDuplicateRows = 0;

  for (const item of prepared) {
    if (isValidDedupeEmail(item.normalizedEmail)) {
      const winnerIdx = keptEmailRow.get(item.normalizedEmail);
      if (winnerIdx !== undefined && winnerIdx !== item.rowIndex) {
        removedDuplicateRows += 1;
        continue;
      }
    }

    if (item.rowTrimmedCount > 0) {
      trimmedRows += 1;
      trimmedCells += item.rowTrimmedCount;
    }
    keptRows.push(item.cleanedCells);
    if (table.numeric) {
      keptNumeric.push([...(table.numeric[item.rowIdx] ?? [])]);
    }
  }

  const nextTable: ParsedCsv = {
    header: [...table.header],
    rows: keptRows,
    ...(table.numeric ? { numeric: keptNumeric } : {}),
    ...(table.unterminated ? { unterminated: table.unterminated } : {}),
    ...(table.tooWide ? { tooWide: table.tooWide } : {}),
  };

  return {
    table: nextTable,
    trimmedCells,
    trimmedRows,
    removedDuplicateRows,
    keptRows: keptRows.length,
    changed: trimmedCells > 0 || removedDuplicateRows > 0,
  };
}

export function cleanBulkDraftRows(
  rows: readonly BulkDraftRowInput[],
  options: CleanBulkOptions = {},
): CleanBulkDraftRowsResult {
  const mergeVariables = options.mergeVariables ?? [];
  const requireMergeValues = options.requireMergeValues ?? false;

  const prepared = rows.map((row) => {
    let rowTrimmedCount = 0;
    const nextName = cleanSingleLineBulkCell(row.name);
    if (nextName !== row.name) rowTrimmedCount += 1;

    const nextEmail = cleanSingleLineBulkCell(row.email);
    if (nextEmail !== row.email) rowTrimmedCount += 1;

    const nextPhone = cleanSingleLineBulkCell(row.phone);
    if (nextPhone !== row.phone) rowTrimmedCount += 1;

    const nextMergeValues: Record<string, string> = {};
    for (const [k, v] of Object.entries(row.mergeValues)) {
      const cleaned = cleanMergeBulkCell(v);
      if (cleaned !== v) rowTrimmedCount += 1;
      nextMergeValues[k] = cleaned;
    }

    const normalizedEmail = nextEmail.toLowerCase() || null;
    const hasOtherBlockingError = hasNonDuplicateBlockingError({
      sanitizedName: nextName,
      sanitizedPhone: nextPhone || null,
      rawMergeValues: nextMergeValues,
      mergeVariables,
      requireMergeValues,
    });

    return {
      row,
      rowTrimmedCount,
      nextName,
      nextEmail,
      nextPhone,
      nextMergeValues,
      normalizedEmail,
      hasOtherBlockingError,
    };
  });

  const keptEmailRow = selectKeptRowIndexByEmail(
    prepared.map((p) => ({
      rowIndex: p.row.rowIndex,
      normalizedEmail: p.normalizedEmail,
      hasOtherBlockingError: p.hasOtherBlockingError,
    })),
  );

  const kept: BulkDraftRowInput[] = [];
  const removedCrmPartyIds: string[] = [];
  let trimmedFields = 0;
  let trimmedRows = 0;
  let removedDuplicateRows = 0;

  for (const item of prepared) {
    if (isValidDedupeEmail(item.normalizedEmail)) {
      const winnerIdx = keptEmailRow.get(item.normalizedEmail);
      if (winnerIdx !== undefined && winnerIdx !== item.row.rowIndex) {
        removedDuplicateRows += 1;
        if (item.row.crmPartyId) {
          removedCrmPartyIds.push(item.row.crmPartyId);
        }
        continue;
      }
    }

    if (item.rowTrimmedCount > 0) {
      trimmedRows += 1;
      trimmedFields += item.rowTrimmedCount;
    }

    kept.push({
      ...item.row,
      rowIndex: kept.length + 1,
      name: item.nextName,
      email: item.nextEmail,
      phone: item.nextPhone,
      mergeValues: item.nextMergeValues,
    });
  }

  return {
    rows: kept,
    trimmedFields,
    trimmedRows,
    removedDuplicateRows,
    removedCrmPartyIds,
    keptRows: kept.length,
    changed: trimmedFields > 0 || removedDuplicateRows > 0,
  };
}

export function buildPreflightErrorRowsCsv(input: BuildPreflightErrorCsvInput): string {
  const rowColHeader = input.locale === 'vi' ? 'Dòng' : 'Row';
  const issuesColHeader = input.locale === 'vi' ? 'Lỗi cần sửa' : 'Issues to fix';

  const lines: string[] = [];

  if (input.rawTable) {
    const phoneColIdx = input.columnMapping ? input.columnMapping.lastIndexOf('phone') : -1;
    const maxSourceCols = Math.max(0, SIGN_BULK_CHECK_HEADERS_MAX - 2);
    const totalCols = input.rawTable.header.length;
    let selectedColIndices: number[];
    if (totalCols <= maxSourceCols) {
      selectedColIndices = input.rawTable.header.map((_, idx) => idx);
    } else {
      // Keep mapped columns first and fill remaining slots in source order so total columns stay <= SIGN_BULK_CHECK_HEADERS_MAX.
      const mappedSet = new Set<number>();
      if (input.columnMapping) {
        input.columnMapping.forEach((target, idx) => {
          if (target && idx < totalCols) mappedSet.add(idx);
        });
      }
      const chosen = new Set<number>();
      for (const idx of mappedSet) {
        if (chosen.size < maxSourceCols) chosen.add(idx);
      }
      for (let idx = 0; idx < totalCols && chosen.size < maxSourceCols; idx += 1) {
        chosen.add(idx);
      }
      selectedColIndices = [...chosen].sort((a, b) => a - b);
    }

    const header = [
      rowColHeader,
      issuesColHeader,
      ...selectedColIndices.map((colIdx) => input.rawTable!.header[colIdx] ?? ''),
    ];
    lines.push(header.map(escapePreflightCsvCell).join(','));

    for (const row of input.report.errorRowsList) {
      const rawCells = input.rawTable.rows[row.rawRowOffset] ?? [];
      const issuesText = row.errors.map(input.formatIssue).join('; ');
      const values = [
        String(row.rowIndex),
        issuesText,
        ...selectedColIndices.map((colIdx) => {
          // Preserve restored leading zero for XLSX numeric phone cells so re-uploading the CSV keeps valid VN phone numbers.
          if (
            colIdx === phoneColIdx &&
            input.rawTable?.numeric?.[row.rawRowOffset]?.[colIdx] === true &&
            row.phone
          ) {
            return row.phone;
          }
          return rawCells[colIdx] ?? '';
        }),
      ];
      lines.push(values.map(escapePreflightCsvCell).join(','));
    }
  } else {
    const mergeVars = input.mergeVariables ?? [];
    const maxMergeCols = Math.max(0, SIGN_BULK_CHECK_HEADERS_MAX - 5);
    const exportedMergeVars = mergeVars.slice(0, maxMergeCols);
    const header = [
      rowColHeader,
      issuesColHeader,
      input.locale === 'vi' ? 'Họ và tên' : 'Full name',
      'Email',
      input.locale === 'vi' ? 'Số điện thoại' : 'Phone',
      ...exportedMergeVars,
    ];
    lines.push(header.map(escapePreflightCsvCell).join(','));

    for (const row of input.report.errorRowsList) {
      const issuesText = row.errors.map(input.formatIssue).join('; ');
      const values = [
        String(row.rowIndex),
        issuesText,
        row.name,
        row.email,
        row.phone,
        ...exportedMergeVars.map((varKey) => row.rawMergeValues[varKey] ?? row.mergeValues[varKey] ?? ''),
      ];
      lines.push(values.map(escapePreflightCsvCell).join(','));
    }
  }

  return `\uFEFF${lines.join('\r\n')}\r\n`;
}
