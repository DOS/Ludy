// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 13B (#6741, S13-2): Monthly BHXH C12 Excel/CSV reconciliation against Ludy payroll.
// Security parity with Stage 12D (`attendance-import.ts`):
// - Client parses .xlsx in browser via `readFirstSheet(..., { refuseMacros: true, refuseFormulas: true })`.
// - Server parses .csv with formula rejection/neutralization (`neutralizeSpreadsheetCell`) & strict row/byte caps.
// - Never unseals `insurance_number_sealed` unless caller explicitly opts in (`matchByInsuranceNumber: true`) with `hasFreshMfa`.
// - All money arithmetic uses `decimal.js` (`money()` from `@ludy/l10n-vn`), never JS numbers.
// - Never mutates `payroll_run` / `payroll_line` or posts accounting vouchers.
// - Omits money amounts, BHXH numbers, and filenames from `ctx.audit` (counts + periodMonth + fileSha256 only).
import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import { memberProfiles } from '@ludy/kernel';
import {
  HR_C12_IMPORT_MAX_ROWS,
  tableWrite,
  zHrC12AiAudit,
  zHrC12AiSourceAsk,
  zHrC12ListAsk,
  zHrC12PreviewInput,
  zHrC12Ref,
  zHrC12SaveInput,
  type HrC12AiAudit,
  type HrC12AiSourceAsk,
  type HrC12Counts,
  type HrC12DiscrepancyRow,
  type HrC12DiscrepancyStatus,
  type HrC12ListAsk,
  type HrC12ListResult,
  type HrC12MatchedBy,
  type HrC12PreviewInput,
  type HrC12PreviewResult,
  type HrC12ReconcileStatus,
  type HrC12ReconcileView,
  type HrC12Ref,
  type HrC12SaveInput,
  type HrC12SaveResult,
  type HrC12Totals,
} from '@ludy/kernel-contract';
import { Decimal, money, type DecimalValue } from '@ludy/l10n-vn';
import {
  DomainError,
  defineCommand,
  defineQuery,
  hasFreshMfa,
  type QueryContext,
} from '@ludy/kernel-runtime';
import { neutralizeSpreadsheetCell } from './employee-bulk-io.ts';
import { INSURANCE_PLACE, MANAGERS, resolveEntity, subjectOf, userOf } from './employees.ts';
import { hrManifest } from './manifest.ts';

type C12SemanticColumn =
  | 'employeeCode'
  | 'insuranceNumber'
  | 'displayName'
  | 'wageBase'
  | 'employeeContrib'
  | 'employerContrib';

interface ParsedC12Candidate {
  rowNumber: number;
  rawCode: string | null;
  rawInsuranceNumber: string | null;
  rawName: string | null;
  c12Wage: DecimalValue;
  c12EmployeeContrib: DecimalValue;
  c12EmployerContrib: DecimalValue;
}

interface StoredDiscrepancy {
  rowNumber: number | null;
  alias: string;
  employeeId: string | null;
  status: HrC12DiscrepancyStatus;
  matchedBy: HrC12MatchedBy;
  c12Wage: string;
  ludyWage: string;
  wageDiff: string;
  c12EmployeeContrib: string;
  ludyEmployeeContrib: string;
  employeeContribDiff: string;
  c12EmployerContrib: string;
  ludyEmployerContrib: string;
  employerContribDiff: string;
  note: string | null;
}

export interface HrC12AiSource {
  reconcileId: string | null;
  legalEntityId: string;
  periodMonth: string | null;
  payrollRunStatus: string | null;
  counts: HrC12Counts | null;
  totals: HrC12Totals | null;
  rows: Array<{
    alias: string;
    status: HrC12DiscrepancyStatus;
    wageDiff: string;
    employeeContribDiff: string;
    employerContribDiff: string;
  }>;
  forbiddenNames: string[];
  aiStopped: boolean;
  aiBudgetSpent: boolean;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FORMULA_PREFIX_RE = /^[\t\r ]*[=@+-]/;
const SUMMARY_ROW_RE = /^(?:tong cong|tong|cong|total|grand total)$/i;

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

function normalizeInsuranceNumber(input: string): string {
  return input.trim().replace(/[\s.-]+/g, '').toUpperCase();
}

function sha256Hex(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex');
}

function fixed2(val: DecimalValue): string {
  return val.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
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

function mapHeaderToSemanticColumn(rawHeader: string): C12SemanticColumn | null {
  const f = foldHeader(rawHeader);
  if (!f) return null;
  if (
    f === 'ma nv' ||
    f === 'ma nhan vien' ||
    f === 'employee code' ||
    f === 'emp code' ||
    f === 'employee id' ||
    f === 'ma so nv'
  ) {
    return 'employeeCode';
  }
  if (
    f === 'ma so bhxh' ||
    f === 'so so bhxh' ||
    f === 'ma bhxh' ||
    f === 'so bhxh' ||
    f === 'insurance number' ||
    f === 'social insurance no' ||
    f === 'bhxh no' ||
    f === 'ma so bh'
  ) {
    return 'insuranceNumber';
  }
  if (
    f === 'ho va ten' ||
    f === 'ho ten' ||
    f === 'ten nhan vien' ||
    f === 'ten nld' ||
    f === 'full name' ||
    f === 'employee name' ||
    f === 'display name' ||
    f === 'name'
  ) {
    return 'displayName';
  }
  if (
    f === 'tien luong dong bhxh' ||
    f === 'luong dong bhxh' ||
    f === 'muc luong dong' ||
    f === 'muc dong bhxh' ||
    f === 'quy luong dong' ||
    f === 'muc dong' ||
    f === 'luong bhxh' ||
    f === 'tien luong dong' ||
    f === 'bhxh wage' ||
    f === 'contribution base' ||
    f === 'wage base' ||
    f === 'insurance wage' ||
    f === 'muc luong'
  ) {
    return 'wageBase';
  }
  if (
    f === 'nld dong' ||
    f === 'nguoi lao dong dong' ||
    f === 'phan nld' ||
    f === 'bhxh nld' ||
    f === 'nld' ||
    f === 'employee contrib' ||
    f === 'employee contribution' ||
    f === 'employee insurance'
  ) {
    return 'employeeContrib';
  }
  if (
    f === 'don vi dong' ||
    f === 'nsdld dong' ||
    f === 'nguoi su dung lao dong dong' ||
    f === 'phan don vi' ||
    f === 'cong ty dong' ||
    f === 'dn dong' ||
    f === 'doanh nghiep dong' ||
    f === 'employer contrib' ||
    f === 'employer contribution' ||
    f === 'employer insurance'
  ) {
    return 'employerContrib';
  }
  return null;
}

function countMatchedSemanticHeaders(cells: readonly string[]): number {
  const seen = new Set<C12SemanticColumn>();
  for (const cell of cells) {
    const col = mapHeaderToSemanticColumn(cell);
    if (col) seen.add(col);
  }
  return seen.size;
}

export function parseC12Csv(csvText: string): {
  headers: string[];
  rows: Array<{ rowNumber: number; cells: string[] }>;
} {
  const input = csvText.charCodeAt(0) === 0xfeff ? csvText.slice(1) : csvText;
  const nonEmptyLinesPreview = input.split(/\r?\n/).filter((l) => l.trim().length > 0).slice(0, 15);
  const sampleForDelimiter = nonEmptyLinesPreview[0] ?? '';
  const delimiter = detectCsvDelimiter(sampleForDelimiter);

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
      inQuotes = true;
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
      field = '';
      if (rowCells.some((c) => c.length > 0)) {
        parsedLines.push({ rowNumber: rowStartLine, cells: rowCells });
        if (parsedLines.length > HR_C12_IMPORT_MAX_ROWS + 20) {
          throw new DomainError(
            'HR_C12_TOO_MANY_ROWS',
            422,
            `Tệp C12 vượt quá giới hạn tối đa ${HR_C12_IMPORT_MAX_ROWS} dòng dữ liệu`,
          );
        }
      }
      rowCells = [];
      lineNo += 1;
      rowStartLine = lineNo;
      continue;
    }
    field += ch;
  }

