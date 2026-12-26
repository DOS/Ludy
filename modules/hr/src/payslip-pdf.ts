// SPDX-License-Identifier: AGPL-3.0-only
// Stage 40 S40-2 (#11626, docs/plan/payroll.md section 42):
// Deterministic pure-TypeScript PDF 1.7 payslip generator reusing `pdf/writer.ts` + `pdf/fonts.ts`,
// exposed via audited oRPC queries `hr.payroll.line.payslipPdf` (owner/admin) and `hr.self.payslip.pdf`
// (member self-only, strict `is_self_employee` isolation).
// Renders a clean English payslip with currency-formatted amounts and voluntary deductions (ZERO VN
// BHXH/BHYT/BHTN/KPCD/PIT rows) when `localizationPack === 'global'`, while preserving Vietnamese
// Labor Code Art. 95(3) layout for `vn` organizations.
import {
  zHrPayslipRef,
  type HrPayslipPdfResult,
  type LocalizationPack,
} from '@ludy/kernel-contract';
import {
  DomainError,
  defineQuery,
  type QueryDef,
} from '@ludy/kernel-runtime';
import {
  formatPayrollAmount,
  money,
  payrollCurrencyMinorUnits,
} from '@ludy/l10n-vn';
import {
  sanitizeNoEmDash as sanitizeBaseNoEmDash,
  wrapLines,
} from './contract-pdf.ts';
import {
  MANAGERS,
  assertLegalEntityAllowed,
  userOf,
} from './employees.ts';
import {
  LINE_COLUMNS,
  employerName,
  figuresOfLine,
  type StoredLine,
} from './payroll-run.ts';
import { contractFonts, type FontSet } from './pdf/fonts.ts';
import { A4_HEIGHT, A4_WIDTH, PdfDocument, type Rgb, type TextStyle } from './pdf/writer.ts';
import { STAFF_ROLES, resolveSelfEmployee, selfNotLinked } from './self-helpers.ts';

const sanitize = (value: string): string =>
  sanitizeBaseNoEmDash(value).replace(/[\u2013\u2014]/gu, '-');

const LEFT = 48;
const RIGHT = 48;
const TOP = A4_HEIGHT - 48;
const BOTTOM = 58;
const CONTENT_WIDTH = A4_WIDTH - LEFT - RIGHT;

const INK: Rgb = [0.09, 0.1, 0.12];
const MUTED: Rgb = [0.38, 0.41, 0.46];
const RULE: Rgb = [0.76, 0.78, 0.82];
const PANEL_FILL: Rgb = [0.96, 0.97, 0.99];
const ACCENT: Rgb = [0.11, 0.27, 0.56];

const TITLE: TextStyle = { weight: 'bold', size: 16, color: INK };
const SUBTITLE: TextStyle = { weight: 'regular', size: 9.5, color: MUTED };
const SECTION: TextStyle = { weight: 'bold', size: 10.5, color: ACCENT };
const BODY: TextStyle = { weight: 'regular', size: 9.5, color: INK };
const BOLD: TextStyle = { weight: 'bold', size: 9.5, color: INK };
const TOTAL_STYLE: TextStyle = { weight: 'bold', size: 11.5, color: INK };

export interface PayslipPdfDocument {
  lineId: string;
  runId: string;
  month: string;
  status: string;
  workingDays: string;
  currency: string;
  localizationPack: LocalizationPack;
  employerName: string;
  employeeName: string;
  gross: string;
  employeeInsurance: string;
  pit: string;
  net: string;
  breakdown: Record<string, unknown>;
}

const safeSlug = (raw: string, fallback: string): string => {
  const ascii = raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/gu, '')
    .replace(/đ/gu, 'd')
    .replace(/Đ/gu, 'D')
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter(Boolean)
    .join('-');
  return ascii.length > 0 ? ascii.slice(0, 36) : fallback;
};

export function payslipPdfFilename(
  month: string,
  employeeName: string,
  lineId: string,
  localizationPack: LocalizationPack,
): string {
  const safeMonth = month.replace(/[^0-9-]/g, '').slice(0, 7) || 'period';
  const suffix = lineId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8).toLowerCase() || 'slip';
  if (localizationPack === 'global') {
    return `payslip-${safeMonth}-${safeSlug(employeeName, 'employee')}-${suffix}.pdf`;
  }
  return `phieu-luong-${safeMonth}-${safeSlug(employeeName, 'nhan-vien')}-${suffix}.pdf`;
}

