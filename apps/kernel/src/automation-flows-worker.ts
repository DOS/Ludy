// SPDX-License-Identifier: AGPL-3.0-only
// Zero-egress worker handlers for Ludy Flows deterministic runs, bounded scheduled sweeps,
// and 90-day retention sweeps (#13408, #13534, Refs #13365, docs/plan/ludy-flows.md §§2.6, 5.2, 6, 9).
import { sql, type Kysely } from 'kysely';
import type { Database } from '@ludy/db';
import { FLOW_LIMITS, type FlowTriggerEvent } from '@ludy/kernel-contract';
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

export interface AutomationFlowRunJob {
  readonly orgId: string;
  readonly flowId: string;
  readonly triggerEventId: string;
  readonly triggerEventType: FlowTriggerEvent;
  readonly rawPayload: Record<string, unknown>;
  readonly triggerActorUserId?: string | null;
  readonly idempotencyKey?: string;
}

export async function runAutomationFlowJob(
  deps: { readonly runtime: Runtime },
  job: AutomationFlowRunJob,
): Promise<FlowDispatchResult> {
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
    readonly workerDb: Kysely<Database>;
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
  const orgEnqueued = new Map<string, number>();
  let cursor = 0;
  let flowsChecked = 0;
  let candidatesEnqueued = 0;
  let failures = 0;
  let budgetExceeded = false;

  const worker = async (): Promise<void> => {
    while (cursor < rows.length) {
      if (Date.now() >= deadline) {
        budgetExceeded = true;
        return;
      }
      const idx = cursor;
      cursor += 1;
      const target = rows[idx];
      if (!target) return;
      const alreadyEnqueuedForOrg = orgEnqueued.get(target.org_id) ?? 0;
      const remainingOrgCapacity = Math.max(
        0,
        FLOW_LIMITS.MAX_CONCURRENT_ACTIVE_RUNS_PER_ORG - alreadyEnqueuedForOrg,
      );
      if (remainingOrgCapacity === 0) continue;
      flowsChecked += 1;
      try {
        const res = await deps.runtime.execute<FlowScheduleCandidatesResult>(
          'kernel.flow.schedule_candidates',
          { flowId: target.flow_id, limit: Math.min(candidatesPerFlow, remainingOrgCapacity) },
          { actor: ACTOR, orgId: target.org_id },
        );
        for (const candidate of res.candidates) {
          if (Date.now() >= deadline) {
            budgetExceeded = true;
            return;
          }
          const currentOrgCount = orgEnqueued.get(target.org_id) ?? 0;
          if (currentOrgCount >= FLOW_LIMITS.MAX_CONCURRENT_ACTIVE_RUNS_PER_ORG) break;
          orgEnqueued.set(target.org_id, currentOrgCount + 1);
          await deps.enqueueRun({
            orgId: target.org_id,
            flowId: target.flow_id,
            triggerEventId: candidate.triggerEventId,
            triggerEventType: candidate.triggerEventType,
            rawPayload: candidate.rawPayload,
            idempotencyKey: candidate.idempotencyKey,
          });
          candidatesEnqueued += 1;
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
          orgId: target.org_id,
          flowId: target.flow_id,
          error: code,
        });
      }
    }
  };

  const lanes = Array.from({ length: Math.min(concurrency, rows.length) }, () => worker());
  await Promise.all(lanes);

  return { flowsChecked, candidatesEnqueued, budgetExceeded, failures };
}

export interface AutomationFlowRetentionSweepResult {
  readonly deleted: number;
  readonly batches: number;
}

export async function sweepAutomationFlowRetention(
  deps: { readonly workerDb: Kysely<Database> },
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
