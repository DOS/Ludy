// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 12D (#6673, S12-4): Attendance machine Excel/CSV punch import (Ronald Jack, ZKTeco, MISA, Generic)
// & deterministic reconciliation into ludy_hr.attendance_log + ludy_hr.attendance_import_batch.
// Biometric-free (Vietnam PDPL Law 91/2025/QH15), 24h max span (#6311 parity), locked payroll period guard,
// formula neutralization, SHA-256 batch idempotency, and owner/admin le_scope RBAC.
import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import { memberProfiles } from '@ludy/kernel';
import {
  HR_ATTENDANCE_IMPORT_MAX_ROWS,
  auditValue,
  tableWrite,
  vietnamDate,
  vietnamToday,
  zHrAttendanceImportBatchesAsk,
  zHrAttendanceImportCommitInput,
  zHrAttendanceImportPreviewInput,
  zLocalDate,
  type HrAttendanceAnomalyKind,
  type HrAttendanceImportAnomalyClusterItem,
  type HrAttendanceImportBatchView,
  type HrAttendanceImportBatchesAsk,
  type HrAttendanceImportBatchesResult,
  type HrAttendanceImportCommitInput,
  type HrAttendanceImportCommitResult,
  type HrAttendanceImportCommitRow,
  type HrAttendanceImportIssueKind,
  type HrAttendanceImportPreviewInput,
  type HrAttendanceImportPreviewResult,
  type HrAttendanceImportPreviewRow,
  type HrAttendanceImportVendorFormat,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { HALF_DAY_THRESHOLD_MINUTES, detectAttendanceAnomalies } from './attendance.ts';
import { neutralizeSpreadsheetCell } from './employee-bulk-io.ts';
import { MANAGERS, resolveEntity, userOf } from './employees.ts';
import { loadHolidayOverrides, orgIncludeVietnamHolidays } from './holidays.ts';
import { hrManifest } from './manifest.ts';

const ATTENDANCE_IMPORT_BATCH = hrManifest.tables.ludy_hr.attendance_import_batch;

const DAY_MS = 86_400_000;
const VN_OFFSET_MS = 7 * 3_600_000;
const MAX_SPAN_MS = 24 * 3_600_000;

const BIOMETRIC_HEADER_TOKENS = [
  'face_vector',
  'facevector',
  'face vector',
  'face_template',
  'facetemplate',
  'face template',
  'face_id',
  'faceid',
  'face data',
  'face_data',
  'khuon mat',
  'du lieu khuon mat',
  'mau khuon mat',
  'fingerprint',
  'fingerprint_template',
  'fingerprint template',
  'finger_template',
  'finger template',
  'van tay',
  'mau van tay',
  'du lieu van tay',
  'biometric',
  'biometric_hash',
  'biometric hash',
  'biometric_template',
  'biometric template',
  'biometric_data',
  'sinh trac',
  'sinh trac hoc',
  'iris_template',
  'iris template',
  'palm_vein',
  'palm vein',
  'retina_scan',
] as const;

const BIOMETRIC_CELL_RE = /(?:"?(?:face_vector|fingerprint_template|biometric_hash|biometric_template|iris_template)"?\s*[:=])/i;

type SemanticColumn =
  | 'employeeCode'
  | 'email'
  | 'displayName'
  | 'workDate'
  | 'checkIn'
  | 'checkOut'
  | 'dateTime'
  | 'state'
  | 'punches'
  | 'note';

function foldHeader(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function normalizeName(input: string): string {
  return input.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();
}

function sha256Hex(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex');
}

function assertNotBiometric(headers: readonly string[], rows: ReadonlyArray<{ cells: readonly string[] }>): void {
  for (const rawHeader of headers) {
    const folded = foldHeader(rawHeader);
    const rawLower = rawHeader.trim().toLowerCase();
    for (const token of BIOMETRIC_HEADER_TOKENS) {
      if (folded === token || folded.includes(token) || rawLower.includes(token)) {
        throw new DomainError(
          'HR_ATTENDANCE_BIOMETRIC_FORBIDDEN',
          422,
          'Tuân thủ Luật Dữ liệu cá nhân 91/2025/QH15: không chấp nhận cột hoặc dữ liệu sinh trắc học (vân tay, khuôn mặt, biometric template)',
        );
      }
    }
  }
  for (const row of rows) {
    for (const cell of row.cells) {
      if (cell && BIOMETRIC_CELL_RE.test(cell)) {
        throw new DomainError(
          'HR_ATTENDANCE_BIOMETRIC_FORBIDDEN',
          422,
          'Tuân thủ Luật Dữ liệu cá nhân 91/2025/QH15: phát hiện chuỗi mẫu sinh trắc học bị cấm trong tệp nhập',
        );
      }
    }
  }
}

function detectCsvDelimiter(firstLine: string): ',' | ';' | '\t' {
  let commas = 0;
  let semis = 0;
  let tabs = 0;
  let inQuotes = false;
  for (let i = 0; i < firstLine.length; i += 1) {
    const ch = firstLine[i]!;
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (inQuotes) continue;
    if (ch === ',') commas += 1;
    else if (ch === ';') semis += 1;
    else if (ch === '\t') tabs += 1;
  }
  if (tabs >= semis && tabs > commas) return '\t';
  if (semis > commas) return ';';
  return ',';
}

export function parseAttendanceCsv(csvText: string): {
  headers: string[];
  rows: Array<{ rowNumber: number; cells: string[] }>;
} {
  const input = csvText.charCodeAt(0) === 0xfeff ? csvText.slice(1) : csvText;
  const firstNewline = input.search(/\r?\n/);
  const firstLine = firstNewline >= 0 ? input.slice(0, firstNewline) : input;
  const delimiter = detectCsvDelimiter(firstLine);

  const parsedLines: Array<{ rowNumber: number; cells: string[] }> = [];
  let rowCells: string[] = [];
  let field = '';
  let inQuotes = false;
  let lineNo = 1;
  let rowStartLine = 1;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        if (ch === '\n') lineNo += 1;
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      if (field.length === 0) {
        inQuotes = true;
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === delimiter) {
      rowCells.push(field.trim());
      field = '';
      continue;
    }
    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && input[i + 1] === '\n') i += 1;
      rowCells.push(field.trim());
      if (rowCells.some((c) => c.length > 0)) {
        parsedLines.push({ rowNumber: rowStartLine, cells: rowCells });
      }
      rowCells = [];
      field = '';
      lineNo += 1;
      rowStartLine = lineNo;
      if (parsedLines.length > HR_ATTENDANCE_IMPORT_MAX_ROWS + 1) {
        throw new DomainError(
          'HR_ATTENDANCE_IMPORT_TOO_MANY_ROWS',
          422,
          `Tệp chấm công vượt quá giới hạn tối đa ${HR_ATTENDANCE_IMPORT_MAX_ROWS} dòng`,
        );
      }
      continue;
    }
    field += ch;
  }

  if (inQuotes) {
    throw new DomainError('HR_ATTENDANCE_IMPORT_INVALID_CSV', 422, 'Tệp CSV có dấu ngoặc kép chưa được đóng hợp lệ');
  }
  if (field.length > 0 || rowCells.length > 0) {
    rowCells.push(field.trim());
    if (rowCells.some((c) => c.length > 0)) {
      parsedLines.push({ rowNumber: rowStartLine, cells: rowCells });
    }
  }
  if (parsedLines.length > HR_ATTENDANCE_IMPORT_MAX_ROWS + 1) {
    throw new DomainError(
      'HR_ATTENDANCE_IMPORT_TOO_MANY_ROWS',
      422,
      `Tệp chấm công vượt quá giới hạn tối đa ${HR_ATTENDANCE_IMPORT_MAX_ROWS} dòng`,
    );
  }
  if (parsedLines.length < 2) {
    throw new DomainError(
      'HR_ATTENDANCE_IMPORT_EMPTY',
      422,
      'Tệp chấm công phải có dòng tiêu đề và ít nhất 1 dòng dữ liệu',
    );
  }

  const headerLine = parsedLines[0]!;
  return {
    headers: headerLine.cells,
    rows: parsedLines.slice(1),
  };
}

