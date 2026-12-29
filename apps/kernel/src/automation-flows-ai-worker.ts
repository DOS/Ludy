// SPDX-License-Identifier: AGPL-3.0-only
// Provider:ai worker handler for Ludy Flows metered AI steps
// (#13534, Refs #13365, docs/plan/ludy-flows.md §5).
// Runs exclusively in QUEUES.automationFlowAi (egress: ['provider:ai']), checks 4-level kill switches
// via kernel.flow.ai_preflight, enters withAiScope({ orgId, agentId, meter, onStepRecorded }),
// executes zero-tool FlowAiRunner, degrades cleanly to deterministic fallbacks when AI is off/kill-switched/
// out-of-budget/confidential, records ai_step_id and token counts via kernel.flow.record_ai_step,
// and hands continuation back to QUEUES.automationFlowRun.
import {
  AiBudgetExhaustedError,
  runFlowAiDeterministicFallback,
  withAiScope,
  type AiMeter,
  type FlowAiRunner,
  type FlowAiStepOutputData,
  type FlowAiStepRequest,
} from '@ludy/agent';
import type { FlowTriggerEvent } from '@ludy/kernel-contract';
import type { FlowAiPreflightResult, FlowRecordAiStepResult } from '@ludy/kernel';
import type { Runtime } from '@ludy/kernel-runtime';
import type { AutomationFlowRunJob } from './automation-flows-worker.ts';

const ACTOR = { type: 'system' as const, component: 'kernel.flows.ai' };

export interface AutomationFlowAiJob {
  readonly orgId: string;
  readonly flowId: string;
  readonly runId: string;
  readonly stepIndex: number;
  readonly idempotencyKey: string;
  readonly triggerEventId: string;
  readonly triggerEventType: FlowTriggerEvent;
  readonly rawPayload: Record<string, unknown>;
  readonly triggerActorUserId?: string | null;
}

export interface AutomationFlowAiResult {
  readonly resume: boolean;
  readonly dispatchJob?: AutomationFlowRunJob;
  readonly executionMode?: 'ai_executed' | 'ai_fallback' | 'skipped';
  readonly aiStepId?: string | null;
  readonly reasonCode?: string | null;
}

function outputToSummary(output: FlowAiStepOutputData): Record<string, unknown> {
  return { ...output } as Record<string, unknown>;
}

