// SPDX-License-Identifier: AGPL-3.0-only
// Vy Routines & Multi-Agent Orchestration sweep worker (#13418, Refs #13366; docs/plan/vy-routines.md).
// Runs every minute on QUEUES.vyRoutineSweep:
//   1. Reclaims orphaned worker runs, freshly queued manual runs, and timed-out external_mcp Mode B runs via atomic CAS.
//   2. Claims due active routines via kernel.vy.routine.claim_tick (single-flight FOR UPDATE + unique schedule slot).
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
  type VyRoutineRunRuntimeContext,
} from '@ludy/kernel';
import {
  VY_ROUTINE_WAKE_TYPE,
  type OrgOverview,
  type SinceYesterday,
  type TodayList,
  type VyRoutineDomainRead,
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
      run: VyRoutineRunView;
      runtimeContext: VyRoutineRunRuntimeContext;
    }
  | { claimed: false; reason: string; haltReason?: string };

type ReclaimStaleResult =
  | { action: 'skip'; reason: string }
  | { action: 'failed_max_attempts'; routine: VyRoutineView; run: VyRoutineRunView }
  | { action: 'halted'; routine: VyRoutineView; run: VyRoutineRunView }
  | {
      action: 'execute_worker';
      fallbackFromMcp: boolean;
      routine: VyRoutineView;
      run: VyRoutineRunView;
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
  if (step.coworkerKey === 'finance' || step.domainRead === 'finance_overview' || step.domainRead === 'finance_receivables') {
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

interface DomainReadOutcome {
  recordsReadCount: number;
  counts: Record<string, number | string | boolean | null>;
  summary: string;
}

async function runDeterministicDomainRead(
  vy: ReturnType<typeof memberVyRuntime>,
  domainRead: VyRoutineDomainRead,
  cache: { today?: TodayList; overview?: OrgOverview; sinceYesterday?: SinceYesterday },
): Promise<DomainReadOutcome> {
  if (domainRead === 'today_weekly') {
    cache.sinceYesterday ??= await vy.query<SinceYesterday>('kernel.since_yesterday', {});
    const total = cache.sinceYesterday.items.reduce((sum, item) => sum + item.count, 0);
    return {
      recordsReadCount: total,
      counts: { since_yesterday_items: total },
      summary: `Đã đọc ${total} mục hoạt động mới kể từ hôm qua`,
    };
  }

  if (domainRead === 'finance_overview') {
    cache.overview ??= await vy.query<OrgOverview>('kernel.org.overview', {});
    const pending = cache.overview.pendingProposals;
    const failed = cache.overview.failedFiles;
    return {
      recordsReadCount: pending + failed,
      counts: { pending_proposals: pending, failed_files: failed },
      summary: `Tổng quan hệ thống: ${pending} đề xuất chờ duyệt, ${failed} tệp lỗi cần xem`,
    };
  }

  cache.today ??= await vy.query<TodayList>('kernel.today', {});
  const items = cache.today.items;

  const filterByApp = (app: string) => items.filter((item) => item.app === app);

  switch (domainRead) {
    case 'today_summary': {
      const flagged = items.filter((item) => item.flag).length;
      return {
        recordsReadCount: items.length,
        counts: { today_items: items.length, today_flagged: flagged },
        summary: `Tổng hợp hôm nay: ${items.length} việc cần chú ý (${flagged} ưu tiên cao)`,
      };
    }
    case 'finance_receivables': {
      const subset = filterByApp('finance');
      return {
        recordsReadCount: subset.length,
        counts: { finance_items: subset.length },
        summary: `Tài chính: ${subset.length} hạng mục công nợ hoặc chứng từ cần rà soát`,
      };
    }
    case 'crm_sales_week': {
      const subset = filterByApp('crm');
      return {
        recordsReadCount: subset.length,
        counts: { crm_items: subset.length },
        summary: `Bán hàng (CRM): ${subset.length} cơ hội hoặc khách hàng cần theo sát`,
      };
    }
    case 'social_summary': {
      const subset = filterByApp('social');
      return {
        recordsReadCount: subset.length,
        counts: { social_items: subset.length },
        summary: `Mạng xã hội: ${subset.length} nội dung hoặc lịch đăng cần lưu ý`,
      };
    }
    case 'ads_summary': {
      const subset = filterByApp('ads');
      return {
        recordsReadCount: subset.length,
        counts: { ads_items: subset.length },
        summary: `Quảng cáo: ${subset.length} chiến dịch hoặc ngân sách cần kiểm tra`,
      };
    }
    case 'projects_today': {
      const subset = filterByApp('projects');
      return {
        recordsReadCount: subset.length,
        counts: { projects_items: subset.length },
        summary: `Dự án: ${subset.length} đầu việc đến hạn hoặc cần tháo gỡ`,
      };
    }
    case 'signals_open': {
      const subset = items.filter((item) => item.flag);
      return {
        recordsReadCount: subset.length,
        counts: { flagged_signals: subset.length },
        summary: `Tín hiệu ưu tiên: ${subset.length} cảnh báo cần xử lý sớm`,
      };
    }
  }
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
): Promise<{ status: 'completed' | 'halted' | 'failed' | 'deferred'; errorCode: string | null }> {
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

  await recordStep(deps.runtime, orgId, {
    runId: run.id,
    kind: 'started',
    status: 'done',
    coworkerKey: 'gm',
    actorType: 'system',
    summary: `Vy bắt đầu lịch chạy "${routine.name.slice(0, 120)}"`,
    detail: { starter_kind: routine.starterKind ?? 'custom' },
  });

  // Start a system-started member-Vy run to obtain sealed enter_member_vy_context RLS.
  let started: { agentId: string; runId: string; resultId: string; expiresAt: string } | null = null;
  let aiBlockedByGate = runtimeContext.globalAiKilled || !deps.writer;
  let startBypassReason: string | null = null;

  try {
    started = await deps.runtime.execute<{ agentId: string; runId: string; resultId: string; expiresAt: string }>(
      'kernel.member_vy.run.start_daily',
      { userId: routine.ownerUserId, feature: 'vy.routine_run', subjectId: run.id },
      { actor: ACTOR, orgId },
    );
  } catch (error: unknown) {
    if (error instanceof DomainError) {
      if (error.code === 'VY_RUN_BUSY') {
        // Leave run active for next sweep retry once the concurrent Vy run clears.
        return { status: 'deferred', errorCode: 'VY_RUN_BUSY' };
      }
      if (error.code === 'VY_NOT_ALLOWED') {
        await deps.runtime.execute(
          'kernel.vy.routine.halt_system',
          { routineId: routine.id, status: 'halted_permission', haltReason: 'owner_lost_vy_use', runId: run.id },
          { actor: ACTOR, orgId },
        );
        return { status: 'halted', errorCode: 'VY_NOT_ALLOWED' };
      }
      if (error.code === 'AI_BUDGET_EXHAUSTED' || error.code === 'AI_STOPPED' || error.code === 'MODULE_OFF') {
        // Per Unified Kill-Switch Matrix & AGENTS.md: AI-off / budget-exhausted runs complete deterministically.
        aiBlockedByGate = true;
        startBypassReason = error.code;
      } else {
        throw error;
      }
    } else {
      throw error;
    }
  }

  const deterministicCounts: Record<string, number | string | boolean | null> = {};
  const stepFacts: VyRoutineSynthesisStepFact[] = [];
  let totalReads = 0;
  let memberVyFatalCode: MemberVyRunErrorCode | null = null;
  let storedResultFailed = false;
  let haltedByPolicy: { errorCode: string; summary: string } | null = null;

  const vy = started
    ? memberVyRuntime(deps.runtime, orgId, { agentId: started.agentId, runId: started.runId })
    : null;

  try {
    if (!vy) {
      const reasonCode = startBypassReason ?? 'AI_OFF';
      await recordStep(deps.runtime, orgId, {
        runId: run.id,
        kind: 'checkpoint',
        status: 'done',
        coworkerKey: 'gm',
        actorType: 'system',
        summary: 'AI đang tạm dừng hoặc đã hết ngân sách; chuyển sang chế độ tổng hợp tự động không dùng AI',
        detail: { reason: reasonCode.toLowerCase() },
      });
      deterministicCounts.ai_off_fallback = true;
      stepFacts.push({
        stepKey: 'deterministic_fallback',
        coworkerKey: 'gm',
        domainRead: 'today_summary',
        status: 'completed',
        recordsReadCount: 0,
        summary: 'Chạy chế độ dự phòng không dùng AI (giữ lịch chạy vận hành ổn định)',
      });
    } else {
      const readCache: { today?: TodayList; overview?: OrgOverview; sinceYesterday?: SinceYesterday } = {};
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
          // Deterministic count fallback without coworker AI.
          const readRes = await runDeterministicDomainRead(vy, step.domainRead, readCache).catch(() => ({
            recordsReadCount: 0,
            counts: {},
            summary: `Phân hệ ${mod} đang bật công tắc dừng AI; đã ghi nhận trạng thái an toàn`,
          }));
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
          // deterministic_fallback (default): Vy reads deterministic counts under owner RLS.
          const readRes = await runDeterministicDomainRead(vy, step.domainRead, readCache);
          Object.assign(deterministicCounts, readRes.counts);
          totalReads += readRes.recordsReadCount;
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
          const readRes = await runDeterministicDomainRead(vy, step.domainRead, readCache);
          Object.assign(deterministicCounts, readRes.counts);
          totalReads += readRes.recordsReadCount;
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
    }

    if (haltedByPolicy) {
      await deps.runtime.execute(
        'kernel.vy.routine.finish_run',
        {
          runId: run.id,
          status: 'halted',
          executionMode: 'open_core_deterministic',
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
      if (vy && started) {
        await vy.execute('kernel.member_vy.result.store', {
          runId: started.runId,
          outcome: { status: 'ready', body: JSON.stringify({ v: 1, steps: stepFacts.length, reads: totalReads, halted: true }) },
        });
      }
      return { status: 'halted', errorCode: haltedByPolicy.errorCode };
    }

    const synthesisInput = {
      routineName: routine.name,
      starterKind: routine.starterKind,
      instruction: routine.instruction,
      scheduledOn,
      deterministicCounts,
      steps: stepFacts,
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

    let linkedTaskId: string | null = run.linkedTaskId;
    const wantsReviewTask = stepsPlan.some((step) => step.actionKind === 'review_task');
    if (wantsReviewTask && run.triggerKind !== 'manual_test' && !linkedTaskId) {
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

    await recordStep(deps.runtime, orgId, {
      runId: run.id,
      kind: 'completed',
      status: 'done',
      coworkerKey: 'gm',
      actorType: 'system',
      summary:
        finalMode === 'open_core_metered_ai'
          ? 'Vy hoàn tất tổng hợp định kỳ (có hỗ trợ AI)'
          : 'Vy hoàn tất tổng hợp định kỳ (chế độ số liệu tự động)',
      tokenCost: tokensUsed,
      detail: { mode: finalMode, reads: totalReads },
    });

    if (vy && started) {
      const stored = await vy.execute<{ stored: boolean; status: 'ready' | 'failed' }>(
        'kernel.member_vy.result.store',
        {
          runId: started.runId,
          outcome: {
            status: 'ready',
            body: JSON.stringify({ v: 1, steps: stepFacts.length, reads: totalReads, tokens: tokensUsed }),
          },
        },
      );
      if (!stored.stored) {
        memberVyFatalCode = 'AI_STOPPED';
        storedResultFailed = true;
      }
    }

    await deps.runtime.execute(
      'kernel.vy.routine.finish_run',
      {
        runId: run.id,
        status: 'completed',
        executionMode: finalMode,
        tainted: finalTainted,
        summary: finalSummary,
        deterministicCounts,
        aiRunId: started?.runId ?? null,
        aiTokensUsed: tokensUsed,
        aiCostMicrousd: costMicrousd,
        linkedTaskId,
        errorCode: null,
      },
      { actor: ACTOR, orgId },
    );

    return { status: 'completed', errorCode: null };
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
      if (memberVyFatalCode !== null && !storedResultFailed) {
        await vy
          .execute('kernel.member_vy.result.store', {
            runId: started.runId,
            outcome: { status: 'failed', errorCode: memberVyFatalCode },
          })
          .catch(() => undefined);
      }
      await deps.runtime
        .execute(
          'kernel.member_vy.run.finish',
          { runId: started.runId, errorCode: memberVyFatalCode },
          { actor: ACTOR, orgId },
        )
        .catch((finishError: unknown) => {
          console.error(
            `[vy-routines] org ${orgId.slice(0, 8)} could not close run ${started.runId.slice(0, 8)}`,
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

/**
 * Runs one 1-minute sweep pass:
 *   1. Reclaims orphaned runs, freshly queued manual runs, and timed-out Mode B runs.
 *   2. Claims and dispatches due scheduled routines.
 */
export async function sweepVyRoutines(deps: VyRoutineSweepDeps): Promise<VyRoutineSweepResult> {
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
  };

  // Phase 1: Reclaim stale leases, freshly queued manual runs, and expired external_mcp deadlines.
  const { rows: reclaimRows } = await sql<ReclaimableRunRow>`
    SELECT org_id, run_id, routine_id, execution_owner
      FROM ludy_kernel.vy_routine_runs_reclaimable(${deps.reclaimLimit ?? RECLAIM_PER_PASS}::int)`.execute(
    deps.workerDb,
  );
  result.reclaimFound = reclaimRows.length;

  for (const row of reclaimRows) {
    try {
      const reclaimed = await deps.runtime.execute<ReclaimStaleResult>(
        'kernel.vy.routine.reclaim_stale',
        { runId: row.run_id },
        { actor: ACTOR, orgId: row.org_id },
      );
      if (reclaimed.action === 'skip') {
        result.skipped += 1;
        continue;
      }
      if (reclaimed.action === 'halted') {
        result.halted += 1;
        continue;
      }
      if (reclaimed.action === 'failed_max_attempts') {
        result.failures += 1;
        continue;
      }
      if (reclaimed.fallbackFromMcp) {
        result.fallbackFromMcp += 1;
      }
      const outcome = await executeVyRoutineRunModeA(
        deps,
        row.org_id,
        reclaimed.routine,
        reclaimed.run,
        reclaimed.runtimeContext,
      );
      if (outcome.status === 'completed') result.executedModeA += 1;
      else if (outcome.status === 'halted') result.halted += 1;
      else if (outcome.status === 'deferred') result.skipped += 1;
      else result.failures += 1;
    } catch (error: unknown) {
      result.failures += 1;
      console.warn(
        `[vy-routines] reclaim org ${row.org_id.slice(0, 8)} run ${row.run_id.slice(0, 8)}`,
        failureCodeOf(error),
      );
    }
  }

  // Phase 2: Claim due active scheduled routines.
  const { rows: dueRows } = await sql<DueRoutineRow>`
    SELECT org_id, routine_id
      FROM ludy_kernel.vy_routines_due(${deps.dueLimit ?? DUE_PER_PASS}::int)`.execute(deps.workerDb);
  result.dueFound = dueRows.length;

  const modeBEligible = Boolean(deps.wakeEnabled && deps.sendWake);

  for (const row of dueRows) {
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
        continue;
      }

      result.claimed += 1;

      if (claimed.run.executionOwner === 'external_mcp' && claimed.runtimeContext.modeBGrantId) {
        const dispatched = await dispatchModeBWake(
          deps,
          row.org_id,
          claimed.routine,
          claimed.run,
          claimed.runtimeContext.modeBGrantId,
        ).catch(() => false);
        if (dispatched) {
          result.dispatchedModeB += 1;
          continue;
        }
        // Wake enqueue failed or was rejected: immediately CAS-transfer to Mode A so the run never stalls.
        const fallback = await deps.runtime.execute<ReclaimStaleResult>(
          'kernel.vy.routine.reclaim_stale',
          { runId: claimed.run.id, forceFallbackFromMcp: true },
          { actor: ACTOR, orgId: row.org_id },
        );
        if (fallback.action === 'execute_worker') {
          result.fallbackFromMcp += 1;
          const outcome = await executeVyRoutineRunModeA(
            deps,
            row.org_id,
            fallback.routine,
            fallback.run,
            fallback.runtimeContext,
          );
          if (outcome.status === 'completed') result.executedModeA += 1;
          else if (outcome.status === 'halted') result.halted += 1;
          else if (outcome.status === 'deferred') result.skipped += 1;
          else result.failures += 1;
        }
        continue;
      }

      const outcome = await executeVyRoutineRunModeA(
        deps,
        row.org_id,
        claimed.routine,
        claimed.run,
        claimed.runtimeContext,
      );
      if (outcome.status === 'completed') result.executedModeA += 1;
      else if (outcome.status === 'halted') result.halted += 1;
      else if (outcome.status === 'deferred') result.skipped += 1;
      else result.failures += 1;
    } catch (error: unknown) {
      result.failures += 1;
      console.warn(
        `[vy-routines] due org ${row.org_id.slice(0, 8)} routine ${row.routine_id.slice(0, 8)}`,
        failureCodeOf(error),
      );
    }
  }

  return result;
}
