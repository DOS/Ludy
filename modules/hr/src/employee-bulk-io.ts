// SPDX-License-Identifier: AGPL-3.0-only
// Stage 7D (#5381):
// 1. Two-step bulk employee Excel/CSV import (template, preview, atomic commit) with deterministic checks & sealed PII
// 2. Selectable-column export (CSV & XLSX) with RBAC column gates, le_scope, and formula injection neutralization
// 3. Zero-PII authorization & audit hooks for memory-only CCCD/BHXH OCR autofill
import { PassThrough } from 'node:stream';
import ExcelJS from 'exceljs';
import { sql } from 'kysely';
import { memberProfiles } from '@ludy/kernel';
import {
  HR_BULK_EXPORT_MAX_ROWS,
  HR_BULK_IMPORT_MAX_ROWS,
  HR_CONTRACT_FORMS,
  HR_CONTRACT_TYPES,
  HR_EMPLOYEE_SENSITIVE_ID_COLUMNS,
  HR_EMPLOYEE_WAGE_COLUMNS,
  HR_PAY_FUNCTIONS,
  HR_REGIONS,
  isCalendarDate,
  isValidVietnamTaxCode,
  tableWrite,
  zHrAccountNumber,
  zHrBankCode,
  zHrBirthDate,
  zHrBulkExportInput,
  zHrBulkImportCommitInput,
  zHrBulkImportPreviewInput,
  zHrBulkMemberEmail,
  zHrBulkTemplateAsk,
  zHrIdentityNumber,
  zHrInsuranceNumber,
  zHrJobTitle,
  zHrOcrAuditInput,
  zHrOcrAuthorizeAsk,
  zHrTaxCode,
  zHrWage,
  zHrWorkPermitNumber,
  zLocalDate,
  type HrBulkCommitRow,
  type HrBulkFileExportResult,
  type HrBulkImportCommitResult,
  type HrBulkImportPreviewResult,
  type HrBulkImportRowError,
  type HrBulkImportSourceRow,
  type HrBulkPreviewDisplayRow,
  type HrContractForm,
  type HrContractType,
  type HrEmployeeExportColumn,
  type HrPayBasis,
  type HrPayFunction,
  type HrRegion,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { Decimal, isBankCode, money } from '@ludy/l10n-vn';
import { amountCell } from './declaration-xlsx.ts';
import {
  ACCOUNT_PLACE,
  EMPLOYEE_COLUMNS,
  EMPLOYMENT_COLUMNS,
  IDENTITY_PLACE,
  INSURANCE_PLACE,
  MANAGERS,
  TAX_CODE_PLACE,
  WORK_PERMIT_PLACE,
  prepareEmploymentTerms,
  requireKnownBank,
  resolveDepartment,
  subjectOf,
  userOf,
  vietnamDay,
} from './employees.ts';
import { STAFF_ROLES, resolveSelfEmployee, selfNotLinked } from './leave-requests.ts';
import { hrManifest } from './manifest.ts';
import { isoDate as iso } from './payroll-dates.ts';

const BULK_FORMULA_PREFIX_RE = /^[\t\r ]*[=+\-@]|^[\t\r]/;

export function neutralizeSpreadsheetCell(raw: string): string {
  if (raw.length === 0) return '';
  return BULK_FORMULA_PREFIX_RE.test(raw) ? `'${raw}` : raw;
}

function csvQuote(raw: string): string {
  const safe = neutralizeSpreadsheetCell(raw);
  if (safe.includes('"') || safe.includes(',') || safe.includes('\n') || safe.includes('\r')) {
    return `"${safe.replaceAll('"', '""')}"`;
  }
  return safe;
}

export function buildCsvText(headers: readonly string[], rows: ReadonlyArray<ReadonlyArray<string>>): string {
  const lines = [headers.map(csvQuote).join(',')];
  for (const row of rows) {
    lines.push(row.map(csvQuote).join(','));
  }
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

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

type BulkSourceField = Exclude<keyof HrBulkImportSourceRow, 'rowNumber'>;

interface TemplateColumnDef {
  key: BulkSourceField;
  headerVi: string;
  required?: boolean;
}

export const HR_BULK_TEMPLATE_COLUMNS: readonly TemplateColumnDef[] = [
  { key: 'displayName', headerVi: 'Họ và tên *', required: true },
  { key: 'legalEntity', headerVi: 'Pháp nhân' },
  { key: 'department', headerVi: 'Phòng ban' },
  { key: 'jobTitle', headerVi: 'Chức danh' },
  { key: 'memberEmail', headerVi: 'Email thành viên' },
  { key: 'birthDate', headerVi: 'Ngày sinh' },
  { key: 'address', headerVi: 'Địa chỉ' },
  { key: 'identityNumber', headerVi: 'Số CCCD/CMND' },
  { key: 'taxCode', headerVi: 'Mã số thuế TNCN' },
  { key: 'insuranceNumber', headerVi: 'Số sổ BHXH' },
  { key: 'bankCode', headerVi: 'Mã ngân hàng' },
  { key: 'accountNumber', headerVi: 'Số tài khoản' },
  { key: 'contractType', headerVi: 'Loại hợp đồng *', required: true },
  { key: 'contractForm', headerVi: 'Hình thức hợp đồng' },
  { key: 'effectiveFrom', headerVi: 'Ngày hiệu lực *', required: true },
  { key: 'termMonths', headerVi: 'Thời hạn (tháng)' },
  { key: 'contractEndOn', headerVi: 'Ngày hết hạn HĐ' },
  { key: 'region', headerVi: 'Vùng lương' },
  { key: 'payFunction', headerVi: 'Bộ phận hạch toán' },
  { key: 'payBasis', headerVi: 'Hình thức trả lương' },
  { key: 'baseWage', headerVi: 'Lương cơ bản' },
  { key: 'hourlyRate', headerVi: 'Đơn giá giờ' },
  { key: 'pieceRate', headerVi: 'Đơn giá sản phẩm' },
  { key: 'scheduledHoursPerDay', headerVi: 'Giờ chuẩn/ngày' },
  { key: 'taxResident', headerVi: 'Cư trú thuế' },
  { key: 'isForeign', headerVi: 'Lao động nước ngoài' },
  { key: 'workPermitExempt', headerVi: 'Miễn GPLĐ' },
  { key: 'workPermitNumber', headerVi: 'Số GPLĐ' },
  { key: 'workPermitExpiresOn', headerVi: 'Hạn GPLĐ' },
] as const;

const HEADER_ALIAS_MAP = new Map<string, BulkSourceField>([
  ['ho va ten', 'displayName'],
  ['ho ten', 'displayName'],
  ['displayname', 'displayName'],
  ['display name', 'displayName'],
  ['full name', 'displayName'],
  ['name', 'displayName'],
  ['phap nhan', 'legalEntity'],
  ['legal entity', 'legalEntity'],
  ['legalentity', 'legalEntity'],
  ['mst phap nhan', 'legalEntity'],
  ['phong ban', 'department'],
  ['department', 'department'],
  ['chuc danh', 'jobTitle'],
  ['job title', 'jobTitle'],
  ['jobtitle', 'jobTitle'],
  ['vi tri', 'jobTitle'],
  ['email thanh vien', 'memberEmail'],
  ['member email', 'memberEmail'],
  ['memberemail', 'memberEmail'],
  ['email', 'memberEmail'],
  ['ngay sinh', 'birthDate'],
  ['birth date', 'birthDate'],
  ['birthdate', 'birthDate'],
  ['dob', 'birthDate'],
  ['dia chi', 'address'],
  ['address', 'address'],
  ['so cccd cmnd', 'identityNumber'],
  ['so cccd', 'identityNumber'],
  ['cccd', 'identityNumber'],
  ['cmnd', 'identityNumber'],
  ['identity number', 'identityNumber'],
  ['identitynumber', 'identityNumber'],
  ['ma so thue tncn', 'taxCode'],
  ['ma so thue', 'taxCode'],
  ['tax code', 'taxCode'],
  ['taxcode', 'taxCode'],
  ['so so bhxh', 'insuranceNumber'],
  ['so bhxh', 'insuranceNumber'],
  ['bhxh', 'insuranceNumber'],
  ['insurance number', 'insuranceNumber'],
  ['insurancenumber', 'insuranceNumber'],
  ['ma ngan hang', 'bankCode'],
  ['bank code', 'bankCode'],
  ['bankcode', 'bankCode'],
  ['so tai khoan', 'accountNumber'],
  ['account number', 'accountNumber'],
  ['accountnumber', 'accountNumber'],
  ['loai hop dong', 'contractType'],
  ['contract type', 'contractType'],
  ['contracttype', 'contractType'],
  ['hinh thuc hop dong', 'contractForm'],
  ['contract form', 'contractForm'],
  ['contractform', 'contractForm'],
  ['ngay hieu luc', 'effectiveFrom'],
  ['ngay vao lam', 'effectiveFrom'],
  ['effective from', 'effectiveFrom'],
  ['effectivefrom', 'effectiveFrom'],
  ['hire date', 'effectiveFrom'],
  ['thoi han thang', 'termMonths'],
  ['term months', 'termMonths'],
  ['termmonths', 'termMonths'],
  ['ngay het han hd', 'contractEndOn'],
  ['contract end on', 'contractEndOn'],
  ['contractendon', 'contractEndOn'],
  ['vung luong', 'region'],
  ['vung', 'region'],
  ['region', 'region'],
  ['bo phan hach toan', 'payFunction'],
  ['pay function', 'payFunction'],
  ['payfunction', 'payFunction'],
  ['hinh thuc tra luong', 'payBasis'],
  ['pay basis', 'payBasis'],
  ['paybasis', 'payBasis'],
  ['luong co ban', 'baseWage'],
  ['base wage', 'baseWage'],
  ['basewage', 'baseWage'],
  ['don gia gio', 'hourlyRate'],
  ['hourly rate', 'hourlyRate'],
  ['hourlyrate', 'hourlyRate'],
  ['don gia san pham', 'pieceRate'],
  ['piece rate', 'pieceRate'],
  ['piecerate', 'pieceRate'],
  ['gio chuan ngay', 'scheduledHoursPerDay'],
  ['scheduled hours per day', 'scheduledHoursPerDay'],
  ['scheduledhoursperday', 'scheduledHoursPerDay'],
  ['cu tru thue', 'taxResident'],
  ['tax resident', 'taxResident'],
  ['taxresident', 'taxResident'],
  ['lao dong nuoc ngoai', 'isForeign'],
  ['is foreign', 'isForeign'],
  ['isforeign', 'isForeign'],
  ['mien gpld', 'workPermitExempt'],
  ['work permit exempt', 'workPermitExempt'],
  ['workpermitexempt', 'workPermitExempt'],
  ['so gpld', 'workPermitNumber'],
  ['work permit number', 'workPermitNumber'],
  ['workpermitnumber', 'workPermitNumber'],
  ['han gpld', 'workPermitExpiresOn'],
  ['work permit expires on', 'workPermitExpiresOn'],
  ['workpermitexpireson', 'workPermitExpiresOn'],
]);

export function parseBulkCsv(csvText: string): { headers: string[]; rows: Array<{ rowNumber: number; cells: string[] }> } {
  const input = csvText.charCodeAt(0) === 0xfeff ? csvText.slice(1) : csvText;
  const parsedLines: Array<{ rowNumber: number; cells: string[] }> = [];
  let rowCells: string[] = [];
  let field = '';
  let inQuotes = false;
  let lineNo = 1;
  let rowStartLine = 1;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i] as string;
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
    if (ch === ',') {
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
      if (parsedLines.length > HR_BULK_IMPORT_MAX_ROWS + 1) {
        throw new DomainError(
          'HR_BULK_TOO_MANY_ROWS',
          422,
          `Tệp nhập vượt quá giới hạn tối đa ${HR_BULK_IMPORT_MAX_ROWS} dòng nhân viên`,
        );
      }
      continue;
    }
    field += ch;
  }

  if (inQuotes) {
    throw new DomainError('HR_BULK_INVALID_CSV', 422, 'Tệp CSV có dấu ngoặc kép chưa được đóng hợp lệ');
  }
  if (field.length > 0 || rowCells.length > 0) {
    rowCells.push(field.trim());
    if (rowCells.some((c) => c.length > 0)) {
      parsedLines.push({ rowNumber: rowStartLine, cells: rowCells });
    }
  }
  if (parsedLines.length > HR_BULK_IMPORT_MAX_ROWS + 1) {
    throw new DomainError(
      'HR_BULK_TOO_MANY_ROWS',
      422,
      `Tệp nhập vượt quá giới hạn tối đa ${HR_BULK_IMPORT_MAX_ROWS} dòng nhân viên`,
    );
  }
  if (parsedLines.length < 2) {
    throw new DomainError('HR_BULK_EMPTY', 422, 'Tệp CSV phải có dòng tiêu đề và ít nhất 1 dòng dữ liệu nhân viên');
  }

  const headerLine = parsedLines[0]!;
  return {
    headers: headerLine.cells,
    rows: parsedLines.slice(1),
  };
}

