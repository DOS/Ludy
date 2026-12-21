// SPDX-License-Identifier: AGPL-3.0-only
// Worker job handlers for Wave 13 Slice 3 (#6621, Refs #6617, ADR-0066 D-3):
// - projects-automation-dispatch (egress: 'none'): executes Tier 1 deterministic rules via projects.automation.dispatch,
//   then enqueues R2 external webhook/wake commands for any emitted side effects.
// - projects-automation-overdue (egress: 'none'): bounded sweep of overdue open project tasks (<= 200/pass) via worker-only definer.
// - projects-automation-webhook (egress: ['tenant_url']): delivers outbound automation webhooks through egressFetch.
import { createHash } from 'node:crypto';
import type { Db } from '@ludy/db';
import {
  PROJECT_AUTOMATION_GOAL_FANOUT_MAX,
  PROJECT_AUTOMATION_OVERDUE_SWEEP_BATCH,
  isProjectAutomationMeetingTrigger,
  type ProjectAutomationDispatchResult,
  type ProjectAutomationGoalHealthValue,
  type ProjectAutomationRecordEsignCompletedResult,
  type ProjectAutomationTriggerEvent,
  type ProjectBudgetCurrency,
  type ProjectMilestoneSyncCollectionResult,
  normalizeSafeHttpsAutomationUrl,
} from '@ludy/kernel-contract';
import { egressFetch, type EgressOptions, type Runtime } from '@ludy/kernel-runtime';
import { sql } from 'kysely';

const ACTOR = { type: 'system' as const, component: 'projects.automations' };
const WEBHOOK_TIMEOUT_MS = 10_000;
const WEBHOOK_MAX_RESPONSE_BYTES = 16_384;
const BULK_EVENT_NAMESPACE = '02f6f052-8872-4a2b-8f8e-35c91f2a7714';
const MEETING_OVERDUE_TRIGGER = 'meeting.action_item_overdue' as const;

export const PROJECTS_AUTOMATION_OVERDUE_CRON = '*/15 * * * *';
export const PROJECTS_AUTOMATION_OVERDUE_EXPIRE_SECONDS = 840;

export interface ProjectsAutomationRuleDispatchJob {
  kind?: 'rule_dispatch';
  orgId: string;
  eventId: string;
  triggerEvent: ProjectAutomationTriggerEvent;
  projectId?: string;
  projectIds?: string[];
  taskId?: string;
  taskIds?: string[];
  changedFields?: string[];
  cycleId?: string;
  milestoneId?: string;
  goalId?: string;
  goalHealth?: ProjectAutomationGoalHealthValue;
  triageItemId?: string;
  // A meeting event (#7090): the meeting by id. The rules it may start are found by the worker's database check, as each rule's owner, when the job runs.
  meetingId?: string;
  // The overdue event of a meeting action item (#7090): the item by id and the due date (YYYY-MM-DD) it is late for, which together make its event id.
  actionItemId?: string;
  dueOn?: string;
  fieldId?: string;
  customFieldIds?: string[];
  customFieldTaskIds?: string[];
  customFieldUpdates?: Array<{ fieldId: string; taskIds: string[] }>;
  triggeredAt?: string;
  overdueDays?: number;
}

export interface ProjectsAutomationEsignAcceptanceJob {
  kind: 'esign_acceptance_completed';
  orgId: string;
  eventId: string;
  projectId: string;
  envelopeId: string;
  certificateCode?: string;
}

export interface ProjectsAutomationPaymentCollectionJob {
  kind: 'payment_collection_received';
  orgId: string;
  eventId: string;
  intentId: string;
  amount: string;
  currency?: ProjectBudgetCurrency;
  paidAt?: string;
  provider?: string;
}

export type ProjectsAutomationDispatchJob =
  | ProjectsAutomationRuleDispatchJob
  | ProjectsAutomationEsignAcceptanceJob
  | ProjectsAutomationPaymentCollectionJob;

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

export function esignAcceptanceRecoveryEventId(envelopeId: string): string {
  return derivedUuid(`esign_acceptance_completed:${envelopeId}`);
}

export interface ProjectsEsignAcceptanceRecoveryDeps {
  runtime: Runtime;
  orgId: string;
  enqueue: (job: ProjectsAutomationEsignAcceptanceJob) => Promise<unknown>;
  lookbackDays?: number;
  limit?: number;
}

