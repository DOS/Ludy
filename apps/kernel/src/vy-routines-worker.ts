// SPDX-License-Identifier: AGPL-3.0-only
// Vy Routines & Multi-Agent Orchestration sweep worker (#13418, #13533, Refs #13366; docs/plan/vy-routines.md).
// Runs every minute on QUEUES.vyRoutineSweep with bounded cross-org concurrency, round-robin per-org fairness,
// and a hard wall-clock budget well below VY_ROUTINE_SWEEP_EXPIRE_SECONDS so slow orgs never block other orgs
// and a sweep pass never outlives pg-boss job expiration:
//   1. Discovers reclaimable runs (orphaned leases, queued manual runs, timed-out Mode B runs) and due routines.
//   2. Schedules per-org FIFO queues (reclaim items ahead of due items per org) round-robin across orgs with
//      bounded global and per-org concurrency, stopping claims once the sweep time budget elapses.
//   3. Mode B (eligible org-wide owner/admin routines with active gm company wake grant): enqueues zero-PII vy.routine_due wake.
//   4. Mode A (standalone open-core, legal-entity-scoped, member-owned, or Mode B fallback): executes owner-RLS deterministic
//      reads via memberVyRuntime (enter_member_vy_context), optionally synthesizes a grounded Vietnamese digest through
//      VyRoutineWriter + memberVyRunMeter (with 100% deterministic AI-off / budget-exhausted fallback), records bounded
//      activity steps, optionally creates a review task via kernel.task.create_from_routine_run, and finishes cleanly.
import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  buildDeterministicRoutineSummary,
  withAiScope,
  type VyRoutineSynthesisStepFact,
  type VyRoutineWriter,
} from '@ludy/agent';
import type { Db } from '@ludy/db';
import {
  MEMBER_VY_RUN_ERROR_CODES,
  type BillingSnapshotPort,
  type MemberVyRunErrorCode,
  type VyRoutineDeferBusyResult,
  type VyRoutineDomainReadResult,
  type VyRoutineRunRuntimeContext,
} from '@ludy/kernel';
import {
  VY_ROUTINE_WAKE_TYPE,
  type VyRoutineDomainReadKey,
  type VyRoutinePlanStep,
  type VyRoutineRunView,
  type VyRoutineView,
} from '@ludy/kernel-contract';
import { DomainError, memberVyRuntime, type Runtime, type SystemActor } from '@ludy/kernel-runtime';
import { memberVyRunMeter, type AiPrice } from './ai-meter.ts';
import { wakeEvent } from './mcp-wake-body.ts';
import type { WakeJob } from './mcp-wake.ts';

export const VY_ROUTINE_SWEEP_CRON = '* * * * *';
export const VY_ROUTINE_SWEEP_EXPIRE_SECONDS = 180;
export const VY_ROUTINE_SWEEP_DEFAULT_CONCURRENCY = 4;
export const VY_ROUTINE_SWEEP_DEFAULT_PER_ORG_CONCURRENCY = 1;
// Stop claiming new runs well before pg-boss's 180 s expiry so already in-flight AI calls
// (20 s timeout) and command writes settle cleanly without job expiration or overlapping retries.
export const VY_ROUTINE_SWEEP_DEFAULT_TIME_BUDGET_MS = 90_000;

const DUE_PER_PASS = 100;
const RECLAIM_PER_PASS = 50;
const ACTOR: SystemActor = { type: 'system', component: 'vy.routines.worker' };
const WAKE_NAMESPACE = '6c42f8b0-0b9f-4e65-9e0d-f0a48f7b8e11';

const COWORKER_LABEL: Readonly<Record<string, string>> = {
  gm: 'Vy',
  finance: 'Ly',
  sales: 'Dy',
  marketing: 'Uy',
  analytics: 'My',
  system: 'Hệ thống',
};

const DEFAULT_PLAN_STEPS: readonly VyRoutinePlanStep[] = [
  {
    stepKey: 'vy_today',
    coworkerKey: 'gm',
    domainRead: 'today_summary',
    actionKind: 'none',
  },
];

export interface VyRoutineSweepDeps {
  runtime: Runtime;
  workerDb: Db;
  writer?: VyRoutineWriter | null | undefined;
  price?: AiPrice | undefined;
  billingSnapshot?: BillingSnapshotPort | undefined;
  wakeEnabled?: boolean | undefined;
  sendWake?: ((job: WakeJob) => Promise<unknown>) | undefined;
  now?: (() => Date) | undefined;
  dueLimit?: number | undefined;
  reclaimLimit?: number | undefined;
  concurrency?: number | undefined;
  perOrgConcurrency?: number | undefined;
  timeBudgetMs?: number | undefined;
}

export interface VyRoutineSweepResult {
  dueFound: number;
  reclaimFound: number;
  claimed: number;
  executedModeA: number;
  dispatchedModeB: number;
  fallbackFromMcp: number;
  halted: number;
  skipped: number;
  failures: number;
  deferredByBudget: number;
  budgetExhausted: boolean;
}

interface DueRoutineRow {
  org_id: string;
  routine_id: string;
}

interface ReclaimableRunRow {
  org_id: string;
  run_id: string;
  routine_id: string;
  execution_owner: 'worker' | 'external_mcp';
}

type ClaimTickResult =
  | {
      claimed: true;
      routine: VyRoutineView;
      routineRun: VyRoutineRunView;
      runtimeContext: VyRoutineRunRuntimeContext;
    }
  | { claimed: false; reason: string; haltReason?: string };

type ReclaimStaleResult =
  | { action: 'skip'; reason: string }
  | { action: 'failed_max_attempts'; routine: VyRoutineView; routineRun: VyRoutineRunView }
  | { action: 'halted'; routine: VyRoutineView; routineRun: VyRoutineRunView }
  | {
      action: 'execute_worker';
      fallbackFromMcp: boolean;
      routine: VyRoutineView;
      routineRun: VyRoutineRunView;
      runtimeContext: VyRoutineRunRuntimeContext;
    };

