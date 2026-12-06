// SPDX-License-Identifier: AGPL-3.0-only
// The payroll declaration exports (issue #2533, payroll plan docs/plan/payroll.md section 6.5, ADR-0046 point 7): the D02-LT of Decision 366, the quarterly figures of 05/KK-TNCN, the
// annual data of 05/QTT-TNCN for staff who authorized the payer, and the withholding certificate data (03/TNCN). The query hands back a document the xlsx file and the print view both render.
// Owners and admins only; a sensitive query (the audit row is written before the sealed identifiers are opened). Nothing is sent, nothing is filed.
import { z } from 'zod';
import { zId, zMoney } from './schemas.ts';

export const HR_DECLARATION_KINDS = ['d02lt', 'kk', 'qtt', 'certificate', '01bhsb', '20dkthtct', 'labor_register', '01pli'] as const;
export type HrDeclarationKind = (typeof HR_DECLARATION_KINDS)[number];

const ISO_DATE = /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

function isValidLaborRegisterDate(period: string): boolean {
  const match = ISO_DATE.exec(period);
  if (!match) return false;
  const year = Number(match[1]);
  if (year < 2020 || year > 2100) return false;
  const month = Number(match[2]);
  const day = Number(match[3]);
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const maxDay = month === 2 && isLeap ? 29 : (DAYS_IN_MONTH[month - 1] ?? 0);
  return day >= 1 && day <= maxDay;
}

// The period by kind: YYYY-MM for D02-LT & 01B-HSB, YYYY-Qn for 05/KK-TNCN, YYYY for annual tax declarations/certificates,
// YYYY or YYYY-MM for 20-DK-TH-TCT, YYYY-MM-DD (2020..2100) for Sổ quản lý lao động, and YYYY-H1, YYYY-H2, or YYYY (2020..2100) for Báo cáo 01/PLI.
const PERIOD: Record<Exclude<HrDeclarationKind, 'labor_register'>, RegExp> = {
  d02lt: /^\d{4}-(0[1-9]|1[0-2])$/,
  kk: /^\d{4}-Q[1-4]$/,
  qtt: /^(20[2-9]\d|2100)$/,
  certificate: /^(20[2-9]\d|2100)$/,
  '01pli': /^(20[2-9]\d|2100)(-H[12])?$/,
  '01bhsb': /^\d{4}-(0[1-9]|1[0-2])$/,
  '20dkthtct': /^(20[2-9]\d|2100)(?:-(0[1-9]|1[0-2]))?$/,
};

export function hrDeclarationPeriodOk(kind: HrDeclarationKind, period: string): boolean {
  if (kind === 'labor_register') return isValidLaborRegisterDate(period);
  return PERIOD[kind].test(period);
}

export const zHrDeclarationQuery = z
  .strictObject({ kind: z.enum(HR_DECLARATION_KINDS), period: z.string().max(10), legalEntityId: zId.optional() })
  .refine((v) => hrDeclarationPeriodOk(v.kind, v.period), { message: 'period does not fit the declaration', path: ['period'] });
export type HrDeclarationQuery = z.infer<typeof zHrDeclarationQuery>;

const zColumn = z.object({ key: z.string(), header: z.string(), kind: z.enum(['text', 'money', 'count']) });
const zSheet = z.object({
  name: z.string(),
  title: z.string(),
  columns: z.array(zColumn),
  rows: z.array(z.record(z.string(), z.string())),
  totals: z.record(z.string(), z.string()).optional(),
});

export const zHrDeclarationDocument = z.object({
  kind: z.enum(HR_DECLARATION_KINDS),
  notice: z.string(),
  notSent: z.string(),
  layout: z.object({ form: z.string(), version: z.string() }),
  draft: z.string().nullable(),
  title: z.string(),
  header: z.array(z.object({ label: z.string(), value: z.string() })),
  sheets: z.array(zSheet),
  notes: z.array(z.string()),
  // What the document was built from, so a file says which approved months and which authorization list it used (also recorded in the audit row of the download).
  used: z.object({ months: z.array(z.string()), authorizedYear: z.number().int().optional(), authorizedPeople: z.number().int().optional() }),
});
export type HrDeclarationDocument = z.infer<typeof zHrDeclarationDocument>;

