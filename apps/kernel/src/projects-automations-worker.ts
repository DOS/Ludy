// SPDX-License-Identifier: AGPL-3.0-only
// Worker job handlers for Wave 13 Slice 3 (#6621, Refs #6617, ADR-0066 D-3):
// - projects-automation-dispatch (egress: 'none'): executes Tier 1 deterministic rules via projects.automation.dispatch,
//   then enqueues R2 external webhook/wake commands for any emitted side effects.
// - projects-automation-overdue (egress: 'none'): bounded sweep of overdue open project tasks (<= 200/pass) via worker-only definer.
// - projects-automation-webhook (egress: ['tenant_url']): delivers outbound automation webhooks through egressFetch.
import { createHash } from 'node:crypto';
import type { Db } from '@ludy/db';
import {
  PROJECT_AUTOMATION_OVERDUE_SWEEP_BATCH,
  isProjectAutomationMeetingTrigger,
  type ProjectAutomationDispatchResult,
  type ProjectAutomationTriggerEvent,
  normalizeSafeHttpsAutomationUrl,
} from '@ludy/kernel-contract';
import { egressFetch, type EgressOptions, type Runtime } from '@ludy/kernel-runtime';
import { sql } from 'kysely';

const ACTOR = { type: 'system' as const, component: 'projects.automations' };
const WEBHOOK_TIMEOUT_MS = 10_000;
const WEBHOOK_MAX_RESPONSE_BYTES = 16_384;
const BULK_EVENT_NAMESPACE = '02f6f052-8872-4a2b-8f8e-35c91f2a7714';

export const PROJECTS_AUTOMATION_OVERDUE_CRON = '*/15 * * * *';
export const PROJECTS_AUTOMATION_OVERDUE_EXPIRE_SECONDS = 840;

export interface ProjectsAutomationDispatchJob {
  orgId: string;
  eventId: string;
  triggerEvent: ProjectAutomationTriggerEvent;
  projectId?: string;
  taskId?: string;
  taskIds?: string[];
  changedFields?: string[];
  cycleId?: string;
  triageItemId?: string;
  // A meeting event (#7090): the meeting by id. The rules it may start are found by the worker's database check, as each rule's owner, when the job runs.
  meetingId?: string;
  triggeredAt?: string;
  overdueDays?: number;
}

export interface ProjectsAutomationWebhookJob {
  orgId: string;
  eventId: string;
  runId: string;
  projectId: string;
  ruleId: string;
  taskId: string | null;
  url: string;
  triggerEvent: ProjectAutomationTriggerEvent;
  triggeredAt: string;
}

