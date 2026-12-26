// SPDX-License-Identifier: AGPL-3.0-only
// The monthly pay run of the HR module (issue #2531, docs/plan/payroll.md sections 6.2 and 6.3, ADR-0046): a run is one month of one legal entity, with a line per person. A line holds
// the month's inputs (typed, or copied from last month where they recur) and the figures and breakdown the calculator of @ludy/l10n-vn produced from them, stored as facts. A draft run
// changes; an approved one never does (a correction is an adjustment line in a later run). Owners and admins only, and every read is a sensitive query.
import { z } from 'zod';
import { zAccountCode, zCashVoucherProposal, zId, zJournalVoucherProposal, zLocalDate, zLocalizationPack } from './schemas.ts';
import {
  HR_LEAVE_CATEGORIES,
  leaveBaselineMeetsCategoryFloor,
  zHrAnnualLeaveBaseline,
  zHrLaborRuleRef,
} from './hr.ts';
import { HR_VN_BANK_PRESET_CODES, type HrVnBankPresetCode } from './hr-bank-template.ts';

export const HR_RUN_STATUSES = ['draft', 'approved', 'paid', 'closed'] as const;
export type HrRunStatus = (typeof HR_RUN_STATUSES)[number];
export const HR_LINE_KINDS = ['pay', 'adjustment'] as const;
export type HrLineKind = (typeof HR_LINE_KINDS)[number];
export const HR_LINE_STATUSES = ['calculated', 'refused'] as const;
export type HrLineStatus = (typeof HR_LINE_STATUSES)[number];
export const HR_OVERTIME_DAY_KINDS = ['normal_day', 'weekly_rest_day', 'holiday'] as const;
export type HrOvertimeDayKind = (typeof HR_OVERTIME_DAY_KINDS)[number];
export const HR_ALLOWANCE_TYPES = ['meal_cash', 'other'] as const;
export type HrAllowanceType = (typeof HR_ALLOWANCE_TYPES)[number];
const HR_PAYROLL_ALLOWANCE_CODES = ['lunch', 'phone', 'transport', 'uniform', 'housing', 'responsibility', 'other'] as const;
export type HrPayrollAllowanceCode = (typeof HR_PAYROLL_ALLOWANCE_CODES)[number];
const HR_PAYROLL_ALLOWANCE_CALC_BASES = ['flat_monthly', 'per_worked_day'] as const;
export const HR_DEDUCTION_KINDS = ['damage', 'other'] as const;
export type HrDeductionKind = (typeof HR_DEDUCTION_KINDS)[number];

// The working days of a month when the person names none: six days a week, the usual count of a small Vietnamese employer. The sheet shows it and changing it recalculates.
export const HR_DEFAULT_WORKING_DAYS = '26';

// The inputs of a month's line that recur from one month to the next, copied when a month is opened; every other input starts empty.
export const HR_RECURRING_INPUTS = [
  'allowances',
  'otherRegularPay',
  'voluntaryPension',
  'commitment',
  'insured',
  'contractTermMonths',
  'withholdingRequested',
  'leaveCategory',
  'standardAnnualDays',
] as const;

export const zHrMonth = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'YYYY-MM');
// Days in whole or half units (unpaid leave, days not employed, the working days of the month) and hours of overtime: decimal strings, never JS numbers.
export const zHrDays = z.string().regex(/^\d{1,2}(\.\d)?$/, 'days');
export const zHrBhxhDays = z.string().regex(/^\d{1,2}(\.\d{1,2})?$/, 'bhxh days');
export const zHrHours = z.string().regex(/^\d{1,3}(\.\d{1,2})?$/, 'hours');
export const zHrWorkUnits = z.string().regex(/^\d{1,7}(\.\d{1,2})?$/, 'units');
const zHrOvertimeEntry = z.strictObject({ dayKind: z.enum(HR_OVERTIME_DAY_KINDS), night: z.boolean(), hours: zHrHours });
// A signed amount of an adjustment line (up to 4 decimals for KWD/BHD/CLF; per-currency scale checked at command layer).
export const zHrSignedAmount = z.string().regex(/^-?\d{1,16}(\.\d{1,4})?$/, 'signed decimal string');
// A non-negative payroll input amount (up to 4 decimals for multi-currency support such as KWD/BHD/CLF).
export const zHrPayrollAmount = z.string().regex(/^\d{1,16}(\.\d{1,4})?$/, 'decimal string');
const zLabel = z.string().trim().min(1).max(100);
const zAllowanceItemLabel = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .refine((v) => !v.includes('\u0000'), 'no NUL character');

