// SPDX-License-Identifier: AGPL-3.0-only
// The kernel's AiMeter (#2382): what @ludy/agent's metered() asks before a model call and tells after it, answered by
// the database (packages/kernel/src/ai-budget.ts). Two authorities, since the API cannot enter the system context: the
// worker's calls run as the system (an extraction), the API's as the member who asked (a draft, a rewrite, a booking
// suggestion). Both write the same rows, ids and counts only: the tokens the provider reported and the estimated cost.
//
// A refused check throws AiBudgetExhaustedError; the caller turns it into "Vy đã hết ngân sách tháng này" (the API) or
// keeps the work for later (the worker). A failure to ask the database is the caller's to handle too: the call is not
// made, since an unmetered call is worse than a retried one.
import { AiBudgetExhaustedError, aiCost, projectedUsage, type AiCall, type AiMeter, type AiStep, type AiUsage } from '@ludy/agent';
import type { AiBudgetReserve, BillingSnapshotPort } from '@ludy/kernel';
import { DomainError, type MemberVyRuntime, type Runtime, type SystemActor, type UserActor } from '@ludy/kernel-runtime';
import { RateLimiter } from './rate-limit.ts';

// Per-org cap on refused ai_step writes in this process (#7302): a budget-refused call makes no LLM request and
// already writes an audit_event row on admit(), so skipping refused ledger rows past this rate stops a refused loop
// from flooding ai_step and audit_event while keeping succeeded, unusable, cut_off and failed calls 1:1.
export const DEFAULT_REFUSED_STEP_PER_MINUTE = 5;

const refusedStepLimiters = new WeakMap<Runtime, RateLimiter>();

function refusedStepLimiterFor(runtime: Runtime): RateLimiter {
  let limiter = refusedStepLimiters.get(runtime);
  if (!limiter) {
    limiter = new RateLimiter({ perMinute: DEFAULT_REFUSED_STEP_PER_MINUTE });
    refusedStepLimiters.set(runtime, limiter);
  }
  return limiter;
}

// The input of kernel.ai.step.record: the call's row in the per-call ledger (#7279), ids, counts and fixed codes only.
function stepInput(call: AiCall, step: AiStep, price: AiPrice | undefined, agentId: string | null) {
  return {
    feature: call.feature,
    module: call.module,
    agentId,
    memberRunId: call.memberRunId ?? null,
    outcome: step.outcome,
    inputTokens: step.usage.inputTokens,
    outputTokens: step.usage.outputTokens,
    audioSeconds: step.usage.audioSeconds ?? null,
    cost: aiCost([step.usage], price),
    modelId: step.modelId,
    gatewayRequestId: step.requestId,
    promptHash: step.promptHash,
    toolsetHash: step.toolsetHash,
  };
}

export interface AiPrice {
  inputPerMTok: string;
  outputPerMTok: string;
  audioPerMinute?: string | undefined;
}

export interface MeterOptions {
  // The price of one million input and output tokens, in the deployment's unit (AI_PRICE_*). Without it a call costs 0:
  // it is still counted, but no budget can be spent.
  price?: AiPrice | undefined;
  // The monthly budget an org with none of its own gets (AI_DEFAULT_MONTHLY_BUDGET), or null for none.
  defaultMonthlyBudget?: string | null | undefined;
  // Optional per-org rate limiter for refused ai_step writes (#7302); defaults to a per-Runtime limiter.
  refusedStepLimiter?: RateLimiter | undefined;
  // Server-side Billing snapshot port warmed before entering DB admission/record transactions (#12738 Slice 1B).
  billingSnapshot?: BillingSnapshotPort | undefined;
}

type Authority = { kind: 'system' } | { kind: 'member'; actor: UserActor };

class RuntimeMeter implements AiMeter {
  private readonly runtime: Runtime;
  private readonly authority: Authority;
  private readonly options: MeterOptions;
  private readonly refusedStepLimiter: RateLimiter;

  constructor(runtime: Runtime, authority: Authority, options: MeterOptions) {
    this.runtime = runtime;
    this.authority = authority;
    this.options = options;
    this.refusedStepLimiter = options.refusedStepLimiter ?? refusedStepLimiterFor(runtime);
  }

  private as(orgId: string) {
    return this.authority.kind === 'system' ? { actor: { type: 'system' as const, component: 'kernel.ai_meter' }, orgId } : { actor: this.authority.actor, orgId };
  }

  // What the budget check is asked: the caller's expected usage, else the default projection of a text call (#5823), priced; '0' for a call on its own rule or with no price set.
  private projectedCost(call: AiCall): string {
    const usage = projectedUsage(call);
    return usage ? aiCost([usage], this.options.price) : '0';
  }