function derivedUuid(seed: string): string {
  const hash = createHash('sha1')
    .update(Buffer.from(BULK_EVENT_NAMESPACE.replace(/-/g, ''), 'hex'))
    .update(seed)
    .digest();
  hash[6] = (hash[6]! & 0x0f) | 0x50;
  hash[8] = (hash[8]! & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

async function runSingleDispatch(
  runtime: Runtime,
  orgId: string,
  payload: {
    projectId?: string;
    taskId?: string;
    cycleId?: string;
    triageItemId?: string;
    meetingId?: string;
    ruleIds?: string[];
    triggerEventId: string;
    triggerEvent: ProjectAutomationTriggerEvent;
    triggeredAt?: string;
    overdueDays?: number;
  },
): Promise<{ applied: number; deferredLocked: number }> {
  const ctx = { actor: ACTOR, orgId };
  const result = await runtime.execute<ProjectAutomationDispatchResult>(
    'projects.automation.dispatch',
    payload,
    ctx,
  );

  for (const webhook of result.pendingWebhooks) {
    await runtime.execute(
      'projects.automation.queue_webhook',
      {
        runId: webhook.runId,
        projectId: webhook.projectId,
        ruleId: webhook.ruleId,
        taskId: webhook.taskId,
        url: webhook.url,
        triggerEvent: webhook.triggerEvent,
        triggeredAt: webhook.triggeredAt,
      },
      ctx,
    );
  }

  for (const wake of result.pendingWakes) {
    await runtime.execute(
      'projects.automation.queue_wake',
      {
        runId: wake.runId,
        projectId: wake.projectId,
        ruleId: wake.ruleId,
        taskId: wake.taskId,
        grantId: wake.grantId,
        triggerEvent: wake.triggerEvent,
        priority: wake.priority,
        status: wake.status,
        triggeredAt: wake.triggeredAt,
      },
      ctx,
    );
  }

  return { applied: result.applied, deferredLocked: result.deferredLocked };
}

// A meeting event (#7090): the rules the event may start are the enabled rules of that trigger whose owner could read the meeting, which only the database can say (the worker is not a member): a worker-only definer
// answers ids and nothing else, and the dispatch runs for those rules only. The event id is derived from the trigger, the org and the meeting, so one rule fires once per meeting: a publish again after an edit finds
// the run row of the first and makes nothing new.
async function runMeetingDispatch(
  deps: { runtime: Runtime; workerDb?: Db },
  job: ProjectsAutomationDispatchJob,
): Promise<{ applied: number; deferredLocked: number }> {
  if (!job.meetingId) return { applied: 0, deferredLocked: 0 };
  if (!deps.workerDb) throw new Error('projects-automation-dispatch: a meeting event needs the worker database');
  const { rows } = await sql<{ project_id: string; rule_id: string }>`
    SELECT project_id, rule_id
      FROM ludy_projects.automation_meeting_rules(${job.orgId}::uuid, ${job.triggerEvent}::text, ${job.meetingId}::uuid)`.execute(deps.workerDb);
  const byProject = new Map<string, string[]>();
  for (const row of rows) {
    const list = byProject.get(row.project_id);
    if (list) list.push(row.rule_id);
    else byProject.set(row.project_id, [row.rule_id]);
  }
  const triggerEventId = derivedUuid(`meeting:${job.triggerEvent}:${job.orgId}:${job.meetingId}`);
  let applied = 0;
  let deferredLocked = 0;
  for (const [projectId, ruleIds] of byProject) {
    const res = await runSingleDispatch(deps.runtime, job.orgId, {
      projectId,
      meetingId: job.meetingId,
      ruleIds,
      triggerEventId,
      triggerEvent: job.triggerEvent,
      ...(job.triggeredAt ? { triggeredAt: job.triggeredAt } : {}),
    });
    applied += res.applied;
    deferredLocked += res.deferredLocked;
  }
  return { applied, deferredLocked };
}

export async function runProjectsAutomationDispatchJob(
  deps: { runtime: Runtime; workerDb?: Db },
  job: ProjectsAutomationDispatchJob,
): Promise<{ applied: number; deferredLocked: number }> {
  if (!(await deps.runtime.appOn(job.orgId, 'projects', { fresh: true }))) {
    return { applied: 0, deferredLocked: 0 };
  }

  if (isProjectAutomationMeetingTrigger(job.triggerEvent)) return runMeetingDispatch(deps, job);

  if (Array.isArray(job.taskIds) && job.taskIds.length > 0 && job.projectId) {
    const changed = new Set(job.changedFields ?? []);
    const triggers: ProjectAutomationTriggerEvent[] = [];
    // Status changes within bulk_update call kernel.task.set_status (which emits kernel.task.status_changed);
    // only emit priority change here so rules never double-fire on a single status change.
    if (changed.has('priority')) triggers.push('task.priority_changed');

    let applied = 0;
    let deferredLocked = 0;
    for (const trig of triggers) {
      for (const taskId of job.taskIds) {
        const res = await runSingleDispatch(deps.runtime, job.orgId, {
          projectId: job.projectId,
          taskId,
          triggerEventId: derivedUuid(`${job.eventId}:${trig}:${taskId}`),
          triggerEvent: trig,
          ...(job.triggeredAt ? { triggeredAt: job.triggeredAt } : {}),
        });
        applied += res.applied;
        deferredLocked += res.deferredLocked;
      }
    }
    return { applied, deferredLocked };
  }

  return runSingleDispatch(deps.runtime, job.orgId, {
    ...(job.projectId ? { projectId: job.projectId } : {}),
    ...(job.taskId ? { taskId: job.taskId } : {}),
    ...(job.cycleId ? { cycleId: job.cycleId } : {}),
    ...(job.triageItemId ? { triageItemId: job.triageItemId } : {}),
    triggerEventId: job.eventId,
    triggerEvent: job.triggerEvent,
    ...(job.triggeredAt ? { triggeredAt: job.triggeredAt } : {}),
    ...(job.overdueDays !== undefined ? { overdueDays: job.overdueDays } : {}),
  });
}

export async function sweepProjectsAutomationOverdue(
  deps: { runtime: Runtime; workerDb: Db; now?: () => Date },
): Promise<{ checked: number; applied: number; deferredLocked: number }> {
  const now = deps.now ? deps.now() : new Date();
  const { rows } = await sql<{ org_id: string; project_id: string; task_id: string; due: Date | string }>`
    SELECT org_id, project_id, task_id, due
      FROM ludy_projects.automation_overdue_due(${PROJECT_AUTOMATION_OVERDUE_SWEEP_BATCH}::int)`.execute(deps.workerDb);

  let applied = 0;
  let deferredLocked = 0;
  for (const row of rows) {
    if (!(await deps.runtime.appOn(row.org_id, 'projects', { fresh: true }))) continue;
    const dueIso = row.due instanceof Date ? row.due.toISOString() : new Date(row.due).toISOString();
    const res = await runSingleDispatch(deps.runtime, row.org_id, {
      projectId: row.project_id,
      taskId: row.task_id,
      triggerEventId: derivedUuid(`overdue:${row.org_id}:${row.project_id}:${row.task_id}:${dueIso}`),
      triggerEvent: 'task.overdue',
      triggeredAt: now.toISOString(),
    });
    applied += res.applied;
    deferredLocked += res.deferredLocked;
  }

  return { checked: rows.length, applied, deferredLocked };
}

export async function runProjectsAutomationWebhookJob(
  deps: { egress?: Partial<EgressOptions> },
  job: ProjectsAutomationWebhookJob,
): Promise<{ status: number | null; delivered: boolean }> {
  const normalizedUrl = normalizeSafeHttpsAutomationUrl(job.url);
  if (!normalizedUrl) {
    return { status: null, delivered: false };
  }

  const send = egressFetch({
    timeoutMs: WEBHOOK_TIMEOUT_MS,
    maxBytes: WEBHOOK_MAX_RESPONSE_BYTES,
    overLimit: 'truncate',
    httpsOnly: true,
    userAgent: 'Ludy-Projects-Automation/1',
    ...deps.egress,
  });

  const payload = JSON.stringify({
    event_id: job.eventId,
    run_id: job.runId,
    project_id: job.projectId,
    rule_id: job.ruleId,
    task_id: job.taskId,
    trigger_event: job.triggerEvent,
    triggered_at: job.triggeredAt,
  });

  const response = await send(normalizedUrl, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-ludy-event': job.triggerEvent,
      'x-ludy-delivery': job.eventId,
    },
    body: payload,
  });
  return {
    status: response.status,
    delivered: response.status >= 200 && response.status < 300,
  };
}