export async function runAutomationFlowAiJob(
  deps: {
    readonly runtime: Runtime;
    readonly flowAiRunner: FlowAiRunner | null;
    readonly aiMeter: AiMeter;
  },
  job: AutomationFlowAiJob,
): Promise<AutomationFlowAiResult> {
  const preflight = await deps.runtime.execute<FlowAiPreflightResult>(
    'kernel.flow.ai_preflight',
    {
      runId: job.runId,
      stepIndex: job.stepIndex,
      rawPayload: job.rawPayload,
    },
    { actor: ACTOR, orgId: job.orgId },
  );

  if (!preflight.proceed) {
    if (preflight.resumeDispatch) {
      return {
        resume: true,
        reasonCode: preflight.reasonCode,
        dispatchJob: {
          orgId: job.orgId,
          flowId: preflight.resumeDispatch.flowId,
          triggerEventId: preflight.resumeDispatch.triggerEventId,
          triggerEventType: preflight.resumeDispatch.triggerEventType,
          rawPayload: job.rawPayload,
          triggerActorUserId: job.triggerActorUserId ?? null,
          idempotencyKey: preflight.resumeDispatch.idempotencyKey,
        },
      };
    }
    return { resume: false, reasonCode: preflight.reasonCode };
  }

  const request = preflight.request as FlowAiStepRequest;

  const degrade = (reasonCode: string): {
    executionMode: 'ai_fallback' | 'skipped';
    status: 'succeeded' | 'skipped';
    taintedOutput: boolean;
    outputSummary: Record<string, unknown>;
    tokensIn: number;
    tokensOut: number;
    errorCode: string;
    stopRun: boolean;
  } => {
    if (preflight.onAiUnavailable === 'use_deterministic_fallback') {
      const fb = runFlowAiDeterministicFallback(request, reasonCode);
      return {
        executionMode: 'ai_fallback',
        status: 'succeeded',
        taintedOutput: preflight.fallbackTainted,
        outputSummary: outputToSummary(fb.output),
        tokensIn: 0,
        tokensOut: 0,
        errorCode: reasonCode,
        stopRun: false,
      };
    }
    return {
      executionMode: 'skipped',
      status: 'skipped',
      taintedOutput: false,
      outputSummary: {},
      tokensIn: 0,
      tokensOut: 0,
      errorCode: reasonCode,
      stopRun: preflight.onAiUnavailable === 'stop_run',
    };
  };

  let recordedAiStepId: string | null = null;
  let outcome: {
    executionMode: 'ai_executed' | 'ai_fallback' | 'skipped';
    status: 'succeeded' | 'skipped';
    taintedOutput: boolean;
    outputSummary: Record<string, unknown>;
    tokensIn: number;
    tokensOut: number;
    errorCode: string | null;
    stopRun: boolean;
  };

  if (preflight.confidentialBlocked) {
    outcome = degrade('CONFIDENTIAL_AI_BLOCKED');
  } else if (preflight.autoDraftBlocked) {
    outcome = degrade('AUTO_DRAFT_OFF');
  } else if (preflight.entitlementBlocked) {
    outcome = degrade('COWORKER_NOT_ENTITLED');
  } else if (preflight.killSwitchBlocked) {
    outcome = degrade('AI_KILL_SWITCH');
  } else if (!deps.flowAiRunner) {
    outcome = degrade('AI_OFF');
  } else {
    try {
      const runner = deps.flowAiRunner;
      const aiRes = await withAiScope(
        {
          orgId: job.orgId,
          ...(preflight.resolvedAgentId ? { agentId: preflight.resolvedAgentId } : {}),
          ...(preflight.effectiveModule ? { moduleOverride: preflight.effectiveModule } : {}),
          meter: deps.aiMeter,
          onStepRecorded: (stepId) => {
            recordedAiStepId = stepId;
          },
        },
        () => runner.executeStep(request),
      );
      if (aiRes.mode === 'ai_fallback' && preflight.onAiUnavailable !== 'use_deterministic_fallback') {
        outcome = {
          executionMode: 'skipped',
          status: 'skipped',
          taintedOutput: false,
          outputSummary: {},
          tokensIn: aiRes.tokensIn,
          tokensOut: aiRes.tokensOut,
          errorCode: aiRes.reasonCode ?? 'AI_UNAVAILABLE',
          stopRun: preflight.onAiUnavailable === 'stop_run',
        };
      } else {
        outcome = {
          executionMode: aiRes.mode,
          status: 'succeeded',
          taintedOutput:
            aiRes.mode === 'ai_fallback' ? aiRes.tainted || preflight.fallbackTainted : aiRes.tainted,
          outputSummary: outputToSummary(aiRes.output),
          tokensIn: aiRes.tokensIn,
          tokensOut: aiRes.tokensOut,
          errorCode: aiRes.reasonCode,
          stopRun: false,
        };
      }
    } catch (err) {
      if (err instanceof AiBudgetExhaustedError) {
        outcome = degrade('AI_BUDGET_EXHAUSTED');
      } else {
        // Degrade cleanly on provider timeouts, network failures, or transient AI gateway errors
        // so flows configured with use_deterministic_fallback never stall in waiting_ai.
        outcome = degrade('AI_PROVIDER_ERROR');
      }
    }
  }

  const outputSummaryWithSeq =
    outcome.status === 'succeeded' &&
    typeof preflight.sourceMessageSeq === 'number' &&
    preflight.sourceMessageSeq > 0
      ? { ...outcome.outputSummary, sourceMessageSeq: preflight.sourceMessageSeq }
      : outcome.outputSummary;

  const recorded = await deps.runtime.execute<FlowRecordAiStepResult>(
    'kernel.flow.record_ai_step',
    {
      runId: job.runId,
      stepIndex: job.stepIndex,
      executionMode: outcome.executionMode,
      status: outcome.status,
      taintedOutput: outcome.taintedOutput,
      aiStepId: recordedAiStepId,
      outputSummary: outputSummaryWithSeq,
      tokensIn: outcome.tokensIn,
      tokensOut: outcome.tokensOut,
      errorCode: outcome.errorCode,
      stopRun: outcome.stopRun,
      confidential: preflight.confidentialBlocked === true,
      claimStartedAt: preflight.claimStartedAt,
    },
    { actor: ACTOR, orgId: job.orgId },
  );

  if (
    recorded.resume &&
    recorded.flowId &&
    recorded.triggerEventId &&
    recorded.triggerEventType
  ) {
    return {
      resume: true,
      executionMode: outcome.executionMode,
      aiStepId: recordedAiStepId,
      reasonCode: outcome.errorCode,
      dispatchJob: {
        orgId: job.orgId,
        flowId: recorded.flowId,
        triggerEventId: recorded.triggerEventId,
        triggerEventType: recorded.triggerEventType,
        rawPayload: job.rawPayload,
        triggerActorUserId: job.triggerActorUserId ?? null,
        idempotencyKey: recorded.idempotencyKey ?? job.idempotencyKey,
      },
    };
  }

  return {
    resume: false,
    executionMode: outcome.executionMode,
    aiStepId: recordedAiStepId,
    reasonCode: outcome.errorCode,
  };
}