export function parseBulkCsvToSourceRows(csvText: string): { rows: HrBulkImportSourceRow[]; unknownHeaders: string[] } {
  const { headers, rows } = parseBulkCsv(csvText);
  const mappedFields: Array<BulkSourceField | null> = headers.map((h) => HEADER_ALIAS_MAP.get(foldHeader(h)) ?? null);
  const unknownHeaders = headers.filter((h, idx) => h.trim().length > 0 && mappedFields[idx] === null);

  const sourceRows: HrBulkImportSourceRow[] = rows.map((entry) => {
    const out: HrBulkImportSourceRow = { rowNumber: entry.rowNumber };
    for (let c = 0; c < mappedFields.length; c += 1) {
      const key = mappedFields[c];
      if (!key) continue;
      const cell = entry.cells[c] ?? '';
      if (!cell) continue;
      if (key === 'termMonths' || key === 'taxResident' || key === 'isForeign' || key === 'workPermitExempt') {
        out[key] = cell;
      } else {
        out[key] = cell;
      }
    }
    return out;
  });

  return { rows: sourceRows, unknownHeaders };
}

function normalizeDateCell(raw: string | undefined): string | null | 'invalid' {
  const v = (raw ?? '').trim();
  if (!v) return null;
  let year: number;
  let month: number;
  let day: number;
  const isoMatch = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(v);
  if (isoMatch) {
    year = Number(isoMatch[1]);
    month = Number(isoMatch[2]);
    day = Number(isoMatch[3]);
  } else {
    const dmyMatch = /^(\d{1,2})[/\-.](\d{1,2})[/\-.](\d{4})$/.exec(v);
    if (!dmyMatch) return 'invalid';
    day = Number(dmyMatch[1]);
    month = Number(dmyMatch[2]);
    year = Number(dmyMatch[3]);
  }
  const normalized = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  if (!zLocalDate.safeParse(normalized).success) return 'invalid';
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) {
    return 'invalid';
  }
  return normalized;
}

function normalizeMoneyCell(raw: string | undefined): string | null | 'invalid' {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return null;
  const compact = /^\d{1,3}(,\d{3})+(\.\d{1,2})?$/.test(trimmed)
    ? trimmed.replaceAll(',', '')
    : /^\d{1,3}(\.\d{3})+$/.test(trimmed)
      ? trimmed.replaceAll('.', '')
      : trimmed;
  if (!zHrWage.safeParse(compact).success) return 'invalid';
  try {
    return money(compact).toFixed();
  } catch {
    return 'invalid';
  }
}

function normalizeBoolCell(raw: boolean | string | undefined, defaultValue: boolean): boolean | 'invalid' {
  if (raw === undefined) return defaultValue;
  if (typeof raw === 'boolean') return raw;
  const folded = foldHeader(raw);
  if (!folded) return defaultValue;
  if (folded === 'true' || folded === '1' || folded === 'co' || folded === 'yes' || folded === 'y') return true;
  if (folded === 'false' || folded === '0' || folded === 'khong' || folded === 'no' || folded === 'n') return false;
  return 'invalid';
}

function normalizeContractTypeCell(raw: string | undefined): HrContractType | 'invalid' | null {
  const folded = foldHeader(raw ?? '');
  if (!folded) return null;
  if ((HR_CONTRACT_TYPES as readonly string[]).includes(folded)) return folded as HrContractType;
  if (folded === 'khong xac dinh thoi han' || folded === 'vo thoi han') return 'indefinite';
  if (folded === 'fixed term' || folded === 'xac dinh thoi han' || folded === 'co thoi han') return 'fixed_term';
  if (folded === 'duoi 1 thang' || folded === 'khong hop dong' || folded === 'thu viec' || folded === 'khoan') return 'none';
  return 'invalid';
}

function normalizeContractFormCell(raw: string | undefined): HrContractForm | null | 'invalid' {
  const folded = foldHeader(raw ?? '');
  if (!folded) return null;
  if ((HR_CONTRACT_FORMS as readonly string[]).includes(folded)) return folded as HrContractForm;
  if (folded === 'van ban' || folded === 'giay') return 'written';
  if (folded === 'dien tu') return 'electronic';
  if (folded === 'giao ket bang loi noi' || folded === 'loi noi' || folded === 'mieng') return 'oral';
  return 'invalid';
}

function normalizeRegionCell(raw: string | undefined): HrRegion | 'invalid' {
  const cleaned = (raw ?? '').trim().toUpperCase().replace(/^VUNG\s+/i, '');
  if (!cleaned) return 'I';
  if ((HR_REGIONS as readonly string[]).includes(cleaned)) return cleaned as HrRegion;
  if (cleaned === '1') return 'I';
  if (cleaned === '2') return 'II';
  if (cleaned === '3') return 'III';
  if (cleaned === '4') return 'IV';
  return 'invalid';
}

function normalizePayBasisCell(raw: string | undefined): HrPayBasis | 'invalid' {
  const folded = foldHeader(raw ?? '');
  if (!folded) return 'monthly';
  if (folded === 'monthly' || folded === 'theo thang' || folded === 'thang') return 'monthly';
  if (folded === 'hourly' || folded === 'theo gio' || folded === 'gio') return 'hourly';
  if (folded === 'piece rate' || folded === 'piece_rate' || folded === 'san pham' || folded === 'khoan san pham') return 'piece_rate';
  return 'invalid';
}

function normalizePayFunctionCell(raw: string | undefined): HrPayFunction | null | 'invalid' {
  const folded = foldHeader(raw ?? '');
  if (!folded) return null;
  if ((HR_PAY_FUNCTIONS as readonly string[]).includes(folded)) return folded as HrPayFunction;
  if (folded === 'quan ly' || folded === 'van phong') return 'admin';
  if (folded === 'ban hang' || folded === 'kinh doanh') return 'sales';
  if (folded === 'san xuat') return 'production';
  if (folded === 'quan ly chung' || folded === 'chi phi chung') return 'overhead';
  if (folded === 'xay dung') return 'construction';
  return 'invalid';
}

