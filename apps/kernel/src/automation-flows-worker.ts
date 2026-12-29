// SPDX-License-Identifier: AGPL-3.0-only
// Zero-egress worker handlers for Ludy Flows deterministic runs, bounded scheduled sweeps,
// and 90-day retention sweeps (#13408, #13534, Refs #13365, docs/plan/ludy-flows.md §§2.6, 5.2, 6, 9).
import { sql } from 'kysely';
import type { Db } from '@ludy/db';
import {
  FLOW_LIMITS,
  FLOW_SCHEDULE_TRIGGER_EVENTS,
  type FlowTriggerEvent,
} from '@ludy/kernel-contract';
import type { FlowDispatchResult, FlowScheduleCandidatesResult } from '@ludy/kernel';
import type { Runtime } from '@ludy/kernel-runtime';

const ACTOR = { type: 'system' as const, component: 'kernel.flows' };

export const AUTOMATION_FLOW_SCHEDULE_CRON = '*/15 * * * *';
export const AUTOMATION_FLOW_SCHEDULE_TZ = 'Asia/Ho_Chi_Minh';
const DEFAULT_SCHEDULE_MAX_FLOWS = 100;
const DEFAULT_SCHEDULE_CONCURRENCY = 4;
const DEFAULT_SCHEDULE_TIME_BUDGET_MS = 20_000;
const DEFAULT_SCHEDULE_CANDIDATES_PER_FLOW = 25;
const DEFAULT_RETENTION_DAYS = 90;
const DEFAULT_RETENTION_BATCH_SIZE = 500;
const DEFAULT_RETENTION_MAX_BATCHES = 20;

// Bounded deferral backoff when an org hits MAX_CONCURRENT_ACTIVE_RUNS_PER_ORG (#13610):
// 5 delayed re-enqueues covering 210s (> 120s LEASE_SECONDS) before failing closed as RATE_LIMITED.
export const FLOW_CONCURRENCY_DEFER_DELAYS_SECONDS = [15, 30, 45, 60, 60] as const;

export interface AutomationFlowRunJob {
  readonly orgId: string;
  readonly flowId: string;
  readonly triggerEventId: string;
  readonly triggerEventType: FlowTriggerEvent;
  readonly rawPayload: Record<string, unknown>;
  readonly triggerActorUserId?: string | null;
  readonly idempotencyKey?: string;
  readonly deferAttempt?: number;
  readonly deferOnConcurrencyCap?: boolean;
}

export interface AutomationFlowDeferral {
  readonly data: AutomationFlowRunJob;
  readonly keyTail: string;
  readonly startAfterSeconds: number;
}

function normalizeFlowDeferAttempt(raw: unknown): number {
  if (typeof raw !== 'number' || Number.isNaN(raw) || raw <= 0) return 0;
  if (!Number.isFinite(raw)) return FLOW_CONCURRENCY_DEFER_DELAYS_SECONDS.length;
  return Math.floor(raw);
}

function isScheduledFlowTrigger(triggerEventType: FlowTriggerEvent): boolean {
  return (FLOW_SCHEDULE_TRIGGER_EVENTS as readonly string[]).includes(triggerEventType);
}

export function nextAutomationFlowDeferral(
  job: AutomationFlowRunJob,
  res: FlowDispatchResult,
): AutomationFlowDeferral | null {
  if (res.deferredConcurrency !== true) return null;
  if (job.deferOnConcurrencyCap === false || isScheduledFlowTrigger(job.triggerEventType)) {
    return null;
  }
  const currentAttempt = normalizeFlowDeferAttempt(job.deferAttempt);
  const delaySeconds = FLOW_CONCURRENCY_DEFER_DELAYS_SECONDS[currentAttempt];
  if (delaySeconds === undefined) return null;
  const nextAttempt = currentAttempt + 1;
  const baseKey = job.idempotencyKey ?? job.triggerEventId;
  return {
    data: { ...job, deferAttempt: nextAttempt },
    keyTail: `${job.flowId}:${baseKey}:defer:${nextAttempt}`,
    startAfterSeconds: delaySeconds,
  };
}

