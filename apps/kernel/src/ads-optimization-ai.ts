// SPDX-License-Identifier: AGPL-3.0-only
// Kernel orchestration for Uy AI Ads Autopilot Slice 2 (#13467, Epic #13363):
// CPA/ROAS optimization loop, creative fatigue detection, and 1-tap human-in-the-loop VND proposals.
//
// Execution flow (Owner Decision A2):
//   1. Reads org-scoped account, guardrails, spend caps, kill switch, live launches, and daily
//      metrics via `runtime.query('ads.optimization.source', ...)`.
//   2. Runs deterministic `decimal.js` evaluation (`evaluateAdsOptimizationMetrics`), 100% functional
//      with AI off; computes all CPA/ROAS/CTR decay/frequency metrics, action kinds, budgets, and VND impacts.
//   3. When `mode === 'auto'`, proposals exist, AI is configured, and kill switches are off, optionally
//      runs metered `ads.optimization_proposals` enrichment to refine Vietnamese/English rationales and
//      creative refresh wording (strictly grounded; AI can never alter action kinds, budgets, or VND figures).
//   4. Persists the safe internal evaluation snapshot idempotently via
//      `runtime.execute('ads.optimization.record_snapshot', ...)` for owner/admin/system callers (members
//      receive an ephemeral cap-free evaluation without overwriting the org snapshot), with zero external
//      ad platform calls and zero auto-spend or live mutation.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  evaluateAdsOptimizationMetrics,
  type AdsOptimizationAgentInput,
  type AdsOptimizationCheckResult,
} from '@ludy/agent';
import type {
  AdsOptimizationAiState,
  AdsOptimizationEvaluateInput,
  AdsOptimizationEvaluationView,
} from '@ludy/kernel-contract';
import { DomainError, type Actor, type Runtime } from '@ludy/kernel-runtime';
import type { AdsOptimizationSource } from '@ludy/mod-ads';

export interface AdsOptimizationDeps {
  runtime: Runtime;
  analyze?: ((input: AdsOptimizationAgentInput) => Promise<AdsOptimizationCheckResult>) | undefined;
  takeDraft?:
    | (() => { allowed: true; release: () => void } | { allowed: false; retryAfterSeconds?: number; reason?: string })
    | undefined;
}

export async function runAdsOptimizationEvaluation(
  deps: AdsOptimizationDeps,
  scope: { orgId: string; actor: Actor },
  input: AdsOptimizationEvaluateInput,
): Promise<AdsOptimizationEvaluationView> {
  const source = await deps.runtime.query<AdsOptimizationSource>(
    'ads.optimization.source',
    {
      adAccountId: input.adAccountId,
      ...(input.windowDays !== undefined ? { windowDays: input.windowDays } : {}),
      ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
    },
    scope,
  );

  // Replay completed idempotent evaluation BEFORE running metrics or calling AI.
  if (source.existingSnapshot) {
    return source.existingSnapshot;
  }

  const deterministic = evaluateAdsOptimizationMetrics({
    adAccountId: source.adAccountId,
    adAccountName: source.adAccountName,
    provider: source.provider,
    currency: source.currency,
    windowDays: source.windowDays,
    windowFrom: source.windowFrom,
    windowTo: source.windowTo,
    language: input.language,
    guardrails: source.guardrails,
    writeEnabled: source.writeEnabled,
    accountWriteEnabled: source.accountWriteEnabled,
    launchesBlocked: source.launchesBlocked,
    canSeeCaps: source.canSeeCaps,
    orgDailyCaps: source.orgDailyCaps,
    orgMonthlyCaps: source.orgMonthlyCaps,
    hasConversionTracking: source.hasConversionTracking,
    syncStale: source.syncStale,
    campaigns: source.campaigns,
  });

  let aiState: AdsOptimizationAiState = 'deterministic';
  let deterministicFallback = true;
  let uySummary = deterministic.uySummary;
  let proposals = deterministic.proposals;

  if (input.mode === 'auto' && deterministic.proposals.length > 0) {
    if (!deps.analyze) {
      aiState = 'ai_off';
    } else if (source.aiPaused) {
      aiState = 'paused';
    } else {
      const ticket = deps.takeDraft ? deps.takeDraft() : null;
      if (ticket && !ticket.allowed) {
        aiState = 'busy';
      } else {
        try {
          const checked = await deps.analyze({
            language: input.language,
            provider: source.provider,
            currency: source.currency,
            windowDays: source.windowDays,
            adAccountName: source.adAccountName,
            guardrails: source.guardrails,
            summary: deterministic.summary,
            proposals: deterministic.proposals,
          });
          if (checked.kind === 'ok') {
            uySummary = checked.output.uySummary;
            const byKey = new Map(checked.output.proposals.map((p) => [p.proposalKey, p]));
            proposals = deterministic.proposals.map((p) => {
              const aiItem = byKey.get(p.proposalKey);
              if (!aiItem) return p;
              return {
                ...p,
                rationale: aiItem.rationale,
                ...(p.actionKind === 'rotate_creative' &&
                aiItem.creativeRefreshVariants &&
                aiItem.creativeRefreshVariants.length > 0
                  ? { creativeRefreshVariants: aiItem.creativeRefreshVariants }
                  : {}),
              };
            });
            aiState = 'ok';
            deterministicFallback = false;
          } else {
            aiState = 'refused';
          }
        } catch (error) {
          if (error instanceof AiMeterMissingError) {
            throw error;
          }
          if (error instanceof AiBudgetExhaustedError) {
            aiState = 'budget';
          } else {
            aiState = 'busy';
          }
        } finally {
          if (ticket?.allowed) ticket.release();
        }
      }
    }
  } else if (input.mode === 'auto' && deterministic.proposals.length === 0) {
    aiState = !deps.analyze ? 'ai_off' : source.aiPaused ? 'paused' : 'deterministic';
  }

  const snapshot: AdsOptimizationEvaluationView = {
    adAccountId: source.adAccountId,
    adAccountName: source.adAccountName,
    provider: source.provider,
    currency: source.currency,
    windowDays: source.windowDays,
    windowFrom: source.windowFrom,
    windowTo: source.windowTo,
    windowKey: deterministic.windowKey,
    aiState,
    deterministicFallback,
    tainted: true,
    evaluatedAt: new Date().toISOString(),
    uySummary,
    guardrails: source.guardrails,
    summary: deterministic.summary,
    campaigns: deterministic.campaigns,
    proposals,
  };

  // Members cannot view org spend caps and must not overwrite the owner/admin cap-clamped snapshot.
  if (!source.canSeeCaps) {
    return snapshot;
  }

  try {
    return await deps.runtime.execute<AdsOptimizationEvaluationView>(
      'ads.optimization.record_snapshot',
      { adAccountId: source.adAccountId, snapshot },
      {
        orgId: scope.orgId,
        actor: scope.actor,
        idempotencyKey: input.idempotencyKey,
      },
    );
  } catch (error: unknown) {
    // Handle concurrent duplicate evaluation with the same idempotencyKey whose evaluatedAt/AI text differs.
    if (input.idempotencyKey && error instanceof DomainError && error.code === 'IDEMPOTENCY_MISMATCH') {
      const replay = await deps.runtime.query<AdsOptimizationSource>(
        'ads.optimization.source',
        {
          adAccountId: input.adAccountId,
          ...(input.windowDays !== undefined ? { windowDays: input.windowDays } : {}),
          idempotencyKey: input.idempotencyKey,
        },
        scope,
      );
      if (replay.existingSnapshot) {
        return replay.existingSnapshot;
      }
    }
    throw error;
  }
}
