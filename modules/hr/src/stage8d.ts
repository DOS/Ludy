// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 8D (#5425): SME offboarding checklists + termination PDF (`ludy_hr.offboarding_task`),
// manager-employee 1:1 OKR check-in notes (`ludy_hr.one_on_one_note`), and anonymous pulse eNPS
// surveys (`ludy_hr.pulse_survey`, `ludy_hr.pulse_response`) with strict >= 5 privacy threshold.
// Zero direct zod imports in @ludy/mod-hr: all schemas come from @ludy/kernel-contract.
import { createHash, randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { memberProfiles } from '@ludy/kernel';
import {
  HR_PULSE_MIN_RESPONSES,
  buildHrDeepLinkPath,
  tableWrite,
  validateHrChatSummaryMeta,
  vietnamToday,
  type HrPayrollInputs,
  zHrOffboardingBootstrap,
  zHrOffboardingChecklistAsk,
  zHrOffboardingClearanceRemind,
  zHrOffboardingCompleteTermination,
  zHrOffboardingPdfAsk,
  zHrOffboardingRevokeAccess,
  zHrOffboardingSyncSettlement,
  zHrOffboardingTaskAdd,
  zHrOffboardingTaskUpdate,
  zHrOneOnOneAiSourceAsk,
  zHrOneOnOneCreate,
  zHrOneOnOneDraftAudit,
  zHrOneOnOneListAsk,
  zHrOneOnOneUpdate,
  zHrPayrollInputs,
  zHrPulseSurveyCreate,
  zHrPulseSurveyListAsk,
  zHrPulseSurveyResultsAsk,
  zHrPulseSurveySetStatus,
  zHrPulseThemeAudit,
  zHrSelfPulseSubmit,
  type HrOffboardingAssetSummary,
  type HrOffboardingBootstrapResult,
  type HrOffboardingChecklistView,
  type HrOffboardingClearanceRemindResult,
  type HrOffboardingCompleteTerminationResult,
  type HrOffboardingPdfResult,
  type HrOffboardingPreExitReadiness,
  type HrOffboardingRevokeAccessResult,
  type HrOffboardingSettlementPreview,
  type HrOffboardingSyncSettlementResult,
  type HrOffboardingTaskCategory,
  type HrOffboardingTaskStatus,
  type HrOffboardingTaskView,
  type HrOffboardingTaskWriteResult,
  type HrOneOnOneListResult,
  type HrOneOnOneNoteView,
  type HrOneOnOneObjectiveOption,
  type HrOneOnOneParticipantOption,
  type HrOneOnOneWriteResult,
  type HrPulseAggregateView,
  type HrPulseSurveyStatus,
  type HrPulseSurveyView,
  type HrPulseSurveyWriteResult,
  type HrSelfPulseSubmitResult,
  type HrSelfPulseSurveyView,
  type HrSeveranceTerminationReason,
} from '@ludy/kernel-contract';
import {
  calculateSeveranceAllowance,
  countCompletedCalendarMonths,
  formatPayrollAmount,
  money,
  payrollCurrencyMinorUnits,
  sum,
  toMoney,
  type LeaveEntry,
} from '@ludy/l10n-vn';
import {
  DomainError,
  defineCommand,
  defineQuery,
  type CommandDef,
  type QueryContext,
  type QueryDef,
} from '@ludy/kernel-runtime';
import { defaultEmployeeCode, sanitizeNoEmDash as sanitizeBaseNoEmDash } from './contract-pdf.ts';
import {
  MANAGERS,
  assertLegalEntityAllowed,
  loadEmployee,
  lockEmployeeErasure,
  memberLabel,
  requireActive,
  userOf,
} from './employees.ts';
import { computeAnnualLeaveBalance } from './leave.ts';
import { STAFF_ROLES, resolveSelfEmployee, selfNotLinked } from './leave-requests.ts';
import { hrManifest } from './manifest.ts';
import { computeObjectiveProgressPct, currentVietnamQuarter } from './okr.ts';
import {
  offboardingPdfFilename,
  offboardingPdfTitle,
  renderOffboardingMinutesPdf,
} from './offboarding-pdf.ts';
import { isoDate as iso, monthEnd, previousMonth, termsInForceForMonth } from './payroll-dates.ts';
import {
  LINE_UPDATE_COLUMNS,
  figuresOf,
  loadGlobalRulesForRun,
  parseInputs,
  peopleOf,
  rulesForEmployee,
  type Person,
} from './payroll-run.ts';

const OWNERS = ['owner'] as const;
const APPROVED_PAYROLL_STATUSES = ['approved', 'paid', 'closed'] as const;
const INELIGIBLE_SEVERANCE_REASONS = new Set<string>([
  'retirement_pension',
  'disciplinary_dismissal',
  'unlawful_resignation',
  'job_loss_redundancy',
]);

export interface OpenSalaryAdvanceSummary {
  count: number;
  totalAmount: string;
  requestIds: Set<string>;
}

type AdvanceReqRow = {
  id: string;
  employee_id: string;
  amount: string;
  status: string;
  payroll_run_id: string | null;
};

type AdvanceInstRow = {
  request_id: string;
  employee_id: string;
  amount: string;
  status: string;
};

type AdvanceRunRow = {
  id: string;
  status: string;
};

type AdvanceLineRow = {
  run_id: string;
  employee_id: string;
  inputs: unknown;
};

/**
 * Loads genuinely open salary advances per employee using flat single-table queries:
 * - all `status = 'scheduled'` installments on pending/approved requests (even if linked to a draft payroll run), plus
 * - legacy installment-less requests unless linked to an approved/paid/closed run whose pay line has `advanceFromRequests === true`.
 */
export async function loadOpenSalaryAdvancesByEmployee(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  employeeIds: readonly string[],
  legalEntityId?: string,
): Promise<Map<string, OpenSalaryAdvanceSummary>> {
  const byEmp = new Map<string, { amounts: string[]; requestIds: Set<string> }>();
  if (employeeIds.length === 0) return new Map();

  let reqQ = ctx.trx
    .selectFrom('ludy_hr.salary_advance_request')
    .select(['id', 'employee_id', 'amount', 'status', 'payroll_run_id'])
    .where('org_id', '=', ctx.orgId)
    .where('employee_id', 'in', [...employeeIds])
    .where('status', 'in', ['pending_l1', 'pending_final', 'approved']);
  if (legalEntityId) {
    reqQ = reqQ.where('legal_entity_id', '=', legalEntityId);
  }
  const reqRows: AdvanceReqRow[] = await reqQ.execute();
  if (reqRows.length === 0) return new Map();

  const requestIds = reqRows.map((r) => r.id);
  const payrollRunIds = [
    ...new Set(
      reqRows
        .filter((r) => r.status === 'approved' && r.payroll_run_id !== null)
        .map((r) => r.payroll_run_id as string),
    ),
  ];

  let instQ = ctx.trx
    .selectFrom('ludy_hr.salary_advance_installment')
    .select(['request_id', 'employee_id', 'amount', 'status'])
    .where('org_id', '=', ctx.orgId)
    .where('request_id', 'in', requestIds);
  if (legalEntityId) {
    instQ = instQ.where('legal_entity_id', '=', legalEntityId);
  }

  const [instRows, runRows, lineRows]: [AdvanceInstRow[], AdvanceRunRow[], AdvanceLineRow[]] = await Promise.all([
    instQ.execute(),
    payrollRunIds.length === 0
      ? Promise.resolve<AdvanceRunRow[]>([])
      : ctx.trx
          .selectFrom('ludy_hr.payroll_run')
          .select(['id', 'status'])
          .where('org_id', '=', ctx.orgId)
          .where('id', 'in', payrollRunIds)
          .execute(),
    payrollRunIds.length === 0
      ? Promise.resolve<AdvanceLineRow[]>([])
      : ctx.trx
          .selectFrom('ludy_hr.payroll_line')
          .select(['run_id', 'employee_id', 'inputs'])
          .where('org_id', '=', ctx.orgId)
          .where('run_id', 'in', payrollRunIds)
          .where('employee_id', 'in', [...employeeIds])
          .where('kind', '=', 'pay')
          .where('status', '=', 'calculated')
          .execute(),
  ]);

  const hasInstallments = new Set<string>();
  const record = (employeeId: string, requestId: string, amount: string) => {
    const entry = byEmp.get(employeeId) ?? { amounts: [], requestIds: new Set<string>() };
    entry.amounts.push(amount);
    entry.requestIds.add(requestId);
    byEmp.set(employeeId, entry);
  };

  for (const inst of instRows) {
    hasInstallments.add(inst.request_id);
    if (inst.status === 'scheduled') {
      record(inst.employee_id, inst.request_id, inst.amount);
    }
  }

  const runStatusById = new Map(runRows.map((r) => [r.id, r.status]));
  const lineInputsByRunEmp = new Map(lineRows.map((l) => [`${l.run_id}:${l.employee_id}`, l.inputs]));

  for (const req of reqRows) {
    if (hasInstallments.has(req.id)) continue;
    const runStatus = req.payroll_run_id ? runStatusById.get(req.payroll_run_id) : undefined;
    const lineInputs = req.payroll_run_id ? lineInputsByRunEmp.get(`${req.payroll_run_id}:${req.employee_id}`) : undefined;
    const genuinelyDeducted =
      req.status === 'approved' &&
      req.payroll_run_id !== null &&
      runStatus !== undefined &&
      (APPROVED_PAYROLL_STATUSES as readonly string[]).includes(runStatus) &&
      lineInputs !== undefined &&
      lineInputs !== null &&
      safeParsePayrollInputs(lineInputs).advanceFromRequests === true;
    if (!genuinelyDeducted) {
      record(req.employee_id, req.id, req.amount);
    }
  }

  const result = new Map<string, OpenSalaryAdvanceSummary>();
  for (const [empId, entry] of byEmp) {
    result.set(empId, {
      count: entry.requestIds.size,
      totalAmount: entry.amounts.length > 0 ? toMoney(sum(entry.amounts)) : '0',
      requestIds: entry.requestIds,
    });
  }
  return result;
}

export interface FrozenPayLine {
  month: string;
  inputs: unknown;
  breakdown: unknown;
}

type FrozenRunRow = { id: string; month: string };
type FrozenLineRow = { run_id: string; employee_id: string; inputs: unknown; breakdown: unknown };

/** Loads approved/paid/closed calculated `pay` lines per employee using flat single-table queries. */
export async function loadFrozenPayLinesByEmployee(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  legalEntityId: string,
  employeeIds: readonly string[],
  maxMonth: string,
  minMonth?: string,
): Promise<Map<string, FrozenPayLine[]>> {
  const byEmp = new Map<string, FrozenPayLine[]>();
  if (employeeIds.length === 0) return byEmp;

  let runQ = ctx.trx
    .selectFrom('ludy_hr.payroll_run')
    .select(['id', 'month'])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', legalEntityId)
    .where('status', 'in', [...APPROVED_PAYROLL_STATUSES])
    .where('month', '<=', maxMonth);
  if (minMonth !== undefined) {
    runQ = runQ.where('month', '>=', minMonth);
  }
  const runRows: FrozenRunRow[] = await runQ.execute();
  if (runRows.length === 0) return byEmp;

  const monthByRunId = new Map(runRows.map((r) => [r.id, r.month]));
  const lineRows: FrozenLineRow[] = await ctx.trx
    .selectFrom('ludy_hr.payroll_line')
    .select(['run_id', 'employee_id', 'inputs', 'breakdown'])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', legalEntityId)
    .where('run_id', 'in', runRows.map((r) => r.id))
    .where('employee_id', 'in', [...employeeIds])
    .where('kind', '=', 'pay')
    .where('status', '=', 'calculated')
    .execute();

  for (const line of lineRows) {
    const m = monthByRunId.get(line.run_id);
    if (!m) continue;
    const list = byEmp.get(line.employee_id) ?? [];
    list.push({ month: m, inputs: line.inputs, breakdown: line.breakdown });
    byEmp.set(line.employee_id, list);
  }
  return byEmp;
}

/** Loads counts of unconfirmed/disputed timesheets in non-locked periods using flat single-table queries. */
export async function loadPendingTimesheetCountsByEmployee(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  entityId: string,
  employeeIds: readonly string[],
): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  if (employeeIds.length === 0) return counts;
  const openPeriods: Array<{ id: string }> = await ctx.trx
    .selectFrom('ludy_hr.timesheet_period')
    .select(['id'])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', entityId)
    .where('status', '!=', 'locked')
    .execute();
  if (openPeriods.length === 0) return counts;
  const rows: Array<{ employee_id: string; n: string }> = await ctx.trx
    .selectFrom('ludy_hr.timesheet_confirmation')
    .select(['employee_id', sql<string>`count(*)`.as('n')])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', entityId)
    .where('period_id', 'in', openPeriods.map((p) => p.id))
    .where('employee_id', 'in', [...employeeIds])
    .where('status', 'in', ['pending', 'disputed'])
    .groupBy('employee_id')
    .execute();
  for (const r of rows) {
    counts.set(r.employee_id, Number(r.n));
  }
  return counts;
}

