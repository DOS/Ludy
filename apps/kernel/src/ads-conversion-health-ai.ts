// SPDX-License-Identifier: AGPL-3.0-only
// Kernel orchestration for Uy's Conversion API Signal-Health Advisor (#13108, Wave J1).
// Reads zero-PII aggregate health + AI pause gate via `ads.conversion.health_advisor_source`,
// calls the metered Uy analyzer when AI is configured and unpaused, and falls back deterministically
// whenever AI is off, paused, over budget, busy, or produces unsafe/ungrounded output.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  buildDeterministicConversionHealthAdvice,
  type AdsConversionHealthAdvisorInput,
  type AdsConversionHealthCheckResult,
} from '@ludy/agent';
import type {
  AdsConversionAdvisorAiState,
  AdsConversionAdvisorInput,
  AdsConversionAdvisorResult,
} from '@ludy/kernel-contract';
import type { Actor, Runtime } from '@ludy/kernel-runtime';
import type { AdsConversionHealthAdvisorSource } from '@ludy/mod-ads';

export interface AdsConversionAdvisorDeps {
  runtime: Runtime;
  analyze?: ((input: AdsConversionHealthAdvisorInput) => Promise<AdsConversionHealthCheckResult>) | undefined;
  takeDraft?:
    | (() => { allowed: true; release: () => void } | { allowed: false; retryAfterSeconds?: number; reason?: string })
    | undefined;
}

export async function runAdsConversionHealthAdvisor(
  deps: AdsConversionAdvisorDeps,
  scope: { orgId: string; actor: Actor },
  input: AdsConversionAdvisorInput,
): Promise<AdsConversionAdvisorResult> {
  const language: 'vi' | 'en' = input.language ?? 'vi';
  const source = await deps.runtime.query<AdsConversionHealthAdvisorSource>(
    'ads.conversion.health_advisor_source',
    { days: input.days },
    scope,
  );
  const { health, aiPaused, canInvokeAi } = source;

  const advisorInput: AdsConversionHealthAdvisorInput = {
    days: health.days,
    language,
    totalDestinations: health.totalDestinations,
    activeDestinations: health.activeDestinations,
    totalEvents: health.totalEvents,
    sentEvents: health.sentEvents,
    queuedEvents: health.queuedEvents,
    failedEvents: health.failedEvents,
    skippedNoConsentEvents: health.skippedNoConsentEvents,
    deliveryRatePct: health.deliveryRatePct,
    emailCoveragePct: health.emailCoveragePct,
    phoneCoveragePct: health.phoneCoveragePct,
    clickIdCoveragePct: health.clickIdCoveragePct,
    emqScorePct: health.emqScorePct,
    destinations: health.destinations,
  };

  const deterministic = buildDeterministicConversionHealthAdvice(advisorInput);
  const nowIso = new Date().toISOString();

  if (health.totalDestinations === 0) {
    return {
      days: health.days,
      aiState: 'empty',
      summary: deterministic.summary,
      recommendations: deterministic.recommendations,
      deterministicFallback: true,
      generatedAt: nowIso,
    };
  }

  if (!deps.analyze || !canInvokeAi) {
    return {
      days: health.days,
      aiState: 'ai_off',
      summary: deterministic.summary,
      recommendations: deterministic.recommendations,
      deterministicFallback: true,
      generatedAt: nowIso,
    };
  }

  if (aiPaused) {
    return {
      days: health.days,
      aiState: 'paused',
      summary: deterministic.summary,
      recommendations: deterministic.recommendations,
      deterministicFallback: true,
      generatedAt: nowIso,
    };
  }

  const ticket = deps.takeDraft ? deps.takeDraft() : null;
  if (ticket && !ticket.allowed) {
    return {
      days: health.days,
      aiState: 'busy',
      summary: deterministic.summary,
      recommendations: deterministic.recommendations,
      deterministicFallback: true,
      generatedAt: nowIso,
    };
  }

  let aiState: AdsConversionAdvisorAiState = 'ok';
  try {
    const checked = await deps.analyze(advisorInput);
    if (checked.kind === 'ok') {
      return {
        days: health.days,
        aiState: 'ok',
        summary: checked.advice.summary,
        recommendations: checked.advice.recommendations,
        deterministicFallback: false,
        generatedAt: nowIso,
      };
    }
    aiState = 'refused';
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

  return {
    days: health.days,
    aiState,
    summary: deterministic.summary,
    recommendations: deterministic.recommendations,
    deterministicFallback: true,
    generatedAt: nowIso,
  };
}
