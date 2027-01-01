// SPDX-License-Identifier: AGPL-3.0-only
// Wave 33D Slice 1 (#10397): Weekly Timesheet Matrix, Approval, Direct Finance Draft & HR CTV Payout Engine.
// Strict module boundaries: NEVER imports modules/finance or modules/hr and NEVER queries Finance or HR schema tables.
// All cross-module calls route through ctx.run / ctx.query gated by module active status (404 MODULE_OFF when disabled).
import { sql } from 'kysely';
import {
  DEFAULT_TIME_ZONE,
  PROJECT_TIMESHEET_BATCH_MAX,
  PROJECT_TIMESHEET_GRID_MAX_ENTRIES,
  PROJECT_TIME_INVOICE_REF_MAX,
  PROJECT_TIME_REJECTION_NOTE_MAX,
  auditValue,
  tableWrite,
  vietnamToday,
  zonedInstant,
  zProjectTimeBatchApproveInput,
  zProjectTimeBatchSubmitInput,
  zProjectTimeCreateFinanceInvoiceDraftInput,
  zProjectTimeHandoffHrContractorPayoutInput,
  zProjectTimeUnmarkFinanceDraftInput,
  zProjectTimeUnmarkHrPayoutInput,
  zProjectTimeWeeklyGridInput,
  type HrContractorPayoutStatusItem,
  type ProjectBudgetCurrency,
  type ProjectStatus,
  type ProjectTimeApprovalStatus,
  type ProjectTimeBatchApproveResult,
  type ProjectTimeBatchSubmitResult,
  type ProjectTimeCreateFinanceInvoiceDraftResult,
  type ProjectTimeFinanceLiveStatus,
  type ProjectTimeHandoffHrContractorPayoutResult,
  type ProjectTimeHrPayoutLiveStatus,
  type ProjectTimeHrRateSource,
  type ProjectTimeUnmarkFinanceDraftResult,
  type ProjectTimeUnmarkHrPayoutResult,
  type ProjectTimeWeeklyGridCell,
  type ProjectTimeWeeklyGridDayTotal,
  type ProjectTimeWeeklyGridEntry,
  type ProjectTimeWeeklyGridResult,
  type ProjectTimeWeeklyGridRow,
} from '@ludy/kernel-contract';
import { Decimal, defaultSalesVatRate, money, reducedRateApplies } from '@ludy/l10n-vn';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { projectsManifest } from './manifest.ts';
import {
  READERS,
  WRITERS,
  assertCanManage,
  assertClientPartyExists,
  assertNotArchived,
  canManageProject,
  canWriteProject,
  formatCostDecimalOutput,
  loadProject,
  memberProfilesMap,
  userOf,
  type ProjectRow,
  type Trx,
} from './shared.ts';
import {
  computeTimeBillableAmount,
  computeTimeHoursString,
  formatHourlyRateOutput,
} from './time.ts';

const TABLES = projectsManifest.tables;
const TIME_ENTRY = TABLES.ludy_projects.time_entry;
const EINVOICE_UNIT_PRICE_MAX_INT_DIGITS = 12;
const HR_PAYOUT_MAX_INT_DIGITS = 15;
const FINANCE_DRAFT_LIVE_LOOKUP_MAX = 50;
const HR_PAYOUT_LIVE_LOOKUP_MAX = 100;
const UNASSIGNED_TASK_KEY = '__none__';

function canonicalUuid(id: string): string {
  return id.toLowerCase();
}

function sameUuid(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : value;
}

function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

function trimDecimalDisplay(value: string): string {
  return value.includes('.') ? value.replace(/\.?0+$/, '') : value;
}

function sliceUtf16Safe(text: string, maxLen: number): string {
  if (maxLen <= 0) return '';
  if (text.length <= maxLen) return text;
  let out = '';
  for (const cp of text) {
    if (out.length + cp.length > maxLen) break;
    out += cp;
  }
  return out.trimEnd();
}

function formatDateInZone(value: Date | string, timeZone: string): string {
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(toDate(value));
}

function addCalendarDays(dateStr: string, offsetDays: number): string {
  const [y, m, d] = dateStr.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + offsetDays)).toISOString().slice(0, 10);
}

export function assertMondayDate(dateStr: string): void {
  const [y, m, d] = dateStr.split('-').map(Number) as [number, number, number];
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCDay() !== 1) {
    throw new DomainError(
      'TIMESHEET_INVALID_WEEK_START',
      422,
      'Ngày bắt đầu tuần của bảng chấm công phải là thứ Hai',
    );
  }
}

export function buildTimesheetWeekDays(weekStartOn: string): string[] {
  assertMondayDate(weekStartOn);
  const days: string[] = [];
  for (let i = 0; i < 7; i++) {
    days.push(addCalendarDays(weekStartOn, i));
  }
  return days;
}

export function computeEntryLaborCost(
  durationMinutes: number | null,
  effectiveCostRate: string | null,
): string | null {
  if (durationMinutes === null || durationMinutes <= 0 || effectiveCostRate === null) return null;
  return new Decimal(durationMinutes)
    .mul(money(effectiveCostRate))
    .div(60)
    .toDecimalPlaces(4, Decimal.ROUND_HALF_UP)
    .toFixed(4);
}

function validateCurrencyExchangeRate(
  currency: ProjectBudgetCurrency,
  exchangeRate: string | null | undefined,
): InstanceType<typeof Decimal> | null {
  if (currency === 'VND') {
    if (exchangeRate !== undefined && exchangeRate !== null) {
      throw new DomainError(
        'TIME_ENTRY_UNEXPECTED_RATE',
        422,
        'Dự án dùng đơn vị VND không sử dụng tỷ giá quy đổi',
      );
    }
    return null;
  }
  if (exchangeRate === undefined || exchangeRate === null) {
    throw new DomainError(
      'TIME_ENTRY_RATE_REQUIRED',
      422,
      'Dự án ngoại tệ bắt buộc nhập tỷ giá quy đổi sang VND hợp lệ',
    );
  }
  let parsed: InstanceType<typeof Decimal>;
  try {
    parsed = money(exchangeRate);
  } catch {
    throw new DomainError(
      'TIME_ENTRY_RATE_REQUIRED',
      422,
      'Tỷ giá quy đổi sang VND không hợp lệ',
    );
  }
  if (parsed.lessThanOrEqualTo(0)) {
    throw new DomainError(
      'TIME_ENTRY_RATE_REQUIRED',
      422,
      'Tỷ giá quy đổi sang VND phải lớn hơn 0',
    );
  }
  return parsed;
}

export function computeTimesheetInvoiceLineVnd(
  entries: ReadonlyArray<{ durationMinutes: number; hourlyRate: string }>,
  currency: ProjectBudgetCurrency,
  exchangeRate: string | null | undefined,
): { nativeAmount: string; vndAmount: string; appliedExchangeRate: string | null } {
  const rateDec = validateCurrencyExchangeRate(currency, exchangeRate);
  let nativeDec = money('0');
  for (const entry of entries) {
    const entryRate = money(entry.hourlyRate);
    if (entry.durationMinutes <= 0 || entryRate.lessThanOrEqualTo(0)) {
      throw new DomainError(
        'TIME_ENTRY_MISSING_RATE',
        422,
        'Mỗi lượt ghi giờ lập hóa đơn phải có thời lượng và đơn giá dương',
      );
    }
    nativeDec = nativeDec.plus(new Decimal(entry.durationMinutes).mul(entryRate).div(60));
  }
  if (nativeDec.lessThanOrEqualTo(0)) {
    throw new DomainError('TIME_ENTRY_INVALID_VND_AMOUNT', 422, 'Giá trị dòng hóa đơn phải lớn hơn 0');
  }

  const nativeAmount = nativeDec.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
  const vndDec = (rateDec === null ? nativeDec : nativeDec.mul(rateDec)).toDecimalPlaces(
    0,
    Decimal.ROUND_HALF_UP,
  );
  const vndAmount = vndDec.toFixed(0);
  if (vndDec.lessThanOrEqualTo(0)) {
    throw new DomainError(
      'TIME_ENTRY_INVALID_VND_AMOUNT',
      422,
      'Số tiền quy đổi sang VND phải lớn hơn hoặc bằng 1 đồng',
    );
  }
  if (vndAmount.length > EINVOICE_UNIT_PRICE_MAX_INT_DIGITS) {
    throw new DomainError(
      'TIME_ENTRY_INVALID_VND_AMOUNT',
      422,
      'Số tiền dòng hóa đơn vượt quá giới hạn hóa đơn điện tử',
    );
  }
  return {
    nativeAmount,
    vndAmount,
    appliedExchangeRate: rateDec === null ? null : exchangeRate ?? null,
  };
}

export function resolveContractorHourlyRate(opts: {
  rateSource: ProjectTimeHrRateSource;
  entryCostRate: string | null;
  projectDefaultCostRate: string | null;
  entryHourlyRate: string | null;
  overrideHourlyRate: string | null | undefined;
}): string {
  if (opts.rateSource === 'override') {
    if (opts.overrideHourlyRate === undefined || opts.overrideHourlyRate === null) {
      throw new DomainError(
        'TIME_ENTRY_MISSING_RATE',
        422,
        'Vui lòng nhập đơn giá giờ ghi đè khi chọn nguồn đơn giá thủ công',
      );
    }
    let parsed: InstanceType<typeof Decimal>;
    try {
      parsed = money(opts.overrideHourlyRate);
    } catch {
      throw new DomainError('TIME_ENTRY_INVALID_RATE', 422, 'Đơn giá giờ không hợp lệ');
    }
    if (parsed.lessThanOrEqualTo(0)) {
      throw new DomainError('TIME_ENTRY_MISSING_RATE', 422, 'Đơn giá giờ CTV phải lớn hơn 0');
    }
    return parsed.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4);
  }

  if (opts.overrideHourlyRate !== undefined && opts.overrideHourlyRate !== null) {
    throw new DomainError(
      'TIME_ENTRY_INVALID_RATE',
      422,
      'Chỉ nhập đơn giá ghi đè khi nguồn đơn giá là thủ công (override)',
    );
  }

  const rawRate =
    opts.rateSource === 'cost_rate'
      ? (opts.entryCostRate ?? opts.projectDefaultCostRate)
      : opts.entryHourlyRate;
  if (rawRate === null) {
    throw new DomainError(
      'TIME_ENTRY_MISSING_RATE',
      422,
      'Một hoặc nhiều lượt ghi giờ chưa có đơn giá giờ dương phù hợp',
    );
  }
  const parsed = money(rawRate);
  if (parsed.lessThanOrEqualTo(0)) {
    throw new DomainError(
      'TIME_ENTRY_MISSING_RATE',
      422,
      'Một hoặc nhiều lượt ghi giờ có đơn giá bằng 0; không thể tính phiếu chi CTV',
    );
  }
  return parsed.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4);
}