export async function runAutomationFlowJob(
  deps: { readonly runtime: Runtime },
  job: AutomationFlowRunJob,
): Promise<FlowDispatchResult> {
  const deferAttempt = normalizeFlowDeferAttempt(job.deferAttempt);
  const deferOnConcurrencyCap =
    job.deferOnConcurrencyCap !== false &&
    !isScheduledFlowTrigger(job.triggerEventType) &&
    deferAttempt < FLOW_CONCURRENCY_DEFER_DELAYS_SECONDS.length;
  return deps.runtime.execute<FlowDispatchResult>(
    'kernel.flow.dispatch',
    {
      flowId: job.flowId,
      triggerEventId: job.triggerEventId,
      triggerEventType: job.triggerEventType,
      rawPayload: job.rawPayload,
      ...(job.triggerActorUserId ? { triggerActorUserId: job.triggerActorUserId } : {}),
      ...(job.idempotencyKey ? { idempotencyKey: job.idempotencyKey } : {}),
      deferAiSteps: true,
      deferOnConcurrencyCap,
    },
    { actor: ACTOR, orgId: job.orgId },
  );
}

export interface AutomationFlowScheduleSweepResult {
  readonly flowsChecked: number;
  readonly candidatesEnqueued: number;
  readonly budgetExceeded: boolean;
  readonly failures: number;
}