export async function recoverProjectsEsignAcceptances(
  deps: ProjectsEsignAcceptanceRecoveryDeps,
): Promise<{ checked: number; enqueued: number }> {
  if (
    !(await deps.runtime.appOn(deps.orgId, 'projects', { fresh: true })) ||
    !(await deps.runtime.appOn(deps.orgId, 'sign', { fresh: true }))
  ) {
    return { checked: 0, enqueued: 0 };
  }
  const items = await deps.runtime.query<
    Array<{ envelopeId: string; projectId: string; certificateCode: string | null }>
  >(
    'sign.acceptance.completed_recent',
    {
      ...(deps.lookbackDays !== undefined ? { lookbackDays: deps.lookbackDays } : {}),
      ...(deps.limit !== undefined ? { limit: deps.limit } : {}),
    },
    { actor: ACTOR, orgId: deps.orgId },
  );
  let enqueued = 0;
  for (const item of items) {
    const recoveryEventId = esignAcceptanceRecoveryEventId(item.envelopeId);
    const trimmedCert = item.certificateCode?.trim() ?? '';
    const job: ProjectsAutomationEsignAcceptanceJob = {
      kind: 'esign_acceptance_completed',
      orgId: deps.orgId,
      eventId: recoveryEventId,
      projectId: item.projectId,
      envelopeId: item.envelopeId,
      ...(trimmedCert.length > 0 && trimmedCert.length <= 64 ? { certificateCode: trimmedCert } : {}),
    };
    await deps.enqueue(job);
    enqueued += 1;
  }
  return { checked: items.length, enqueued };
}