function maskIdentityTail(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (trimmed.length <= 4) return '****';
  return `${'*'.repeat(Math.min(8, trimmed.length - 4))}${trimmed.slice(-4)}`;
}

async function callerLeScope(ctx: Pick<QueryContext, 'trx'>): Promise<{ unrestricted: boolean; ids: Set<string> }> {
  const { rows } = await sql<{ scope: string[] }>`SELECT ludy_kernel.ctx_le_scope()::text[] AS scope`.execute(ctx.trx);
  const scope = rows[0]?.scope ?? ['*'];
  if (scope.includes('*')) return { unrestricted: true, ids: new Set() };
  return { unrestricted: false, ids: new Set(scope) };
}

async function hasPayrollRunPermission(ctx: Pick<QueryContext, 'trx' | 'orgId' | 'actor'>): Promise<boolean> {
  if (ctx.actor.type === 'user') {
    const member = await ctx.trx
      .selectFrom('ludy_kernel.tenant_member')
      .select('role')
      .where('org_id', '=', ctx.orgId)
      .where('user_id', '=', ctx.actor.userId)
      .executeTakeFirst();
    if (member && (member.role === 'owner' || member.role === 'admin')) {
      return true;
    }
  }
  const { rows } = await sql<{ ok: boolean }>`SELECT ludy_kernel.ctx_has_permission('hr.payroll.run') AS ok`.execute(ctx.trx);
  return rows[0]?.ok === true;
}

function isEntityInScope(scope: { unrestricted: boolean; ids: Set<string> }, entityId: string): boolean {
  return scope.unrestricted || scope.ids.has(entityId);
}

