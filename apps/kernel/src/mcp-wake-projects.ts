// SPDX-License-Identifier: AGPL-3.0-only
// ID-only MCP agent wake handler for Projects automation rules (#6621, Refs #6617, ADR-0066 D-3).
// Follows mcp-wake-minutes.ts: resolves validated wake targets from the outbox event via kernel.mcp.wake.projects_targets,
// constructs strict ID-only bodies through wakeEvent (apps/kernel/src/mcp-wake-body.ts), and enqueues delivery.
import { createHash } from 'node:crypto';
import type { McpWakeProjectsTargets } from '@ludy/kernel';
import { PROJECTS_AUTOMATION_WAKE_TYPE } from '@ludy/kernel-contract';
import { DomainError, type Runtime } from '@ludy/kernel-runtime';
import { wakeEvent } from './mcp-wake-body.ts';
import type { WakeJob } from './mcp-wake.ts';

const ACTOR = { type: 'system' as const, component: 'projects.automations.wake' };
const NAMESPACE = '9d3873a1-60e4-4b88-90b7-a3b96c873822';

export interface ProjectsWakeDeps {
  runtime: Runtime;
  send: (job: WakeJob) => Promise<unknown>;
  now?: () => Date;
}

export interface ProjectsWakeResult {
  off: boolean;
  dropped: boolean;
  stored: number;
  handedOver: number;
}

function codeOf(error: unknown): string {
  if (error instanceof DomainError) return error.code;
  if (error instanceof Error) return error.name;
  return 'error';
}

function wakeDeliveryId(eventId: string, grantId: string): string {
  const hash = createHash('sha1')
    .update(Buffer.from(NAMESPACE.replace(/-/g, ''), 'hex'))
    .update(`projects-auto:${eventId}:${grantId}`)
    .digest();
  hash[6] = (hash[6]! & 0x0f) | 0x50;
  hash[8] = (hash[8]! & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export async function wakeProjectsAutomation(
  deps: ProjectsWakeDeps,
  job: { orgId: string; eventId: string },
): Promise<ProjectsWakeResult> {
  const now = deps.now ?? (() => new Date());
  const result: ProjectsWakeResult = { off: false, dropped: false, stored: 0, handedOver: 0 };
  if (!(await deps.runtime.appOn(job.orgId, 'projects', { fresh: true }))) return { ...result, off: true };

  const ctx = { actor: ACTOR, orgId: job.orgId };
  const targets = await deps.runtime.execute<McpWakeProjectsTargets | null>(
    'kernel.mcp.wake.projects_targets',
    { eventId: job.eventId, now: now().toISOString() },
    ctx,
  );
  if (!targets) return result;
  if (targets.dropped) return { ...result, dropped: true };

  let failure: unknown = null;
  for (const grantId of targets.grants) {
    const id = wakeDeliveryId(job.eventId, grantId);
    try {
      const data: Record<string, unknown> = {
        project_id: targets.projectId,
        rule_id: targets.ruleId,
        trigger_event: targets.triggerEvent,
        triggered_at: targets.triggeredAt,
      };
      if (targets.taskId) data.task_id = targets.taskId;
      if (targets.priority) data.priority = targets.priority;
      if (targets.status) data.status = targets.status;

      const body = wakeEvent({
        id,
        type: PROJECTS_AUTOMATION_WAKE_TYPE,
        created_at: now().toISOString(),
        org: job.orgId,
        grant: grantId,
        data,
      });
      const stored = await deps.runtime.execute<{ stored: boolean }>(
        'kernel.mcp.wake.enqueue',
        { id, grantId, type: PROJECTS_AUTOMATION_WAKE_TYPE, body },
        ctx,
      );
      if (!stored.stored) continue;
      result.stored += 1;
      await deps.send({ orgId: job.orgId, id }).then(
        () => void (result.handedOver += 1),
        (error: unknown) => console.warn(`[mcp-wake-projects] ${id.slice(0, 8)} not handed over`, codeOf(error)),
      );
    } catch (error) {
      console.warn(`[mcp-wake-projects] grant ${grantId.slice(0, 8)}`, codeOf(error));
      if (
        !(
          error instanceof DomainError &&
          (error.code === 'MCP_WAKE_GRANT_NOT_FOUND' || error.code === 'INVALID')
        )
      ) {
        failure ??= error;
      }
    }
  }
  if (failure !== null) throw failure;
  return result;
}