// The audit command of a downloaded file: counts only, never a name or an amount. No row, no download.
export const zHrDeclarationExport = z
  .strictObject({
    kind: z.enum(HR_DECLARATION_KINDS),
    period: z.string().max(10),
    rows: z.number().int().min(0),
    // The approved months the list was built from (empty for labor_register and 01pli), and for the annual lists the authorization list's year and size.
    months: z.array(z.string().max(7)).max(13),
    authorizedYear: z.number().int().optional(),
    authorizedPeople: z.number().int().optional(),
    legalEntityId: zId.optional(),
    // How it left the server: as a file, or as the document for the screen's view and print (the same row, so a print is recorded like a download).
    via: z.enum(['xlsx', 'view']).default('xlsx'),
  })
  .refine((v) => hrDeclarationPeriodOk(v.kind, v.period), { message: 'period does not fit the declaration', path: ['period'] });
export type HrDeclarationExport = z.infer<typeof zHrDeclarationExport>;

// Pre-export readiness and Labor Code compliance review for Sổ quản lý lao động, Báo cáo 01/PLI (#3372), 01B-HSB, and 20-DK-TH-TCT (#6010).
export const HR_LABOR_CHECK_KINDS = ['labor_register', '01pli', '01bhsb', '20dkthtct'] as const;
export type HrLaborCheckKind = (typeof HR_LABOR_CHECK_KINDS)[number];

export const zHrLaborCheckAsk = z
  .strictObject({
    kind: z.enum(HR_LABOR_CHECK_KINDS),
    period: z.string().max(10),
    legalEntityId: zId.optional(),
    lang: z.enum(['vi', 'en']).optional(),
  })
  .refine((v) => hrDeclarationPeriodOk(v.kind, v.period), { message: 'period does not fit the declaration', path: ['period'] });
export type HrLaborCheckAsk = z.infer<typeof zHrLaborCheckAsk>;

export const HR_LABOR_CHECK_AI_REASONS = ['ok', 'off', 'budget', 'unavailable', 'refused'] as const;
export type HrLaborCheckAiReason = (typeof HR_LABOR_CHECK_AI_REASONS)[number];

export const zHrLaborCheckFinding = z.strictObject({
  employeeId: zId,
  employeeName: z.string().optional(),
  code: z.string().min(1).max(64),
  fieldOrRule: z.string().min(1).max(160),
});
export type HrLaborCheckFinding = z.infer<typeof zHrLaborCheckFinding>;

export const zHrLaborCheckCounts = z.strictObject({
  checked: z.number().int().min(0),
  employeesMissingIdentity: z.number().int().min(0),
  employeesMissingInsuranceNumber: z.number().int().min(0),
  employeesMissingBirthDateOrAddress: z.number().int().min(0),
  unwrittenNoneContracts: z.number().int().min(0),
  contractAlerts: z.number().int().min(0),
  missingHospitalDischargeDates: z.number().int().min(0).optional(),
  dependentsMissingTaxCode: z.number().int().min(0).optional(),
  dependentsMissingBirthDate: z.number().int().min(0).optional(),
  pendingDependentRequests: z.number().int().min(0).optional(),
});
export type HrLaborCheckCounts = z.infer<typeof zHrLaborCheckCounts>;

export const zHrLaborCheckResult = z.strictObject({
  findings: z.array(zHrLaborCheckFinding),
  counts: zHrLaborCheckCounts,
  summary: z.string().nullable().optional(),
  notes: z.array(z.string()),
  ai: z.strictObject({
    ok: z.boolean(),
    reason: z.enum(HR_LABOR_CHECK_AI_REASONS),
  }),
});
export type HrLaborCheckResult = z.infer<typeof zHrLaborCheckResult>;

export const zHrLaborCheckAudit = z.strictObject({
  kind: z.enum(HR_LABOR_CHECK_KINDS),
  checked: z.number().int().min(0),
});
export type HrLaborCheckAudit = z.infer<typeof zHrLaborCheckAudit>;

// More people than this in one declaration is refused with a message, never cut short: a file with some people missing must not exist.
export const HR_DECLARATION_MAX_PEOPLE = 5000;

// ============================================================================
// Stage 13B (S13-2, #6741): Monthly BHXH C12 Excel/CSV Reconciliation & Ly Summary
// ============================================================================

export const HR_C12_IMPORT_MAX_ROWS = 2000;
export const HR_C12_IMPORT_MAX_BYTES = 5 * 1024 * 1024;
export const HR_C12_IMPORT_MAX_CSV_CHARS = 2_000_000;

export const HR_C12_DISCREPANCY_STATUSES = ['matched', 'base_mismatch', 'missing_on_ludy', 'missing_on_c12'] as const;
export type HrC12DiscrepancyStatus = (typeof HR_C12_DISCREPANCY_STATUSES)[number];

export const HR_C12_MATCHED_BY = ['employee_code', 'insurance_number', 'name', 'ludy_only', 'unmatched'] as const;
export type HrC12MatchedBy = (typeof HR_C12_MATCHED_BY)[number];