  if (inQuotes) {
    throw new DomainError('HR_C12_CSV_MALFORMED', 422, 'Tệp CSV C12 có dấu ngoặc kép chưa đóng');
  }
  rowCells.push(field.trim());
  if (rowCells.some((c) => c.length > 0)) {
    parsedLines.push({ rowNumber: rowStartLine, cells: rowCells });
  }

  if (parsedLines.length < 2) {
    throw new DomainError('HR_C12_EMPTY', 422, 'Tệp C12 cần ít nhất 1 dòng tiêu đề và 1 dòng dữ liệu');
  }

  // C12 exports from BHXH portals sometimes include 1-10 title lines above the table header.
  let headerIdx = 0;
  for (let i = 0; i < Math.min(parsedLines.length, 15); i += 1) {
    if (countMatchedSemanticHeaders(parsedLines[i]!.cells) >= 2) {
      headerIdx = i;
      break;
    }
  }

  const headers = parsedLines[headerIdx]!.cells;
  const rows = parsedLines.slice(headerIdx + 1);
  if (rows.length > HR_C12_IMPORT_MAX_ROWS) {
    throw new DomainError(
      'HR_C12_TOO_MANY_ROWS',
      422,
      `Tệp C12 vượt quá giới hạn tối đa ${HR_C12_IMPORT_MAX_ROWS} dòng dữ liệu`,
    );
  }
  return { headers, rows };
}

function parseC12MoneyCell(raw: string | undefined, rowNumber: number, label: string): DecimalValue {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return money(0);
  if (FORMULA_PREFIX_RE.test(trimmed)) {
    throw new DomainError(
      'HR_C12_FORMULA_FORBIDDEN',
      422,
      `Dòng ${rowNumber}: cột ${label} không được chứa công thức bảng tính`,
    );
  }
  const withoutUnit = trimmed.replace(/\s*(?:vnđ|vnd|đ)\s*$/iu, '').replace(/\s+/g, '');
  let compact = withoutUnit;
  if (/^\d{1,3}(,\d{3})+(\.\d{1,2})?$/.test(withoutUnit)) {
    compact = withoutUnit.replaceAll(',', '');
  } else if (/^\d{1,3}(\.\d{3})+(,\d{1,2})?$/.test(withoutUnit)) {
    compact = withoutUnit.replaceAll('.', '').replace(',', '.');
  } else if (/^\d+(,\d{1,2})$/.test(withoutUnit)) {
    compact = withoutUnit.replace(',', '.');
  }
  if (!/^\d{1,16}(\.\d{1,2})?$/.test(compact)) {
    throw new DomainError(
      'HR_C12_INVALID_MONEY',
      422,
      `Dòng ${rowNumber}: giá trị tiền không hợp lệ tại cột ${label}`,
    );
  }
  try {
    const val = money(compact);
    if (val.isNegative()) {
      throw new DomainError(
        'HR_C12_INVALID_MONEY',
        422,
        `Dòng ${rowNumber}: giá trị tiền tại cột ${label} không được âm`,
      );
    }
    return val;
  } catch (err) {
    if (err instanceof DomainError) throw err;
    throw new DomainError(
      'HR_C12_INVALID_MONEY',
      422,
      `Dòng ${rowNumber}: giá trị tiền không hợp lệ tại cột ${label}`,
    );
  }
}

function normalizeC12Table(
  headers: readonly string[],
  rows: ReadonlyArray<{ rowNumber: number; cells: readonly string[] }>,
): {
  candidates: ParsedC12Candidate[];
  hasWageCol: boolean;
  hasEmployeeContribCol: boolean;
  hasEmployerContribCol: boolean;
} {
  const colIndex = new Map<C12SemanticColumn, number>();
  headers.forEach((h, idx) => {
    const mapped = mapHeaderToSemanticColumn(h);
    if (mapped && !colIndex.has(mapped)) {
      colIndex.set(mapped, idx);
    }
  });

  const hasIdentityCol =
    colIndex.has('employeeCode') || colIndex.has('insuranceNumber') || colIndex.has('displayName');
  const hasWageCol = colIndex.has('wageBase');
  const hasEmployeeContribCol = colIndex.has('employeeContrib');
  const hasEmployerContribCol = colIndex.has('employerContrib');

  if (!hasIdentityCol || (!hasWageCol && !hasEmployeeContribCol && !hasEmployerContribCol)) {
    throw new DomainError(
      'HR_C12_MISSING_COLUMNS',
      422,
      'Tệp C12 cần có cột định danh (Họ và tên / Mã NV / Mã số BHXH) và ít nhất một cột mức đóng hoặc tiền đóng BHXH',
    );
  }

  const candidates: ParsedC12Candidate[] = [];
  for (const row of rows) {
    for (const cell of row.cells) {
      if (cell && /^[=@]/.test(cell.trim())) {
        throw new DomainError(
          'HR_C12_FORMULA_FORBIDDEN',
          422,
          `Dòng ${row.rowNumber}: tệp C12 không được chứa công thức bảng tính`,
        );
      }
    }
    const get = (col: C12SemanticColumn): string => {
      const idx = colIndex.get(col);
      return idx === undefined ? '' : (row.cells[idx] ?? '').trim();
    };
    const rawCode = get('employeeCode') || null;
    const rawInsuranceNumber = get('insuranceNumber') || null;
    const rawName = get('displayName') || null;

    if (!rawCode && !rawInsuranceNumber && !rawName) {
      continue;
    }
    if (rawName && SUMMARY_ROW_RE.test(foldHeader(rawName)) && !rawCode && !rawInsuranceNumber) {
      continue;
    }

    const c12Wage = hasWageCol ? parseC12MoneyCell(get('wageBase'), row.rowNumber, 'Mức đóng BHXH') : money(0);
    const c12EmployeeContrib = hasEmployeeContribCol
      ? parseC12MoneyCell(get('employeeContrib'), row.rowNumber, 'NLĐ đóng')
      : money(0);
    const c12EmployerContrib = hasEmployerContribCol
      ? parseC12MoneyCell(get('employerContrib'), row.rowNumber, 'Đơn vị đóng')
      : money(0);

    candidates.push({
      rowNumber: row.rowNumber,
      rawCode,
      rawInsuranceNumber,
      rawName,
      c12Wage,
      c12EmployeeContrib,
      c12EmployerContrib,
    });
  }

  if (candidates.length === 0) {
    throw new DomainError('HR_C12_EMPTY', 422, 'Không có dòng dữ liệu nhân sự hợp lệ nào trong tệp C12');
  }

  return { candidates, hasWageCol, hasEmployeeContribCol, hasEmployerContribCol };
}

