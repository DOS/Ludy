// SPDX-License-Identifier: AGPL-3.0-only
// Zero-egress worker handler for Ludy Flows deterministic runs
// (#13408, Refs #13365, docs/plan/ludy-flows.md §6, §9).
import type { FlowEventTriggerEvent } from '@ludy/kernel-contract';
import type { Runtime } from '@ludy/kernel-runtime';
import type { FlowDispatchResult } from '@ludy/kernel';

const ACTOR = { type: 'system' as const, component: 'kernel.flows' };

export interface AutomationFlowRunJob {
  readonly orgId: string;
  readonly flowId: string;
  readonly triggerEventId: string;
  readonly triggerEventType: FlowEventTriggerEvent;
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
    },
    { actor: ACTOR, orgId: job.orgId },
  );
}