export function computeContractorPayoutGrossVnd(
  entries: ReadonlyArray<{ durationMinutes: number; hourlyRate: string }>,
  currency: ProjectBudgetCurrency,
  exchangeRate: string | null | undefined,
): { nativeAmount: string; grossVnd: string; appliedExchangeRate: string | null } {
  const rateDec = validateCurrencyExchangeRate(currency, exchangeRate);
  let nativeDec = money('0');
  for (const entry of entries) {
    const entryRate = money(entry.hourlyRate);
    if (entry.durationMinutes <= 0 || entryRate.lessThanOrEqualTo(0)) {
      throw new DomainError(
        'TIME_ENTRY_MISSING_RATE',
        422,
        'Mỗi lượt ghi giờ bàn giao CTV phải có thời lượng và đơn giá dương',
      );
    }
    nativeDec = nativeDec.plus(new Decimal(entry.durationMinutes).mul(entryRate).div(60));
  }
  if (nativeDec.lessThanOrEqualTo(0)) {
    throw new DomainError(
      'TIME_ENTRY_INVALID_VND_AMOUNT',
      422,
      'Tổng tiền phiếu chi CTV phải lớn hơn 0 đồng',
    );
  }

  const nativeAmount = nativeDec.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
  const vndDec = (rateDec === null ? nativeDec : nativeDec.mul(rateDec)).toDecimalPlaces(
    0,
    Decimal.ROUND_HALF_UP,
  );
  const grossVnd = vndDec.toFixed(0);
  if (vndDec.lessThanOrEqualTo(0)) {
    throw new DomainError(
      'TIME_ENTRY_INVALID_VND_AMOUNT',
      422,
      'Tổng tiền quy đổi sang VND phải lớn hơn hoặc bằng 1 đồng',
    );
  }
  if (grossVnd.length > HR_PAYOUT_MAX_INT_DIGITS) {
    throw new DomainError(
      'TIME_ENTRY_INVALID_VND_AMOUNT',
      422,
      'Tổng tiền phiếu chi CTV vượt quá giới hạn chứng từ',
    );
  }
  return {
    nativeAmount,
    grossVnd,
    appliedExchangeRate: rateDec === null ? null : exchangeRate ?? null,
  };
}

export function buildTimesheetInvoiceLineDescription(opts: {
  projectName: string;
  taskTitle: string | null;
  entryCount: number;
  totalHours: string;
  currency: ProjectBudgetCurrency;
  nativeAmount: string;
  appliedExchangeRate: string | null;
}): string {
  const maxLen = 500;
  const scopePart = opts.taskTitle ? `${opts.projectName} / ${opts.taskTitle}` : opts.projectName;
  const base = `Giờ công dự án ${scopePart} (${opts.totalHours} giờ, ${opts.entryCount} lượt)`;
  if (opts.currency === 'VND' || opts.appliedExchangeRate === null) {
    return sliceUtf16Safe(base, maxLen);
  }
  const fxSuffix = ` [FX ${trimDecimalDisplay(opts.nativeAmount)} ${opts.currency} x ${opts.appliedExchangeRate}]`;
  if (fxSuffix.length >= maxLen) {
    return sliceUtf16Safe(fxSuffix.trim(), maxLen);
  }
  return `${sliceUtf16Safe(base, maxLen - fxSuffix.length)}${fxSuffix}`;
}

export function buildContractorPayoutDescription(opts: {
  base?: string | undefined;
  projectName: string;
  entryCount: number;
  totalHours: string;
  currency: ProjectBudgetCurrency;
  nativeAmount: string;
  appliedExchangeRate: string | null;
}): string {
  const maxLen = 300;
  const rawBase =
    opts.base !== undefined && opts.base.trim().length > 0
      ? opts.base.trim()
      : `Thù lao CTV dự án ${opts.projectName} (${opts.totalHours} giờ, ${opts.entryCount} lượt)`;
  if (opts.currency === 'VND' || opts.appliedExchangeRate === null) {
    return sliceUtf16Safe(rawBase, maxLen);
  }
  const fxSuffix = ` [FX ${trimDecimalDisplay(opts.nativeAmount)} ${opts.currency} x ${opts.appliedExchangeRate}]`;
  if (fxSuffix.length >= maxLen) {
    return sliceUtf16Safe(fxSuffix.trim(), maxLen);
  }
  return `${sliceUtf16Safe(rawBase, maxLen - fxSuffix.length)}${fxSuffix}`;
}

async function isModuleActive(
  ctx: Pick<QueryContext, 'installed' | 'appEnabled'>,
  moduleId: 'finance' | 'hr',
): Promise<boolean> {
  if (!ctx.installed(moduleId)) return false;
  if (ctx.appEnabled && !(await ctx.appEnabled(moduleId))) return false;
  return true;
}

// Matches the RESTRICTIVE `le_scope` policy on Finance's `einvoice_draft` table:
// when the caller's session has wildcard `'*'` in `ludy_kernel.ctx_le_scope()`, no legal entity
// in this org is hidden by RLS, so a 404 from `finance.einvoice_draft.get` proves the draft was deleted.
async function callerSeesEveryEntity(trx: Trx): Promise<boolean> {
  const { rows } = await sql<{ sees_all: boolean }>`
    SELECT coalesce('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]), false) AS sees_all`.execute(
    trx,
  );
  return rows[0]?.sees_all === true;
}

async function loadNonTemplateProject(
  trx: Trx,
  orgId: string,
  projectId: string,
  lock: boolean,
): Promise<ProjectRow> {
  try {
    return await loadProject(trx, orgId, projectId, lock);
  } catch (err) {
    if (err instanceof DomainError && err.code === 'PROJECT_NOT_FOUND') {
      const tmpl = await trx
        .selectFrom('ludy_projects.project')
        .select('id')
        .where('org_id', '=', orgId)
        .where('id', '=', projectId)
        .where('is_template', '=', true)
        .executeTakeFirst();
      if (tmpl) {
        throw new DomainError('PROJECT_TEMPLATE_FORBIDDEN', 409, 'Không thể thao tác giờ công trên mẫu dự án');
      }
    }
    throw err;
  }
}

interface FinanceDraftLookupResult {
  id: string;
  state: string;
  total: string;
  issuedNumber?: string | null;
}

interface HrContractorPayoutCreateResult {
  payoutId: string;
  contractorId: string;
  status: string;
  pitRate: string;
  pitAmount: string;
  netAmount: string;
  exemptionCommitmentId: string | null;
  splitPaymentWarning: boolean;
}

