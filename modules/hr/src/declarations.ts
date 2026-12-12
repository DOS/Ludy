// SPDX-License-Identifier: AGPL-3.0-only
// The payroll declarations as exports (issue #2533; payroll plan docs/plan/payroll.md §6.5, ADR-0046 point 7): the D02-LT of Decision 366 for a month, the quarterly figures of
// 05/KK-TNCN with their schedules, the annual data of 05/QTT-TNCN with its schedules for staff who authorized the payer, and the data of the withholding certificate 03/TNCN.
//
// Pure functions: stored facts in, a sheet description out. Nothing here reads the database, opens a sealed value, writes a file or sends anything: the person files and signs on the
// official channels. Every figure comes from the lines of approved, frozen runs, summed as decimals (decimal.js through the money helpers, never a JS number). Every document carries
// the words "bảng kê để khai báo", the name of its layout version, and, while the plan rows it rests on are not confirmed by the accountant (#2535), a draft banner naming them.
//
// The layout is described, not drawn: a document is sheets of typed columns and rows (text, money, count), so the xlsx file and the print view are two renderings of the same data and
// cannot disagree. Text is always text: a renderer must write every `text` cell as a string cell, never a formula (see the kernel's export route).
import { Decimal, money, parseTaxCode, type DecimalValue } from '@ludy/l10n-vn';

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Names, layout versions and the draft banner
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** The words every export carries: a list to declare from, not a declaration. */
export const DECLARATION_NOTICE = 'Bảng kê để khai báo';
export const DECLARATION_NOT_SENT = 'Ludy không nộp và không ký tờ khai: bạn tự khai và ký trên kênh chính thức của cơ quan bảo hiểm xã hội hoặc cơ quan thuế.';

export const DECLARATION_KINDS = ['d02lt', 'kk', 'qtt', 'certificate', '01bhsb', '20dkthtct'] as const;
export type DeclarationKind = (typeof DECLARATION_KINDS)[number];

/** The layout version of each document: bump the suffix when a column is added, moved or renamed, so a file says which layout it has. */
export const DECLARATION_LAYOUTS: Readonly<Record<DeclarationKind, { form: string; version: string }>> = {
  d02lt: { form: 'D02-LT (Quyết định 366/QĐ-BHXH)', version: 'ludy-hr-d02lt/2' },
  kk: { form: '05/KK-TNCN và bảng kê (Thông tư 89/2026/TT-BTC)', version: 'ludy-hr-05kk/1' },
  qtt: { form: '05/QTT-TNCN và bảng kê (Thông tư 89/2026/TT-BTC)', version: 'ludy-hr-05qtt/1' },
  certificate: { form: '03/TNCN chứng từ khấu trừ thuế (Thông tư 91/2026/TT-BTC)', version: 'ludy-hr-03tncn/1' },
  '01bhsb': { form: '01B-HSB danh sách đề nghị hưởng chế độ BHXH (Quyết định 166/QĐ-BHXH)', version: 'ludy-hr-01bhsb/1' },
  '20dkthtct': { form: '20-ĐK-TH-TCT bảng tổng hợp đăng ký người phụ thuộc (Thông tư 86/2024/TT-BTC)', version: 'ludy-hr-20dkthtct/1' },
};

/**
 * The plan rows a declaration rests on, still unconfirmed until the accountant flips them (#2535): 9 (the D02-LT & 01B-HSB), 14 (the quarterly/annual PIT
 * forms and 20-DK-TH-TCT dependent filing), 15 (the withholding certificate). The banner names them so a person never files a draft by mistake.
 */
export const UNCONFIRMED_PLAN_ROWS: Readonly<Record<DeclarationKind, readonly number[]>> = {
  d02lt: [9],
  kk: [14],
  qtt: [14],
  certificate: [15],
  '01bhsb': [9],
  '20dkthtct': [14],
};
export const PLAN_ROWS_CONFIRMED: ReadonlySet<number> = new Set<number>();

const draftBanner = (kind: DeclarationKind): string | null => {
  const rows = UNCONFIRMED_PLAN_ROWS[kind].filter((row) => !PLAN_ROWS_CONFIRMED.has(row));
  if (rows.length === 0) return null;
  return `BẢN NHÁP: dòng ${rows.join(', ')} của kế hoạch tiền lương (docs/plan/payroll.md, mục 5) chưa được kế toán xác nhận (#2535). Hãy đối chiếu với biểu mẫu chính thức trước khi khai.`;
};

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// The document model
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------

