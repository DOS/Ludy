// SPDX-License-Identifier: AGPL-3.0-only
// Stage 40 S40-2 (#11626, docs/plan/payroll.md section 42):
// Audited HR data, AI gate status, and zero-PII audit endpoints for Ly's Global Mode
// payroll operational checks (`llmCost: 0`) and metered brief (`hr.global_payroll_brief`).
//
// Strict privacy & safety guarantees:
// - Strictly owner/admin-only (`MANAGERS`) with `assertLegalEntityAllowed`.
// - Presence-only check on `bank_account_sealed IS NOT NULL` (zero `ctx.openMany` unsealing).
// - Strictly pseudonymized `E1..En` employee aliases in `source`; zero raw names, UUIDs,
//   emails, or bank account numbers ever leave `source`.
// - Zero raw money figures or PII in `hr.globalPayroll.brief.audit`.
import { sql } from 'kysely';
import {
  HR_ERASED_NAME,
  zHrGlobalPayrollAiStatusInput,
  zHrGlobalPayrollBriefAsk,
  zHrGlobalPayrollBriefAuditInput,
  type HrGlobalPayrollAiStatusResult,
  type HrGlobalPayrollBriefAsk,
  type HrGlobalPayrollBriefAuditInput,
  type LocalizationPack,
} from '@ludy/kernel-contract';
import {
  DomainError,
  defineCommand,
  defineQuery,
  type CommandDef,
  type QueryContext,
  type QueryDef,
} from '@ludy/kernel-runtime';
import {
  formatPayrollAmount,
  money,
  payrollCurrencyMinorUnits,
} from '@ludy/l10n-vn';
import {
  MANAGERS,
  assertLegalEntityAllowed,
  userOf,
} from './employees.ts';

const ZERO = money('0');
const PERCENT_SCALE = money('100');
const VARIANCE_OUTLIER_THRESHOLD_PCT = money('25');

const GLOBAL_BRIEF_SCHEMA_KEYWORDS = new Set([
  'draft',
  'approved',
  'paid',
  'closed',
  'global',
  'info',
  'warn',
  'payroll',
  'currency',
  'status',
  'usd',
  'eur',
  'gbp',
  'jpy',
  'sgd',
  'aud',
  'cad',
]);

function isSafeForbiddenTerm(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed.length < 2 || trimmed === HR_ERASED_NAME) return false;
  if (/^E\d{1,4}$/iu.test(trimmed) || /^\d+$/u.test(trimmed)) return false;
  if (GLOBAL_BRIEF_SCHEMA_KEYWORDS.has(trimmed.toLowerCase())) return false;
  return true;
}

export interface HrGlobalPayrollBriefEmployeeRow {
  alias: string;
  currentGross: string;
  currentNet: string;
  priorNet: string | null;
  netVariancePct: string | null;
  isVarianceOutlier: boolean;
  missingPayoutDetails: boolean;
  vnStatutoryLeak: boolean;
}

export interface HrGlobalPayrollBriefSourcePayload {
  month: string;
  priorMonth: string | null;
  currency: string;
  runStatus: 'draft' | 'approved' | 'paid' | 'closed';
  employeeCount: number;
  payableCount: number;
  totalGross: string;
  totalWithholding: string;
  totalNet: string;
  missingPayoutAliases: string[];
  varianceOutlierAliases: string[];
  vnStatutoryLeakAliases: string[];
  employees: HrGlobalPayrollBriefEmployeeRow[];
}

export interface HrGlobalPayrollBriefSourceData {
  runId: string;
  legalEntityId: string;
  month: string;
  currency: string;
  localizationPack: LocalizationPack;
  lang: 'vi' | 'en';
  source: HrGlobalPayrollBriefSourcePayload;
  forbiddenTerms: string[];
  aiStopped: boolean;
  aiBudgetSpent: boolean;
}

function hasVnStatutoryLeak(line: {
  employee_insurance: string | null;
  employer_insurance: string | null;
  union_fee: string | null;
  breakdown: unknown;
  rules_used: unknown;
}): boolean {
  if (line.employee_insurance !== null && !money(line.employee_insurance).isZero()) return true;
  if (line.employer_insurance !== null && !money(line.employer_insurance).isZero()) return true;
  if (line.union_fee !== null && !money(line.union_fee).isZero()) return true;
  if (Array.isArray(line.rules_used) && line.rules_used.length > 0) return true;
  const funds = (line.breakdown as { insurance?: { funds?: unknown } } | null)?.insurance?.funds;
  if (Array.isArray(funds) && funds.length > 0) return true;
  return false;
}