  private async warmBillingSnapshot(orgId: string): Promise<void> {
    if (!this.options.billingSnapshot) return;
    await this.options.billingSnapshot(orgId).catch(() => undefined);
  }

  private async reserveMemberVy(call: AiCall, projected: string): Promise<string> {
    if (this.authority.kind !== 'member') throw new Error('a member Vy call needs the member as the meter authority');
    await this.warmBillingSnapshot(call.orgId);
    const answer = await this.runtime.execute<AiBudgetReserve>(
      'kernel.member_vy.meter.reserve',
      /^0+(?:\.0+)?$/.test(projected) ? { feature: call.feature } : { feature: call.feature, projectedCost: projected },
      this.as(call.orgId),
    );
    if (!answer.allowed) throw new AiBudgetExhaustedError(answer.scope, answer.retryAt);
    return answer.reservationId;
  }

  async admit(call: AiCall): Promise<string> {
    const projected = this.projectedCost(call);
    if (call.memberRunId != null) return this.reserveMemberVy(call, projected);
    await this.warmBillingSnapshot(call.orgId);
    const answer = await this.runtime.execute<AiBudgetReserve>(
      this.authority.kind === 'system' ? 'kernel.ai.budget.reserve' : 'kernel.ai.budget.reserve_member',
      {
        module: call.module,
        agentId: call.agentId,
        feature: call.feature,
        projectedCost: projected,
        ...(this.authority.kind === 'system' && this.options.defaultMonthlyBudget
          ? { defaultMonthlyBudget: this.options.defaultMonthlyBudget }
          : {}),
      },
      this.as(call.orgId),
    );
    if (!answer.allowed) throw new AiBudgetExhaustedError(answer.scope, answer.retryAt);
    return answer.reservationId;
  }

  async record(call: AiCall, usage: AiUsage, reservationId?: string): Promise<void> {
    await this.warmBillingSnapshot(call.orgId);
    if (call.memberRunId != null) {
      await this.runtime.execute(
        'kernel.member_vy.meter.record',
        {
          feature: call.feature,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          cost: aiCost([usage], this.options.price),
          ...(reservationId ? { reservationId } : {}),
        },
        this.as(call.orgId),
      );
      return;
    }
    await this.runtime.execute(
      this.authority.kind === 'system' ? 'kernel.ai.usage.record' : 'kernel.ai.usage.record_member',
      {
        feature: call.feature,
        module: call.module,
        agentId: call.agentId,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cost: aiCost([usage], this.options.price),
        ...(reservationId ? { reservationId } : {}),
      },
      this.as(call.orgId),
    );
  }

  async step(call: AiCall, step: AiStep): Promise<void> {
    if (step.outcome === 'refused' && !this.refusedStepLimiter.take(call.orgId).allowed) {
      return;
    }
    await this.runtime.execute(
      this.authority.kind === 'system' ? 'kernel.ai.step.record' : 'kernel.ai.step.record_member',
      stepInput(call, step, this.options.price, call.agentId),
      this.as(call.orgId),
    );
  }

  async release(call: AiCall, reservationId: string): Promise<void> {
    if (call.memberRunId != null) {
      await this.runtime.execute('kernel.member_vy.meter.release', { reservationId }, this.as(call.orgId));
      return;
    }
    await this.runtime.execute(
      this.authority.kind === 'system' ? 'kernel.ai.budget.release' : 'kernel.ai.budget.release_member',
      { reservationId },
      this.as(call.orgId),
    );
  }
}