export function formatPayslipMoney(raw: string | null | undefined, currency: string): string {
  const code = currency.trim().toUpperCase();
  const minorUnits = payrollCurrencyMinorUnits(code);
  const parsed = money(raw ?? '0');
  const negative = parsed.isNegative();
  const absFormatted = formatPayrollAmount(parsed.abs(), minorUnits);
  const formatted =
    absFormatted === '0' && minorUnits > 0 ? `0.${'0'.repeat(minorUnits)}` : absFormatted;
  const [intPart = '0', fracPart] = formatted.split('.');
  const grouped = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const sign = negative ? '-' : '';
  const numText = fracPart !== undefined ? `${sign}${grouped}.${fracPart}` : `${sign}${grouped}`;
  return `${code} ${numText}`;
}

function asObj(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function isPositiveMoney(value: unknown): value is string {
  if (typeof value !== 'string' || value.trim() === '') return false;
  try {
    return money(value).greaterThan(0);
  } catch {
    return false;
  }
}

class PayslipPdfWriter {
  private readonly pdf: PdfDocument;
  private readonly fonts: FontSet;
  private page;
  private y: number;

  constructor(pdf: PdfDocument, fonts: FontSet) {
    this.pdf = pdf;
    this.fonts = fonts;
    this.page = pdf.addPage();
    this.y = TOP;
  }

  ensureSpace(height: number): void {
    if (this.y - height < BOTTOM) {
      this.page = this.pdf.addPage();
      this.y = TOP;
    }
  }

  gap(points: number): void {
    this.y -= points;
  }

  rule(width = 0.6): void {
    this.ensureSpace(10);
    this.page.line(LEFT, this.y, LEFT + CONTENT_WIDTH, this.y, { width, color: RULE });
    this.y -= 10;
  }

  heading(text: string, style: TextStyle = TITLE, lineHeight = 20): void {
    const cleanText = sanitize(text);
    this.ensureSpace(lineHeight);
    this.page.text(LEFT, this.y, cleanText, style);
    this.y -= lineHeight;
  }

  section(title: string): void {
    this.gap(6);
    this.ensureSpace(20);
    this.page.text(LEFT, this.y, sanitize(title), SECTION);
    this.y -= 14;
    this.rule(0.5);
  }

  row(label: string, value: string, style: TextStyle = BODY): void {
    const cleanLabel = sanitize(label);
    const cleanValue = sanitize(value);
    const valueWidth = this.fonts.measure(cleanValue, style.weight, style.size);
    const maxLabelWidth = Math.max(120, CONTENT_WIDTH - valueWidth - 16);
    const labelLines = wrapLines(this.fonts, cleanLabel, style.weight, style.size, maxLabelWidth);
    const rowHeight = Math.max(1, labelLines.length) * 14;
    this.ensureSpace(rowHeight + 2);
    labelLines.forEach((line, idx) => {
      this.page.text(LEFT, this.y - idx * 14, line, style);
    });
    this.page.text(LEFT + CONTENT_WIDTH - valueWidth, this.y, cleanValue, style);
    this.y -= rowHeight + 2;
  }

  highlightBox(label: string, amount: string): void {
    this.gap(8);
    this.ensureSpace(44);
    const boxHeight = 36;
    const boxY = this.y - boxHeight + 12;
    this.page.rect(LEFT, boxY, CONTENT_WIDTH, boxHeight, {
      fill: PANEL_FILL,
      stroke: ACCENT,
      lineWidth: 0.8,
    });
    const cleanLabel = sanitize(label);
    const cleanAmount = sanitize(amount);
    const amountW = this.fonts.measure(cleanAmount, TOTAL_STYLE.weight, TOTAL_STYLE.size);
    const textY = boxY + 13;
    this.page.text(LEFT + 12, textY, cleanLabel, TOTAL_STYLE);
    this.page.text(LEFT + CONTENT_WIDTH - amountW - 12, textY, cleanAmount, TOTAL_STYLE);
    this.y = boxY - 12;
  }

  footer(text: string): void {
    this.gap(8);
    const lines = wrapLines(this.fonts, sanitize(text), SUBTITLE.weight, SUBTITLE.size, CONTENT_WIDTH);
    for (const line of lines) {
      this.ensureSpace(13);
      this.page.text(LEFT, this.y, line, SUBTITLE);
      this.y -= 13;
    }
  }
}

function renderGlobalEnglishPayslip(doc: PayslipPdfDocument, w: PayslipPdfWriter): void {
  const fmt = (raw: string | null | undefined) => formatPayslipMoney(raw, doc.currency);
  const pay = asObj(doc.breakdown.pay);
  const deductions = asObj(doc.breakdown.deductions);
  const appliedRules = Array.isArray(doc.breakdown.appliedDeductionRules)
    ? doc.breakdown.appliedDeductionRules
    : [];

  w.heading('PAYSLIP', TITLE, 22);
  w.heading(`${doc.employerName}`, BOLD, 15);
  w.heading(`Pay Period: ${doc.month}   |   Currency: ${doc.currency}   |   Status: ${doc.status.toUpperCase()}`, SUBTITLE, 14);
  w.gap(4);
  w.rule(0.8);

  w.section('EMPLOYEE & PERIOD DETAILS');
  w.row('Employee Name', doc.employeeName, BOLD);
  w.row('Pay Period', doc.month);
  w.row('Standard Working Days', doc.workingDays);
  w.row('Settlement Currency', doc.currency);

  w.section('EARNINGS');
  if (pay) {
    w.row('Base Salary', fmt(typeof pay.baseWage === 'string' ? pay.baseWage : doc.gross));
    if (Array.isArray(pay.allowances)) {
      for (const item of pay.allowances) {
        const obj = asObj(item);
        if (obj && isPositiveMoney(obj.paid)) {
          const label = typeof obj.label === 'string' && obj.label.trim() ? obj.label : 'Allowance';
          w.row(`Allowance: ${label}`, fmt(obj.paid));
        }
      }
    }
    if (isPositiveMoney(pay.otherRegularPay)) {
      w.row('Other Regular Pay', fmt(pay.otherRegularPay));
    }
    if (Array.isArray(pay.overtime)) {
      let otTotal = money(0);
      for (const item of pay.overtime) {
        const obj = asObj(item);
        if (obj && typeof obj.pay === 'string') {
          otTotal = otTotal.plus(money(obj.pay));
        }
      }
      if (otTotal.greaterThan(0)) {
        w.row('Overtime Pay', fmt(otTotal.toFixed()));
      }
    }
    if (isPositiveMoney(pay.bonus)) w.row('Bonus', fmt(pay.bonus));
    if (isPositiveMoney(pay.retroPay)) w.row('Retroactive Pay', fmt(pay.retroPay));
    if (isPositiveMoney(pay.kpiCommission)) w.row('Commission / KPI', fmt(pay.kpiCommission));
    if (isPositiveMoney(pay.attendanceBonus)) w.row('Attendance Bonus', fmt(pay.attendanceBonus));
    if (isPositiveMoney(pay.offboardingLeavePayout)) {
      w.row('Unused Leave Payout', fmt(pay.offboardingLeavePayout));
    }
    if (isPositiveMoney(pay.offboardingSeverance)) {
      w.row('Severance Pay', fmt(pay.offboardingSeverance));
    }
  } else {
    w.row('Base Salary', fmt(doc.gross));
  }
  w.rule(0.5);
  w.row('Gross Pay', fmt(doc.gross), BOLD);

  w.section('VOLUNTARY DEDUCTIONS & WITHHOLDING');
  let deductionLineCount = 0;
  let rulesOtherTotal = money(0);
  if (appliedRules.length > 0) {
    for (const item of appliedRules) {
      const obj = asObj(item);
      if (!obj || !isPositiveMoney(obj.amount)) continue;
      const label =
        typeof obj.label === 'string' && obj.label.trim()
          ? obj.label.trim()
          : typeof obj.code === 'string'
            ? obj.code
            : 'Voluntary Deduction';
      w.row(label, `-${fmt(obj.amount)}`);
      deductionLineCount += 1;
      if (obj.kind !== 'withholding_tax') {
        rulesOtherTotal = rulesOtherTotal.plus(money(obj.amount));
      }
    }
  } else if (isPositiveMoney(doc.pit)) {
    w.row('Voluntary Withholding', `-${fmt(doc.pit)}`);
    deductionLineCount += 1;
  }

  if (deductions) {
    if (isPositiveMoney(deductions.advance)) {
      w.row('Salary Advance Recovery', `-${fmt(deductions.advance)}`);
      deductionLineCount += 1;
    }
    if (isPositiveMoney(deductions.damage)) {
      w.row('Damage Recovery', `-${fmt(deductions.damage)}`);
      deductionLineCount += 1;
    }
    const otherDec = typeof deductions.other === 'string' ? money(deductions.other) : money(0);
    const remainingOther = otherDec.minus(rulesOtherTotal);
    if (remainingOther.greaterThan(0)) {
      w.row('Other Deductions', `-${fmt(remainingOther.toFixed())}`);
      deductionLineCount += 1;
    }
  }

  if (deductionLineCount === 0) {
    w.row('No deductions applied', fmt('0'));
  }

  if (pay && isPositiveMoney(pay.expenseReimbursement)) {
    w.section('REIMBURSEMENTS');
    w.row('Expense Reimbursement', fmt(pay.expenseReimbursement));
  }

  w.highlightBox('NET PAY', fmt(doc.net));
  w.footer(
    `Generated by Ludy Payroll (Global Mode). All amounts are shown in ${doc.currency}. Voluntary deductions follow organization-configured rules.`,
  );
}

export interface PayslipItemizedRows {
  earnings: Array<{ label: string; amount: string }>;
  deductions: Array<{ label: string; amount: string }>;
  reimbursements: Array<{ label: string; amount: string }>;
}

export function buildVietnamPayslipRows(doc: PayslipPdfDocument): PayslipItemizedRows {
  const pay = asObj(doc.breakdown.pay);
  const deductions = asObj(doc.breakdown.deductions);
  const earnings: Array<{ label: string; amount: string }> = [];
  const deductionRows: Array<{ label: string; amount: string }> = [];
  const reimbursements: Array<{ label: string; amount: string }> = [];

  if (pay) {
    const baseWage = typeof pay.baseWage === 'string' ? pay.baseWage : doc.gross;
    earnings.push({ label: 'Lương cơ bản thực hưởng', amount: baseWage });
    if (Array.isArray(pay.allowances)) {
      for (const item of pay.allowances) {
        const obj = asObj(item);
        if (obj && isPositiveMoney(obj.paid)) {
          const label = typeof obj.label === 'string' && obj.label.trim() ? obj.label.trim() : 'Phụ cấp';
          earnings.push({ label: `Phụ cấp: ${label}`, amount: obj.paid });
        }
      }
    }
    if (isPositiveMoney(pay.otherRegularPay)) {
      earnings.push({ label: 'Thu nhập thường xuyên khác', amount: pay.otherRegularPay });
    }
    if (Array.isArray(pay.overtime)) {
      let otTotal = money(0);
      for (const item of pay.overtime) {
        const obj = asObj(item);
        if (obj && typeof obj.pay === 'string') {
          otTotal = otTotal.plus(money(obj.pay));
        }
      }
      if (otTotal.greaterThan(0)) {
        earnings.push({ label: 'Tiền làm thêm giờ', amount: otTotal.toFixed() });
      }
    }
    const nightWork = asObj(pay.nightWork);
    if (nightWork && isPositiveMoney(nightWork.pay)) {
      earnings.push({ label: 'Phụ cấp làm việc ban đêm', amount: nightWork.pay });
    }
    if (isPositiveMoney(pay.bonus)) earnings.push({ label: 'Thưởng', amount: pay.bonus });
    if (isPositiveMoney(pay.retroPay)) earnings.push({ label: 'Truy lĩnh lương', amount: pay.retroPay });
    if (isPositiveMoney(pay.kpiCommission)) earnings.push({ label: 'Hoa hồng / KPI', amount: pay.kpiCommission });
    if (isPositiveMoney(pay.attendanceBonus)) earnings.push({ label: 'Thưởng chuyên cần', amount: pay.attendanceBonus });
    if (isPositiveMoney(pay.offboardingLeavePayout)) {
      earnings.push({ label: 'Thanh toán phép năm chưa nghỉ', amount: pay.offboardingLeavePayout });
    }
    if (isPositiveMoney(pay.offboardingSeverance)) {
      earnings.push({ label: 'Trợ cấp thôi việc / mất việc', amount: pay.offboardingSeverance });
    }
    if (isPositiveMoney(pay.expenseReimbursement)) {
      reimbursements.push({ label: 'Hoàn ứng chi phí công tác / nhân sự', amount: pay.expenseReimbursement });
    }
  } else {
    earnings.push({ label: 'Lương cơ bản thực hưởng', amount: doc.gross });
  }

  deductionRows.push({ label: 'Bảo hiểm bắt buộc (NLĐ)', amount: doc.employeeInsurance });
  deductionRows.push({ label: 'Thuế TNCN khấu trừ', amount: doc.pit });
  if (deductions) {
    const hasSplit =
      isPositiveMoney(deductions.advance) ||
      isPositiveMoney(deductions.damage) ||
      isPositiveMoney(deductions.other);
    if (hasSplit) {
      if (isPositiveMoney(deductions.advance)) {
        deductionRows.push({ label: 'Khấu trừ tạm ứng lương', amount: deductions.advance });
      }
      if (isPositiveMoney(deductions.damage)) {
        deductionRows.push({ label: 'Khấu trừ bồi thường thiệt hại', amount: deductions.damage });
      }
      if (isPositiveMoney(deductions.other)) {
        deductionRows.push({ label: 'Khấu trừ khác', amount: deductions.other });
      }
    } else if (isPositiveMoney(deductions.total)) {
      deductionRows.push({ label: 'Tạm ứng & khấu trừ khác', amount: deductions.total });
    }
  }

  return { earnings, deductions: deductionRows, reimbursements };
}

function renderVietnamPayslip(doc: PayslipPdfDocument, w: PayslipPdfWriter): void {
  const fmt = (raw: string | null | undefined) => formatPayslipMoney(raw, doc.currency);
  const itemized = buildVietnamPayslipRows(doc);

  w.heading('PHIẾU LƯƠNG', TITLE, 22);
  w.heading(`${doc.employerName}`, BOLD, 15);
  w.heading(`Kỳ lương: ${doc.month}   |   Tiền tệ: ${doc.currency}   |   Trạng thái: ${doc.status}`, SUBTITLE, 14);
  w.gap(4);
  w.rule(0.8);

  w.section('THÔNG TIN NHÂN VIÊN');
  w.row('Họ và tên', doc.employeeName, BOLD);
  w.row('Kỳ lương', doc.month);
  w.row('Ngày công chuẩn', doc.workingDays);

  w.section('THU NHẬP');
  for (const row of itemized.earnings) {
    w.row(row.label, fmt(row.amount));
  }
  w.rule(0.5);
  w.row('Tổng thu nhập gộp (Gross)', fmt(doc.gross), BOLD);

  w.section('KHẤU TRỪ');
  for (const row of itemized.deductions) {
    w.row(row.label, `-${fmt(row.amount)}`);
  }

  if (itemized.reimbursements.length > 0) {
    w.section('HOÀN ỨNG CHI PHÍ');
    for (const row of itemized.reimbursements) {
      w.row(row.label, fmt(row.amount));
    }
  }

  w.highlightBox('THỰC LĨNH (NET)', fmt(doc.net));
  w.footer('Phiếu lương chi tiết theo Điều 95 Bộ luật Lao động. Được tạo tự động bởi Ludy Payroll.');
}

export function renderPayslipPdf(
  doc: PayslipPdfDocument,
  fonts: FontSet = contractFonts(),
): Uint8Array {
  const title =
    doc.localizationPack === 'global'
      ? `Payslip ${doc.month} - ${doc.employeeName}`
      : `Phiếu lương ${doc.month} - ${doc.employeeName}`;
  const pdf = new PdfDocument(fonts, {
    title: sanitize(title),
    author: sanitize(doc.employerName),
    subject: sanitize(`${doc.month} (${doc.currency})`),
  });
  const writer = new PayslipPdfWriter(pdf, fonts);
  if (doc.localizationPack === 'global') {
    renderGlobalEnglishPayslip(doc, writer);
  } else {
    renderVietnamPayslip(doc, writer);
  }
  return pdf.toBytes();
}

export const linePayslipPdf = defineQuery({
  name: 'hr.payroll.line.payslipPdf',
  input: zHrPayslipRef,
  access: MANAGERS,
  sensitive: true,
  target: (input: { lineId: string }) => ({ type: 'hr.payroll_line', id: input.lineId }),
  auditDetail: () => ({ kind: 'payslip_pdf' }),
  handler: async (ctx, input): Promise<HrPayslipPdfResult> => {
    userOf(ctx.actor);
    const line = await ctx.trx
      .selectFrom('ludy_hr.payroll_line')
      .select([...LINE_COLUMNS, 'run_id', 'breakdown'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.lineId)
      .executeTakeFirst();
    if (!line) throw new DomainError('HR_LINE_NOT_FOUND', 404, 'Không tìm thấy dòng lương này');
    if (line.kind !== 'pay' || line.status !== 'calculated' || line.breakdown === null) {
      throw new DomainError(
        'HR_NO_PAYSLIP',
        422,
        'Dòng này chưa có phiếu lương (chưa tính được hoặc là dòng điều chỉnh)',
      );
    }
    const run = await ctx.trx
      .selectFrom('ludy_hr.payroll_run')
      .select(['id', 'legal_entity_id', 'month', 'status', 'working_days', 'currency', 'localization_pack'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', line.run_id)
      .executeTakeFirstOrThrow();
    await assertLegalEntityAllowed(ctx, run.legal_entity_id);
    const employee = await ctx.trx
      .selectFrom('ludy_hr.payroll_employee')
      .select(['display_name'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', line.employee_id)
      .executeTakeFirstOrThrow();
    const figures = figuresOfLine(line as StoredLine);
    if (!figures) throw new DomainError('HR_NO_PAYSLIP', 422, 'Dòng này chưa có phiếu lương');

    const companyName = await employerName(ctx, run.legal_entity_id);
    const bytes = renderPayslipPdf({
      lineId: line.id,
      runId: run.id,
      month: run.month,
      status: run.status,
      workingDays: run.working_days,
      currency: run.currency,
      localizationPack: run.localization_pack,
      employerName: companyName,
      employeeName: employee.display_name,
      gross: figures.gross,
      employeeInsurance: figures.employeeInsurance,
      pit: figures.pit,
      net: figures.net,
      breakdown: line.breakdown as Record<string, unknown>,
    });

    return {
      lineId: line.id,
      runId: run.id,
      month: run.month,
      currency: run.currency,
      localizationPack: run.localization_pack,
      filename: payslipPdfFilename(run.month, employee.display_name, line.id, run.localization_pack),
      contentType: 'application/pdf',
      pdfBase64: Buffer.from(bytes).toString('base64'),
    };
  },
});

export const selfPayslipPdf = defineQuery({
  name: 'hr.self.payslip.pdf',
  input: zHrPayslipRef,
  access: STAFF_ROLES,
  sensitive: true,
  target: (input: { lineId: string }) => ({ type: 'hr.payroll_line', id: input.lineId }),
  auditDetail: () => ({ kind: 'self_payslip_pdf' }),
  handler: async (ctx, input): Promise<HrPayslipPdfResult> => {
    const callerUserId = userOf(ctx.actor);
    const emp = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);
    if (!emp) throw selfNotLinked();

    const line = await ctx.trx
      .selectFrom('ludy_hr.payroll_line')
      .select([...LINE_COLUMNS, 'run_id', 'breakdown'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.lineId)
      .where('employee_id', '=', emp.id)
      .executeTakeFirst();
    if (!line) throw new DomainError('HR_LINE_NOT_FOUND', 404, 'Không tìm thấy phiếu lương này');
    if (line.kind !== 'pay' || line.status !== 'calculated' || line.breakdown === null) {
      throw new DomainError('HR_NO_PAYSLIP', 422, 'Dòng này chưa có phiếu lương');
    }

    const run = await ctx.trx
      .selectFrom('ludy_hr.payroll_run')
      .select(['id', 'legal_entity_id', 'month', 'status', 'working_days', 'currency', 'localization_pack'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', line.run_id)
      .where('status', 'in', ['approved', 'paid', 'closed'])
      .executeTakeFirst();
    if (!run) throw new DomainError('HR_LINE_NOT_FOUND', 404, 'Không tìm thấy phiếu lương đã duyệt này');

    const figures = figuresOfLine(line as StoredLine);
    if (!figures) throw new DomainError('HR_NO_PAYSLIP', 422, 'Dòng này chưa có phiếu lương');

    const companyName = await employerName(ctx, run.legal_entity_id);
    const bytes = renderPayslipPdf({
      lineId: line.id,
      runId: run.id,
      month: run.month,
      status: run.status,
      workingDays: run.working_days,
      currency: run.currency,
      localizationPack: run.localization_pack,
      employerName: companyName,
      employeeName: emp.display_name,
      gross: figures.gross,
      employeeInsurance: figures.employeeInsurance,
      pit: figures.pit,
      net: figures.net,
      breakdown: line.breakdown as Record<string, unknown>,
    });

    return {
      lineId: line.id,
      runId: run.id,
      month: run.month,
      currency: run.currency,
      localizationPack: run.localization_pack,
      filename: payslipPdfFilename(run.month, emp.display_name, line.id, run.localization_pack),
      contentType: 'application/pdf',
      pdfBase64: Buffer.from(bytes).toString('base64'),
    };
  },
});

// oxlint-disable-next-line typescript/no-explicit-any -- matches Runtime.register() query collection shape.
export const hrPayslipPdfQueries: QueryDef<any, any>[] = [linePayslipPdf, selfPayslipPdf];