async function readHrGlobalPayrollAiGates(ctx: QueryContext): Promise<HrGlobalPayrollAiStatusResult> {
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

export const globalPayrollBriefRead = defineQuery({
  name: 'hr.globalPayroll.brief.read',
  input: zHrGlobalPayrollBriefAsk,
  access: MANAGERS,
  sensitive: true,
  target: (input: HrGlobalPayrollBriefAsk) => ({ type: 'hr.payroll_run', id: input.runId }),
  auditDetail: () => ({ kind: 'global_payroll_brief' }),
  handler: async (ctx, input): Promise<HrGlobalPayrollBriefSourceData> => {
    userOf(ctx.actor);
    const run = await ctx.trx
      .selectFrom('ludy_hr.payroll_run')
      .select(['id', 'legal_entity_id', 'month', 'status', 'currency', 'localization_pack'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.runId)
      .executeTakeFirst();
    if (!run) {
      throw new DomainError('HR_RUN_NOT_FOUND', 404, 'Không tìm thấy bảng lương này');
    }
    await assertLegalEntityAllowed(ctx, run.legal_entity_id);
    if (run.localization_pack !== 'global') {
      throw new DomainError(
        'HR_GLOBAL_PAYROLL_ONLY',
        422,
        'Bản kiểm tra và tóm tắt bảng lương quốc tế chỉ áp dụng cho kỳ lương chế độ toàn cầu',
      );
    }

    const [lines, entityRow, priorRun, gates] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_hr.payroll_line')
        .select([
          'employee_id',
          'kind',
          'status',
          'gross',
          'employee_insurance',
          'employer_insurance',
          'union_fee',
          'pit',
          'net',
          'breakdown',
          'rules_used',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('run_id', '=', run.id)
        .execute(),
      ctx.trx
        .selectFrom('ludy_kernel.legal_entity')
        .select(['name'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', run.legal_entity_id)
        .executeTakeFirst(),
      ctx.trx
        .selectFrom('ludy_hr.payroll_run')
        .select(['id', 'month'])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', run.legal_entity_id)
        .where('localization_pack', '=', 'global')
        .where('currency', '=', run.currency)
        .where('status', 'in', ['approved', 'paid', 'closed'])
        .where('month', '<', run.month)
        .orderBy('month', 'desc')
        .orderBy('id', 'desc')
        .limit(1)
        .executeTakeFirst(),
      readHrGlobalPayrollAiGates(ctx),
    ]);

    const employeeIds = [...new Set(lines.map((l) => l.employee_id))].sort();
    const [employees, priorLines] = await Promise.all([
      employeeIds.length > 0
        ? ctx.trx
            .selectFrom('ludy_hr.payroll_employee')
            .select(['id', 'display_name', 'erased_at', 'bank_account_sealed'])
            .where('org_id', '=', ctx.orgId)
            .where('id', 'in', employeeIds)
            .execute()
        : Promise.resolve([]),
      priorRun && employeeIds.length > 0
        ? ctx.trx
            .selectFrom('ludy_hr.payroll_line')
            .select(['employee_id', 'status', 'net'])
            .where('org_id', '=', ctx.orgId)
            .where('run_id', '=', priorRun.id)
            .where('employee_id', 'in', employeeIds)
            .execute()
        : Promise.resolve([]),
    ]);

    const empById = new Map(employees.map((e) => [e.id, e]));
    const priorNetByEmp = new Map<string, ReturnType<typeof money>>();
    for (const pl of priorLines) {
      if (pl.status !== 'calculated' || pl.net === null) continue;
      priorNetByEmp.set(pl.employee_id, (priorNetByEmp.get(pl.employee_id) ?? ZERO).plus(money(pl.net)));
    }

    const minorUnits = payrollCurrencyMinorUnits(run.currency);
    const fmt = (val: ReturnType<typeof money>) => formatPayrollAmount(val, minorUnits);

    let totalGross = ZERO;
    let totalWithholding = ZERO;
    let totalNet = ZERO;
    let payableCount = 0;

    const missingPayoutAliases: string[] = [];
    const varianceOutlierAliases: string[] = [];
    const vnStatutoryLeakAliases: string[] = [];
    const employeeRows: HrGlobalPayrollBriefEmployeeRow[] = [];

    const forbiddenSet = new Set<string>();
    if (entityRow?.name && isSafeForbiddenTerm(entityRow.name)) {
      forbiddenSet.add(entityRow.name.trim());
    }

    employeeIds.forEach((empId, idx) => {
      const alias = `E${idx + 1}`;
      const emp = empById.get(empId);
      if (emp && emp.erased_at === null && isSafeForbiddenTerm(emp.display_name)) {
        forbiddenSet.add(emp.display_name.trim());
      }

      const empLines = lines.filter((l) => l.employee_id === empId);
      let gross = ZERO;
      let pit = ZERO;
      let net = ZERO;
      let leak = false;
      for (const l of empLines) {
        if (hasVnStatutoryLeak(l)) leak = true;
        if (l.status !== 'calculated') continue;
        if (l.gross !== null) gross = gross.plus(money(l.gross));
        if (l.pit !== null) pit = pit.plus(money(l.pit));
        if (l.net !== null) net = net.plus(money(l.net));
      }

      totalGross = totalGross.plus(gross);
      totalWithholding = totalWithholding.plus(pit);
      totalNet = totalNet.plus(net);

      const isPayable = net.greaterThan(ZERO);
      if (isPayable) payableCount += 1;

      const missingPayoutDetails =
        isPayable && (!emp || emp.erased_at !== null || emp.bank_account_sealed === null);
      if (missingPayoutDetails) missingPayoutAliases.push(alias);

      if (leak) vnStatutoryLeakAliases.push(alias);

      const priorNetDec = priorNetByEmp.get(empId) ?? null;
      let netVariancePct: string | null = null;
      let isVarianceOutlier = false;
      if (priorNetDec !== null && priorNetDec.greaterThan(ZERO)) {
        const deltaPct = net.minus(priorNetDec).times(PERCENT_SCALE).div(priorNetDec);
        netVariancePct = deltaPct.toDecimalPlaces(2).toFixed(2);
        if (deltaPct.abs().greaterThanOrEqualTo(VARIANCE_OUTLIER_THRESHOLD_PCT)) {
          isVarianceOutlier = true;
          varianceOutlierAliases.push(alias);
        }
      }

      employeeRows.push({
        alias,
        currentGross: fmt(gross),
        currentNet: fmt(net),
        priorNet: priorNetDec !== null ? fmt(priorNetDec) : null,
        netVariancePct,
        isVarianceOutlier,
        missingPayoutDetails,
        vnStatutoryLeak: leak,
      });
    });

    return {
      runId: run.id,
      legalEntityId: run.legal_entity_id,
      month: run.month,
      currency: run.currency,
      localizationPack: run.localization_pack,
      lang: input.lang ?? 'en',
      source: {
        month: run.month,
        priorMonth: priorRun?.month ?? null,
        currency: run.currency,
        runStatus: run.status,
        employeeCount: employeeIds.length,
        payableCount,
        totalGross: fmt(totalGross),
        totalWithholding: fmt(totalWithholding),
        totalNet: fmt(totalNet),
        missingPayoutAliases,
        varianceOutlierAliases,
        vnStatutoryLeakAliases,
        employees: employeeRows.slice(0, 60),
      },
      forbiddenTerms: [...forbiddenSet].slice(0, 300),
      aiStopped: gates.aiStopped,
      aiBudgetSpent: gates.aiBudgetSpent,
    };
  },
});

export const globalPayrollAiStatus = defineQuery({
  name: 'hr.globalPayroll.ai_status',
  input: zHrGlobalPayrollAiStatusInput,
  access: MANAGERS,
  handler: async (ctx): Promise<HrGlobalPayrollAiStatusResult> => {
    userOf(ctx.actor);
    return readHrGlobalPayrollAiGates(ctx);
  },
});

export const globalPayrollBriefAudit = defineCommand({
  name: 'hr.globalPayroll.brief.audit',
  input: zHrGlobalPayrollBriefAuditInput,
  risk: 'R0',
  sideEffect: 'none',
  access: MANAGERS,
  writes: [],
  handler: async (ctx, input: HrGlobalPayrollBriefAuditInput): Promise<{ ok: true }> => {
    userOf(ctx.actor);
    // Zero raw monetary amounts or employee PII in WORM audit_event.
    ctx.audit({
      runId: input.runId,
      month: input.month,
      currency: input.currency,
      lang: input.lang,
      aiOk: input.aiOk,
      aiOutcome: input.aiOutcome,
      checkCount: input.checkCount,
      flaggedCheckCount: input.flaggedCheckCount,
    });
    return { ok: true };
  },
});

// oxlint-disable-next-line typescript/no-explicit-any -- matches Runtime.register() command collection shape.
export const hrGlobalPayrollBriefCommands: CommandDef<any, any>[] = [globalPayrollBriefAudit];
// oxlint-disable-next-line typescript/no-explicit-any -- matches Runtime.register() query collection shape.
export const hrGlobalPayrollBriefQueries: QueryDef<any, any>[] = [
  globalPayrollBriefRead,
  globalPayrollAiStatus,
];