const COLUMN_ALIASES = new Map<string, SemanticColumn>([
  // Employee code / ID
  ['employee id', 'employeeCode'],
  ['employeeid', 'employeeCode'],
  ['employee code', 'employeeCode'],
  ['employeecode', 'employeeCode'],
  ['emp id', 'employeeCode'],
  ['empid', 'employeeCode'],
  ['user id', 'employeeCode'],
  ['userid', 'employeeCode'],
  ['ma nv', 'employeeCode'],
  ['ma nhan vien', 'employeeCode'],
  ['ma cc', 'employeeCode'],
  ['ma cham cong', 'employeeCode'],
  ['ac no', 'employeeCode'],
  ['acno', 'employeeCode'],
  ['pin', 'employeeCode'],
  ['enroll number', 'employeeCode'],
  ['enroll no', 'employeeCode'],
  ['so the', 'employeeCode'],
  ['code', 'employeeCode'],
  ['ma', 'employeeCode'],
  // Email
  ['email', 'email'],
  ['work email', 'email'],
  ['member email', 'email'],
  ['memberemail', 'email'],
  ['email thanh vien', 'email'],
  ['email cong ty', 'email'],
  // Display name
  ['ho va ten', 'displayName'],
  ['ho ten', 'displayName'],
  ['ten nhan vien', 'displayName'],
  ['ten nv', 'displayName'],
  ['display name', 'displayName'],
  ['displayname', 'displayName'],
  ['employee name', 'displayName'],
  ['employeename', 'displayName'],
  ['full name', 'displayName'],
  ['fullname', 'displayName'],
  ['name', 'displayName'],
  // Work date
  ['ngay', 'workDate'],
  ['ngay cham cong', 'workDate'],
  ['ngay lam viec', 'workDate'],
  ['work date', 'workDate'],
  ['workdate', 'workDate'],
  ['attendance date', 'workDate'],
  ['date', 'workDate'],
  // Check in
  ['gio vao', 'checkIn'],
  ['thoi gian vao', 'checkIn'],
  ['vao', 'checkIn'],
  ['vao 1', 'checkIn'],
  ['clock in', 'checkIn'],
  ['check in', 'checkIn'],
  ['checkin', 'checkIn'],
  ['check in time', 'checkIn'],
  ['checked in at', 'checkIn'],
  ['checkedinat', 'checkIn'],
  ['time in', 'checkIn'],
  ['in', 'checkIn'],
  // Check out
  ['gio ra', 'checkOut'],
  ['thoi gian ra', 'checkOut'],
  ['ra', 'checkOut'],
  ['ra 1', 'checkOut'],
  ['clock out', 'checkOut'],
  ['check out', 'checkOut'],
  ['checkout', 'checkOut'],
  ['check out time', 'checkOut'],
  ['checked out at', 'checkOut'],
  ['checkedoutat', 'checkOut'],
  ['time out', 'checkOut'],
  ['out', 'checkOut'],
  // Single datetime punch
  ['time', 'dateTime'],
  ['date time', 'dateTime'],
  ['datetime', 'dateTime'],
  ['punch time', 'dateTime'],
  ['punchtime', 'dateTime'],
  ['thoi gian', 'dateTime'],
  ['thoi gian cham', 'dateTime'],
  ['timestamp', 'dateTime'],
  // State (C/In vs C/Out)
  ['state', 'state'],
  ['punch state', 'state'],
  ['in out', 'state'],
  ['trang thai', 'state'],
  // Multi-punch cell (Ronald Jack)
  ['cac lan cham cong', 'punches'],
  ['punches', 'punches'],
  ['punch list', 'punches'],
  // Note
  ['ghi chu', 'note'],
  ['note', 'note'],
  ['notes', 'note'],
  ['remark', 'note'],
  ['ly do', 'note'],
]);

export function detectAttendanceVendorFormat(headers: readonly string[]): HrAttendanceImportVendorFormat {
  const folded = headers.map(foldHeader);
  const set = new Set(folded);
  if (
    set.has('ngay cham cong') ||
    set.has('email cong ty') ||
    set.has('so cong') ||
    (set.has('ma nhan vien') && set.has('ho va ten') && set.has('gio vao'))
  ) {
    return 'misa';
  }
  if (
    set.has('ma cc') ||
    set.has('ma cham cong') ||
    set.has('cac lan cham cong') ||
    set.has('thoi gian cham') ||
    set.has('vao 1') ||
    set.has('ra 1') ||
    set.has('so the') ||
    (set.has('ma nv') && (set.has('vao') || set.has('gio vao')))
  ) {
    return 'ronald_jack';
  }
  if (
    set.has('ac no') ||
    set.has('acno') ||
    set.has('punch time') ||
    set.has('date time') ||
    set.has('verify mode') ||
    set.has('emp id') ||
    ((set.has('time') || set.has('datetime')) && (set.has('state') || set.has('s no')))
  ) {
    return 'zkteco';
  }
  return 'generic';
}

function excelSerialToDate(serial: number): string | null {
  if (!Number.isFinite(serial) || serial < 25_000 || serial > 80_000) return null;
  const wholeDays = Math.floor(serial);
  // Excel 1900 epoch with 1900 leap-year bug adjustment -> UTC day.
  const utcMs = Date.UTC(1899, 11, 30) + wholeDays * DAY_MS;
  return new Date(utcMs).toISOString().slice(0, 10);
}

function excelFractionToHhmmss(fraction: number): string | null {
  if (!Number.isFinite(fraction) || fraction < 0 || fraction >= 1) return null;
  const totalSec = Math.round(fraction * 86_400);
  const hh = Math.floor(totalSec / 3600) % 24;
  const mm = Math.floor((totalSec % 3600) / 60);
  const ss = totalSec % 60;
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
}