const zHrPayrollInputsObject = z.strictObject({
  // What recurs (copied from last month): the allowances with whether the contract names them with an amount, other regular pay, the voluntary pension, the commitment form,
  // whether the person is insured (null: by the contract type), the term of a fixed-term contract in months, the person's request for withholding below the threshold,
  // and the employee's statutory/contractual annual leave baseline for annual_leave_exceeded checks.
  allowances: z
    .array(
      z.strictObject({
        label: zAllowanceItemLabel,
        amount: zHrPayrollAmount,
        type: z.enum(HR_ALLOWANCE_TYPES),
        namedInContract: z.boolean(),
        code: z.enum(HR_PAYROLL_ALLOWANCE_CODES).optional(),
        exemptAmount: zHrPayrollAmount.optional(),
        calcBasis: z.enum(HR_PAYROLL_ALLOWANCE_CALC_BASES).optional(),
        prorateWithBase: z.boolean().optional(),
      }),
    )
    .max(20)
    .default([]),
  allowancesFromCatalog: z.boolean().nullable().optional(),
  otherRegularPay: zHrPayrollAmount.default('0'),
  voluntaryPension: zHrPayrollAmount.default('0'),
  commitment: z.boolean().default(false),
  insured: z.boolean().nullable().default(null),
  contractTermMonths: z.number().int().min(1).max(36).nullable().default(null),
  withholdingRequested: z.boolean().default(false),
  leaveCategory: z.enum(HR_LEAVE_CATEGORIES).default('standard'),
  standardAnnualDays: zHrAnnualLeaveBaseline.nullable().default(null),
  // What changed this month. `unpaidLeaveFromLedger` records whether `unpaidLeaveDays` was populated by `hr.payroll.run.sync_leave`
  // (`true` = synced from ledger, `false` = manual/imported, `null` = pre-upgrade row whose provenance has not been stamped yet).
  // `unpaidLeaveManualOverride` distinguishes an explicit manual edit/waiver (including `'0'`) from untouched `false`/`'0'` lines.
  unpaidLeaveDays: zHrDays.default('0'),
  unpaidLeaveFromLedger: z.boolean().nullable().default(null),
  unpaidLeaveManualOverride: z.boolean().optional(),
  attendanceWorkedDays: zHrBhxhDays.nullable().optional(),
  daysNotEmployed: zHrDays.default('0'),
  workedHours: zHrHours.nullable().default(null),
  pieceCount: zHrWorkUnits.nullable().default(null),
  sicknessBhxhDays: zHrBhxhDays.default('0'),
  sicknessBhxhFromLedger: z.boolean().nullable().default(null),
  maternityBhxhDays: zHrBhxhDays.default('0'),
  maternityBhxhFromLedger: z.boolean().nullable().default(null),
  overtime: z.array(zHrOvertimeEntry).max(30).default([]),
  overtimeFromRequests: z.boolean().nullable().default(null),
  nightHours: zHrHours.default('0'),
  bonus: zHrPayrollAmount.default('0'),
  attendanceBonus: zHrPayrollAmount.optional(),
  attendanceBonusFromPolicy: z.boolean().nullable().optional(),
  kpiCommission: zHrPayrollAmount.optional(),
  kpiCommissionFromEntries: z.boolean().nullable().optional(),
  offboardingLeavePayout: zHrPayrollAmount.optional(),
  offboardingSeverance: zHrPayrollAmount.optional(),
  retroPay: zHrPayrollAmount.default('0'),
  retroPayFromAdjustments: z.boolean().nullable().default(null),
  expenseReimbursement: zHrPayrollAmount.default('0'),
  expenseReimbursementFromExpenses: z.boolean().nullable().default(null),
  advance: zHrPayrollAmount.default('0'),
  advanceFromRequests: z.boolean().nullable().default(null),
  offsetDeduction: zHrPayrollAmount.default('0'),
  offsetFromAdjustments: z.boolean().nullable().default(null),
  deductions: z.array(z.strictObject({ label: zLabel, kind: z.enum(HR_DEDUCTION_KINDS), amount: zHrPayrollAmount })).max(20).default([]),
});

export const zHrPayrollInputs = zHrPayrollInputsObject.refine(
  (v) => v.standardAnnualDays === null || leaveBaselineMeetsCategoryFloor(v.leaveCategory, v.standardAnnualDays),
  { message: 'standardAnnualDays cannot be below the statutory minimum for leaveCategory', path: ['standardAnnualDays'] },
);
export type HrPayrollInputs = z.output<typeof zHrPayrollInputs>;
export type HrPayrollInputsInput = z.input<typeof zHrPayrollInputs>;

const zHrLineInputsEdit = zHrPayrollInputsObject
  .extend({
    contractTermMonths: z.number().int().min(1).max(36).nullable().optional(),
    leaveCategory: z.enum(HR_LEAVE_CATEGORIES).optional(),
    standardAnnualDays: zHrAnnualLeaveBaseline.nullable().optional(),
    unpaidLeaveDays: zHrDays.optional(),
    unpaidLeaveFromLedger: z.boolean().nullable().optional(),
    unpaidLeaveManualOverride: z.boolean().optional(),
    workedHours: zHrHours.nullable().optional(),
    pieceCount: zHrWorkUnits.nullable().optional(),
    sicknessBhxhDays: zHrBhxhDays.optional(),
    sicknessBhxhFromLedger: z.boolean().nullable().optional(),
    maternityBhxhDays: zHrBhxhDays.optional(),
    maternityBhxhFromLedger: z.boolean().nullable().optional(),
    overtime: z.array(zHrOvertimeEntry).max(30).optional(),
    overtimeFromRequests: z.boolean().nullable().optional(),
    retroPay: zHrPayrollAmount.optional(),
    retroPayFromAdjustments: z.boolean().nullable().optional(),
    expenseReimbursement: zHrPayrollAmount.optional(),
    expenseReimbursementFromExpenses: z.boolean().nullable().optional(),
    advance: zHrPayrollAmount.optional(),
    advanceFromRequests: z.boolean().nullable().optional(),
    offsetDeduction: zHrPayrollAmount.optional(),
    offsetFromAdjustments: z.boolean().nullable().optional(),
  })
  .refine(
    (v) =>
      v.standardAnnualDays === null ||
      v.standardAnnualDays === undefined ||
      leaveBaselineMeetsCategoryFloor(v.leaveCategory ?? 'standard', v.standardAnnualDays),
    { message: 'standardAnnualDays cannot be below the statutory minimum for leaveCategory', path: ['standardAnnualDays'] },
  );