interface RawGridRow {
  id: string;
  project_id: string;
  project_name: string;
  project_status: ProjectStatus;
  project_owner_user_id: string | null;
  project_currency: ProjectBudgetCurrency;
  project_default_cost_rate: string | null;
  task_id: string | null;
  task_title: string | null;
  user_id: string | null;
  started_at: Date | string;
  ended_at: Date | string | null;
  duration_minutes: number | null;
  billable: boolean;
  hourly_rate: string | null;
  cost_rate: string | null;
  note: string | null;
  billed_at: Date | string | null;
  invoice_ref: string | null;
  approval_status: ProjectTimeApprovalStatus;
  submitted_at: Date | string | null;
  submitted_by: string | null;
  approved_at: Date | string | null;
  approved_by: string | null;
  rejection_note: string | null;
  finance_draft_id: string | null;
  finance_handoff_at: Date | string | null;
  hr_contractor_payout_id: string | null;
  hr_payout_handoff_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

export const projectTimeWeeklyGrid = defineQuery({
  name: 'projects.time.weekly_grid',
  input: zProjectTimeWeeklyGridInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectTimeWeeklyGridResult> => {
    const callerUserId = userOf(ctx.actor);
    const timeZone = input.timeZone ?? DEFAULT_TIME_ZONE;
    const days = buildTimesheetWeekDays(input.weekStartOn);
    const weekStartOn = days[0]!;
    const weekEndOn = days[6]!;
    const targetUserId = input.userId ?? callerUserId;

    if (input.projectId !== undefined) {
      const scopedProject = await loadNonTemplateProject(ctx.trx, ctx.orgId, input.projectId, false);
      if (
        !sameUuid(targetUserId, callerUserId) &&
        !canManageProject(ctx.role, callerUserId, scopedProject.owner_user_id)
      ) {
        throw new DomainError(
          'FORBIDDEN',
          403,
          'Bạn không có quyền xem bảng chấm công của thành viên khác trong dự án này',
        );
      }
    } else if (!sameUuid(targetUserId, callerUserId) && ctx.role !== 'owner' && ctx.role !== 'admin') {
      throw new DomainError(
        'FORBIDDEN',
        403,
        'Chỉ quản trị viên hoặc chủ dự án (khi chọn dự án cụ thể) mới có thể xem bảng chấm công của thành viên khác',
      );
    }

    const weekStartInstant = new Date(zonedInstant(timeZone, weekStartOn, 0));
    const weekEndExclusiveInstant = new Date(zonedInstant(timeZone, addCalendarDays(weekStartOn, 7), 0));

    const whereParts = [
      sql`te.org_id = ${ctx.orgId}::uuid`,
      sql`te.user_id = ${targetUserId}::uuid`,
      sql`p.is_template = false`,
      sql`te.started_at >= ${weekStartInstant}`,
      sql`te.started_at < ${weekEndExclusiveInstant}`,
      sql`(te.task_id IS NULL OR t.id IS NOT NULL)`,
    ];
    if (input.projectId !== undefined) {
      whereParts.push(sql`te.project_id = ${input.projectId}::uuid`);
    }
    if (input.approvalStatus !== undefined) {
      whereParts.push(sql`te.approval_status = ${input.approvalStatus}`);
    }

    const { rows: rawRows } = await sql<RawGridRow>`
      SELECT
        te.id,
        te.project_id,
        p.name AS project_name,
        p.status AS project_status,
        p.owner_user_id AS project_owner_user_id,
        p.budget_currency AS project_currency,
        p.default_hourly_cost_rate::text AS project_default_cost_rate,
        te.task_id,
        t.title AS task_title,
        te.user_id,
        te.started_at,
        te.ended_at,
        te.duration_minutes,
        te.billable,
        te.hourly_rate::text AS hourly_rate,
        te.cost_rate::text AS cost_rate,
        te.note,
        te.billed_at,
        te.invoice_ref,
        te.approval_status,
        te.submitted_at,
        te.submitted_by,
        te.approved_at,
        te.approved_by,
        te.rejection_note,
        te.finance_draft_id,
        te.finance_handoff_at,
        te.hr_contractor_payout_id,
        te.hr_payout_handoff_at,
        te.created_at,
        te.updated_at
      FROM ludy_projects.time_entry te
      JOIN ludy_projects.project p
        ON p.org_id = te.org_id
       AND p.id = te.project_id
      LEFT JOIN ludy_kernel.task t
        ON t.org_id = te.org_id
       AND t.id = te.task_id
      WHERE ${sql.join(whereParts, sql` AND `)}
      ORDER BY p.name ASC, te.project_id ASC, te.task_id ASC NULLS FIRST, te.started_at ASC, te.id ASC
      LIMIT ${PROJECT_TIMESHEET_GRID_MAX_ENTRIES + 1}`.execute(ctx.trx);

    const truncated = rawRows.length > PROJECT_TIMESHEET_GRID_MAX_ENTRIES;
    const rows = truncated ? rawRows.slice(0, PROJECT_TIMESHEET_GRID_MAX_ENTRIES) : rawRows;

    const normalizedTargetUserId = canonicalUuid(targetUserId);
    const [profiles, financeEnabled, hrEnabled] = await Promise.all([
      memberProfilesMap(ctx.trx, [normalizedTargetUserId]),
      isModuleActive(ctx, 'finance'),
      isModuleActive(ctx, 'hr'),
    ]);
    const targetProfile = profiles.get(normalizedTargetUserId);
    const userDisplayName = targetProfile ? (targetProfile.displayName ?? targetProfile.email ?? null) : null;

    // Live Finance draft status lookup (deduped and bounded to FINANCE_DRAFT_LIVE_LOOKUP_MAX; zero cross-schema SQL).
    const financeStatusByDraftId = new Map<string, ProjectTimeFinanceLiveStatus>();
    const uniqueDraftIds = [
      ...new Set(
        rows
          .map((r) => r.finance_draft_id)
          .filter((id): id is string => id !== null)
          .map(canonicalUuid),
      ),
    ];
    if (financeEnabled && uniqueDraftIds.length > 0) {
      const seesAll = await callerSeesEveryEntity(ctx.trx);
      const lookupIds = uniqueDraftIds.slice(0, FINANCE_DRAFT_LIVE_LOOKUP_MAX);
      for (const draftId of uniqueDraftIds.slice(FINANCE_DRAFT_LIVE_LOOKUP_MAX)) {
        financeStatusByDraftId.set(draftId, {
          draftId,
          state: 'unknown',
          total: null,
          invoiceNumber: null,
        });
      }
      for (const draftId of lookupIds) {
        try {
          const lookup = await ctx.query<FinanceDraftLookupResult>('finance.einvoice_draft.get', {
            draftId,
          });
          if (lookup.status === 'ok') {
            financeStatusByDraftId.set(draftId, {
              draftId,
              state: lookup.value.state,
              total: lookup.value.total,
              invoiceNumber: lookup.value.issuedNumber ?? null,
            });
          } else {
            financeStatusByDraftId.set(draftId, {
              draftId,
              state: 'unknown',
              total: null,
              invoiceNumber: null,
            });
          }
        } catch (err) {
          if (err instanceof DomainError && err.status === 404) {
            financeStatusByDraftId.set(draftId, {
              draftId,
              state: seesAll ? 'deleted' : 'unknown',
              total: null,
              invoiceNumber: null,
            });
          } else if (err instanceof DomainError && err.status === 403) {
            financeStatusByDraftId.set(draftId, {
              draftId,
              state: 'unknown',
              total: null,
              invoiceNumber: null,
            });
          } else {
            throw err;
          }
        }
      }
    }

    // Live HR contractor payout status lookup via zero-PII batch query (`hr.contractor.payout.statuses`,
    // capped at HR_PAYOUT_LIVE_LOOKUP_MAX). Non-managers receive `403` and gracefully degrade to `null`
    // without leaking HR status; wages/PII remain behind sensitive `hr.contractor.payout.list`.
    const hrStatusByPayoutId = new Map<string, ProjectTimeHrPayoutLiveStatus>();
    const uniquePayoutIds = [
      ...new Set(
        rows
          .map((r) => r.hr_contractor_payout_id)
          .filter((id): id is string => id !== null)
          .map(canonicalUuid),
      ),
    ];
    if (hrEnabled && uniquePayoutIds.length > 0) {
      const lookupPayoutIds = uniquePayoutIds.slice(0, HR_PAYOUT_LIVE_LOOKUP_MAX);
      for (const payoutId of uniquePayoutIds.slice(HR_PAYOUT_LIVE_LOOKUP_MAX)) {
        hrStatusByPayoutId.set(payoutId, { payoutId, status: 'unknown' });
      }
      try {
        const lookup = await ctx.query<HrContractorPayoutStatusItem[]>('hr.contractor.payout.statuses', {
          payoutIds: lookupPayoutIds,
        });
        if (lookup.status === 'ok') {
          const found = new Map<string, HrContractorPayoutStatusItem['status']>();
          for (const item of lookup.value) {
            found.set(canonicalUuid(item.payoutId), item.status);
          }
          // HR contractor payout records are append-only (DELETE USING false); a missing ID means
          // RLS/scope hid the row, never deletion, so always map missing IDs to `'unknown'`.
          for (const payoutId of lookupPayoutIds) {
            const status = found.get(payoutId);
            hrStatusByPayoutId.set(payoutId, {
              payoutId,
              status: status ?? 'unknown',
            });
          }
        }
      } catch (err) {
        if (err instanceof DomainError && err.status === 403) {
          // Caller does not hold HR manager access; leave `hrLiveStatus` null rather than leaking HR state.
          hrStatusByPayoutId.clear();
        } else {
          throw err;
        }
      }
    }

    const dayIndexByDate = new Map<string, number>();
    for (let i = 0; i < days.length; i++) {
      dayIndexByDate.set(days[i]!, i);
    }

    interface MutableGridRow {
      projectId: string;
      projectName: string;
      projectCurrency: ProjectBudgetCurrency;
      taskId: string | null;
      taskTitle: string | null;
      canManageProject: boolean;
      days: ProjectTimeWeeklyGridCell[];
      totalMinutes: number;
      billableMinutes: number;
      billableAmountDec: InstanceType<typeof Decimal>;
      laborCostDec: InstanceType<typeof Decimal>;
      hasLaborCost: boolean;
    }

    const grouped = new Map<string, MutableGridRow>();
    const dayAccum = days.map((date) => ({
      date,
      totalMinutes: 0,
      billableMinutes: 0,
      entryCount: 0,
    }));

    let entryCount = 0;
    let draftCount = 0;
    let submittedCount = 0;
    let approvedCount = 0;
    let runningCount = 0;
    let billedCount = 0;
    let hrHandedOffCount = 0;
    let totalMinutes = 0;
    let billableMinutes = 0;
    let totalBillableDec = money('0');
    let totalLaborCostDec = money('0');
    let hasVisibleLaborCost = false;
    const distinctCurrencies = new Set<ProjectBudgetCurrency>();

    for (const row of rows) {
      const localDate = formatDateInZone(row.started_at, timeZone);
      const dayIdx = dayIndexByDate.get(localDate);
      if (dayIdx === undefined) continue;

      distinctCurrencies.add(row.project_currency);
      const isManager = canManageProject(ctx.role, callerUserId, row.project_owner_user_id);
      const canWrite = canWriteProject(ctx.role, row.project_status);
      const canManage =
        canWrite && ((row.user_id !== null && sameUuid(row.user_id, callerUserId)) || isManager);

      const rate = formatHourlyRateOutput(row.hourly_rate);
      const billableAmount = computeTimeBillableAmount(row.duration_minutes, rate, row.billable);
      const rawCostRate = formatCostDecimalOutput(row.cost_rate);
      const effectiveCostRate = rawCostRate ?? formatCostDecimalOutput(row.project_default_cost_rate);
      const visibleCostRate = isManager ? rawCostRate : null;
      const visibleLaborCost = isManager
        ? computeEntryLaborCost(row.duration_minutes, effectiveCostRate)
        : null;

      const financeLiveStatus =
        row.finance_draft_id !== null
          ? (financeStatusByDraftId.get(canonicalUuid(row.finance_draft_id)) ?? null)
          : null;
      const hrLiveStatus =
        row.hr_contractor_payout_id !== null
          ? (hrStatusByPayoutId.get(canonicalUuid(row.hr_contractor_payout_id)) ?? null)
          : null;

      const entry: ProjectTimeWeeklyGridEntry = {
        id: row.id,
        projectId: row.project_id,
        taskId: row.task_id,
        taskTitle: row.task_title,
        userId: row.user_id,
        userDisplayName,
        startedAt: toIso(row.started_at),
        endedAt: row.ended_at === null ? null : toIso(row.ended_at),
        durationMinutes: row.duration_minutes,
        billable: row.billable,
        hourlyRate: rate,
        billableAmount,
        costRate: visibleCostRate,
        laborCostAmount: visibleLaborCost,
        note: row.note,
        billedAt: row.billed_at === null ? null : toIso(row.billed_at),
        invoiceRef: row.invoice_ref,
        approvalStatus: row.approval_status,
        submittedAt: row.submitted_at === null ? null : toIso(row.submitted_at),
        submittedBy: row.submitted_by,
        approvedAt: row.approved_at === null ? null : toIso(row.approved_at),
        approvedBy: row.approved_by,
        rejectionNote: row.rejection_note,
        financeDraftId: row.finance_draft_id,
        financeHandoffAt: row.finance_handoff_at === null ? null : toIso(row.finance_handoff_at),
        hrContractorPayoutId: row.hr_contractor_payout_id,
        hrPayoutHandoffAt: row.hr_payout_handoff_at === null ? null : toIso(row.hr_payout_handoff_at),
        running: row.ended_at === null,
        canManage,
        createdAt: toIso(row.created_at),
        updatedAt: toIso(row.updated_at),
        financeLiveStatus,
        hrLiveStatus,
      };

      const groupKey = `${row.project_id}:${row.task_id ?? UNASSIGNED_TASK_KEY}`;
      let group = grouped.get(groupKey);
      if (!group) {
        group = {
          projectId: row.project_id,
          projectName: row.project_name,
          projectCurrency: row.project_currency,
          taskId: row.task_id,
          taskTitle: row.task_title,
          canManageProject: isManager,
          days: days.map((date) => ({
            date,
            totalMinutes: 0,
            billableMinutes: 0,
            entryCount: 0,
            entries: [],
          })),
          totalMinutes: 0,
          billableMinutes: 0,
          billableAmountDec: money('0'),
          laborCostDec: money('0'),
          hasLaborCost: false,
        };
        grouped.set(groupKey, group);
      }

      const mins = row.duration_minutes ?? 0;
      const cell = group.days[dayIdx]!;
      cell.entries.push(entry);
      cell.entryCount += 1;
      cell.totalMinutes += mins;
      if (row.billable) cell.billableMinutes += mins;

      group.totalMinutes += mins;
      if (row.billable) group.billableMinutes += mins;
      if (billableAmount !== null) {
        group.billableAmountDec = group.billableAmountDec.plus(money(billableAmount));
      }
      if (visibleLaborCost !== null) {
        group.laborCostDec = group.laborCostDec.plus(money(visibleLaborCost));
        group.hasLaborCost = true;
      }

      const dayTot = dayAccum[dayIdx]!;
      dayTot.entryCount += 1;
      dayTot.totalMinutes += mins;
      if (row.billable) dayTot.billableMinutes += mins;

      entryCount += 1;
      if (row.approval_status === 'draft') draftCount += 1;
      else if (row.approval_status === 'submitted') submittedCount += 1;
      else approvedCount += 1;
      if (row.ended_at === null) runningCount += 1;
      if (row.billed_at !== null) billedCount += 1;
      if (row.hr_contractor_payout_id !== null) hrHandedOffCount += 1;
      totalMinutes += mins;
      if (row.billable) billableMinutes += mins;
      if (billableAmount !== null) {
        totalBillableDec = totalBillableDec.plus(money(billableAmount));
      }
      if (visibleLaborCost !== null) {
        totalLaborCostDec = totalLaborCostDec.plus(money(visibleLaborCost));
        hasVisibleLaborCost = true;
      }
    }

    const gridRows: ProjectTimeWeeklyGridRow[] = [];
    for (const g of grouped.values()) {
      gridRows.push({
        projectId: g.projectId,
        projectName: g.projectName,
        projectCurrency: g.projectCurrency,
        taskId: g.taskId,
        taskTitle: g.taskTitle,
        canManageProject: g.canManageProject,
        days: g.days,
        totalMinutes: g.totalMinutes,
        billableMinutes: g.billableMinutes,
        totalHours: computeTimeHoursString(g.totalMinutes),
        billableHours: computeTimeHoursString(g.billableMinutes),
        billableAmount: g.billableAmountDec.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2),
        laborCostAmount: g.canManageProject && g.hasLaborCost
          ? g.laborCostDec.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4)
          : null,
      });
    }

    const dayTotals: ProjectTimeWeeklyGridDayTotal[] = dayAccum.map((d) => ({
      date: d.date,
      totalMinutes: d.totalMinutes,
      billableMinutes: d.billableMinutes,
      totalHours: computeTimeHoursString(d.totalMinutes),
      billableHours: computeTimeHoursString(d.billableMinutes),
      entryCount: d.entryCount,
    }));

    const nonBillableMinutes = Math.max(0, totalMinutes - billableMinutes);
    const mixedCurrency = distinctCurrencies.size > 1;
    const totalsCurrency: ProjectBudgetCurrency | null =
      distinctCurrencies.size === 1 ? ([...distinctCurrencies][0] ?? null) : null;

    return {
      weekStartOn,
      weekEndOn,
      days,
      timeZone,
      userId: targetUserId,
      userDisplayName,
      projectId: input.projectId ?? null,
      financeEnabled,
      hrEnabled,
      truncated,
      rows: gridRows,
      dayTotals,
      totals: {
        entryCount,
        draftCount,
        submittedCount,
        approvedCount,
        runningCount,
        billedCount,
        hrHandedOffCount,
        totalMinutes,
        billableMinutes,
        nonBillableMinutes,
        totalHours: computeTimeHoursString(totalMinutes),
        billableHours: computeTimeHoursString(billableMinutes),
        nonBillableHours: computeTimeHoursString(nonBillableMinutes),
        currency: totalsCurrency,
        mixedCurrency,
        billableAmount: mixedCurrency
          ? null
          : totalBillableDec.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2),
        laborCostAmount:
          mixedCurrency || !hasVisibleLaborCost
            ? null
            : totalLaborCostDec.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4),
      },
    };
  },
});