async function workbookToBuffer(build: (wb: ExcelJS.stream.xlsx.WorkbookWriter) => Promise<void> | void): Promise<Buffer> {
  const chunks: Buffer[] = [];
  const stream = new PassThrough();
  stream.on('data', (chunk: Buffer | Uint8Array) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
  const done = new Promise<Buffer>((resolve, reject) => {
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
  });
  const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({ stream, useSharedStrings: true, useStyles: true });
  await build(workbook);
  await workbook.commit();
  return done;
}

function writeTextRow(sheet: ExcelJS.Worksheet, values: readonly string[], opts: { bold?: boolean } = {}): void {
  const row = sheet.addRow(values.map(neutralizeSpreadsheetCell));
  row.eachCell((cell) => {
    cell.numFmt = '@';
    if (opts.bold) cell.font = { bold: true };
  });
  row.commit();
}

export const employeeBulkTemplate = defineQuery({
  name: 'hr.employee.bulk_import.template',
  input: zHrBulkTemplateAsk,
  access: MANAGERS,
  handler: async (_ctx, input): Promise<HrBulkFileExportResult> => {
    const headers = HR_BULK_TEMPLATE_COLUMNS.map((c) => c.headerVi);
    if (input.format === 'csv') {
      const csv = buildCsvText(headers, []);
      return {
        fileName: 'ludy-mau-nhap-nhan-vien.csv',
        mimeType: 'text/csv; charset=utf-8',
        contentBase64: Buffer.from(csv, 'utf8').toString('base64'),
        rowCount: 0,
        truncated: false,
        columns: [...headers],
        redactedSensitiveColumns: [],
      };
    }

    const buf = await workbookToBuffer((wb) => {
      const dataSheet = wb.addWorksheet('NhanVien');
      dataSheet.columns = headers.map((header) => ({ width: Math.max(18, header.length + 4) }));
      writeTextRow(dataSheet, headers, { bold: true });
      dataSheet.commit();

      const guideSheet = wb.addWorksheet('HuongDan');
      guideSheet.columns = [{ width: 28 }, { width: 72 }];
      writeTextRow(guideSheet, ['Cột / Quy tắc', 'Hướng dẫn nhập liệu'], { bold: true });
      writeTextRow(guideSheet, ['Giới hạn tệp', 'Tối đa 5 MB và 500 dòng nhân viên mỗi lần nhập.']);
      writeTextRow(guideSheet, ['Loại hợp đồng *', 'indefinite (Không xác định thời hạn), fixed_term (Xác định thời hạn), none (Dưới 1 tháng / Thử việc).']);
      writeTextRow(guideSheet, ['Ngày hiệu lực / Ngày sinh', 'Định dạng YYYY-MM-DD hoặc DD/MM/YYYY (ví dụ 2026-03-01 hoặc 01/03/2026).']);
      writeTextRow(guideSheet, ['Vùng lương', 'I, II, III hoặc IV (mặc định I).']);
      writeTextRow(guideSheet, ['Hình thức trả lương', 'monthly (Lương cơ bản), hourly (Đơn giá giờ), piece_rate (Đơn giá sản phẩm).']);
      writeTextRow(guideSheet, ['Lương cơ bản', 'Nhập số nguyên hoặc chuỗi thập phân (ví dụ 15000000).']);
      writeTextRow(guideSheet, ['Email thành viên', 'Tùy chọn: nếu khớp email thành viên trong tổ chức (không phải viewer), hệ thống tự liên kết tài khoản.']);
      guideSheet.commit();
    });

    return {
      fileName: 'ludy-mau-nhap-nhan-vien.xlsx',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      contentBase64: buf.toString('base64'),
      rowCount: 0,
      truncated: false,
      columns: [...headers],
      redactedSensitiveColumns: [],
    };
  },
});

export const employeeBulkPreview = defineQuery({
  name: 'hr.employee.bulk_import.preview',
  input: zHrBulkImportPreviewInput,
  access: MANAGERS,
  sensitive: true,
  handler: async (ctx, input): Promise<HrBulkImportPreviewResult> => {
    if (!(await hasPayrollRunPermission(ctx))) {
      throw new DomainError('FORBIDDEN', 403, 'Bạn không có quyền nhập danh sách nhân viên và mức lương');
    }

    const sourceRows: HrBulkImportSourceRow[] =
      input.fileType === 'csv'
        ? parseBulkCsvToSourceRows(input.csvText ?? '').rows
        : (input.rows ?? []).map((r, idx) => ({ ...r, rowNumber: r.rowNumber ?? idx + 2 }));

    if (sourceRows.length === 0) {
      throw new DomainError('HR_BULK_EMPTY', 422, 'Không có dòng nhân viên nào để xem trước');
    }
    if (sourceRows.length > HR_BULK_IMPORT_MAX_ROWS) {
      throw new DomainError(
        'HR_BULK_TOO_MANY_ROWS',
        422,
        `Tệp nhập vượt quá giới hạn tối đa ${HR_BULK_IMPORT_MAX_ROWS} dòng nhân viên`,
      );
    }

    const tenant = await ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select('localization_pack')
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst();
    const isGlobal = tenant?.localization_pack === 'global';
    const leScope = await callerLeScope(ctx);
    const entities = await ctx.trx
      .selectFrom('ludy_kernel.legal_entity')
      .select(['id', 'name', 'tax_code', 'is_default'])
      .where('org_id', '=', ctx.orgId)
      .execute();
    const inScopeEntities = entities.filter((e) => isEntityInScope(leScope, e.id));
    const defaultInScopeEntity =
      (input.defaultLegalEntityId ? inScopeEntities.find((e) => e.id === input.defaultLegalEntityId) : undefined) ??
      inScopeEntities.find((e) => e.is_default) ??
      (inScopeEntities.length === 1 ? inScopeEntities[0] : undefined);

    if (input.defaultLegalEntityId && !defaultInScopeEntity) {
      const existsOut = entities.some((e) => e.id === input.defaultLegalEntityId);
      throw new DomainError(
        existsOut ? 'FORBIDDEN' : 'HR_LEGAL_ENTITY_REQUIRED',
        existsOut ? 403 : 422,
        existsOut ? 'Pháp nhân mặc định nằm ngoài phạm vi quản lý của bạn' : 'Không tìm thấy pháp nhân mặc định',
      );
    }

    const departments = await ctx.trx
      .selectFrom('ludy_hr.department')
      .select(['id', 'legal_entity_id', 'name', 'code', 'pay_function', 'archived_at'])
      .where('org_id', '=', ctx.orgId)
      .execute();

    const existingEmployees = await ctx.trx
      .selectFrom('ludy_hr.payroll_employee')
      .select(['id', 'legal_entity_id', 'display_name', 'birth_date', 'user_id', 'erased_at'])
      .where('org_id', '=', ctx.orgId)
      .where('erased_at', 'is', null)
      .execute();

    const existingLinkedUsers = new Set(
      existingEmployees.map((e) => e.user_id).filter((id): id is string => id !== null),
    );
    const existingPersonKeys = new Set(
      existingEmployees
        .filter((e) => e.birth_date !== null)
        .map((e) => `${e.legal_entity_id}|${foldHeader(e.display_name)}|${iso(e.birth_date!)}`),
    );

    const orgMembers = await ctx.trx
      .selectFrom('ludy_kernel.tenant_member')
      .select(['user_id', 'role'])
      .where('org_id', '=', ctx.orgId)
      .execute();
    const profiles = await memberProfiles(
      ctx.trx,
      orgMembers.map((m) => m.user_id),
    );
    const memberByEmail = new Map<string, { userId: string; role: string }>();
    for (const m of orgMembers) {
      const profile = profiles.get(m.user_id);
      if (profile?.email) {
        memberByEmail.set(profile.email.trim().toLowerCase(), { userId: m.user_id, role: m.role });
      }
    }

    const seenIdentityInBatch = new Map<string, number>();
    const seenEmailInBatch = new Map<string, number>();
    const seenPersonInBatch = new Map<string, number>();

    const errors: HrBulkImportRowError[] = [];
    const previewRows: HrBulkPreviewDisplayRow[] = [];
    const commitRows: HrBulkCommitRow[] = [];

    for (let idx = 0; idx < sourceRows.length; idx += 1) {
      const row = sourceRows[idx]!;
      const rowNumber = row.rowNumber ?? idx + 2;
      const rowErrors: HrBulkImportRowError[] = [];
      const addErr = (field: string, code: string, message: string) => {
        rowErrors.push({
          rowNumber,
          field: field.slice(0, 60),
          code: code.slice(0, 80),
          message: message.slice(0, 300),
        });
      };

      const displayName = (row.displayName ?? '').trim();
      if (!displayName || displayName.length > 200 || displayName.includes('\u0000')) {
        addErr('displayName', 'invalid_display_name', 'Họ và tên là bắt buộc (1-200 ký tự, không chứa ký tự rỗng)');
      }

      // Resolve legal entity
      let resolvedEntity: (typeof entities)[number] | undefined;
      const entityInput = (row.legalEntity ?? '').trim();
      if (entityInput) {
        const folded = foldHeader(entityInput);
        const anyMatch = entities.find(
          (e) => e.id === entityInput || (e.tax_code !== null && e.tax_code.trim() === entityInput) || foldHeader(e.name) === folded,
        );
        if (!anyMatch) {
          addErr('legalEntity', 'legal_entity_not_found', `Không tìm thấy pháp nhân "${entityInput}"`);
        } else if (!isEntityInScope(leScope, anyMatch.id)) {
          addErr('legalEntity', 'out_of_le_scope', 'Pháp nhân nằm ngoài phạm vi quản lý của bạn');
        } else {
          resolvedEntity = anyMatch;
        }
      } else if (defaultInScopeEntity) {
        resolvedEntity = defaultInScopeEntity;
      } else {
        addErr('legalEntity', 'legal_entity_required', 'Hãy chỉ định pháp nhân trong cột Pháp nhân hoặc pháp nhân mặc định');
      }

      // Resolve department
      let resolvedDept: (typeof departments)[number] | undefined;
      const deptInput = (row.department ?? '').trim();
      if (deptInput && resolvedEntity) {
        const foldedDept = foldHeader(deptInput);
        const match = departments.find(
          (d) =>
            d.legal_entity_id === resolvedEntity!.id &&
            (d.id === deptInput ||
              (d.code !== null && foldHeader(d.code) === foldedDept) ||
              foldHeader(d.name) === foldedDept),
        );
        if (!match) {
          addErr('department', 'department_not_found', `Không tìm thấy phòng ban "${deptInput}" trong pháp nhân đã chọn`);
        } else if (match.archived_at !== null) {
          addErr('department', 'department_archived', `Phòng ban "${match.name}" đã ngừng sử dụng`);
        } else {
          resolvedDept = match;
        }
      }

      const jobTitleRaw = (row.jobTitle ?? '').trim();
      let jobTitle: string | undefined;
      if (jobTitleRaw) {
        const parsedTitle = zHrJobTitle.safeParse(jobTitleRaw);
        if (!parsedTitle.success) {
          addErr('jobTitle', 'invalid_job_title', 'Chức danh không hợp lệ (tối đa 160 ký tự)');
        } else {
          jobTitle = parsedTitle.data;
        }
      }

      // Optional memberEmail linking
      const emailRaw = (row.memberEmail ?? '').trim().toLowerCase();
      let linkUserId: string | undefined;
      if (emailRaw) {
        if (!zHrBulkMemberEmail.safeParse(emailRaw).success) {
          addErr('memberEmail', 'invalid_email', 'Email thành viên không đúng định dạng');
        } else {
          const matchedMember = memberByEmail.get(emailRaw);
          if (!matchedMember) {
            addErr('memberEmail', 'member_not_found', `Không tìm thấy thành viên có email ${emailRaw}`);
          } else if (matchedMember.role === 'viewer') {
            addErr('memberEmail', 'member_role_viewer', 'Tài khoản viewer không thể liên kết hồ sơ nhân viên');
          } else if (existingLinkedUsers.has(matchedMember.userId)) {
            addErr('memberEmail', 'member_already_linked', `Thành viên ${emailRaw} đã liên kết với một nhân viên khác`);
          } else {
            const firstSeen = seenEmailInBatch.get(emailRaw);
            if (firstSeen !== undefined) {
              addErr('memberEmail', 'duplicate_member_email_in_batch', `Email ${emailRaw} bị trùng với dòng ${firstSeen}`);
            } else {
              seenEmailInBatch.set(emailRaw, rowNumber);
              linkUserId = matchedMember.userId;
            }
          }
        }
      }

      // Birth date & personal identifiers
      const birthParsed = normalizeDateCell(row.birthDate);
      let birthDate: string | undefined;
      if (birthParsed === 'invalid') {
        addErr('birthDate', 'invalid_birth_date', 'Ngày sinh phải theo định dạng YYYY-MM-DD hoặc DD/MM/YYYY');
      } else if (birthParsed !== null) {
        if (!zHrBirthDate.safeParse(birthParsed).success) {
          addErr('birthDate', 'birth_date_out_of_range', 'Ngày sinh phải nằm trong khoảng 1900-01-01 đến hôm nay');
        } else {
          birthDate = birthParsed;
        }
      }

      const addressRaw = (row.address ?? '').trim();
      if (addressRaw && (addressRaw.length > 500 || addressRaw.includes('\u0000'))) {
        addErr('address', 'invalid_address', 'Địa chỉ tối đa 500 ký tự và không chứa ký tự rỗng');
      }

      const idRaw = (row.identityNumber ?? '').trim();
      let identityNumber: string | undefined;
      if (idRaw) {
        const parsedId = zHrIdentityNumber.safeParse(idRaw);
        if (!parsedId.success) {
          addErr('identityNumber', 'invalid_identity_number', 'Số CCCD/CMND/hộ chiếu phải từ 6-30 ký tự hợp lệ');
        } else {
          const normId = parsedId.data.toUpperCase();
          const prevRow = seenIdentityInBatch.get(normId);
          if (prevRow !== undefined) {
            addErr('identityNumber', 'duplicate_identity_in_batch', `Số định danh trùng với dòng ${prevRow}`);
          } else {
            seenIdentityInBatch.set(normId, rowNumber);
            identityNumber = parsedId.data;
          }
        }
      }

      const taxRaw = (row.taxCode ?? '').trim();
      let taxCode: string | undefined;
      if (taxRaw) {
        const parsedTax = zHrTaxCode.safeParse(taxRaw);
        if (!parsedTax.success || (!isGlobal && !isValidVietnamTaxCode(parsedTax.data))) {
          addErr(
            'taxCode',
            'invalid_tax_code',
            isGlobal ? 'Mã số thuế không hợp lệ (4-30 ký tự chữ/số)' : 'Mã số thuế cá nhân phải gồm 10 hoặc 12 chữ số',
          );
        } else {
          taxCode = parsedTax.data;
        }
      }

      const insRaw = (row.insuranceNumber ?? '').trim();
      let insuranceNumber: string | undefined;
      if (insRaw) {
        const parsedIns = zHrInsuranceNumber.safeParse(insRaw);
        if (!parsedIns.success) {
          addErr('insuranceNumber', 'invalid_insurance_number', 'Số sổ BHXH phải gồm 10 hoặc 12 chữ số');
        } else {
          insuranceNumber = parsedIns.data;
        }
      }

      const bankCodeRaw = (row.bankCode ?? '').trim().toUpperCase();
      let bankCode: string | undefined;
      if (bankCodeRaw) {
        if (isGlobal) {
          const parsedBank = zHrBankCode.safeParse(bankCodeRaw);
          if (!parsedBank.success) {
            addErr('bankCode', 'unknown_bank_code', `Mã ngân hàng "${bankCodeRaw}" không hợp lệ`);
          } else {
            bankCode = parsedBank.data;
          }
        } else if (!isBankCode(bankCodeRaw)) {
          addErr('bankCode', 'unknown_bank_code', `Mã ngân hàng "${bankCodeRaw}" chưa có trong danh sách`);
        } else {
          bankCode = bankCodeRaw;
        }
      }

      const accountRaw = (row.accountNumber ?? '').trim();
      let accountNumber: string | undefined;
      if (accountRaw) {
        const parsedAcc = zHrAccountNumber.safeParse(accountRaw);
        if (!parsedAcc.success) {
          addErr('accountNumber', 'invalid_account_number', 'Số tài khoản ngân hàng không hợp lệ');
        } else {
          accountNumber = parsedAcc.data;
        }
      }

      const isForeign = normalizeBoolCell(row.isForeign, false);
      if (isForeign === 'invalid') {
        addErr('isForeign', 'invalid_boolean', 'Giá trị Lao động nước ngoài phải là Có/Không hoặc true/false');
      }
      const workPermitExempt = normalizeBoolCell(row.workPermitExempt, false);
      if (workPermitExempt === 'invalid') {
        addErr('workPermitExempt', 'invalid_boolean', 'Giá trị Miễn GPLĐ phải là Có/Không hoặc true/false');
      }

      const wpNumberRaw = (row.workPermitNumber ?? '').trim();
      let workPermitNumber: string | undefined;
      if (wpNumberRaw) {
        const parsedWp = zHrWorkPermitNumber.safeParse(wpNumberRaw);
        if (!parsedWp.success) {
          addErr('workPermitNumber', 'invalid_work_permit_number', 'Số giấy phép lao động không hợp lệ');
        } else {
          workPermitNumber = parsedWp.data;
        }
      }

      const wpExpParsed = normalizeDateCell(row.workPermitExpiresOn);
      let workPermitExpiresOn: string | undefined;
      if (wpExpParsed === 'invalid') {
        addErr('workPermitExpiresOn', 'invalid_date', 'Hạn giấy phép lao động phải theo định dạng YYYY-MM-DD hoặc DD/MM/YYYY');
      } else if (wpExpParsed !== null) {
        workPermitExpiresOn = wpExpParsed;
      }

      // Duplicate employee check against DB & batch
      if (resolvedEntity && displayName && birthDate) {
        const personKey = `${resolvedEntity.id}|${foldHeader(displayName)}|${birthDate}`;
        const prevPerson = seenPersonInBatch.get(personKey);
        if (prevPerson !== undefined) {
          addErr('displayName', 'duplicate_person_in_batch', `Nhân viên trùng họ tên và ngày sinh với dòng ${prevPerson}`);
        } else if (existingPersonKeys.has(personKey)) {
          addErr('displayName', 'duplicate_employee_existing', 'Nhân viên có cùng họ tên và ngày sinh đã tồn tại trong pháp nhân');
        } else {
          seenPersonInBatch.set(personKey, rowNumber);
        }
      }

      // Employment terms validation
      const contractType = normalizeContractTypeCell(row.contractType);
      if (contractType === null) {
        addErr('contractType', 'contract_type_required', 'Loại hợp đồng là bắt buộc (indefinite, fixed_term, none)');
      } else if (contractType === 'invalid') {
        addErr('contractType', 'invalid_contract_type', 'Loại hợp đồng không hợp lệ');
      }

      const contractForm = normalizeContractFormCell(row.contractForm);
      if (contractForm === 'invalid') {
        addErr('contractForm', 'invalid_contract_form', 'Hình thức hợp đồng phải là written, electronic hoặc oral');
      }

      const effectiveParsed = normalizeDateCell(row.effectiveFrom);
      let effectiveFrom: string | null = null;
      if (effectiveParsed === null) {
        addErr('effectiveFrom', 'effective_from_required', 'Ngày hiệu lực / ngày vào làm là bắt buộc');
      } else if (effectiveParsed === 'invalid') {
        addErr('effectiveFrom', 'invalid_effective_from', 'Ngày hiệu lực phải theo định dạng YYYY-MM-DD hoặc DD/MM/YYYY');
      } else {
        effectiveFrom = effectiveParsed;
      }

      let termMonths: number | null = null;
      if (row.termMonths !== undefined && String(row.termMonths).trim() !== '') {
        const parsedMonths = Number(String(row.termMonths).trim());
        if (!Number.isInteger(parsedMonths) || parsedMonths < 1 || parsedMonths > 36) {
          addErr('termMonths', 'invalid_term_months', 'Thời hạn hợp đồng phải là số nguyên từ 1 đến 36 tháng');
        } else {
          termMonths = parsedMonths;
        }
      }

      const contractEndParsed = normalizeDateCell(row.contractEndOn);
      let contractEndOn: string | null = null;
      if (contractEndParsed === 'invalid') {
        addErr('contractEndOn', 'invalid_contract_end_on', 'Ngày hết hạn hợp đồng phải theo định dạng YYYY-MM-DD hoặc DD/MM/YYYY');
      } else {
        contractEndOn = contractEndParsed;
      }

      const region = normalizeRegionCell(row.region);
      if (region === 'invalid') {
        addErr('region', 'invalid_region', 'Vùng lương phải là I, II, III hoặc IV');
      }

      const payFunction = normalizePayFunctionCell(row.payFunction);
      if (payFunction === 'invalid') {
        addErr('payFunction', 'invalid_pay_function', 'Bộ phận hạch toán phải là admin, sales, production, overhead hoặc construction');
      }

      const payBasis = normalizePayBasisCell(row.payBasis);
      if (payBasis === 'invalid') {
        addErr('payBasis', 'invalid_pay_basis', 'Hình thức trả lương phải là monthly, hourly hoặc piece_rate');
      }

      const baseWage = normalizeMoneyCell(row.baseWage);
      if (baseWage === 'invalid') {
        addErr('baseWage', 'invalid_base_wage', 'Lương cơ bản phải là số tiền thập phân hợp lệ');
      }
      const hourlyRate = normalizeMoneyCell(row.hourlyRate);
      if (hourlyRate === 'invalid') {
        addErr('hourlyRate', 'invalid_hourly_rate', 'Đơn giá giờ phải là số tiền thập phân hợp lệ');
      }
      const pieceRate = normalizeMoneyCell(row.pieceRate);
      if (pieceRate === 'invalid') {
        addErr('pieceRate', 'invalid_piece_rate', 'Đơn giá sản phẩm phải là số tiền thập phân hợp lệ');
      }

      let scheduledHoursPerDay: string | null = null;
      const schedRaw = (row.scheduledHoursPerDay ?? '').trim();
      if (schedRaw) {
        if (!/^(?:0\.\d{1,2}|[1-9]\d?(?:\.\d{1,2})?)$/.test(schedRaw) || new Decimal(schedRaw).lte(0) || new Decimal(schedRaw).gt(24)) {
          addErr('scheduledHoursPerDay', 'invalid_scheduled_hours', 'Giờ chuẩn/ngày phải > 0 và <= 24');
        } else {
          scheduledHoursPerDay = schedRaw;
        }
      }

      const taxResident = normalizeBoolCell(row.taxResident, true);
      if (taxResident === 'invalid') {
        addErr('taxResident', 'invalid_boolean', 'Giá trị Cư trú thuế phải là Có/Không hoặc true/false');
      }

      if (payBasis === 'monthly' && (baseWage === null || baseWage === 'invalid')) {
        if (baseWage === null) {
          addErr('baseWage', 'base_wage_required', 'Lương cơ bản là bắt buộc khi trả lương theo tháng');
        }
      } else if (payBasis === 'hourly' && (hourlyRate === null || hourlyRate === 'invalid' || new Decimal(hourlyRate).lte(0))) {
        if (hourlyRate !== 'invalid') {
          addErr('hourlyRate', 'hourly_rate_required', 'Đơn giá giờ phải > 0 khi trả lương theo giờ');
        }
      } else if (payBasis === 'piece_rate' && (pieceRate === null || pieceRate === 'invalid' || new Decimal(pieceRate).lte(0))) {
        if (pieceRate !== 'invalid') {
          addErr('pieceRate', 'piece_rate_required', 'Đơn giá sản phẩm phải > 0 khi trả lương theo sản phẩm');
        }
      }

      if (
        rowErrors.length === 0 &&
        resolvedEntity &&
        contractType !== null &&
        contractType !== 'invalid' &&
        contractForm !== 'invalid' &&
        effectiveFrom !== null &&
        region !== 'invalid' &&
        payFunction !== 'invalid' &&
        payBasis !== 'invalid' &&
        baseWage !== 'invalid' &&
        hourlyRate !== 'invalid' &&
        pieceRate !== 'invalid' &&
        taxResident !== 'invalid' &&
        isForeign !== 'invalid' &&
        workPermitExempt !== 'invalid'
      ) {
        const employmentInput: HrBulkCommitRow['employment'] = {
          effectiveFrom,
          contractType,
          region,
          baseWage: baseWage ?? '0',
          payFunction: payFunction ?? resolvedDept?.pay_function ?? 'admin',
          payBasis,
          hourlyRate,
          pieceRate,
          scheduledHoursPerDay,
          taxResident,
          contractForm,
          termMonths,
          contractEndOn,
          fixedTermSequence: null,
          probationRoleTier: null,
          probationEndOn: null,
          probationWage: null,
        };

        try {
          prepareEmploymentTerms(employmentInput, resolvedDept?.pay_function ?? 'admin');
          commitRows.push({
            rowNumber,
            displayName,
            legalEntityId: resolvedEntity.id,
            ...(resolvedDept ? { departmentId: resolvedDept.id } : {}),
            ...(jobTitle ? { jobTitle } : {}),
            ...(linkUserId ? { linkUserId } : {}),
            ...(addressRaw ? { address: addressRaw } : {}),
            ...(identityNumber ? { identityNumber } : {}),
            ...(accountNumber ? { accountNumber } : {}),
            ...(bankCode ? { bankCode } : {}),
            ...(birthDate ? { birthDate } : {}),
            ...(taxCode ? { taxCode } : {}),
            ...(insuranceNumber ? { insuranceNumber } : {}),
            isForeign,
            workPermitExempt,
            ...(workPermitNumber ? { workPermitNumber } : {}),
            ...(workPermitExpiresOn ? { workPermitExpiresOn } : {}),
            employment: employmentInput,
          });
        } catch (err) {
          if (err instanceof DomainError && err.code === 'HR_CONTRACT_INVALID') {
            const findings = (err.details?.findings as Array<{ field?: string; code?: string; message?: string }> | undefined) ?? [];
            if (findings.length === 0) {
              addErr('contractType', 'invalid_contract', err.message);
            } else {
              for (const f of findings) {
                addErr(f.field ?? 'contractType', f.code ?? 'invalid_contract', f.message ?? err.message);
              }
            }
          } else {
            addErr('contractType', 'invalid_contract', err instanceof Error ? err.message : 'Thông tin hợp đồng không hợp lệ');
          }
        }
      }

      errors.push(...rowErrors);
      const rawLegalEntityName = resolvedEntity?.name ?? (entityInput || null);
      const rawDepartmentName = resolvedDept?.name ?? (deptInput || null);
      const rawJobTitle = jobTitle ?? (jobTitleRaw || null);
      const rawContractType =
        contractType && contractType !== 'invalid' ? contractType : ((row.contractType ?? '').trim() || null);
      const rawEffectiveFrom = effectiveFrom ?? ((row.effectiveFrom ?? '').trim() || null);
      const rawPayBasis = payBasis !== 'invalid' ? payBasis : ((row.payBasis ?? '').trim() || null);
      const rawDisplayWage =
        payBasis === 'hourly'
          ? (hourlyRate && hourlyRate !== 'invalid' ? hourlyRate : (row.hourlyRate ?? '').trim() || null)
          : payBasis === 'piece_rate'
            ? (pieceRate && pieceRate !== 'invalid' ? pieceRate : (row.pieceRate ?? '').trim() || null)
            : (baseWage && baseWage !== 'invalid' ? baseWage : (row.baseWage ?? '').trim() || null);
      const rawIdentityMasked = maskIdentityTail(identityNumber ?? (idRaw || undefined));
      const rawLinkedEmail = linkUserId && emailRaw ? emailRaw : null;

      previewRows.push({
        rowNumber,
        valid: rowErrors.length === 0,
        displayName: displayName.slice(0, 200),
        legalEntityName: rawLegalEntityName ? rawLegalEntityName.slice(0, 200) : null,
        departmentName: rawDepartmentName ? rawDepartmentName.slice(0, 200) : null,
        jobTitle: rawJobTitle ? rawJobTitle.slice(0, 160) : null,
        contractType: rawContractType ? rawContractType.slice(0, 30) : null,
        effectiveFrom: rawEffectiveFrom ? rawEffectiveFrom.slice(0, 20) : null,
        payBasis: rawPayBasis ? rawPayBasis.slice(0, 30) : null,
        baseWage: rawDisplayWage ? rawDisplayWage.slice(0, 40) : null,
        identityMasked: rawIdentityMasked ? rawIdentityMasked.slice(0, 40) : null,
        linkedMemberEmail: rawLinkedEmail ? rawLinkedEmail.slice(0, 254) : null,
        errors: rowErrors,
      });
    }

    return {
      totalRows: sourceRows.length,
      validCount: commitRows.length,
      errorCount: previewRows.filter((r) => !r.valid).length,
      errors,
      previewRows,
      commitRows,
    };
  },
});

export const employeeBulkCommit = defineCommand({
  name: 'hr.employee.bulk_import.commit',
  input: zHrBulkImportCommitInput,
  sealedInput: [
    'rows[].identityNumber',
    'rows[].accountNumber',
    'rows[].taxCode',
    'rows[].insuranceNumber',
    'rows[].workPermitNumber',
  ],
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_employee', EMPLOYEE_COLUMNS),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_employment', EMPLOYMENT_COLUMNS),
  ],
  handler: async (ctx, input): Promise<HrBulkImportCommitResult> => {
    const actorUserId = userOf(ctx.actor);
    const tenant = await ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select('localization_pack')
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst();
    const isGlobal = tenant?.localization_pack === 'global';
    const leScope = await callerLeScope(ctx);
    const entities = await ctx.trx
      .selectFrom('ludy_kernel.legal_entity')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .execute();
    const orgEntityIds = new Set(entities.map((e) => e.id));

    const seenIdentity = new Set<string>();
    const seenLinkUserIds = new Set<string>();
    const employeeIds: string[] = [];
    const employmentIds: string[] = [];
    let linkedMemberCount = 0;

    for (const row of input.rows) {
      if (!orgEntityIds.has(row.legalEntityId)) {
        throw new DomainError('HR_LEGAL_ENTITY_REQUIRED', 422, `Dòng ${row.rowNumber}: không tìm thấy pháp nhân`);
      }
      if (!isEntityInScope(leScope, row.legalEntityId)) {
        throw new DomainError('FORBIDDEN', 403, `Dòng ${row.rowNumber}: pháp nhân nằm ngoài phạm vi quản lý của bạn`);
      }

      if (!isGlobal) {
        requireKnownBank(row.bankCode);
        if (row.taxCode !== undefined && !isValidVietnamTaxCode(row.taxCode)) {
          throw new DomainError('VALIDATION', 422, `Dòng ${row.rowNumber}: mã số thuế cá nhân phải gồm 10 hoặc 12 chữ số`);
        }
      }
      const dept =
        row.departmentId === undefined ? null : await resolveDepartment(ctx, row.departmentId, row.legalEntityId);
      const prepared = prepareEmploymentTerms(row.employment, dept?.payFunction ?? 'admin');

      if (row.identityNumber !== undefined) {
        const key = row.identityNumber.trim().toUpperCase();
        if (seenIdentity.has(key)) {
          throw new DomainError('HR_BULK_DUPLICATE_IDENTITY', 409, `Dòng ${row.rowNumber}: trùng số định danh trong lô nhập`);
        }
        seenIdentity.add(key);
      }

      if (row.linkUserId !== undefined) {
        if (seenLinkUserIds.has(row.linkUserId)) {
          throw new DomainError('HR_MEMBER_ALREADY_LINKED', 409, `Dòng ${row.rowNumber}: trùng tài khoản thành viên liên kết`);
        }
        seenLinkUserIds.add(row.linkUserId);
        const member = await ctx.trx
          .selectFrom('ludy_kernel.tenant_member')
          .select('role')
          .where('org_id', '=', ctx.orgId)
          .where('user_id', '=', row.linkUserId)
          .executeTakeFirst();
        if (!member) {
          throw new DomainError('HR_MEMBER_NOT_FOUND', 404, `Dòng ${row.rowNumber}: không tìm thấy thành viên liên kết`);
        }
        if (member.role === 'viewer') {
          throw new DomainError('HR_MEMBER_ROLE_VIEWER', 422, `Dòng ${row.rowNumber}: tài khoản viewer không thể liên kết nhân viên`);
        }
        linkedMemberCount += 1;
      }

      const { rows: uuidRows } = await sql<{ id: string }>`SELECT ludy_kernel.uuid_v7() AS id`.execute(ctx.trx);
      const employeeId = uuidRows[0]?.id;
      if (!employeeId) throw new DomainError('INTERNAL', 500, 'Lỗi hệ thống');

      const subject = subjectOf(employeeId);
      const identity = row.identityNumber === undefined ? null : await ctx.seal(subject, IDENTITY_PLACE, row.identityNumber);
      const account = row.accountNumber === undefined ? null : await ctx.seal(subject, ACCOUNT_PLACE, row.accountNumber);
      const taxSealed = row.taxCode === undefined ? null : await ctx.seal(subject, TAX_CODE_PLACE, row.taxCode);
      const insuranceSealed =
        row.insuranceNumber === undefined ? null : await ctx.seal(subject, INSURANCE_PLACE, row.insuranceNumber);
      const workPermitSealed =
        row.workPermitNumber === undefined ? null : await ctx.seal(subject, WORK_PERMIT_PLACE, row.workPermitNumber);

      try {
        await ctx.trx
          .insertInto('ludy_hr.payroll_employee')
          .values({
            org_id: ctx.orgId,
            id: employeeId,
            legal_entity_id: row.legalEntityId,
            department_id: dept?.id ?? null,
            job_title: row.jobTitle ?? null,
            user_id: row.linkUserId ?? null,
            display_name: row.displayName,
            address: row.address ?? null,
            national_id_sealed: identity,
            bank_account_sealed: account,
            bank_code: row.bankCode ?? null,
            birth_date: row.birthDate ?? null,
            tax_code_sealed: taxSealed,
            insurance_number_sealed: insuranceSealed,
            is_foreign: row.isForeign,
            work_permit_exempt: row.workPermitExempt,
            work_permit_expires_on: row.workPermitExpiresOn ?? null,
            work_permit_number_sealed: workPermitSealed,
            created_by: actorUserId,
            created_at: ctx.now,
            updated_at: ctx.now,
          })
          .execute();
      } catch (error) {
        const pg = error as { code?: string; constraint?: string };
        if (pg.code === '23505' && pg.constraint === 'payroll_employee_org_user_uidx') {
          throw new DomainError(
            'HR_MEMBER_ALREADY_LINKED',
            409,
            `Dòng ${row.rowNumber}: tài khoản thành viên đã được liên kết với một nhân viên khác`,
          );
        }
        throw error;
      }

      const employment = await ctx.trx
        .insertInto('ludy_hr.payroll_employment')
        .values({
          org_id: ctx.orgId,
          legal_entity_id: row.legalEntityId,
          employee_id: employeeId,
          ...prepared,
          created_by: actorUserId,
          created_at: ctx.now,
        })
        .returning('id')
        .executeTakeFirstOrThrow();

      employeeIds.push(employeeId);
      employmentIds.push(employment.id);
    }

    ctx.audit({
      importedCount: employeeIds.length,
      linkedMemberCount,
      employeeIds,
      employmentIds,
    });

    return {
      importedCount: employeeIds.length,
      employeeIds,
      employmentIds,
      linkedMemberCount,
    };
  },
});