export const zHrRunOpen = z.strictObject({ month: zHrMonth, workingDays: zHrDays.optional(), legalEntityId: zId.optional() });
export type HrRunOpen = z.infer<typeof zHrRunOpen>;
export const zHrRunRef = z.strictObject({ runId: zId });
export type HrRunRef = z.infer<typeof zHrRunRef>;
// Sync approved Stage 6B salary advances and retro/offset adjustments into a draft run; optional resetManualOverridesForLineId explicitly clears manual overrides on one line.
export const zHrRunSyncStage6b = z.strictObject({
  runId: zId,
  resetManualOverridesForLineId: zId.optional(),
});
export type HrRunSyncStage6b = z.infer<typeof zHrRunSyncStage6b>;
// Recalculate every line of a draft from the employment terms and dependents as they are now (and add a person hired since); optionally with other working days.
export const zHrRunRecalculate = z.strictObject({ runId: zId, workingDays: zHrDays.optional() });
export type HrRunRecalculate = z.infer<typeof zHrRunRecalculate>;
export const zHrLineInputsSet = z.strictObject({ lineId: zId, inputs: zHrLineInputsEdit });
export type HrLineInputsSet = z.input<typeof zHrLineInputsSet>;
// Batch-update timekeeping fields on a draft run's pay lines while preserving allowances, bonuses, advances, deductions, and recurring terms.
export const zHrRunImportTimekeeping = z.strictObject({
  runId: zId,
  rows: z
    .array(
      z.strictObject({
        lineId: zId,
        unpaidLeaveDays: zHrDays,
        daysNotEmployed: zHrDays,
        nightHours: zHrHours,
        overtime: z.array(zHrOvertimeEntry).max(30).default([]),
      }),
    )
    .min(1)
    .max(200)
    .refine((rows) => new Set(rows.map((r) => r.lineId)).size === rows.length, { message: 'duplicate lineId' }),
});
export type HrRunImportTimekeeping = z.input<typeof zHrRunImportTimekeeping>;
// Prorated 13th-month salary preview & batch apply onto draft pay lines' `inputs.bonus` (#3375, plan section 7 & rows 3, 11).
export const zHrWorkedMonths = z.union([
  z.number().finite().min(0).max(12).refine((n) => /^\d+(\.\d{1,2})?$/.test(String(n)), 'workedMonths 0..12 with at most 2 decimals'),
  z.string().trim().regex(/^(?:1[01](?:\.\d{1,2})?|12(?:\.0{1,2})?|[0-9](?:\.\d{1,2})?)$/, 'workedMonths 0..12'),
]);
export type HrWorkedMonths = z.infer<typeof zHrWorkedMonths>;

export const zHrRunThirteenthMonthPreview = z.strictObject({
  runId: zId,
  year: z.number().int().min(2020).max(2100).optional(),
  minDaysForMonth: z.number().int().min(1).max(31).default(15),
  rows: z
    .array(z.strictObject({ lineId: zId, workedMonths: zHrWorkedMonths }))
    .max(200)
    .refine((rows) => new Set(rows.map((r) => r.lineId)).size === rows.length, { message: 'duplicate lineId' })
    .optional(),
});
export type HrRunThirteenthMonthPreview = z.input<typeof zHrRunThirteenthMonthPreview>;

export const zHrThirteenthMonthPreviewRow = z.object({
  lineId: zId,
  employeeId: zId,
  employeeName: z.string(),
  baseWage: z.string(),
  hireDate: z.string(),
  endedOn: z.string().nullable(),
  workedMonths: z.string(),
  amount: z.string(),
  existingBonus: z.string(),
});
export type HrThirteenthMonthPreviewRow = z.infer<typeof zHrThirteenthMonthPreviewRow>;

export const zHrThirteenthMonthPreviewResult = z.object({
  runId: zId,
  currency: z.string().optional(),
  year: z.number().int(),
  minDaysForMonth: z.number().int(),
  rows: z.array(zHrThirteenthMonthPreviewRow),
  totalAmount: z.string(),
  rulesUsed: z.array(zHrLaborRuleRef),
});
export type HrThirteenthMonthPreviewResult = z.infer<typeof zHrThirteenthMonthPreviewResult>;

export const HR_THIRTEENTH_MONTH_MODES = ['replace', 'add'] as const;
export type HrThirteenthMonthMode = (typeof HR_THIRTEENTH_MONTH_MODES)[number];

export const zHrRunApplyThirteenthMonth = z.strictObject({
  runId: zId,
  year: z.number().int().min(2020).max(2100),
  mode: z.enum(HR_THIRTEENTH_MONTH_MODES).default('replace'),
  rows: z
    .array(z.strictObject({ lineId: zId, workedMonths: zHrWorkedMonths }))
    .min(1)
    .max(200)
    .refine((rows) => new Set(rows.map((r) => r.lineId)).size === rows.length, { message: 'duplicate lineId' }),
});
export type HrRunApplyThirteenthMonth = z.input<typeof zHrRunApplyThirteenthMonth>;
// Approving is R3 (a fresh second factor). `fingerprint` is the one the sheet showed: if the figures have changed since, the approval is refused and the person looks again.
// `acceptFlags` says the person has seen the lines whose checks failed (the minimum wage, the cap on deductions, the monthly overtime cap).
export const zHrRunApprove = z.strictObject({ runId: zId, fingerprint: z.string().regex(/^[0-9a-f]{64}$/), acceptFlags: z.boolean().default(false) });
export type HrRunApprove = z.input<typeof zHrRunApprove>;
// The funds an insurance amount is split across (the same five a pay line's breakdown holds): the posting credits each group's payable account.
export const HR_INSURANCE_FUNDS = ['retirement_death', 'sickness_maternity', 'work_accident', 'health', 'unemployment'] as const;
export type HrInsuranceFund = (typeof HR_INSURANCE_FUNDS)[number];
// A signed correction of an approved month, put in a draft run (a later month): the amounts are the differences, net and the employer's cost follow from them. The insurance is split across the
// funds, signed, and the split must add up to the typed insurance totals (the entry is built from it and never guesses); the line takes the cost department of the line it corrects.
export const zHrLineAdjust = z.strictObject({
  runId: zId,
  adjustsRunId: zId,
  employeeId: zId,
  note: z.string().trim().min(1).max(500),
  gross: zHrSignedAmount,
  employeeInsurance: zHrSignedAmount.default('0'),
  employerInsurance: zHrSignedAmount.default('0'),
  unionFee: zHrSignedAmount.default('0'),
  taxableIncome: zHrSignedAmount.default('0'),
  pit: zHrSignedAmount.default('0'),
  funds: z.array(z.strictObject({ fund: z.enum(HR_INSURANCE_FUNDS), employee: zHrSignedAmount, employer: zHrSignedAmount })).max(HR_INSURANCE_FUNDS.length).default([]),
});
export type HrLineAdjust = z.input<typeof zHrLineAdjust>;
export const zHrRunList = z.strictObject({ limit: z.number().int().min(1).max(120).default(24), legalEntityId: zId.optional() });
export type HrRunList = z.input<typeof zHrRunList>;
export const zHrCoworkerAccess = z.strictObject({});
export const zHrPayslipRef = z.strictObject({ lineId: zId });
export type HrPayslipRef = z.infer<typeof zHrPayslipRef>;