export const HR_C12_RECONCILE_STATUSES = ['previewed', 'confirmed', 'archived'] as const;
export type HrC12ReconcileStatus = (typeof HR_C12_RECONCILE_STATUSES)[number];

export const HR_C12_AI_STATES = ['used', 'off', 'busy', 'budget', 'failed', 'no_data'] as const;
export type HrC12AiState = (typeof HR_C12_AI_STATES)[number];

const zHrC12Month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'YYYY-MM');

export const zHrC12SheetRow = z.strictObject({
  rowNumber: z.number().int().min(1).max(HR_C12_IMPORT_MAX_ROWS + 50),
  cells: z.array(z.string().max(500)).max(60),
});
export type HrC12SheetRow = z.infer<typeof zHrC12SheetRow>;

const zHrC12FileInputBase = z.strictObject({
  legalEntityId: zId.optional(),
  periodMonth: zHrC12Month,
  fileType: z.enum(['csv', 'xlsx']),
  fileName: z.string().trim().min(1).max(255),
  fileSha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  csvText: z.string().max(HR_C12_IMPORT_MAX_CSV_CHARS).optional(),
  headers: z.array(z.string().max(200)).max(60).optional(),
  rows: z.array(zHrC12SheetRow).max(HR_C12_IMPORT_MAX_ROWS).optional(),
  matchByInsuranceNumber: z.boolean().default(false),
});

function validateHrC12FileInput(
  value: z.infer<typeof zHrC12FileInputBase>,
  ctx: z.RefinementCtx,
): void {
  if (value.fileType === 'csv') {
    if (value.csvText === undefined || value.csvText.trim().length === 0) {
      ctx.addIssue({ code: 'custom', path: ['csvText'], message: 'csvText is required for CSV BHXH C12 import' });
    }
    if (value.rows !== undefined || value.headers !== undefined) {
      ctx.addIssue({ code: 'custom', path: ['rows'], message: 'headers/rows must not be passed with csvText' });
    }
  } else {
    if (!value.headers || value.headers.length === 0) {
      ctx.addIssue({ code: 'custom', path: ['headers'], message: 'headers parsed client-side are required for XLSX BHXH C12 import' });
    }
    if (!value.rows || value.rows.length === 0) {
      ctx.addIssue({ code: 'custom', path: ['rows'], message: 'rows parsed client-side are required for XLSX BHXH C12 import' });
    }
    if (value.csvText !== undefined) {
      ctx.addIssue({ code: 'custom', path: ['csvText'], message: 'csvText must not be passed for XLSX BHXH C12 import' });
    }
  }
}

export const zHrC12PreviewInput = zHrC12FileInputBase.superRefine(validateHrC12FileInput);
export type HrC12PreviewInput = z.input<typeof zHrC12PreviewInput>;

export const zHrC12SaveInput = zHrC12FileInputBase.superRefine(validateHrC12FileInput);
export type HrC12SaveInput = z.input<typeof zHrC12SaveInput>;

export const zHrC12DiscrepancyRow = z.object({
  rowNumber: z.number().int().min(1).nullable(),
  alias: z.string().regex(/^E\d+$/),
  employeeId: zId.nullable(),
  employeeName: z.string().max(200).nullable(),
  status: z.enum(HR_C12_DISCREPANCY_STATUSES),
  matchedBy: z.enum(HR_C12_MATCHED_BY),
  c12Wage: zMoney,
  ludyWage: zMoney,
  wageDiff: zMoney,
  c12EmployeeContrib: zMoney,
  ludyEmployeeContrib: zMoney,
  employeeContribDiff: zMoney,
  c12EmployerContrib: zMoney,
  ludyEmployerContrib: zMoney,
  employerContribDiff: zMoney,
  note: z.string().max(300).nullable(),
});
export type HrC12DiscrepancyRow = z.infer<typeof zHrC12DiscrepancyRow>;

export const zHrC12Counts = z.strictObject({
  totalC12Rows: z.number().int().min(0),
  matchedCount: z.number().int().min(0),
  baseMismatchCount: z.number().int().min(0),
  missingOnLudyCount: z.number().int().min(0),
  missingOnC12Count: z.number().int().min(0),
});
export type HrC12Counts = z.infer<typeof zHrC12Counts>;

export const zHrC12Totals = z.strictObject({
  c12TotalWage: zMoney,
  c12TotalEmployeeContrib: zMoney,
  c12TotalEmployerContrib: zMoney,
  ludyTotalWage: zMoney,
  ludyTotalEmployeeContrib: zMoney,
  ludyTotalEmployerContrib: zMoney,
  wageDiff: zMoney,
  employeeContribDiff: zMoney,
  employerContribDiff: zMoney,
});
export type HrC12Totals = z.infer<typeof zHrC12Totals>;