function readLudyInsuranceInfo(rawBreakdown: unknown): {
  wage: DecimalValue;
  suspended: string | null;
} {
  if (!rawBreakdown) return { wage: money(0), suspended: null };
  const parsed =
    typeof rawBreakdown === 'string'
      ? (JSON.parse(rawBreakdown) as {
          insurance?: { suspended?: string | null; funds?: Array<{ fund?: string; wage?: string }> };
        })
      : (rawBreakdown as {
          insurance?: { suspended?: string | null; funds?: Array<{ fund?: string; wage?: string }> };
        });
  const ins = parsed.insurance;
  if (!ins) return { wage: money(0), suspended: null };
  if (ins.suspended !== null && ins.suspended !== undefined) {
    return { wage: money(0), suspended: String(ins.suspended) };
  }
  const funds = ins.funds ?? [];
  const retirement = funds.find((f) => f.fund === 'retirement_death');
  if (retirement?.wage !== undefined) return { wage: money(retirement.wage), suspended: null };
  for (const f of funds) {
    if (f.wage !== undefined && money(f.wage).gt(0)) {
      return { wage: money(f.wage), suspended: null };
    }
  }
  return { wage: money(0), suspended: null };
}

async function assertC12Admin(ctx: QueryContext): Promise<string> {
  const uid = userOf(ctx.actor);
  const member = await ctx.trx
    .selectFrom('ludy_kernel.tenant_member')
    .select(['role'])
    .where('org_id', '=', ctx.orgId)
    .where('user_id', '=', uid)
    .executeTakeFirst();
  if (!member || (member.role !== 'owner' && member.role !== 'admin')) {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ chủ doanh nghiệp hoặc quản trị viên nhân sự mới được đối chiếu thông báo BHXH C12',
    );
  }
  return uid;
}

function buildDeterministicSummaryText(args: {
  periodMonth: string;
  payrollRunStatus: string | null;
  counts: HrC12Counts;
  totals: HrC12Totals;
}): string {
  const base = `Kỳ ${args.periodMonth}: ${args.counts.totalC12Rows} dòng C12 (${args.counts.matchedCount} khớp, ${args.counts.baseMismatchCount} lệch mức/số đóng, ${args.counts.missingOnLudyCount} có trên C12 chưa có trên Ludy, ${args.counts.missingOnC12Count} có trên Ludy thiếu trên C12).`;
  if (!args.payrollRunStatus) {
    return `${base} Chưa có bảng lương tháng ${args.periodMonth} trên Ludy để đối chiếu tự động.`;
  }
  return `${base} Tổng lương đóng C12: ${args.totals.c12TotalWage} đ so với Ludy: ${args.totals.ludyTotalWage} đ (chênh lệch ${args.totals.wageDiff} đ).`;
}