function wakeDeliveryId(runId: string, grantId: string): string {
  const hash = createHash('sha1')
    .update(Buffer.from(WAKE_NAMESPACE.replace(/-/g, ''), 'hex'))
    .update(`vy-routine:${runId}:${grantId}`)
    .digest();
  hash[6] = (hash[6]! & 0x0f) | 0x50;
  hash[8] = (hash[8]! & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function formatScheduledOn(iso: string, timeZone: string): string {
  const date = new Date(iso);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '01';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

function moduleForStep(step: VyRoutinePlanStep): string | null {
  if (step.domainRead === 'hr_operations_pulse') {
    return 'hr';
  }
  if (
    step.coworkerKey === 'finance' ||
    step.domainRead === 'finance_overview' ||
    step.domainRead === 'finance_receivables' ||
    step.domainRead === 'finance_cash_risk' ||
    step.domainRead === 'finance_month_close_status' ||
    step.domainRead === 'finance_tax_calendar_readiness'
  ) {
    return 'finance';
  }
  if (step.coworkerKey === 'sales' || step.domainRead === 'crm_sales_week') {
    return 'crm';
  }
  if (step.domainRead === 'ads_summary') {
    return 'ads';
  }
  if (step.coworkerKey === 'marketing' || step.domainRead === 'social_summary') {
    return 'social';
  }
  if (step.domainRead === 'projects_today') {
    return 'projects';
  }
  if (step.domainRead === 'sign_ops_pulse') {
    return 'sign';
  }
  return null;
}

function failureCodeOf(error: unknown): MemberVyRunErrorCode {
  if (error instanceof AiBudgetExhaustedError) return 'AI_BUDGET_EXHAUSTED';
  if (error instanceof AiMeterMissingError) return 'TRANSCRIBE_FAILED';
  let code = 'TRANSCRIBE_FAILED';
  if (error instanceof DomainError) {
    if (error.code === 'BUDGET_EXHAUSTED' || error.code === 'AI_BUDGET_EXHAUSTED') code = 'AI_BUDGET_EXHAUSTED';
    else if (error.code === 'KILL_SWITCH_ON' || error.code === 'KILL_SWITCH' || error.code === 'MODULE_OFF') code = 'AI_STOPPED';
    else if (error.code === 'VY_NOT_ALLOWED') code = 'VY_NOT_ALLOWED';
    else if (error.code === 'VY_RUN_NOT_LIVE') code = 'AGENT_RUN_NOT_LIVE';
    else if (error.code === 'USER_DISABLED') code = 'MEMBER_NOT_ACTIVE';
    else code = error.code;
  }
  return (MEMBER_VY_RUN_ERROR_CODES as readonly string[]).includes(code)
    ? (code as MemberVyRunErrorCode)
    : 'TRANSCRIBE_FAILED';
}

async function runDeterministicDomainRead(
  deps: Pick<VyRoutineSweepDeps, 'runtime'>,
  orgId: string,
  routine: Pick<VyRoutineView, 'ownerUserId' | 'legalEntityId'>,
  vy: ReturnType<typeof memberVyRuntime> | null,
  domainRead: VyRoutineDomainReadKey,
  cache: Map<VyRoutineDomainReadKey, VyRoutineDomainReadResult>,
): Promise<VyRoutineDomainReadResult> {
  const cached = cache.get(domainRead);
  if (cached) return cached;

  let result: VyRoutineDomainReadResult;
  // Route sign_ops_pulse through domain_read_system even in Mode A because restrictive RLS on
  // the eSign envelope_installment and envelope_post_seal_state tables only allows system or non-agent
  // user contexts; domain_read_system still enforces owner eligibility, wholeOrg fail-closed,
  // org_app_on('sign'), and strict confidential exclusions (#13797).
  if (vy && domainRead !== 'sign_ops_pulse') {
    result = await vy.query<VyRoutineDomainReadResult>('kernel.vy.routine.domain_read', {
      domainRead,
      legalEntityId: routine.legalEntityId,
    });
  } else {
    if (!routine.ownerUserId) {
      throw new DomainError('ROUTINE_OWNER_INELIGIBLE', 409, 'Lịch chạy chưa có người phụ trách hợp lệ');
    }
    result = await deps.runtime.query<VyRoutineDomainReadResult>(
      'kernel.vy.routine.domain_read_system',
      {
        ownerUserId: routine.ownerUserId,
        domainRead,
        legalEntityId: routine.legalEntityId,
      },
      { actor: ACTOR, orgId },
    );
  }
  cache.set(domainRead, result);
  return result;
}

async function recordStep(
  runtime: Runtime,
  orgId: string,
  input: Record<string, unknown>,
): Promise<{ stepId: string; stepOrder: number }> {
  return runtime.execute<{ stepId: string; stepOrder: number }>('kernel.vy.routine.record_step', input, {
    actor: ACTOR,
    orgId,
  });
}

/**
 * Executes one claimed Mode A Vy Routine run end-to-end under owner RLS via memberVyRuntime,
 * falling back cleanly to deterministic summaries when AI is off, unconfigured, or over budget.
 */
export async function executeVyRoutineRunModeA(
  deps: Pick<VyRoutineSweepDeps, 'runtime' | 'writer' | 'price' | 'billingSnapshot'>,
  orgId: string,
  routine: VyRoutineView,
  run: VyRoutineRunView,
  runtimeContext: VyRoutineRunRuntimeContext,
): Promise<{ status: 'completed' | 'partial' | 'halted' | 'failed' | 'deferred'; errorCode: string | null }> {
  if (!routine.ownerUserId) {
    await deps.runtime.execute(
      'kernel.vy.routine.halt_system',
      { routineId: routine.id, status: 'halted_permission', haltReason: 'owner_removed', runId: run.id },
      { actor: ACTOR, orgId },
    );
    return { status: 'halted', errorCode: 'OWNER_REMOVED' };
  }

  const scheduledOn = formatScheduledOn(run.scheduledFor, routine.timezone);
  const stepsPlan = routine.coworkerPlan.length > 0 ? routine.coworkerPlan : DEFAULT_PLAN_STEPS;
  const hiredSet = new Set(runtimeContext.hiredCoworkers);
  const killedModulesSet = new Set(runtimeContext.killedModules);

  // Start a system-started member-Vy run to obtain sealed enter_member_vy_context RLS.
  let started: { agentId: string; runId: string; resultId: string; expiresAt: string } | null = null;
  let aiBlockedByGate = runtimeContext.globalAiKilled || !deps.writer;
  let startBypassReason: string | null = null;

  const deterministicCounts: Record<string, number | string | boolean | null> = {};
  const stepFacts: VyRoutineSynthesisStepFact[] = [];
  let totalReads = 0;
  let succeededReadSteps = 0;
  let failedReadSteps = 0;
  let privateRead = stepsPlan.some((step) => step.domainRead === 'hr_operations_pulse');
  let completedReviewTaskStep = false;
  let memberVyFatalCode: MemberVyRunErrorCode | null = null;
  let storedResultFailed = false;
  let haltedByPolicy: { errorCode: string; summary: string } | null = null;
  let vy: ReturnType<typeof memberVyRuntime> | null = null;

  try {
    try {
      started = await deps.runtime.execute<{ agentId: string; runId: string; resultId: string; expiresAt: string }>(
        'kernel.member_vy.run.start_daily',
        { userId: routine.ownerUserId, feature: 'vy.routine_run', subjectId: run.id },
        { actor: ACTOR, orgId },
      );
      vy = memberVyRuntime(deps.runtime, orgId, { agentId: started.agentId, runId: started.runId });
    } catch (error: unknown) {
      if (error instanceof DomainError) {
        if (error.code === 'VY_RUN_BUSY') {
          // Immediately release the running concurrency slot and requeue with a short backoff
          // (or fail closed once the bounded busy attempt limit is reached).
          if (run.leaseExpiresAt !== null) {
            try {
              const deferred = await deps.runtime.execute<VyRoutineDeferBusyResult>(
                'kernel.vy.routine.defer_busy',
                {
                  runId: run.id,
                  expectedAttemptCount: run.attemptCount,
                  expectedLeaseExpiresAt: run.leaseExpiresAt,
                },
                { actor: ACTOR, orgId },
              );
              if (deferred.action === 'failed') {
                return { status: 'failed', errorCode: 'VY_RUN_BUSY' };
              }
            } catch (deferError: unknown) {
              console.warn(
                `[vy-routines] defer_busy org ${orgId.slice(0, 8)} run ${run.id.slice(0, 8)}`,
                failureCodeOf(deferError),
              );
            }
          }
          return { status: 'deferred', errorCode: 'VY_RUN_BUSY' };
        }
        if (error.code === 'VY_NOT_ALLOWED' || error.code === 'MEMBER_NOT_ACTIVE' || error.code === 'USER_DISABLED') {
          const haltReason = error.code === 'VY_NOT_ALLOWED' ? 'owner_lost_vy_use' : 'owner_removed';
          await deps.runtime.execute(
            'kernel.vy.routine.halt_system',
            { routineId: routine.id, status: 'halted_permission', haltReason, runId: run.id },
            { actor: ACTOR, orgId },
          );
          return { status: 'halted', errorCode: error.code };
        }
        if (error.code === 'AI_BUDGET_EXHAUSTED' || error.code === 'AI_STOPPED' || error.code === 'MODULE_OFF') {
          // Per Unified Kill-Switch Matrix & AGENTS.md: AI-off / budget-exhausted runs still perform real
          // owner-scoped deterministic reads and complete deterministically without model calls.
          aiBlockedByGate = true;
          startBypassReason = error.code;
        } else {
          throw error;
        }
      } else {
        throw error;
      }
    }

    await recordStep(deps.runtime, orgId, {
      runId: run.id,
      kind: 'started',
      status: 'done',
      coworkerKey: 'gm',
      actorType: 'system',
      summary: `Vy bắt đầu lịch chạy "${routine.name.slice(0, 120)}"`,
      detail: { starter_kind: routine.starterKind ?? 'custom' },
    });

    if (!vy) {
      const reasonCode = startBypassReason ?? 'AI_OFF';
      await recordStep(deps.runtime, orgId, {
        runId: run.id,
        kind: 'checkpoint',
        status: 'done',
        coworkerKey: 'gm',
        actorType: 'system',
        summary: 'AI đang tạm dừng hoặc đã hết ngân sách; chuyển sang chế độ đọc số liệu tự động không dùng AI',
        detail: { reason: reasonCode.toLowerCase() },
      });
      deterministicCounts.ai_off_fallback = true;
    }

    const readCache = new Map<VyRoutineDomainReadKey, VyRoutineDomainReadResult>();
    for (const step of stepsPlan) {
      const mod = moduleForStep(step);
      const coworkerLabel = COWORKER_LABEL[step.coworkerKey] ?? step.coworkerKey;
      const isDelegated = step.coworkerKey !== 'gm';

      // 1. Check disabled app (apps_off).
      if (mod && !(await deps.runtime.appOn(orgId, mod).catch(() => false))) {
        const skipSummary = `Ứng dụng ${mod} đang tắt; bỏ qua bước ${step.stepKey}`;
        await recordStep(deps.runtime, orgId, {
          runId: run.id,
          kind: isDelegated ? 'coworker_handoff' : 'tool_run',
          status: 'done',
          coworkerKey: step.coworkerKey,
          actorType: 'system',
          summary: skipSummary,
          delegatedFromCoworker: isDelegated ? 'gm' : null,
          delegatedToCoworker: isDelegated ? step.coworkerKey : null,
          delegationStatus: 'skipped_unhired',
          recordsReadCount: 0,
          detail: { reason: 'app_disabled', domain_read: step.domainRead },
        });
        stepFacts.push({
          stepKey: step.stepKey,
          coworkerKey: step.coworkerKey,
          domainRead: step.domainRead,
          status: 'skipped_unhired',
          recordsReadCount: 0,
          summary: skipSummary,
        });
        continue;
      }

      // 2. Check module-level kill switch.
      if (mod && killedModulesSet.has(mod)) {
        if (routine.unhiredPolicy === 'pause_routine') {
          const msg = `Công tắc dừng AI của phân hệ ${mod} đang bật; tạm dừng lượt chạy`;
          await recordStep(deps.runtime, orgId, {
            runId: run.id,
            kind: isDelegated ? 'coworker_handoff' : 'tool_run',
            status: 'failed',
            coworkerKey: step.coworkerKey,
            actorType: 'system',
            summary: msg,
            delegatedFromCoworker: isDelegated ? 'gm' : null,
            delegatedToCoworker: isDelegated ? step.coworkerKey : null,
            delegationStatus: 'failed',
            recordsReadCount: 0,
            detail: { reason: 'kill_switch', domain_read: step.domainRead },
          });
          haltedByPolicy = { errorCode: 'MODULE_KILL_SWITCH', summary: msg };
          break;
        }
        // Force deterministic summary when any module kill switch fires so killed-module metrics
        // (such as finance_cash_risk balances) never reach the AI synthesis prompt.
        aiBlockedByGate = true;
        // Deterministic count fallback without coworker AI.
        const readRes = await runDeterministicDomainRead(deps, orgId, routine, vy, step.domainRead, readCache).catch(
          (): VyRoutineDomainReadResult => ({
            recordsReadCount: 0,
            counts: {},
            summary: `Phân hệ ${mod} đang bật công tắc dừng AI; đã ghi nhận trạng thái an toàn`,
            privateRead: false,
          }),
        );
        if (readRes.privateRead) privateRead = true;
        Object.assign(deterministicCounts, readRes.counts);
        totalReads += readRes.recordsReadCount;
        await recordStep(deps.runtime, orgId, {
          runId: run.id,
          kind: isDelegated ? 'coworker_handoff' : 'tool_run',
          status: 'needs_attention',
          coworkerKey: step.coworkerKey,
          actorType: 'system',
          summary: `${coworkerLabel} đang tạm dừng theo công tắc phân hệ ${mod}; ${readRes.summary}`,
          delegatedFromCoworker: isDelegated ? 'gm' : null,
          delegatedToCoworker: isDelegated ? step.coworkerKey : null,
          delegationStatus: 'failed',
          recordsReadCount: readRes.recordsReadCount,
          detail: { reason: 'kill_switch', domain_read: step.domainRead },
        });
        stepFacts.push({
          stepKey: step.stepKey,
          coworkerKey: step.coworkerKey,
          domainRead: step.domainRead,
          status: 'failed',
          recordsReadCount: readRes.recordsReadCount,
          summary: readRes.summary,
        });
        continue;
      }

      // 3. Check add-on coworker entitlement for non-gm steps.
      if (isDelegated && !hiredSet.has(step.coworkerKey)) {
        if (routine.unhiredPolicy === 'pause_routine') {
          const msg = `${coworkerLabel} chưa được kích hoạt; tạm dừng lượt chạy theo cấu hình lịch`;
          await recordStep(deps.runtime, orgId, {
            runId: run.id,
            kind: 'coworker_handoff',
            status: 'needs_attention',
            coworkerKey: step.coworkerKey,
            actorType: 'system',
            summary: msg,
            delegatedFromCoworker: 'gm',
            delegatedToCoworker: step.coworkerKey,
            delegationStatus: 'skipped_unhired',
            recordsReadCount: 0,
            detail: { reason: 'coworker_unhired', domain_read: step.domainRead },
          });
          haltedByPolicy = { errorCode: 'COWORKER_UNHIRED', summary: msg };
          break;
        }
        if (routine.unhiredPolicy === 'skip_step') {
          const msg = `${coworkerLabel} chưa được kích hoạt; đã bỏ qua bước này`;
          await recordStep(deps.runtime, orgId, {
            runId: run.id,
            kind: 'coworker_handoff',
            status: 'done',
            coworkerKey: step.coworkerKey,
            actorType: 'system',
            summary: msg,
            delegatedFromCoworker: 'gm',
            delegatedToCoworker: step.coworkerKey,
            delegationStatus: 'skipped_unhired',
            recordsReadCount: 0,
            detail: { reason: 'coworker_unhired', domain_read: step.domainRead },
          });
          stepFacts.push({
            stepKey: step.stepKey,
            coworkerKey: step.coworkerKey,
            domainRead: step.domainRead,
            status: 'skipped_unhired',
            recordsReadCount: 0,
            summary: msg,
          });
          continue;
        }
        // deterministic_fallback (default): Vy reads deterministic counts under owner RLS / scope.
        try {
          const readRes = await runDeterministicDomainRead(deps, orgId, routine, vy, step.domainRead, readCache);
          if (readRes.privateRead) privateRead = true;
          Object.assign(deterministicCounts, readRes.counts);
          totalReads += readRes.recordsReadCount;
          succeededReadSteps += 1;
          if (step.actionKind === 'review_task') completedReviewTaskStep = true;
          const msg = `${coworkerLabel} chưa được kích hoạt - Vy đã tổng hợp số liệu cơ bản tự động (${readRes.recordsReadCount} mục)`;
          await recordStep(deps.runtime, orgId, {
            runId: run.id,
            kind: 'coworker_handoff',
            status: 'done',
            coworkerKey: step.coworkerKey,
            actorType: 'system',
            summary: msg,
            delegatedFromCoworker: 'gm',
            delegatedToCoworker: step.coworkerKey,
            delegationStatus: 'skipped_unhired',
            recordsReadCount: readRes.recordsReadCount,
            detail: { reason: 'coworker_unhired_fallback', domain_read: step.domainRead },
          });
          stepFacts.push({
            stepKey: step.stepKey,
            coworkerKey: step.coworkerKey,
            domainRead: step.domainRead,
            status: 'skipped_unhired',
            recordsReadCount: readRes.recordsReadCount,
            summary: readRes.summary,
          });
        } catch (stepError: unknown) {
          failedReadSteps += 1;
          const errSummary = `Không đọc được dữ liệu ${step.domainRead}`;
          await recordStep(deps.runtime, orgId, {
            runId: run.id,
            kind: 'coworker_handoff',
            status: 'failed',
            coworkerKey: step.coworkerKey,
            actorType: 'system',
            summary: errSummary,
            delegatedFromCoworker: 'gm',
            delegatedToCoworker: step.coworkerKey,
            delegationStatus: 'failed',
            recordsReadCount: 0,
            detail: { reason: 'coworker_unhired_fallback', domain_read: step.domainRead, error: failureCodeOf(stepError).toLowerCase() },
          });
          stepFacts.push({
            stepKey: step.stepKey,
            coworkerKey: step.coworkerKey,
            domainRead: step.domainRead,
            status: 'failed',
            recordsReadCount: 0,
            summary: errSummary,
          });
        }
        continue;
      }

      // 4. Active coworker or gm hop: create active step, run deterministic read, finalize in place.
      const opened = await recordStep(deps.runtime, orgId, {
        runId: run.id,
        kind: isDelegated ? 'coworker_handoff' : 'tool_run',
        status: 'active',
        coworkerKey: step.coworkerKey,
        actorType: 'system',
        summary: isDelegated
          ? `Vy chuyển bước ${step.stepKey} cho ${coworkerLabel}`
          : `Vy đang tổng hợp dữ liệu (${step.domainRead})`,
        delegatedFromCoworker: isDelegated ? 'gm' : null,
        delegatedToCoworker: isDelegated ? step.coworkerKey : null,
        delegationStatus: isDelegated ? 'running' : null,
        detail: { domain_read: step.domainRead },
      });

      try {
        const readRes = await runDeterministicDomainRead(deps, orgId, routine, vy, step.domainRead, readCache);
        if (readRes.privateRead) privateRead = true;
        Object.assign(deterministicCounts, readRes.counts);
        totalReads += readRes.recordsReadCount;
        succeededReadSteps += 1;
        if (step.actionKind === 'review_task') completedReviewTaskStep = true;
        await recordStep(deps.runtime, orgId, {
          runId: run.id,
          stepId: opened.stepId,
          kind: isDelegated ? 'coworker_handoff' : 'tool_run',
          status: 'done',
          coworkerKey: step.coworkerKey,
          actorType: 'system',
          summary: readRes.summary,
          delegationStatus: isDelegated ? 'completed' : null,
          recordsReadCount: readRes.recordsReadCount,
          detail: { domain_read: step.domainRead, records_read: readRes.recordsReadCount },
        });
        stepFacts.push({
          stepKey: step.stepKey,
          coworkerKey: step.coworkerKey,
          domainRead: step.domainRead,
          status: 'completed',
          recordsReadCount: readRes.recordsReadCount,
          summary: readRes.summary,
        });
      } catch (stepError: unknown) {
        failedReadSteps += 1;
        const errSummary = `Không đọc được dữ liệu ${step.domainRead}`;
        await recordStep(deps.runtime, orgId, {
          runId: run.id,
          stepId: opened.stepId,
          kind: isDelegated ? 'coworker_handoff' : 'tool_run',
          status: 'failed',
          coworkerKey: step.coworkerKey,
          actorType: 'system',
          summary: errSummary,
          delegationStatus: isDelegated ? 'failed' : null,
          recordsReadCount: 0,
          detail: { domain_read: step.domainRead, error: failureCodeOf(stepError).toLowerCase() },
        });
        stepFacts.push({
          stepKey: step.stepKey,
          coworkerKey: step.coworkerKey,
          domainRead: step.domainRead,
          status: 'failed',
          recordsReadCount: 0,
          summary: errSummary,
        });
      }
    }

    if (haltedByPolicy) {
      if (vy && started) {
        await vy.execute('kernel.member_vy.result.store', {
          runId: started.runId,
          outcome: {
            status: 'ready',
            body: JSON.stringify({ v: 1, facts: totalReads, lines: stepFacts.length, dropped: 0 }),
          },
        });
      }
      await deps.runtime.execute(
        'kernel.vy.routine.finish_run',
        {
          runId: run.id,
          status: 'halted',
          executionMode: 'open_core_deterministic',
          privateRead,
          tainted: false,
          summary: haltedByPolicy.summary,
          deterministicCounts,
          aiRunId: started?.runId ?? null,
          aiTokensUsed: 0,
          aiCostMicrousd: '0',
          errorCode: haltedByPolicy.errorCode,
        },
        { actor: ACTOR, orgId },
      );
      return { status: 'halted', errorCode: haltedByPolicy.errorCode };
    }

    const synthesisInput = {
      routineName: routine.name,
      starterKind: routine.starterKind,
      instruction: routine.instruction,
      scheduledOn,
      deterministicCounts,
      steps: stepFacts,
      price: deps.price,
    };

    let finalSummary = buildDeterministicRoutineSummary(synthesisInput);
    let finalTainted = false;
    let finalMode: 'open_core_metered_ai' | 'open_core_deterministic' = 'open_core_deterministic';
    let tokensUsed = 0;
    let costMicrousd = '0';

    if (!aiBlockedByGate && deps.writer && vy && started) {
      try {
        await vy.query('kernel.member_vy.run.check', {});
        const scope = {
          orgId,
          agentId: started.agentId,
          memberRunId: started.runId,
          meter: memberVyRunMeter({
            runtime: deps.runtime,
            vy,
            actor: ACTOR,
            orgId,
            agentId: started.agentId,
            price: deps.price,
            billingSnapshot: deps.billingSnapshot,
          }),
        };
        const synthesized = await withAiScope(scope, () => deps.writer!.synthesize(synthesisInput));
        finalSummary = synthesized.summary;
        finalTainted = synthesized.tainted;
        finalMode = synthesized.mode;
        tokensUsed = synthesized.tokensUsed;
        costMicrousd = synthesized.costMicrousd;
      } catch (aiError: unknown) {
        // AI-off / budget-exhausted / transient model error: never fail the scheduled routine; use deterministic summary.
        finalSummary = buildDeterministicRoutineSummary(synthesisInput);
        finalTainted = false;
        finalMode = 'open_core_deterministic';
        if (aiError instanceof AiBudgetExhaustedError || (aiError instanceof DomainError && aiError.code === 'AI_BUDGET_EXHAUSTED')) {
          deterministicCounts.ai_budget_fallback = true;
        }
      }
    }

    // Store counts-only member_vy result BEFORE creating any shared review task or marking the run completed.
    if (vy && started) {
      const stored = await vy.execute<{ stored: boolean; status: 'ready' | 'failed' }>(
        'kernel.member_vy.result.store',
        {
          runId: started.runId,
          outcome: {
            status: 'ready',
            body: JSON.stringify({ v: 1, facts: totalReads, lines: stepFacts.length, dropped: 0 }),
          },
        },
      );
      if (!stored.stored) {
        memberVyFatalCode = 'AI_STOPPED';
        storedResultFailed = true;
        await deps.runtime.execute(
          'kernel.vy.routine.finish_run',
          {
            runId: run.id,
            status: 'halted',
            executionMode: 'open_core_deterministic',
            privateRead,
            tainted: false,
            summary: 'Lượt chạy bị dừng giữa chừng do quyền sử dụng Vy hoặc công tắc AI thay đổi',
            deterministicCounts,
            aiRunId: started.runId,
            aiTokensUsed: tokensUsed,
            aiCostMicrousd: costMicrousd,
            errorCode: 'AI_STOPPED',
          },
          { actor: ACTOR, orgId },
        );
        return { status: 'halted', errorCode: 'AI_STOPPED' };
      }
    }

    let linkedTaskId: string | null = run.linkedTaskId;
    const hasHrPulseStep = stepsPlan.some((step) => step.domainRead === 'hr_operations_pulse');
    if (completedReviewTaskStep && !privateRead && !hasHrPulseStep && run.triggerKind !== 'manual_test' && !linkedTaskId) {
      const taskRes = await deps.runtime.execute<{ taskId: string; created: boolean }>(
        'kernel.task.create_from_routine_run',
        {
          runId: run.id,
          title: `[Vy] ${routine.name.slice(0, 200)} (${scheduledOn})`,
          description: finalSummary,
        },
        { actor: ACTOR, orgId },
      );
      linkedTaskId = taskRes.taskId;
    }

    const finalStatus: 'completed' | 'partial' | 'failed' =
      failedReadSteps > 0 && succeededReadSteps === 0
        ? 'failed'
        : failedReadSteps > 0
          ? 'partial'
          : 'completed';
    const finalErrorCode =
      finalStatus === 'failed'
        ? 'DOMAIN_READ_FAILED'
        : finalStatus === 'partial'
          ? 'DOMAIN_READ_PARTIAL'
          : null;

    await recordStep(deps.runtime, orgId, {
      runId: run.id,
      kind: finalStatus === 'failed' ? 'failed' : 'completed',
      status: finalStatus === 'failed' ? 'failed' : 'done',
      coworkerKey: 'gm',
      actorType: 'system',
      summary:
        finalStatus === 'failed'
          ? 'Vy không đọc được dữ liệu cho lượt chạy định kỳ này'
          : finalStatus === 'partial'
            ? 'Vy hoàn tất một phần lượt chạy định kỳ (có bước đọc dữ liệu lỗi)'
            : finalMode === 'open_core_metered_ai'
              ? 'Vy hoàn tất tổng hợp định kỳ (có hỗ trợ AI)'
              : 'Vy hoàn tất tổng hợp định kỳ (chế độ số liệu tự động)',
      tokenCost: tokensUsed,
      detail: { mode: finalMode, reads: totalReads, failed_reads: failedReadSteps },
    });

    await deps.runtime.execute(
      'kernel.vy.routine.finish_run',
      {
        runId: run.id,
        status: finalStatus,
        executionMode: finalMode,
        privateRead,
        tainted: finalTainted,
        summary: finalSummary,
        deterministicCounts,
        aiRunId: started?.runId ?? null,
        aiTokensUsed: tokensUsed,
        aiCostMicrousd: costMicrousd,
        linkedTaskId,
        errorCode: finalErrorCode,
      },
      { actor: ACTOR, orgId },
    );

    return { status: finalStatus, errorCode: finalErrorCode };
  } catch (error: unknown) {
    const code = failureCodeOf(error);
    memberVyFatalCode = code;
    await recordStep(deps.runtime, orgId, {
      runId: run.id,
      kind: 'failed',
      status: 'failed',
      coworkerKey: 'gm',
      actorType: 'system',
      summary: `Lượt chạy định kỳ gặp lỗi (${code})`,
      detail: { error_code: code.toLowerCase() },
    }).catch(() => undefined);

    await deps.runtime
      .execute(
        'kernel.vy.routine.finish_run',
        {
          runId: run.id,
          status: 'failed',
          executionMode: 'open_core_deterministic',
          tainted: false,
          deterministicCounts,
          aiRunId: started?.runId ?? null,
          errorCode: code,
        },
        { actor: ACTOR, orgId },
      )
      .catch(() => undefined);

    return { status: 'failed', errorCode: code };
  } finally {
    if (vy && started) {
      const startedRunId = started.runId;
      if (memberVyFatalCode !== null && !storedResultFailed) {
        await vy
          .execute('kernel.member_vy.result.store', {
            runId: startedRunId,
            outcome: { status: 'failed', errorCode: memberVyFatalCode },
          })
          .catch(() => undefined);
      }
      await deps.runtime
        .execute(
          'kernel.member_vy.run.finish',
          { runId: startedRunId, errorCode: memberVyFatalCode },
          { actor: ACTOR, orgId },
        )
        .catch((finishError: unknown) => {
          console.error(
            `[vy-routines] org ${orgId.slice(0, 8)} could not close run ${startedRunId.slice(0, 8)}`,
            finishError instanceof DomainError ? finishError.code : finishError instanceof Error ? finishError.name : 'error',
          );
        });
    }
  }
}

async function dispatchModeBWake(
  deps: Pick<VyRoutineSweepDeps, 'runtime' | 'sendWake' | 'now'>,
  orgId: string,
  routine: VyRoutineView,
  run: VyRoutineRunView,
  grantId: string,
): Promise<boolean> {
  if (!deps.sendWake) return false;
  const now = (deps.now ?? (() => new Date()))();
  const wakeId = wakeDeliveryId(run.id, grantId);
  const body = wakeEvent({
    id: wakeId,
    type: VY_ROUTINE_WAKE_TYPE,
    created_at: now.toISOString(),
    org: orgId,
    grant: grantId,
    data: {
      routine_id: routine.id,
      run_id: run.id,
      starter_kind: routine.starterKind ?? 'custom',
      scheduled_on: formatScheduledOn(run.scheduledFor, routine.timezone),
    },
  });

  const stored = await deps.runtime.execute<{ stored: boolean }>(
    'kernel.mcp.wake.enqueue',
    { id: wakeId, grantId, type: VY_ROUTINE_WAKE_TYPE, body },
    { actor: ACTOR, orgId },
  );
  if (!stored.stored) return false;

  await deps.runtime.execute(
    'kernel.vy.routine.finish_run',
    { runId: run.id, status: 'running', externalWakeDeliveryId: wakeId },
    { actor: ACTOR, orgId },
  );
  await recordStep(deps.runtime, orgId, {
    runId: run.id,
    kind: 'started',
    status: 'active',
    coworkerKey: 'gm',
    actorType: 'system',
    summary: 'Đã gửi tín hiệu đánh thức cho đồng nghiệp Vy bên ngoài',
    detail: { mode: 'dos_claw_wake' },
  });

  await deps.sendWake({ orgId, id: wakeId }).catch((error: unknown) => {
    console.warn(
      `[vy-routines] wake ${wakeId.slice(0, 8)} handoff failed`,
      error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'error',
    );
  });
  return true;
}

type SweepWorkItem =
  | { kind: 'reclaim'; orgId: string; row: ReclaimableRunRow }
  | { kind: 'due'; orgId: string; row: DueRoutineRow };

function normalizePositiveInt(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.floor(value));
}

function normalizeNonNegativeMs(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.floor(value));
}

function recordModeAOutcome(
  result: VyRoutineSweepResult,
  outcome: { status: 'completed' | 'partial' | 'halted' | 'failed' | 'deferred' },
): void {
  if (outcome.status === 'completed' || outcome.status === 'partial') result.executedModeA += 1;
  else if (outcome.status === 'halted') result.halted += 1;
  else if (outcome.status === 'deferred') result.skipped += 1;
  else result.failures += 1;
}

async function processReclaimRow(
  deps: VyRoutineSweepDeps,
  row: ReclaimableRunRow,
  result: VyRoutineSweepResult,
): Promise<void> {
  try {
    const reclaimed = await deps.runtime.execute<ReclaimStaleResult>(
      'kernel.vy.routine.reclaim_stale',
      { runId: row.run_id },
      { actor: ACTOR, orgId: row.org_id },
    );
    if (reclaimed.action === 'skip') {
      result.skipped += 1;
      return;
    }
    if (reclaimed.action === 'halted') {
      result.halted += 1;
      return;
    }
    if (reclaimed.action === 'failed_max_attempts') {
      result.failures += 1;
      return;
    }
    if (reclaimed.fallbackFromMcp) {
      result.fallbackFromMcp += 1;
    }
    const outcome = await executeVyRoutineRunModeA(
      deps,
      row.org_id,
      reclaimed.routine,
      reclaimed.routineRun,
      reclaimed.runtimeContext,
    );
    recordModeAOutcome(result, outcome);
  } catch (error: unknown) {
    result.failures += 1;
    console.warn(
      `[vy-routines] reclaim org ${row.org_id.slice(0, 8)} run ${row.run_id.slice(0, 8)}`,
      failureCodeOf(error),
    );
  }
}

async function processDueRow(
  deps: VyRoutineSweepDeps,
  row: DueRoutineRow,
  modeBEligible: boolean,
  result: VyRoutineSweepResult,
): Promise<void> {
  try {
    const claimed = await deps.runtime.execute<ClaimTickResult>(
      'kernel.vy.routine.claim_tick',
      { routineId: row.routine_id, modeBEligible },
      { actor: ACTOR, orgId: row.org_id },
    );
    if (!claimed.claimed) {
      if (claimed.reason === 'halted_permission' || claimed.reason === 'halted_kill_switch') {
        result.halted += 1;
      } else {
        result.skipped += 1;
      }
      return;
    }

    result.claimed += 1;

    if (claimed.routineRun.executionOwner === 'external_mcp' && claimed.runtimeContext.modeBGrantId) {
      const dispatched = await dispatchModeBWake(
        deps,
        row.org_id,
        claimed.routine,
        claimed.routineRun,
        claimed.runtimeContext.modeBGrantId,
      ).catch(() => false);
      if (dispatched) {
        result.dispatchedModeB += 1;
        return;
      }
      // Wake enqueue failed or was rejected: immediately CAS-transfer to Mode A so the run never stalls.
      const fallback = await deps.runtime.execute<ReclaimStaleResult>(
        'kernel.vy.routine.reclaim_stale',
        { runId: claimed.routineRun.id, forceFallbackFromMcp: true },
        { actor: ACTOR, orgId: row.org_id },
      );
      if (fallback.action === 'execute_worker') {
        result.fallbackFromMcp += 1;
        const outcome = await executeVyRoutineRunModeA(
          deps,
          row.org_id,
          fallback.routine,
          fallback.routineRun,
          fallback.runtimeContext,
        );
        recordModeAOutcome(result, outcome);
      }
      return;
    }

    const outcome = await executeVyRoutineRunModeA(
      deps,
      row.org_id,
      claimed.routine,
      claimed.routineRun,
      claimed.runtimeContext,
    );
    recordModeAOutcome(result, outcome);
  } catch (error: unknown) {
    result.failures += 1;
    console.warn(
      `[vy-routines] due org ${row.org_id.slice(0, 8)} routine ${row.routine_id.slice(0, 8)}`,
      failureCodeOf(error),
    );
  }
}

/**
 * Runs one 1-minute sweep pass:
 *   1. Discovers reclaimable runs (orphaned leases, queued manual runs, timed-out Mode B runs) and due routines.
 *   2. Schedules per-org queues round-robin across orgs with bounded cross-org concurrency and a hard wall-clock
 *      budget that stops claiming well before VY_ROUTINE_SWEEP_EXPIRE_SECONDS.
 */
export async function sweepVyRoutines(deps: VyRoutineSweepDeps): Promise<VyRoutineSweepResult> {
  const nowFn = deps.now ?? (() => new Date());
  const startedAtMs = nowFn().getTime();
  const concurrency = normalizePositiveInt(deps.concurrency, VY_ROUTINE_SWEEP_DEFAULT_CONCURRENCY);
  const perOrgConcurrency = normalizePositiveInt(deps.perOrgConcurrency, VY_ROUTINE_SWEEP_DEFAULT_PER_ORG_CONCURRENCY);
  const timeBudgetMs = normalizeNonNegativeMs(deps.timeBudgetMs, VY_ROUTINE_SWEEP_DEFAULT_TIME_BUDGET_MS);

  const result: VyRoutineSweepResult = {
    dueFound: 0,
    reclaimFound: 0,
    claimed: 0,
    executedModeA: 0,
    dispatchedModeB: 0,
    fallbackFromMcp: 0,
    halted: 0,
    skipped: 0,
    failures: 0,
    deferredByBudget: 0,
    budgetExhausted: false,
  };

  // Discover both reclaimable runs and due routines up front so a slow org in either set
  // never starves another org's runs inside the same sweep pass.
  const { rows: reclaimRows } = await sql<ReclaimableRunRow>`
    SELECT org_id, run_id, routine_id, execution_owner
      FROM ludy_kernel.vy_routine_runs_reclaimable(${deps.reclaimLimit ?? RECLAIM_PER_PASS}::int)`.execute(
    deps.workerDb,
  );
  result.reclaimFound = reclaimRows.length;

  const { rows: dueRows } = await sql<DueRoutineRow>`
    SELECT org_id, routine_id
      FROM ludy_kernel.vy_routines_due(${deps.dueLimit ?? DUE_PER_PASS}::int)`.execute(deps.workerDb);
  result.dueFound = dueRows.length;

  const totalFound = reclaimRows.length + dueRows.length;
  if (totalFound === 0) return result;

  // Group work per org (reclaim items ahead of due items within each org) so round-robin
  // scheduling gives every org fair turns while capping in-flight runs per org.
  const orgQueues = new Map<string, { items: SweepWorkItem[]; head: number }>();
  const enqueue = (item: SweepWorkItem) => {
    let queue = orgQueues.get(item.orgId);
    if (!queue) {
      queue = { items: [], head: 0 };
      orgQueues.set(item.orgId, queue);
    }
    queue.items.push(item);
  };
  for (const row of reclaimRows) enqueue({ kind: 'reclaim', orgId: row.org_id, row });
  for (const row of dueRows) enqueue({ kind: 'due', orgId: row.org_id, row });

  const orgOrder = [...orgQueues.keys()];
  const activeByOrg = new Map<string, number>();
  const modeBEligible = Boolean(deps.wakeEnabled && deps.sendWake);
  const hasBudget = (): boolean => nowFn().getTime() - startedAtMs < timeBudgetMs;

  let cursor = 0;
  let totalPending = totalFound;

  const takeNextEligible = (): SweepWorkItem | null => {
    const orgCount = orgOrder.length;
    for (let offset = 0; offset < orgCount; offset += 1) {
      const idx = (cursor + offset) % orgCount;
      const orgId = orgOrder[idx]!;
      const queue = orgQueues.get(orgId);
      if (!queue || queue.head >= queue.items.length) continue;
      if ((activeByOrg.get(orgId) ?? 0) >= perOrgConcurrency) continue;
      const item = queue.items[queue.head]!;
      queue.head += 1;
      totalPending -= 1;
      cursor = (idx + 1) % orgCount;
      return item;
    }
    return null;
  };

  await new Promise<void>((resolve) => {
    let inFlight = 0;
    let settled = false;

    const finishIfIdle = () => {
      if (!settled && inFlight === 0) {
        settled = true;
        resolve();
      }
    };

    const dispatch = () => {
      while (inFlight < concurrency) {
        if (totalPending === 0 || result.budgetExhausted) break;
        if (!hasBudget()) {
          result.budgetExhausted = true;
          break;
        }
        const next = takeNextEligible();
        if (!next) break;
        inFlight += 1;
        activeByOrg.set(next.orgId, (activeByOrg.get(next.orgId) ?? 0) + 1);
        const task =
          next.kind === 'reclaim'
            ? processReclaimRow(deps, next.row, result)
            : processDueRow(deps, next.row, modeBEligible, result);
        void task.finally(() => {
          inFlight -= 1;
          const remaining = (activeByOrg.get(next.orgId) ?? 1) - 1;
          if (remaining <= 0) activeByOrg.delete(next.orgId);
          else activeByOrg.set(next.orgId, remaining);
          dispatch();
          finishIfIdle();
        });
      }
      finishIfIdle();
    };

    dispatch();
  });

  result.deferredByBudget = totalPending;
  return result;
}