// What a command returns: ids and counts, never a figure (idempotency rows keep results).
export const zHrRunWritten = z.object({
  runId: zId,
  lineId: zId.optional(),
  lines: z.number().int().optional(),
  skippedManualOverrideLines: z.number().int().optional(),
});
export type HrRunWritten = z.infer<typeof zHrRunWritten>;

export const zHrRunFigures = z.object({
  gross: z.string(),
  employeeInsurance: z.string(),
  employerInsurance: z.string(),
  unionFee: z.string(),
  taxableIncome: z.string(),
  pit: z.string(),
  net: z.string(),
  employerCost: z.string(),
});
export type HrRunFigures = z.infer<typeof zHrRunFigures>;

export const zHrRunSummary = z.object({
  id: zId,
  legalEntityId: zId,
  month: z.string(),
  status: z.enum(HR_RUN_STATUSES),
  workingDays: z.string(),
  currency: z.string().optional(),
  localizationPack: zLocalizationPack.optional(),
  lines: z.number().int(),
  refused: z.number().int(),
  totals: zHrRunFigures,
  approvedAt: z.string().nullable(),
});
export type HrRunSummary = z.infer<typeof zHrRunSummary>;

// What the calculator's check says (the minimum wage, the cap on deductions), and the flags the sheet raises beside the figures: a failed check, a refused month, a person hired
// or leaving this month (their days not employed are typed by the person).
export const HR_LINE_FLAGS = ['check_minimum_wage', 'check_deduction_cap', 'check_overtime_cap', 'refused', 'new_hire', 'ends_this_month', 'probation_ends_this_month', 'fixed_term_months_missing', 'net_below_minimum', 'severance_check', 'annual_leave_exceeded', 'work_permit_expiring', 'bhxh_suspended_regime', 'non_resident_flat_pit', 'stage6b_manual_override'] as const;
export type HrLineFlag = (typeof HR_LINE_FLAGS)[number];

export const HR_STAGE6B_MANUAL_OVERRIDE_FIELDS = ['advance', 'retroPay', 'expenseReimbursement', 'offsetDeduction'] as const;
export type HrStage6bManualOverrideField = (typeof HR_STAGE6B_MANUAL_OVERRIDE_FIELDS)[number];
export const zHrStage6bManualOverride = z.object({
  field: z.enum(HR_STAGE6B_MANUAL_OVERRIDE_FIELDS),
  lineAmount: z.string(),
  approvedAmount: z.string(),
});
export type HrStage6bManualOverride = z.infer<typeof zHrStage6bManualOverride>;

export const zHrCheck = z.object({ id: z.enum(['minimum_wage', 'deduction_cap', 'overtime_cap']), ok: z.boolean(), actual: z.string(), limit: z.string() });
export type HrCheck = z.infer<typeof zHrCheck>;

export const zHrRuleRef = z.object({ id: z.string(), kind: z.string(), key: z.string(), effectiveFrom: z.string(), status: z.enum(['confirmed', 'commentary']) });
export type HrRuleRef = z.infer<typeof zHrRuleRef>;

// A rule a month rests on, with the text it comes from: what the sheet lists when it blocks an approval.
export const zHrRuleView = zHrRuleRef.extend({ cite: z.string(), confidence: z.enum(['primary', 'gov', 'commentary', 'unverified']) });
export type HrRuleView = z.infer<typeof zHrRuleView>;

export const zHrLineView = z.object({
  id: zId,
  employeeId: zId,
  employeeName: z.string(),
  kind: z.enum(HR_LINE_KINDS),
  status: z.enum(HR_LINE_STATUSES),
  // The calculator's refusal for this person's month, or null.
  refusal: z.string().nullable(),
  inputs: z.record(z.string(), z.unknown()),
  figures: zHrRunFigures.nullable(),
  // The calculator's breakdown (PayrollBreakdown of @ludy/l10n-vn), null for an adjustment and a refused line.
  breakdown: z.record(z.string(), z.unknown()).nullable(),
  checks: z.array(zHrCheck),
  flags: z.array(z.enum(HR_LINE_FLAGS)),
  exceededAnnualDays: z.string().optional(),
  stage6bManualOverrides: z.array(zHrStage6bManualOverride).optional(),
  note: z.string().nullable(),
  // The month an adjustment corrects.
  adjustsMonth: z.string().nullable(),
});
export type HrLineView = z.infer<typeof zHrLineView>;