const EXPORT_COLUMN_HEADERS: Record<HrEmployeeExportColumn, string> = {
  displayName: 'Họ và tên',
  status: 'Trạng thái',
  legalEntityName: 'Pháp nhân',
  departmentName: 'Phòng ban',
  jobTitle: 'Chức danh',
  hireDate: 'Ngày hiệu lực',
  endedOn: 'Ngày nghỉ việc',
  contractType: 'Loại hợp đồng',
  payBasis: 'Hình thức trả lương',
  region: 'Vùng lương',
  baseWage: 'Lương cơ bản',
  hourlyRate: 'Đơn giá giờ',
  pieceRate: 'Đơn giá sản phẩm',
  identityNumber: 'Số CCCD/CMND',
  taxCode: 'Mã số thuế TNCN',
  insuranceNumber: 'Số sổ BHXH',
  bankCode: 'Mã ngân hàng',
  accountNumber: 'Số tài khoản',
  birthDate: 'Ngày sinh',
  address: 'Địa chỉ',
  memberEmail: 'Email thành viên',
};

const WAGE_COL_SET = new Set<HrEmployeeExportColumn>(HR_EMPLOYEE_WAGE_COLUMNS);
const SENSITIVE_ID_COL_SET = new Set<HrEmployeeExportColumn>(HR_EMPLOYEE_SENSITIVE_ID_COLUMNS);