export const zHrC12PreviewResult = z.object({
  legalEntityId: zId,
  periodMonth: zHrC12Month,
  payrollRunId: zId.nullable(),
  payrollRunStatus: z.string().nullable(),
  sourceFilename: z.string().max(255),
  fileSha256: z.string().regex(/^[0-9a-f]{64}$/),
  duplicateRecordId: zId.nullable(),
  counts: zHrC12Counts,
  totals: zHrC12Totals,
  rows: z.array(zHrC12DiscrepancyRow),
  deterministicSummary: z.string(),
  usedInsuranceNumberMatch: z.boolean(),
});
export type HrC12PreviewResult = z.infer<typeof zHrC12PreviewResult>;

export const zHrC12ReconcileView = z.object({
  id: zId,
  legalEntityId: zId,
  periodMonth: zHrC12Month,
  payrollRunId: zId.nullable(),
  sourceFilename: z.string().max(255),
  fileSha256: z.string().regex(/^[0-9a-f]{64}$/),
  counts: zHrC12Counts,
  totals: zHrC12Totals,
  discrepancies: z.array(zHrC12DiscrepancyRow),
  status: z.enum(HR_C12_RECONCILE_STATUSES),
  reconciledBy: zId.nullable(),
  confirmedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type HrC12ReconcileView = z.infer<typeof zHrC12ReconcileView>;

export const zHrC12SaveResult = z.object({
  reconcile: zHrC12ReconcileView,
  idempotent: z.boolean(),
});
export type HrC12SaveResult = z.infer<typeof zHrC12SaveResult>;

export const zHrC12Ref = z.strictObject({
  reconcileId: zId,
});
export type HrC12Ref = z.infer<typeof zHrC12Ref>;

export const zHrC12ListAsk = z.strictObject({
  legalEntityId: zId.optional(),
  periodMonth: zHrC12Month.optional(),
  limit: z.number().int().min(1).max(50).default(20),
});
export type HrC12ListAsk = z.input<typeof zHrC12ListAsk>;

export const zHrC12ListResult = z.object({
  legalEntityId: zId,
  records: z.array(zHrC12ReconcileView),
});
export type HrC12ListResult = z.infer<typeof zHrC12ListResult>;

export const zHrC12SummaryRowInput = z.strictObject({
  alias: z.string().regex(/^E\d+$/),
  status: z.enum(HR_C12_DISCREPANCY_STATUSES),
  wageDiff: zMoney,
  employeeContribDiff: zMoney,
  employerContribDiff: zMoney,
});
export type HrC12SummaryRowInput = z.infer<typeof zHrC12SummaryRowInput>;

export const zHrC12SummaryAsk = z
  .strictObject({
    reconcileId: zId.optional(),
    legalEntityId: zId.optional(),
    periodMonth: zHrC12Month.optional(),
    lang: z.enum(['vi', 'en']).default('vi'),
    withAi: z.boolean().default(true),
    preview: z
      .strictObject({
        payrollRunStatus: z.string().max(32).nullable(),
        counts: zHrC12Counts,
        totals: zHrC12Totals,
        rows: z.array(zHrC12SummaryRowInput).max(200),
      })
      .optional(),
  })
  .superRefine((value, ctx) => {
    if (!value.reconcileId && (!value.periodMonth || !value.preview)) {
      ctx.addIssue({
        code: 'custom',
        path: ['reconcileId'],
        message: 'Either reconcileId or periodMonth + preview must be supplied',
      });
    }
  });
export type HrC12SummaryAsk = z.input<typeof zHrC12SummaryAsk>;

export const zHrC12SummaryResult = z.object({
  reconcileId: zId.nullable(),
  periodMonth: zHrC12Month,
  aiState: z.enum(HR_C12_AI_STATES),
  summary: z.string(),
  deterministicSummary: z.string(),
  counts: zHrC12Counts,
  totals: zHrC12Totals,
});
export type HrC12SummaryResult = z.infer<typeof zHrC12SummaryResult>;

export const zHrC12AiSourceAsk = z.strictObject({
  reconcileId: zId.optional(),
  legalEntityId: zId.optional(),
});
export type HrC12AiSourceAsk = z.input<typeof zHrC12AiSourceAsk>;

export const zHrC12AiAudit = z.strictObject({
  reconcileId: zId.nullable(),
  periodMonth: zHrC12Month,
  aiState: z.enum(HR_C12_AI_STATES),
});
export type HrC12AiAudit = z.input<typeof zHrC12AiAudit>;