export const zHrRunSheet = z.object({
  run: z.object({
    id: zId,
    legalEntityId: zId,
    employerName: z.string(),
    month: z.string(),
    status: z.enum(HR_RUN_STATUSES),
    workingDays: z.string(),
    currency: z.string().optional(),
    localizationPack: zLocalizationPack.optional(),
    approvedAt: z.string().nullable(),
  }),
  lines: z.array(zHrLineView),
  totals: zHrRunFigures,
  // The rules the lines used (a draft: as they are now; an approved month: as they were when it was approved), and the ones still `commentary`, which refuse the approval.
  rules: z.array(zHrRuleView),
  blocking: z.array(zHrRuleView),
  // The fingerprint of the figures shown: the approval names it.
  fingerprint: z.string(),
  // Whether an approval would be refused now, and why: nothing to pay, a refused line, a rule still `commentary`. Failed checks do not refuse; they need `acceptFlags`.
  approvable: z.boolean(),
  obstacles: z.array(z.enum(['no_lines', 'refused_lines', 'rules_commentary'])),
});
export type HrRunSheet = z.infer<typeof zHrRunSheet>;

// A payslip of Labor Code Art. 95(3): the period, the pay components, overtime and night pay, each deduction with its amount, the net pay and the employer's name; a view of the
// stored line, never a recomputation. The person prints it as a PDF from the screen.
export const zHrPayslip = z.object({
  lineId: zId,
  runId: zId,
  month: z.string(),
  status: z.enum(HR_RUN_STATUSES),
  currency: z.string().optional(),
  localizationPack: zLocalizationPack.optional(),
  employerName: z.string(),
  employeeName: z.string(),
  figures: zHrRunFigures,
  breakdown: z.record(z.string(), z.unknown()),
  inputs: z.record(z.string(), z.unknown()),
});
export type HrPayslip = z.infer<typeof zHrPayslip>;

// The posting of an approved run (#2532, payroll plan 6.4 and row 18): one proposal per run through the finance proposal path. A person asks for it with the run's id
// (kernel.proposal.request with command `finance.payroll_posting.record`); the server builds every line from the frozen run, so the request carries nothing else. An owner or an admin
// approves it like any posting (R3, four-eyes, fresh second factor).
export const PAYROLL_POSTING_COMMAND = 'finance.payroll_posting.record';
export const PAYROLL_REGIMES = ['tt133', 'tt99', 'us_gaap', 'uk_gaap', 'ifrs_sme'] as const;
export const zHrPostingRequest = z.strictObject({ runId: zId });
export type HrPostingRequest = z.infer<typeof zHrPostingRequest>;
// The proposal (kind finance.journal_voucher, shown as one) with the run it posts, the month, the chart it follows and whether the accountant has confirmed the account map yet.
// Its lines are one per account, never per person: the detail stays on the run.
export const zPayrollPostingProposal = zJournalVoucherProposal.extend({
  payrollRunId: zId,
  month: z.string().regex(/^[0-9]{4}-(0[1-9]|1[0-2])$/),
  regime: z.enum(PAYROLL_REGIMES),
  mapStatus: z.enum(['confirmed', 'commentary']),
});
export type PayrollPostingProposal = z.infer<typeof zPayrollPostingProposal>;

// The payment of an approved run's obligations (#2532, payroll plan 6.4): one voucher (a phiếu chi from the cash box or a giấy báo Nợ from a bank account) for the net pay and one for each
// remittance. A person asks for it with the run, the kind of payment, the date and the account the money moves through (kernel.proposal.request with command
// `finance.payroll_payment.record`); the server builds the lines and the amount from the frozen run, so the request carries nothing else. Ludy never initiates a payment: the voucher records one made.
export const PAYROLL_PAYMENT_COMMAND = 'finance.payroll_payment.record';
export const PAYROLL_PAYMENT_KINDS = ['net_pay', 'insurance', 'union', 'tax'] as const;
export type PayrollPaymentKind = (typeof PAYROLL_PAYMENT_KINDS)[number];
export const zHrPaymentRequest = z.strictObject({
  runId: zId,
  kind: z.enum(PAYROLL_PAYMENT_KINDS),
  type: z.enum(['cash_payment', 'bank_debit']),
  date: zLocalDate,
  cashAccount: zAccountCode,
  // The bank statement line the payment settles (#326, #2385), when it is made from one.
  bankLineId: zId.optional(),
});
export type HrPaymentRequest = z.infer<typeof zHrPaymentRequest>;
// What finance's record command asks the HR module to rebuild before it records the payment (hr.payroll.payment.verify).
export const zHrPaymentVerify = z.strictObject({ runId: zId, kind: z.enum(PAYROLL_PAYMENT_KINDS) });
// What each payment of an approved run comes to (hr.payroll.payment.amounts, #2532): the amount of each kind that is not zero, from the run's totals by cost department (the same function the
// verification reads), so it holds no figure of one person. Finance matches a bank statement line to a payment by this amount; the payment itself is still asked for and approved as any other.
export const HR_PAYMENT_AMOUNTS_RUNS_MAX = 24;
export const zHrPaymentAmounts = z.strictObject({ runIds: z.array(zId).min(1).max(HR_PAYMENT_AMOUNTS_RUNS_MAX) });
export type HrPaymentAmounts = z.infer<typeof zHrPaymentAmounts>;
export interface HrRunPaymentAmounts {
  runId: string;
  month: string;
  // Decimal strings, only the kinds the run owes.
  amounts: Partial<Record<PayrollPaymentKind, string>>;
}
// The proposal (kind finance.cash_voucher, shown as a voucher) with the run it pays, the kind of payment, the month and the chart the run was posted under. It names no person.
export const zPayrollPaymentProposal = zCashVoucherProposal.extend({
  payroll: z.strictObject({ runId: zId, kind: z.enum(PAYROLL_PAYMENT_KINDS), month: z.string().regex(/^[0-9]{4}-(0[1-9]|1[0-2])$/), regime: z.enum(PAYROLL_REGIMES) }),
});
export type PayrollPaymentProposal = z.infer<typeof zPayrollPaymentProposal>;