async function computeC12Reconciliation(
  ctx: QueryContext,
  parsed: HrC12PreviewInput,
  legalEntityId: string,
): Promise<{
  payrollRunId: string | null;
  payrollRunStatus: string | null;
  sourceFilename: string;
  fileSha256: string;
  counts: HrC12Counts;
  totals: HrC12Totals;
  storedDiscrepancies: StoredDiscrepancy[];
  viewDiscrepancies: HrC12DiscrepancyRow[];
  deterministicSummary: string;
  usedInsuranceNumberMatch: boolean;
}> {
  if (parsed.matchByInsuranceNumber && (ctx.actor.type !== 'user' || !hasFreshMfa(ctx.actor))) {
    throw new DomainError(
      'STEP_UP_REQUIRED',
      403,
      'Cần xác thực hai lớp (MFA) trong 5 phút gần nhất để đối chiếu bằng số sổ BHXH',
    );
  }

  const table =
    parsed.fileType === 'csv'
      ? parseC12Csv(parsed.csvText!)
      : {
          headers: parsed.headers!,
          rows: parsed.rows!.map((r) => ({ rowNumber: r.rowNumber, cells: r.cells })),
        };

  const { candidates, hasWageCol, hasEmployeeContribCol, hasEmployerContribCol } = normalizeC12Table(
    table.headers,
    table.rows,
  );

  // Always compute SHA-256 on the server from actual uploaded content (never trust a client-supplied digest).
  const fileSha256 =
    parsed.fileType === 'csv'
      ? sha256Hex(Buffer.from(parsed.csvText!, 'utf8'))
      : sha256Hex(Buffer.from(JSON.stringify({ headers: table.headers, rows: table.rows }), 'utf8'));

  const [employees, payrollRun] = await Promise.all([
    parsed.matchByInsuranceNumber
      ? ctx.trx
          .selectFrom('ludy_hr.payroll_employee')
          .select(['id', 'display_name', 'user_id', 'erased_at', 'insurance_number_sealed'])
          .where('org_id', '=', ctx.orgId)
          .where('legal_entity_id', '=', legalEntityId)
          .where('erased_at', 'is', null)
          .execute()
      : ctx.trx
          .selectFrom('ludy_hr.payroll_employee')
          .select(['id', 'display_name', 'user_id', 'erased_at'])
          .where('org_id', '=', ctx.orgId)
          .where('legal_entity_id', '=', legalEntityId)
          .where('erased_at', 'is', null)
          .execute(),
    ctx.trx
      .selectFrom('ludy_hr.payroll_run')
      .select(['id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('month', '=', parsed.periodMonth)
      .executeTakeFirst(),
  ]);

  const linkedUserIds = employees.map((e) => e.user_id).filter((id): id is string => id !== null);
  const [profiles, payrollLines] = await Promise.all([
    memberProfiles(ctx.trx, linkedUserIds),
    payrollRun
      ? ctx.trx
          .selectFrom('ludy_hr.payroll_line')
          .select(['employee_id', 'kind', 'employee_insurance', 'employer_insurance', 'breakdown'])
          .where('org_id', '=', ctx.orgId)
          .where('run_id', '=', payrollRun.id)
          .where('status', '=', 'calculated')
          .orderBy('created_at', 'asc')
          .orderBy('id', 'asc')
          .execute()
      : Promise.resolve([]),
  ]);

  const empById = new Map<string, (typeof employees)[number]>();
  const empByEmail = new Map<string, (typeof employees)[number]>();
  const empByName = new Map<string, Array<(typeof employees)[number]>>();
  const empNameById = new Map<string, string>();

  for (const emp of employees) {
    empById.set(emp.id.toLowerCase(), emp);
    empNameById.set(emp.id, emp.display_name);
    if (emp.user_id) {
      const email = profiles.get(emp.user_id)?.email;
      if (email) empByEmail.set(email.trim().toLowerCase(), emp);
    }
    const norm = normalizeName(emp.display_name);
    if (norm) {
      const list = empByName.get(norm) ?? [];
      list.push(emp);
      empByName.set(norm, list);
    }
  }

  const empByInsuranceNo = new Map<string, (typeof employees)[number]>();
  if (parsed.matchByInsuranceNumber) {
    const sealedItems: Array<{ sealed: string; place: string; ref: string }> = [];
    const slots: Array<(typeof employees)[number]> = [];
    for (const emp of employees) {
      const sealed = (emp as { insurance_number_sealed?: string | null }).insurance_number_sealed ?? null;
      if (sealed) {
        sealedItems.push({ sealed, place: INSURANCE_PLACE, ref: subjectOf(emp.id) });
        slots.push(emp);
      }
    }
    if (sealedItems.length > 0) {
      const opened = await ctx.openMany(sealedItems);
      opened.forEach((val, idx) => {
        if (typeof val === 'string' && val.trim().length > 0) {
          const normIns = normalizeInsuranceNumber(val);
          if (normIns && !empByInsuranceNo.has(normIns)) {
            empByInsuranceNo.set(normIns, slots[idx]!);
          }
        }
      });
    }
  }

  // Aggregate Ludy payroll_line figures per employee using decimal.js only.
  // Use the primary 'pay' line's insured wage base (matching firstPayByEmployee in declarations.ts)
  // rather than taking max across multiple pay/adjustment lines, while summing contributions across lines.
  const ludyByEmployee = new Map<
    string,
    {
      wage: DecimalValue;
      employeeContrib: DecimalValue;
      employerContrib: DecimalValue;
      hasPayLine: boolean;
      suspendedReason: string | null;
    }
  >();
  for (const line of payrollLines) {
    const existing = ludyByEmployee.get(line.employee_id) ?? {
      wage: money(0),
      employeeContrib: money(0),
      employerContrib: money(0),
      hasPayLine: false,
      suspendedReason: null,
    };
    if (line.kind === 'pay') {
      const info = readLudyInsuranceInfo(line.breakdown);
      if (!existing.hasPayLine) {
        existing.wage = info.wage;
        existing.suspendedReason = info.suspended;
        existing.hasPayLine = true;
      } else if (existing.wage.isZero() && existing.suspendedReason === null && info.suspended === null && info.wage.gt(0)) {
        existing.wage = info.wage;
      }
    }
    if (line.employee_insurance !== null) {
      existing.employeeContrib = existing.employeeContrib.plus(money(line.employee_insurance));
    }
    if (line.employer_insurance !== null) {
      existing.employerContrib = existing.employerContrib.plus(money(line.employer_insurance));
    }
    ludyByEmployee.set(line.employee_id, existing);
  }

  let ludyTotalWage = money(0);
  let ludyTotalEmployeeContrib = money(0);
  let ludyTotalEmployerContrib = money(0);
  for (const fig of ludyByEmployee.values()) {
    ludyTotalWage = ludyTotalWage.plus(fig.wage);
    ludyTotalEmployeeContrib = ludyTotalEmployeeContrib.plus(fig.employeeContrib);
    ludyTotalEmployerContrib = ludyTotalEmployerContrib.plus(fig.employerContrib);
  }

  let c12TotalWage = money(0);
  let c12TotalEmployeeContrib = money(0);
  let c12TotalEmployerContrib = money(0);

  let matchedCount = 0;
  let baseMismatchCount = 0;
  let missingOnLudyCount = 0;
  let missingOnC12Count = 0;

  const matchedLudyIds = new Set<string>();
  const storedDiscrepancies: StoredDiscrepancy[] = [];
  const viewDiscrepancies: HrC12DiscrepancyRow[] = [];
  let aliasSeq = 0;

  for (const cand of candidates) {
    aliasSeq += 1;
    const alias = `E${aliasSeq}`;

    let matchedEmp: (typeof employees)[number] | undefined;
    let matchedBy: HrC12MatchedBy = 'unmatched';
    let note: string | null = null;

    if (cand.rawCode) {
      const codeLower = cand.rawCode.trim().toLowerCase();
      if (UUID_RE.test(codeLower)) {
        matchedEmp = empById.get(codeLower);
      } else {
        matchedEmp = empByEmail.get(codeLower);
      }
      if (matchedEmp) matchedBy = 'employee_code';
    }
    if (!matchedEmp && parsed.matchByInsuranceNumber && cand.rawInsuranceNumber) {
      const byIns = empByInsuranceNo.get(normalizeInsuranceNumber(cand.rawInsuranceNumber));
      if (byIns) {
        matchedEmp = byIns;
        matchedBy = 'insurance_number';
      }
    }
    if (!matchedEmp && cand.rawName) {
      const byName = empByName.get(normalizeName(cand.rawName));
      if (byName && byName.length === 1) {
        matchedEmp = byName[0];
        matchedBy = 'name';
      } else if (byName && byName.length > 1) {
        note = 'Trùng họ tên trong pháp nhân, cần mã nhân viên hoặc đối chiếu số BHXH';
      }
    }

    let status: HrC12DiscrepancyStatus;
    let ludyWage = money(0);
    let ludyEmployeeContrib = money(0);
    let ludyEmployerContrib = money(0);
    let wageDiff = money(0);
    let employeeContribDiff = money(0);
    let employerContribDiff = money(0);

    if (matchedEmp && matchedLudyIds.has(matchedEmp.id)) {
      // Duplicate row for the same employee in C12: surface as duplicate warning without double-counting into C12 totals.
      status = 'base_mismatch';
      baseMismatchCount += 1;
      note = 'Nhân viên xuất hiện nhiều lần trong tệp C12 (dòng trùng lặp không được cộng vào tổng C12)';
    } else {
      c12TotalWage = c12TotalWage.plus(cand.c12Wage);
      c12TotalEmployeeContrib = c12TotalEmployeeContrib.plus(cand.c12EmployeeContrib);
      c12TotalEmployerContrib = c12TotalEmployerContrib.plus(cand.c12EmployerContrib);

      if (!matchedEmp) {
        status = 'missing_on_ludy';
        missingOnLudyCount += 1;
        if (!note) note = 'Chưa khớp nhân viên trên hệ thống Ludy';
      } else {
        matchedLudyIds.add(matchedEmp.id);
        const ludyFig = ludyByEmployee.get(matchedEmp.id);
        if (!ludyFig) {
          status = 'missing_on_ludy';
          missingOnLudyCount += 1;
          note = payrollRun
            ? 'Nhân viên chưa có dòng tính bảo hiểm trong kỳ lương Ludy'
            : 'Chưa có kỳ lương trên Ludy cho tháng này';
        } else {
          ludyWage = ludyFig.wage;
          ludyEmployeeContrib = ludyFig.employeeContrib;
          ludyEmployerContrib = ludyFig.employerContrib;

          const empContribOk = !hasEmployeeContribCol || cand.c12EmployeeContrib.eq(ludyEmployeeContrib);
          const erContribOk = !hasEmployerContribCol || cand.c12EmployerContrib.eq(ludyEmployerContrib);

          if (ludyFig.suspendedReason !== null) {
            if (
              ludyFig.suspendedReason !== 'not_insured' &&
              empContribOk &&
              erContribOk &&
              (hasEmployeeContribCol || hasEmployerContribCol || !hasWageCol || cand.c12Wage.isZero())
            ) {
              status = 'matched';
              matchedCount += 1;
              note = 'Tạm dừng đóng BHXH trên Ludy (nghỉ không lương/ốm đau/thai sản), số đóng bằng 0 khớp C12';
            } else if (
              ludyFig.suspendedReason === 'not_insured' &&
              (!hasWageCol || cand.c12Wage.isZero()) &&
              empContribOk &&
              erContribOk
            ) {
              status = 'matched';
              matchedCount += 1;
              note = 'Nhân viên không đóng BHXH trên Ludy và C12 đều bằng 0';
            } else {
              status = 'base_mismatch';
              baseMismatchCount += 1;
              note =
                ludyFig.suspendedReason === 'not_insured'
                  ? 'Nhân viên không thuộc diện đóng BHXH trên Ludy nhưng có phát sinh trên C12'
                  : 'Ludy đang tạm dừng đóng BHXH nhưng C12 vẫn phát sinh số liệu, cần kiểm tra báo giảm D02-LT';
            }
          } else {
            const wageOk = !hasWageCol || cand.c12Wage.eq(ludyWage);
            if (wageOk && empContribOk && erContribOk) {
              status = 'matched';
              matchedCount += 1;
            } else {
              status = 'base_mismatch';
              baseMismatchCount += 1;
              const mismatchParts: string[] = [];
              if (!wageOk) mismatchParts.push('lệch mức lương đóng');
              if (!empContribOk) mismatchParts.push('lệch phần NLĐ đóng');
              if (!erContribOk) mismatchParts.push('lệch phần đơn vị đóng');
              note = mismatchParts.join(', ');
            }
          }
        }
      }

      wageDiff = cand.c12Wage.minus(ludyWage);
      employeeContribDiff = cand.c12EmployeeContrib.minus(ludyEmployeeContrib);
      employerContribDiff = cand.c12EmployerContrib.minus(ludyEmployerContrib);
    }

    const cleanNote = note ? neutralizeSpreadsheetCell(note).slice(0, 300) : null;
    const storedRow: StoredDiscrepancy = {
      rowNumber: cand.rowNumber,
      alias,
      employeeId: matchedEmp?.id ?? null,
      status,
      matchedBy,
      c12Wage: fixed2(cand.c12Wage),
      ludyWage: fixed2(ludyWage),
      wageDiff: fixed2(wageDiff),
      c12EmployeeContrib: fixed2(cand.c12EmployeeContrib),
      ludyEmployeeContrib: fixed2(ludyEmployeeContrib),
      employeeContribDiff: fixed2(employeeContribDiff),
      c12EmployerContrib: fixed2(cand.c12EmployerContrib),
      ludyEmployerContrib: fixed2(ludyEmployerContrib),
      employerContribDiff: fixed2(employerContribDiff),
      note: cleanNote,
    };
    storedDiscrepancies.push(storedRow);
    viewDiscrepancies.push({
      ...storedRow,
      employeeName: matchedEmp ? neutralizeSpreadsheetCell(matchedEmp.display_name).slice(0, 200) : null,
    });
  }

  for (const [employeeId, ludyFig] of ludyByEmployee.entries()) {
    if (matchedLudyIds.has(employeeId)) continue;
    if (ludyFig.wage.isZero() && ludyFig.employeeContrib.isZero() && ludyFig.employerContrib.isZero()) {
      continue;
    }
    aliasSeq += 1;
    missingOnC12Count += 1;
    const zero = money(0);
    const storedRow: StoredDiscrepancy = {
      rowNumber: null,
      alias: `E${aliasSeq}`,
      employeeId,
      status: 'missing_on_c12',
      matchedBy: 'ludy_only',
      c12Wage: fixed2(zero),
      ludyWage: fixed2(ludyFig.wage),
      wageDiff: fixed2(zero.minus(ludyFig.wage)),
      c12EmployeeContrib: fixed2(zero),
      ludyEmployeeContrib: fixed2(ludyFig.employeeContrib),
      employeeContribDiff: fixed2(zero.minus(ludyFig.employeeContrib)),
      c12EmployerContrib: fixed2(zero),
      ludyEmployerContrib: fixed2(ludyFig.employerContrib),
      employerContribDiff: fixed2(zero.minus(ludyFig.employerContrib)),
      note: 'Có đóng BHXH trên bảng lương Ludy nhưng thiếu trong thông báo C12',
    };
    storedDiscrepancies.push(storedRow);
    const rawEmpName = empNameById.get(employeeId) ?? null;
    viewDiscrepancies.push({
      ...storedRow,
      employeeName: rawEmpName ? neutralizeSpreadsheetCell(rawEmpName).slice(0, 200) : null,
    });
  }

  const counts: HrC12Counts = {
    totalC12Rows: candidates.length,
    matchedCount,
    baseMismatchCount,
    missingOnLudyCount,
    missingOnC12Count,
  };

  const totals: HrC12Totals = {
    c12TotalWage: fixed2(c12TotalWage),
    c12TotalEmployeeContrib: fixed2(c12TotalEmployeeContrib),
    c12TotalEmployerContrib: fixed2(c12TotalEmployerContrib),
    ludyTotalWage: fixed2(ludyTotalWage),
    ludyTotalEmployeeContrib: fixed2(ludyTotalEmployeeContrib),
    ludyTotalEmployerContrib: fixed2(ludyTotalEmployerContrib),
    wageDiff: fixed2(c12TotalWage.minus(ludyTotalWage)),
    employeeContribDiff: fixed2(c12TotalEmployeeContrib.minus(ludyTotalEmployeeContrib)),
    employerContribDiff: fixed2(c12TotalEmployerContrib.minus(ludyTotalEmployerContrib)),
  };

  const sourceFilename = neutralizeSpreadsheetCell(parsed.fileName).slice(0, 255);
  const deterministicSummary = buildDeterministicSummaryText({
    periodMonth: parsed.periodMonth,
    payrollRunStatus: payrollRun?.status ?? null,
    counts,
    totals,
  });

  return {
    payrollRunId: payrollRun?.id ?? null,
    payrollRunStatus: payrollRun?.status ?? null,
    sourceFilename,
    fileSha256,
    counts,
    totals,
    storedDiscrepancies,
    viewDiscrepancies,
    deterministicSummary,
    usedInsuranceNumberMatch: parsed.matchByInsuranceNumber === true,
  };
}

function parseStoredDiscrepancies(raw: unknown): StoredDiscrepancy[] {
  const arr = typeof raw === 'string' ? JSON.parse(raw) : raw;
  return Array.isArray(arr) ? (arr as StoredDiscrepancy[]) : [];
}

function toReconcileView(
  row: {
    id: string;
    legal_entity_id: string;
    period_month: string;
    payroll_run_id: string | null;
    source_filename: string;
    file_sha256: string;
    total_c12_rows: number;
    matched_count: number;
    base_mismatch_count: number;
    missing_on_ludy_count: number;
    missing_on_c12_count: number;
    c12_total_wage: string;
    c12_total_employee_contrib: string;
    c12_total_employer_contrib: string;
    ludy_total_wage: string;
    ludy_total_employee_contrib: string;
    ludy_total_employer_contrib: string;
    discrepancies_json: unknown;
    status: HrC12ReconcileStatus;
    reconciled_by: string | null;
    confirmed_at: Date | null;
    created_at: Date;
    updated_at: Date;
  },
  empNames: ReadonlyMap<string, string>,
): HrC12ReconcileView {
  const c12Wage = money(row.c12_total_wage);
  const c12Emp = money(row.c12_total_employee_contrib);
  const c12Er = money(row.c12_total_employer_contrib);
  const ludyWage = money(row.ludy_total_wage);
  const ludyEmp = money(row.ludy_total_employee_contrib);
  const ludyEr = money(row.ludy_total_employer_contrib);
  const items = parseStoredDiscrepancies(row.discrepancies_json);

  return {
    id: row.id,
    legalEntityId: row.legal_entity_id,
    periodMonth: row.period_month,
    payrollRunId: row.payroll_run_id,
    sourceFilename: neutralizeSpreadsheetCell(row.source_filename).slice(0, 255),
    fileSha256: row.file_sha256,
    counts: {
      totalC12Rows: row.total_c12_rows,
      matchedCount: row.matched_count,
      baseMismatchCount: row.base_mismatch_count,
      missingOnLudyCount: row.missing_on_ludy_count,
      missingOnC12Count: row.missing_on_c12_count,
    },
    totals: {
      c12TotalWage: fixed2(c12Wage),
      c12TotalEmployeeContrib: fixed2(c12Emp),
      c12TotalEmployerContrib: fixed2(c12Er),
      ludyTotalWage: fixed2(ludyWage),
      ludyTotalEmployeeContrib: fixed2(ludyEmp),
      ludyTotalEmployerContrib: fixed2(ludyEr),
      wageDiff: fixed2(c12Wage.minus(ludyWage)),
      employeeContribDiff: fixed2(c12Emp.minus(ludyEmp)),
      employerContribDiff: fixed2(c12Er.minus(ludyEr)),
    },
    discrepancies: items.map((d) => ({
      ...d,
      employeeName: d.employeeId ? (empNames.get(d.employeeId) ?? null) : null,
    })),
    status: row.status,
    reconciledBy: row.reconciled_by,
    confirmedAt: row.confirmed_at ? row.confirmed_at.toISOString() : null,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

async function loadEmployeeNamesMap(
  ctx: QueryContext,
  legalEntityId: string,
  employeeIds: readonly string[],
): Promise<Map<string, string>> {
  const uniqueIds = [...new Set(employeeIds)];
  if (uniqueIds.length === 0) return new Map();
  const rows = await ctx.trx
    .selectFrom('ludy_hr.payroll_employee')
    .select(['id', 'display_name'])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', legalEntityId)
    .where('erased_at', 'is', null)
    .where('id', 'in', uniqueIds)
    .execute();
  return new Map(rows.map((r) => [r.id, neutralizeSpreadsheetCell(r.display_name).slice(0, 200)]));
}

export const bhxhC12Preview = defineQuery({
  name: 'hr.declaration.c12.preview',
  input: zHrC12PreviewInput,
  access: MANAGERS,
  sensitive: true,
  handler: async (ctx, input: HrC12PreviewInput): Promise<HrC12PreviewResult> => {
    const parsed = zHrC12PreviewInput.parse(input);
    await assertC12Admin(ctx);
    const legalEntityId = await resolveEntity(ctx, parsed.legalEntityId);
    const computed = await computeC12Reconciliation(ctx, parsed, legalEntityId);

    const existing = await ctx.trx
      .selectFrom('ludy_hr.bhxh_c12_reconcile')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('file_sha256', '=', computed.fileSha256)
      .where('status', 'in', ['previewed', 'confirmed'])
      .executeTakeFirst();

    return {
      legalEntityId,
      periodMonth: parsed.periodMonth,
      payrollRunId: computed.payrollRunId,
      payrollRunStatus: computed.payrollRunStatus,
      sourceFilename: computed.sourceFilename,
      fileSha256: computed.fileSha256,
      duplicateRecordId: existing?.id ?? null,
      counts: computed.counts,
      totals: computed.totals,
      rows: computed.viewDiscrepancies,
      deterministicSummary: computed.deterministicSummary,
      usedInsuranceNumberMatch: computed.usedInsuranceNumberMatch,
    };
  },
});

export const bhxhC12Save = defineCommand({
  name: 'hr.declaration.c12.save',
  input: zHrC12SaveInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'bhxh_c12_reconcile', [
      'org_id',
      'legal_entity_id',
      'period_month',
      'payroll_run_id',
      'source_filename',
      'file_sha256',
      'total_c12_rows',
      'matched_count',
      'base_mismatch_count',
      'missing_on_ludy_count',
      'missing_on_c12_count',
      'c12_total_wage',
      'c12_total_employee_contrib',
      'c12_total_employer_contrib',
      'ludy_total_wage',
      'ludy_total_employee_contrib',
      'ludy_total_employer_contrib',
      'discrepancies_json',
      'status',
      'reconciled_by',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input: HrC12SaveInput): Promise<HrC12SaveResult> => {
    const parsed = zHrC12SaveInput.parse(input);
    const uid = await assertC12Admin(ctx);
    const legalEntityId = await resolveEntity(ctx, parsed.legalEntityId);

    // Serialize concurrent saves on the legal entity row so SHA-256 idempotency never races on 23505.
    await ctx.trx
      .selectFrom('ludy_kernel.legal_entity')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', legalEntityId)
      .forUpdate()
      .executeTakeFirst();

    const computed = await computeC12Reconciliation(ctx, parsed, legalEntityId);

    const existing = await ctx.trx
      .selectFrom('ludy_hr.bhxh_c12_reconcile')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('file_sha256', '=', computed.fileSha256)
      .where('status', 'in', ['previewed', 'confirmed'])
      .executeTakeFirst();

    if (existing) {
      if (existing.period_month !== parsed.periodMonth) {
        throw new DomainError(
          'HR_C12_SHA_PERIOD_MISMATCH',
          409,
          `Tệp C12 này đã được lưu đối chiếu cho kỳ ${existing.period_month}, hãy lưu trữ bản cũ trước khi đối chiếu cho kỳ ${parsed.periodMonth}`,
        );
      }
      const storedIds = parseStoredDiscrepancies(existing.discrepancies_json)
        .map((d) => d.employeeId)
        .filter((id): id is string => id !== null);
      const empNames = await loadEmployeeNamesMap(ctx, legalEntityId, storedIds);
      ctx.audit({
        reconcileId: existing.id,
        legalEntityId,
        periodMonth: existing.period_month,
        fileSha256: existing.file_sha256,
        idempotent: true,
        totalC12Rows: existing.total_c12_rows,
        matchedCount: existing.matched_count,
        baseMismatchCount: existing.base_mismatch_count,
        missingOnLudyCount: existing.missing_on_ludy_count,
        missingOnC12Count: existing.missing_on_c12_count,
      });
      return {
        reconcile: toReconcileView(existing, empNames),
        idempotent: true,
      };
    }

    const [inserted] = await ctx.trx
      .insertInto('ludy_hr.bhxh_c12_reconcile')
      .values({
        org_id: ctx.orgId,
        legal_entity_id: legalEntityId,
        period_month: parsed.periodMonth,
        payroll_run_id: computed.payrollRunId,
        source_filename: computed.sourceFilename,
        file_sha256: computed.fileSha256,
        total_c12_rows: computed.counts.totalC12Rows,
        matched_count: computed.counts.matchedCount,
        base_mismatch_count: computed.counts.baseMismatchCount,
        missing_on_ludy_count: computed.counts.missingOnLudyCount,
        missing_on_c12_count: computed.counts.missingOnC12Count,
        c12_total_wage: computed.totals.c12TotalWage,
        c12_total_employee_contrib: computed.totals.c12TotalEmployeeContrib,
        c12_total_employer_contrib: computed.totals.c12TotalEmployerContrib,
        ludy_total_wage: computed.totals.ludyTotalWage,
        ludy_total_employee_contrib: computed.totals.ludyTotalEmployeeContrib,
        ludy_total_employer_contrib: computed.totals.ludyTotalEmployerContrib,
        discrepancies_json: JSON.stringify(computed.storedDiscrepancies),
        status: 'previewed',
        reconciled_by: uid,
        updated_at: ctx.now,
      })
      .returningAll()
      .execute();

    const row = inserted!;
    const empNames = new Map<string, string>(
      computed.viewDiscrepancies
        .filter((d): d is HrC12DiscrepancyRow & { employeeId: string; employeeName: string } => Boolean(d.employeeId && d.employeeName))
        .map((d) => [d.employeeId, d.employeeName]),
    );

    // Omit money amounts, BHXH numbers, and filenames from ctx.audit (counts + periodMonth + fileSha256 only).
    ctx.audit({
      reconcileId: row.id,
      legalEntityId,
      periodMonth: row.period_month,
      fileSha256: row.file_sha256,
      idempotent: false,
      totalC12Rows: row.total_c12_rows,
      matchedCount: row.matched_count,
      baseMismatchCount: row.base_mismatch_count,
      missingOnLudyCount: row.missing_on_ludy_count,
      missingOnC12Count: row.missing_on_c12_count,
    });

    return {
      reconcile: toReconcileView(row, empNames),
      idempotent: false,
    };
  },
});

export const bhxhC12Confirm = defineCommand({
  name: 'hr.declaration.c12.confirm',
  input: zHrC12Ref,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: (input) => ({ type: 'hr.bhxh_c12_reconcile', id: input.reconcileId }),
  writes: [tableWrite(hrManifest.tables, 'ludy_hr', 'bhxh_c12_reconcile', ['status', 'confirmed_at', 'updated_at'])],
  handler: async (ctx, input: HrC12Ref): Promise<HrC12ReconcileView> => {
    const parsed = zHrC12Ref.parse(input);
    await assertC12Admin(ctx);

    const existing = await ctx.trx
      .selectFrom('ludy_hr.bhxh_c12_reconcile')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', parsed.reconcileId)
      .forUpdate()
      .executeTakeFirst();

    if (!existing) {
      throw new DomainError('HR_C12_NOT_FOUND', 404, 'Không tìm thấy bản đối chiếu C12');
    }
    if (existing.status === 'archived') {
      throw new DomainError('HR_C12_ARCHIVED', 409, 'Bản đối chiếu C12 đã được lưu trữ');
    }
    if (existing.status === 'confirmed') {
      const empNames = await loadEmployeeNamesMap(
        ctx,
        existing.legal_entity_id,
        parseStoredDiscrepancies(existing.discrepancies_json)
          .map((d) => d.employeeId)
          .filter((id): id is string => id !== null),
      );
      return toReconcileView(existing, empNames);
    }

    const [updated] = await ctx.trx
      .updateTable('ludy_hr.bhxh_c12_reconcile')
      .set({
        status: 'confirmed',
        confirmed_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .returningAll()
      .execute();

    const row = updated!;
    const empNames = await loadEmployeeNamesMap(
      ctx,
      row.legal_entity_id,
      parseStoredDiscrepancies(row.discrepancies_json)
        .map((d) => d.employeeId)
        .filter((id): id is string => id !== null),
    );

    ctx.audit({
      reconcileId: row.id,
      legalEntityId: row.legal_entity_id,
      periodMonth: row.period_month,
      fileSha256: row.file_sha256,
      totalC12Rows: row.total_c12_rows,
      matchedCount: row.matched_count,
      baseMismatchCount: row.base_mismatch_count,
      missingOnLudyCount: row.missing_on_ludy_count,
      missingOnC12Count: row.missing_on_c12_count,
    });

    return toReconcileView(row, empNames);
  },
});

export const bhxhC12Archive = defineCommand({
  name: 'hr.declaration.c12.archive',
  input: zHrC12Ref,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: (input) => ({ type: 'hr.bhxh_c12_reconcile', id: input.reconcileId }),
  writes: [tableWrite(hrManifest.tables, 'ludy_hr', 'bhxh_c12_reconcile', ['status', 'updated_at'])],
  handler: async (ctx, input: HrC12Ref): Promise<HrC12ReconcileView> => {
    const parsed = zHrC12Ref.parse(input);
    await assertC12Admin(ctx);

    const existing = await ctx.trx
      .selectFrom('ludy_hr.bhxh_c12_reconcile')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', parsed.reconcileId)
      .forUpdate()
      .executeTakeFirst();

    if (!existing) {
      throw new DomainError('HR_C12_NOT_FOUND', 404, 'Không tìm thấy bản đối chiếu C12');
    }
    if (existing.status === 'archived') {
      const empNames = await loadEmployeeNamesMap(
        ctx,
        existing.legal_entity_id,
        parseStoredDiscrepancies(existing.discrepancies_json)
          .map((d) => d.employeeId)
          .filter((id): id is string => id !== null),
      );
      return toReconcileView(existing, empNames);
    }

    const [updated] = await ctx.trx
      .updateTable('ludy_hr.bhxh_c12_reconcile')
      .set({
        status: 'archived',
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .returningAll()
      .execute();

    const row = updated!;
    const empNames = await loadEmployeeNamesMap(
      ctx,
      row.legal_entity_id,
      parseStoredDiscrepancies(row.discrepancies_json)
        .map((d) => d.employeeId)
        .filter((id): id is string => id !== null),
    );

    ctx.audit({
      reconcileId: row.id,
      legalEntityId: row.legal_entity_id,
      periodMonth: row.period_month,
      fileSha256: row.file_sha256,
      totalC12Rows: row.total_c12_rows,
      matchedCount: row.matched_count,
      baseMismatchCount: row.base_mismatch_count,
      missingOnLudyCount: row.missing_on_ludy_count,
      missingOnC12Count: row.missing_on_c12_count,
    });

    return toReconcileView(row, empNames);
  },
});

export const bhxhC12List = defineQuery({
  name: 'hr.declaration.c12.list',
  input: zHrC12ListAsk,
  access: MANAGERS,
  sensitive: true,
  handler: async (ctx, input: HrC12ListAsk): Promise<HrC12ListResult> => {
    const parsed = zHrC12ListAsk.parse(input);
    await assertC12Admin(ctx);
    const legalEntityId = await resolveEntity(ctx, parsed.legalEntityId);

    let q = ctx.trx
      .selectFrom('ludy_hr.bhxh_c12_reconcile')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId);
    if (parsed.periodMonth) {
      q = q.where('period_month', '=', parsed.periodMonth);
    }
    const rows = await q.orderBy('period_month', 'desc').orderBy('created_at', 'desc').limit(parsed.limit).execute();

    const allEmpIds = rows.flatMap((r) =>
      parseStoredDiscrepancies(r.discrepancies_json)
        .map((d) => d.employeeId)
        .filter((id): id is string => id !== null),
    );
    const empNames = await loadEmployeeNamesMap(ctx, legalEntityId, allEmpIds);

    return {
      legalEntityId,
      records: rows.map((r) => toReconcileView(r, empNames)),
    };
  },
});

export const bhxhC12AiSource = defineQuery({
  name: 'hr.declaration.c12.ai_source',
  input: zHrC12AiSourceAsk,
  access: MANAGERS,
  sensitive: true,
  handler: async (ctx, input: HrC12AiSourceAsk): Promise<HrC12AiSource> => {
    const parsed = zHrC12AiSourceAsk.parse(input);
    await assertC12Admin(ctx);

    let reconcileRow:
      | {
          id: string;
          legal_entity_id: string;
          period_month: string;
          payroll_run_id: string | null;
          source_filename: string;
          file_sha256: string;
          total_c12_rows: number;
          matched_count: number;
          base_mismatch_count: number;
          missing_on_ludy_count: number;
          missing_on_c12_count: number;
          c12_total_wage: string;
          c12_total_employee_contrib: string;
          c12_total_employer_contrib: string;
          ludy_total_wage: string;
          ludy_total_employee_contrib: string;
          ludy_total_employer_contrib: string;
          discrepancies_json: unknown;
          status: HrC12ReconcileStatus;
          reconciled_by: string | null;
          confirmed_at: Date | null;
          created_at: Date;
          updated_at: Date;
        }
      | undefined;

    if (parsed.reconcileId) {
      reconcileRow = await ctx.trx
        .selectFrom('ludy_hr.bhxh_c12_reconcile')
        .selectAll()
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', parsed.reconcileId)
        .executeTakeFirst();
      if (!reconcileRow) {
        throw new DomainError('HR_C12_NOT_FOUND', 404, 'Không tìm thấy bản đối chiếu C12');
      }
    }

    const legalEntityId = reconcileRow
      ? reconcileRow.legal_entity_id
      : await resolveEntity(ctx, parsed.legalEntityId ?? parsed.source?.legalEntityId);

    const [aiStatusRows, tenantRow, leRow, employeeRows, payrollRunRow] = await Promise.all([
      sql<{ ai_stopped: boolean; budget_spent: boolean }>`
        SELECT
          (
            ludy_kernel.global_kill_switch_on('ai')
            OR EXISTS (
              SELECT 1 FROM ludy_kernel.kill_switch k
               WHERE k.org_id = ${ctx.orgId}::uuid
                 AND k.released_at IS NULL
                 AND (k.scope = 'org' OR (k.scope = 'module' AND k.target = 'hr'))
            )
          ) AS ai_stopped,
          -- Third parameter of ludy_kernel.ai_budget_exhausted(p_org, p_module, p_agent) is agent_id (NULL for module-wide HR budget).
          ludy_kernel.ai_budget_exhausted(${ctx.orgId}::uuid, 'hr', NULL::uuid) AS budget_spent
      `.execute(ctx.trx),
      ctx.trx.selectFrom('ludy_kernel.tenant').select('name').where('org_id', '=', ctx.orgId).executeTakeFirst(),
      ctx.trx
        .selectFrom('ludy_kernel.legal_entity')
        .select('name')
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', legalEntityId)
        .executeTakeFirst(),
      ctx.trx
        .selectFrom('ludy_hr.payroll_employee')
        .select(['display_name', 'user_id'])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', legalEntityId)
        .where('erased_at', 'is', null)
        .execute(),
      reconcileRow?.payroll_run_id
        ? ctx.trx
            .selectFrom('ludy_hr.payroll_run')
            .select(['status'])
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', reconcileRow.payroll_run_id)
            .executeTakeFirst()
        : Promise.resolve(undefined),
    ]);

    const linkedUserIds = employeeRows.map((e) => e.user_id).filter((id): id is string => id !== null);
    const profiles = await memberProfiles(ctx.trx, linkedUserIds);

    const forbiddenSet = new Set<string>();
    const addForbidden = (v: string | null | undefined) => {
      const trimmed = v?.trim();
      if (trimmed && trimmed.length >= 2) forbiddenSet.add(trimmed);
    };
    addForbidden(tenantRow?.name);
    addForbidden(leRow?.name);
    for (const emp of employeeRows) {
      addForbidden(emp.display_name);
      if (emp.user_id) {
        addForbidden(profiles.get(emp.user_id)?.email);
      }
    }

    if (!reconcileRow) {
      if (!parsed.source) {
        return {
          reconcileId: null,
          legalEntityId,
          periodMonth: null,
          payrollRunStatus: null,
          counts: null,
          totals: null,
          rows: [],
          forbiddenNames: [...forbiddenSet],
          aiStopped: aiStatusRows.rows[0]?.ai_stopped === true,
          aiBudgetSpent: aiStatusRows.rows[0]?.budget_spent === true,
        };
      }
      const recomputed = await computeC12Reconciliation(ctx, parsed.source, legalEntityId);
      const prioritizedPreview = [
        ...recomputed.viewDiscrepancies.filter((d) => d.status !== 'matched'),
        ...recomputed.viewDiscrepancies.filter((d) => d.status === 'matched'),
      ];
      return {
        reconcileId: null,
        legalEntityId,
        periodMonth: parsed.source.periodMonth,
        payrollRunStatus: recomputed.payrollRunStatus,
        counts: recomputed.counts,
        totals: recomputed.totals,
        rows: prioritizedPreview.slice(0, 200).map((d) => ({
          alias: d.alias,
          status: d.status,
          wageDiff: d.wageDiff,
          employeeContribDiff: d.employeeContribDiff,
          employerContribDiff: d.employerContribDiff,
        })),
        forbiddenNames: [...forbiddenSet],
        aiStopped: aiStatusRows.rows[0]?.ai_stopped === true,
        aiBudgetSpent: aiStatusRows.rows[0]?.budget_spent === true,
      };
    }

    const view = toReconcileView(reconcileRow, new Map());
    const prioritized = [
      ...view.discrepancies.filter((d) => d.status !== 'matched'),
      ...view.discrepancies.filter((d) => d.status === 'matched'),
    ];
    return {
      reconcileId: view.id,
      legalEntityId,
      periodMonth: view.periodMonth,
      payrollRunStatus: payrollRunRow?.status ?? null,
      counts: view.counts,
      totals: view.totals,
      rows: prioritized.slice(0, 200).map((d) => ({
        alias: d.alias,
        status: d.status,
        wageDiff: d.wageDiff,
        employeeContribDiff: d.employeeContribDiff,
        employerContribDiff: d.employerContribDiff,
      })),
      forbiddenNames: [...forbiddenSet],
      aiStopped: aiStatusRows.rows[0]?.ai_stopped === true,
      aiBudgetSpent: aiStatusRows.rows[0]?.budget_spent === true,
    };
  },
});

export const bhxhC12AiAudit = defineCommand({
  name: 'hr.declaration.c12.ai_audit',
  input: zHrC12AiAudit,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  handler: async (ctx, input: HrC12AiAudit): Promise<{ ok: true }> => {
    const parsed = zHrC12AiAudit.parse(input);
    await assertC12Admin(ctx);
    ctx.audit({
      reconcileId: parsed.reconcileId,
      periodMonth: parsed.periodMonth,
      aiState: parsed.aiState,
    });
    return { ok: true };
  },
});

export const hrBhxhC12Commands = [bhxhC12Save, bhxhC12Confirm, bhxhC12Archive, bhxhC12AiAudit];
export const hrBhxhC12Queries = [bhxhC12Preview, bhxhC12List, bhxhC12AiSource];