export function parseDateCell(raw: string | undefined): string | null {
  const v = (raw ?? '').trim();
  if (!v) return null;
  if (/^\d{5}(?:\.\d+)?$/.test(v)) {
    return excelSerialToDate(Number(v));
  }
  let year: number;
  let month: number;
  let day: number;
  const ymd = /^(\d{4})[/\-.](\d{1,2})[/\-.](\d{1,2})$/.exec(v);
  if (ymd) {
    year = Number(ymd[1]);
    month = Number(ymd[2]);
    day = Number(ymd[3]);
  } else {
    const dmy = /^(\d{1,2})[/\-.](\d{1,2})[/\-.](\d{4})$/.exec(v);
    if (!dmy) return null;
    day = Number(dmy[1]);
    month = Number(dmy[2]);
    year = Number(dmy[3]);
  }
  const normalized = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  if (!zLocalDate.safeParse(normalized).success) return null;
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) {
    return null;
  }
  return normalized;
}

function normalizeTimeToken(raw: string): string | null {
  const v = raw.trim();
  if (!v) return null;
  if (/^0(?:\.\d+)?$/.test(v)) {
    return excelFractionToHhmmss(Number(v));
  }
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(v);
  if (!m) return null;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  const ss = Number(m[3] ?? '0');
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59 || ss < 0 || ss > 59) return null;
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
}

export function parseDateTimeCell(
  raw: string | undefined,
  workDateHint?: string | null,
): { instant: Date; timeOnly: boolean; vnDate: string; hhmmss: string } | null {
  const v = (raw ?? '').trim();
  if (!v) return null;

  // Excel serial with fractional time (e.g., 46346.3541667)
  if (/^\d{5}\.\d+$/.test(v)) {
    const num = Number(v);
    const d = excelSerialToDate(Math.floor(num));
    const t = excelFractionToHhmmss(num - Math.floor(num));
    if (!d || !t) return null;
    const ms = Date.parse(`${d}T${t}+07:00`);
    if (!Number.isFinite(ms)) return null;
    return { instant: new Date(ms), timeOnly: false, vnDate: d, hhmmss: t };
  }

  // Time-only token (HH:mm or HH:mm:ss or Excel fraction)
  const timeOnlyToken = normalizeTimeToken(v);
  if (timeOnlyToken) {
    if (!workDateHint) return null;
    const ms = Date.parse(`${workDateHint}T${timeOnlyToken}+07:00`);
    if (!Number.isFinite(ms)) return null;
    return { instant: new Date(ms), timeOnly: true, vnDate: workDateHint, hhmmss: timeOnlyToken };
  }

  // ISO 8601 with explicit Z or offset
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/.test(v)) {
    const ms = Date.parse(v);
    if (!Number.isFinite(ms)) return null;
    const vnIso = new Date(ms + VN_OFFSET_MS).toISOString();
    return { instant: new Date(ms), timeOnly: false, vnDate: vnIso.slice(0, 10), hhmmss: vnIso.slice(11, 19) };
  }

  // Local datetime: YYYY-MM-DD HH:mm[:ss] or DD/MM/YYYY HH:mm[:ss]
  const dtMatch = /^([^\sT]+)[T\s]+(\d{1,2}:\d{2}(?::\d{2})?)$/.exec(v);
  if (dtMatch) {
    const d = parseDateCell(dtMatch[1]);
    const t = normalizeTimeToken(dtMatch[2]!);
    if (!d || !t) return null;
    const ms = Date.parse(`${d}T${t}+07:00`);
    if (!Number.isFinite(ms)) return null;
    return { instant: new Date(ms), timeOnly: false, vnDate: d, hhmmss: t };
  }

  return null;
}

function parseStateDirection(raw: string | undefined): 'in' | 'out' | null {
  const f = foldHeader(raw ?? '');
  if (!f) return null;
  if (f === 'in' || f === 'c in' || f === 'check in' || f === 'checkin' || f === 'vao' || f === '0') return 'in';
  if (f === 'out' || f === 'c out' || f === 'check out' || f === 'checkout' || f === 'ra' || f === '1') return 'out';
  return null;
}

function nextCalendarDay(dateStr: string): string {
  const ms = Date.parse(`${dateStr}T12:00:00Z`) + DAY_MS;
  return new Date(ms).toISOString().slice(0, 10);
}

async function assertAttendanceAdmin(ctx: Pick<QueryContext, 'trx' | 'orgId' | 'actor'>): Promise<string> {
  const uid = userOf(ctx.actor);
  const member = await ctx.trx
    .selectFrom('ludy_kernel.tenant_member')
    .select('role')
    .where('org_id', '=', ctx.orgId)
    .where('user_id', '=', uid)
    .executeTakeFirst();
  if (member && (member.role === 'owner' || member.role === 'admin')) {
    return uid;
  }
  const { rows } = await sql<{ ok: boolean }>`SELECT ludy_kernel.ctx_has_permission('hr.payroll.run') AS ok`.execute(ctx.trx);
  if (rows[0]?.ok === true) return uid;
  throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên nhân sự mới có quyền nhập dữ liệu máy chấm công');
}

interface NormalizedCandidateRow {
  rowNumber: number;
  rawCode: string | null;
  rawEmail: string | null;
  rawName: string | null;
  workDate: string | null;
  checkedInAt: Date | null;
  checkedOutAt: Date | null;
  rawNote: string | null;
  invalidDate: boolean;
  invalidTimeRange: boolean;
  exceeds24h: boolean;
  missingCheckin: boolean;
}