export const projectTimeBatchSubmit = defineCommand({
  name: 'projects.time.batch_submit',
  input: zProjectTimeBatchSubmitInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'time_entry', [
      'approval_status',
      'submitted_at',
      'submitted_by',
      'rejection_note',
      'updated_at',
    ]),
  ],
  target: (input) => (input.projectId ? { type: 'projects.project', id: input.projectId } : null),
  handler: async (ctx, input): Promise<ProjectTimeBatchSubmitResult> => {
    const callerUserId = userOf(ctx.actor);

    interface SubmitLockRow {
      id: string;
      project_id: string;
      project_status: ProjectStatus;
      is_template: boolean;
      task_visible: boolean;
      user_id: string | null;
      ended_at: Date | string | null;
      duration_minutes: number | null;
      approval_status: ProjectTimeApprovalStatus;
      billed_at: Date | string | null;
      finance_draft_id: string | null;
      hr_contractor_payout_id: string | null;
    }

    let lockedRows: SubmitLockRow[];

    if (input.entryIds !== undefined) {
      const uniqueIds = [...new Set(input.entryIds.map(canonicalUuid))].sort();
      const { rows } = await sql<SubmitLockRow>`
        SELECT
          te.id,
          te.project_id,
          p.status AS project_status,
          p.is_template,
          (te.task_id IS NULL OR t.id IS NOT NULL) AS task_visible,
          te.user_id,
          te.ended_at,
          te.duration_minutes,
          te.approval_status,
          te.billed_at,
          te.finance_draft_id,
          te.hr_contractor_payout_id
        FROM ludy_projects.time_entry te
        JOIN ludy_projects.project p
          ON p.org_id = te.org_id
         AND p.id = te.project_id
        LEFT JOIN ludy_kernel.task t
          ON t.org_id = te.org_id
         AND t.id = te.task_id
        WHERE te.org_id = ${ctx.orgId}::uuid
          AND te.id = ANY(${uniqueIds}::uuid[])
        ORDER BY te.id ASC
        FOR UPDATE OF te`.execute(ctx.trx);

      if (
        rows.length !== uniqueIds.length ||
        rows.some((r) => !r.task_visible || r.is_template) ||
        (input.projectId !== undefined && rows.some((r) => !sameUuid(r.project_id, input.projectId!)))
      ) {
        throw new DomainError('TIME_ENTRY_NOT_FOUND', 404, 'Không tìm thấy một hoặc nhiều lượt ghi giờ');
      }
      if (rows.some((r) => r.user_id === null || !sameUuid(r.user_id, callerUserId))) {
        throw new DomainError(
          'FORBIDDEN',
          403,
          'Bạn chỉ có thể gửi duyệt lượt ghi giờ của chính mình',
        );
      }
      if (rows.some((r) => r.project_status === 'archived')) {
        throw new DomainError('PROJECT_ARCHIVED', 409, 'Dự án đã lưu trữ nên không thể gửi duyệt giờ công');
      }
      if (rows.some((r) => r.ended_at === null || r.duration_minutes === null)) {
        throw new DomainError(
          'TIME_ENTRY_RUNNING',
          409,
          'Hãy dừng đồng hồ đang chạy trước khi gửi duyệt bảng chấm công',
        );
      }
      if (
        rows.some(
          (r) =>
            r.billed_at !== null ||
            r.finance_draft_id !== null ||
            r.hr_contractor_payout_id !== null,
        )
      ) {
        throw new DomainError(
          'TIME_ENTRY_HANDOFF_LOCKED',
          409,
          'Lượt ghi giờ đã gắn hóa đơn hoặc phiếu chi CTV nên không thể gửi duyệt',
        );
      }
      if (rows.some((r) => r.approval_status !== 'draft')) {
        throw new DomainError(
          'TIME_ENTRY_INVALID_APPROVAL_STATE',
          409,
          'Chỉ có thể gửi duyệt các lượt ghi giờ ở trạng thái bản nháp',
        );
      }
      lockedRows = rows;
    } else {
      const weekStartOn = input.weekStartOn!;
      assertMondayDate(weekStartOn);
      const timeZone = input.timeZone ?? DEFAULT_TIME_ZONE;

      if (input.projectId !== undefined) {
        const scopedProject = await loadNonTemplateProject(ctx.trx, ctx.orgId, input.projectId, false);
        assertNotArchived(scopedProject);
      }

      const weekStartInstant = new Date(zonedInstant(timeZone, weekStartOn, 0));
      const weekEndExclusiveInstant = new Date(zonedInstant(timeZone, addCalendarDays(weekStartOn, 7), 0));

      const whereParts = [
        sql`te.org_id = ${ctx.orgId}::uuid`,
        sql`te.user_id = ${callerUserId}::uuid`,
        sql`te.approval_status = 'draft'`,
        sql`te.billed_at IS NULL`,
        sql`te.finance_draft_id IS NULL`,
        sql`te.hr_contractor_payout_id IS NULL`,
        sql`p.is_template = false`,
        sql`te.started_at >= ${weekStartInstant}`,
        sql`te.started_at < ${weekEndExclusiveInstant}`,
        sql`(te.task_id IS NULL OR t.id IS NOT NULL)`,
      ];
      if (input.projectId !== undefined) {
        whereParts.push(sql`te.project_id = ${input.projectId}::uuid`);
      } else {
        // Skip archived projects during org-wide weekly submit so old drafts in archived projects
        // never permanently block submitting the user's active week.
        whereParts.push(sql`p.status <> 'archived'`);
      }

      const { rows } = await sql<SubmitLockRow>`
        SELECT
          te.id,
          te.project_id,
          p.status AS project_status,
          p.is_template,
          (te.task_id IS NULL OR t.id IS NOT NULL) AS task_visible,
          te.user_id,
          te.ended_at,
          te.duration_minutes,
          te.approval_status,
          te.billed_at,
          te.finance_draft_id,
          te.hr_contractor_payout_id
        FROM ludy_projects.time_entry te
        JOIN ludy_projects.project p
          ON p.org_id = te.org_id
         AND p.id = te.project_id
        LEFT JOIN ludy_kernel.task t
          ON t.org_id = te.org_id
         AND t.id = te.task_id
        WHERE ${sql.join(whereParts, sql` AND `)}
        ORDER BY te.id ASC
        LIMIT ${PROJECT_TIMESHEET_BATCH_MAX + 1}
        FOR UPDATE OF te`.execute(ctx.trx);

      if (rows.length > PROJECT_TIMESHEET_BATCH_MAX) {
        throw new DomainError(
          'TIME_ENTRY_BATCH_TOO_LARGE',
          422,
          'Tuần này có quá nhiều lượt ghi giờ nháp; hãy chọn lọc theo dự án hoặc gửi theo từng đợt',
        );
      }
      if (rows.some((r) => r.ended_at === null || r.duration_minutes === null)) {
        throw new DomainError(
          'TIME_ENTRY_RUNNING',
          409,
          'Bạn đang có đồng hồ bấm giờ chạy trong tuần này; hãy dừng bấm giờ trước khi gửi duyệt',
        );
      }
      if (rows.some((r) => r.project_status === 'archived')) {
        throw new DomainError('PROJECT_ARCHIVED', 409, 'Có lượt ghi giờ thuộc dự án đã lưu trữ nên không thể gửi duyệt');
      }
      lockedRows = rows;
    }

    if (lockedRows.length === 0) {
      ctx.audit({
        submittedCount: 0,
        ...(input.weekStartOn ? { weekStartOn: input.weekStartOn } : {}),
        ...(input.projectId ? { projectId: input.projectId } : {}),
      });
      return {
        submittedCount: 0,
        entryIds: [],
        submittedAt: null,
      };
    }

    const targetIds = lockedRows.map((r) => r.id);
    const updated = await ctx.trx
      .updateTable('ludy_projects.time_entry')
      .set({
        approval_status: 'submitted',
        submitted_at: ctx.now,
        submitted_by: callerUserId,
        rejection_note: null,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', targetIds)
      .where('approval_status', '=', 'draft')
      .returning('id')
      .execute();

    if (updated.length !== targetIds.length) {
      throw new DomainError(
        'TIME_ENTRY_INVALID_APPROVAL_STATE',
        409,
        'Trạng thái duyệt của một hoặc nhiều lượt ghi giờ vừa thay đổi; vui lòng tải lại',
      );
    }

    const projectIds = [...new Set(lockedRows.map((r) => r.project_id))];
    const submittedAt = ctx.now.toISOString();

    await ctx.emit('projects.time.submitted', {
      entryCount: targetIds.length,
      entryIds: targetIds,
      projectIds,
    });
    for (const pid of projectIds) {
      await ctx.activity('projects.project', pid, 'projects.time.submitted', 'Gửi duyệt lượt ghi giờ công');
    }
    ctx.audit({
      submittedCount: targetIds.length,
      entryIds: targetIds,
      projectIds,
      ...(input.weekStartOn ? { weekStartOn: input.weekStartOn } : {}),
    });

    return {
      submittedCount: targetIds.length,
      entryIds: targetIds,
      submittedAt,
    };
  },
});