export interface HrExportTruncationSlice<T> {
  rows: T[];
  exportedCount: number;
  limit: number;
  truncated: boolean;
}

// Queries fetch up to `limit + 1` rows (`5001`) so any row past `limit` (`5000`) triggers `truncated: true`
// while exporting at most `limit` rows and opening sealed PII only for the exported slice (#5450).
export function sliceExportRowsWithTruncation<T>(
  fetchedRows: readonly T[],
  limit: number = HR_BULK_EXPORT_MAX_ROWS,
): HrExportTruncationSlice<T> {
  const safeLimit = Math.max(1, Math.trunc(limit));
  const truncated = fetchedRows.length > safeLimit;
  const rows = truncated ? fetchedRows.slice(0, safeLimit) : [...fetchedRows];
  return {
    rows,
    exportedCount: rows.length,
    limit: safeLimit,
    truncated,
  };
}

export interface HrBulkExportTermCandidate {
  id?: string | null;
  effective_from: Date | string | null | undefined;
  contract_type: string;
  pay_basis: string;
  region: string;
  base_wage: string;
  hourly_rate: string | null;
  piece_rate: string | null;
}

export interface HrBulkPickedEmploymentTerm {
  effectiveFrom: string;
  contractType: string;
  payBasis: string;
  region: string;
  baseWage: string;
  hourlyRate: string | null;
  pieceRate: string | null;
}