// The finance coworker on payroll (#2534, plan 6.7). Each call is read-only: it reads the stored run through the audited sensitive queries, asks the model about the pseudonymized sheet
// only (outside any transaction, under the AI budget meter) and answers with checked text, the people's names put back by code. `ai` names the state when there is no text: the sheet,
// the payslips and the exports are complete in every state. The proposals and the notes are for a person to read and accept or edit; nothing here changes a run or presses approve.
export const HR_COWORKER_STATES = ['used', 'off', 'busy', 'budget', 'failed', 'quiet'] as const;
export const zHrCoworkerAsk = z.strictObject({ runId: zId, lang: z.enum(['vi', 'en']).optional() });
export type HrCoworkerAsk = z.infer<typeof zHrCoworkerAsk>;
export const zHrCoworkerPayslipAsk = z.strictObject({ lineId: zId, lang: z.enum(['vi', 'en']).optional() });
export type HrCoworkerPayslipAsk = z.infer<typeof zHrCoworkerPayslipAsk>;
// A finding is what code found (the facts, written by code with the people's names put back), with the model's sentence only when it passed the checks. Once the sheet has been read (AI off,
// out of budget, failed or refused), every anomaly and every signal still comes back; a rate-limited call (`busy`) stops before the sensitive reads and returns an empty list.
const zCoworkerItem = z.object({ id: z.string(), kind: z.string(), employeeId: zId.nullable(), facts: z.string(), text: z.string().nullable() });
export const zHrCoworkerPrepared = z.object({
  ai: z.enum(HR_COWORKER_STATES),
  items: z.array(zCoworkerItem.extend({ field: z.enum(['overtime', 'unpaid_days', 'bonus', 'allowances', 'insured', 'contract', 'none']).nullable() })),
});
export type HrCoworkerPrepared = z.infer<typeof zHrCoworkerPrepared>;
export const zHrCoworkerFlagged = z.object({ ai: z.enum(HR_COWORKER_STATES), items: z.array(zCoworkerItem) });
export type HrCoworkerFlagged = z.infer<typeof zHrCoworkerFlagged>;
export const zHrCoworkerExplained = z.object({ ai: z.enum(HR_COWORKER_STATES), text: z.string().nullable() });
export type HrCoworkerExplained = z.infer<typeof zHrCoworkerExplained>;

// The bank bulk-salary file of an approved run (#2532, payroll plan 6.4): one row per person with the net pay, laid out for the bank's import. Ludy never initiates a payment: it hands the accountant a
// file, and the accountant uploads it to the bank. A generic layout whose columns and order the person picks, cut by bank: one file holds the people whose record names the chosen bank (#2897), and a
// run's people at other banks are in the other files. The people's names and account numbers are in the file and in the query's answer (a sensitive read, audited before the sealed numbers are opened, fresh MFA); the audit row
// of the download holds counts only.
export const HR_BANK_FILE_COLUMNS = ['seq', 'name', 'account', 'bank', 'amount', 'content'] as const;
export type HrBankFileColumn = (typeof HR_BANK_FILE_COLUMNS)[number];
/** The headers of the generic layout (no saved template), in Vietnamese as a bank's import expects them. */
export const HR_BANK_FILE_HEADERS: Record<HrBankFileColumn, string> = { seq: 'STT', name: 'Tên người nhận', account: 'Số tài khoản', bank: 'Ngân hàng', amount: 'Số tiền', content: 'Nội dung' };
// More people than this is refused with a message, never cut short: a file with some people missing must not exist.
export const HR_BANK_FILE_MAX_PEOPLE = 500;
export const HR_BANK_FILE_SCOPES = ['same_bank', 'all_employees'] as const;
export type HrBankFileScope = (typeof HR_BANK_FILE_SCOPES)[number];
export const zHrBankFileQuery = z
  .strictObject({
    runId: zId,
    // The bank the file is for: the CODE of a bank of the list `VN_BANKS` in @ludy/l10n-vn (the download route's `bank` parameter carries it, #2897). In `same_bank` scope, one file holds the people
    // whose record names this bank; in `all_employees` scope, all payable employees are exported with each person's own bank shortName (#8139).
    bankName: z.string().trim().min(1).max(60),
    columns: z
      .array(z.enum(HR_BANK_FILE_COLUMNS))
      .min(1)
      .max(HR_BANK_FILE_COLUMNS.length)
      .refine((list) => new Set(list).size === list.length, 'a column once')
      .optional(),
    // A saved template of the run's legal entity (#2893): the file follows its columns, their order, its headers and its remark text. Mutually exclusive with `columns` and `preset`.
    templateId: zId.optional(),
    // A built-in canonical VN bank preset (#8139). Mutually exclusive with `templateId` and `columns`.
    preset: z.enum(HR_VN_BANK_PRESET_CODES).optional(),
    scope: z.enum(HR_BANK_FILE_SCOPES).default('same_bank'),
  })
  .refine(
    (query) => [query.templateId !== undefined, query.columns !== undefined, query.preset !== undefined].filter(Boolean).length <= 1,
    { message: 'templateId, columns, and preset are mutually exclusive', path: ['columns'] },
  );