export type ColumnKind = 'text' | 'money' | 'count';
export interface DeclarationColumn {
  key: string;
  header: string;
  kind: ColumnKind;
}
export interface DeclarationSheet {
  /** The sheet's name in the workbook (at most 31 characters, no `[]:*?/\`). */
  name: string;
  title: string;
  columns: DeclarationColumn[];
  /** One value per column key: a text, or a decimal string for `money`, or an integer string for `count`. */
  rows: Record<string, string>[];
  /** A totals row under the data, keyed like a row; absent when the sheet has none. */
  totals?: Record<string, string>;
}
export interface DeclarationDocument {
  kind: DeclarationKind;
  notice: typeof DECLARATION_NOTICE;
  notSent: typeof DECLARATION_NOT_SENT;
  layout: { form: string; version: string };
  /** Null once the rows it rests on are confirmed. */
  draft: string | null;
  title: string;
  /** What the document is of: the period and the employer (name, tax code), as label and value pairs. */
  header: { label: string; value: string }[];
  sheets: DeclarationSheet[];
  /** What the person must still do or know, one sentence each. */
  notes: string[];
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// The facts a builder takes
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------

export const INSURANCE_FUND_KEYS = ['retirement_death', 'sickness_maternity', 'work_accident', 'health', 'unemployment'] as const;
export type InsuranceFundKey = (typeof INSURANCE_FUND_KEYS)[number];
export type WithholdingMode = 'progressive' | 'flat' | 'commitment' | 'below_threshold' | 'non_resident_flat';
export type DeclarationContractType = 'indefinite' | 'fixed_term' | 'under_one_month' | 'none';
export interface DeclarationContractTerm {
  effectiveFrom: string;
  contractType: DeclarationContractType;
}
export const DECLARATION_CONTRACT_LABELS: Readonly<Record<DeclarationContractType, string>> = {
  indefinite: 'Không xác định thời hạn',
  fixed_term: 'Xác định thời hạn',
  under_one_month: 'Dưới 1 tháng',
  none: 'Không ký HĐLĐ',
};

/** The employer the declarations are of: a legal entity's name, tax code and address. */
export interface DeclarationEmployer {
  name: string;
  taxCode: string | null;
  address: string | null;
}

/** A person as the declarations need them, with every identifier already in the clear (the caller opened the sealed ones, audited before the read). */
export interface DeclarationPerson {
  employeeId: string;
  name: string;
  birthDate: string | null;
  taxCode: string | null;
  insuranceNumber: string | null;
  identityNumber: string | null;
  position?: string | null;
  workplace?: string | null;
  /** Employment contract history in ascending `effectiveFrom` order. */
  contracts?: readonly DeclarationContractTerm[];
  /** The first day of the first employment terms. */
  startedOn: string;
  /** The last day of work, or null while employed. */
  endedOn: string | null;
  /** The tax years the person authorized the payer to finalize (08/UQ-QTT-TNCN). */
  finalizationAuthorizedYears: readonly number[];
}

/** The part of a line's stored breakdown the declarations read. */
export interface DeclarationBreakdown {
  insurance: { suspended: 'not_insured' | 'unpaid_leave' | 'sickness_leave' | 'maternity_leave' | null; funds: { fund: InsuranceFundKey; wage: string; employee: string; employer: string }[] };
  tax: {
    mode: WithholdingMode;
    exemptMealCash: string;
    exemptOtherAllowances?: string;
    exemptOvertime: string;
    exemptNightWork: string;
    exemptOffboardingSeverance?: string;
    personalDeduction: string;
    dependentDeduction: string;
    pensionDeduction: string;
    assessableIncome: string;
  };
}

/** A calculated line of an approved run. `month` is the run's pay month (YYYY-MM). An adjustment line carries signed figures and may have no breakdown. */
export interface DeclarationLine {
  month: string;
  employeeId: string;
  kind: 'pay' | 'adjustment';
  gross: string;
  employeeInsurance: string;
  employerInsurance: string;
  unionFee: string;
  taxableIncome: string;
  pit: string;
  breakdown: DeclarationBreakdown | null;
  /** An adjustment line: the pay month it corrects, when known; its withholding mode is that month's. */
  adjustsMonth?: string | null;
}

const text = (value: string | null | undefined): string => value ?? '';
const fixed = (value: DecimalValue): string => value.toDecimalPlaces(2).toFixed(2);
const zero = (): DecimalValue => money(0);
const byName = <T extends { name: string; employeeId: string }>(a: T, b: T): number => a.name.localeCompare(b.name, 'vi') || a.employeeId.localeCompare(b.employeeId);
const monthOf = (day: string): string => day.slice(0, 7);

/** A line naming a person who is not in the list is a bug in the caller: a person must never be silently missing from a declaration. */
function assertKnown(persons: readonly DeclarationPerson[], lines: readonly DeclarationLine[]): void {
  const known = new Set(persons.map((p) => p.employeeId));
  for (const line of lines) if (!known.has(line.employeeId)) throw new Error(`a payroll line names an employee that is not in the list: ${line.employeeId}`);
}

/**
 * Validates and normalizes an identity number before falling back to it in the tax-code column (#2748):
 * accepts 10-digit, 10-3 (13-digit) branch, or 12-digit CCCD shapes via `parseTaxCode`;
 * returns `null` for passports, 9-digit CMNDs, and malformed values so the column stays blank for manual review.
 */
export function fallbackTaxCode(identityNumber: string | null | undefined): string | null {
  return parseTaxCode(identityNumber)?.normalized ?? null;
}

interface LineIndex {
  byEmployee: Map<string, DeclarationLine[]>;
  modeOf: (line: DeclarationLine) => WithholdingMode;
}

/**
 * Indexes lines by `employeeId` once in O(n) and resolves each line's withholding mode in O(1):
 * a pay line carries its mode in its breakdown; an adjustment without a breakdown takes the corrected month's pay mode,
 * else the person's first pay line mode, else `'progressive'`.
 */
function indexLines(lines: readonly DeclarationLine[]): LineIndex {
  const byEmployee = new Map<string, DeclarationLine[]>();
  const firstPayMode = new Map<string, WithholdingMode>();
  const payModeByMonth = new Map<string, Map<string, WithholdingMode>>();
  for (const line of lines) {
    let list = byEmployee.get(line.employeeId);
    if (!list) {
      list = [];
      byEmployee.set(line.employeeId, list);
    }
    list.push(line);
    if (line.kind === 'pay' && line.breakdown !== null) {
      const mode = line.breakdown.tax.mode;
      if (!firstPayMode.has(line.employeeId)) firstPayMode.set(line.employeeId, mode);
      let monthModes = payModeByMonth.get(line.employeeId);
      if (!monthModes) {
        monthModes = new Map<string, WithholdingMode>();
        payModeByMonth.set(line.employeeId, monthModes);
      }
      if (!monthModes.has(line.month)) monthModes.set(line.month, mode);
    }
  }
  const modeOf = (line: DeclarationLine): WithholdingMode => {
    if (line.breakdown) return line.breakdown.tax.mode;
    const corrected = line.adjustsMonth ? payModeByMonth.get(line.employeeId)?.get(line.adjustsMonth) : undefined;
    return corrected ?? firstPayMode.get(line.employeeId) ?? 'progressive';
  };
  return { byEmployee, modeOf };
}

function firstPayByEmployee(lines: readonly DeclarationLine[] | null): Map<string, DeclarationLine> {
  const map = new Map<string, DeclarationLine>();
  if (!lines) return map;
  for (const line of lines) {
    if (line.kind === 'pay' && !map.has(line.employeeId)) map.set(line.employeeId, line);
  }
  return map;
}

function missingYearMonths(year: number, approvedMonths: readonly string[]): string[] {
  const prefix = `${year}-`;
  const done = new Set(approvedMonths.filter((m) => m.startsWith(prefix)));
  return Array.from({ length: 12 }, (_, i) => `${prefix}${String(i + 1).padStart(2, '0')}`).filter((m) => !done.has(m));
}

/** Corrections that carry no breakdown add their tax and taxable income but not the assessable income; the document says so rather than report a figure that looks complete. */
function assessableNote(lines: readonly DeclarationLine[]): string | null {
  const n = lines.filter((l) => l.kind === 'adjustment' && l.breakdown === null).length;
  return n === 0 ? null : `${n} dòng điều chỉnh không có chi tiết thu nhập tính thuế: cột Thu nhập tính thuế chưa gồm phần điều chỉnh của chúng (thuế đã khấu trừ thì đã gồm).`;
}

const exemptOf = (b: DeclarationBreakdown | null): DecimalValue =>
  b === null
    ? zero()
    : money(b.tax.exemptMealCash)
        .plus(b.tax.exemptOtherAllowances ?? 0)
        .plus(b.tax.exemptOvertime)
        .plus(b.tax.exemptNightWork)
        .plus(b.tax.exemptOffboardingSeverance ?? 0);
const deductionsOf = (b: DeclarationBreakdown | null): DecimalValue => (b === null ? zero() : money(b.tax.personalDeduction).plus(b.tax.dependentDeduction).plus(b.tax.pensionDeduction));
const fundWage = (b: DeclarationBreakdown | null, fund: InsuranceFundKey): DecimalValue => money(b?.insurance.funds.find((f) => f.fund === fund)?.wage);

function header(employer: DeclarationEmployer, rows: { label: string; value: string }[]): { label: string; value: string }[] {
  return [{ label: 'Đơn vị', value: employer.name }, { label: 'Mã số thuế', value: text(employer.taxCode) }, { label: 'Địa chỉ', value: text(employer.address) }, ...rows];
}

function documentOf(kind: DeclarationKind, title: string, head: { label: string; value: string }[], sheets: DeclarationSheet[], notes: string[]): DeclarationDocument {
  return { kind, notice: DECLARATION_NOTICE, notSent: DECLARATION_NOT_SENT, layout: DECLARATION_LAYOUTS[kind], draft: draftBanner(kind), title, header: head, sheets, notes };
}

const identityColumns: DeclarationColumn[] = [
  { key: 'seq', header: 'STT', kind: 'count' },
  { key: 'name', header: 'Họ và tên', kind: 'text' },
  { key: 'birthDate', header: 'Ngày sinh', kind: 'text' },
  { key: 'identityNumber', header: 'Số định danh cá nhân', kind: 'text' },
  { key: 'taxCode', header: 'Mã số thuế', kind: 'text' },
];

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// D02-LT: the month's new hires, changes and ends, with the contribution wage per fund
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------

export type D02Movement = 'increase' | 'adjust' | 'decrease';
const MOVEMENT_LABEL: Record<D02Movement, string> = { increase: 'Tăng lao động', adjust: 'Điều chỉnh mức đóng', decrease: 'Giảm lao động' };
const MOVEMENT_ORDER: Record<D02Movement, number> = { increase: 0, adjust: 1, decrease: 2 };

const FUND_COLUMNS: DeclarationColumn[] = [
  { key: 'wageRetirement', header: 'Mức đóng quỹ hưu trí và tử tuất', kind: 'money' },
  { key: 'wageSickness', header: 'Mức đóng quỹ ốm đau và thai sản', kind: 'money' },
  { key: 'wageAccident', header: 'Mức đóng quỹ tai nạn lao động, bệnh nghề nghiệp', kind: 'money' },
  { key: 'wageHealth', header: 'Mức đóng bảo hiểm y tế', kind: 'money' },
  { key: 'wageUnemployment', header: 'Mức đóng bảo hiểm thất nghiệp', kind: 'money' },
];

export interface D02LtInput {
  /** YYYY-MM. */
  month: string;
  employer: DeclarationEmployer;
  persons: readonly DeclarationPerson[];
  /** The pay lines of the month's approved run. */
  lines: readonly DeclarationLine[];
  /** The pay lines of the previous month's approved run; null when there is none, so a change of wage cannot be told and none is listed. */
  previousLines: readonly DeclarationLine[] | null;
  /** The approved months available; when provided and `month` is absent, the document notes that this month has no approved payroll run yet. */
  approvedMonths?: readonly string[];
}

const insuredWage = (line: DeclarationLine | undefined): DecimalValue | null => {
  if (!line?.breakdown || line.breakdown.insurance.suspended !== null) return null;
  const wage = INSURANCE_FUND_KEYS.reduce((acc, fund) => acc.plus(fundWage(line.breakdown, fund)), zero());
  return wage.isZero() ? null : wage;
};
const sameWages = (a: DeclarationLine, b: DeclarationLine): boolean => INSURANCE_FUND_KEYS.every((fund) => fundWage(a.breakdown, fund).eq(fundWage(b.breakdown, fund)));

/** Resolves the localized contract label in force as of `effective` (`effectiveFrom <= effective`, picking the latest row in ascending `contracts` order). */
function contractLabelAt(contracts: readonly DeclarationContractTerm[] | undefined, effective: string): string {
  if (!contracts || contracts.length === 0) return '';
  let matched: DeclarationContractTerm | null = null;
  for (const entry of contracts) {
    if (entry.effectiveFrom <= effective && (matched === null || entry.effectiveFrom >= matched.effectiveFrom)) {
      matched = entry;
    }
  }
  return matched ? (DECLARATION_CONTRACT_LABELS[matched.contractType] ?? '') : '';
}

/**
 * Who is listed, by the rules of the plan (row 9): a person whose first terms start in the month and who is insured is an increase, effective on the start day; a person whose last
 * day of work falls in the month is a decrease, effective on that day, with the wage they were insured on; an insured person with a different contribution wage in any fund than the month
 * before, or newly insured, is an adjustment effective on the first of the month. A person not insured that month is not listed. Persons who left in an earlier month are not in the run.
 */
export function buildD02Lt(input: D02LtInput): DeclarationDocument {
  return buildD02LtListing(input).document;
}

/** The D02-LT and the people it lists (the ones with a change that month), so a caller can open the identifiers of those people only. */
export function buildD02LtListing(input: D02LtInput): { document: DeclarationDocument; listed: ReadonlySet<string> } {
  const listed = new Set<string>();
  const currentByEmployee = firstPayByEmployee(input.lines);
  const previousByEmployee = firstPayByEmployee(input.previousLines);
  assertKnown(input.persons, input.lines);
  if (input.previousLines) assertKnown(input.persons, input.previousLines);
  const rows: (Record<string, string> & { _order: string; _name: string; _id: string })[] = [];
  let skipped = 0;
  let suspendedUnpaid = 0;
  let suspendedSickness = 0;
  let suspendedMaternity = 0;
  let unexplained = 0;
  for (const person of input.persons) {
    const line = currentByEmployee.get(person.employeeId);
    const previous = previousByEmployee.get(person.employeeId);
    if (!line && !previous) continue;
    const wage = insuredWage(line);
    const startsHere = monthOf(person.startedOn) === input.month;
    const endsHere = person.endedOn !== null && monthOf(person.endedOn) === input.month;
    const movements: { movement: D02Movement; effective: string; source: DeclarationLine }[] = [];
    if (startsHere && line && wage !== null) movements.push({ movement: 'increase', effective: person.startedOn, source: line });
    // A change of wage is listed even in the month the person leaves (the change, then the end).
    if (!startsHere && line && wage !== null && input.previousLines !== null && (previous === undefined || insuredWage(previous) === null || !sameWages(previous, line))) {
      movements.push({ movement: 'adjust', effective: `${input.month}-01`, source: line });
    }
    // The wage a leaver was insured on: this month's, or the previous month's when the last month has no insured pay.
    if (endsHere) {
      const source = wage !== null && line ? line : insuredWage(previous) !== null ? previous : undefined;
      if (source) movements.push({ movement: 'decrease', effective: person.endedOn as string, source });
    }
    if (movements.length === 0) {
      if (wage === null && insuredWage(previous) !== null) {
        // Only a month the calculator marked as unpaid, sickness BHXH, or maternity BHXH leave is treated as a known suspension; any other loss of an insured wage is flagged without a cause.
        const reason = line?.breakdown?.insurance.suspended;
        if (reason === 'unpaid_leave') suspendedUnpaid += 1;
        else if (reason === 'sickness_leave') suspendedSickness += 1;
        else if (reason === 'maternity_leave') suspendedMaternity += 1;
        else unexplained += 1;
      } else if (wage === null) skipped += 1;
      continue;
    }
    for (const { movement, effective, source } of movements) {
      listed.add(person.employeeId);
      rows.push({
        _order: String(MOVEMENT_ORDER[movement]),
        _name: person.name,
        _id: person.employeeId,
        seq: '',
        movement: MOVEMENT_LABEL[movement],
        name: person.name,
        birthDate: text(person.birthDate),
        identityNumber: text(person.identityNumber),
        insuranceNumber: text(person.insuranceNumber),
        position: text(person.position),
        workplace: text(person.workplace),
        contractType: contractLabelAt(person.contracts, effective),
        effectiveOn: effective,
        wageRetirement: fixed(fundWage(source.breakdown, 'retirement_death')),
        wageSickness: fixed(fundWage(source.breakdown, 'sickness_maternity')),
        wageAccident: fixed(fundWage(source.breakdown, 'work_accident')),
        wageHealth: fixed(fundWage(source.breakdown, 'health')),
        wageUnemployment: fixed(fundWage(source.breakdown, 'unemployment')),
        note: person.birthDate && person.insuranceNumber ? '' : 'Thiếu ngày sinh hoặc số sổ BHXH: bổ sung trước khi khai',
      });
    }
  }
  rows.sort((a, b) => Number(a._order) - Number(b._order) || byName({ name: a._name, employeeId: a._id }, { name: b._name, employeeId: b._id }));
  const numbered = rows.map(({ _order, _name, _id, ...rest }, index) => ({ ...rest, seq: String(index + 1) }));
  const sheet: DeclarationSheet = {
    name: 'D02-LT',
    title: `D02-LT tháng ${input.month}`,
    columns: [
      { key: 'seq', header: 'STT', kind: 'count' },
      { key: 'movement', header: 'Loại biến động', kind: 'text' },
      { key: 'name', header: 'Họ và tên', kind: 'text' },
      { key: 'birthDate', header: 'Ngày sinh', kind: 'text' },
      { key: 'identityNumber', header: 'Số định danh cá nhân', kind: 'text' },
      { key: 'insuranceNumber', header: 'Số sổ BHXH', kind: 'text' },
      { key: 'position', header: 'Chức vụ, chức danh nghề', kind: 'text' },
      { key: 'workplace', header: 'Phòng ban / nơi làm việc', kind: 'text' },
      { key: 'contractType', header: 'Loại hợp đồng', kind: 'text' },
      { key: 'effectiveOn', header: 'Có hiệu lực từ', kind: 'text' },
      ...FUND_COLUMNS,
      { key: 'note', header: 'Ghi chú', kind: 'text' },
    ],
    rows: numbered,
  };
  const notes = [
    'Nơi đăng ký khám chữa bệnh ban đầu chưa được lưu trong Ludy: nhập tay khi khai.',
    'Mức đóng là tiền lương làm căn cứ đóng từng quỹ của tháng, đã áp mức sàn và mức trần theo quy định.',
  ];
  if (input.approvedMonths !== undefined && !input.approvedMonths.includes(input.month)) {
    notes.unshift(`Chưa có bảng lương đã duyệt của tháng ${input.month}: số liệu của tháng chưa có.`);
  }
  if (input.previousLines === null) notes.push('Chưa có bảng lương đã duyệt của tháng trước nên không liệt kê được những người đổi mức đóng.');
  if (skipped > 0) notes.push(`${skipped} người không đóng bảo hiểm trong tháng nên không có trong danh sách.`);
  const suspended = suspendedUnpaid + suspendedSickness + suspendedMaternity;
  if (suspended > 0) {
    const reasons: string[] = [];
    if (suspendedUnpaid > 0) reasons.push('nghỉ không lương từ 14 ngày làm việc');
    if (suspendedSickness > 0) reasons.push('tổng ngày nghỉ không lương/hưởng BHXH từ 14 ngày làm việc (gồm nghỉ ốm đau hưởng BHXH)');
    if (suspendedMaternity > 0) reasons.push('tổng ngày nghỉ không lương/hưởng BHXH từ 14 ngày làm việc (gồm nghỉ thai sản hưởng BHXH)');
    notes.push(`${suspended} người tạm dừng đóng bảo hiểm trong tháng (${reasons.join(', ')}): khai theo quy định, Ludy chưa lập dòng cho trường hợp này.`);
  }
  if (unexplained > 0) notes.push(`${unexplained} người có mức đóng tháng trước nhưng tháng này không có mức đóng (không rõ lý do): kiểm tra xem có phải báo giảm hay điều chỉnh không.`);
  return { document: documentOf('d02lt', `${DECLARATION_NOTICE} D02-LT tháng ${input.month}`, header(input.employer, [{ label: 'Tháng', value: input.month }]), [sheet], notes), listed };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// 05/KK-TNCN: a quarter
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------

export const quarterMonths = (quarter: string): string[] => {
  const match = /^(\d{4})-Q([1-4])$/.exec(quarter);
  if (!match) throw new Error(`not a quarter: ${quarter}`);
  const year = match[1] as string;
  const first = (Number(match[2]) - 1) * 3 + 1;
  return [0, 1, 2].map((i) => `${year}-${String(first + i).padStart(2, '0')}`);
};

interface PersonTotals {
  person: DeclarationPerson;
  months: Set<string>;
  gross: DecimalValue;
  exempt: DecimalValue;
  insurance: DecimalValue;
  deductions: DecimalValue;
  assessable: DecimalValue;
  taxable: DecimalValue;
  pit: DecimalValue;
}
const newTotals = (person: DeclarationPerson): PersonTotals => ({ person, months: new Set(), gross: zero(), exempt: zero(), insurance: zero(), deductions: zero(), assessable: zero(), taxable: zero(), pit: zero() });
function add(t: PersonTotals, line: DeclarationLine): void {
  t.months.add(line.month);
  t.gross = t.gross.plus(line.gross);
  t.exempt = t.exempt.plus(exemptOf(line.breakdown));
  t.insurance = t.insurance.plus(line.employeeInsurance);
  t.deductions = t.deductions.plus(deductionsOf(line.breakdown));
  t.assessable = t.assessable.plus(line.breakdown?.tax.assessableIncome ?? 0);
  t.taxable = t.taxable.plus(line.taxableIncome);
  t.pit = t.pit.plus(line.pit);
}

const scheduleColumns: DeclarationColumn[] = [
  ...identityColumns,
  { key: 'months', header: 'Tháng có chi trả', kind: 'text' },
  { key: 'gross', header: 'Tổng thu nhập chi trả', kind: 'money' },
  { key: 'exempt', header: 'Thu nhập được miễn', kind: 'money' },
  { key: 'insurance', header: 'Bảo hiểm bắt buộc đã trừ', kind: 'money' },
  { key: 'deductions', header: 'Giảm trừ gia cảnh và hưu trí tự nguyện', kind: 'money' },
  { key: 'assessable', header: 'Thu nhập tính thuế', kind: 'money' },
  { key: 'pit', header: 'Thuế đã khấu trừ', kind: 'money' },
  { key: 'note', header: 'Ghi chú', kind: 'text' },
];

function scheduleRow(t: PersonTotals, seq: number, note: string): Record<string, string> {
  return {
    seq: String(seq),
    name: t.person.name,
    birthDate: text(t.person.birthDate),
    identityNumber: text(t.person.identityNumber),
    taxCode: text(t.person.taxCode),
    months: [...t.months].sort().join(', '),
    gross: fixed(t.gross),
    exempt: fixed(t.exempt),
    insurance: fixed(t.insurance),
    deductions: fixed(t.deductions),
    assessable: fixed(t.assessable),
    pit: fixed(t.pit),
    note,
  };
}

function scheduleTotals(list: PersonTotals[]): Record<string, string> {
  const total = (pick: (t: PersonTotals) => DecimalValue) => fixed(list.reduce((acc, t) => acc.plus(pick(t)), zero()));
  return { name: 'Cộng', gross: total((t) => t.gross), exempt: total((t) => t.exempt), insurance: total((t) => t.insurance), deductions: total((t) => t.deductions), assessable: total((t) => t.assessable), pit: total((t) => t.pit) };
}

const sortTotals = (list: PersonTotals[]): PersonTotals[] => [...list].sort((a, b) => byName({ name: a.person.name, employeeId: a.person.employeeId }, { name: b.person.name, employeeId: b.person.employeeId }));

export interface QuarterlyInput {
  /** `YYYY-Qn`. */
  quarter: string;
  employer: DeclarationEmployer;
  persons: readonly DeclarationPerson[];
  /** The lines (pay and adjustment) of the approved runs of the quarter's months; a line of another month is ignored. */
  lines: readonly DeclarationLine[];
  /** The months of the quarter that have an approved run; the document says which are missing. */
  approvedMonths: readonly string[];
}

/**
 * The figures of 05/KK-TNCN and its schedules. A person is on the schedule of progressive-rate individuals when a month of the quarter was withheld by the monthly brackets, on the schedule
 * of the 10% individuals when it was withheld at the flat rate; a person paid with no withholding (a commitment, below the threshold) is counted in the headcount only. A person who left
 * mid-quarter stays on the schedule for the months they were paid and the note says the day they left.
 */
export function buildQuarterly(input: QuarterlyInput): DeclarationDocument {
  return buildQuarterlyListing(input).document;
}

/** The quarter's document and the people its schedules print (not those counted in the headcount only), so a caller opens the identifiers of those people only. */
export function buildQuarterlyListing(input: QuarterlyInput): { document: DeclarationDocument; printed: ReadonlySet<string> } {
  const months = new Set(quarterMonths(input.quarter));
  const quarterLines = input.lines.filter((l) => months.has(l.month));
  assertKnown(input.persons, quarterLines);
  const { modeOf } = indexLines(input.lines);
  const people = new Map(input.persons.map((p) => [p.employeeId, p]));
  const progressive = new Map<string, PersonTotals>();
  const flat = new Map<string, PersonTotals>();
  const nonResident = new Map<string, PersonTotals>();
  const nonResidentIds = new Set<string>();
  const headcount = new Set<string>();
  let adjustmentTax = zero();
  const grand = { gross: zero(), exempt: zero(), insurance: zero(), taxable: zero(), pit: zero(), withheldBase: zero() };
  for (const line of quarterLines) {
    const person = people.get(line.employeeId) as DeclarationPerson;
    headcount.add(line.employeeId);
    grand.gross = grand.gross.plus(line.gross);
    grand.exempt = grand.exempt.plus(exemptOf(line.breakdown));
    grand.insurance = grand.insurance.plus(line.employeeInsurance);
    grand.taxable = grand.taxable.plus(line.taxableIncome);
    grand.pit = grand.pit.plus(line.pit);
    if (!money(line.pit).isZero()) grand.withheldBase = grand.withheldBase.plus(line.taxableIncome);
    if (line.kind === 'adjustment') adjustmentTax = adjustmentTax.plus(line.pit);
    const mode = modeOf(line);
    if (mode === 'non_resident_flat') nonResidentIds.add(line.employeeId);
    const target =
      mode === 'non_resident_flat'
        ? nonResident
        : mode === 'flat'
          ? flat
          : mode === 'progressive'
            ? progressive
            : null;
    if (target) {
      const t = target.get(line.employeeId) ?? newTotals(person);
      add(t, line);
      target.set(line.employeeId, t);
    }
  }
  const noteOf = (t: PersonTotals): string =>
    [
      t.person.endedOn && months.has(monthOf(t.person.endedOn)) ? `Nghỉ việc ngày ${t.person.endedOn}` : '',
      nonResidentIds.has(t.person.employeeId) ? 'Không cư trú (20%)' : '',
      t.person.taxCode ? '' : 'Thiếu mã số thuế',
    ]
      .filter(Boolean)
      .join('; ');
  const progressiveList = sortTotals([...progressive.values()]);
  const flatList = sortTotals([...flat.values()]);
  const nonResidentList = sortTotals([...nonResident.values()]);
  const summary: DeclarationSheet = {
    name: '05-KK-TNCN',
    title: `Chỉ tiêu 05/KK-TNCN quý ${input.quarter}`,
    columns: [
      { key: 'item', header: 'Chỉ tiêu', kind: 'text' },
      { key: 'value', header: 'Giá trị', kind: 'text' },
    ],
    rows: [
      { item: 'Tổng số người lao động được chi trả thu nhập', value: String(headcount.size) },
      { item: 'Trong đó: khấu trừ theo biểu lũy tiến', value: String(progressiveList.length) },
      { item: 'Trong đó: khấu trừ 10%', value: String(flatList.length) },
      { item: 'Trong đó: khấu trừ 20% (không cư trú)', value: String(nonResidentList.length) },
      { item: 'Tổng thu nhập chi trả', value: fixed(grand.gross) },
      { item: 'Tổng thu nhập được miễn', value: fixed(grand.exempt) },
      { item: 'Bảo hiểm bắt buộc đã trừ', value: fixed(grand.insurance) },
      { item: 'Tổng thu nhập chịu thuế', value: fixed(grand.taxable) },
      { item: 'Trong đó: thu nhập chịu thuế phải khấu trừ', value: fixed(grand.withheldBase) },
      { item: 'Tổng số thuế đã khấu trừ', value: fixed(grand.pit) },
      { item: 'Trong đó: từ dòng điều chỉnh của kỳ lương', value: fixed(adjustmentTax) },
    ],
  };
  const schedule = (name: string, title: string, list: PersonTotals[]): DeclarationSheet => ({
    name,
    title,
    columns: scheduleColumns,
    rows: list.map((t, index) => scheduleRow(t, index + 1, noteOf(t))),
    totals: scheduleTotals(list),
  });
  const missing = [...months].filter((m) => !input.approvedMonths.includes(m)).sort();
  const notes = [
    'Số liệu lấy từ các bảng lương đã duyệt; một tháng chưa duyệt không có trong bảng kê.',
    'Tên và mã của các bảng kê trong Thông tư 89 chưa thống nhất giữa các nguồn (05-1/BK-QTT-TNCN hay 05-1/PBT-KK-TNCN): đối chiếu với biểu mẫu chính thức.',
    'Quý không có khoản khấu trừ nào thì không phải nộp tờ khai, trừ quý cuối năm.',
  ];
  if (missing.length > 0) notes.unshift(`Chưa có bảng lương đã duyệt của tháng ${missing.join(', ')}: số liệu của quý chưa đủ.`);
  const qNote = assessableNote(quarterLines);
  if (qNote) notes.push(qNote);
  if (nonResidentList.length > 0) notes.push(`Có ${nonResidentList.length} cá nhân không cư trú khấu trừ 20% được tách riêng tại bảng kê khấu trừ 20%.`);
  const sheets: DeclarationSheet[] = [
    summary,
    schedule('Lũy tiến', 'Bảng kê cá nhân khấu trừ theo biểu lũy tiến', progressiveList),
    schedule('Khấu trừ 10%', 'Bảng kê cá nhân khấu trừ 10%', flatList),
  ];
  if (nonResidentList.length > 0) {
    sheets.push(schedule('Khấu trừ 20% (không cư trú)', 'Bảng kê cá nhân không cư trú khấu trừ 20%', nonResidentList));
  }
  const document = documentOf(
    'kk',
    `${DECLARATION_NOTICE} 05/KK-TNCN quý ${input.quarter}`,
    header(input.employer, [{ label: 'Quý', value: input.quarter }, { label: 'Tháng chưa có bảng lương đã duyệt', value: missing.join(', ') || 'không có' }]),
    sheets,
    notes,
  );
  return { document, printed: new Set([...progressive.keys(), ...flat.keys(), ...nonResident.keys()]) };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// 05/QTT-TNCN: a year, for staff who authorized the payer
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------

export type AnnualExclusion = 'not_authorized' | 'left_before_year_end' | 'not_progressive' | 'not_paid';
const EXCLUSION_LABEL: Record<AnnualExclusion, string> = {
  not_authorized: 'Không ủy quyền quyết toán: tự quyết toán',
  left_before_year_end: 'Không còn làm việc đến cuối năm: tự quyết toán',
  not_progressive: 'Hợp đồng dưới 3 tháng hoặc không có hợp đồng: không thuộc diện ủy quyền',
  not_paid: 'Không được chi trả trong năm',
};

export interface AnnualInput {
  year: number;
  employer: DeclarationEmployer;
  persons: readonly DeclarationPerson[];
  lines: readonly DeclarationLine[];
  /** The months of the year with an approved run. */
  approvedMonths: readonly string[];
}

function annualExclusionFor(
  person: DeclarationPerson,
  year: number,
  employeeLines: readonly DeclarationLine[],
  modeOf: (line: DeclarationLine) => WithholdingMode,
): AnnualExclusion | null {
  const prefix = `${year}-`;
  // Only a pay line shows the person was paid: a correction alone (an adjustment line) is not a month of work.
  const mine = employeeLines.filter((l) => l.month.startsWith(prefix) && l.kind === 'pay');
  if (mine.length === 0) return 'not_paid';
  if (!person.finalizationAuthorizedYears.includes(year)) return 'not_authorized';
  if (person.endedOn !== null && person.endedOn < `${year}-12-31`) return 'left_before_year_end';
  if (mine.some((l) => modeOf(l) !== 'progressive')) return 'not_progressive';
  return null;
}

/** Why a person is not in the annual schedule, or null when they are: they authorized this year, were paid, were withheld by the monthly brackets, and still worked at year end. */
export function annualExclusion(person: DeclarationPerson, year: number, lines: readonly DeclarationLine[]): AnnualExclusion | null {
  const { byEmployee, modeOf } = indexLines(lines.filter((l) => l.employeeId === person.employeeId));
  return annualExclusionFor(person, year, byEmployee.get(person.employeeId) ?? [], modeOf);
}

/**
 * The data of 05/QTT-TNCN and its schedules. Only staff who authorized the payer for this year, were paid in it, were withheld by the monthly brackets in every paid month and still worked
 * at year end are scheduled; everyone else is listed with the reason, so a person is never silently missing. The tax payable under the finalization is not computed here: the annual
 * brackets and the deadlines of tax year 2026 are not confirmed (plan row 14), so the cell is left for the person.
 */
export function buildAnnual(input: AnnualInput): DeclarationDocument {
  return buildAnnualListing(input).document;
}

/** The annual document and the people it schedules (the list of everyone else shows a name and a reason only). */
export function buildAnnualListing(input: AnnualInput): { document: DeclarationDocument; printed: ReadonlySet<string> } {
  const prefix = `${input.year}-`;
  const yearLines = input.lines.filter((l) => l.month.startsWith(prefix));
  assertKnown(input.persons, yearLines);
  const allIndex = indexLines(input.lines);
  const yearByEmployee = indexLines(yearLines).byEmployee;
  const scheduled: PersonTotals[] = [];
  const payMonths = new Map<string, Set<string>>();
  const excluded: { person: DeclarationPerson; reason: AnnualExclusion }[] = [];
  for (const person of input.persons) {
    const allMine = allIndex.byEmployee.get(person.employeeId) ?? [];
    const reason = annualExclusionFor(person, input.year, allMine, allIndex.modeOf);
    if (reason !== null) {
      if (reason !== 'not_paid') excluded.push({ person, reason });
      continue;
    }
    const t = newTotals(person);
    const mineYear = yearByEmployee.get(person.employeeId) ?? [];
    const monthsSet = new Set<string>();
    for (const line of mineYear) {
      add(t, line);
      if (line.kind === 'pay') monthsSet.add(line.month);
    }
    scheduled.push(t);
    payMonths.set(person.employeeId, monthsSet);
  }
  const sorted = sortTotals(scheduled);
  const schedule: DeclarationSheet = {
    name: 'Quyết toán',
    title: `Bảng kê cá nhân ủy quyền quyết toán năm ${input.year}`,
    columns: scheduleColumns.map((c) => (c.key === 'months' ? { ...c, header: 'Số tháng có chi trả' } : c)),
    rows: sorted.map((t, index) => ({ ...scheduleRow(t, index + 1, t.person.taxCode ? '' : 'Thiếu mã số thuế'), months: String(payMonths.get(t.person.employeeId)?.size ?? 0) })),
    totals: scheduleTotals(sorted),
  };
  const summary: DeclarationSheet = {
    name: '05-QTT-TNCN',
    title: `Chỉ tiêu 05/QTT-TNCN năm ${input.year}`,
    columns: [
      { key: 'item', header: 'Chỉ tiêu', kind: 'text' },
      { key: 'value', header: 'Giá trị', kind: 'text' },
    ],
    rows: [
      { item: 'Số cá nhân ủy quyền quyết toán', value: String(sorted.length) },
      { item: 'Tổng thu nhập chi trả', value: schedule.totals?.gross ?? '0.00' },
      { item: 'Tổng thu nhập được miễn', value: schedule.totals?.exempt ?? '0.00' },
      { item: 'Tổng thu nhập tính thuế', value: schedule.totals?.assessable ?? '0.00' },
      { item: 'Tổng số thuế đã khấu trừ trong năm', value: schedule.totals?.pit ?? '0.00' },
      { item: 'Thuế phải nộp theo quyết toán', value: '' },
    ],
  };
  const notExcluded: DeclarationSheet = {
    name: 'Không ủy quyền',
    title: 'Người lao động không có trong bảng kê quyết toán và lý do',
    columns: [
      { key: 'seq', header: 'STT', kind: 'count' },
      { key: 'name', header: 'Họ và tên', kind: 'text' },
      { key: 'reason', header: 'Lý do', kind: 'text' },
    ],
    rows: [...excluded].sort((a, b) => byName({ name: a.person.name, employeeId: a.person.employeeId }, { name: b.person.name, employeeId: b.person.employeeId })).map((e, i) => ({ seq: String(i + 1), name: e.person.name, reason: EXCLUSION_LABEL[e.reason] })),
  };
  const missing = missingYearMonths(input.year, input.approvedMonths);
  const notes = [
    'Chỉ gồm người lao động đã ủy quyền cho đơn vị quyết toán (mẫu 08/UQ-QTT-TNCN), chỉ ký hợp đồng với một nơi, còn làm việc đến cuối năm.',
    'Thuế phải nộp hoặc được hoàn theo quyết toán chưa tính ở đây: biểu thuế năm và hạn quyết toán năm tính thuế 2026 chưa được kế toán xác nhận (dòng 14).',
  ];
  if (missing.length > 0) notes.unshift(`Chưa có bảng lương đã duyệt của tháng ${missing.join(', ')}: số liệu của năm chưa đủ.`);
  const aNote = assessableNote(yearLines);
  if (aNote) notes.push(aNote);
  const document = documentOf('qtt', `${DECLARATION_NOTICE} 05/QTT-TNCN năm ${input.year}`, header(input.employer, [{ label: 'Năm tính thuế', value: String(input.year) }]), [summary, schedule, notExcluded], notes);
  return { document, printed: new Set(scheduled.map((t) => t.person.employeeId)) };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// 03/TNCN: the data of a withholding certificate per person
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------

export interface CertificateInput {
  year: number;
  employer: DeclarationEmployer;
  persons: readonly DeclarationPerson[];
  lines: readonly DeclarationLine[];
  /** The months of the year with an approved run; when provided, missing months are noted. */
  approvedMonths?: readonly string[];
}

/**
 * The data of the certificates to issue (plan row 15): one for the whole year per person withheld by the monthly brackets (a contract of 3 months or more), one per withholding for a person
 * withheld at the flat rate; none for a person who authorized the payer to finalize, who is listed with that reason; a person with no tax withheld has nothing to certify.
 */
export function buildCertificates(input: CertificateInput): DeclarationDocument {
  return buildCertificatesListing(input).document;
}

/** The certificates' document and who it prints: `certified` (a row with the tax code and the identity number) and `authorizers` (the second sheet, a name and a tax code). */
export function buildCertificatesListing(input: CertificateInput): { document: DeclarationDocument; certified: ReadonlySet<string>; authorizers: ReadonlySet<string> } {
  const prefix = `${input.year}-`;
  const rows: Record<string, string>[] = [];
  const authorized: DeclarationPerson[] = [];
  const certified = new Set<string>();
  const refunds: string[] = [];
  const mk = (p: DeclarationPerson, period: string, lines: DeclarationLine[], note: string): Record<string, string> => {
    const t = newTotals(p);
    for (const l of lines) add(t, l);
    return {
      seq: '',
      name: p.name,
      taxCode: text(p.taxCode),
      identityNumber: text(p.identityNumber),
      address: '',
      period,
      gross: fixed(t.gross),
      exempt: fixed(t.exempt),
      taxable: fixed(t.taxable),
      insurance: fixed(t.insurance),
      deductions: fixed(t.deductions),
      assessable: fixed(t.assessable),
      pit: fixed(t.pit),
      note,
    };
  };
  const yearLines = input.lines.filter((l) => l.month.startsWith(prefix));
  assertKnown(input.persons, yearLines);
  const { byEmployee, modeOf } = indexLines(yearLines);
  for (const person of [...input.persons].sort((a, b) => byName({ name: a.name, employeeId: a.employeeId }, { name: b.name, employeeId: b.employeeId }))) {
    const mine = byEmployee.get(person.employeeId) ?? [];
    if (mine.length === 0) continue;
    const progressiveLines: DeclarationLine[] = [];
    const flatByMonth = new Map<string, DeclarationLine[]>();
    const nonResidentMonths = new Set<string>();
    let totalPit = zero();
    for (const line of mine) {
      totalPit = totalPit.plus(line.pit);
      const mode = modeOf(line);
      if (mode === 'flat' || mode === 'non_resident_flat') {
        if (mode === 'non_resident_flat') nonResidentMonths.add(line.month);
        let group = flatByMonth.get(line.month);
        if (!group) {
          group = [];
          flatByMonth.set(line.month, group);
        }
        group.push(line);
      } else {
        progressiveLines.push(line);
      }
    }
    const flatGroups: { month: string; group: DeclarationLine[]; net: DecimalValue }[] = [];
    for (const month of [...flatByMonth.keys()].sort()) {
      const group = flatByMonth.get(month) as DeclarationLine[];
      const net = group.reduce((acc, l) => acc.plus(l.pit), zero());
      // A correction carried in a later month refunds tax withheld earlier; collect it before checking totalPit <= 0 so a fully refunded employee still has the refund month named.
      if (net.lt(0)) refunds.push(`${person.name}: tháng ${month} có điều chỉnh hoàn thuế ${fixed(net.abs())}`);
      flatGroups.push({ month, group, net });
    }
    // A certificate is for tax actually withheld in the year, net of corrections: a refunded or never withheld person has nothing to certify.
    if (totalPit.lte(0)) continue;
    // Whoever the finalization schedule takes (the same rule as the annual document) is not given a certificate.
    if (annualExclusionFor(person, input.year, mine, modeOf) === null) {
      authorized.push(person);
      continue;
    }
    if (progressiveLines.length > 0 && progressiveLines.reduce((acc, l) => acc.plus(l.pit), zero()).gt(0)) {
      const months = progressiveLines.map((l) => l.month).sort();
      certified.add(person.employeeId);
      rows.push(mk(person, `${months[0]} đến ${months.at(-1)}`, progressiveLines, person.taxCode ? '' : 'Thiếu mã số thuế'));
    }
    for (const { month, group, net } of flatGroups) {
      if (net.gt(0)) {
        certified.add(person.employeeId);
        const note = nonResidentMonths.has(month) ? 'Khấu trừ 20% (cá nhân không cư trú)' : 'Khấu trừ 10% theo từng lần chi trả';
        rows.push(mk(person, month, group, note));
      }
    }
  }
  rows.forEach((row, index) => {
    row.seq = String(index + 1);
  });
  const certificates: DeclarationSheet = {
    name: '03-TNCN',
    title: `Dữ liệu chứng từ khấu trừ thuế thu nhập cá nhân năm ${input.year}`,
    columns: [
      { key: 'seq', header: 'STT', kind: 'count' },
      { key: 'name', header: 'Họ và tên người nộp thuế', kind: 'text' },
      { key: 'taxCode', header: 'Mã số thuế', kind: 'text' },
      { key: 'identityNumber', header: 'Số định danh cá nhân', kind: 'text' },
      { key: 'address', header: 'Địa chỉ', kind: 'text' },
      { key: 'period', header: 'Thời điểm trả thu nhập', kind: 'text' },
      { key: 'gross', header: 'Tổng thu nhập đã trả', kind: 'money' },
      { key: 'exempt', header: 'Thu nhập được miễn', kind: 'money' },
      { key: 'taxable', header: 'Tổng thu nhập chịu thuế', kind: 'money' },
      { key: 'insurance', header: 'Bảo hiểm bắt buộc đã trừ', kind: 'money' },
      { key: 'deductions', header: 'Giảm trừ gia cảnh và hưu trí tự nguyện', kind: 'money' },
      { key: 'assessable', header: 'Thu nhập tính thuế', kind: 'money' },
      { key: 'pit', header: 'Số thuế đã khấu trừ', kind: 'money' },
      { key: 'note', header: 'Ghi chú', kind: 'text' },
    ],
    rows,
  };
  const skipped: DeclarationSheet = {
    name: 'Không cấp chứng từ',
    title: 'Người lao động không cấp chứng từ vì đã ủy quyền quyết toán',
    columns: [
      { key: 'seq', header: 'STT', kind: 'count' },
      { key: 'name', header: 'Họ và tên', kind: 'text' },
      { key: 'taxCode', header: 'Mã số thuế', kind: 'text' },
    ],
    rows: authorized.map((p, i) => ({ seq: String(i + 1), name: p.name, taxCode: text(p.taxCode) })),
  };
  const notes = [
    'Chứng từ khấu trừ là chứng từ điện tử ký bằng chữ ký số của đơn vị (mẫu 03/TNCN): Ludy chỉ cung cấp số liệu, không giữ chữ ký số và không phát hành chứng từ.',
    'Địa chỉ của người nộp thuế nhập tay khi lập chứng từ.',
  ];
  const missing = input.approvedMonths ? missingYearMonths(input.year, input.approvedMonths) : [];
  if (missing.length > 0) notes.unshift(`Chưa có bảng lương đã duyệt của tháng ${missing.join(', ')}: số liệu của năm chưa đủ.`);
  const cNote = assessableNote(yearLines);
  if (cNote) notes.push(cNote);
  if (refunds.length > 0) notes.push(`Có điều chỉnh hoàn thuế cần đối chiếu với chứng từ đã cấp: ${refunds.join('; ')}.`);
  const document = documentOf('certificate', `${DECLARATION_NOTICE} dữ liệu chứng từ 03/TNCN năm ${input.year}`, header(input.employer, [{ label: 'Năm', value: String(input.year) }]), [certificates, skipped], notes);
  return { document, certified, authorizers: new Set(authorized.map((p) => p.employeeId)) };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// 01B-HSB: BHXH sickness & maternity benefit claim list for a month
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------

export type Bhxh01BhsbClaimKind = 'sickness_bhxh' | 'maternity_bhxh';

export interface Bhxh01BhsbClaim {
  employeeId: string;
  name: string;
  erased: boolean;
  birthDate: string | null;
  identityNumber: string | null;
  insuranceNumber: string | null;
  claimKind: Bhxh01BhsbClaimKind;
  startOn: string | null;
  endOn: string | null;
  days: string;
  hospitalDischargeOn: string | null;
  bhxhCertificateNo: string | null;
  insuredWage: string | null;
  source: 'request' | 'ledger';
}

export interface Bhxh01BhsbInput {
  month: string;
  employer: DeclarationEmployer;
  claims: readonly Bhxh01BhsbClaim[];
  priorApprovedMonth: string | null;
}

const BHXH_BENEFIT_LABELS: Record<Bhxh01BhsbClaimKind, string> = {
  sickness_bhxh: 'Ốm đau (hưởng BHXH)',
  maternity_bhxh: 'Thai sản (hưởng BHXH)',
};

/**
 * Estimates draft reference BHXH benefit using decimal.js (never JS float arithmetic):
 * - Sickness: 75% * (insuredWage / 24) * days (Law on SI Art. 28)
 * - Maternity: 100% * (insuredWage / 30) * days (Law on SI Art. 39 daily proration reference)
 */
export function estimateBhxhBenefitReference(claimKind: Bhxh01BhsbClaimKind, insuredWage: string | null, days: string): string {
  if (insuredWage === null) return '0';
  const wage = money(insuredWage);
  if (wage.lte(0)) return '0';
  const d = money(days);
  if (d.lte(0)) return '0';
  const raw =
    claimKind === 'sickness_bhxh'
      ? wage.div(24).mul(money('0.75')).mul(d)
      : wage.div(30).mul(d);
  return raw.toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toFixed();
}

export function build01Bhsb(input: Bhxh01BhsbInput): DeclarationDocument {
  const sorted = [...input.claims].sort(
    (a, b) =>
      byName({ name: a.name, employeeId: a.employeeId }, { name: b.name, employeeId: b.employeeId }) ||
      (a.startOn ?? '').localeCompare(b.startOn ?? '') ||
      a.claimKind.localeCompare(b.claimKind),
  );
  let totalBenefit = zero();
  let missingInsurance = 0;
  let missingDischargeDate = 0;
  let missingWage = 0;
  const rows: Record<string, string>[] = sorted.map((c, index) => {
    const benefit = estimateBhxhBenefitReference(c.claimKind, c.insuredWage, c.days);
    totalBenefit = totalBenefit.plus(money(benefit));
    const issues: string[] = [];
    if (!c.erased && !c.insuranceNumber) {
      missingInsurance += 1;
      issues.push('Thiếu mã số BHXH');
    }
    if (!c.erased && !c.hospitalDischargeOn) {
      missingDischargeDate += 1;
      issues.push('Thiếu ngày giấy ra viện / chứng từ');
    }
    if (c.insuredWage === null) {
      missingWage += 1;
      issues.push('Chưa có tiền lương đóng BHXH làm căn cứ');
    }
    if (c.source === 'ledger') {
      issues.push('Nhập từ bảng công/nghỉ phép (chưa có ngày chi tiết từ đơn)');
    }
    return {
      seq: String(index + 1),
      name: c.name,
      birthDate: text(c.birthDate),
      identityNumber: text(c.identityNumber),
      insuranceNumber: text(c.insuranceNumber),
      benefitKind: BHXH_BENEFIT_LABELS[c.claimKind],
      startOn: text(c.startOn),
      endOn: text(c.endOn),
      days: money(c.days).toDecimalPlaces(2).toFixed(),
      hospitalDischargeOn: text(c.hospitalDischargeOn),
      certificateNo: text(c.bhxhCertificateNo),
      insuredWage: c.insuredWage !== null ? fixed(money(c.insuredWage)) : '',
      estimatedBenefit: fixed(money(benefit)),
      note: issues.join('; '),
    };
  });

  const sheet: DeclarationSheet = {
    name: '01B-HSB',
    title: `Danh sách đề nghị giải quyết hưởng chế độ ốm đau, thai sản tháng ${input.month}`,
    columns: [
      { key: 'seq', header: 'STT', kind: 'count' },
      { key: 'name', header: 'Họ và tên', kind: 'text' },
      { key: 'birthDate', header: 'Ngày sinh', kind: 'text' },
      { key: 'identityNumber', header: 'Số định danh cá nhân', kind: 'text' },
      { key: 'insuranceNumber', header: 'Mã số BHXH', kind: 'text' },
      { key: 'benefitKind', header: 'Chế độ đề nghị', kind: 'text' },
      { key: 'startOn', header: 'Từ ngày', kind: 'text' },
      { key: 'endOn', header: 'Đến ngày', kind: 'text' },
      { key: 'days', header: 'Số ngày nghỉ trong kỳ', kind: 'text' },
      { key: 'hospitalDischargeOn', header: 'Ngày giấy ra viện / chứng từ', kind: 'text' },
      { key: 'certificateNo', header: 'Số chứng từ BHXH', kind: 'text' },
      { key: 'insuredWage', header: 'Tiền lương đóng BHXH căn cứ', kind: 'money' },
      { key: 'estimatedBenefit', header: 'Mức hưởng dự kiến tham khảo', kind: 'money' },
      { key: 'note', header: 'Ghi chú kiểm tra', kind: 'text' },
    ],
    rows,
    ...(rows.length > 0 ? { totals: { name: 'Tổng cộng (tham khảo)', estimatedBenefit: fixed(totalBenefit) } } : {}),
  };

  const notes = [
    'Đây là bảng kê nháp theo mẫu 01B-HSB để đơn vị đối chiếu chứng từ (giấy ra viện, giấy chứng nhận nghỉ việc hưởng BHXH, giấy khai sinh) và tự nộp trên Cổng Dịch vụ công BHXH.',
    'Mức hưởng dự kiến chỉ mang tính tham khảo (ốm đau 75%/24 ngày, thai sản 100%/30 ngày); cơ quan BHXH quyết định mức hưởng chính thức theo quá trình đóng.',
  ];
  if (input.priorApprovedMonth) {
    notes.push(`Tiền lương đóng BHXH căn cứ lấy từ bảng lương đã duyệt gần nhất (${input.priorApprovedMonth}) hoặc mức lương hợp đồng hiện hành.`);
  } else {
    notes.push('Chưa có bảng lương đã duyệt tháng liền kề trước đó: mức lương đóng BHXH tham chiếu từ hợp đồng hiện hành nếu có.');
  }
  if (missingInsurance > 0) notes.push(`${missingInsurance} trường hợp chưa có mã số BHXH: cần bổ sung trước khi nộp hồ sơ.`);
  if (missingDischargeDate > 0) notes.push(`${missingDischargeDate} trường hợp chưa có ngày giấy ra viện / chứng từ y tế.`);
  if (missingWage > 0) notes.push(`${missingWage} trường hợp chưa xác định được mức lương đóng BHXH làm căn cứ.`);

  return documentOf(
    '01bhsb',
    `${DECLARATION_NOTICE} 01B-HSB tháng ${input.month}`,
    header(input.employer, [{ label: 'Tháng', value: input.month }]),
    [sheet],
    notes,
  );
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// 20-ĐK-TH-TCT: PIT dependent batch registration worksheet
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------

export interface Dependent20DkRow {
  employeeId: string;
  employeeName: string;
  employeeTaxCode: string | null;
  employeeIdentityNumber: string | null;
  dependentId: string;
  dependentName: string;
  relationship: 'child' | 'spouse' | 'parent' | 'other';
  birthDate: string | null;
  identityNumber: string | null;
  taxCode: string | null;
  registeredOn: string;
  endedOn: string | null;
  erased: boolean;
}

export interface Dependent20DkInput {
  period: string;
  employer: DeclarationEmployer;
  dependents: readonly Dependent20DkRow[];
  pendingRequestCount?: number;
}

const DEPENDENT_RELATION_LABELS: Record<Dependent20DkRow['relationship'], string> = {
  child: 'Con',
  spouse: 'Vợ/chồng',
  parent: 'Cha/mẹ',
  other: 'Khác',
};

export function build20Dkthtct(input: Dependent20DkInput): DeclarationDocument {
  const sorted = [...input.dependents].sort(
    (a, b) =>
      byName({ name: a.employeeName, employeeId: a.employeeId }, { name: b.employeeName, employeeId: b.employeeId }) ||
      a.registeredOn.localeCompare(b.registeredOn) ||
      a.dependentName.localeCompare(b.dependentName, 'vi') ||
      a.dependentId.localeCompare(b.dependentId),
  );
  let missingDepTax = 0;
  let missingDepBirth = 0;
  let missingEmpTax = 0;
  const rows: Record<string, string>[] = sorted.map((d, index) => {
    const issues: string[] = [];
    if (!d.erased && !d.taxCode) {
      missingDepTax += 1;
      issues.push(d.identityNumber ? 'Chưa có MST NPT riêng (có CCCD để đối chiếu)' : 'Thiếu MST và số định danh NPT');
    }
    if (!d.erased && !d.birthDate) {
      missingDepBirth += 1;
      issues.push('Thiếu ngày sinh NPT');
    }
    if (!d.erased && !d.employeeTaxCode) {
      missingEmpTax += 1;
      issues.push('Thiếu MST người nộp thuế');
    }
    return {
      seq: String(index + 1),
      employeeName: d.employeeName,
      employeeTaxCode: text(d.employeeTaxCode),
      employeeIdentityNumber: text(d.employeeIdentityNumber),
      dependentName: d.dependentName,
      birthDate: text(d.birthDate),
      identityNumber: text(d.identityNumber),
      taxCode: text(d.taxCode),
      relationship: DEPENDENT_RELATION_LABELS[d.relationship],
      registeredOn: d.registeredOn,
      endedOn: text(d.endedOn),
      note: issues.join('; '),
    };
  });

  const sheet: DeclarationSheet = {
    name: '20-DK-TH-TCT',
    title: `Bảng tổng hợp đăng ký người phụ thuộc giảm trừ gia cảnh kỳ ${input.period}`,
    columns: [
      { key: 'seq', header: 'STT', kind: 'count' },
      { key: 'employeeName', header: 'Họ và tên người nộp thuế', kind: 'text' },
      { key: 'employeeTaxCode', header: 'MST người nộp thuế', kind: 'text' },
      { key: 'employeeIdentityNumber', header: 'Số định danh người nộp thuế', kind: 'text' },
      { key: 'dependentName', header: 'Họ và tên người phụ thuộc', kind: 'text' },
      { key: 'birthDate', header: 'Ngày sinh NPT', kind: 'text' },
      { key: 'identityNumber', header: 'Số định danh / CCCD NPT', kind: 'text' },
      { key: 'taxCode', header: 'Mã số thuế NPT', kind: 'text' },
      { key: 'relationship', header: 'Quan hệ với NNT', kind: 'text' },
      { key: 'registeredOn', header: 'Giảm trừ từ', kind: 'text' },
      { key: 'endedOn', header: 'Kết thúc giảm trừ', kind: 'text' },
      { key: 'note', header: 'Ghi chú kiểm tra', kind: 'text' },
    ],
    rows,
  };

  const notes = [
    'Đây là bảng kê nháp theo mẫu 20-ĐK-TH-TCT để đơn vị rà soát và tự nộp trên Cổng Thuế điện tử (thuedientu.gdt.gov.vn) hoặc HTKK.',
    'Ludy không lưu trữ ảnh CCCD/giấy khai sinh gốc của người phụ thuộc; chỉ người dùng đã được xác thực mới mở được mã số thuế và số định danh khi xuất bảng kê.',
  ];
  if (missingDepTax > 0) notes.push(`${missingDepTax} người phụ thuộc chưa có mã số thuế riêng trong hồ sơ.`);
  if (missingDepBirth > 0) notes.push(`${missingDepBirth} người phụ thuộc chưa có ngày sinh (cần bổ sung để theo dõi hạn 18 tuổi).`);
  if (missingEmpTax > 0) notes.push(`${missingEmpTax} người nộp thuế chưa có mã số thuế trong hồ sơ.`);
  if ((input.pendingRequestCount ?? 0) > 0) {
    notes.push(`Còn ${input.pendingRequestCount} yêu cầu đăng ký người phụ thuộc do nhân viên gửi đang chờ duyệt trên /hr/employees (chưa đưa vào bảng kê này).`);
  }

  return documentOf(
    '20dkthtct',
    `${DECLARATION_NOTICE} 20-ĐK-TH-TCT kỳ ${input.period}`,
    header(input.employer, [{ label: 'Kỳ', value: input.period }]),
    [sheet],
    notes,
  );
}