function normalizeTermEffectiveDate(raw: Date | string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  if (raw instanceof Date) {
    if (Number.isNaN(raw.getTime())) return null;
    const candidate = iso(raw);
    return isCalendarDate(candidate) ? candidate : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const candidate = trimmed.slice(0, 10);
    return isCalendarDate(candidate) ? candidate : null;
  }
  return null;
}

// Selects the single employment term row exported for an employee as of `today` (YYYY-MM-DD) in a single O(n) pass (#5450):
// 1. When one or more terms have started on or before `today` (`effectiveFrom <= today`), picks the latest term in force
//    (greatest `effectiveFrom`, tie-breaking deterministically by greatest `id`).
// 2. When every term is future-dated (`effectiveFrom > today`), intentionally picks the soonest upcoming scheduled term
//    (smallest `effectiveFrom`, tie-breaking deterministically by smallest `id`) so pre-start hires with both an
//    onboarding contract and a later scheduled raise export their actual upcoming start date (`hireDate`) and initial contract.
// 3. Returns `null` safely when no valid dated term exists.
export function pickExportEmploymentTerm(
  terms: ReadonlyArray<HrBulkExportTermCandidate> | null | undefined,
  today: string,
): HrBulkPickedEmploymentTerm | null {
  if (!terms || terms.length === 0) return null;

  let latestInForce: { effectiveFrom: string; idKey: string; row: HrBulkExportTermCandidate } | null = null;
  let soonestUpcoming: { effectiveFrom: string; idKey: string; row: HrBulkExportTermCandidate } | null = null;

  for (const row of terms) {
    if (!row) continue;
    const effectiveFrom = normalizeTermEffectiveDate(row.effective_from);
    if (!effectiveFrom) continue;
    const idKey = row.id ?? '';

    if (effectiveFrom <= today) {
      if (
        latestInForce === null ||
        effectiveFrom > latestInForce.effectiveFrom ||
        (effectiveFrom === latestInForce.effectiveFrom && idKey > latestInForce.idKey)
      ) {
        latestInForce = { effectiveFrom, idKey, row };
      }
    } else if (
      soonestUpcoming === null ||
      effectiveFrom < soonestUpcoming.effectiveFrom ||
      (effectiveFrom === soonestUpcoming.effectiveFrom && idKey < soonestUpcoming.idKey)
    ) {
      soonestUpcoming = { effectiveFrom, idKey, row };
    }
  }

  const picked = latestInForce ?? soonestUpcoming;
  if (!picked) return null;

  return {
    effectiveFrom: picked.effectiveFrom,
    contractType: picked.row.contract_type,
    payBasis: picked.row.pay_basis,
    region: picked.row.region,
    baseWage: picked.row.base_wage,
    hourlyRate: picked.row.hourly_rate,
    pieceRate: picked.row.piece_rate,
  };
}