export type HrBankFileQuery = z.infer<typeof zHrBankFileQuery>;
export interface HrBankFile {
  runId: string;
  month: string;
  // The code of the bank this file is for (a bank of VN_BANKS); in `same_bank` scope the rows are the people at that bank, and in `all_employees` scope each row's `bank` cell is that employee's own bank short name.
  bankCode: string;
  scope?: HrBankFileScope | undefined;
  preset?: HrVnBankPresetCode | null | undefined;
  columns: HrBankFileColumn[];
  // The header text of each column, in the order of `columns`: the generic headers, a built-in preset's, or the saved template's (user text: a string cell, never a formula).
  headers: string[];
  rows: { seq: string; name: string; account: string; bank: string; amount: string; content: string }[];
  // The total of this file's amounts, a decimal string. The whole run's total (every bank) equals the net pay frozen at approval, which the query checks before it answers.
  total: string;
  // How many people of the run are paid at another bank and so are in another file: a count, never a name (0 in `all_employees` scope).
  otherPeople: number;
}
// Zero-PII count-only bank readiness summary of an approved pay run (#8139).
export const zHrBankFileSummaryQuery = z.strictObject({ runId: zId });
export type HrBankFileSummaryQuery = z.infer<typeof zHrBankFileSummaryQuery>;
export const zHrBankFileSummaryBank = z.strictObject({
  bankCode: z.string(),
  bankShortName: z.string(),
  count: z.number().int().nonnegative(),
});
export const zHrBankFileSummary = z.strictObject({
  runId: zId,
  month: zHrMonth,
  totalPayablePeople: z.number().int().nonnegative(),
  missingAccountCount: z.number().int().nonnegative(),
  missingBankCount: z.number().int().nonnegative(),
  byBank: z.array(zHrBankFileSummaryBank),
});
export type HrBankFileSummary = z.infer<typeof zHrBankFileSummary>;
// The audit command of a downloaded file: a count only, never a name, an account number or an amount. No row, no download.
export const zHrBankFileExport = z.strictObject({ runId: zId, rows: z.number().int().min(1).max(HR_BANK_FILE_MAX_PEOPLE), columns: z.number().int().min(1).max(HR_BANK_FILE_COLUMNS.length) });
export type HrBankFileExport = z.infer<typeof zHrBankFileExport>;

// Where the posting and the payments of an approved pay run stand (#2532), for the card of the month: read from the books and the open proposals by finance, never from a line, so it holds no
// name and no amount. A posting is `none` (not asked for), `pending` (a proposal waits in the Inbox), `posted`, or `reversed` (every posting of the run was reversed and none waits: nothing to pay against until it is posted again, #2931).
// A payment is `none`, `pending` or `recorded`, by kind. `proposalId` is the open proposal of a pending step, so the card can link to it.
export const PAYROLL_SETTLEMENT_POSTING = ['none', 'pending', 'posted', 'reversed'] as const;
export const PAYROLL_SETTLEMENT_PAYMENT = ['none', 'pending', 'recorded'] as const;
export const zPayrollSettlementRef = z.strictObject({ runId: zId });
const zSettlementStep = <T extends readonly [string, ...string[]]>(states: T) => z.strictObject({ status: z.enum(states), proposalId: zId.nullable() });
export const zPayrollSettlement = z.strictObject({
  runId: zId,
  posting: zSettlementStep(PAYROLL_SETTLEMENT_POSTING),
  payments: z.strictObject({
    net_pay: zSettlementStep(PAYROLL_SETTLEMENT_PAYMENT),
    insurance: zSettlementStep(PAYROLL_SETTLEMENT_PAYMENT),
    union: zSettlementStep(PAYROLL_SETTLEMENT_PAYMENT),
    tax: zSettlementStep(PAYROLL_SETTLEMENT_PAYMENT),
  }),
});
export type PayrollSettlement = z.infer<typeof zPayrollSettlement>;

// Continuous pre-lock payroll fluctuation preview and What-Changed diff (#4445, Stage 5E):
// compares a draft run, finalized run, or current-month projected snapshot against the immediately
// preceding approved/paid/closed run of the same legal entity. Read-only, owners and admins only.
export const HR_PAYROLL_PREVIEW_MODES = ['draft_run', 'finalized_run', 'projected'] as const;
export type HrPayrollPreviewMode = (typeof HR_PAYROLL_PREVIEW_MODES)[number];
export const HR_PAYROLL_DIFF_REASONS = [
  'new_hire',
  'terminated',
  'salary_change',
  'leave_change',
  'allowance_change',
  'deduction_change',
  'retro_pay',
  'offset_deduction',
  'expense_reimbursement',
] as const;
export type HrPayrollDiffReason = (typeof HR_PAYROLL_DIFF_REASONS)[number];

const zPreviewTargetRef = {
  runId: zId.optional(),
  month: zHrMonth.optional(),
  legalEntityId: zId.optional(),
};

export const zHrPayrollPreviewDiffAsk = z
  .strictObject({
    ...zPreviewTargetRef,
    includeUnchanged: z.boolean().default(false),
  })
  .refine((v) => v.runId === undefined || (v.month === undefined && v.legalEntityId === undefined), {
    message: 'runId cannot be combined with month or legalEntityId',
    path: ['runId'],
  });
export type HrPayrollPreviewDiffAsk = z.input<typeof zHrPayrollPreviewDiffAsk>;

export const zHrPayrollPreviewLineFigures = z.object({
  gross: z.string(),
  employeeInsurance: z.string(),
  pit: z.string(),
  otherDeductions: z.string(),
  employeeDeductions: z.string(),
  expenseReimbursement: z.string(),
  net: z.string(),
  employerInsurance: z.string(),
  unionFee: z.string(),
  employerStatutory: z.string(),
  employerCost: z.string(),
  taxableIncome: z.string(),
});
export type HrPayrollPreviewLineFigures = z.infer<typeof zHrPayrollPreviewLineFigures>;

export const zHrPayrollPreviewFigures = zHrPayrollPreviewLineFigures.extend({
  headcount: z.number().int(),
});
export type HrPayrollPreviewFigures = z.infer<typeof zHrPayrollPreviewFigures>;