/** Acquires the transaction-scoped advisory lock for 03/TNCN certificate allocation per (org, entity, taxYear). */
export async function lockPitCert03Allocation(
  trx: QueryContext['trx'],
  orgId: string,
  legalEntityId: string,
  taxYear: number,
): Promise<void> {
  const key = `hr_pit_cert03:${orgId.toLowerCase()}:${legalEntityId.toLowerCase()}:${taxYear}`;
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${key}, 0))`.execute(trx);
}

/** Precomputed O(1) allocator for sequential 03/TNCN reference numbers within one batch. */
export interface Sequential03TncnAllocator {
  next: () => string;
  usedRefs: Set<string>;
}

/** Precomputes existing 03/TNCN refs and sequence floor once so batch allocation runs in O(1) per employee. */
export function createSequential03TncnAllocator(options: {
  taxYear: number;
  existingRefs: Iterable<string>;
  alreadyIssuedCount: number;
  maxMatchedSeq?: number | undefined;
  refPrefix?: string | undefined;
}): Sequential03TncnAllocator {
  const prefix = options.refPrefix ?? `03TNCN-${options.taxYear}`;
  const usedRefs = new Set<string>();
  let computedMaxSeq = options.maxMatchedSeq ?? 0;
  const expectedHead = `${prefix}-`;
  for (const ref of options.existingRefs) {
    if (!ref) continue;
    usedRefs.add(ref);
    if (ref.startsWith(expectedHead)) {
      const tail = ref.slice(expectedHead.length);
      if (/^\d+$/.test(tail)) {
        const parsedSeq = Number(tail);
        if (Number.isSafeInteger(parsedSeq) && parsedSeq > computedMaxSeq) {
          computedMaxSeq = parsedSeq;
        }
      }
    }
  }
  let nextSeqFloor = Math.max(options.alreadyIssuedCount, computedMaxSeq) + 1;

  return {
    usedRefs,
    next: (): string => {
      let seq = nextSeqFloor;
      let ref = `${prefix}-${String(seq).padStart(4, '0')}`;
      while (usedRefs.has(ref)) {
        seq += 1;
        ref = `${prefix}-${String(seq).padStart(4, '0')}`;
      }
      usedRefs.add(ref);
      nextSeqFloor = seq + 1;
      return ref;
    },
  };
}

/** Allocates a sequential, non-colliding 03/TNCN reference number (`03TNCN-YYYY-xxxx`). */
export function allocateSequential03TncnRef(options: {
  taxYear: number;
  existingRefs: Iterable<string>;
  alreadyIssuedCount: number;
  maxMatchedSeq?: number | undefined;
  refPrefix?: string | undefined;
}): { ref: string; nextSeq: number; usedRefs: Set<string> } {
  const prefix = options.refPrefix ?? `03TNCN-${options.taxYear}`;
  const allocator = createSequential03TncnAllocator(options);
  const ref = allocator.next();
  const tail = ref.slice(prefix.length + 1);
  return { ref, nextSeq: Number(tail) + 1, usedRefs: allocator.usedRefs };
}

export interface SettlementSnapshotInfo {
  month: string;
  leave: string;
  severance: string;
  total: string;
  insuredMonths: number;
  priorSettled: number;
  settledMonths: number;
  incomplete: boolean;
  mode: string;
  runId?: string | null | undefined;
  lineId?: string | null | undefined;
}

const SETTLEMENT_SNAPSHOT_RE = /\[settlement:v1\s+([^\]]+)\]/;

/** Parses a persisted `[settlement:v1 ...]` metadata tag from `offboarding_task.note`, if present. */
export function parseSettlementSnapshotNote(
  note: string | null | undefined,
): { month: string; settledMonths: number } | null {
  if (!note) return null;
  const match = SETTLEMENT_SNAPSHOT_RE.exec(note);
  if (!match?.[1]) return null;
  let month: string | null = null;
  let settledMonths: number | null = null;
  for (const token of match[1].trim().split(/\s+/)) {
    const eq = token.indexOf('=');
    if (eq <= 0) continue;
    const key = token.slice(0, eq);
    const val = token.slice(eq + 1);
    if (key === 'month' && /^\d{4}-\d{2}$/.test(val)) {
      month = val;
    } else if (key === 'settledMonths' && /^\d+$/.test(val)) {
      const parsed = Number(val);
      if (Number.isSafeInteger(parsed) && parsed >= 0) settledMonths = parsed;
    }
  }
  if (month === null || settledMonths === null) return null;
  return { month, settledMonths };
}

/** Merges a structured zero-PII settlement snapshot tag into `offboarding_task.note` within the 1000-char DB limit. */
export function formatSettlementSnapshotNote(
  existingNote: string | null | undefined,
  snapshot: SettlementSnapshotInfo,
): string {
  const parts = [
    `month=${snapshot.month}`,
    `leave=${snapshot.leave}`,
    `sev=${snapshot.severance}`,
    `total=${snapshot.total}`,
    `insuredMonths=${snapshot.insuredMonths}`,
    `priorSettled=${snapshot.priorSettled}`,
    `settledMonths=${snapshot.settledMonths}`,
    `incomplete=${snapshot.incomplete ? 1 : 0}`,
    `mode=${snapshot.mode}`,
  ];
  if (snapshot.runId) parts.push(`run=${snapshot.runId}`);
  if (snapshot.lineId) parts.push(`line=${snapshot.lineId}`);
  const tag = `[settlement:v1 ${parts.join(' ')}]`;
  const cleanedExisting = sanitizeNoEmDash(existingNote ?? '')
    .replace(SETTLEMENT_SNAPSHOT_RE, '')
    .trim();
  if (!cleanedExisting) return tag.slice(0, 1000);
  const maxPrefixLen = Math.max(0, 1000 - tag.length - 1);
  const prefix = cleanedExisting.slice(0, maxPrefixLen).trimEnd();
  return prefix ? `${prefix}\n${tag}` : tag.slice(0, 1000);
}

function parseBreakdownInsurance(raw: unknown): {
  suspended: string | null;
  funds: ReadonlyArray<{ fund?: string; wage?: string; employee?: string; employer?: string }>;
} | null {
  let obj: unknown = raw;
  if (typeof obj === 'string') {
    try {
      obj = JSON.parse(obj) as unknown;
    } catch {
      return null;
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const ins = (obj as Record<string, unknown>).insurance;
  if (!ins || typeof ins !== 'object' || Array.isArray(ins)) return null;
  const insObj = ins as Record<string, unknown>;
  if (!Array.isArray(insObj.funds)) return null;
  return {
    suspended: typeof insObj.suspended === 'string' ? insObj.suspended : null,
    funds: insObj.funds.filter(
      (f): f is { fund?: string; wage?: string; employee?: string; employer?: string } =>
        Boolean(f) && typeof f === 'object' && !Array.isArray(f),
    ),
  };
}

/** Derives verified unemployment-insured (BHTN) months and covered payroll months from frozen pay lines. */
export function deriveUnemploymentInsuredMonthsFromPayLines(
  payLines: readonly { month: string; breakdown?: unknown }[],
  hireDate: string,
  asOfDate: string,
): {
  verifiedMonths: Set<string>;
  insuredMonths: Set<string>;
  unemploymentInsuredMonths: number;
} {
  const hireMonth = hireDate.slice(0, 7);
  const asOfMonth = asOfDate.slice(0, 7);
  const lastCompletedMonth = asOfDate === monthEnd(asOfMonth) ? asOfMonth : previousMonth(asOfMonth);
  const verifiedMonths = new Set<string>();
  const insuredMonths = new Set<string>();

  if (lastCompletedMonth < hireMonth) {
    return {
      verifiedMonths,
      insuredMonths,
      unemploymentInsuredMonths: 0,
    };
  }

  for (const line of payLines) {
    if (line.month < hireMonth || line.month > lastCompletedMonth) continue;
    verifiedMonths.add(line.month);
    const ins = parseBreakdownInsurance(line.breakdown);
    if (!ins) continue;
    const unemp = ins.funds.find((f) => f.fund === 'unemployment');
    if (!unemp) continue;
    const hasContrib =
      ins.suspended === null
        ? money(unemp.employee ?? '0').gt(0) ||
          money(unemp.employer ?? '0').gt(0) ||
          money(unemp.wage ?? '0').gt(0)
        : money(unemp.employee ?? '0').gt(0) || money(unemp.employer ?? '0').gt(0);
    if (hasContrib) {
      insuredMonths.add(line.month);
    }
  }

  const totalWorkedMonths = countCompletedCalendarMonths(hireDate, asOfDate);
  return {
    verifiedMonths,
    insuredMonths,
    unemploymentInsuredMonths: Math.min(totalWorkedMonths, insuredMonths.size),
  };
}

/** Derives verified prior-settled severance months from earlier settlement tasks and earlier payroll severance payouts. */
export function derivePriorSettledMonths(opts: {
  asOfMonth: string;
  settlementTasks: readonly { note: string | null }[];
  payLines: readonly { month: string; inputs: unknown }[];
}): { priorSettledMonths: number; hasUnverifiedPriorSettlement: boolean } {
  const settledByMonth = new Map<string, number>();
  for (const task of opts.settlementTasks) {
    const snap = parseSettlementSnapshotNote(task.note);
    if (snap && snap.month < opts.asOfMonth) {
      settledByMonth.set(snap.month, snap.settledMonths);
    }
  }

  let hasUnverifiedPriorSettlement = false;
  for (const line of opts.payLines) {
    if (line.month >= opts.asOfMonth) continue;
    const parsed = safeParsePayrollInputs(line.inputs);
    if (money(parsed.offboardingSeverance ?? '0').gt(0) && !settledByMonth.has(line.month)) {
      hasUnverifiedPriorSettlement = true;
    }
  }

  let priorSettledMonths = 0;
  for (const months of settledByMonth.values()) {
    priorSettledMonths += months;
  }
  return { priorSettledMonths, hasUnverifiedPriorSettlement };
}

const sanitizeNoEmDash = (value: string): string =>
  sanitizeBaseNoEmDash(value).replace(/[\u2013\u2014]/gu, '-');

const isoTimestamp = (v: Date | string | null): string | null =>
  v === null ? null : v instanceof Date ? v.toISOString() : String(v);

const parseOptionalMoney = (raw: string | null | undefined): string | null => {
  if (raw === undefined || raw === null) return null;
  const d = money(raw);
  if (!d.isFinite() || d.isNegative()) {
    throw new DomainError('HR_OFFBOARDING_INVALID_AMOUNT', 422, 'Số tiền thanh toán phải lớn hơn hoặc bằng 0');
  }
  return toMoney(d);
};

const empTarget = (input: { employeeId: string }) => ({ type: 'hr.payroll_employee', id: input.employeeId });
const taskTarget = (input: { taskId: string }) => ({ type: 'hr.offboarding_task', id: input.taskId });
const noteTarget = (input: { noteId: string }) => ({ type: 'hr.one_on_one_note', id: input.noteId });
const surveyTarget = (input: { surveyId: string }) => ({ type: 'hr.pulse_survey', id: input.surveyId });

async function checkAiAvailability(ctx: QueryContext): Promise<{ aiStopped: boolean; aiBudgetSpent: boolean }> {
  const { rows } = await sql<{ ai_stopped: boolean; budget_spent: boolean }>`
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
      ludy_kernel.ai_budget_exhausted(${ctx.orgId}::uuid, 'hr', NULL::uuid) AS budget_spent
  `.execute(ctx.trx);
  return {
    aiStopped: rows[0]?.ai_stopped === true,
    aiBudgetSpent: rows[0]?.budget_spent === true,
  };
}

async function resolveDefaultLegalEntity(ctx: QueryContext): Promise<string> {
  const { rows: scopeRows } = await sql<{ scope: string[] }>`SELECT ludy_kernel.ctx_le_scope()::text[] AS scope`.execute(ctx.trx);
  const scope = scopeRows[0]?.scope ?? ['*'];
  let q = ctx.trx
    .selectFrom('ludy_kernel.legal_entity')
    .select(['id', 'is_default'])
    .where('org_id', '=', ctx.orgId)
    .orderBy('is_default', 'desc');
  if (scope.length > 0 && !scope.includes('*')) {
    q = q.where('id', 'in', [...scope]);
  }
  const row = await q.executeTakeFirst();
  if (!row) {
    throw new DomainError('HR_LEGAL_ENTITY_REQUIRED', 422, 'Không tìm thấy pháp nhân hợp lệ trong phạm vi hiện tại');
  }
  return row.id;
}

const DEFAULT_PAYROLL_INPUTS: HrPayrollInputs = zHrPayrollInputs.parse({
  allowances: [],
  advanceFromRequests: false,
});

export function safeParsePayrollInputs(raw: unknown): HrPayrollInputs {
  let candidate: unknown = raw;
  if (typeof candidate === 'string') {
    try {
      candidate = JSON.parse(candidate) as unknown;
    } catch {
      return DEFAULT_PAYROLL_INPUTS;
    }
  }
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
    return DEFAULT_PAYROLL_INPUTS;
  }
  const direct = zHrPayrollInputs.safeParse(candidate);
  if (direct.success) return direct.data;

  // Salvage legacy/stringified/partial rows carrying extra keys or an unrelated invalid field.
  const obj = candidate as Record<string, unknown>;
  const rawAllowances = Array.isArray(obj.allowances)
    ? obj.allowances.filter(
        (item): item is Record<string, unknown> =>
          Boolean(item) && typeof item === 'object' && !Array.isArray(item),
      )
    : [];
  const cleanAllowances = rawAllowances
    .map((a) => ({
      label: typeof a.label === 'string' ? a.label : 'Phụ cấp',
      amount: typeof a.amount === 'string' ? a.amount : '0',
      type: a.type === 'meal_cash' ? 'meal_cash' : 'other',
      namedInContract: a.namedInContract === true,
    }))
    .filter((a) => zHrPayrollInputs.safeParse({ allowances: [a] }).success)
    .slice(0, 20);

  const salvaged = zHrPayrollInputs.safeParse({
    allowances: cleanAllowances,
    ...(typeof obj.offboardingLeavePayout === 'string'
      ? { offboardingLeavePayout: obj.offboardingLeavePayout }
      : {}),
    ...(typeof obj.offboardingSeverance === 'string'
      ? { offboardingSeverance: obj.offboardingSeverance }
      : {}),
    ...(typeof obj.advance === 'string' ? { advance: obj.advance } : {}),
    advanceFromRequests: obj.advanceFromRequests === true,
  });
  return salvaged.success ? salvaged.data : DEFAULT_PAYROLL_INPUTS;
}

export function recentCompletedMonths(endedOn: string, count: number): string[] {
  const endMonth = endedOn.slice(0, 7);
  let cursor = endedOn === monthEnd(endMonth) ? endMonth : previousMonth(endMonth);
  const months: string[] = [];
  for (let i = 0; i < count; i += 1) {
    months.push(cursor);
    cursor = previousMonth(cursor);
  }
  return months.reverse();
}

export function resolveOffboardingAsOfDate(
  termsAsc: readonly { effective_from: Date | string }[],
  endedOn: Date | string | null,
  explicitEndedOn?: string | undefined,
  today = vietnamToday(new Date()),
): { hireDate: string | null; asOfDate: string } {
  const firstTerm = termsAsc[0];
  const hireDate = firstTerm ? iso(firstTerm.effective_from) : null;
  const asOfDate =
    explicitEndedOn ??
    (endedOn !== null ? iso(endedOn) : hireDate && today < hireDate ? hireDate : today);
  return { hireDate, asOfDate };
}

export function computeOffboardingSettlementFromData(opts: {
  termsAsc: readonly { effective_from: Date | string; base_wage: string }[];
  leaveRows: readonly { month: string; kind: LeaveEntry['kind']; days: string; approved?: boolean | undefined }[];
  payLines: readonly { month: string; inputs: unknown; breakdown?: unknown }[];
  endedOn: Date | string | null;
  explicitEndedOn?: string | undefined;
  terminationReason?: HrSeveranceTerminationReason | undefined;
  today?: string | undefined;
  allowEndBeforeStartFallback?: boolean | undefined;
  unemploymentInsuredMonths?: number | undefined;
  priorSettledMonths?: number | undefined;
  verifiedPayrollMonths?: Iterable<string> | undefined;
  hasUnverifiedPriorSettlement?: boolean | undefined;
  settlementTasks?: readonly { note: string | null }[] | undefined;
  localizationPack?: 'vn' | 'global' | undefined;
  minorUnits?: number | undefined;
}): HrOffboardingSettlementPreview {
  const { hireDate, asOfDate } = resolveOffboardingAsOfDate(
    opts.termsAsc,
    opts.endedOn,
    opts.explicitEndedOn,
    opts.today,
  );
  const firstTerm = opts.termsAsc[0];

  if (!firstTerm || !hireDate) {
    return {
      asOfDate,
      hireDate: null,
      unusedLeaveDays: '0',
      dailyBaseWage: '0',
      estimatedLeavePayoutAmount: '0',
      severanceEligible: false,
      severanceReason: 'no_contract_terms',
      severanceAmount: '0',
      totalEstimatedSettlementAmount: '0',
      unemploymentInsuredMonths: 0,
      priorSettledMonths: 0,
      severanceInputsIncomplete: false,
    };
  }

  if (asOfDate < hireDate) {
    if (opts.allowEndBeforeStartFallback) {
      return {
        asOfDate,
        hireDate,
        unusedLeaveDays: '0',
        dailyBaseWage: '0',
        estimatedLeavePayoutAmount: '0',
        severanceEligible: false,
        severanceReason: 'end_before_start',
        severanceAmount: '0',
        totalEstimatedSettlementAmount: '0',
        unemploymentInsuredMonths: 0,
        priorSettledMonths: 0,
        severanceInputsIncomplete: false,
      };
    }
    throw new DomainError('HR_END_BEFORE_START', 422, 'Ngày nghỉ việc không thể trước ngày bắt đầu làm việc');
  }

  const year = asOfDate.slice(0, 4);
  const leaveEntries: LeaveEntry[] = opts.leaveRows
    .filter((r) => r.month.startsWith(`${year}-`))
    .map((r) => ({
      month: r.month,
      kind: r.kind,
      days: r.days,
      ...(r.approved !== undefined ? { approved: r.approved } : {}),
    }));

  const leaveSummary = computeAnnualLeaveBalance({
    year,
    hireDate,
    endedOn: asOfDate,
    asOfMonth: asOfDate.slice(0, 7),
    entries: leaveEntries,
  });

  const rawRemaining = money(leaveSummary.remainingAnnualDays);
  const unusedLeave = rawRemaining.gt(0) ? rawRemaining : money('0');
  const unusedLeaveDays = unusedLeave.isInteger() ? unusedLeave.toFixed(0) : unusedLeave.toDecimalPlaces(2).toFixed();

  const minorUnits = opts.minorUnits ?? 0;
  const fmtAmt = (v: ReturnType<typeof money>) =>
    minorUnits > 0 ? formatPayrollAmount(v, minorUnits) : toMoney(v);
  const currentTerm = termsInForceForMonth(opts.termsAsc, asOfDate.slice(0, 7)) ?? firstTerm;
  const rawDailyWage = money(currentTerm.base_wage).div(26);
  const dailyWageDec = rawDailyWage.toDecimalPlaces(minorUnits);
  const leavePayoutDec = rawDailyWage.mul(unusedLeave).toDecimalPlaces(minorUnits);
  const dailyBaseWage = fmtAmt(dailyWageDec);
  const estimatedLeavePayoutAmount = fmtAmt(leavePayoutDec);

  if (opts.localizationPack === 'global') {
    return {
      asOfDate,
      hireDate,
      unusedLeaveDays,
      dailyBaseWage,
      estimatedLeavePayoutAmount,
      severanceEligible: false,
      severanceReason: 'not_applicable',
      severanceAmount: '0',
      totalEstimatedSettlementAmount: estimatedLeavePayoutAmount,
      unemploymentInsuredMonths: 0,
      priorSettledMonths: 0,
      severanceInputsIncomplete: false,
    };
  }

  const totalWorkedMonths = countCompletedCalendarMonths(hireDate, asOfDate);
  const wageMonthsCount = totalWorkedMonths >= 6 ? 6 : Math.max(1, totalWorkedMonths);
  const monthsList = recentCompletedMonths(asOfDate, wageMonthsCount);
  const months = new Set(monthsList);

  const allowancesByMonth = new Map<string, string>();
  for (const line of opts.payLines) {
    if (!months.has(line.month)) continue;
    const parsed = safeParsePayrollInputs(line.inputs);
    const named = parsed.allowances.filter((a) => a.namedInContract).map((a) => a.amount);
    allowancesByMonth.set(line.month, toMoney(sum(named)));
  }
  const sixMonthWages = monthsList.map((m) => {
    const matched = termsInForceForMonth(opts.termsAsc, m) ?? firstTerm;
    const allowanceTotal = allowancesByMonth.get(m) ?? '0';
    return toMoney(money(matched.base_wage).plus(money(allowanceTotal)));
  });

  const derivedInsured = deriveUnemploymentInsuredMonthsFromPayLines(opts.payLines, hireDate, asOfDate);
  const derivedPrior = derivePriorSettledMonths({
    asOfMonth: asOfDate.slice(0, 7),
    settlementTasks: opts.settlementTasks ?? [],
    payLines: opts.payLines,
  });
  const unemploymentInsuredMonths = opts.unemploymentInsuredMonths ?? derivedInsured.unemploymentInsuredMonths;
  const priorSettledMonths = opts.priorSettledMonths ?? derivedPrior.priorSettledMonths;
  const verifiedMonths = opts.verifiedPayrollMonths
    ? new Set(opts.verifiedPayrollMonths)
    : derivedInsured.verifiedMonths;
  const hasUnverifiedPrior = opts.hasUnverifiedPriorSettlement ?? derivedPrior.hasUnverifiedPriorSettlement;

  const terminationReason = opts.terminationReason ?? 'contract_expired';
  const completedWorkedMonths = totalWorkedMonths > 0 ? recentCompletedMonths(asOfDate, totalWorkedMonths) : [];
  const missingHistoryMonths =
    opts.unemploymentInsuredMonths === undefined &&
    totalWorkedMonths >= 12 &&
    !INELIGIBLE_SEVERANCE_REASONS.has(terminationReason) &&
    completedWorkedMonths.some((m) => !verifiedMonths.has(m));
  const severanceInputsIncomplete =
    totalWorkedMonths >= 12 &&
    !INELIGIBLE_SEVERANCE_REASONS.has(terminationReason) &&
    (missingHistoryMonths || hasUnverifiedPrior);

  const sev = calculateSeveranceAllowance({
    totalWorkedMonths,
    unemploymentInsuredMonths,
    priorSettledMonths,
    sixMonthWages,
    terminationReason,
  });

  const severanceAmount = toMoney(money(sev.amount));
  const totalEstimatedSettlementAmount = toMoney(leavePayoutDec.plus(money(severanceAmount)));

  return {
    asOfDate,
    hireDate,
    unusedLeaveDays,
    dailyBaseWage,
    estimatedLeavePayoutAmount,
    severanceEligible: sev.eligible,
    severanceReason: sev.reason ?? 'eligible',
    severanceAmount,
    totalEstimatedSettlementAmount,
    unemploymentInsuredMonths,
    priorSettledMonths,
    severanceInputsIncomplete,
  };
}

async function computeOffboardingSettlement(
  ctx: QueryContext,
  employee: { id: string; legal_entity_id: string; ended_on: Date | string | null },
  explicitEndedOn: string | undefined,
  terminationReason: HrSeveranceTerminationReason | undefined,
): Promise<HrOffboardingSettlementPreview> {
  const today = vietnamToday(new Date());
  const termsAsc = await ctx.trx
    .selectFrom('ludy_hr.payroll_employment')
    .select(['effective_from', 'base_wage'])
    .where('org_id', '=', ctx.orgId)
    .where('employee_id', '=', employee.id)
    .orderBy('effective_from', 'asc')
    .execute();

  const { hireDate, asOfDate } = resolveOffboardingAsOfDate(termsAsc, employee.ended_on, explicitEndedOn, today);
  if (!termsAsc[0] || !hireDate) {
    return computeOffboardingSettlementFromData({
      termsAsc,
      leaveRows: [],
      payLines: [],
      endedOn: employee.ended_on,
      explicitEndedOn,
      terminationReason,
      today,
    });
  }

  if (asOfDate < hireDate) {
    throw new DomainError('HR_END_BEFORE_START', 422, 'Ngày nghỉ việc không thể trước ngày bắt đầu làm việc');
  }

  const year = asOfDate.slice(0, 4);
  const hireMonth = hireDate.slice(0, 7);
  const asOfMonth = asOfDate.slice(0, 7);

  const [leaveRows, frozenByEmp, settlementTasks, tenantLocale]: [
    Array<{ month: string; kind: LeaveEntry['kind']; days: string; approved: boolean }>,
    Map<string, FrozenPayLine[]>,
    Array<{ note: string | null }>,
    { base_currency: string; localization_pack: 'vn' | 'global' } | undefined,
  ] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_hr.payroll_leave_entry')
      .select(['month', 'kind', 'days', 'approved'])
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', employee.id)
      .where('month', 'like', `${year}-%`)
      .execute(),
    loadFrozenPayLinesByEmployee(ctx, employee.legal_entity_id, [employee.id], asOfMonth, hireMonth),
    ctx.trx
      .selectFrom('ludy_hr.offboarding_task')
      .select(['note'])
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', employee.id)
      .where('category', '=', 'settlement')
      .where('status', '=', 'completed')
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .execute(),
    ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select(['base_currency', 'localization_pack'])
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst(),
  ]);
  const localizationPack: 'vn' | 'global' = tenantLocale?.localization_pack === 'global' ? 'global' : 'vn';
  const minorUnits = payrollCurrencyMinorUnits(tenantLocale?.base_currency ?? 'VND');

  return computeOffboardingSettlementFromData({
    termsAsc,
    leaveRows,
    payLines: frozenByEmp.get(employee.id) ?? [],
    endedOn: employee.ended_on,
    explicitEndedOn,
    terminationReason,
    today,
    settlementTasks,
    localizationPack,
    minorUnits,
  });
}

async function buildChecklistState(
  ctx: QueryContext,
  employeeId: string,
  endedOn?: string,
  terminationReason?: HrSeveranceTerminationReason,
): Promise<HrOffboardingChecklistView> {
  const emp = await ctx.trx
    .selectFrom('ludy_hr.payroll_employee as e')
    .leftJoin('ludy_hr.department as d', (join) => join.onRef('d.org_id', '=', 'e.org_id').onRef('d.id', '=', 'e.department_id'))
    .select([
      'e.id',
      'e.legal_entity_id',
      'e.display_name',
      'e.job_title',
      'e.user_id',
      'e.status',
      'e.ended_on',
      'e.erased_at',
      'd.name as department_name',
    ])
    .where('e.org_id', '=', ctx.orgId)
    .where('e.id', '=', employeeId)
    .executeTakeFirst();

  if (!emp) {
    throw new DomainError('HR_EMPLOYEE_NOT_FOUND', 404, 'Không tìm thấy nhân viên này');
  }
  if (emp.erased_at !== null) {
    throw new DomainError('HR_EMPLOYEE_ERASED', 409, 'Hồ sơ nhân viên này đã được xóa theo yêu cầu');
  }
  await assertLegalEntityAllowed(ctx, emp.legal_entity_id);

  const [
    assetRows,
    taskRows,
    profiles,
    settlement,
    leavePendingRow,
    correctionPendingRow,
    timesheetUnconfirmedRow,
    openAdvancesByEmp,
  ] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_hr.employee_asset_handover')
      .select([
        'id',
        'asset_code',
        'asset_name',
        'serial_number',
        'condition_on_issue',
        'condition_on_return',
        'return_due_on',
        'acknowledged_by_employee_at',
        'status',
        'handed_over_on',
        'returned_on',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', emp.id)
      .orderBy('handed_over_on', 'asc')
      .limit(200)
      .execute(),
    ctx.trx
      .selectFrom('ludy_hr.offboarding_task')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', emp.id)
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .limit(200)
      .execute(),
    emp.user_id ? memberProfiles(ctx.trx, [emp.user_id]) : Promise.resolve(new Map()),
    computeOffboardingSettlement(ctx, emp, endedOn, terminationReason),
    ctx.trx
      .selectFrom('ludy_hr.leave_request')
      .select(sql<string>`count(*)`.as('n'))
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', emp.id)
      .where('status', 'in', ['pending_l1', 'pending_final'])
      .executeTakeFirstOrThrow(),
    ctx.trx
      .selectFrom('ludy_hr.attendance_correction_request')
      .select(sql<string>`count(*)`.as('n'))
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', emp.id)
      .where('status', 'in', ['pending', 'pending_l1', 'pending_final'])
      .executeTakeFirstOrThrow(),
    ctx.trx
      .selectFrom('ludy_hr.timesheet_confirmation as tc')
      .innerJoin('ludy_hr.timesheet_period as tp', (j) =>
        j.onRef('tp.org_id', '=', 'tc.org_id').onRef('tp.id', '=', 'tc.period_id'),
      )
      .select(sql<string>`count(*)`.as('n'))
      .where('tc.org_id', '=', ctx.orgId)
      .where('tc.employee_id', '=', emp.id)
      .where('tp.status', '!=', 'locked')
      .where('tc.status', 'in', ['pending', 'disputed'])
      .executeTakeFirstOrThrow(),
    loadOpenSalaryAdvancesByEmployee(ctx, [emp.id], emp.legal_entity_id),
  ]);

  const targetPayrollMonth = settlement.asOfDate.slice(0, 7);
  const draftPayrollRow = await ctx.trx
    .selectFrom('ludy_hr.payroll_run as pr')
    .leftJoin('ludy_hr.payroll_line as pl', (j) =>
      j
        .onRef('pl.org_id', '=', 'pr.org_id')
        .onRef('pl.run_id', '=', 'pr.id')
        .on('pl.employee_id', '=', emp.id)
        .on('pl.kind', '=', 'pay'),
    )
    .select(['pr.id as payroll_id', 'pr.month', 'pr.status', 'pl.id as line_id'])
    .where('pr.org_id', '=', ctx.orgId)
    .where('pr.legal_entity_id', '=', emp.legal_entity_id)
    .where('pr.month', '=', targetPayrollMonth)
    .where('pr.status', '=', 'draft')
    .orderBy('pr.created_at', 'desc')
    .orderBy('pr.id', 'desc')
    .executeTakeFirst();

  const assetsById = new Map(assetRows.map((a) => [a.id, a]));
  const assets: HrOffboardingAssetSummary[] = assetRows.map((a) => ({
    id: a.id,
    assetCode: a.asset_code,
    assetName: a.asset_name,
    serialNumber: emp.erased_at !== null ? null : a.serial_number,
    conditionOnIssue: a.condition_on_issue,
    conditionOnReturn: a.condition_on_return,
    returnDueOn: a.return_due_on === null ? null : iso(a.return_due_on),
    acknowledgedByEmployeeAt: isoTimestamp(a.acknowledged_by_employee_at),
    status: a.status,
    handedOverOn: iso(a.handed_over_on),
    returnedOn: a.returned_on === null ? null : iso(a.returned_on),
  }));

  const unreturnedAssetsCount = assets.filter((a) => a.status === 'assigned').length;

  const tasks: HrOffboardingTaskView[] = taskRows
    .filter((t) => t.status !== 'cancelled')
    .map((t) => {
      const linked = t.linked_asset_id ? assetsById.get(t.linked_asset_id) : undefined;
      return {
        id: t.id,
        employeeId: t.employee_id,
        legalEntityId: t.legal_entity_id,
        title: t.title,
        category: t.category as HrOffboardingTaskCategory,
        status: t.status as HrOffboardingTaskStatus,
        linkedAssetId: t.linked_asset_id,
        linkedAssetLabel: linked ? `${linked.asset_code} - ${linked.asset_name}` : null,
        linkedAssetStatus: linked ? linked.status : null,
        settlementAmount: t.settlement_amount === null ? null : toMoney(money(t.settlement_amount)),
        dueOn: t.due_on === null ? null : iso(t.due_on),
        note: t.note,
        completedBy: t.completed_by,
        completedAt: isoTimestamp(t.completed_at),
        createdBy: t.created_by,
        createdAt: isoTimestamp(t.created_at) ?? '',
        updatedAt: isoTimestamp(t.updated_at) ?? '',
      };
    });

  const pendingTasksCount = tasks.filter((t) => t.status === 'pending').length;
  const completedOrWaivedCount = tasks.filter((t) => t.status === 'completed' || t.status === 'waived').length;
  const linkedProfile = emp.user_id ? profiles.get(emp.user_id) : undefined;

  const pendingLeaveRequestsCount = Number(leavePendingRow.n);
  const pendingAttendanceCorrectionsCount = Number(correctionPendingRow.n);
  const unconfirmedTimesheetsCount = Number(timesheetUnconfirmedRow.n);
  const openAdvanceSummary = openAdvancesByEmp.get(emp.id);
  const openSalaryAdvancesCount = openAdvanceSummary?.count ?? 0;
  const openSalaryAdvanceAmount = openAdvanceSummary?.totalAmount ?? '0';
  const blockingItemsCount =
    unreturnedAssetsCount +
    pendingLeaveRequestsCount +
    pendingAttendanceCorrectionsCount +
    unconfirmedTimesheetsCount +
    openSalaryAdvancesCount;

  const preExitReadiness: HrOffboardingPreExitReadiness = {
    unreturnedAssetsCount,
    pendingLeaveRequestsCount,
    pendingAttendanceCorrectionsCount,
    unconfirmedTimesheetsCount,
    openSalaryAdvancesCount,
    openSalaryAdvanceAmount,
    blockingItemsCount,
    draftPayroll: draftPayrollRow
      ? {
          payrollId: draftPayrollRow.payroll_id,
          month: draftPayrollRow.month,
          lineId: draftPayrollRow.line_id ?? null,
          status: draftPayrollRow.status,
        }
      : null,
  };

  return {
    employeeId: emp.id,
    legalEntityId: emp.legal_entity_id,
    displayName: emp.display_name,
    jobTitle: emp.job_title,
    departmentName: emp.department_name ?? null,
    employeeStatus: emp.status,
    endedOn: emp.ended_on === null ? null : iso(emp.ended_on),
    linkedUserId: emp.user_id,
    linkedMemberName: memberLabel(linkedProfile),
    unreturnedAssetsCount,
    assets,
    tasks,
    pendingTasksCount,
    completedOrWaivedCount,
    settlement,
    preExitReadiness,
    readyToCompleteTermination:
      tasks.length > 0 && pendingTasksCount === 0 && unreturnedAssetsCount === 0 && emp.status === 'active',
  };
}

// ============================================================================
// 1. Offboarding Commands & Queries
// ============================================================================

export const offboardingChecklist = defineQuery({
  name: 'hr.offboarding.checklist',
  input: zHrOffboardingChecklistAsk,
  access: MANAGERS,
  sensitive: true,
  target: empTarget,
  handler: async (ctx, input): Promise<HrOffboardingChecklistView> =>
    buildChecklistState(ctx, input.employeeId, input.endedOn, input.terminationReason),
});

export const offboardingBootstrap = defineCommand({
  name: 'hr.offboarding.bootstrap',
  input: zHrOffboardingBootstrap,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: empTarget,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'offboarding_task', [
      'id',
      'legal_entity_id',
      'employee_id',
      'title',
      'category',
      'status',
      'linked_asset_id',
      'settlement_amount',
      'due_on',
      'note',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrOffboardingBootstrapResult> => {
    const actorUserId = userOf(ctx.actor);
    await lockEmployeeErasure(ctx.trx, ctx.orgId, input.employeeId);
    const emp = await loadEmployee(ctx, input.employeeId);

    const [existingTasks, assignedAssets, settlement] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_hr.offboarding_task')
        .select(['id', 'category', 'linked_asset_id', 'status'])
        .where('org_id', '=', ctx.orgId)
        .where('employee_id', '=', emp.id)
        .where('status', '!=', 'cancelled')
        .execute(),
      ctx.trx
        .selectFrom('ludy_hr.employee_asset_handover')
        .select(['id', 'asset_code', 'asset_name', 'status'])
        .where('org_id', '=', ctx.orgId)
        .where('employee_id', '=', emp.id)
        .where('status', '=', 'assigned')
        .orderBy('handed_over_on', 'asc')
        .limit(100)
        .execute(),
      computeOffboardingSettlement(ctx, emp, input.endedOn, input.terminationReason),
    ]);

    const existingAssetIds = new Set(
      existingTasks.map((t) => t.linked_asset_id).filter((id): id is string => id !== null),
    );
    const existingCategories = new Set(existingTasks.map((t) => t.category));

    const toInsert: Array<{
      org_id: string;
      id: string;
      legal_entity_id: string;
      employee_id: string;
      title: string;
      category: HrOffboardingTaskCategory;
      status: HrOffboardingTaskStatus;
      linked_asset_id: string | null;
      settlement_amount: string | null;
      due_on: string | null;
      note: string | null;
      created_by: string;
      created_at: Date;
      updated_at: Date;
    }> = [];

    const dueOn = input.endedOn ?? (emp.ended_on ? iso(emp.ended_on) : null);

    if (assignedAssets.length > 0) {
      for (const asset of assignedAssets) {
        if (!existingAssetIds.has(asset.id)) {
          toInsert.push({
            org_id: ctx.orgId,
            id: randomUUID(),
            legal_entity_id: emp.legal_entity_id,
            employee_id: emp.id,
            title: sanitizeNoEmDash(`Thu hồi tài sản ${asset.asset_code} (${asset.asset_name})`).slice(0, 240),
            category: 'asset',
            status: 'pending',
            linked_asset_id: asset.id,
            settlement_amount: null,
            due_on: dueOn,
            note: null,
            created_by: actorUserId,
            created_at: ctx.now,
            updated_at: ctx.now,
          });
        }
      }
    } else if (!existingCategories.has('asset')) {
      toInsert.push({
        org_id: ctx.orgId,
        id: randomUUID(),
        legal_entity_id: emp.legal_entity_id,
        employee_id: emp.id,
        title: 'Kiểm tra và xác nhận đã thu hồi đủ thiết bị, thẻ ra vào',
        category: 'asset',
        status: 'pending',
        linked_asset_id: null,
        settlement_amount: null,
        due_on: dueOn,
        note: null,
        created_by: actorUserId,
        created_at: ctx.now,
        updated_at: ctx.now,
      });
    }

    if (!existingCategories.has('access')) {
      toInsert.push({
        org_id: ctx.orgId,
        id: randomUUID(),
        legal_entity_id: emp.legal_entity_id,
        employee_id: emp.id,
        title: 'Thu hồi quyền truy cập không gian làm việc và tài khoản nội bộ',
        category: 'access',
        status: 'pending',
        linked_asset_id: null,
        settlement_amount: null,
        due_on: dueOn,
        note: null,
        created_by: actorUserId,
        created_at: ctx.now,
        updated_at: ctx.now,
      });
    }

    if (!existingCategories.has('handover')) {
      toInsert.push({
        org_id: ctx.orgId,
        id: randomUUID(),
        legal_entity_id: emp.legal_entity_id,
        employee_id: emp.id,
        title: 'Bàn giao các đầu việc đang mở và hồ sơ công việc cho người tiếp nhận',
        category: 'handover',
        status: 'pending',
        linked_asset_id: null,
        settlement_amount: null,
        due_on: dueOn,
        note: null,
        created_by: actorUserId,
        created_at: ctx.now,
        updated_at: ctx.now,
      });
    }

    if (!existingCategories.has('settlement')) {
      toInsert.push({
        org_id: ctx.orgId,
        id: randomUUID(),
        legal_entity_id: emp.legal_entity_id,
        employee_id: emp.id,
        title: 'Đối chiếu phép năm tồn, tạm ứng và trợ cấp thôi việc cuối kỳ',
        category: 'settlement',
        status: 'pending',
        linked_asset_id: null,
        settlement_amount: settlement.totalEstimatedSettlementAmount,
        due_on: dueOn,
        note: null,
        created_by: actorUserId,
        created_at: ctx.now,
        updated_at: ctx.now,
      });
    }

    if (toInsert.length > 0) {
      await ctx.trx.insertInto('ludy_hr.offboarding_task').values(toInsert).execute();
    }

    const totalCount = existingTasks.length + toInsert.length;
    ctx.audit({
      employeeId: emp.id,
      createdCount: toInsert.length,
      totalCount,
    });
    return { employeeId: emp.id, createdCount: toInsert.length, totalCount };
  },
});

export const offboardingTaskAdd = defineCommand({
  name: 'hr.offboarding.task.add',
  input: zHrOffboardingTaskAdd,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: empTarget,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'offboarding_task', [
      'id',
      'legal_entity_id',
      'employee_id',
      'title',
      'category',
      'status',
      'linked_asset_id',
      'settlement_amount',
      'due_on',
      'note',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrOffboardingTaskWriteResult> => {
    const actorUserId = userOf(ctx.actor);
    await lockEmployeeErasure(ctx.trx, ctx.orgId, input.employeeId);
    const emp = await loadEmployee(ctx, input.employeeId);

    if (input.linkedAssetId) {
      const asset = await ctx.trx
        .selectFrom('ludy_hr.employee_asset_handover')
        .select(['id', 'employee_id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.linkedAssetId)
        .executeTakeFirst();
      if (!asset || asset.employee_id !== emp.id) {
        throw new DomainError('HR_ASSET_NOT_FOUND', 404, 'Không tìm thấy tài sản bàn giao tương ứng của nhân viên này');
      }
    }

    const id = randomUUID();
    const settlementAmount = parseOptionalMoney(input.settlementAmount);

    await ctx.trx
      .insertInto('ludy_hr.offboarding_task')
      .values({
        org_id: ctx.orgId,
        id,
        legal_entity_id: emp.legal_entity_id,
        employee_id: emp.id,
        title: sanitizeNoEmDash(input.title),
        category: input.category,
        status: 'pending',
        linked_asset_id: input.linkedAssetId ?? null,
        settlement_amount: settlementAmount,
        due_on: input.dueOn ?? null,
        note: input.note ? sanitizeNoEmDash(input.note) : null,
        created_by: actorUserId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .execute();

    ctx.audit({
      employeeId: emp.id,
      taskId: id,
      category: input.category,
      status: 'pending',
    });
    return { taskId: id, employeeId: emp.id, status: 'pending' };
  },
});

export const offboardingTaskUpdate = defineCommand({
  name: 'hr.offboarding.task.update',
  input: zHrOffboardingTaskUpdate,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: taskTarget,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'offboarding_task', [
      'title',
      'status',
      'settlement_amount',
      'due_on',
      'note',
      'completed_by',
      'completed_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrOffboardingTaskWriteResult> => {
    const actorUserId = userOf(ctx.actor);
    const preRead = await ctx.trx
      .selectFrom('ludy_hr.offboarding_task')
      .select(['id', 'employee_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.taskId)
      .executeTakeFirst();
    if (!preRead) {
      throw new DomainError('HR_OFFBOARDING_TASK_NOT_FOUND', 404, 'Không tìm thấy hạng mục bàn giao nghỉ việc này');
    }
    await lockEmployeeErasure(ctx.trx, ctx.orgId, preRead.employee_id);
    await loadEmployee(ctx, preRead.employee_id);

    const existing = await ctx.trx
      .selectFrom('ludy_hr.offboarding_task')
      .select(['id', 'employee_id', 'category', 'status', 'linked_asset_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.taskId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) {
      throw new DomainError('HR_OFFBOARDING_TASK_NOT_FOUND', 404, 'Không tìm thấy hạng mục bàn giao nghỉ việc này');
    }

    const nextStatus = input.status ?? (existing.status as HrOffboardingTaskStatus);
    if (nextStatus === 'completed') {
      if (existing.linked_asset_id !== null) {
        const asset = await ctx.trx
          .selectFrom('ludy_hr.employee_asset_handover')
          .select('status')
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', existing.linked_asset_id)
          .executeTakeFirst();
        if (asset?.status === 'assigned') {
          throw new DomainError(
            'HR_UNRETURNED_ASSETS',
            409,
            'Tài sản liên kết vẫn đang ở trạng thái chưa trả. Hãy cập nhật trạng thái trả tài sản hoặc chọn Miễn trừ có ghi chú.',
          );
        }
      }
      if (existing.category === 'settlement' || (existing.category === 'asset' && existing.linked_asset_id === null)) {
        const unreturned = await ctx.trx
          .selectFrom('ludy_hr.employee_asset_handover')
          .select(['asset_code', 'asset_name'])
          .where('org_id', '=', ctx.orgId)
          .where('employee_id', '=', existing.employee_id)
          .where('status', '=', 'assigned')
          .limit(50)
          .execute();
        if (unreturned.length > 0) {
          const codes = unreturned.map((a) => `${a.asset_code} (${a.asset_name})`).join(', ');
          throw new DomainError(
            'HR_UNRETURNED_ASSETS',
            409,
            `Nhân viên còn ${unreturned.length} tài sản chưa thu hồi (${codes}). Hãy thu hồi hoặc xử lý miễn trừ trước khi hoàn tất hạng mục ${existing.category === 'settlement' ? 'thanh toán cuối kỳ' : 'tài sản'}.`,
          );
        }
      }
    }

    const patch: {
      title?: string;
      status?: HrOffboardingTaskStatus;
      settlement_amount?: string | null;
      due_on?: string | null;
      note?: string | null;
      completed_by?: string | null;
      completed_at?: Date | null;
      updated_at: Date;
    } = { updated_at: ctx.now };

    if (input.title !== undefined) patch.title = sanitizeNoEmDash(input.title);
    if (input.settlementAmount !== undefined) patch.settlement_amount = parseOptionalMoney(input.settlementAmount);
    if (input.dueOn !== undefined) patch.due_on = input.dueOn;
    if (input.note !== undefined) patch.note = input.note ? sanitizeNoEmDash(input.note) : null;
    if (input.status !== undefined) {
      patch.status = input.status;
      if (input.status === 'completed' || input.status === 'waived') {
        patch.completed_by = actorUserId;
        patch.completed_at = ctx.now;
      } else {
        patch.completed_by = null;
        patch.completed_at = null;
      }
    }

    await ctx.trx
      .updateTable('ludy_hr.offboarding_task')
      .set(patch)
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    ctx.audit({
      taskId: existing.id,
      employeeId: existing.employee_id,
      status: nextStatus,
    });
    return { taskId: existing.id, employeeId: existing.employee_id, status: nextStatus };
  },
});

async function revokeWorkspaceMembership(
  ctx: Parameters<Parameters<typeof defineCommand>[0]['handler']>[0],
  targetUserId: string,
): Promise<boolean> {
  await ctx.trx
    .updateTable('ludy_hr.department')
    .set({ manager_user_id: null, updated_at: ctx.now })
    .where('org_id', '=', ctx.orgId)
    .where('manager_user_id', '=', targetUserId)
    .execute();

  const existingMember = await ctx.trx
    .selectFrom('ludy_kernel.tenant_member')
    .select('user_id')
    .where('org_id', '=', ctx.orgId)
    .where('user_id', '=', targetUserId)
    .executeTakeFirst();

  if (existingMember) {
    await ctx.run('kernel.member.remove', { userId: targetUserId });
    return true;
  }
  return false;
}

export const offboardingRevokeAccess = defineCommand({
  name: 'hr.offboarding.revoke_access',
  input: zHrOffboardingRevokeAccess,
  risk: 'R3',
  sideEffect: 'internal',
  access: OWNERS,
  permission: 'hr.payroll.run',
  target: empTarget,
  handler: async (ctx, input): Promise<HrOffboardingRevokeAccessResult> => {
    const actorUserId = userOf(ctx.actor);
    await lockEmployeeErasure(ctx.trx, ctx.orgId, input.employeeId);
    const empRow = await ctx.trx
      .selectFrom('ludy_hr.payroll_employee')
      .select(['id', 'user_id', 'erased_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.employeeId)
      .forUpdate()
      .executeTakeFirst();
    if (!empRow) throw new DomainError('HR_EMPLOYEE_NOT_FOUND', 404, 'Không tìm thấy nhân viên này');
    if (empRow.erased_at !== null) throw new DomainError('HR_EMPLOYEE_ERASED', 409, 'Hồ sơ nhân viên này đã được xóa');

    const previousUserId = empRow.user_id;
    let memberRemoved = false;
    if (previousUserId !== null) {
      await ctx.trx
        .updateTable('ludy_hr.payroll_employee')
        .set({ user_id: null, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', empRow.id)
        .execute();
      memberRemoved = await revokeWorkspaceMembership(ctx, previousUserId);
    }

    const updatedAccessTasks = memberRemoved
      ? await ctx.trx
          .updateTable('ludy_hr.offboarding_task')
          .set({
            status: 'completed',
            ...(input.note ? { note: sanitizeNoEmDash(input.note) } : {}),
            completed_by: actorUserId,
            completed_at: ctx.now,
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('employee_id', '=', empRow.id)
          .where('category', '=', 'access')
          .where('status', '=', 'pending')
          .returning('id')
          .execute()
      : [];

    const revokedUserId = memberRemoved ? previousUserId : null;
    ctx.audit({
      employeeId: empRow.id,
      revokedUserId,
      completedAccessTasks: updatedAccessTasks.length,
    });
    return {
      employeeId: empRow.id,
      revokedUserId,
      completedAccessTasks: updatedAccessTasks.length,
    };
  },
});

export const offboardingCompleteTermination = defineCommand({
  name: 'hr.offboarding.complete_termination',
  input: zHrOffboardingCompleteTermination,
  risk: 'R3',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: empTarget,
  handler: async (ctx, input): Promise<HrOffboardingCompleteTerminationResult> => {
    const actorUserId = userOf(ctx.actor);
    await lockEmployeeErasure(ctx.trx, ctx.orgId, input.employeeId);
    const employee = await loadEmployee(ctx, input.employeeId);
    requireActive(employee);

    const empLinkRow = await ctx.trx
      .selectFrom('ludy_hr.payroll_employee')
      .select('user_id')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', employee.id)
      .executeTakeFirstOrThrow();

    const first = await ctx.trx
      .selectFrom('ludy_hr.payroll_employment')
      .select('effective_from')
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', employee.id)
      .orderBy('effective_from', 'asc')
      .limit(1)
      .executeTakeFirst();
    if (first && input.endedOn < iso(first.effective_from)) {
      throw new DomainError('HR_END_BEFORE_START', 422, 'Ngày nghỉ việc không thể trước ngày bắt đầu làm việc');
    }

    const [unreturned, pendingTasks, linkedMember] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_hr.employee_asset_handover')
        .select(['id', 'asset_code', 'asset_name'])
        .where('org_id', '=', ctx.orgId)
        .where('employee_id', '=', employee.id)
        .where('status', '=', 'assigned')
        .limit(200)
        .execute(),
      ctx.trx
        .selectFrom('ludy_hr.offboarding_task')
        .select(['id', 'category'])
        .where('org_id', '=', ctx.orgId)
        .where('employee_id', '=', employee.id)
        .where('status', '=', 'pending')
        .limit(200)
        .execute(),
      input.revokeWorkspaceAccess && empLinkRow.user_id !== null
        ? ctx.trx
            .selectFrom('ludy_kernel.tenant_member')
            .select('user_id')
            .where('org_id', '=', ctx.orgId)
            .where('user_id', '=', empLinkRow.user_id)
            .executeTakeFirst()
        : Promise.resolve(undefined),
    ]);
    const willRemoveMember = Boolean(linkedMember);

    const overrideText = input.overrideNote?.trim() ?? '';
    if (unreturned.length > 0 && !overrideText) {
      const codes = unreturned.map((a) => `${a.asset_code} (${a.asset_name})`).join(', ');
      throw new DomainError(
        'HR_UNRETURNED_ASSETS',
        409,
        `Nhân viên còn ${unreturned.length} tài sản chưa thu hồi (${codes}). Hãy thu hồi hoặc nhập ghi chú ngoại lệ trước khi chốt nghỉ việc.`,
      );
    }

    const remainingPending = pendingTasks.filter(
      (t) => !(willRemoveMember && t.category === 'access'),
    );
    if (remainingPending.length > 0 && !overrideText) {
      throw new DomainError(
        'HR_OFFBOARDING_INCOMPLETE',
        409,
        `Còn ${remainingPending.length} hạng mục bàn giao chưa hoàn tất. Hãy hoàn tất/miễn trừ các mục hoặc nhập ghi chú xác nhận ngoại lệ.`,
      );
    }

    await ctx.trx
      .updateTable('ludy_hr.payroll_employee')
      .set({
        status: 'ended',
        ended_on: input.endedOn,
        ...(input.revokeWorkspaceAccess ? { user_id: null } : {}),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', employee.id)
      .execute();

    let memberRemoved = false;
    if (input.revokeWorkspaceAccess && empLinkRow.user_id !== null) {
      memberRemoved = await revokeWorkspaceMembership(ctx, empLinkRow.user_id);
    }
    if (memberRemoved) {
      await ctx.trx
        .updateTable('ludy_hr.offboarding_task')
        .set({
          status: 'completed',
          completed_by: actorUserId,
          completed_at: ctx.now,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('employee_id', '=', employee.id)
        .where('category', '=', 'access')
        .where('status', '=', 'pending')
        .execute();
    }

    const revokedUserId = memberRemoved ? empLinkRow.user_id : null;
    ctx.audit({
      employeeId: employee.id,
      endedOn: input.endedOn,
      revokedAccess: memberRemoved,
      overrideProvided: overrideText.length > 0,
      unreturnedAssetsCount: unreturned.length,
      pendingTasksCount: remainingPending.length,
    });

    return {
      employeeId: employee.id,
      endedOn: input.endedOn,
      revokedUserId,
    };
  },
});

const CATEGORY_VI: Record<HrOffboardingTaskCategory, string> = {
  asset: 'Tài sản',
  access: 'Quyền truy cập',
  handover: 'Bàn giao công việc',
  settlement: 'Thanh toán cuối kỳ',
  other: 'Khác',
};

const TASK_STATUS_VI: Record<HrOffboardingTaskStatus, string> = {
  pending: 'Chờ xử lý',
  completed: 'Đã hoàn tất',
  waived: 'Miễn trừ',
  cancelled: 'Đã hủy',
};

const ASSET_STATUS_VI: Record<'assigned' | 'returned' | 'lost_waived', string> = {
  assigned: 'Chưa trả',
  returned: 'Đã trả',
  lost_waived: 'Mất / Miễn trừ',
};

export const offboardingPdf = defineQuery({
  name: 'hr.offboarding.pdf',
  input: zHrOffboardingPdfAsk,
  access: MANAGERS,
  sensitive: true,
  target: empTarget,
  handler: async (ctx, input): Promise<HrOffboardingPdfResult> => {
    const state = await buildChecklistState(ctx, input.employeeId, input.endedOn, input.terminationReason);
    const [entity, tenant] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_kernel.legal_entity')
        .select(['name', 'tax_code'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', state.legalEntityId)
        .executeTakeFirst(),
      ctx.trx
        .selectFrom('ludy_kernel.tenant')
        .select(['name', 'tax_code'])
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirst(),
    ]);

    const legalEntityName = entity?.name ?? tenant?.name ?? '';
    const legalEntityTaxCode = entity?.tax_code ?? tenant?.tax_code ?? null;
    const effectiveEndedOn = state.endedOn ?? state.settlement.asOfDate;

    const bytes = renderOffboardingMinutesPdf({
      legalEntityName,
      legalEntityTaxCode,
      employeeName: state.displayName,
      employeeCode: defaultEmployeeCode(state.employeeId) ?? '',
      jobTitle: state.jobTitle,
      departmentName: state.departmentName,
      hireDate: state.settlement.hireDate,
      endedOn: effectiveEndedOn,
      workspaceAccessRevoked: state.linkedUserId === null,
      unusedLeaveDays: state.settlement.unusedLeaveDays,
      estimatedLeavePayoutAmount: state.settlement.estimatedLeavePayoutAmount,
      severanceAmount: state.settlement.severanceAmount,
      totalEstimatedSettlementAmount: state.settlement.totalEstimatedSettlementAmount,
      assets: state.assets.map((a) => ({
        assetCode: a.assetCode,
        assetName: a.assetName,
        statusLabel: ASSET_STATUS_VI[a.status],
        returnedOn: a.returnedOn,
      })),
      tasks: state.tasks.map((t) => ({
        title: t.title,
        categoryLabel: CATEGORY_VI[t.category],
        statusLabel: TASK_STATUS_VI[t.status],
        settlementAmount: t.settlementAmount,
        note: t.note,
      })),
      includeSignTags: input.includeSignTags ?? true,
    });

    const sha256 = createHash('sha256').update(bytes).digest('hex');
    return {
      filename: offboardingPdfFilename(state.displayName, effectiveEndedOn),
      contentType: 'application/pdf',
      pdfBase64: Buffer.from(bytes).toString('base64'),
      sha256,
      documentTitle: offboardingPdfTitle(state.displayName, effectiveEndedOn),
      employeeName: state.displayName,
    };
  },
});

export const offboardingClearanceRemind = defineCommand({
  name: 'hr.offboarding.clearance_remind',
  input: zHrOffboardingClearanceRemind,
  risk: 'R2',
  sideEffect: 'external',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: empTarget,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'chat_delivery', [
      'channel_id',
      'recipient_user_id',
      'kind',
      'dedupe_key',
      'deep_link_path',
      'summary_meta',
      'status',
    ]),
  ],
  handler: async (ctx, input): Promise<HrOffboardingClearanceRemindResult> => {
    const actorUserId = userOf(ctx.actor);
    await lockEmployeeErasure(ctx.trx, ctx.orgId, input.employeeId);
    const state = await buildChecklistState(ctx, input.employeeId);
    const blockingItemsCount = state.preExitReadiness.blockingItemsCount;

    if (blockingItemsCount === 0) {
      ctx.audit({
        employeeId: state.employeeId,
        targets: input.targets,
        blockingItemsCount: 0,
        queuedCount: 0,
        deduplicatedCount: 0,
        skippedNoOptInCount: 0,
      });
      return {
        employeeId: state.employeeId,
        blockingItemsCount: 0,
        queuedCount: 0,
        deduplicatedCount: 0,
        skippedNoOptInCount: 0,
      };
    }

    const todayVn = vietnamToday(ctx.now);
    const boundedCount = Math.min(Math.max(1, blockingItemsCount), 10_000);
    const [tenant, members, channels] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_kernel.tenant')
        .select(['slug'])
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirst(),
      ctx.trx
        .selectFrom('ludy_kernel.tenant_member')
        .select(['user_id', 'role'])
        .where('org_id', '=', ctx.orgId)
        .where('role', 'in', ['owner', 'admin', 'member'])
        .execute(),
      ctx.trx
        .selectFrom('ludy_hr.chat_channel')
        .select(['id', 'kind', 'enabled', 'saved_by', 'created_at'])
        .where('org_id', '=', ctx.orgId)
        .where('enabled', '=', true)
        .orderBy('created_at', 'asc')
        .orderBy('id', 'asc')
        .execute(),
    ]);

    const roleByUserId = new Map(members.map((m) => [m.user_id, m.role]));
    const standingChannels = channels.filter((c) => {
      const saverRole = roleByUserId.get(c.saved_by);
      return saverRole === 'owner' || saverRole === 'admin';
    });
    const standingPersonalIds = standingChannels
      .filter((c) => c.kind === 'telegram' || c.kind === 'zalo_oa')
      .map((c) => c.id);

    const activeLinks =
      standingPersonalIds.length > 0
        ? await ctx.trx
            .selectFrom('ludy_hr.member_chat_link')
            .select(['user_id', 'channel_id'])
            .where('org_id', '=', ctx.orgId)
            .where('kind', 'in', ['telegram', 'zalo_oa'])
            .where('revoked_at', 'is', null)
            .where('consent_given_at', 'is not', null)
            .where('channel_id', 'in', standingPersonalIds)
            .orderBy('created_at', 'desc')
            .orderBy('id', 'desc')
            .execute()
        : [];

    const linkByUser = new Map<string, string>();
    for (const link of activeLinks) {
      if (!linkByUser.has(link.user_id)) {
        linkByUser.set(link.user_id, link.channel_id);
      }
    }

    const wantEmployee = input.targets === 'both' || input.targets === 'employee';
    const wantHr = input.targets === 'both' || input.targets === 'hr';

    const empChannelId = wantEmployee
      ? state.linkedUserId && roleByUserId.has(state.linkedUserId)
        ? (linkByUser.get(state.linkedUserId) ?? null)
        : null
      : null;

    let hrChannelId: string | null = null;
    let hrRecipientUserId: string | null = null;
    if (wantHr) {
      const orgChannel =
        standingChannels.find((c) => c.kind === 'slack') ??
        standingChannels.find((c) => c.kind === 'telegram') ??
        null;
      hrChannelId = orgChannel?.id ?? null;
      if (!hrChannelId) {
        const actorLinkChannel = linkByUser.get(actorUserId);
        if (actorLinkChannel) {
          hrChannelId = actorLinkChannel;
          hrRecipientUserId = actorUserId;
        } else {
          for (const m of members) {
            if (m.role !== 'owner' && m.role !== 'admin') continue;
            const chId = linkByUser.get(m.user_id);
            if (chId) {
              hrChannelId = chId;
              hrRecipientUserId = m.user_id;
              break;
            }
          }
        }
      }
    }

    const encodedEmployeeId = encodeURIComponent(state.employeeId);
    const empDeepLink =
      wantEmployee && state.linkedUserId && empChannelId
        ? buildHrDeepLinkPath(tenant?.slug, '/hr/my')
        : null;
    if (wantEmployee && state.linkedUserId && empChannelId && !empDeepLink) {
      throw new DomainError('HR_CHAT_DEEP_LINK_INVALID', 422, 'Đường dẫn thông báo HR không hợp lệ');
    }
    const empMeta =
      wantEmployee && state.linkedUserId && empChannelId
        ? validateHrChatSummaryMeta({
            event: 'offboarding_clearance_reminder',
            kind: 'offboarding_clearance_reminder',
            date: todayVn,
            count: boundedCount,
            status: 'pending',
            title: 'Ludy HR: Bạn có đầu mục bàn giao nghỉ việc cần hoàn tất',
          })
        : null;
    if (empMeta && !empMeta.ok) {
      throw new DomainError(empMeta.code, 422, empMeta.message);
    }

    const hrDeepLink =
      wantHr && hrChannelId
        ? buildHrDeepLinkPath(tenant?.slug, `/hr/employees?employeeId=${encodedEmployeeId}`)
        : null;
    if (wantHr && hrChannelId && !hrDeepLink) {
      throw new DomainError('HR_CHAT_DEEP_LINK_INVALID', 422, 'Đường dẫn thông báo HR không hợp lệ');
    }
    const hrMeta =
      wantHr && hrChannelId
        ? validateHrChatSummaryMeta({
            event: 'offboarding_clearance_reminder',
            kind: 'offboarding_clearance_reminder',
            date: todayVn,
            count: boundedCount,
            status: 'pending',
            title: 'Ludy HR: Nhân sự sắp nghỉ việc còn đầu mục bàn giao cần xử lý',
          })
        : null;
    if (hrMeta && !hrMeta.ok) {
      throw new DomainError(hrMeta.code, 422, hrMeta.message);
    }

    const deliveries: Array<{
      org_id: string;
      channel_id: string;
      recipient_user_id: string | null;
      kind: string;
      dedupe_key: string;
      deep_link_path: string;
      summary_meta: string;
      status: 'queued';
    }> = [];
    let skippedNoOptInCount = 0;

    if (wantEmployee) {
      if (!state.linkedUserId || !empChannelId || !empDeepLink || !empMeta?.ok) {
        skippedNoOptInCount += 1;
      } else {
        deliveries.push({
          org_id: ctx.orgId,
          channel_id: empChannelId,
          recipient_user_id: state.linkedUserId,
          kind: 'offboarding_clearance_reminder',
          dedupe_key: `offboarding_clearance:${state.employeeId}:${todayVn}:employee`,
          deep_link_path: empDeepLink,
          summary_meta: JSON.stringify(empMeta.value),
          status: 'queued',
        });
      }
    }

    if (wantHr) {
      if (!hrChannelId || !hrDeepLink || !hrMeta?.ok) {
        skippedNoOptInCount += 1;
      } else {
        deliveries.push({
          org_id: ctx.orgId,
          channel_id: hrChannelId,
          recipient_user_id: hrRecipientUserId,
          kind: 'offboarding_clearance_reminder',
          dedupe_key: `offboarding_clearance:${state.employeeId}:${todayVn}:hr`,
          deep_link_path: hrDeepLink,
          summary_meta: JSON.stringify(hrMeta.value),
          status: 'queued',
        });
      }
    }

    let queuedCount = 0;
    if (deliveries.length > 0) {
      const inserted = await ctx.trx
        .insertInto('ludy_hr.chat_delivery')
        .values(deliveries)
        .onConflict((oc) => oc.constraint('chat_delivery_dedupe_uq').doNothing())
        .returning(['id'])
        .execute();
      queuedCount = inserted.length;
    }
    const deduplicatedCount = deliveries.length - queuedCount;

    ctx.audit({
      employeeId: state.employeeId,
      targets: input.targets,
      blockingItemsCount,
      queuedCount,
      deduplicatedCount,
      skippedNoOptInCount,
    });

    return {
      employeeId: state.employeeId,
      blockingItemsCount,
      queuedCount,
      deduplicatedCount,
      skippedNoOptInCount,
    };
  },
});

async function resolveDraftPayLinePerson(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  legalEntityId: string,
  month: string,
  employeeId: string,
  employmentId: string | null,
): Promise<Person> {
  const [person] = await peopleOf(ctx, legalEntityId, month, employeeId);
  if (!person) {
    throw new DomainError('HR_EMPLOYEE_NOT_PAID', 409, 'Nhân viên này không có lương trong tháng của bảng lương này');
  }
  if (employmentId === null || person.terms.id === employmentId) {
    return person;
  }
  const lineTerm = await ctx.trx
    .selectFrom('ludy_hr.payroll_employment')
    .select([
      'id',
      'effective_from',
      'contract_type',
      'region',
      'base_wage',
      'pay_basis',
      'hourly_rate',
      'piece_rate',
      'tax_resident',
      'term_months',
    ])
    .where('org_id', '=', ctx.orgId)
    .where('employee_id', '=', employeeId)
    .where('id', '=', employmentId)
    .executeTakeFirst();
  if (!lineTerm) {
    throw new DomainError(
      'HR_OFFBOARDING_PAYROLL_LINE_NOT_CALCULATED',
      409,
      'Không tìm thấy hợp đồng lao động gắn với dòng lương nháp này',
    );
  }
  return {
    ...person,
    terms: {
      id: lineTerm.id,
      effectiveFrom: iso(lineTerm.effective_from),
      contractType: lineTerm.contract_type,
      region: lineTerm.region,
      baseWage: lineTerm.base_wage,
      payBasis: lineTerm.pay_basis ?? 'monthly',
      hourlyRate: lineTerm.hourly_rate ?? null,
      pieceRate: lineTerm.piece_rate ?? null,
      taxResident: lineTerm.tax_resident ?? true,
      termMonths: lineTerm.term_months ?? null,
    },
  };
}

/** Recalculates and persists final settlement leave/severance inputs onto a draft payroll line. */
export async function persistSettlementInputsToDraftPayLine(
  ctx: Pick<QueryContext, 'trx' | 'orgId'> & { now: Date },
  opts: {
    legalEntityId: string;
    month: string;
    workingDays: string;
    employeeId: string;
    lineId: string;
    employmentId: string | null;
    inputs: unknown;
    offboardingLeavePayout: string;
    offboardingSeverance: string;
  },
): Promise<void> {
  const calcPerson = await resolveDraftPayLinePerson(
    ctx,
    opts.legalEntityId,
    opts.month,
    opts.employeeId,
    opts.employmentId,
  );
  const existingInputs = parseInputs(opts.inputs);
  const nextInputs = zHrPayrollInputs.parse({
    ...existingInputs,
    offboardingLeavePayout: opts.offboardingLeavePayout,
    offboardingSeverance: opts.offboardingSeverance,
  });
  const runMeta = await ctx.trx
    .selectFrom('ludy_hr.payroll_line as l')
    .innerJoin('ludy_hr.payroll_run as r', (j) =>
      j.onRef('r.org_id', '=', 'l.org_id').onRef('r.id', '=', 'l.run_id'),
    )
    .select(['r.legal_entity_id', 'r.currency', 'r.localization_pack'])
    .where('l.org_id', '=', ctx.orgId)
    .where('l.id', '=', opts.lineId)
    .executeTakeFirst();
  const localizationPack: 'vn' | 'global' = runMeta?.localization_pack === 'global' ? 'global' : 'vn';
  const currency = runMeta?.currency ?? 'VND';
  const globalRules = await loadGlobalRulesForRun(
    ctx,
    { legal_entity_id: runMeta?.legal_entity_id ?? opts.legalEntityId, localization_pack: localizationPack },
    [opts.employeeId],
  );
  const figures = figuresOf(calcPerson, nextInputs, opts.month, opts.workingDays, {
    localizationPack,
    currency,
    globalRules: rulesForEmployee(globalRules, opts.employeeId),
  });
  if (figures.status === 'refused') {
    throw new DomainError(
      'HR_OFFBOARDING_PAYROLL_LINE_REFUSED',
      409,
      figures.refusal ?? 'Không thể tính lại dòng lương sau khi đồng bộ quyết toán',
    );
  }
  await ctx.trx
    .updateTable('ludy_hr.payroll_line')
    .set({
      employment_id: opts.employmentId ?? calcPerson.terms.id,
      inputs: JSON.stringify(nextInputs),
      ...figures,
      updated_at: ctx.now,
    })
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', opts.lineId)
    .execute();
}

export const offboardingSyncFinalSettlement = defineCommand({
  name: 'hr.offboarding.sync_final_settlement',
  input: zHrOffboardingSyncSettlement,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: empTarget,
  writes: [tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_line', [...LINE_UPDATE_COLUMNS])],
  handler: async (ctx, input): Promise<HrOffboardingSyncSettlementResult> => {
    userOf(ctx.actor);
    await lockEmployeeErasure(ctx.trx, ctx.orgId, input.employeeId);
    const emp = await loadEmployee(ctx, input.employeeId);
    await assertLegalEntityAllowed(ctx, emp.legal_entity_id);

    const settlement = await computeOffboardingSettlement(ctx, emp, input.endedOn, input.terminationReason);
    const targetMonth = settlement.asOfDate.slice(0, 7);

    let targetDraftId = input.payrollRunId;
    if (targetDraftId === undefined) {
      const foundByMonth = await ctx.trx
        .selectFrom('ludy_hr.payroll_run')
        .select(['id'])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', emp.legal_entity_id)
        .where('month', '=', targetMonth)
        .where('status', '=', 'draft')
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .executeTakeFirst();
      if (!foundByMonth) {
        throw new DomainError(
          'HR_OFFBOARDING_DRAFT_PAYROLL_REQUIRED',
          409,
          `Chưa có bảng lương nháp tháng ${targetMonth} để đồng bộ quyết toán`,
        );
      }
      targetDraftId = foundByMonth.id;
    }

    const targetDraft = await ctx.trx
      .selectFrom('ludy_hr.payroll_run')
      .select(['id', 'legal_entity_id', 'month', 'status', 'working_days'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', targetDraftId)
      .forUpdate()
      .executeTakeFirst();
    if (!targetDraft) {
      throw new DomainError('HR_RUN_NOT_FOUND', 404, 'Không tìm thấy bảng lương này');
    }
    if (targetDraft.legal_entity_id !== emp.legal_entity_id) {
      throw new DomainError(
        'HR_RUN_LEGAL_ENTITY_MISMATCH',
        409,
        'Bảng lương được chọn thuộc pháp nhân khác với nhân viên này',
      );
    }
    if (targetDraft.month !== targetMonth) {
      throw new DomainError(
        'HR_OFFBOARDING_PAYROLL_MONTH_MISMATCH',
        409,
        `Bảng lương được chọn thuộc tháng ${targetDraft.month}, không khớp tháng nghỉ việc ${targetMonth}`,
      );
    }
    if (targetDraft.status !== 'draft') {
      throw new DomainError(
        'HR_RUN_NOT_DRAFT',
        409,
        'Bảng lương đã được duyệt, không sửa được nữa; sửa sai bằng dòng điều chỉnh ở kỳ lương sau',
      );
    }

    const payLine = await ctx.trx
      .selectFrom('ludy_hr.payroll_line')
      .select(['id', 'status', 'inputs', 'employment_id'])
      .where('org_id', '=', ctx.orgId)
      .where('run_id', '=', targetDraft.id)
      .where('employee_id', '=', emp.id)
      .where('kind', '=', 'pay')
      .forUpdate()
      .executeTakeFirst();
    if (!payLine) {
      throw new DomainError(
        'HR_OFFBOARDING_PAYROLL_LINE_MISSING',
        409,
        'Nhân viên chưa có dòng lương trong bảng lương nháp này. Hãy tính lại bảng lương trước khi đồng bộ quyết toán.',
      );
    }
    if (payLine.status !== 'calculated') {
      throw new DomainError(
        'HR_OFFBOARDING_PAYROLL_LINE_NOT_CALCULATED',
        409,
        'Dòng lương nháp của nhân viên chưa ở trạng thái đã tính hợp lệ để đồng bộ quyết toán',
      );
    }

    const leaveDec = input.includeUnusedLeave ? money(settlement.estimatedLeavePayoutAmount) : money('0');
    const sevDec = input.includeSeverance ? money(settlement.severanceAmount) : money('0');
    const syncedUnusedLeaveAmount = toMoney(leaveDec);
    const syncedSeveranceAmount = toMoney(sevDec);
    const syncedTotalAmount = toMoney(leaveDec.plus(sevDec));

    await persistSettlementInputsToDraftPayLine(ctx, {
      legalEntityId: targetDraft.legal_entity_id,
      month: targetDraft.month,
      workingDays: targetDraft.working_days,
      employeeId: emp.id,
      lineId: payLine.id,
      employmentId: payLine.employment_id,
      inputs: payLine.inputs,
      offboardingLeavePayout: syncedUnusedLeaveAmount,
      offboardingSeverance: syncedSeveranceAmount,
    });

    ctx.audit({
      employeeId: emp.id,
      payrollRunId: targetDraft.id,
      lineId: payLine.id,
      month: targetDraft.month,
      includeUnusedLeave: input.includeUnusedLeave,
      includeSeverance: input.includeSeverance,
    });

    return {
      employeeId: emp.id,
      payrollRunId: targetDraft.id,
      month: targetDraft.month,
      lineId: payLine.id,
      syncedUnusedLeaveAmount,
      syncedSeveranceAmount,
      syncedTotalAmount,
    };
  },
});

// ============================================================================
// 2. Manager-Employee 1:1 OKR Check-in Notes + Ly Source/Audit
// ============================================================================

type VisibleParticipantRow = {
  id: string;
  legal_entity_id: string;
  department_id: string | null;
  department_name: string | null;
  manager_user_id: string | null;
  display_name: string;
  job_title: string | null;
  status: string;
};

export interface HrOneOnOneAiSource {
  employeeId: string;
  employeeName: string;
  departmentName: string | null;
  quarter: string | null;
  okrObjectiveId: string | null;
  objectiveTitle: string | null;
  objectiveProgressPct: string | null;
  keyResults: Array<{
    title: string;
    currentValue: string;
    targetValue: string;
    unit: string | null;
    progressPct: string;
  }>;
  recentActionItems: string | null;
  forbiddenNames: string[];
  aiStopped: boolean;
  aiBudgetSpent: boolean;
}

export const oneOnOneList = defineQuery({
  name: 'hr.one_on_one.list',
  input: zHrOneOnOneListAsk,
  access: STAFF_ROLES,
  sensitive: true,
  handler: async (ctx, input): Promise<HrOneOnOneListResult> => {
    const callerUserId = userOf(ctx.actor);
    const [memberRow, { rows: participantRows }, selfRows] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_kernel.tenant_member')
        .select('role')
        .where('org_id', '=', ctx.orgId)
        .where('user_id', '=', callerUserId)
        .executeTakeFirst(),
      sql<VisibleParticipantRow>`
        SELECT id, legal_entity_id, department_id, department_name, manager_user_id, display_name, job_title, status
          FROM ludy_hr.one_on_one_visible_employees(${ctx.orgId}::uuid)
      `.execute(ctx.trx),
      ctx.trx
        .selectFrom('ludy_hr.payroll_employee')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('user_id', '=', callerUserId)
        .where('erased_at', 'is', null)
        .execute(),
    ]);

    const isAdminOrOwner = memberRow?.role === 'owner' || memberRow?.role === 'admin';
    const selfEmployeeId = selfRows[0]?.id ?? null;
    const participantsById = new Map(participantRows.map((p) => [p.id, p]));
    const canAuthorManagerNotes =
      isAdminOrOwner || participantRows.some((p) => p.manager_user_id === callerUserId);

    let notesQ = ctx.trx
      .selectFrom('ludy_hr.one_on_one_note')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .orderBy('note_date', 'desc')
      .orderBy('created_at', 'desc')
      .limit(input.limit ?? 100);

    if (input.employeeId) {
      notesQ = notesQ.where('employee_id', '=', input.employeeId);
    }
    if (input.quarter) {
      notesQ = notesQ.where('quarter', '=', input.quarter);
    }

    const [noteRows, objRows] = await Promise.all([
      notesQ.execute(),
      ctx.trx
        .selectFrom('ludy_hr.okr_objective')
        .select(['id', 'quarter', 'scope', 'title', 'owner_employee_id', 'department_id', 'status'])
        .where('org_id', '=', ctx.orgId)
        .where('status', '!=', 'archived')
        .orderBy('quarter', 'desc')
        .orderBy('created_at', 'desc')
        .limit(200)
        .execute(),
    ]);

    const objIds = objRows.map((o) => o.id);
    const krRows =
      objIds.length > 0
        ? await ctx.trx
            .selectFrom('ludy_hr.okr_key_result')
            .select(['objective_id', 'progress_pct'])
            .where('org_id', '=', ctx.orgId)
            .where('objective_id', 'in', objIds)
            .execute()
        : [];

    const krsByObj = new Map<string, Array<{ progressPct: string }>>();
    for (const kr of krRows) {
      const arr = krsByObj.get(kr.objective_id) ?? [];
      arr.push({ progressPct: String(kr.progress_pct) });
      krsByObj.set(kr.objective_id, arr);
    }

    const objectives: HrOneOnOneObjectiveOption[] = objRows.map((o) => ({
      id: o.id,
      quarter: o.quarter,
      scope: o.scope as 'company' | 'department' | 'individual',
      title: o.title,
      ownerEmployeeId: o.owner_employee_id,
      departmentId: o.department_id,
      progressPct: computeObjectiveProgressPct(krsByObj.get(o.id) ?? []),
    }));
    const objectivesById = new Map(objectives.map((o) => [o.id, o]));

    const managerUserIds = Array.from(new Set(noteRows.map((n) => n.manager_member_id)));
    const profiles = managerUserIds.length > 0 ? await memberProfiles(ctx.trx, managerUserIds) : new Map();

    const notes: HrOneOnOneNoteView[] = noteRows.map((n) => {
      const part = participantsById.get(n.employee_id);
      const obj = n.okr_objective_id ? objectivesById.get(n.okr_objective_id) : undefined;
      const isManagerOfNote = isAdminOrOwner || part?.manager_user_id === callerUserId;
      const isSelf = selfEmployeeId !== null && n.employee_id === selfEmployeeId;
      return {
        id: n.id,
        employeeId: n.employee_id,
        employeeName: part?.display_name ?? '[Nhân sự]',
        departmentName: part?.department_name ?? null,
        legalEntityId: n.legal_entity_id,
        managerMemberId: n.manager_member_id,
        managerName: memberLabel(profiles.get(n.manager_member_id)),
        okrObjectiveId: n.okr_objective_id,
        okrObjectiveTitle: obj?.title ?? null,
        okrObjectiveProgressPct: obj?.progressPct ?? null,
        quarter: n.quarter,
        noteDate: iso(n.note_date),
        summary: n.summary,
        actionItems: n.action_items,
        employeeReflection: n.employee_reflection,
        canEditSummary: isManagerOfNote || n.created_by === callerUserId,
        canEditReflection: isSelf || isManagerOfNote,
        createdBy: n.created_by,
        createdAt: isoTimestamp(n.created_at) ?? '',
        updatedAt: isoTimestamp(n.updated_at) ?? '',
      };
    });

    const participants: HrOneOnOneParticipantOption[] = participantRows.map((p) => ({
      id: p.id,
      legalEntityId: p.legal_entity_id,
      departmentId: p.department_id,
      departmentName: p.department_name,
      managerUserId: p.manager_user_id,
      displayName: p.display_name,
      jobTitle: p.job_title,
      status: p.status,
    }));

    return {
      selfEmployeeId,
      canAuthorManagerNotes,
      participants,
      objectives,
      notes,
    };
  },
});

export const oneOnOneCreate = defineCommand({
  name: 'hr.one_on_one.create',
  input: zHrOneOnOneCreate,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  target: empTarget,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'one_on_one_note', [
      'id',
      'legal_entity_id',
      'employee_id',
      'manager_member_id',
      'okr_objective_id',
      'quarter',
      'note_date',
      'summary',
      'action_items',
      'employee_reflection',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrOneOnOneWriteResult> => {
    const callerUserId = userOf(ctx.actor);
    await lockEmployeeErasure(ctx.trx, ctx.orgId, input.employeeId);

    const [{ rows: participantRows }, memberRow] = await Promise.all([
      sql<VisibleParticipantRow>`
        SELECT id, legal_entity_id, department_id, department_name, manager_user_id, display_name, job_title, status
          FROM ludy_hr.one_on_one_visible_employees(${ctx.orgId}::uuid)
      `.execute(ctx.trx),
      ctx.trx
        .selectFrom('ludy_kernel.tenant_member')
        .select('role')
        .where('org_id', '=', ctx.orgId)
        .where('user_id', '=', callerUserId)
        .executeTakeFirst(),
    ]);

    const participant = participantRows.find((p) => p.id === input.employeeId);
    if (!participant) {
      throw new DomainError('FORBIDDEN', 403, 'Bạn không có quyền tạo ghi chú 1:1 cho nhân sự này');
    }

    const isAdminOrOwner = memberRow?.role === 'owner' || memberRow?.role === 'admin';
    const isDeptManager = participant.manager_user_id === callerUserId;

    let managerMemberId = callerUserId;
    if (!isAdminOrOwner && !isDeptManager) {
      if (participant.manager_user_id) {
        managerMemberId = participant.manager_user_id;
      } else {
        const ownerRow = await ctx.trx
          .selectFrom('ludy_kernel.tenant_member')
          .select('user_id')
          .where('org_id', '=', ctx.orgId)
          .where('role', 'in', ['owner', 'admin'])
          .orderBy('role', 'desc')
          .limit(1)
          .executeTakeFirst();
        managerMemberId = ownerRow?.user_id ?? callerUserId;
      }
    }

    let resolvedQuarter = input.quarter ?? null;
    if (input.okrObjectiveId) {
      const obj = await ctx.trx
        .selectFrom('ludy_hr.okr_objective')
        .select(['id', 'legal_entity_id', 'quarter'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.okrObjectiveId)
        .executeTakeFirst();
      if (!obj || obj.legal_entity_id !== participant.legal_entity_id) {
        throw new DomainError('HR_OKR_OBJECTIVE_NOT_FOUND', 404, 'Không tìm thấy mục tiêu OKR liên kết hợp lệ');
      }
      if (!resolvedQuarter) resolvedQuarter = obj.quarter;
    }
    if (!resolvedQuarter) {
      resolvedQuarter = currentVietnamQuarter(ctx.now);
    }

    const id = randomUUID();
    await ctx.trx
      .insertInto('ludy_hr.one_on_one_note')
      .values({
        org_id: ctx.orgId,
        id,
        legal_entity_id: participant.legal_entity_id,
        employee_id: participant.id,
        manager_member_id: managerMemberId,
        okr_objective_id: input.okrObjectiveId ?? null,
        quarter: resolvedQuarter,
        note_date: input.noteDate,
        summary: sanitizeNoEmDash(input.summary),
        action_items: input.actionItems ? sanitizeNoEmDash(input.actionItems) : null,
        employee_reflection: input.employeeReflection ? sanitizeNoEmDash(input.employeeReflection) : null,
        created_by: callerUserId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .execute();

    ctx.audit({
      noteId: id,
      employeeId: participant.id,
      okrObjectiveId: input.okrObjectiveId ?? null,
      quarter: resolvedQuarter,
      noteDate: input.noteDate,
    });
    return { noteId: id, employeeId: participant.id };
  },
});

export const oneOnOneUpdate = defineCommand({
  name: 'hr.one_on_one.update',
  input: zHrOneOnOneUpdate,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  target: noteTarget,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'one_on_one_note', [
      'okr_objective_id',
      'quarter',
      'note_date',
      'summary',
      'action_items',
      'employee_reflection',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrOneOnOneWriteResult> => {
    const callerUserId = userOf(ctx.actor);
    const existing = await ctx.trx
      .selectFrom('ludy_hr.one_on_one_note')
      .select([
        'id',
        'legal_entity_id',
        'employee_id',
        'manager_member_id',
        'created_by',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.noteId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) {
      throw new DomainError('HR_ONE_ON_ONE_NOT_FOUND', 404, 'Không tìm thấy ghi chú 1:1 này');
    }

    await lockEmployeeErasure(ctx.trx, ctx.orgId, existing.employee_id);

    const [memberRow, { rows: participantRows }] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_kernel.tenant_member')
        .select('role')
        .where('org_id', '=', ctx.orgId)
        .where('user_id', '=', callerUserId)
        .executeTakeFirst(),
      sql<VisibleParticipantRow>`
        SELECT id, legal_entity_id, department_id, department_name, manager_user_id, display_name, job_title, status
          FROM ludy_hr.one_on_one_visible_employees(${ctx.orgId}::uuid)
      `.execute(ctx.trx),
    ]);

    const participant = participantRows.find((p) => p.id === existing.employee_id);
    const isAdminOrOwner = memberRow?.role === 'owner' || memberRow?.role === 'admin';
    if (!isAdminOrOwner && !participant) {
      throw new DomainError('FORBIDDEN', 403, 'Bạn không còn quyền cập nhật ghi chú 1:1 của nhân sự này');
    }
    const isManagerOrAuthor =
      isAdminOrOwner ||
      participant?.manager_user_id === callerUserId ||
      existing.created_by === callerUserId;

    if (
      !isManagerOrAuthor &&
      (input.summary !== undefined ||
        input.actionItems !== undefined ||
        input.noteDate !== undefined ||
        input.okrObjectiveId !== undefined ||
        input.quarter !== undefined)
    ) {
      throw new DomainError(
        'FORBIDDEN',
        403,
        'Nhân viên tham gia chỉ được cập nhật phần phản hồi của nhân viên trên ghi chú do quản lý tạo',
      );
    }

    if (input.okrObjectiveId !== undefined && input.okrObjectiveId !== null) {
      const obj = await ctx.trx
        .selectFrom('ludy_hr.okr_objective')
        .select(['id', 'legal_entity_id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.okrObjectiveId)
        .executeTakeFirst();
      if (!obj || obj.legal_entity_id !== existing.legal_entity_id) {
        throw new DomainError('HR_OKR_OBJECTIVE_NOT_FOUND', 404, 'Không tìm thấy mục tiêu OKR liên kết hợp lệ');
      }
    }

    const patch: {
      okr_objective_id?: string | null;
      quarter?: string | null;
      note_date?: string;
      summary?: string;
      action_items?: string | null;
      employee_reflection?: string | null;
      updated_at: Date;
    } = { updated_at: ctx.now };

    if (input.okrObjectiveId !== undefined) patch.okr_objective_id = input.okrObjectiveId;
    if (input.quarter !== undefined) patch.quarter = input.quarter;
    if (input.noteDate !== undefined) patch.note_date = input.noteDate;
    if (input.summary !== undefined) patch.summary = sanitizeNoEmDash(input.summary);
    if (input.actionItems !== undefined) {
      patch.action_items = input.actionItems ? sanitizeNoEmDash(input.actionItems) : null;
    }
    if (input.employeeReflection !== undefined) {
      patch.employee_reflection = input.employeeReflection ? sanitizeNoEmDash(input.employeeReflection) : null;
    }

    await ctx.trx
      .updateTable('ludy_hr.one_on_one_note')
      .set(patch)
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    ctx.audit({
      noteId: existing.id,
      employeeId: existing.employee_id,
    });
    return { noteId: existing.id, employeeId: existing.employee_id };
  },
});

export const oneOnOneAiSource = defineQuery({
  name: 'hr.one_on_one.ai_source',
  input: zHrOneOnOneAiSourceAsk,
  access: STAFF_ROLES,
  sensitive: true,
  target: empTarget,
  handler: async (ctx, input): Promise<HrOneOnOneAiSource> => {
    const callerUserId = userOf(ctx.actor);
    const { rows: participantRows } = await sql<VisibleParticipantRow>`
      SELECT id, legal_entity_id, department_id, department_name, manager_user_id, display_name, job_title, status
        FROM ludy_hr.one_on_one_visible_employees(${ctx.orgId}::uuid)
    `.execute(ctx.trx);

    const participant = participantRows.find((p) => p.id === input.employeeId);
    if (!participant) {
      throw new DomainError('FORBIDDEN', 403, 'Bạn không có quyền tạo nháp 1:1 cho nhân sự này');
    }

    const profileIds = Array.from(
      new Set([callerUserId, ...(participant.manager_user_id ? [participant.manager_user_id] : [])]),
    );

    const [{ aiStopped, aiBudgetSpent }, latestNote, profiles] = await Promise.all([
      checkAiAvailability(ctx),
      ctx.trx
        .selectFrom('ludy_hr.one_on_one_note')
        .select(['action_items', 'manager_member_id'])
        .where('org_id', '=', ctx.orgId)
        .where('employee_id', '=', participant.id)
        .orderBy('note_date', 'desc')
        .orderBy('created_at', 'desc')
        .limit(1)
        .executeTakeFirst(),
      memberProfiles(ctx.trx, profileIds),
    ]);

    const extraProfiles =
      latestNote?.manager_member_id && !profiles.has(latestNote.manager_member_id)
        ? await memberProfiles(ctx.trx, [latestNote.manager_member_id])
        : new Map();

    const forbiddenNameSet = new Set<string>([participant.display_name]);
    for (const p of [...profiles.values(), ...extraProfiles.values()]) {
      const label = memberLabel(p)?.trim();
      if (label && label.length >= 2 && !label.includes('@')) {
        forbiddenNameSet.add(label);
      }
    }

    let objectiveTitle: string | null = null;
    let objectiveProgressPct: string | null = null;
    let resolvedQuarter: string | null = input.quarter ?? null;
    const keyResults: HrOneOnOneAiSource['keyResults'] = [];

    if (input.okrObjectiveId) {
      const obj = await ctx.trx
        .selectFrom('ludy_hr.okr_objective')
        .select(['id', 'title', 'quarter', 'legal_entity_id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.okrObjectiveId)
        .executeTakeFirst();
      if (obj && obj.legal_entity_id === participant.legal_entity_id) {
        objectiveTitle = obj.title;
        if (!resolvedQuarter) resolvedQuarter = obj.quarter;
        const krs = await ctx.trx
          .selectFrom('ludy_hr.okr_key_result')
          .select(['title', 'current_value', 'target_value', 'unit', 'progress_pct'])
          .where('org_id', '=', ctx.orgId)
          .where('objective_id', '=', obj.id)
          .orderBy('created_at', 'asc')
          .limit(15)
          .execute();
        for (const kr of krs) {
          keyResults.push({
            title: kr.title,
            currentValue: String(kr.current_value),
            targetValue: String(kr.target_value),
            unit: kr.unit,
            progressPct: String(kr.progress_pct),
          });
        }
        objectiveProgressPct = computeObjectiveProgressPct(keyResults);
      }
    }

    if (!resolvedQuarter) {
      resolvedQuarter = currentVietnamQuarter(new Date());
    }

    return {
      employeeId: participant.id,
      employeeName: participant.display_name,
      departmentName: participant.department_name,
      quarter: resolvedQuarter,
      okrObjectiveId: input.okrObjectiveId ?? null,
      objectiveTitle,
      objectiveProgressPct,
      keyResults,
      recentActionItems: latestNote?.action_items ?? null,
      forbiddenNames: [...forbiddenNameSet],
      aiStopped,
      aiBudgetSpent,
    };
  },
});

export const oneOnOneDraftAudit = defineCommand({
  name: 'hr.one_on_one.draft_audit',
  input: zHrOneOnOneDraftAudit,
  risk: 'R0',
  sideEffect: 'none',
  access: STAFF_ROLES,
  target: empTarget,
  writes: [],
  handler: async (ctx, input): Promise<{ recorded: true }> => {
    userOf(ctx.actor);
    const { rows: visible } = await sql<{ id: string }>`
      SELECT id
        FROM ludy_hr.one_on_one_visible_employees(${ctx.orgId}::uuid)
       WHERE id = ${input.employeeId}::uuid
       LIMIT 1
    `.execute(ctx.trx);
    if (visible.length === 0) {
      throw new DomainError('FORBIDDEN', 403, 'Bạn không có quyền ghi nhật ký nháp 1:1 cho nhân sự này');
    }
    ctx.audit({
      employeeId: input.employeeId,
      okrObjectiveId: input.okrObjectiveId,
      aiStatus: input.aiStatus,
    });
    return { recorded: true };
  },
});

// ============================================================================
// 3. Anonymous Pulse eNPS Surveys (>= 5 Privacy Gate) + Ly Source/Audit
// ============================================================================

type PulseAggregateSqlRow = {
  survey_id: string;
  response_count: number;
  min_threshold: number;
  privacy_locked: boolean;
  promoters_count: number | null;
  passives_count: number | null;
  detractors_count: number | null;
  enps_score: string | null;
  average_score: string | null;
  anonymized_comments: string[];
};

function mapPulseAggregate(row: PulseAggregateSqlRow | undefined, surveyId: string): HrPulseAggregateView {
  if (!row || row.response_count < HR_PULSE_MIN_RESPONSES || row.privacy_locked) {
    return {
      surveyId,
      responseCount: row?.response_count ?? 0,
      minThreshold: HR_PULSE_MIN_RESPONSES,
      privacyLocked: true,
      promotersCount: null,
      passivesCount: null,
      detractorsCount: null,
      enpsScore: null,
      averageScore: null,
      anonymizedComments: [],
    };
  }
  const formatDec = (raw: string | null): string | null => {
    if (raw === null) return null;
    const d = money(raw);
    return d.isInteger() ? d.toFixed(0) : d.toDecimalPlaces(2).toFixed().replace(/0$/, '');
  };
  return {
    surveyId,
    responseCount: row.response_count,
    minThreshold: row.min_threshold,
    privacyLocked: false,
    promotersCount: row.promoters_count,
    passivesCount: row.passives_count,
    detractorsCount: row.detractors_count,
    enpsScore: formatDec(row.enps_score),
    averageScore: formatDec(row.average_score),
    anonymizedComments: [...(row.anonymized_comments ?? [])],
  };
}

async function readPulseAggregateFromSql(ctx: QueryContext, surveyId: string): Promise<HrPulseAggregateView> {
  const { rows } = await sql<PulseAggregateSqlRow>`
    SELECT
      survey_id,
      response_count,
      min_threshold,
      privacy_locked,
      promoters_count,
      passives_count,
      detractors_count,
      enps_score::text AS enps_score,
      average_score::text AS average_score,
      anonymized_comments
    FROM ludy_hr.pulse_survey_aggregate(${ctx.orgId}::uuid, ${surveyId}::uuid)
  `.execute(ctx.trx);
  if (rows.length === 0) {
    throw new DomainError('HR_PULSE_SURVEY_NOT_FOUND', 404, 'Không tìm thấy đợt khảo sát eNPS này');
  }
  return mapPulseAggregate(rows[0], surveyId);
}

export interface HrPulseThemeAiSource {
  surveyId: string;
  surveyTitle: string;
  quarter: string | null;
  departmentName: string | null;
  aggregate: HrPulseAggregateView;
  forbiddenNames: string[];
  aiStopped: boolean;
  aiBudgetSpent: boolean;
}

export const pulseSurveyList = defineQuery({
  name: 'hr.pulse.survey.list',
  input: zHrPulseSurveyListAsk,
  access: MANAGERS,
  sensitive: true,
  handler: async (ctx, input): Promise<HrPulseSurveyView[]> => {
    userOf(ctx.actor);
    let q = ctx.trx
      .selectFrom('ludy_hr.pulse_survey as s')
      .leftJoin('ludy_hr.department as d', (join) => join.onRef('d.org_id', '=', 's.org_id').onRef('d.id', '=', 's.department_id'))
      .select([
        's.id',
        's.legal_entity_id',
        's.title',
        's.quarter',
        's.question_prompt',
        's.department_id',
        'd.name as department_name',
        's.status',
        's.opens_on',
        's.closes_on',
        's.closed_at',
        's.created_by',
        's.created_at',
        's.updated_at',
      ])
      .where('s.org_id', '=', ctx.orgId)
      .orderBy('s.closes_on', 'desc')
      .orderBy('s.created_at', 'desc')
      .limit(input.limit ?? 50);

    if (input.status && input.status !== 'all') {
      q = q.where('s.status', '=', input.status);
    }

    const surveys = await q.execute();
    const surveyIds = surveys.map((s) => s.id);
    const { rows: aggRows } =
      surveyIds.length > 0
        ? await sql<PulseAggregateSqlRow>`
            SELECT
              u.sid AS survey_id,
              agg.response_count,
              agg.min_threshold,
              agg.privacy_locked,
              agg.promoters_count,
              agg.passives_count,
              agg.detractors_count,
              agg.enps_score::text AS enps_score,
              agg.average_score::text AS average_score,
              agg.anonymized_comments
            FROM pg_catalog.unnest(${surveyIds}::uuid[]) WITH ORDINALITY AS u(sid, ord)
            LEFT JOIN LATERAL ludy_hr.pulse_survey_aggregate(${ctx.orgId}::uuid, u.sid) agg ON true
            ORDER BY u.ord ASC
          `.execute(ctx.trx)
        : { rows: [] };
    const aggById = new Map(aggRows.map((r) => [r.survey_id, r]));

    return surveys.map((s) => ({
      id: s.id,
      legalEntityId: s.legal_entity_id,
      title: s.title,
      quarter: s.quarter,
      questionPrompt: s.question_prompt,
      departmentId: s.department_id,
      departmentName: s.department_name ?? null,
      status: s.status as HrPulseSurveyStatus,
      opensOn: s.opens_on === null ? null : iso(s.opens_on),
      closesOn: iso(s.closes_on),
      closedAt: isoTimestamp(s.closed_at),
      createdBy: s.created_by,
      createdAt: isoTimestamp(s.created_at) ?? '',
      updatedAt: isoTimestamp(s.updated_at) ?? '',
      aggregate: mapPulseAggregate(aggById.get(s.id), s.id),
    }));
  },
});

export const pulseSurveyCreate = defineCommand({
  name: 'hr.pulse.survey.create',
  input: zHrPulseSurveyCreate,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'pulse_survey', [
      'id',
      'legal_entity_id',
      'title',
      'quarter',
      'question_prompt',
      'department_id',
      'status',
      'opens_on',
      'closes_on',
      'created_by',
      'created_at',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'pulse_survey_secret', ['id', 'survey_id', 'hmac_key']),
  ],
  handler: async (ctx, input): Promise<HrPulseSurveyWriteResult> => {
    const actorUserId = userOf(ctx.actor);
    if (input.opensOn && input.closesOn < input.opensOn) {
      throw new DomainError('HR_PULSE_INVALID_DATES', 422, 'Ngày đóng khảo sát không thể trước ngày mở');
    }

    let legalEntityId: string;
    if (input.departmentId) {
      const dept = await ctx.trx
        .selectFrom('ludy_hr.department')
        .select(['id', 'legal_entity_id', 'archived_at'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.departmentId)
        .executeTakeFirst();
      if (!dept || dept.archived_at !== null) {
        throw new DomainError('HR_DEPARTMENT_NOT_FOUND', 404, 'Không tìm thấy phòng ban đang hoạt động này');
      }
      legalEntityId = dept.legal_entity_id;
    } else {
      legalEntityId = await resolveDefaultLegalEntity(ctx);
    }

    const id = randomUUID();
    const status: HrPulseSurveyStatus = input.status ?? 'open';
    const quarter = input.quarter === undefined ? currentVietnamQuarter(ctx.now) : input.quarter;

    await ctx.trx
      .insertInto('ludy_hr.pulse_survey')
      .values({
        org_id: ctx.orgId,
        id,
        legal_entity_id: legalEntityId,
        title: sanitizeNoEmDash(input.title),
        quarter,
        question_prompt: input.questionPrompt ? sanitizeNoEmDash(input.questionPrompt) : null,
        department_id: input.departmentId ?? null,
        status,
        opens_on: input.opensOn ?? vietnamToday(ctx.now),
        closes_on: input.closesOn,
        created_by: actorUserId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .execute();

    ctx.audit({
      surveyId: id,
      status,
      closesOn: input.closesOn,
      departmentId: input.departmentId ?? null,
    });
    return { surveyId: id, status };
  },
});

export const pulseSurveySetStatus = defineCommand({
  name: 'hr.pulse.survey.set_status',
  input: zHrPulseSurveySetStatus,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: surveyTarget,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'pulse_survey', ['status', 'closed_at', 'updated_at']),
  ],
  handler: async (ctx, input): Promise<HrPulseSurveyWriteResult> => {
    userOf(ctx.actor);
    const existing = await ctx.trx
      .selectFrom('ludy_hr.pulse_survey')
      .select(['id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.surveyId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) {
      throw new DomainError('HR_PULSE_SURVEY_NOT_FOUND', 404, 'Không tìm thấy đợt khảo sát eNPS này');
    }
    if (existing.status === 'closed' && input.status !== 'closed') {
      throw new DomainError(
        'HR_PULSE_SURVEY_REOPEN_FORBIDDEN',
        409,
        'Đợt khảo sát eNPS đã đóng để tổng hợp kết quả ẩn danh nên không thể mở lại',
      );
    }

    await ctx.trx
      .updateTable('ludy_hr.pulse_survey')
      .set({
        status: input.status,
        closed_at: input.status === 'closed' ? ctx.now : null,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    ctx.audit({
      surveyId: existing.id,
      status: input.status,
    });
    return { surveyId: existing.id, status: input.status };
  },
});

export const pulseSurveyResults = defineQuery({
  name: 'hr.pulse.survey.results',
  input: zHrPulseSurveyResultsAsk,
  access: STAFF_ROLES,
  sensitive: true,
  target: surveyTarget,
  handler: async (ctx, input): Promise<HrPulseAggregateView> => {
    userOf(ctx.actor);
    return readPulseAggregateFromSql(ctx, input.surveyId);
  },
});

type SelfPulseSqlRow = {
  id: string;
  legal_entity_id: string;
  title: string;
  quarter: string | null;
  question_prompt: string | null;
  department_id: string | null;
  department_name: string | null;
  status: 'open' | 'closed';
  opens_on: Date | string | null;
  closes_on: Date | string;
  closed_at: Date | string | null;
  has_submitted: boolean;
  submitted_at: Date | string | null;
  response_count: number;
  privacy_locked: boolean;
};

export const selfPulseList = defineQuery({
  name: 'hr.self.pulse.list',
  input: zHrPulseSurveyListAsk.pick({}),
  access: STAFF_ROLES,
  sensitive: true,
  handler: async (ctx): Promise<HrSelfPulseSurveyView[]> => {
    userOf(ctx.actor);
    const { rows } = await sql<SelfPulseSqlRow>`
      SELECT
        id,
        legal_entity_id,
        title,
        quarter,
        question_prompt,
        department_id,
        department_name,
        status,
        opens_on,
        closes_on,
        closed_at,
        has_submitted,
        submitted_at,
        response_count,
        privacy_locked
      FROM ludy_hr.self_pulse_surveys(${ctx.orgId}::uuid)
    `.execute(ctx.trx);

    return rows.map((r) => ({
      id: r.id,
      legalEntityId: r.legal_entity_id,
      title: r.title,
      quarter: r.quarter,
      questionPrompt: r.question_prompt,
      departmentId: r.department_id,
      departmentName: r.department_name,
      status: r.status,
      opensOn: r.opens_on === null ? null : iso(r.opens_on),
      closesOn: iso(r.closes_on),
      closedAt: isoTimestamp(r.closed_at),
      hasSubmitted: r.has_submitted,
      submittedAt: isoTimestamp(r.submitted_at),
      responseCount: r.response_count,
      minThreshold: HR_PULSE_MIN_RESPONSES,
      privacyLocked: r.privacy_locked,
    }));
  },
});

export const selfPulseSubmit = defineCommand({
  name: 'hr.self.pulse.submit',
  input: zHrSelfPulseSubmit,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  target: surveyTarget,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'pulse_survey_secret', ['id', 'survey_id', 'hmac_key']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'pulse_participation', ['id', 'survey_id', 'participant_hmac']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'pulse_response', ['id', 'survey_id', 'score', 'comment']),
  ],
  handler: async (ctx, input): Promise<HrSelfPulseSubmitResult> => {
    const callerUserId = userOf(ctx.actor);
    const selfEmp = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);
    if (!selfEmp) throw selfNotLinked();
    requireActive(selfEmp);

    await lockEmployeeErasure(ctx.trx, ctx.orgId, selfEmp.id);

    const cleanComment = input.comment ? sanitizeNoEmDash(input.comment) : null;
    let submittedRow: { response_count: number; privacy_locked: boolean } | undefined;

    try {
      const { rows } = await sql<{ response_count: number; privacy_locked: boolean }>`
        SELECT response_count, privacy_locked
          FROM ludy_hr.submit_pulse_response(
            ${ctx.orgId}::uuid,
            ${input.surveyId}::uuid,
            ${input.score}::smallint,
            ${cleanComment}::text
          )
      `.execute(ctx.trx);
      submittedRow = rows[0];
    } catch (error) {
      const pg = error as { code?: string; message?: string };
      const msg = pg.message ?? '';
      if (pg.code === '23505' || msg.includes('HR_PULSE_ALREADY_SUBMITTED')) {
        throw new DomainError(
          'HR_PULSE_ALREADY_SUBMITTED',
          409,
          'Bạn đã gửi phản hồi cho đợt khảo sát eNPS này rồi',
        );
      }
      if (pg.code === 'P0002' || msg.includes('HR_PULSE_SURVEY_NOT_FOUND')) {
        throw new DomainError('HR_PULSE_SURVEY_NOT_FOUND', 404, 'Không tìm thấy đợt khảo sát eNPS này');
      }
      if (msg.includes('HR_PULSE_SURVEY_NOT_STARTED')) {
        throw new DomainError(
          'HR_PULSE_SURVEY_NOT_STARTED',
          409,
          'Đợt khảo sát eNPS này chưa đến ngày mở nhận phản hồi',
        );
      }
      if (msg.includes('HR_PULSE_SURVEY_EXPIRED')) {
        throw new DomainError(
          'HR_PULSE_SURVEY_EXPIRED',
          409,
          'Đợt khảo sát eNPS này đã quá hạn nhận phản hồi',
        );
      }
      if (
        pg.code === '42501' ||
        msg.includes('HR_PULSE_SURVEY_NOT_OPEN') ||
        msg.includes('HR_PULSE_SURVEY_WRONG_DEPARTMENT')
      ) {
        throw new DomainError(
          'HR_PULSE_SURVEY_CLOSED_OR_OUT_OF_SCOPE',
          409,
          'Đợt khảo sát eNPS này đã đóng hoặc không thuộc phạm vi phòng ban của bạn',
        );
      }
      throw error;
    }

    // Record ONLY surveyId in audit_event (never score, comment, or response ID) to preserve strict respondent anonymity.
    ctx.audit({
      surveyId: input.surveyId,
    });

    return {
      surveyId: input.surveyId,
      submitted: true,
      responseCount: submittedRow?.response_count ?? 1,
      privacyLocked: submittedRow?.privacy_locked ?? true,
    };
  },
});

export const pulseThemeAiSource = defineQuery({
  name: 'hr.pulse.survey.ai_source',
  input: zHrPulseSurveyResultsAsk,
  access: MANAGERS,
  sensitive: true,
  target: surveyTarget,
  handler: async (ctx, input): Promise<HrPulseThemeAiSource> => {
    userOf(ctx.actor);
    const survey = await ctx.trx
      .selectFrom('ludy_hr.pulse_survey as s')
      .leftJoin('ludy_hr.department as d', (join) => join.onRef('d.org_id', '=', 's.org_id').onRef('d.id', '=', 's.department_id'))
      .select(['s.id', 's.legal_entity_id', 's.title', 's.quarter', 'd.name as department_name'])
      .where('s.org_id', '=', ctx.orgId)
      .where('s.id', '=', input.surveyId)
      .executeTakeFirst();
    if (!survey) {
      throw new DomainError('HR_PULSE_SURVEY_NOT_FOUND', 404, 'Không tìm thấy đợt khảo sát eNPS này');
    }

    const [aggregate, { aiStopped, aiBudgetSpent }, empNames] = await Promise.all([
      readPulseAggregateFromSql(ctx, survey.id),
      checkAiAvailability(ctx),
      ctx.trx
        .selectFrom('ludy_hr.payroll_employee')
        .select('display_name')
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', survey.legal_entity_id)
        .where('erased_at', 'is', null)
        .limit(500)
        .execute(),
    ]);

    return {
      surveyId: survey.id,
      surveyTitle: survey.title,
      quarter: survey.quarter,
      departmentName: survey.department_name ?? null,
      aggregate,
      forbiddenNames: empNames.map((e) => e.display_name),
      aiStopped,
      aiBudgetSpent,
    };
  },
});

export const pulseThemeAudit = defineCommand({
  name: 'hr.pulse.survey.theme_audit',
  input: zHrPulseThemeAudit,
  risk: 'R0',
  sideEffect: 'none',
  access: MANAGERS,
  target: surveyTarget,
  writes: [],
  handler: async (ctx, input): Promise<{ recorded: true }> => {
    userOf(ctx.actor);
    const exists = await ctx.trx
      .selectFrom('ludy_hr.pulse_survey')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.surveyId)
      .executeTakeFirst();
    if (!exists) {
      throw new DomainError('HR_PULSE_SURVEY_NOT_FOUND', 404, 'Không tìm thấy đợt khảo sát eNPS này');
    }
    ctx.audit({
      surveyId: input.surveyId,
      aiStatus: input.aiStatus,
      responseCount: input.responseCount,
    });
    return { recorded: true };
  },
});

export const stage8dAiStatus = defineQuery({
  name: 'hr.stage8d.ai_status',
  input: zHrPulseSurveyListAsk.pick({}),
  access: STAFF_ROLES,
  handler: async (ctx): Promise<{ aiStopped: boolean }> => {
    userOf(ctx.actor);
    const { aiStopped } = await checkAiAvailability(ctx);
    return { aiStopped };
  },
});

// oxlint-disable-next-line typescript/no-explicit-any -- matches Runtime.register() / hrCommands signature and avoids union explosion in .d.ts emit.
export const hrStage8dCommands: CommandDef<any, any>[] = [
  offboardingBootstrap,
  offboardingTaskAdd,
  offboardingTaskUpdate,
  offboardingRevokeAccess,
  offboardingCompleteTermination,
  offboardingClearanceRemind,
  offboardingSyncFinalSettlement,
  oneOnOneCreate,
  oneOnOneUpdate,
  oneOnOneDraftAudit,
  pulseSurveyCreate,
  pulseSurveySetStatus,
  pulseThemeAudit,
  selfPulseSubmit,
];

// oxlint-disable-next-line typescript/no-explicit-any -- matches Runtime.register() / hrQueries signature and avoids union explosion in .d.ts emit.
export const hrStage8dQueries: QueryDef<any, any>[] = [
  offboardingChecklist,
  offboardingPdf,
  oneOnOneList,
  oneOnOneAiSource,
  pulseSurveyList,
  pulseSurveyResults,
  pulseThemeAiSource,
  selfPulseList,
  stage8dAiStatus,
];