export async function sweepAutomationFlowSchedules(
  deps: {
    readonly workerDb: Db;
    readonly runtime: Runtime;
    readonly enqueueRun: (job: AutomationFlowRunJob) => Promise<void>;
  },
  options: {
    readonly maxFlows?: number;
    readonly concurrency?: number;
    readonly timeBudgetMs?: number;
    readonly candidatesPerFlow?: number;
  } = {},
): Promise<AutomationFlowScheduleSweepResult> {
  const maxFlows = Math.max(1, Math.min(options.maxFlows ?? DEFAULT_SCHEDULE_MAX_FLOWS, 500));
  const concurrency = Math.max(1, Math.min(options.concurrency ?? DEFAULT_SCHEDULE_CONCURRENCY, 8));
  const timeBudgetMs = Math.max(1_000, options.timeBudgetMs ?? DEFAULT_SCHEDULE_TIME_BUDGET_MS);
  const candidatesPerFlow = Math.max(1, Math.min(options.candidatesPerFlow ?? DEFAULT_SCHEDULE_CANDIDATES_PER_FLOW, 25));

  const { rows } = await sql<{ org_id: string; flow_id: string }>`
    SELECT org_id, flow_id
    FROM ludy_kernel.automation_scheduled_flows_list(${maxFlows})`.execute(deps.workerDb);

  if (rows.length === 0) {
    return { flowsChecked: 0, candidatesEnqueued: 0, budgetExceeded: false, failures: 0 };
  }

  const deadline = Date.now() + timeBudgetMs;
  // Group targets by org_id preserving fair listing order so flows within the same org run
  // sequentially (preventing parallel schedule_candidates calls from over-subscribing the org's
  // MAX_CONCURRENT_ACTIVE_RUNS_PER_ORG cap while other runs sit in waiting_ai) while distinct
  // orgs still sweep concurrently up to `concurrency`.
  const orgBuckets: Array<{ readonly orgId: string; readonly flowIds: string[] }> = [];
  const orgBucketIndex = new Map<string, number>();
  for (const row of rows) {
    const existingIdx = orgBucketIndex.get(row.org_id);
    if (existingIdx === undefined) {
      orgBucketIndex.set(row.org_id, orgBuckets.length);
      orgBuckets.push({ orgId: row.org_id, flowIds: [row.flow_id] });
    } else {
      orgBuckets[existingIdx]?.flowIds.push(row.flow_id);
    }
  }

  let cursor = 0;
  let flowsChecked = 0;
  let candidatesEnqueued = 0;
  let failures = 0;
  let budgetExceeded = false;

  const worker = async (): Promise<void> => {
    while (cursor < orgBuckets.length) {
      if (Date.now() >= deadline) {
        budgetExceeded = true;
        return;
      }
      const idx = cursor;
      cursor += 1;
      const bucket = orgBuckets[idx];
      if (!bucket) return;

      // Track total active + newly enqueued runs for this org across all its due flows in this tick.
      let orgUsedSlots = 0;
      let orgEnqueuedThisTick = 0;
      for (const flowId of bucket.flowIds) {
        if (Date.now() >= deadline) {
          budgetExceeded = true;
          return;
        }
        const remainingOrgCapacity = Math.max(
          0,
          FLOW_LIMITS.MAX_CONCURRENT_ACTIVE_RUNS_PER_ORG - orgUsedSlots,
        );
        if (remainingOrgCapacity === 0) break;
        flowsChecked += 1;
        try {
          const res = await deps.runtime.execute<FlowScheduleCandidatesResult>(
            'kernel.flow.schedule_candidates',
            { flowId, limit: Math.min(candidatesPerFlow, remainingOrgCapacity) },
            { actor: ACTOR, orgId: bucket.orgId },
          );
          if (typeof res.orgActive === 'number') {
            // Reconcile DB active runs + already-enqueued jobs from earlier flows in this sweep.
            orgUsedSlots = Math.max(orgUsedSlots, res.orgActive + orgEnqueuedThisTick);
          }
          for (const candidate of res.candidates) {
            if (Date.now() >= deadline) {
              budgetExceeded = true;
              return;
            }
            if (orgUsedSlots >= FLOW_LIMITS.MAX_CONCURRENT_ACTIVE_RUNS_PER_ORG) break;
            try {
              await deps.enqueueRun({
                orgId: bucket.orgId,
                flowId,
                triggerEventId: candidate.triggerEventId,
                triggerEventType: candidate.triggerEventType,
                rawPayload: candidate.rawPayload,
                idempotencyKey: candidate.idempotencyKey,
                deferOnConcurrencyCap: false,
              });
              orgUsedSlots += 1;
              orgEnqueuedThisTick += 1;
              candidatesEnqueued += 1;
            } catch (enqueueErr: unknown) {
              failures += 1;
              const code =
                typeof enqueueErr === 'object' &&
                enqueueErr !== null &&
                'code' in enqueueErr &&
                typeof enqueueErr.code === 'string'
                  ? enqueueErr.code
                  : enqueueErr instanceof Error
                    ? enqueueErr.name
                    : typeof enqueueErr;
              console.warn('[automation-flows] schedule sweep candidate enqueue failed', {
                orgId: bucket.orgId,
                flowId,
                error: code,
              });
            }
          }
        } catch (err: unknown) {
          failures += 1;
          const code =
            typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string'
              ? err.code
              : err instanceof Error
                ? err.name
                : typeof err;
          console.warn('[automation-flows] schedule sweep flow failed', {
            orgId: bucket.orgId,
            flowId,
            error: code,
          });
        }
      }
    }
  };

  const lanes = Array.from({ length: Math.min(concurrency, orgBuckets.length) }, () => worker());
  await Promise.all(lanes);

  return { flowsChecked, candidatesEnqueued, budgetExceeded, failures };
}

export interface AutomationFlowRetentionSweepResult {
  readonly deleted: number;
  readonly batches: number;
}

export async function sweepAutomationFlowRetention(
  deps: { readonly workerDb: Db },
  options: {
    readonly olderThanDays?: number;
    readonly batchSize?: number;
    readonly maxBatches?: number;
  } = {},
): Promise<AutomationFlowRetentionSweepResult> {
  const olderThanDays = options.olderThanDays ?? DEFAULT_RETENTION_DAYS;
  const batchSize = options.batchSize ?? DEFAULT_RETENTION_BATCH_SIZE;
  const maxBatches = options.maxBatches ?? DEFAULT_RETENTION_MAX_BATCHES;

  let deleted = 0;
  let batches = 0;
  for (let i = 0; i < maxBatches; i += 1) {
    const { rows } = await sql<{ deleted: number }>`
      SELECT ludy_kernel.automation_flow_run_prune(${olderThanDays}, ${batchSize}) AS deleted`.execute(
      deps.workerDb,
    );
    const n = rows[0]?.deleted ?? 0;
    deleted += n;
    batches += 1;
    if (n < batchSize) break;
  }
  return { deleted, batches };
}