export const zHrPayrollPreviewDeltas = z.object({
  headcountDelta: z.number().int(),
  grossDelta: z.string(),
  employeeInsuranceDelta: z.string(),
  pitDelta: z.string(),
  otherDeductionDelta: z.string(),
  employeeDeductionDelta: z.string(),
  expenseReimbursementDelta: z.string(),
  netDelta: z.string(),
  employerInsuranceDelta: z.string(),
  unionFeeDelta: z.string(),
  employerStatutoryDelta: z.string(),
  employerCostDelta: z.string(),
  taxableIncomeDelta: z.string(),
});
export type HrPayrollPreviewDeltas = z.infer<typeof zHrPayrollPreviewDeltas>;

export const zHrPayrollPreviewEmployeeDiff = z.object({
  employeeId: zId,
  employeeName: z.string(),
  erased: z.boolean(),
  changed: z.boolean(),
  reasons: z.array(z.enum(HR_PAYROLL_DIFF_REASONS)),
  prior: zHrPayrollPreviewLineFigures.nullable(),
  current: zHrPayrollPreviewLineFigures.nullable(),
  grossDelta: z.string(),
  employeeInsuranceDelta: z.string(),
  pitDelta: z.string(),
  otherDeductionDelta: z.string(),
  employeeDeductionDelta: z.string(),
  expenseReimbursementDelta: z.string(),
  netDelta: z.string(),
  employerInsuranceDelta: z.string(),
  unionFeeDelta: z.string(),
  employerStatutoryDelta: z.string(),
  employerCostDelta: z.string(),
  priorLeaveDays: z.string().nullable(),
  currentLeaveDays: z.string().nullable(),
  hasRefused: z.boolean(),
  hasFlags: z.boolean(),
});
export type HrPayrollPreviewEmployeeDiff = z.infer<typeof zHrPayrollPreviewEmployeeDiff>;

export const zHrPayrollPreviewRunInfo = z.object({
  runId: zId.nullable(),
  month: zHrMonth,
  status: z.enum(HR_RUN_STATUSES).nullable(),
  approvedAt: z.string().nullable(),
  headcount: z.number().int(),
  refusedCount: z.number().int(),
  flaggedCount: z.number().int(),
});
export type HrPayrollPreviewRunInfo = z.infer<typeof zHrPayrollPreviewRunInfo>;

export const zHrPayrollPreviewDiff = z.object({
  mode: z.enum(HR_PAYROLL_PREVIEW_MODES),
  legalEntityId: zId,
  legalEntityName: z.string(),
  month: zHrMonth,
  current: zHrPayrollPreviewRunInfo,
  prior: zHrPayrollPreviewRunInfo.nullable(),
  totals: zHrPayrollPreviewFigures,
  priorTotals: zHrPayrollPreviewFigures.nullable(),
  deltas: zHrPayrollPreviewDeltas,
  unchangedCount: z.number().int(),
  rows: z.array(zHrPayrollPreviewEmployeeDiff),
});
export type HrPayrollPreviewDiff = z.infer<typeof zHrPayrollPreviewDiff>;

export const zHrPayrollDiffExplainAsk = z
  .strictObject({
    ...zPreviewTargetRef,
    lang: z.enum(['vi', 'en']).optional(),
  })
  .refine((v) => v.runId === undefined || (v.month === undefined && v.legalEntityId === undefined), {
    message: 'runId cannot be combined with month or legalEntityId',
    path: ['runId'],
  });
export type HrPayrollDiffExplainAsk = z.input<typeof zHrPayrollDiffExplainAsk>;

export const zHrPayrollDiffExplained = z.object({
  ai: z.enum(HR_COWORKER_STATES),
  text: z.string().nullable(),
  deterministicText: z.string(),
});
export type HrPayrollDiffExplained = z.infer<typeof zHrPayrollDiffExplained>;

// Stage 11E (S11-5, #7023): Per-employee payroll VietQR payment codes for Micro-SME runs.
// Non-custodial: Ludy builds standard EMVCo/NAPAS 247 payloads for approved runs only and never initiates transfers.
export const HR_PAYROLL_VIETQR_MAX_PEOPLE = 100;
export const HR_PAYROLL_VIETQR_STATUSES = [
  'ready',
  'missing_account',
  'missing_bank',
  'unsupported_bank_bin',
  'invalid_account_format',
] as const;
export type HrPayrollVietQrStatus = (typeof HR_PAYROLL_VIETQR_STATUSES)[number];

export const zHrPayrollVietQrQuery = z.strictObject({ runId: zId });
export type HrPayrollVietQrQuery = z.infer<typeof zHrPayrollVietQrQuery>;

export const zHrPayrollVietQrItem = z.object({
  employeeId: zId,
  displayName: z.string(),
  bankCode: z.string().nullable(),
  bankShortName: z.string().nullable(),
  napasBin: z.string().nullable(),
  maskedAccount: z.string().nullable(),
  accountNumber: z.string().nullable(),
  amount: z.string(),
  memo: z.string(),
  status: z.enum(HR_PAYROLL_VIETQR_STATUSES),
  qrPayload: z.string().nullable(),
});
export type HrPayrollVietQrItem = z.infer<typeof zHrPayrollVietQrItem>;

export const zHrPayrollVietQrList = z.object({
  runId: zId,
  month: zHrMonth,
  memo: z.string(),
  total: z.string(),
  readyTotal: z.string(),
  readyCount: z.number().int().nonnegative(),
  skippedCount: z.number().int().nonnegative(),
  items: z.array(zHrPayrollVietQrItem),
});
export type HrPayrollVietQrList = z.infer<typeof zHrPayrollVietQrList>;