function normalizeTableToCandidates(
  headers: readonly string[],
  rows: ReadonlyArray<{ rowNumber: number; cells: readonly string[] }>,
): NormalizedCandidateRow[] {
  const colMap = new Map<SemanticColumn, number>();
  headers.forEach((h, idx) => {
    const mapped = COLUMN_ALIASES.get(foldHeader(h));
    if (mapped && !colMap.has(mapped)) colMap.set(mapped, idx);
  });

  const hasIdCol = colMap.has('employeeCode') || colMap.has('email') || colMap.has('displayName');
  const hasPunchEventMode =
    colMap.has('dateTime') && !colMap.has('checkIn') && !colMap.has('checkOut') && !colMap.has('punches');
  const hasDailyMode = colMap.has('workDate') && (colMap.has('checkIn') || colMap.has('punches'));

  if (!hasIdCol || (!hasPunchEventMode && !hasDailyMode)) {
    throw new DomainError(
      'HR_ATTENDANCE_IMPORT_MISSING_COLUMNS',
      422,
      'Tệp chấm công cần có cột định danh nhân viên (Mã NV / Email / Họ tên) và cột ngày + giờ vào/ra (hoặc Thời gian chấm công)',
    );
  }

  const getCell = (cells: readonly string[], col: SemanticColumn): string => {
    const idx = colMap.get(col);
    return idx === undefined ? '' : (cells[idx] ?? '').trim();
  };

  if (hasPunchEventMode) {
    type Bucket = {
      rowNumber: number;
      rawCode: string | null;
      rawEmail: string | null;
      rawName: string | null;
      workDate: string;
      ins: Date[];
      outs: Date[];
      all: Date[];
      rawNote: string | null;
    };
    const buckets = new Map<string, Bucket>();
    const badRows: NormalizedCandidateRow[] = [];

    for (const r of rows) {
      const rawCode = getCell(r.cells, 'employeeCode') || null;
      const rawEmail = getCell(r.cells, 'email') || null;
      const rawName = getCell(r.cells, 'displayName') || null;
      const rawNote = getCell(r.cells, 'note') || null;
      const dateHint = parseDateCell(getCell(r.cells, 'workDate'));
      const dt = parseDateTimeCell(getCell(r.cells, 'dateTime'), dateHint);
      if (!dt) {
        badRows.push({
          rowNumber: r.rowNumber,
          rawCode,
          rawEmail,
          rawName,
          workDate: dateHint,
          checkedInAt: null,
          checkedOutAt: null,
          rawNote,
          invalidDate: true,
          invalidTimeRange: false,
          exceeds24h: false,
          missingCheckin: false,
        });
        continue;
      }
      const empKey = (rawEmail ?? rawCode ?? (rawName ? normalizeName(rawName) : '')).toLowerCase();
      const bucketKey = `${empKey}|${dt.vnDate}`;
      let bucket = buckets.get(bucketKey);
      if (!bucket) {
        bucket = {
          rowNumber: r.rowNumber,
          rawCode,
          rawEmail,
          rawName,
          workDate: dt.vnDate,
          ins: [],
          outs: [],
          all: [],
          rawNote,
        };
        buckets.set(bucketKey, bucket);
      }
      const dir = parseStateDirection(getCell(r.cells, 'state'));
      if (dir === 'in') bucket.ins.push(dt.instant);
      else if (dir === 'out') bucket.outs.push(dt.instant);
      bucket.all.push(dt.instant);
      if (!bucket.rawNote && rawNote) bucket.rawNote = rawNote;
    }

    const combined: NormalizedCandidateRow[] = [...badRows];
    for (const b of buckets.values()) {
      b.all.sort((a, z) => a.getTime() - z.getTime());
      b.ins.sort((a, z) => a.getTime() - z.getTime());
      b.outs.sort((a, z) => a.getTime() - z.getTime());
      const hasOnlyOut = b.ins.length === 0 && b.outs.length > 0;
      const checkedInAt = hasOnlyOut ? null : (b.ins[0] ?? b.all[0] ?? null);
      const candidateOut = hasOnlyOut
        ? b.outs[b.outs.length - 1]!
        : b.outs.length > 0
          ? b.outs[b.outs.length - 1]!
          : b.all.length > 1
            ? b.all[b.all.length - 1]!
            : null;
      const checkedOutAt = hasOnlyOut
        ? candidateOut
        : candidateOut && checkedInAt && candidateOut.getTime() > checkedInAt.getTime()
          ? candidateOut
          : null;
      combined.push({
        rowNumber: b.rowNumber,
        rawCode: b.rawCode,
        rawEmail: b.rawEmail,
        rawName: b.rawName,
        workDate: b.workDate,
        checkedInAt,
        checkedOutAt,
        rawNote: b.rawNote,
        invalidDate: false,
        invalidTimeRange: false,
        exceeds24h:
          Boolean(checkedInAt && checkedOutAt && checkedOutAt.getTime() - checkedInAt.getTime() > MAX_SPAN_MS),
        missingCheckin: hasOnlyOut,
      });
    }
    combined.sort((a, b) => a.rowNumber - b.rowNumber);
    return combined;
  }

  // Daily-row mode (Ronald Jack / MISA / Generic)
  const out: NormalizedCandidateRow[] = [];
  for (const r of rows) {
    const rawCode = getCell(r.cells, 'employeeCode') || null;
    const rawEmail = getCell(r.cells, 'email') || null;
    const rawName = getCell(r.cells, 'displayName') || null;
    const rawNote = getCell(r.cells, 'note') || null;
    const rawDate = getCell(r.cells, 'workDate');
    const workDate = parseDateCell(rawDate);
    if (!workDate) {
      out.push({
        rowNumber: r.rowNumber,
        rawCode,
        rawEmail,
        rawName,
        workDate: null,
        checkedInAt: null,
        checkedOutAt: null,
        rawNote,
        invalidDate: true,
        invalidTimeRange: false,
        exceeds24h: false,
        missingCheckin: false,
      });
      continue;
    }

    const punchesRaw = getCell(r.cells, 'punches');
    let checkedInAt: Date | null = null;
    let checkedOutAt: Date | null = null;
    let invalidTimeRange = false;
    let exceeds24h = false;

    if (punchesRaw && !getCell(r.cells, 'checkIn')) {
      const tokens = [...punchesRaw.matchAll(/\b(\d{1,2}:\d{2}(?::\d{2})?)\b/g)]
        .map((m) => parseDateTimeCell(m[1], workDate))
        .filter((x): x is NonNullable<typeof x> => x !== null)
        .sort((a, b) => a.instant.getTime() - b.instant.getTime());
      if (tokens.length === 0) {
        invalidTimeRange = true;
      } else {
        checkedInAt = tokens[0]!.instant;
        if (tokens.length >= 2 && tokens[tokens.length - 1]!.instant.getTime() > checkedInAt.getTime()) {
          checkedOutAt = tokens[tokens.length - 1]!.instant;
        }
      }
    } else {
      const inRaw = getCell(r.cells, 'checkIn');
      const outRaw = getCell(r.cells, 'checkOut');
      const inParsed = parseDateTimeCell(inRaw, workDate);
      if (!inParsed) {
        invalidTimeRange = true;
      } else {
        checkedInAt = inParsed.instant;
        if (outRaw) {
          let outParsed = parseDateTimeCell(outRaw, workDate);
          if (!outParsed) {
            invalidTimeRange = true;
          } else {
            if (outParsed.timeOnly && outParsed.instant.getTime() < checkedInAt.getTime()) {
              outParsed = parseDateTimeCell(outRaw, nextCalendarDay(workDate));
            }
            if (!outParsed) {
              invalidTimeRange = true;
            } else {
              checkedOutAt = outParsed.instant;
              const diff = checkedOutAt.getTime() - checkedInAt.getTime();
              if (diff < 0) invalidTimeRange = true;
              else if (diff > MAX_SPAN_MS) exceeds24h = true;
            }
          }
        }
      }
    }

    out.push({
      rowNumber: r.rowNumber,
      rawCode,
      rawEmail,
      rawName,
      workDate,
      checkedInAt,
      checkedOutAt,
      rawNote,
      invalidDate: false,
      invalidTimeRange,
      exceeds24h,
      missingCheckin: false,
    });
  }

  return out;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function buildDeterministicPreviewSummary(args: {
  vendor: HrAttendanceImportVendorFormat;
  totalRows: number;
  readyCount: number;
  skippedDuplicates: number;
  unmatchedCount: number;
  missingCheckoutCount: number;
  exceeds24hCount: number;
  lockedPeriodCount: number;
}): string {
  const parts: string[] = [
    `${args.totalRows} dòng (${args.vendor})`,
    `${args.readyCount} hợp lệ sẵn sàng ghi công`,
  ];
  if (args.skippedDuplicates > 0) parts.push(`${args.skippedDuplicates} trùng bỏ qua`);
  if (args.missingCheckoutCount > 0) parts.push(`${args.missingCheckoutCount} thiếu check-out`);
  if (args.unmatchedCount > 0) parts.push(`${args.unmatchedCount} mã/email chưa khớp`);
  if (args.exceeds24hCount > 0) parts.push(`${args.exceeds24hCount} vượt quá 24 giờ`);
  if (args.lockedPeriodCount > 0) parts.push(`${args.lockedPeriodCount} rơi vào kỳ lương đã khóa`);
  return parts.join(', ') + '.';
}

function toBatchView(row: {
  id: string;
  legal_entity_id: string;
  vendor_format: HrAttendanceImportVendorFormat;
  source_filename: string;
  file_sha256: string;
  period_month: string | null;
  total_rows: number;
  matched_employees: number;
  imported_logs: number;
  skipped_duplicates: number;
  anomaly_count: number;
  error_count: number;
  status: 'preview' | 'committed' | 'rejected';
  imported_by: string | null;
  committed_at: Date | null;
  created_at: Date;
}): HrAttendanceImportBatchView {
  return {
    id: row.id,
    legalEntityId: row.legal_entity_id,
    vendorFormat: row.vendor_format,
    sourceFilename: neutralizeSpreadsheetCell(row.source_filename).slice(0, 255),
    fileSha256: row.file_sha256,
    periodMonth: row.period_month,
    totalRows: row.total_rows,
    matchedEmployees: row.matched_employees,
    importedLogs: row.imported_logs,
    skippedDuplicates: row.skipped_duplicates,
    anomalyCount: row.anomaly_count,
    errorCount: row.error_count,
    status: row.status,
    importedBy: row.imported_by,
    committedAt: row.committed_at ? row.committed_at.toISOString() : null,
    createdAt: row.created_at.toISOString(),
  };
}

export const attendanceImportPreview = defineQuery({
  name: 'hr.attendance.import.preview',
  input: zHrAttendanceImportPreviewInput,
  access: MANAGERS,
  sensitive: true,
  handler: async (ctx, input: HrAttendanceImportPreviewInput): Promise<HrAttendanceImportPreviewResult> => {
    const parsed = zHrAttendanceImportPreviewInput.parse(input);
    await assertAttendanceAdmin(ctx);

    const legalEntityId = await resolveEntity(ctx, parsed.legalEntityId);
    const table =
      parsed.fileType === 'csv'
        ? parseAttendanceCsv(parsed.csvText!)
        : {
            headers: parsed.headers!,
            rows: parsed.rows!.map((r) => ({ rowNumber: r.rowNumber, cells: r.cells })),
          };

    assertNotBiometric(table.headers, table.rows);
    const detectedVendorFormat: HrAttendanceImportVendorFormat =
      parsed.vendorFormat === 'auto' ? detectAttendanceVendorFormat(table.headers) : parsed.vendorFormat;

    const fileSha256 =
      parsed.fileSha256 ??
      (parsed.fileType === 'csv'
        ? sha256Hex(Buffer.from(parsed.csvText!, 'utf8'))
        : sha256Hex(Buffer.from(JSON.stringify({ headers: table.headers, rows: table.rows }), 'utf8')));

    const candidates = normalizeTableToCandidates(table.headers, table.rows);
    if (candidates.length === 0) {
      throw new DomainError('HR_ATTENDANCE_IMPORT_EMPTY', 422, 'Không có dòng chấm công hợp lệ nào để xem trước');
    }

    const [existingBatch, employees, lockedRuns] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_hr.attendance_import_batch')
        .select(['id'])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', legalEntityId)
        .where('file_sha256', '=', fileSha256)
        .where('status', '=', 'committed')
        .executeTakeFirst(),
      ctx.trx
        .selectFrom('ludy_hr.payroll_employee')
        .select(['id', 'display_name', 'user_id', 'erased_at', 'status'])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', legalEntityId)
        .where('erased_at', 'is', null)
        .execute(),
      ctx.trx
        .selectFrom('ludy_hr.payroll_run')
        .select(['month'])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', legalEntityId)
        .where('status', 'in', ['approved', 'paid', 'closed'])
        .execute(),
    ]);

    const linkedUserIds = employees.map((e) => e.user_id).filter((id): id is string => id !== null);
    const profiles = await memberProfiles(ctx.trx, linkedUserIds);

    const empById = new Map<string, (typeof employees)[number]>();
    const empByEmail = new Map<string, (typeof employees)[number]>();
    const empByName = new Map<string, Array<(typeof employees)[number]>>();
    for (const emp of employees) {
      empById.set(emp.id.toLowerCase(), emp);
      if (emp.user_id) {
        const prof = profiles.get(emp.user_id);
        if (prof?.email) {
          empByEmail.set(prof.email.trim().toLowerCase(), emp);
        }
      }
      const normName = normalizeName(emp.display_name);
      if (normName) {
        const list = empByName.get(normName) ?? [];
        list.push(emp);
        empByName.set(normName, list);
      }
    }

    const now = new Date();
    const validDates = candidates.map((c) => c.workDate).filter((d): d is string => d !== null).sort();
    const minDate = validDates[0] ?? vietnamToday(now);
    const maxDate = validDates[validDates.length - 1] ?? minDate;

    const [existingLogs, holidayOverrides, includeVietnamDefaults] = await Promise.all([
      validDates.length > 0
        ? ctx.trx
            .selectFrom('ludy_hr.attendance_log')
            .select(['employee_id', 'work_date'])
            .where('org_id', '=', ctx.orgId)
            .where('legal_entity_id', '=', legalEntityId)
            .where('work_date', '>=', minDate)
            .where('work_date', '<=', maxDate)
            .execute()
        : Promise.resolve([]),
      validDates.length > 0
        ? loadHolidayOverrides(ctx.trx, ctx.orgId, legalEntityId, minDate, maxDate)
        : Promise.resolve([]),
      orgIncludeVietnamHolidays(ctx.trx, ctx.orgId),
    ]);

    const existingLogKeys = new Set(
      existingLogs.map((l) => `${l.employee_id}:${String(l.work_date).slice(0, 10)}`),
    );
    const lockedMonthSet = new Set(lockedRuns.map((r) => r.month));
    const seenInFile = new Set<string>();
    const matchedEmployeeIds = new Set<string>();
    const monthCounts = new Map<string, number>();
    const today = vietnamToday(now);

    const previewRows: HrAttendanceImportPreviewRow[] = [];
    const commitRows: HrAttendanceImportCommitRow[] = [];
    const importAnomalies: HrAttendanceImportAnomalyClusterItem[] = [];
    const lockedMonthsFound = new Set<string>();

    let skippedDuplicates = 0;
    let errorCount = 0;
    let anomalyCount = 0;
    let unmatchedCount = 0;
    let missingCheckoutCount = 0;
    let exceeds24hCount = 0;
    let lockedPeriodCount = 0;

    for (const c of candidates) {
      const issues: HrAttendanceImportIssueKind[] = [];
      let matchedEmp: (typeof employees)[number] | undefined;

      if (c.rawEmail) {
        matchedEmp = empByEmail.get(c.rawEmail.trim().toLowerCase());
      } else if (c.rawCode) {
        const trimmedCode = c.rawCode.trim().toLowerCase();
        if (UUID_RE.test(trimmedCode)) {
          matchedEmp = empById.get(trimmedCode);
        } else {
          matchedEmp = empByEmail.get(trimmedCode);
          if (!matchedEmp && !trimmedCode.includes('@') && c.rawName) {
            const byName = empByName.get(normalizeName(c.rawName));
            if (byName && byName.length === 1) {
              matchedEmp = byName[0];
            }
          }
        }
      } else if (c.rawName) {
        const byName = empByName.get(normalizeName(c.rawName));
        if (byName && byName.length === 1) {
          matchedEmp = byName[0];
        }
      }

      if (!matchedEmp) {
        issues.push('unmatched_code');
        unmatchedCount += 1;
      } else {
        matchedEmployeeIds.add(matchedEmp.id);
      }

      if (c.invalidDate || !c.workDate) {
        issues.push('invalid_date');
      }
      if (c.missingCheckin) {
        issues.push('missing_checkin');
      }
      if (c.invalidTimeRange) {
        issues.push('invalid_time_range');
      }
      if (c.exceeds24h) {
        issues.push('exceeds_24h');
        exceeds24hCount += 1;
      }

      if (c.workDate) {
        const m = c.workDate.slice(0, 7);
        monthCounts.set(m, (monthCounts.get(m) ?? 0) + 1);
        if (lockedMonthSet.has(m)) {
          issues.push('locked_period');
          lockedMonthsFound.add(m);
          lockedPeriodCount += 1;
        }
      }

      let isDuplicateSkip = false;
      if (matchedEmp && c.workDate) {
        const pairKey = `${matchedEmp.id}:${c.workDate}`;
        if (seenInFile.has(pairKey)) {
          issues.push('duplicate_in_file');
        } else {
          seenInFile.add(pairKey);
          if (existingLogKeys.has(pairKey)) {
            issues.push('duplicate_existing_log');
            isDuplicateSkip = true;
          }
        }
      }

      let workedMinutes: number | null = null;
      let attendanceStatus: 'present' | 'half_day' | 'missing_checkout' | null = null;
      let anomalies: HrAttendanceAnomalyKind[] = [];

      if (c.checkedInAt && !c.invalidTimeRange && !c.exceeds24h && !c.invalidDate && c.workDate) {
        if (c.checkedOutAt) {
          workedMinutes = Math.min(1440, Math.max(0, Math.floor((c.checkedOutAt.getTime() - c.checkedInAt.getTime()) / 60_000)));
          attendanceStatus = workedMinutes >= HALF_DAY_THRESHOLD_MINUTES ? 'present' : 'half_day';
        } else {
          attendanceStatus = 'missing_checkout';
          missingCheckoutCount += 1;
        }

        anomalies = detectAttendanceAnomalies({
          workDate: c.workDate,
          today,
          checkedInAt: c.checkedInAt,
          checkedOutAt: c.checkedOutAt,
          workedMinutes,
          status: attendanceStatus,
          holidayOverrides,
          includeVietnamDefaults,
        });
        if (attendanceStatus === 'missing_checkout' && !anomalies.includes('missing_checkout')) {
          anomalies.push('missing_checkout');
        }
      }

      const blockingErrors = issues.filter((k) => k !== 'duplicate_existing_log' && k !== 'missing_checkout');
      const disposition: 'ready' | 'duplicate_skip' | 'error' =
        blockingErrors.length > 0 ? 'error' : isDuplicateSkip ? 'duplicate_skip' : 'ready';

      if (disposition === 'duplicate_skip') {
        skippedDuplicates += 1;
      } else if (disposition === 'error') {
        errorCount += 1;
      }

      if (anomalies.length > 0 && disposition === 'ready') {
        anomalyCount += 1;
      }

      if (c.exceeds24h) {
        importAnomalies.push({
          rowNumber: c.rowNumber,
          employeeId: matchedEmp?.id ?? null,
          employeeName: matchedEmp?.display_name ?? null,
          workDate: c.workDate,
          kind: 'exceeds_24h',
        });
      }
      if (!matchedEmp) {
        importAnomalies.push({
          rowNumber: c.rowNumber,
          employeeId: null,
          employeeName: null,
          workDate: c.workDate,
          kind: 'unmatched_code',
        });
      }
      if (issues.includes('locked_period')) {
        importAnomalies.push({
          rowNumber: c.rowNumber,
          employeeId: matchedEmp?.id ?? null,
          employeeName: matchedEmp?.display_name ?? null,
          workDate: c.workDate,
          kind: 'locked_period',
        });
      }
      if (attendanceStatus === 'missing_checkout' && disposition === 'ready') {
        importAnomalies.push({
          rowNumber: c.rowNumber,
          employeeId: matchedEmp?.id ?? null,
          employeeName: matchedEmp?.display_name ?? null,
          workDate: c.workDate,
          kind: 'missing_checkout',
        });
      }

      let message: string | null = null;
      if (issues.includes('unmatched_code')) {
        message = 'Không khớp nhân viên nào theo mã/email hoặc họ tên duy nhất';
      } else if (issues.includes('locked_period')) {
        message = 'Kỳ lương tháng này đã khóa (approved/paid/closed)';
      } else if (issues.includes('exceeds_24h')) {
        message = 'Khoảng thời gian vào-ra vượt quá 24 giờ';
      } else if (issues.includes('invalid_date')) {
        message = 'Ngày chấm công không hợp lệ';
      } else if (issues.includes('missing_checkin')) {
        message = 'Chỉ có lượt check-out, thiếu giờ check-in';
      } else if (issues.includes('invalid_time_range')) {
        message = 'Giờ vào/ra không hợp lệ';
      } else if (issues.includes('duplicate_in_file')) {
        message = 'Trùng ngày chấm công của cùng nhân viên trong tệp';
      } else if (issues.includes('duplicate_existing_log')) {
        message = 'Đã tồn tại bản ghi chấm công trong hệ thống (sẽ bỏ qua)';
      } else if (attendanceStatus === 'missing_checkout') {
        message = 'Thiếu giờ check-out (ghi nhận trạng thái chờ bổ sung)';
      }

      const safeRawCode = c.rawCode ? neutralizeSpreadsheetCell(c.rawCode).slice(0, 120) : null;
      const safeRawName = c.rawName ? neutralizeSpreadsheetCell(c.rawName).slice(0, 200) : null;

      previewRows.push({
        rowNumber: c.rowNumber,
        employeeId: matchedEmp?.id ?? null,
        employeeName: matchedEmp?.display_name ?? null,
        rawCode: safeRawCode,
        rawName: safeRawName,
        workDate: c.workDate,
        checkedInAt: c.checkedInAt ? c.checkedInAt.toISOString() : null,
        checkedOutAt: c.checkedOutAt ? c.checkedOutAt.toISOString() : null,
        workedMinutes,
        attendanceStatus,
        disposition,
        issues,
        anomalies,
        message,
      });

      if (disposition === 'ready' && matchedEmp && c.workDate && c.checkedInAt && attendanceStatus) {
        const cleanNote = c.rawNote
          ? neutralizeSpreadsheetCell(c.rawNote).slice(0, 500)
          : `Nhập máy chấm công (${detectedVendorFormat})`;
        commitRows.push({
          rowNumber: c.rowNumber,
          employeeId: matchedEmp.id,
          workDate: c.workDate,
          checkedInAt: c.checkedInAt.toISOString(),
          checkedOutAt: c.checkedOutAt ? c.checkedOutAt.toISOString() : null,
          workedMinutes,
          status: attendanceStatus,
          note: cleanNote,
        });
      }
    }

    let periodMonth: string | null = null;
    let bestMonthCount = 0;
    for (const [m, count] of monthCounts.entries()) {
      if (count > bestMonthCount) {
        bestMonthCount = count;
        periodMonth = m;
      }
    }

    const safeFilename = neutralizeSpreadsheetCell(parsed.fileName).slice(0, 255);
    const deterministicSummary = buildDeterministicPreviewSummary({
      vendor: detectedVendorFormat,
      totalRows: candidates.length,
      readyCount: commitRows.length,
      skippedDuplicates,
      unmatchedCount,
      missingCheckoutCount,
      exceeds24hCount,
      lockedPeriodCount,
    });

    return {
      legalEntityId,
      detectedVendorFormat,
      sourceFilename: safeFilename,
      fileSha256,
      periodMonth,
      duplicateBatch: Boolean(existingBatch),
      existingBatchId: existingBatch?.id ?? null,
      lockedMonths: [...lockedMonthsFound].sort(),
      totalRows: candidates.length,
      matchedEmployees: matchedEmployeeIds.size,
      readyCount: commitRows.length,
      skippedDuplicates,
      anomalyCount,
      errorCount,
      deterministicSummary,
      previewRows,
      commitRows,
      importAnomalies: importAnomalies.slice(0, 200),
    };
  },
});