export const employeeBulkExport = defineQuery({
  name: 'hr.employee.bulk_export',
  input: zHrBulkExportInput,
  access: MANAGERS,
  sensitive: true,
  // Sensitive-read audit rows commit before the read-only query handler runs (`Runtime.auditSensitiveRead`), so
  // `auditDetail` records non-PII input facts (`TARGET_TYPE` names); post-read `truncated`, `limit`, and
  // `exportedCount` are returned in `HrBulkFileExportResult` (#5450).
  auditDetail: (input) => ({
    format: input.format,
    status: input.status ?? 'all',
    row_cap: 'cap_5000',
    includes_sensitive: input.columns.some((c) => WAGE_COL_SET.has(c) || SENSITIVE_ID_COL_SET.has(c))
      ? 'true'
      : 'false',
  }),
  handler: async (ctx, input): Promise<HrBulkFileExportResult> => {
    const uniqueColumns: HrEmployeeExportColumn[] = [];
    for (const col of input.columns) {
      if (!uniqueColumns.includes(col)) uniqueColumns.push(col);
    }

    const asksSensitive = uniqueColumns.some((c) => WAGE_COL_SET.has(c) || SENSITIVE_ID_COL_SET.has(c));
    if (asksSensitive && !(await hasPayrollRunPermission(ctx))) {
      throw new DomainError(
        'FORBIDDEN',
        403,
        'Bạn không có quyền xuất cột lương hoặc thông tin định danh nhạy cảm (cần quyền hr.payroll.run)',
      );
    }

    const leScope = await callerLeScope(ctx);
    if (input.legalEntityId !== undefined) {
      const entity = await ctx.trx
        .selectFrom('ludy_kernel.legal_entity')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.legalEntityId)
        .executeTakeFirst();
      if (!entity) {
        throw new DomainError('HR_LEGAL_ENTITY_REQUIRED', 404, 'Không tìm thấy pháp nhân đã chọn');
      }
      if (!isEntityInScope(leScope, entity.id)) {
        throw new DomainError('FORBIDDEN', 403, 'Pháp nhân nằm ngoài phạm vi quản lý của bạn');
      }
    }

    let q = ctx.trx
      .selectFrom('ludy_hr.payroll_employee as e')
      .leftJoin('ludy_hr.department as d', (join) => join.onRef('d.org_id', '=', 'e.org_id').onRef('d.id', '=', 'e.department_id'))
      .leftJoin('ludy_kernel.legal_entity as le', (join) =>
        join.onRef('le.org_id', '=', 'e.org_id').onRef('le.id', '=', 'e.legal_entity_id'),
      )
      .select([
        'e.id',
        'e.legal_entity_id',
        'le.name as legal_entity_name',
        'e.display_name',
        'd.name as department_name',
        'e.job_title',
        'e.user_id',
        'e.status',
        'e.ended_on',
        'e.erased_at',
        'e.address',
        'e.birth_date',
        'e.bank_code',
        'e.national_id_sealed',
        'e.bank_account_sealed',
        'e.tax_code_sealed',
        'e.insurance_number_sealed',
      ])
      .where('e.org_id', '=', ctx.orgId)
      .where('e.erased_at', 'is', null);

    if (input.legalEntityId !== undefined) q = q.where('e.legal_entity_id', '=', input.legalEntityId);
    if (input.status !== undefined) q = q.where('e.status', '=', input.status);

    const fetchedEmployees = await q
      .orderBy('e.display_name')
      .orderBy('e.id')
      .limit(HR_BULK_EXPORT_MAX_ROWS + 1)
      .execute();
    const {
      rows: employees,
      exportedCount,
      limit: exportLimit,
      truncated,
    } = sliceExportRowsWithTruncation(fetchedEmployees, HR_BULK_EXPORT_MAX_ROWS);

    const today = vietnamDay(new Date());
    const needsTerms = uniqueColumns.some((c) =>
      ['hireDate', 'contractType', 'payBasis', 'region', 'baseWage', 'hourlyRate', 'pieceRate'].includes(c),
    );
    const termByEmployee = new Map<string, HrBulkPickedEmploymentTerm>();

    if (needsTerms && employees.length > 0) {
      const terms = await ctx.trx
        .selectFrom('ludy_hr.payroll_employment')
        .select(['id', 'employee_id', 'effective_from', 'contract_type', 'pay_basis', 'region', 'base_wage', 'hourly_rate', 'piece_rate'])
        .where('org_id', '=', ctx.orgId)
        .where(
          'employee_id',
          'in',
          employees.map((e) => e.id),
        )
        .orderBy('effective_from', 'asc')
        .orderBy('id', 'asc')
        .execute();

      const grouped = new Map<string, typeof terms>();
      for (const t of terms) {
        const list = grouped.get(t.employee_id) ?? [];
        list.push(t);
        grouped.set(t.employee_id, list);
      }
      for (const [empId, list] of grouped.entries()) {
        const picked = pickExportEmploymentTerm(list, today);
        if (picked) {
          termByEmployee.set(empId, picked);
        }
      }
    }

    const needsMemberEmail = uniqueColumns.includes('memberEmail');
    const profiles =
      needsMemberEmail && employees.length > 0
        ? await memberProfiles(
            ctx.trx,
            employees.map((e) => e.user_id).filter((id): id is string => id !== null),
          )
        : new Map<string, { displayName: string | null; email: string }>();

    const wantId = uniqueColumns.includes('identityNumber');
    const wantAcc = uniqueColumns.includes('accountNumber');
    const wantTax = uniqueColumns.includes('taxCode');
    const wantIns = uniqueColumns.includes('insuranceNumber');

    const sealedItems: { sealed: string; place: string; ref: string }[] = [];
    const slotMap = new Map<string, number>();

    for (const e of employees) {
      const subject = subjectOf(e.id);
      if (wantId && e.national_id_sealed !== null) {
        slotMap.set(`${e.id}:id`, sealedItems.length);
        sealedItems.push({ sealed: e.national_id_sealed, place: IDENTITY_PLACE, ref: subject });
      }
      if (wantAcc && e.bank_account_sealed !== null) {
        slotMap.set(`${e.id}:acc`, sealedItems.length);
        sealedItems.push({ sealed: e.bank_account_sealed, place: ACCOUNT_PLACE, ref: subject });
      }
      if (wantTax && e.tax_code_sealed !== null) {
        slotMap.set(`${e.id}:tax`, sealedItems.length);
        sealedItems.push({ sealed: e.tax_code_sealed, place: TAX_CODE_PLACE, ref: subject });
      }
      if (wantIns && e.insurance_number_sealed !== null) {
        slotMap.set(`${e.id}:ins`, sealedItems.length);
        sealedItems.push({ sealed: e.insurance_number_sealed, place: INSURANCE_PLACE, ref: subject });
      }
    }

    const openedValues = sealedItems.length === 0 ? [] : await ctx.openMany(sealedItems);
    const openedOf = (empId: string, kind: 'id' | 'acc' | 'tax' | 'ins'): string => {
      const idx = slotMap.get(`${empId}:${kind}`);
      if (idx === undefined) return '';
      const val = openedValues[idx];
      return typeof val === 'string' ? val : '';
    };

    const rowValues: string[][] = employees.map((e) => {
      const term = termByEmployee.get(e.id);
      const email = e.user_id ? (profiles.get(e.user_id)?.email ?? '') : '';
      return uniqueColumns.map((col): string => {
        switch (col) {
          case 'displayName':
            return e.display_name;
          case 'status':
            return e.status;
          case 'legalEntityName':
            return e.legal_entity_name ?? '';
          case 'departmentName':
            return e.department_name ?? '';
          case 'jobTitle':
            return e.job_title ?? '';
          case 'hireDate':
            return term?.effectiveFrom ?? '';
          case 'endedOn':
            return e.ended_on ? iso(e.ended_on) : '';
          case 'contractType':
            return term?.contractType ?? '';
          case 'payBasis':
            return term?.payBasis ?? '';
          case 'region':
            return term?.region ?? '';
          case 'baseWage':
            return term?.baseWage ?? '';
          case 'hourlyRate':
            return term?.hourlyRate ?? '';
          case 'pieceRate':
            return term?.pieceRate ?? '';
          case 'identityNumber':
            return openedOf(e.id, 'id');
          case 'taxCode':
            return openedOf(e.id, 'tax');
          case 'insuranceNumber':
            return openedOf(e.id, 'ins');
          case 'bankCode':
            return e.bank_code ?? '';
          case 'accountNumber':
            return openedOf(e.id, 'acc');
          case 'birthDate':
            return e.birth_date ? iso(e.birth_date) : '';
          case 'address':
            return e.address ?? '';
          case 'memberEmail':
            return email;
        }
      });
    });

    const headers = uniqueColumns.map((col) => EXPORT_COLUMN_HEADERS[col]);
    const fileDate = today;

    if (input.format === 'csv') {
      const csv = buildCsvText(headers, rowValues);
      return {
        fileName: `ludy-nhan-vien-${fileDate}.csv`,
        mimeType: 'text/csv; charset=utf-8',
        contentBase64: Buffer.from(csv, 'utf8').toString('base64'),
        rowCount: exportedCount,
        exportedCount,
        limit: exportLimit,
        truncated,
        columns: [...uniqueColumns],
        redactedSensitiveColumns: [],
      };
    }

    const buf = await workbookToBuffer((wb) => {
      const sheet = wb.addWorksheet('NhanVien');
      sheet.columns = headers.map((h) => ({ width: Math.max(16, h.length + 4) }));
      writeTextRow(sheet, headers, { bold: true });
      for (const values of rowValues) {
        const cellValues = values.map((val, idx) => {
          const col = uniqueColumns[idx]!;
          if (WAGE_COL_SET.has(col) && val !== '' && zHrWage.safeParse(val).success) {
            return amountCell(val);
          }
          return { kind: 'text' as const, value: neutralizeSpreadsheetCell(val) };
        });
        const row = sheet.addRow(cellValues.map((c) => c.value));
        row.eachCell((cell, colNumber) => {
          const item = cellValues[colNumber - 1];
          if (item && item.kind === 'number') {
            cell.numFmt = item.numFmt;
          } else {
            cell.numFmt = '@';
          }
        });
        row.commit();
      }
      sheet.commit();
    });

    return {
      fileName: `ludy-nhan-vien-${fileDate}.xlsx`,
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      contentBase64: buf.toString('base64'),
      rowCount: exportedCount,
      exportedCount,
      limit: exportLimit,
      truncated,
      columns: [...uniqueColumns],
      redactedSensitiveColumns: [],
    };
  },
});

export const selfOnboardingOcrAuthorize = defineQuery({
  name: 'hr.self.onboarding.ocr_authorize',
  input: zHrOcrAuthorizeAsk,
  access: STAFF_ROLES,
  handler: async (ctx): Promise<{ employeeId: string }> => {
    const emp = await resolveSelfEmployee(ctx.trx, ctx.orgId, userOf(ctx.actor));
    if (!emp) throw selfNotLinked();
    return { employeeId: emp.id };
  },
});

export const selfOnboardingOcrAudit = defineCommand({
  name: 'hr.self.onboarding.ocr_audit',
  input: zHrOcrAuditInput,
  risk: 'R0',
  sideEffect: 'none',
  access: STAFF_ROLES,
  writes: [],
  handler: async (ctx, input): Promise<{ ok: true }> => {
    const emp = await resolveSelfEmployee(ctx.trx, ctx.orgId, userOf(ctx.actor));
    if (!emp) throw selfNotLinked();
    ctx.audit({
      docKind: input.docKind,
      ocrFormat: input.format,
      detectedFieldCount: input.detectedFieldCount,
      autoSaved: false,
    });
    return { ok: true };
  },
});

export const employeeOcrAuthorize = defineQuery({
  name: 'hr.payroll.employee.ocr_authorize',
  input: zHrOcrAuthorizeAsk,
  access: MANAGERS,
  handler: async (ctx): Promise<{ ok: true }> => {
    if (!(await hasPayrollRunPermission(ctx))) {
      throw new DomainError('FORBIDDEN', 403, 'Bạn không có quyền sử dụng tính năng đọc hồ sơ nhân viên');
    }
    return { ok: true };
  },
});

export const employeeOcrAudit = defineCommand({
  name: 'hr.payroll.employee.ocr_audit',
  input: zHrOcrAuditInput,
  risk: 'R0',
  sideEffect: 'none',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  writes: [],
  handler: async (ctx, input): Promise<{ ok: true }> => {
    ctx.audit({
      docKind: input.docKind,
      ocrFormat: input.format,
      detectedFieldCount: input.detectedFieldCount,
      autoSaved: false,
    });
    return { ok: true };
  },
});

export const hrEmployeeBulkCommands = [
  employeeBulkCommit,
  selfOnboardingOcrAudit,
  employeeOcrAudit,
];

export const hrEmployeeBulkQueries = [
  employeeBulkTemplate,
  employeeBulkPreview,
  employeeBulkExport,
  selfOnboardingOcrAuthorize,
  employeeOcrAuthorize,
];