export const projectTimeBatchApprove = defineCommand({
  name: 'projects.time.batch_approve',
  input: zProjectTimeBatchApproveInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'time_entry', [
      'approval_status',
      'submitted_at',
      'submitted_by',
      'approved_at',
      'approved_by',
      'rejection_note',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<ProjectTimeBatchApproveResult> => {
    const callerUserId = userOf(ctx.actor);

    let trimmedNote: string | null = null;
    if (input.decision === 'reject_to_draft') {
      const candidate = input.note?.trim() ?? '';
      if (candidate.length === 0 || candidate.length > PROJECT_TIME_REJECTION_NOTE_MAX) {
        throw new DomainError(
          'TIME_ENTRY_REJECTION_NOTE_REQUIRED',
          422,
          'Vui lòng nhập lý do từ chối (tối đa 500 ký tự) khi trả lượt ghi giờ về bản nháp',
        );
      }
      trimmedNote = candidate;
    }

    const uniqueIds = [...new Set(input.entryIds.map(canonicalUuid))].sort();
    const { rows } = await sql<{
      id: string;
      user_id: string | null;
      project_id: string;
      project_status: ProjectStatus;
      project_owner_user_id: string | null;
      is_template: boolean;
      task_visible: boolean;
      ended_at: Date | string | null;
      duration_minutes: number | null;
      approval_status: ProjectTimeApprovalStatus;
      billed_at: Date | string | null;
      finance_draft_id: string | null;
      hr_contractor_payout_id: string | null;
    }>`
      SELECT
        te.id,
        te.user_id,
        te.project_id,
        p.status AS project_status,
        p.owner_user_id AS project_owner_user_id,
        p.is_template,
        (te.task_id IS NULL OR t.id IS NOT NULL) AS task_visible,
        te.ended_at,
        te.duration_minutes,
        te.approval_status,
        te.billed_at,
        te.finance_draft_id,
        te.hr_contractor_payout_id
      FROM ludy_projects.time_entry te
      JOIN ludy_projects.project p
        ON p.org_id = te.org_id
       AND p.id = te.project_id
      LEFT JOIN ludy_kernel.task t
        ON t.org_id = te.org_id
       AND t.id = te.task_id
      WHERE te.org_id = ${ctx.orgId}::uuid
        AND te.id = ANY(${uniqueIds}::uuid[])
      ORDER BY te.id ASC
      FOR UPDATE OF te`.execute(ctx.trx);

    if (rows.length !== uniqueIds.length || rows.some((r) => !r.task_visible || r.is_template)) {
      throw new DomainError('TIME_ENTRY_NOT_FOUND', 404, 'Không tìm thấy một hoặc nhiều lượt ghi giờ');
    }

    // Check manager authority, self-approval separation of duties for non-admin project owners,
    // and project status atomically across all projects in the batch.
    for (const row of rows) {
      if (!canManageProject(ctx.role, callerUserId, row.project_owner_user_id)) {
        throw new DomainError(
          'FORBIDDEN',
          403,
          'Chỉ chủ dự án hoặc quản trị viên mới có thể duyệt hoặc từ chối lượt ghi giờ của dự án này',
        );
      }
      if (
        input.decision === 'approve' &&
        ctx.role !== 'owner' &&
        ctx.role !== 'admin' &&
        row.user_id !== null &&
        sameUuid(row.user_id, callerUserId)
      ) {
        throw new DomainError(
          'FORBIDDEN',
          403,
          'Chủ dự án không thể tự duyệt lượt ghi giờ của chính mình; vui lòng nhờ chủ sở hữu hoặc quản trị viên duyệt',
        );
      }
      if (row.project_status === 'archived') {
        throw new DomainError('PROJECT_ARCHIVED', 409, 'Dự án đã lưu trữ nên không thể duyệt giờ công');
      }
    }

    if (rows.some((r) => r.ended_at === null || r.duration_minutes === null)) {
      throw new DomainError(
        'TIME_ENTRY_RUNNING',
        409,
        'Không thể duyệt hoặc từ chối đồng hồ đang chạy',
      );
    }
    if (
      rows.some(
        (r) =>
          r.billed_at !== null ||
          r.finance_draft_id !== null ||
          r.hr_contractor_payout_id !== null,
      )
    ) {
      throw new DomainError(
        'TIME_ENTRY_HANDOFF_LOCKED',
        409,
        'Một hoặc nhiều lượt ghi giờ đã gắn hóa đơn hoặc phiếu chi CTV nên không thể thay đổi trạng thái duyệt',
      );
    }

    const targetIds = rows.map((r) => r.id);

    if (input.decision === 'approve') {
      if (rows.some((r) => r.approval_status !== 'submitted')) {
        throw new DomainError(
          'TIME_ENTRY_INVALID_APPROVAL_STATE',
          409,
          'Chỉ có thể duyệt các lượt ghi giờ đang chờ duyệt (submitted)',
        );
      }

      const updated = await ctx.trx
        .updateTable('ludy_projects.time_entry')
        .set({
          approval_status: 'approved',
          approved_at: ctx.now,
          approved_by: callerUserId,
          rejection_note: null,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', 'in', targetIds)
        .where('approval_status', '=', 'submitted')
        .returning('id')
        .execute();

      if (updated.length !== targetIds.length) {
        throw new DomainError(
          'TIME_ENTRY_INVALID_APPROVAL_STATE',
          409,
          'Trạng thái duyệt của một hoặc nhiều lượt ghi giờ vừa thay đổi',
        );
      }
    } else {
      if (rows.some((r) => r.approval_status === 'draft')) {
        throw new DomainError(
          'TIME_ENTRY_INVALID_APPROVAL_STATE',
          409,
          'Chỉ có thể trả về bản nháp các lượt ghi giờ đã gửi duyệt hoặc đã duyệt',
        );
      }

      const updated = await ctx.trx
        .updateTable('ludy_projects.time_entry')
        .set({
          approval_status: 'draft',
          submitted_at: null,
          submitted_by: null,
          approved_at: null,
          approved_by: null,
          rejection_note: trimmedNote,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', 'in', targetIds)
        .where('approval_status', 'in', ['submitted', 'approved'])
        .returning('id')
        .execute();

      if (updated.length !== targetIds.length) {
        throw new DomainError(
          'TIME_ENTRY_INVALID_APPROVAL_STATE',
          409,
          'Trạng thái duyệt của một hoặc nhiều lượt ghi giờ vừa thay đổi',
        );
      }
    }

    const projectIds = [...new Set(rows.map((r) => r.project_id))];
    const eventName = input.decision === 'approve' ? 'projects.time.approved' : 'projects.time.rejected';

    await ctx.emit(eventName, {
      decision: input.decision,
      updatedCount: targetIds.length,
      entryIds: targetIds,
      projectIds,
    });
    for (const pid of projectIds) {
      await ctx.activity(
        'projects.project',
        pid,
        eventName,
        input.decision === 'approve' ? 'Duyệt lượt ghi giờ công' : 'Trả lượt ghi giờ công về bản nháp',
      );
    }
    ctx.audit({
      decision: input.decision,
      updatedCount: targetIds.length,
      entryIds: targetIds,
      projectIds,
      ...(trimmedNote !== null
        ? { rejectionNote: auditValue(TIME_ENTRY, 'rejection_note', trimmedNote) }
        : {}),
    });

    return {
      decision: input.decision,
      updatedCount: targetIds.length,
      entryIds: targetIds,
      decidedAt: ctx.now.toISOString(),
    };
  },
});

export const projectTimeCreateFinanceInvoiceDraft = defineCommand({
  name: 'projects.time.create_finance_invoice_draft',
  input: zProjectTimeCreateFinanceInvoiceDraftInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  // Intentionally omits `writes`: calls nested `ctx.run('finance.einvoice_draft.save', ...)`,
  // which declares no `writes` of its own. Per packages/kernel-runtime/src/runtime.ts (#1710),
  // nested commands without `writes` count their table writes against the caller's declared write
  // set, so declaring `writes` here would fail at runtime (allowlisted in projects.test.ts).
  target: (input) => ({ type: 'projects.project', id: input.projectId }),
  handler: async (ctx, input): Promise<ProjectTimeCreateFinanceInvoiceDraftResult> => {
    const callerUserId = userOf(ctx.actor);

    if (!(await isModuleActive(ctx, 'finance'))) {
      throw new DomainError('MODULE_OFF', 404, 'Ứng dụng Tài chính chưa được bật cho công ty này', {
        module: 'finance',
      });
    }

    const tenantLocale = await ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select('base_currency')
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirstOrThrow();
    if (tenantLocale.base_currency !== 'VND') {
      throw new DomainError(
        'PROJECT_INVOICE_FINANCE_REQUIRES_VND',
        422,
        'Tạo nháp hóa đơn điện tử từ chấm công dự án hiện chỉ hỗ trợ tổ chức dùng đồng tiền cơ sở VND',
      );
    }

    const project = await loadNonTemplateProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertCanManage(ctx, project, callerUserId);
    assertNotArchived(project);

    const uniqueIds = [...new Set(input.entryIds.map(canonicalUuid))].sort();
    const { rows: lockedRows } = await sql<{
      id: string;
      task_id: string | null;
      task_title: string | null;
      task_visible: boolean;
      started_at: Date | string;
      ended_at: Date | string | null;
      duration_minutes: number | null;
      billable: boolean;
      hourly_rate: string | null;
      approval_status: ProjectTimeApprovalStatus;
      billed_at: Date | string | null;
      finance_draft_id: string | null;
    }>`
      SELECT
        te.id,
        te.task_id,
        t.title AS task_title,
        (te.task_id IS NULL OR t.id IS NOT NULL) AS task_visible,
        te.started_at,
        te.ended_at,
        te.duration_minutes,
        te.billable,
        te.hourly_rate::text AS hourly_rate,
        te.approval_status,
        te.billed_at,
        te.finance_draft_id
      FROM ludy_projects.time_entry te
      LEFT JOIN ludy_kernel.task t
        ON t.org_id = te.org_id
       AND t.id = te.task_id
      WHERE te.org_id = ${ctx.orgId}::uuid
        AND te.project_id = ${project.id}::uuid
        AND te.id = ANY(${uniqueIds}::uuid[])
      ORDER BY te.id ASC
      FOR UPDATE OF te`.execute(ctx.trx);

    if (lockedRows.length !== uniqueIds.length || lockedRows.some((r) => !r.task_visible)) {
      throw new DomainError('TIME_ENTRY_NOT_FOUND', 404, 'Không tìm thấy một hoặc nhiều lượt ghi giờ trong dự án này');
    }

    for (const row of lockedRows) {
      if (row.ended_at === null || row.duration_minutes === null) {
        throw new DomainError('TIME_ENTRY_RUNNING', 409, 'Không thể lập hóa đơn cho đồng hồ đang chạy');
      }
      if (row.approval_status !== 'approved') {
        throw new DomainError(
          'TIME_ENTRY_INVALID_APPROVAL_STATE',
          409,
          'Chỉ có thể tạo hóa đơn nháp Tài chính từ các lượt ghi giờ đã được duyệt',
        );
      }
      if (!row.billable) {
        throw new DomainError(
          'TIME_ENTRY_NOT_BILLABLE',
          422,
          'Chỉ có thể tạo hóa đơn nháp cho các lượt ghi giờ tính phí (billable)',
        );
      }
      if (row.billed_at !== null || row.finance_draft_id !== null) {
        throw new DomainError(
          'TIME_ENTRY_ALREADY_BILLED',
          409,
          'Một hoặc nhiều lượt ghi giờ đã được lập hóa đơn trước đó',
        );
      }
      if (row.hourly_rate === null || money(row.hourly_rate).lessThanOrEqualTo(0)) {
        throw new DomainError(
          'TIME_ENTRY_MISSING_RATE',
          422,
          'Tất cả lượt ghi giờ lập hóa đơn phải có đơn giá giờ lớn hơn 0',
        );
      }
    }

    // Validate currency & exchangeRate upfront before querying buyer or building lines.
    validateCurrencyExchangeRate(project.budget_currency, input.exchangeRate);

    const resolvedClientPartyId =
      input.clientPartyId !== undefined ? input.clientPartyId : project.client_party_id;
    if (resolvedClientPartyId) {
      await assertClientPartyExists(ctx.trx, ctx.orgId, resolvedClientPartyId);
    }

    const party = resolvedClientPartyId
      ? await ctx.trx
          .selectFrom('ludy_kernel.party')
          .select(['id', 'kind', 'name', 'tax_code', 'address', 'email'])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', resolvedClientPartyId)
          .executeTakeFirst()
      : undefined;

    const buyerKind: 'business' | 'individual' =
      party?.kind === 'person' ? 'individual' : 'business';
    const buyer = {
      kind: buyerKind,
      partyId: party?.id ?? null,
      taxCode: party?.tax_code?.trim() ? sliceUtf16Safe(party.tax_code.trim(), 20) : null,
      name: party?.name?.trim() ? sliceUtf16Safe(party.name.trim(), 400) : null,
      address: party?.address?.trim() ? sliceUtf16Safe(party.address.trim(), 500) : null,
      email: party?.email?.trim() ? sliceUtf16Safe(party.email.trim(), 254) : null,
      identity: null,
    };

    const orderedRows = [...lockedRows].sort((a, b) => {
      const tCmp = toDate(a.started_at).getTime() - toDate(b.started_at).getTime();
      return tCmp !== 0 ? tCmp : a.id.localeCompare(b.id);
    });

    interface LineBucket {
      taskTitle: string | null;
      entries: Array<{ durationMinutes: number; hourlyRate: string }>;
      totalMinutes: number;
    }

    const buckets: LineBucket[] = [];
    if (input.groupBy === 'entry') {
      for (const row of orderedRows) {
        buckets.push({
          taskTitle: row.task_title,
          entries: [{ durationMinutes: row.duration_minutes!, hourlyRate: row.hourly_rate! }],
          totalMinutes: row.duration_minutes!,
        });
      }
    } else {
      const byTask = new Map<string, LineBucket>();
      for (const row of orderedRows) {
        const key = row.task_id ?? UNASSIGNED_TASK_KEY;
        let bucket = byTask.get(key);
        if (!bucket) {
          bucket = {
            taskTitle: row.task_title,
            entries: [],
            totalMinutes: 0,
          };
          byTask.set(key, bucket);
          buckets.push(bucket);
        }
        bucket.entries.push({
          durationMinutes: row.duration_minutes!,
          hourlyRate: row.hourly_rate!,
        });
        bucket.totalMinutes += row.duration_minutes!;
      }
    }

    let totalMinutes = 0;
    let totalNativeDec = money('0');
    let totalVndDec = money('0');
    let appliedExchangeRate: string | null = null;

    const draftDate = input.invoiceDate ?? vietnamToday(ctx.now);
    const resolvedVatRate = input.vatRate ?? defaultSalesVatRate(draftDate);
    if (resolvedVatRate === '8%' && !reducedRateApplies(draftDate)) {
      const tenant = await ctx.trx
        .selectFrom('ludy_kernel.tenant')
        .select('localization_pack')
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirst();
      if (tenant?.localization_pack !== 'global') {
        throw new DomainError(
          'TIME_ENTRY_VAT_OUTSIDE_REDUCED_PERIOD',
          422,
          `Thuế suất GTGT 8% không còn hiệu lực vào ngày ${draftDate}. Vui lòng chọn thuế suất phù hợp (ví dụ 10%).`,
        );
      }
    }

    const draftLines = buckets.map((bucket) => {
      const calc = computeTimesheetInvoiceLineVnd(
        bucket.entries,
        project.budget_currency,
        input.exchangeRate,
      );
      appliedExchangeRate = calc.appliedExchangeRate;
      totalMinutes += bucket.totalMinutes;
      totalNativeDec = totalNativeDec.plus(money(calc.nativeAmount));
      totalVndDec = totalVndDec.plus(money(calc.vndAmount));
      return {
        description: buildTimesheetInvoiceLineDescription({
          projectName: project.name,
          taskTitle: bucket.taskTitle,
          entryCount: bucket.entries.length,
          totalHours: computeTimeHoursString(bucket.totalMinutes),
          currency: project.budget_currency,
          nativeAmount: calc.nativeAmount,
          appliedExchangeRate: calc.appliedExchangeRate,
        }),
        unit: 'Gói giờ công',
        quantity: '1',
        unitPrice: calc.vndAmount,
        vatRate: resolvedVatRate,
      };
    });

    const savedDraft = await ctx.run<{
      id: string;
      legalEntityId: string;
      state: string;
      total: string;
    }>('finance.einvoice_draft.save', {
      draftId: null,
      legalEntityId: input.legalEntityId ?? null,
      date: draftDate,
      saleDate: null,
      lateReason: null,
      seriesId: null,
      buyer,
      lines: draftLines,
    });

    if (money(savedDraft.total).lessThanOrEqualTo(0)) {
      throw new DomainError(
        'TIME_ENTRY_INVALID_VND_AMOUNT',
        422,
        'Tổng tiền hóa đơn nháp phải lớn hơn 0 đồng',
      );
    }

    const requestedRef =
      input.invoiceRef !== undefined && input.invoiceRef !== null && input.invoiceRef.trim().length > 0
        ? sliceUtf16Safe(input.invoiceRef.trim(), PROJECT_TIME_INVOICE_REF_MAX)
        : null;
    const invoiceRef = requestedRef ?? `DRAFT-${savedDraft.id.slice(0, 8).toUpperCase()}`;

    const targetIds = orderedRows.map((r) => r.id);
    const updated = await ctx.trx
      .updateTable('ludy_projects.time_entry')
      .set({
        billed_at: ctx.now,
        invoice_ref: invoiceRef,
        finance_draft_id: savedDraft.id,
        finance_handoff_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', 'in', targetIds)
      .where('billed_at', 'is', null)
      .where('finance_draft_id', 'is', null)
      .returning('id')
      .execute();

    if (updated.length !== targetIds.length) {
      throw new DomainError(
        'TIME_ENTRY_ALREADY_BILLED',
        409,
        'Một hoặc nhiều lượt ghi giờ đã được lập hóa đơn trước đó',
      );
    }

    const nowIso = ctx.now.toISOString();
    const totalNativeAmount = totalNativeDec.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
    const totalVndAmount = totalVndDec.toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toFixed(0);
    const totalHours = computeTimeHoursString(totalMinutes);

    await ctx.emit('projects.time.finance_draft_created', {
      projectId: project.id,
      financeDraftId: savedDraft.id,
      entryCount: targetIds.length,
      entryIds: targetIds,
    });
    await ctx.activity(
      'projects.project',
      project.id,
      'projects.time.finance_draft_created',
      'Tạo bản nháp hóa đơn Tài chính từ giờ công đã duyệt',
    );
    ctx.audit({
      projectId: project.id,
      financeDraftId: savedDraft.id,
      entryCount: targetIds.length,
      entryIds: targetIds,
      currency: project.budget_currency,
      totalNativeAmount,
      totalVndAmount,
      ...(appliedExchangeRate !== null ? { appliedExchangeRate } : {}),
      invoiceRef: auditValue(TIME_ENTRY, 'invoice_ref', invoiceRef),
    });

    return {
      projectId: project.id,
      financeDraftId: savedDraft.id,
      financeDraftState: savedDraft.state,
      financeDraftTotal: savedDraft.total,
      invoiceRef,
      billedAt: nowIso,
      financeHandoffAt: nowIso,
      entryCount: targetIds.length,
      entryIds: targetIds,
      totalMinutes,
      totalHours,
      currency: project.budget_currency,
      totalNativeAmount,
      totalVndAmount,
      appliedExchangeRate,
      lineCount: draftLines.length,
    };
  },
});

export const projectTimeUnmarkFinanceDraft = defineCommand({
  name: 'projects.time.unmark_finance_draft',
  input: zProjectTimeUnmarkFinanceDraftInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'time_entry', [
      'billed_at',
      'invoice_ref',
      'finance_draft_id',
      'finance_handoff_at',
      'updated_at',
    ]),
  ],
  target: (input) => ({ type: 'projects.project', id: input.projectId }),
  handler: async (ctx, input): Promise<ProjectTimeUnmarkFinanceDraftResult> => {
    const callerUserId = userOf(ctx.actor);
    const project = await loadNonTemplateProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertCanManage(ctx, project, callerUserId);
    assertNotArchived(project);

    const uniqueIds = [...new Set(input.entryIds.map(canonicalUuid))].sort();
    const { rows: lockedRows } = await sql<{
      id: string;
      task_visible: boolean;
      billed_at: Date | string | null;
      invoice_ref: string | null;
      finance_draft_id: string | null;
      finance_handoff_at: Date | string | null;
    }>`
      SELECT
        te.id,
        (te.task_id IS NULL OR t.id IS NOT NULL) AS task_visible,
        te.billed_at,
        te.invoice_ref,
        te.finance_draft_id,
        te.finance_handoff_at
      FROM ludy_projects.time_entry te
      LEFT JOIN ludy_kernel.task t
        ON t.org_id = te.org_id
       AND t.id = te.task_id
      WHERE te.org_id = ${ctx.orgId}::uuid
        AND te.project_id = ${project.id}::uuid
        AND te.id = ANY(${uniqueIds}::uuid[])
      ORDER BY te.id ASC
      FOR UPDATE OF te`.execute(ctx.trx);

    if (lockedRows.length !== uniqueIds.length || lockedRows.some((r) => !r.task_visible)) {
      throw new DomainError('TIME_ENTRY_NOT_FOUND', 404, 'Không tìm thấy một hoặc nhiều lượt ghi giờ trong dự án này');
    }

    const linkedDraftIds = [
      ...new Set(
        lockedRows
          .map((r) => r.finance_draft_id)
          .filter((id): id is string => typeof id === 'string'),
      ),
    ];

    if (linkedDraftIds.length > 0) {
      const financeEnabled = await isModuleActive(ctx, 'finance');
      if (!financeEnabled) {
        throw new DomainError(
          'TIME_ENTRY_INVOICE_UNVERIFIED',
          409,
          'Ứng dụng Tài chính đang tắt nên không thể xác minh trạng thái hóa đơn điện tử trước khi gỡ đánh dấu',
        );
      }

      const seesEveryEntity = await callerSeesEveryEntity(ctx.trx);
      if (!seesEveryEntity) {
        throw new DomainError(
          'TIME_ENTRY_INVOICE_UNVERIFIED',
          409,
          'Chỉ người dùng có quyền xem toàn bộ pháp nhân mới có thể xác minh hóa đơn điện tử đã xóa trước khi gỡ đánh dấu',
        );
      }

      for (const draftId of linkedDraftIds) {
        try {
          const lookup = await ctx.query<FinanceDraftLookupResult>('finance.einvoice_draft.get', {
            draftId,
          });
          if (lookup.status !== 'ok') {
            throw new DomainError(
              'TIME_ENTRY_INVOICE_UNVERIFIED',
              409,
              'Không thể xác minh trạng thái bản nháp hóa đơn điện tử trước khi gỡ đánh dấu',
            );
          }
          if (lookup.value.state === 'draft') {
            throw new DomainError(
              'TIME_ENTRY_INVOICE_DRAFT_ACTIVE',
              409,
              'Bản nháp hóa đơn điện tử liên kết vẫn đang tồn tại trong Tài chính; hãy xóa bản nháp đó trong Tài chính trước khi gỡ đánh dấu',
            );
          }
          // Note: `finance.einvoice_draft.delete` hard-deletes the row (causing 404 caught below),
          // and `EINVOICE_DRAFT_STATES` has no soft-deleted/void state; any surviving non-draft row
          // has already left draft (submitting/pending/issued/rejected/failed) and cannot be unmarked.
          throw new DomainError(
            'TIME_ENTRY_INVOICE_ISSUED',
            409,
            'Không thể gỡ đánh dấu hóa đơn cho lượt giờ thuộc hóa đơn điện tử đã phát hành hoặc đang xử lý',
          );
        } catch (err) {
          if (err instanceof DomainError && err.status === 404) {
            // Verified with wildcard `le_scope`: draft is confirmed deleted in Finance.
            continue;
          }
          if (err instanceof DomainError && err.status === 403) {
            throw new DomainError(
              'TIME_ENTRY_INVOICE_UNVERIFIED',
              409,
              'Bạn không có quyền xem hóa đơn điện tử liên kết để xác minh trạng thái trước khi gỡ đánh dấu',
            );
          }
          throw err;
        }
      }
    }

    const billedIds = lockedRows
      .filter(
        (r) =>
          r.billed_at !== null ||
          r.invoice_ref !== null ||
          r.finance_draft_id !== null ||
          r.finance_handoff_at !== null,
      )
      .map((r) => r.id);

    if (billedIds.length > 0) {
      await ctx.trx
        .updateTable('ludy_projects.time_entry')
        .set({
          billed_at: null,
          invoice_ref: null,
          finance_draft_id: null,
          finance_handoff_at: null,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('id', 'in', billedIds)
        .execute();

      await ctx.emit('projects.time.finance_draft_unmarked', {
        projectId: project.id,
        unmarkedCount: billedIds.length,
        entryIds: billedIds,
        unlinkedDraftIds: linkedDraftIds,
      });
      await ctx.activity(
        'projects.project',
        project.id,
        'projects.time.finance_draft_unmarked',
        'Gỡ liên kết bản nháp hóa đơn Tài chính khỏi giờ công',
      );
    }

    ctx.audit({
      projectId: project.id,
      unmarkedCount: billedIds.length,
      entryIds: billedIds,
      unlinkedDraftIds: linkedDraftIds,
    });

    return {
      projectId: project.id,
      unmarkedCount: billedIds.length,
      entryIds: billedIds,
      unlinkedDraftIds: linkedDraftIds,
    };
  },
});

export const projectTimeHandoffHrContractorPayout = defineCommand({
  name: 'projects.time.handoff_hr_contractor_payout',
  input: zProjectTimeHandoffHrContractorPayoutInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'time_entry', [
      'hr_contractor_payout_id',
      'hr_payout_handoff_at',
      'updated_at',
    ]),
  ],
  target: (input) => ({ type: 'projects.project', id: input.projectId }),
  handler: async (ctx, input): Promise<ProjectTimeHandoffHrContractorPayoutResult> => {
    const callerUserId = userOf(ctx.actor);

    if (!(await isModuleActive(ctx, 'hr'))) {
      throw new DomainError('MODULE_OFF', 404, 'Ứng dụng Nhân sự (HR) chưa được bật cho công ty này', {
        module: 'hr',
      });
    }

    const project = await loadNonTemplateProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertCanManage(ctx, project, callerUserId);
    assertNotArchived(project);

    const uniqueIds = [...new Set(input.entryIds.map(canonicalUuid))].sort();
    const { rows: lockedRows } = await sql<{
      id: string;
      task_visible: boolean;
      user_id: string | null;
      ended_at: Date | string | null;
      duration_minutes: number | null;
      hourly_rate: string | null;
      cost_rate: string | null;
      approval_status: ProjectTimeApprovalStatus;
      hr_contractor_payout_id: string | null;
    }>`
      SELECT
        te.id,
        (te.task_id IS NULL OR t.id IS NOT NULL) AS task_visible,
        te.user_id,
        te.ended_at,
        te.duration_minutes,
        te.hourly_rate::text AS hourly_rate,
        te.cost_rate::text AS cost_rate,
        te.approval_status,
        te.hr_contractor_payout_id
      FROM ludy_projects.time_entry te
      LEFT JOIN ludy_kernel.task t
        ON t.org_id = te.org_id
       AND t.id = te.task_id
      WHERE te.org_id = ${ctx.orgId}::uuid
        AND te.project_id = ${project.id}::uuid
        AND te.id = ANY(${uniqueIds}::uuid[])
      ORDER BY te.id ASC
      FOR UPDATE OF te`.execute(ctx.trx);

    if (lockedRows.length !== uniqueIds.length || lockedRows.some((r) => !r.task_visible)) {
      throw new DomainError('TIME_ENTRY_NOT_FOUND', 404, 'Không tìm thấy một hoặc nhiều lượt ghi giờ trong dự án này');
    }

    const distinctUsers = new Set<string>();
    const projectDefaultCostRate = formatCostDecimalOutput(project.default_hourly_cost_rate);
    const calcEntries: Array<{ durationMinutes: number; hourlyRate: string }> = [];
    let totalMinutes = 0;

    for (const row of lockedRows) {
      if (row.ended_at === null || row.duration_minutes === null) {
        throw new DomainError('TIME_ENTRY_RUNNING', 409, 'Không thể tạo phiếu chi CTV cho đồng hồ đang chạy');
      }
      if (row.approval_status !== 'approved') {
        throw new DomainError(
          'TIME_ENTRY_INVALID_APPROVAL_STATE',
          409,
          'Chỉ có thể bàn giao phiếu chi CTV cho các lượt ghi giờ đã được duyệt',
        );
      }
      if (row.hr_contractor_payout_id !== null) {
        throw new DomainError(
          'TIME_ENTRY_ALREADY_HANDED_OFF_HR',
          409,
          'Một hoặc nhiều lượt ghi giờ đã được bàn giao sang phiếu chi CTV trước đó',
        );
      }
      if (row.user_id === null) {
        throw new DomainError(
          'TIME_ENTRY_MIXED_USERS',
          422,
          'Mỗi lượt ghi giờ bàn giao phiếu chi CTV phải gắn với một thành viên cụ thể',
        );
      }
      distinctUsers.add(canonicalUuid(row.user_id));
      if (distinctUsers.size > 1) {
        throw new DomainError(
          'TIME_ENTRY_MIXED_USERS',
          422,
          'Các lượt ghi giờ trong cùng một phiếu chi CTV phải thuộc cùng một thành viên',
        );
      }

      const resolvedRate = resolveContractorHourlyRate({
        rateSource: input.rateSource,
        entryCostRate: formatCostDecimalOutput(row.cost_rate),
        projectDefaultCostRate,
        entryHourlyRate: formatHourlyRateOutput(row.hourly_rate),
        overrideHourlyRate: input.overrideHourlyRate,
      });
      calcEntries.push({
        durationMinutes: row.duration_minutes,
        hourlyRate: resolvedRate,
      });
      totalMinutes += row.duration_minutes;
    }

    const batchUserId = lockedRows[0]!.user_id!;
    const { nativeAmount, grossVnd, appliedExchangeRate } = computeContractorPayoutGrossVnd(
      calcEntries,
      project.budget_currency,
      input.exchangeRate,
    );

    const payoutDate = input.payoutDate ?? vietnamToday(ctx.now);
    const totalHours = computeTimeHoursString(totalMinutes);
    const description = buildContractorPayoutDescription({
      base: input.description,
      projectName: project.name,
      entryCount: lockedRows.length,
      totalHours,
      currency: project.budget_currency,
      nativeAmount,
      appliedExchangeRate,
    });
    const trimmedNotes =
      input.notes !== undefined && input.notes !== null && input.notes.trim().length > 0
        ? input.notes.trim()
        : null;

    // Preserves HR's MANAGERS + hr.payroll.run RBAC and TT111/2013 PIT calculation inside HR.
    const payout = await ctx.run<HrContractorPayoutCreateResult>('hr.contractor.payout.create', {
      contractorId: input.contractorId,
      payoutDate,
      description,
      costFunction: input.costFunction,
      grossAmount: grossVnd,
      paymentMethod: input.paymentMethod,
      ...(trimmedNotes !== null ? { notes: trimmedNotes } : {}),
    });

    const targetIds = lockedRows.map((r) => r.id);
    const updated = await ctx.trx
      .updateTable('ludy_projects.time_entry')
      .set({
        hr_contractor_payout_id: payout.payoutId,
        hr_payout_handoff_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', 'in', targetIds)
      .where('hr_contractor_payout_id', 'is', null)
      .returning('id')
      .execute();

    if (updated.length !== targetIds.length) {
      throw new DomainError(
        'TIME_ENTRY_ALREADY_HANDED_OFF_HR',
        409,
        'Một hoặc nhiều lượt ghi giờ đã được bàn giao sang phiếu chi CTV trước đó',
      );
    }

    const hrPayoutHandoffAt = ctx.now.toISOString();

    await ctx.emit('projects.time.hr_payout_handed_off', {
      projectId: project.id,
      contractorId: payout.contractorId,
      hrContractorPayoutId: payout.payoutId,
      entryCount: targetIds.length,
      entryIds: targetIds,
    });
    await ctx.activity(
      'projects.project',
      project.id,
      'projects.time.hr_payout_handed_off',
      'Bàn giao giờ công đã duyệt sang phiếu chi CTV (HR)',
    );
    // Classified HR compensation figures (gross/PIT/net) are audited by hr.contractor.payout.create.
    ctx.audit({
      projectId: project.id,
      contractorId: payout.contractorId,
      userId: batchUserId,
      hrContractorPayoutId: payout.payoutId,
      entryCount: targetIds.length,
      entryIds: targetIds,
      currency: project.budget_currency,
      rateSource: input.rateSource,
      totalNativeAmount: nativeAmount,
      ...(appliedExchangeRate !== null ? { appliedExchangeRate } : {}),
    });

    return {
      projectId: project.id,
      contractorId: payout.contractorId,
      userId: batchUserId,
      hrContractorPayoutId: payout.payoutId,
      payoutStatus: payout.status,
      payoutDate,
      hrPayoutHandoffAt,
      entryCount: targetIds.length,
      entryIds: targetIds,
      totalMinutes,
      totalHours,
      currency: project.budget_currency,
      rateSource: input.rateSource,
      totalNativeAmount: nativeAmount,
      grossAmount: grossVnd,
      pitRate: payout.pitRate,
      pitAmount: payout.pitAmount,
      netAmount: payout.netAmount,
      exemptionCommitmentId: payout.exemptionCommitmentId,
      splitPaymentWarning: payout.splitPaymentWarning,
      appliedExchangeRate,
    };
  },
});

export const projectTimeUnmarkHrPayout = defineCommand({
  name: 'projects.time.unmark_hr_payout',
  input: zProjectTimeUnmarkHrPayoutInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'time_entry', [
      'hr_contractor_payout_id',
      'hr_payout_handoff_at',
      'updated_at',
    ]),
  ],
  target: (input) => ({ type: 'projects.project', id: input.projectId }),
  handler: async (ctx, input): Promise<ProjectTimeUnmarkHrPayoutResult> => {
    const callerUserId = userOf(ctx.actor);
    const project = await loadNonTemplateProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertCanManage(ctx, project, callerUserId);
    assertNotArchived(project);

    const uniqueIds = [...new Set(input.entryIds.map(canonicalUuid))].sort();
    const { rows: lockedRows } = await sql<{
      id: string;
      task_visible: boolean;
      hr_contractor_payout_id: string | null;
      hr_payout_handoff_at: Date | string | null;
    }>`
      SELECT
        te.id,
        (te.task_id IS NULL OR t.id IS NOT NULL) AS task_visible,
        te.hr_contractor_payout_id,
        te.hr_payout_handoff_at
      FROM ludy_projects.time_entry te
      LEFT JOIN ludy_kernel.task t
        ON t.org_id = te.org_id
       AND t.id = te.task_id
      WHERE te.org_id = ${ctx.orgId}::uuid
        AND te.project_id = ${project.id}::uuid
        AND te.id = ANY(${uniqueIds}::uuid[])
      ORDER BY te.id ASC
      FOR UPDATE OF te`.execute(ctx.trx);

    if (lockedRows.length !== uniqueIds.length || lockedRows.some((r) => !r.task_visible)) {
      throw new DomainError('TIME_ENTRY_NOT_FOUND', 404, 'Không tìm thấy một hoặc nhiều lượt ghi giờ trong dự án này');
    }

    const linkedPayoutIds = [
      ...new Set(
        lockedRows
          .map((r) => r.hr_contractor_payout_id)
          .filter((id): id is string => typeof id === 'string')
          .map(canonicalUuid),
      ),
    ];

    if (linkedPayoutIds.length > 0) {
      const hrEnabled = await isModuleActive(ctx, 'hr');
      if (!hrEnabled) {
        throw new DomainError(
          'TIME_ENTRY_HR_PAYOUT_UNVERIFIED',
          409,
          'Ứng dụng Nhân sự (HR) đang tắt nên không thể xác minh trạng thái phiếu chi CTV trước khi gỡ liên kết',
        );
      }

      const statusByPayoutId = new Map<string, HrContractorPayoutStatusItem['status']>();
      for (let i = 0; i < linkedPayoutIds.length; i += HR_PAYOUT_LIVE_LOOKUP_MAX) {
        const chunk = linkedPayoutIds.slice(i, i + HR_PAYOUT_LIVE_LOOKUP_MAX);
        try {
          const lookup = await ctx.query<HrContractorPayoutStatusItem[]>('hr.contractor.payout.statuses', {
            payoutIds: chunk,
          });
          if (lookup.status !== 'ok') {
            throw new DomainError(
              'TIME_ENTRY_HR_PAYOUT_UNVERIFIED',
              409,
              'Không thể xác minh trạng thái phiếu chi CTV trước khi gỡ liên kết',
            );
          }
          for (const item of lookup.value) {
            statusByPayoutId.set(canonicalUuid(item.payoutId), item.status);
          }
        } catch (err) {
          if (err instanceof DomainError && err.status === 403) {
            throw new DomainError(
              'TIME_ENTRY_HR_PAYOUT_UNVERIFIED',
              409,
              'Bạn không có quyền quản lý Nhân sự để xác minh trạng thái phiếu chi CTV trước khi gỡ liên kết',
            );
          }
          throw err;
        }
      }

      // Fail closed: HR contractor payout records are append-only (DELETE USING false) and gated
      // by restrictive RLS policies (`le_scope`, `owner_admin`, `mcp_sealed_closed`). A missing row
      // in the status lookup NEVER proves deletion; only an explicit `'void'` status allows unlinking.
      for (const payoutId of linkedPayoutIds) {
        const status = statusByPayoutId.get(payoutId);
        if (status === undefined) {
          throw new DomainError(
            'TIME_ENTRY_HR_PAYOUT_UNVERIFIED',
            409,
            'Không tìm thấy hoặc không thể xác minh trạng thái phiếu chi CTV liên kết trong Nhân sự; chỉ được gỡ liên kết khi phiếu chi đã chuyển trạng thái đã hủy (void)',
          );
        }
        if (status === 'void') {
          continue;
        }
        throw new DomainError(
          'TIME_ENTRY_HR_PAYOUT_ACTIVE',
          409,
          'Phiếu chi CTV liên kết vẫn đang hoạt động (nháp, đã duyệt hoặc đã chi); hãy hủy phiếu chi trong Nhân sự trước khi gỡ liên kết',
        );
      }
    }

    const handedOffIds = lockedRows
      .filter((r) => r.hr_contractor_payout_id !== null || r.hr_payout_handoff_at !== null)
      .map((r) => r.id);

    if (handedOffIds.length > 0) {
      await ctx.trx
        .updateTable('ludy_projects.time_entry')
        .set({
          hr_contractor_payout_id: null,
          hr_payout_handoff_at: null,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('id', 'in', handedOffIds)
        .execute();

      await ctx.emit('projects.time.hr_payout_unmarked', {
        projectId: project.id,
        unmarkedCount: handedOffIds.length,
        entryIds: handedOffIds,
        unlinkedPayoutIds: linkedPayoutIds,
      });
      await ctx.activity(
        'projects.project',
        project.id,
        'projects.time.hr_payout_unmarked',
        'Gỡ liên kết phiếu chi CTV (HR) đã hủy khỏi giờ công',
      );
    }

    ctx.audit({
      projectId: project.id,
      unmarkedCount: handedOffIds.length,
      entryIds: handedOffIds,
      unlinkedPayoutIds: linkedPayoutIds,
    });

    return {
      projectId: project.id,
      unmarkedCount: handedOffIds.length,
      entryIds: handedOffIds,
      unlinkedPayoutIds: linkedPayoutIds,
    };
  },
});

export const projectTimesheetBridgeCommands = [
  projectTimeBatchSubmit,
  projectTimeBatchApprove,
  projectTimeCreateFinanceInvoiceDraft,
  projectTimeUnmarkFinanceDraft,
  projectTimeHandoffHrContractorPayout,
  projectTimeUnmarkHrPayout,
] as const;

export const projectTimesheetBridgeQueries = [projectTimeWeeklyGrid] as const;
