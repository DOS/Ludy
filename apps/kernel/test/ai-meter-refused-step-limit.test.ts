// SPDX-License-Identifier: AGPL-3.0-only
// Per-org rate limit on refused ai_step writes (#7302): a budget-refused loop stops writing extra
// ai_step and audit_event rows past the per-org cap, while succeeded, unusable, cut_off and failed
// calls keep one row per call and other orgs stay unaffected.
import { AiBudgetExhaustedError, metered, withAiScope, type AiCall, type AiStep } from '@ludy/agent';
import type { MemberVyRuntime, Runtime, SystemActor, UserActor } from '@ludy/kernel-runtime';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_REFUSED_STEP_PER_MINUTE,
  guardAiMeter,
  memberMeter,
  memberVyRunMeter,
  systemMeter,
} from '../src/ai-meter.ts';
import { RateLimiter } from '../src/rate-limit.ts';

interface RecordedCommand {
  command: string;
  input: Record<string, unknown>;
  orgId: string;
}

function makeStubRuntime(admitAllowed: boolean) {
  const executed: RecordedCommand[] = [];
  const runtime = {
    execute: async (command: string, input: Record<string, unknown>, ctx: { orgId: string }) => {
      executed.push({ command, input, orgId: ctx.orgId });
      if (command.endsWith('.reserve') || command.endsWith('.reserve_member')) {
        return admitAllowed
          ? { allowed: true, reservationId: 'res-1' }
          : { allowed: false, scope: 'org', retryAt: null };
      }
      return { recorded: true, released: true };
    },
  } as unknown as Runtime;
  return { runtime, executed };
}

const memberActor: UserActor = { type: 'user', userId: 'user-1', aal: 'aal1' };
const systemActor: SystemActor = { type: 'system', component: 'test' };
const zeroUsage = { inputTokens: 0, outputTokens: 0 };

function stepCommands(executed: RecordedCommand[]): RecordedCommand[] {
  return executed.filter((e) => e.command === 'kernel.ai.step.record' || e.command === 'kernel.ai.step.record_member');
}

function makeCall(orgId: string): AiCall {
  return { feature: 'social.draft', module: 'social', orgId, agentId: null };
}

function makeStep(outcome: AiStep['outcome']): AiStep {
  return { outcome, usage: zeroUsage, modelId: null, requestId: null, promptHash: null, toolsetHash: null };
}

describe('ai_step refused-call per-org rate limit (#7302)', () => {
  it('caps refused step writes per org across systemMeter and memberMeter on the same Runtime', async () => {
    const { runtime, executed } = makeStubRuntime(false);

    // Exhaust the default per-org cap using memberMeter (new instance per request, as the API does).
    for (let i = 0; i < DEFAULT_REFUSED_STEP_PER_MINUTE + 4; i++) {
      const meter = i % 2 === 0 ? memberMeter(runtime, memberActor, {}) : systemMeter(runtime, {});
      await expect(
        withAiScope({ orgId: 'org-1', meter }, () =>
          metered('social.draft', async () => ({ usage: zeroUsage })),
        ),
      ).rejects.toBeInstanceOf(AiBudgetExhaustedError);
    }

    const org1Steps = stepCommands(executed).filter((e) => e.orgId === 'org-1');
    expect(org1Steps).toHaveLength(DEFAULT_REFUSED_STEP_PER_MINUTE);
    expect(org1Steps.every((e) => e.input.outcome === 'refused')).toBe(true);

    // Another org on the same Runtime still records its own refused steps.
    await expect(
      withAiScope({ orgId: 'org-2', meter: memberMeter(runtime, memberActor, {}) }, () =>
        metered('social.draft', async () => ({ usage: zeroUsage })),
      ),
    ).rejects.toBeInstanceOf(AiBudgetExhaustedError);
    expect(stepCommands(executed).filter((e) => e.orgId === 'org-2')).toHaveLength(1);
  });

  it('resumes recording refused steps once the token bucket refills', async () => {
    let now = 1_000_000;
    const limiter = new RateLimiter({ perMinute: 2, now: () => now });
    const { runtime, executed } = makeStubRuntime(false);
    const meter = systemMeter(runtime, { refusedStepLimiter: limiter });

    for (let i = 0; i < 4; i++) {
      await expect(
        withAiScope({ orgId: 'org-1', meter }, () =>
          metered('social.draft', async () => ({ usage: zeroUsage })),
        ),
      ).rejects.toBeInstanceOf(AiBudgetExhaustedError);
    }
    expect(stepCommands(executed)).toHaveLength(2);

    // Advance 30 seconds: at 2/min, 1 token refills.
    now += 30_000;
    await expect(
      withAiScope({ orgId: 'org-1', meter }, () =>
        metered('social.draft', async () => ({ usage: zeroUsage })),
      ),
    ).rejects.toBeInstanceOf(AiBudgetExhaustedError);
    expect(stepCommands(executed)).toHaveLength(3);
  });

  it('never drops or charges succeeded, unusable, cut_off or failed steps', async () => {
    const now = 1_000_000;
    const limiter = new RateLimiter({ perMinute: 1, now: () => now });
    const { runtime, executed } = makeStubRuntime(true);
    const meter = systemMeter(runtime, { refusedStepLimiter: limiter });
    const call = makeCall('org-1');

    // Non-refused steps do not consume the refused bucket.
    for (const outcome of ['succeeded', 'unusable', 'cut_off', 'failed'] as const) {
      await meter.step?.(call, makeStep(outcome));
    }
    expect(stepCommands(executed)).toHaveLength(4);

    // First refused step is still allowed; second is skipped.
    await meter.step?.(call, makeStep('refused'));
    await meter.step?.(call, makeStep('refused'));
    expect(stepCommands(executed)).toHaveLength(5);

    // Even with the refused bucket empty, all non-refused outcomes still record 1:1.
    for (const outcome of ['succeeded', 'unusable', 'cut_off', 'failed'] as const) {
      await meter.step?.(call, makeStep(outcome));
    }
    expect(stepCommands(executed)).toHaveLength(9);
  });

  it('applies the per-org cap in memberVyRunMeter and through guardAiMeter', async () => {
    const now = 1_000_000;
    const limiter = new RateLimiter({ perMinute: 2, now: () => now });
    const { runtime, executed } = makeStubRuntime(false);
    const vy = { query: async () => ({}) } as unknown as MemberVyRuntime;
    const base = memberVyRunMeter({
      runtime,
      vy,
      actor: systemActor,
      orgId: 'org-vy',
      agentId: 'agent-1',
      refusedStepLimiter: limiter,
    });
    const guarded = guardAiMeter(base, {
      isStopped: async () => false,
      stoppedError: () => new Error('stopped'),
    });

    for (let i = 0; i < 5; i++) {
      await expect(
        withAiScope({ orgId: 'org-vy', meter: guarded }, () =>
          metered('notes.summary', async () => ({ usage: zeroUsage })),
        ),
      ).rejects.toBeInstanceOf(AiBudgetExhaustedError);
    }
    expect(stepCommands(executed)).toHaveLength(2);

    // Non-refused step on the same guarded meter still records.
    await guarded.step?.(makeCall('org-vy'), makeStep('failed'));
    expect(stepCommands(executed)).toHaveLength(3);
  });
});