export const attendanceImportCommit = defineCommand({
  name: 'hr.attendance.import.commit',
  input: zHrAttendanceImportCommitInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'attendance_import_batch', [
      'org_id',
      'legal_entity_id',
      'vendor_format',
      'source_filename',
      'file_sha256',
      'period_month',
      'total_rows',
      'matched_employees',
      'imported_logs',
      'skipped_duplicates',
      'anomaly_count',
      'error_count',
      'status',
      'imported_by',
      'committed_at',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'attendance_log', [
      'org_id',
      'legal_entity_id',
      'employee_id',
      'work_date',
      'checked_in_at',
      'checked_out_at',
      'check_in_method',
      'worked_minutes',
      'status',
      'note',
      'created_by',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input: HrAttendanceImportCommitInput): Promise<HrAttendanceImportCommitResult> => {
    const parsed = zHrAttendanceImportCommitInput.parse(input);
    const uid = await assertAttendanceAdmin(ctx);
    const legalEntityId = await resolveEntity(ctx, parsed.legalEntityId);

    // Serialize concurrent import commits on the legal entity row so SHA-256 and log dedupe never race on 23505.
    await ctx.trx
      .selectFrom('ludy_kernel.legal_entity')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', legalEntityId)
      .forUpdate()
      .executeTakeFirst();

    // 1. Check SHA-256 batch idempotency under entity lock
    const existingBatch = await ctx.trx
      .selectFrom('ludy_hr.attendance_import_batch')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('file_sha256', '=', parsed.fileSha256)
      .where('status', '=', 'committed')
      .executeTakeFirst();

    if (existingBatch) {
      throw new DomainError(
        'HR_ATTENDANCE_IMPORT_DUPLICATE_BATCH',
        409,
        'Tệp chấm công này (cùng mã SHA-256) đã được nhập vào hệ thống trước đó',
      );
    }

    // 2. Enforce locked payroll period guard across all check-in and check-out months in commit rows
    const targetMonths = [
      ...new Set(
        parsed.rows.flatMap((r) =>
          r.checkedOutAt
            ? [r.workDate.slice(0, 7), vietnamDate(new Date(r.checkedOutAt)).slice(0, 7)]
            : [r.workDate.slice(0, 7)],
        ),
      ),
    ];
    const lockedRun = await ctx.trx
      .selectFrom('ludy_hr.payroll_run')
      .select(['month'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('month', 'in', targetMonths)
      .where('status', 'in', ['approved', 'paid', 'closed'])
      .limit(1)
      .executeTakeFirst();
    if (lockedRun) {
      throw new DomainError(
        'HR_PAYROLL_PERIOD_LOCKED',
        409,
        `Kỳ lương tháng ${lockedRun.month} đã được duyệt hoặc khóa sổ, không thể nhập bổ sung chấm công`,
      );
    }

    // 3. Verify every employee belongs to (orgId, legalEntityId) and is not erased
    const uniqueEmpIds = [...new Set(parsed.rows.map((r) => r.employeeId))];
    const empRows = await ctx.trx
      .selectFrom('ludy_hr.payroll_employee')
      .select(['id', 'legal_entity_id', 'erased_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', uniqueEmpIds)
      .execute();

    const empMap = new Map(empRows.map((e) => [e.id, e]));
    for (const row of parsed.rows) {
      const emp = empMap.get(row.employeeId);
      if (!emp) {
        throw new DomainError('HR_EMPLOYEE_NOT_FOUND', 404, `Dòng ${row.rowNumber}: không tìm thấy nhân viên`);
      }
      if (emp.legal_entity_id !== legalEntityId) {
        throw new DomainError(
          'FORBIDDEN',
          403,
          `Dòng ${row.rowNumber}: nhân viên không thuộc pháp nhân đang chọn`,
        );
      }
      if (emp.erased_at !== null) {
        throw new DomainError(
          'HR_EMPLOYEE_ERASED',
          409,
          `Dòng ${row.rowNumber}: không thể nhập chấm công cho nhân viên đã xóa dữ liệu`,
        );
      }
    }

    // 4. Deduplicate against existing attendance_log and within payload
    const dates = parsed.rows.map((r) => r.workDate).sort();
    const existingLogs = await ctx.trx
      .selectFrom('ludy_hr.attendance_log')
      .select(['employee_id', 'work_date'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('employee_id', 'in', uniqueEmpIds)
      .where('work_date', '>=', dates[0]!)
      .where('work_date', '<=', dates[dates.length - 1]!)
      .execute();
    const existingSet = new Set(
      existingLogs.map((l) => `${l.employee_id}:${String(l.work_date).slice(0, 10)}`),
    );

    const seenInCommit = new Set<string>();
    const committedMonths = new Set<string>();
    let importedLogs = 0;
    let skippedDuplicates = 0;
    let serverMissingCheckoutCount = 0;

    for (const row of parsed.rows) {
      const checkedInAt = new Date(row.checkedInAt);
      const checkedOutAt = row.checkedOutAt ? new Date(row.checkedOutAt) : null;
      if (vietnamDate(checkedInAt) !== row.workDate) {
        throw new DomainError(
          'HR_ATTENDANCE_DATE_MISMATCH',
          422,
          `Dòng ${row.rowNumber}: ngày làm việc không khớp giờ check-in theo múi giờ Việt Nam`,
        );
      }
      if (checkedOutAt) {
        const outVnDate = vietnamDate(checkedOutAt);
        if (outVnDate !== row.workDate && outVnDate !== nextCalendarDay(row.workDate)) {
          throw new DomainError(
            'HR_ATTENDANCE_DATE_MISMATCH',
            422,
            `Dòng ${row.rowNumber}: ngày giờ check-out không hợp lệ so với ngày làm việc`,
          );
        }
      }
      if (checkedOutAt && checkedOutAt.getTime() < checkedInAt.getTime()) {
        throw new DomainError(
          'HR_ATTENDANCE_TIME_INVALID',
          422,
          `Dòng ${row.rowNumber}: giờ check-out không thể sớm hơn giờ check-in`,
        );
      }
      if (checkedOutAt && checkedOutAt.getTime() - checkedInAt.getTime() > MAX_SPAN_MS) {
        throw new DomainError(
          'HR_ATTENDANCE_EXCEEDS_24H',
          422,
          `Dòng ${row.rowNumber}: khoảng thời gian vào-ra vượt quá 24 giờ`,
        );
      }
      const key = `${row.employeeId}:${row.workDate}`;
      if (seenInCommit.has(key) || existingSet.has(key)) {
        skippedDuplicates += 1;
        continue;
      }
      seenInCommit.add(key);

      // Always recompute worked_minutes and status server-side from timestamps (never trust client figures).
      const computedWorkedMinutes = checkedOutAt
        ? Math.min(1440, Math.max(0, Math.floor((checkedOutAt.getTime() - checkedInAt.getTime()) / 60_000)))
        : null;
      const computedStatus: 'present' | 'half_day' | 'missing_checkout' =
        computedWorkedMinutes === null
          ? 'missing_checkout'
          : computedWorkedMinutes >= HALF_DAY_THRESHOLD_MINUTES
            ? 'present'
            : 'half_day';
      const cleanNote = row.note
        ? neutralizeSpreadsheetCell(row.note).slice(0, 500)
        : `Nhập máy chấm công (${parsed.vendorFormat})`;

      const inserted = await ctx.trx
        .insertInto('ludy_hr.attendance_log')
        .values({
          org_id: ctx.orgId,
          legal_entity_id: legalEntityId,
          employee_id: row.employeeId,
          work_date: row.workDate,
          checked_in_at: checkedInAt,
          checked_out_at: checkedOutAt,
          check_in_method: 'manual',
          worked_minutes: computedWorkedMinutes,
          status: computedStatus,
          note: cleanNote,
          created_by: uid,
          updated_at: ctx.now,
        })
        .onConflict((oc) => oc.columns(['org_id', 'employee_id', 'work_date']).doNothing())
        .returning(['id'])
        .executeTakeFirst();
      if (inserted) {
        importedLogs += 1;
        committedMonths.add(row.workDate.slice(0, 7));
        if (computedStatus === 'missing_checkout') {
          serverMissingCheckoutCount += 1;
        }
      } else {
        skippedDuplicates += 1;
      }
    }

    if (importedLogs === 0) {
      throw new DomainError(
        'HR_ATTENDANCE_IMPORT_ALL_DUPLICATES',
        409,
        'Tất cả các dòng trong đợt nhập đều đã tồn tại trên bảng công, không có bản ghi mới nào được ghi',
      );
    }

    const safeFilename = neutralizeSpreadsheetCell(parsed.sourceFilename).slice(0, 255);
    const sortedCommittedMonths = [...committedMonths].sort();
    const periodMonth = sortedCommittedMonths.length === 1 ? sortedCommittedMonths[0]! : null;
    const totalRows = parsed.rows.length;
    const anomalyCount = serverMissingCheckoutCount;
    const errorCount = 0;
    const batch = await (async () => {
      try {
        const [insertedBatch] = await ctx.trx
          .insertInto('ludy_hr.attendance_import_batch')
          .values({
            org_id: ctx.orgId,
            legal_entity_id: legalEntityId,
            vendor_format: parsed.vendorFormat,
            source_filename: safeFilename,
            file_sha256: parsed.fileSha256,
            period_month: periodMonth,
            total_rows: totalRows,
            matched_employees: uniqueEmpIds.length,
            imported_logs: importedLogs,
            skipped_duplicates: skippedDuplicates,
            anomaly_count: anomalyCount,
            error_count: errorCount,
            status: 'committed',
            imported_by: uid,
            committed_at: ctx.now,
            updated_at: ctx.now,
          })
          .returningAll()
          .execute();
        return insertedBatch!;
      } catch (error: unknown) {
        if (typeof error === 'object' && error !== null && (error as { code?: unknown }).code === '23505') {
          throw new DomainError(
            'HR_ATTENDANCE_IMPORT_DUPLICATE_BATCH',
            409,
            'Tệp chấm công này (cùng mã SHA-256) đã được nhập vào hệ thống trước đó',
          );
        }
        throw error;
      }
    })();

    const auditBatchId = batch.id;
    ctx.audit({
      batchId: auditBatchId,
      legalEntityId,
      vendorFormat: parsed.vendorFormat,
      sourceFilename: auditValue(ATTENDANCE_IMPORT_BATCH, 'source_filename', safeFilename),
      fileSha256: parsed.fileSha256,
      periodMonth,
      totalRows,
      matchedEmployees: uniqueEmpIds.length,
      importedLogs,
      skippedDuplicates,
      anomalyCount,
      errorCount,
    });

    return {
      batch: toBatchView(batch),
      importedLogs,
      skippedDuplicates,
    };
  },
});

export const attendanceImportBatches = defineQuery({
  name: 'hr.attendance.import.batches',
  input: zHrAttendanceImportBatchesAsk,
  access: MANAGERS,
  handler: async (ctx, input: HrAttendanceImportBatchesAsk): Promise<HrAttendanceImportBatchesResult> => {
    const parsed = zHrAttendanceImportBatchesAsk.parse(input);
    await assertAttendanceAdmin(ctx);
    const legalEntityId = await resolveEntity(ctx, parsed.legalEntityId);

    const rows = await ctx.trx
      .selectFrom('ludy_hr.attendance_import_batch')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .orderBy('created_at', 'desc')
      .limit(parsed.limit)
      .execute();

    return {
      legalEntityId,
      batches: rows.map(toBatchView),
    };
  },
});

export const hrAttendanceImportCommands = [attendanceImportCommit];
export const hrAttendanceImportQueries = [attendanceImportPreview, attendanceImportBatches];