async function runSingleDispatch(
  runtime: Runtime,
  orgId: string,
  payload: {
    projectId?: string;
    taskId?: string;
    cycleId?: string;
    milestoneId?: string;
    goalId?: string;
    goalHealth?: ProjectAutomationGoalHealthValue;
    triageItemId?: string;
    meetingId?: string;
    actionItemId?: string;
    dueOn?: string;
    fieldId?: string;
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

// The enabled rules a meeting event may start, by project: the worker-only definer answers ids and nothing else (the rule owner must be able to read the meeting, which only the database can say).
async function meetingRulesByProject(workerDb: Db, orgId: string, triggerEvent: ProjectAutomationTriggerEvent, meetingId: string): Promise<Map<string, string[]>> {
  const { rows } = await sql<{ project_id: string; rule_id: string }>`
    SELECT project_id, rule_id
      FROM ludy_projects.automation_meeting_rules(${orgId}::uuid, ${triggerEvent}::text, ${meetingId}::uuid)`.execute(workerDb);
  const byProject = new Map<string, string[]>();
  for (const row of rows) {
    const list = byProject.get(row.project_id);
    if (list) list.push(row.rule_id);
    else byProject.set(row.project_id, [row.rule_id]);
  }
  return byProject;
}

// The dispatch of one meeting event to the rules found for it. Minutes: one event per meeting. Overdue: one per item and due date, so a moved due date fires again and a pass that finds the item late again makes
// nothing new.
async function dispatchMeetingRules(
  runtime: Runtime,
  job: Omit<ProjectsAutomationRuleDispatchJob, 'eventId'>,
  byProject: ReadonlyMap<string, string[]>,
): Promise<{ applied: number; deferredLocked: number }> {
  const overdue = job.triggerEvent === MEETING_OVERDUE_TRIGGER;
  const triggerEventId = overdue
    ? derivedUuid(`meeting:action_item_overdue:${job.orgId}:${job.actionItemId}:${job.dueOn}`)
    : derivedUuid(`meeting:${job.triggerEvent}:${job.orgId}:${job.meetingId}`);
  let applied = 0;
  let deferredLocked = 0;
  for (const [projectId, ruleIds] of byProject) {
    const res = await runSingleDispatch(runtime, job.orgId, {
      projectId,
      ...(job.meetingId ? { meetingId: job.meetingId } : {}),
      ...(overdue && job.actionItemId ? { actionItemId: job.actionItemId } : {}),
      ...(overdue && job.dueOn ? { dueOn: job.dueOn } : {}),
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

// A meeting event (#7090): the rules the event may start are the enabled rules of that trigger whose owner could read the meeting, which only the database can say (the worker is not a member): a worker-only definer
// answers ids and nothing else, and the dispatch runs for those rules only. The event id is derived from the trigger, the org and the meeting (the item and its due date for the overdue event), so one rule fires once
// per meeting: a publish again after an edit finds the run row of the first and makes nothing new.
async function runMeetingDispatch(
  deps: { runtime: Runtime; workerDb?: Db },
  job: ProjectsAutomationRuleDispatchJob,
): Promise<{ applied: number; deferredLocked: number }> {
  if (!job.meetingId) return { applied: 0, deferredLocked: 0 };
  // The overdue event is about one action item and the due date it is late for: without both there is no event.
  if (job.triggerEvent === MEETING_OVERDUE_TRIGGER && (!job.actionItemId || !job.dueOn)) return { applied: 0, deferredLocked: 0 };
  if (!deps.workerDb) throw new Error('projects-automation-dispatch: a meeting event needs the worker database');
  const byProject = await meetingRulesByProject(deps.workerDb, job.orgId, job.triggerEvent, job.meetingId);
  return dispatchMeetingRules(deps.runtime, job, byProject);
}

export async function runProjectsAutomationDispatchJob(
  deps: { runtime: Runtime; workerDb?: Db },
  job: ProjectsAutomationDispatchJob,
): Promise<{ applied: number; deferredLocked: number }> {
  if (!(await deps.runtime.appOn(job.orgId, 'projects', { fresh: true }))) {
    return { applied: 0, deferredLocked: 0 };
  }

  if (job.kind === 'esign_acceptance_completed') {
    const res = await deps.runtime.execute<ProjectAutomationRecordEsignCompletedResult>(
      'projects.automation.record_esign_completed',
      {
        projectId: job.projectId,
        envelopeId: job.envelopeId,
        eventId: job.eventId,
        ...(job.certificateCode ? { certificateCode: job.certificateCode } : {}),
      },
      { actor: ACTOR, orgId: job.orgId },
    );
    return { applied: res.recorded ? 1 : 0, deferredLocked: 0 };
  }

  if (job.kind === 'payment_collection_received') {
    const res = await deps.runtime.execute<ProjectMilestoneSyncCollectionResult>(
      'projects.milestone.sync_collection_from_event',
      {
        eventId: job.eventId,
        intentId: job.intentId,
        amount: job.amount,
        ...(job.currency ? { currency: job.currency } : {}),
        ...(job.paidAt ? { paidAt: job.paidAt } : {}),
        ...(job.provider ? { provider: job.provider } : {}),
      },
      { actor: ACTOR, orgId: job.orgId },
    );
    return { applied: res.updated ? 1 : 0, deferredLocked: 0 };
  }

  if (isProjectAutomationMeetingTrigger(job.triggerEvent)) return runMeetingDispatch(deps, job);

  if (job.triggerEvent === 'goal.health_changed' && Array.isArray(job.projectIds) && job.projectIds.length > 0) {
    const uniqueProjectIds = [...new Set(job.projectIds)].slice(0, PROJECT_AUTOMATION_GOAL_FANOUT_MAX);
    let applied = 0;
    let deferredLocked = 0;
    for (const projectId of uniqueProjectIds) {
      const res = await runSingleDispatch(deps.runtime, job.orgId, {
        projectId,
        ...(job.goalId ? { goalId: job.goalId } : {}),
        ...(job.goalHealth ? { goalHealth: job.goalHealth } : {}),
        triggerEventId: derivedUuid(`${job.eventId}:goal.health_changed:${projectId}`),
        triggerEvent: 'goal.health_changed',
        ...(job.triggeredAt ? { triggeredAt: job.triggeredAt } : {}),
      });
      applied += res.applied;
      deferredLocked += res.deferredLocked;
    }
    return { applied, deferredLocked };
  }

  if (Array.isArray(job.taskIds) && job.taskIds.length > 0 && job.projectId) {
    const changed = new Set(job.changedFields ?? []);
    let applied = 0;
    let deferredLocked = 0;
    // Status changes within bulk_update call kernel.task.set_status (which emits kernel.task.status_changed);
    // only emit priority change and custom_field.changed here so rules never double-fire on a single status change.
    if (changed.has('priority')) {
      for (const taskId of job.taskIds) {
        const res = await runSingleDispatch(deps.runtime, job.orgId, {
          projectId: job.projectId,
          taskId,
          triggerEventId: derivedUuid(`${job.eventId}:task.priority_changed:${taskId}`),
          triggerEvent: 'task.priority_changed',
          ...(job.triggeredAt ? { triggeredAt: job.triggeredAt } : {}),
        });
        applied += res.applied;
        deferredLocked += res.deferredLocked;
      }
    }
    if (changed.has('customFieldUpdates')) {
      if (Array.isArray(job.customFieldUpdates) && job.customFieldUpdates.length > 0) {
        for (const entry of job.customFieldUpdates) {
          for (const taskId of entry.taskIds) {
            const res = await runSingleDispatch(deps.runtime, job.orgId, {
              projectId: job.projectId,
              taskId,
              fieldId: entry.fieldId,
              triggerEventId: derivedUuid(`${job.eventId}:custom_field.changed:${taskId}:${entry.fieldId}`),
              triggerEvent: 'custom_field.changed',
              ...(job.triggeredAt ? { triggeredAt: job.triggeredAt } : {}),
            });
            applied += res.applied;
            deferredLocked += res.deferredLocked;
          }
        }
      } else if (Array.isArray(job.customFieldIds) && job.customFieldIds.length > 0) {
        const cfTaskIds =
          Array.isArray(job.customFieldTaskIds) && job.customFieldTaskIds.length > 0 ? job.customFieldTaskIds : job.taskIds;
        for (const fieldId of job.customFieldIds) {
          for (const taskId of cfTaskIds) {
            const res = await runSingleDispatch(deps.runtime, job.orgId, {
              projectId: job.projectId,
              taskId,
              fieldId,
              triggerEventId: derivedUuid(`${job.eventId}:custom_field.changed:${taskId}:${fieldId}`),
              triggerEvent: 'custom_field.changed',
              ...(job.triggeredAt ? { triggeredAt: job.triggeredAt } : {}),
            });
            applied += res.applied;
            deferredLocked += res.deferredLocked;
          }
        }
      }
    }
    return { applied, deferredLocked };
  }

  return runSingleDispatch(deps.runtime, job.orgId, {
    ...(job.projectId ? { projectId: job.projectId } : {}),
    ...(job.taskId ? { taskId: job.taskId } : {}),
    ...(job.cycleId ? { cycleId: job.cycleId } : {}),
    ...(job.milestoneId ? { milestoneId: job.milestoneId } : {}),
    ...(job.goalId ? { goalId: job.goalId } : {}),
    ...(job.goalHealth ? { goalHealth: job.goalHealth } : {}),
    ...(job.triageItemId ? { triageItemId: job.triageItemId } : {}),
    ...(job.dueOn ? { dueOn: job.dueOn } : {}),
    ...(job.fieldId ? { fieldId: job.fieldId } : {}),
    triggerEventId: job.eventId,
    triggerEvent: job.triggerEvent,
    ...(job.triggeredAt ? { triggeredAt: job.triggeredAt } : {}),
    ...(job.overdueDays !== undefined ? { overdueDays: job.overdueDays } : {}),
  });
}

export const MEETING_OVERDUE_SWEEP_ORG_PAGE = 50;
// At most this many orgs are worked in one pass, and at most 200 items of each (the definer's own bound): a pass is bounded however many orgs have overdue items.
export const MEETING_OVERDUE_SWEEP_MAX_ORGS = 200;
export const MEETING_OVERDUE_SWEEP_ITEMS_PER_ORG = 200;

// Today's date in Asia/Ho_Chi_Minh as YYYY-MM-DD: the day an action item is late is a Vietnamese calendar day, as it is for a task and the morning briefing.
// Asia/Ho_Chi_Minh is UTC+7 all year with no daylight saving, so adding seven hours is exact.
export function vietnamToday(now: Date): string {
  return new Date(now.getTime() + 7 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

// The overdue sweep of meeting action items (#7090, step 2b-sweep). A worker-only definer lists, org by org, the open action items of published minutes whose due date is before today (ids and the date, no text). The
// items of an org are grouped by meeting and the rules the event may start are asked of the database once per meeting, as each rule's owner (the worker is not a member); a meeting with no such rule has all its items
// skipped, and every other item is dispatched with those rules. The event id is derived from the org, the item and its due date, so one rule fires once per item and due date however many passes find it overdue,
// and an item whose due date is moved fires again. Nothing of the item's text is read or carried: the job and the run hold ids and the date.
export async function sweepMeetingActionItemOverdue(
  deps: { runtime: Runtime; workerDb: Db; now?: () => Date },
): Promise<{ orgs: number; checked: number; ruleLookups: number; applied: number; deferredLocked: number; failures: number }> {
  const now = deps.now ? deps.now() : new Date();
  const today = vietnamToday(now);
  let orgs = 0;
  let checked = 0;
  let ruleLookups = 0;
  let applied = 0;
  let deferredLocked = 0;
  let failures = 0;
  let after: string | null = null;
  while (orgs < MEETING_OVERDUE_SWEEP_MAX_ORGS) {
    const { rows: orgRows } = await sql<{ org_id: string }>`
      SELECT org_id
        FROM ludy_meetings.automation_overdue_orgs(${today}::date, ${after}::uuid, ${MEETING_OVERDUE_SWEEP_ORG_PAGE}::int)`.execute(deps.workerDb);
    if (orgRows.length === 0) break;
    for (const { org_id: orgId } of orgRows) {
      after = orgId;
      if (orgs >= MEETING_OVERDUE_SWEEP_MAX_ORGS) break;
      orgs += 1;
      try {
        // Both apps must be on for the org: the event comes from Meetings and its rules are Projects'.
        if (!(await deps.runtime.appOn(orgId, 'meetings', { fresh: true })) || !(await deps.runtime.appOn(orgId, 'projects', { fresh: true }))) continue;
        const { rows: items } = await sql<{ meeting_id: string; action_item_id: string; due_on: string }>`
          SELECT meeting_id, action_item_id, due_on::text AS due_on
            FROM ludy_meetings.automation_overdue_action_items(${orgId}::uuid, ${today}::date, ${MEETING_OVERDUE_SWEEP_ITEMS_PER_ORG}::int)`.execute(deps.workerDb);
        checked += items.length;
        const byMeeting = new Map<string, Array<{ action_item_id: string; due_on: string }>>();
        for (const item of items) {
          const list = byMeeting.get(item.meeting_id);
          if (list) list.push(item);
          else byMeeting.set(item.meeting_id, [item]);
        }
        for (const [meetingId, meetingItems] of byMeeting) {
          ruleLookups += 1;
          const byProject = await meetingRulesByProject(deps.workerDb, orgId, MEETING_OVERDUE_TRIGGER, meetingId);
          if (byProject.size === 0) continue;
          for (const item of meetingItems) {
            const res = await dispatchMeetingRules(
              deps.runtime,
              { orgId, triggerEvent: MEETING_OVERDUE_TRIGGER, meetingId, actionItemId: item.action_item_id, dueOn: item.due_on, triggeredAt: now.toISOString() },
              byProject,
            );
            applied += res.applied;
            deferredLocked += res.deferredLocked;
          }
        }
      } catch (error) {
        // One org's failure (a refused command, a transient database error) does not stop the others; the next pass tries it again.
        failures += 1;
        console.error(`[meetings-action-item-overdue] org ${orgId} failed: ${error instanceof Error ? error.message : 'unknown error'}`);
      }
    }
    if (orgRows.length < MEETING_OVERDUE_SWEEP_ORG_PAGE) break;
  }
  return { orgs, checked, ruleLookups, applied, deferredLocked, failures };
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

export async function sweepProjectsAutomationDueSoon(
  deps: { runtime: Runtime; workerDb: Db; now?: () => Date },
): Promise<{ checked: number; applied: number; deferredLocked: number }> {
  const now = deps.now ? deps.now() : new Date();
  const { rows } = await sql<{ org_id: string; project_id: string; task_id: string; due_on: string }>`
    SELECT org_id, project_id, task_id, due_on::text AS due_on
      FROM ludy_projects.automation_due_soon_due(${PROJECT_AUTOMATION_OVERDUE_SWEEP_BATCH}::int)`.execute(deps.workerDb);

  let applied = 0;
  let deferredLocked = 0;
  const orgProjectsOn = new Map<string, boolean>();
  for (const row of rows) {
    let projectsOn = orgProjectsOn.get(row.org_id);
    if (projectsOn === undefined) {
      projectsOn = await deps.runtime.appOn(row.org_id, 'projects', { fresh: true });
      orgProjectsOn.set(row.org_id, projectsOn);
    }
    if (!projectsOn) continue;
    const res = await runSingleDispatch(deps.runtime, row.org_id, {
      projectId: row.project_id,
      taskId: row.task_id,
      dueOn: row.due_on,
      triggerEventId: derivedUuid(`due_soon:${row.org_id}:${row.project_id}:${row.task_id}:${row.due_on}`),
      triggerEvent: 'task.due_soon',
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
