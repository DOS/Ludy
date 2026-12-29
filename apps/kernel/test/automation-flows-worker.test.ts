// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Ludy Flows worker concurrency deferral backoff, round-specific singletonKey tails,
// and final-attempt fail-closed termination (#13610, Refs #13365, #13534).
import { describe, expect, it, vi } from 'vitest';
import type { FlowDispatchResult } from '@ludy/kernel';
import type { Runtime } from '@ludy/kernel-runtime';
import {
  FLOW_CONCURRENCY_DEFER_DELAYS_SECONDS,
  nextAutomationFlowDeferral,
  runAutomationFlowJob,
  type AutomationFlowRunJob,
} from '../src/automation-flows-worker.ts';

const ORG_ID = '01900000-0000-7000-8000-000000000001';
const FLOW_ID = '01900000-0000-7000-8000-000000000010';
const EVENT_ID = '01900000-0000-7000-8000-000000000100';

const DEFERRED_RESULT: FlowDispatchResult = {
  runId: null,
  status: 'queued',
  reasonCode: 'CONCURRENCY_BUSY',
  deduplicated: false,
  stepsExecuted: 0,
  proposalsEnqueued: [],
  deferredConcurrency: true,
};

const BASE_EVENT_JOB: AutomationFlowRunJob = {
  orgId: ORG_ID,
  flowId: FLOW_ID,
  triggerEventId: EVENT_ID,
  triggerEventType: 'crm.deal.won',
  rawPayload: { dealId: '01900000-0000-7000-8000-000000000200' },
};

describe('automation-flows-worker concurrency deferral (#13610)', () => {
  it('computes bounded startAfter delays and distinct round-specific singletonKey tails before stopping', () => {
    let job: AutomationFlowRunJob = BASE_EVENT_JOB;
    const seenKeys = new Set<string>();
    const observedDelays: number[] = [];

    for (let attempt = 0; attempt < FLOW_CONCURRENCY_DEFER_DELAYS_SECONDS.length; attempt += 1) {
      const next = nextAutomationFlowDeferral(job, DEFERRED_RESULT);
      expect(next).not.toBeNull();
      expect(next!.data.deferAttempt).toBe(attempt + 1);
      expect(next!.keyTail).toBe(`${FLOW_ID}:${EVENT_ID}:defer:${attempt + 1}`);
      expect(seenKeys.has(next!.keyTail)).toBe(false);
      seenKeys.add(next!.keyTail);
      observedDelays.push(next!.startAfterSeconds);
      job = next!.data;
    }

    expect(observedDelays).toEqual([15, 30, 45, 60, 60]);
    expect(nextAutomationFlowDeferral(job, DEFERRED_RESULT)).toBeNull();
  });

  it('uses idempotencyKey in deferral keyTail when provided and returns null on non-deferred or scheduled jobs', () => {
    const customKeyJob: AutomationFlowRunJob = {
      ...BASE_EVENT_JOB,
      idempotencyKey: 'custom-event-key',
      deferAttempt: 2,
    };
    const next = nextAutomationFlowDeferral(customKeyJob, DEFERRED_RESULT);
    expect(next).toEqual({
      data: { ...customKeyJob, deferAttempt: 3 },
      keyTail: `${FLOW_ID}:custom-event-key:defer:3`,
      startAfterSeconds: 45,
    });

    const blockedResult: FlowDispatchResult = {
      runId: '01900000-0000-7000-8000-000000000300',
      status: 'blocked',
      reasonCode: 'RATE_LIMITED',
      deduplicated: false,
      stepsExecuted: 0,
      proposalsEnqueued: [],
    };
    expect(nextAutomationFlowDeferral(BASE_EVENT_JOB, blockedResult)).toBeNull();

    expect(
      nextAutomationFlowDeferral({ ...BASE_EVENT_JOB, deferOnConcurrencyCap: false }, DEFERRED_RESULT),
    ).toBeNull();

    expect(
      nextAutomationFlowDeferral(
        {
          ...BASE_EVENT_JOB,
          triggerEventType: 'finance.invoice.overdue',
          idempotencyKey: 'sched:bucket',
        },
        DEFERRED_RESULT,
      ),
    ).toBeNull();
  });

  it('clamps non-finite, negative, and fractional deferAttempt values safely', () => {
    expect(nextAutomationFlowDeferral({ ...BASE_EVENT_JOB, deferAttempt: -3 }, DEFERRED_RESULT)?.data.deferAttempt).toBe(1);
    expect(nextAutomationFlowDeferral({ ...BASE_EVENT_JOB, deferAttempt: Number.NaN }, DEFERRED_RESULT)?.data.deferAttempt).toBe(1);
    expect(nextAutomationFlowDeferral({ ...BASE_EVENT_JOB, deferAttempt: 2.9 }, DEFERRED_RESULT)?.data.deferAttempt).toBe(3);
    expect(nextAutomationFlowDeferral({ ...BASE_EVENT_JOB, deferAttempt: Number.POSITIVE_INFINITY }, DEFERRED_RESULT)).toBeNull();
  });

  it('passes deferOnConcurrencyCap=true only for bounded event jobs and false on final attempt or scheduled triggers', async () => {
    const execute = vi.fn().mockResolvedValue(DEFERRED_RESULT);
    const runtime = { execute } as unknown as Runtime;

    await runAutomationFlowJob({ runtime }, BASE_EVENT_JOB);
    expect(execute).toHaveBeenLastCalledWith(
      'kernel.flow.dispatch',
      expect.objectContaining({ deferOnConcurrencyCap: true, deferAiSteps: true }),
      expect.objectContaining({ orgId: ORG_ID }),
    );

    await runAutomationFlowJob({ runtime }, { ...BASE_EVENT_JOB, deferAttempt: FLOW_CONCURRENCY_DEFER_DELAYS_SECONDS.length });
    expect(execute).toHaveBeenLastCalledWith(
      'kernel.flow.dispatch',
      expect.objectContaining({ deferOnConcurrencyCap: false }),
      expect.objectContaining({ orgId: ORG_ID }),
    );

    await runAutomationFlowJob({ runtime }, { ...BASE_EVENT_JOB, deferOnConcurrencyCap: false });
    expect(execute).toHaveBeenLastCalledWith(
      'kernel.flow.dispatch',
      expect.objectContaining({ deferOnConcurrencyCap: false }),
      expect.objectContaining({ orgId: ORG_ID }),
    );

    await runAutomationFlowJob(
      { runtime },
      { ...BASE_EVENT_JOB, triggerEventType: 'schedule.cron', idempotencyKey: 'sched:cron:2026-12-29T09' },
    );
    expect(execute).toHaveBeenLastCalledWith(
      'kernel.flow.dispatch',
      expect.objectContaining({ deferOnConcurrencyCap: false }),
      expect.objectContaining({ orgId: ORG_ID }),
    );
  });
});