// The meter for a member's background Vy worker run (transcribe, live notes): re-checks run & kill switches in member_vy
// context and reserves/records/releases against the org/module/agent budget as system.
export function memberVyRunMeter(params: {
  runtime: Runtime;
  vy: MemberVyRuntime;
  actor: SystemActor;
  orgId: string;
  agentId: string;
  price?: AiPrice | undefined;
  refusedStepLimiter?: RateLimiter | undefined;
  billingSnapshot?: BillingSnapshotPort | undefined;
}): AiMeter {
  const refusedStepLimiter = params.refusedStepLimiter ?? refusedStepLimiterFor(params.runtime);
  const warmSnapshot = async () => {
    if (!params.billingSnapshot) return;
    await params.billingSnapshot(params.orgId).catch(() => undefined);
  };
  return {
    admit: async (call: AiCall): Promise<string> => {
      await warmSnapshot();
      const usage = projectedUsage(call);
      const projected = usage ? aiCost([usage], params.price) : '0';
      // Reserve first under lockAiBudgetOrg so commercial ceiling enforcement runs (and any stale
      // DEPLOYMENT_DEFAULT_SETTER org row is disarmed) before enter_member_vy_context runs run.check.
      const reserved = await params.runtime.execute<AiBudgetReserve>(
        'kernel.ai.budget.reserve',
        { module: call.module, agentId: params.agentId, feature: call.feature, projectedCost: projected },
        { actor: params.actor, orgId: params.orgId },
      );
      if (!reserved.allowed) throw new AiBudgetExhaustedError(reserved.scope, reserved.retryAt);
      try {
        // projected is already held in ai_budget_reservation; run.check re-verifies member_vy entry, kill switches, and run liveness.
        await params.vy.query('kernel.member_vy.run.check', {});
      } catch (error: unknown) {
        await params.runtime
          .execute('kernel.ai.budget.release', { reservationId: reserved.reservationId }, { actor: params.actor, orgId: params.orgId })
          .catch(() => undefined);
        if (error instanceof DomainError && error.code === 'BUDGET_EXHAUSTED') {
          throw new AiBudgetExhaustedError('module', null);
        }
        throw error;
      }
      return reserved.reservationId;
    },
    record: async (call: AiCall, usage: AiUsage, reservationId?: string): Promise<void> => {
      await warmSnapshot();
      await params.runtime.execute(
        'kernel.ai.usage.record',
        {
          feature: call.feature,
          module: call.module,
          agentId: params.agentId,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          cost: aiCost([usage], params.price),
          ...(reservationId ? { reservationId } : {}),
        },
        { actor: params.actor, orgId: params.orgId },
      );
    },
    // The actor is the system's (its type says so): the system command is the right door, and the member-owned run is named by the call, which the member's own meters write through record_member.
    step: async (call: AiCall, step: AiStep): Promise<void> => {
      if (step.outcome === 'refused' && !refusedStepLimiter.take(params.orgId).allowed) {
        return;
      }
      await params.runtime.execute('kernel.ai.step.record', stepInput(call, step, params.price, params.agentId), { actor: params.actor, orgId: params.orgId });
    },
    release: async (_call: AiCall, reservationId: string): Promise<void> => {
      await params.runtime.execute(
        'kernel.ai.budget.release',
        { reservationId },
        { actor: params.actor, orgId: params.orgId },
      );
    },
  };
}

// Wraps an AiMeter with a live kill-switch guard, forwarding reservation IDs and releasing best-effort if stopped right after admit.
export function guardAiMeter(
  baseMeter: AiMeter,
  options: {
    isStopped: () => Promise<boolean>;
    stoppedError: () => Error;
    checkStoppedAfterAdmit?: boolean;
    onAdmitRejected?: () => void;
  },
): AiMeter {
  const baseRelease = baseMeter.release;
  const baseStep = baseMeter.step;
  return {
    admit: async (call) => {
      try {
        if (await options.isStopped()) {
          throw options.stoppedError();
        }
        const admitted = await baseMeter.admit(call);
        if (options.checkStoppedAfterAdmit) {
          try {
            if (await options.isStopped()) {
              throw options.stoppedError();
            }
          } catch (stopError: unknown) {
            if (typeof admitted === 'string' && baseRelease) {
              await baseRelease.call(baseMeter, call, admitted).catch((releaseError: unknown) => {
                console.error(
                  '[ai-meter] could not release reservation after kill switch',
                  releaseError instanceof Error ? releaseError.name : typeof releaseError,
                );
              });
            }
            throw stopError;
          }
        }
        return admitted;
      } catch (error: unknown) {
        options.onAdmitRejected?.();
        throw error;
      }
    },
    record: (call, usage, reservationId) => baseMeter.record(call, usage, reservationId),
    ...(baseStep ? { step: (call: AiCall, step: AiStep) => baseStep.call(baseMeter, call, step) } : {}),
    ...(baseRelease
      ? { release: (call: AiCall, reservationId: string) => baseRelease.call(baseMeter, call, reservationId) }
      : {}),
  };
}

// The meter for the worker's calls, as the system.
export function systemMeter(runtime: Runtime, options: MeterOptions): AiMeter {
  return new RuntimeMeter(runtime, { kind: 'system' }, options);
}

// The meter for an API request's calls, as the member who made it.
export function memberMeter(runtime: Runtime, actor: UserActor, options: MeterOptions): AiMeter {
  return new RuntimeMeter(runtime, { kind: 'member', actor }, options);
}
