// SPDX-License-Identifier: AGPL-3.0-only
// Why a flow run or one of its steps ended the way it did, in words (#13665, Refs #13365). The server stores a code only;
// a raw code is never shown.
import type { FlowRunView, FlowStepRunView } from '@ludy/kernel-contract';
import type { Translate } from '../../i18n/runtime.ts';
import { kernelErrorMessage } from '../../lib/kernel-errors.ts';

// The codes the flow engine stores itself. test/flow-run-reason.test.ts reads the engine's source and fails on one that is missing here.
export const FLOW_REASON_CODES = [
  // The run did not start, or stopped before its steps.
  'ACTOR_REVOKED',
  'CONDITIONS_NOT_MET',
  'FLOW_NOT_ENABLED',
  'FLOW_STATE_CHANGED',
  'FLOW_VERSION_CHANGED',
  'INVALID_FLOW_STEPS',
  'LOOP_DEPTH_EXCEEDED',
  'LOOP_SELF_BLOCKED',
  'MODULE_DISABLED',
  'PERIOD_LOCKED',
  'RATE_LIMITED',
  'RECORD_UNREADABLE',
  // A step was skipped or refused.
  'ACTION_NOT_ALLOWED',
  'CHANNEL_ACCESS_DENIED',
  'CUSTOMER_EMAIL_REQUIRED',
  'PRIVATE_SOURCE_CHANNEL_LEAK',
  'PRIVATE_SOURCE_PROJECT_LEAK',
  'PRIVATE_SOURCE_VISIBILITY_LEAK',
  'SIGN_CONFIDENTIAL_FLOW_BLOCKED',
  'STEP_CONDITION_NOT_MET',
  'STEP_FAILED',
  'STEP_NOT_AI',
  // Refusals of the commands a step runs. Their general message speaks to the reader; here the person who enabled the flow was refused.
  'FORBIDDEN',
  'LEGAL_ENTITY_NOT_ALLOWED',
  'MODULE_OFF',
  'NOT_FOUND',
  'VALIDATION',
  // An AI step ran without AI.
  'AI_BUDGET_EXHAUSTED',
  'AI_KILL_SWITCH',
  'AI_OFF',
  'AI_OUTPUT_REJECTED',
  'AI_PROVIDER_ERROR',
  'AI_UNAVAILABLE',
  'AUTO_DRAFT_OFF',
  'CONFIDENTIAL_AI_BLOCKED',
  'COWORKER_NOT_ENTITLED',
  'NON_INTEGER_VND_AMOUNT',
] as const;
export type FlowReasonCode = (typeof FLOW_REASON_CODES)[number];

const KNOWN: ReadonlySet<string> = new Set(FLOW_REASON_CODES);

const AI_REASONS: ReadonlySet<string> = new Set<FlowReasonCode>([
  'AI_BUDGET_EXHAUSTED',
  'AI_KILL_SWITCH',
  'AI_OFF',
  'AI_OUTPUT_REJECTED',
  'AI_PROVIDER_ERROR',
  'AI_UNAVAILABLE',
  'AUTO_DRAFT_OFF',
  'CONFIDENTIAL_AI_BLOCKED',
  'COWORKER_NOT_ENTITLED',
  'NON_INTEGER_VND_AMOUNT',
]);

// error: something could not be done; warning: a guard stopped the run; note: it went as set up.
export type FlowReasonTone = 'error' | 'warning' | 'note';

export interface FlowReason {
  readonly text: string;
  readonly tone: FlowReasonTone;
}

function causeText(code: string, t: Translate): string {
  if (KNOWN.has(code)) return t(`aiFlowsPage.trace.reasons.${code as FlowReasonCode}`);
  return kernelErrorMessage(code, null, t, { server: null }) ?? t('aiFlowsPage.trace.errorOccurred');
}

const isRefused = (step: Pick<FlowStepRunView, 'status'>) => step.status === 'failed' || step.status === 'refused';

export function describeRunReason(run: Pick<FlowRunView, 'status' | 'reasonCode' | 'steps'>, t: Translate): FlowReason | null {
  if (!run.reasonCode) return null;
  const cause = causeText(run.reasonCode, t);
  // An AI code ends a run only when its step is set to stop the flow without AI.
  if (AI_REASONS.has(run.reasonCode)) return { text: `${cause} ${t('aiFlowsPage.trace.aiOutcome.stopped')}`, tone: 'note' };
  if (run.status === 'failed' || (run.steps ?? []).some(isRefused)) return { text: cause, tone: 'error' };
  return { text: cause, tone: run.status === 'blocked' || run.reasonCode === 'MODULE_DISABLED' ? 'warning' : 'note' };
}

export function describeStepReason(
  step: Pick<FlowStepRunView, 'id' | 'status' | 'executionMode' | 'errorCode'>,
  run: Pick<FlowRunView, 'reasonCode' | 'steps'>,
  t: Translate,
): FlowReason | null {
  if (!step.errorCode) return null;
  // The step that ended the run: its cause already stands on the run.
  if (step.errorCode === run.reasonCode && step.status !== 'succeeded' && run.steps?.at(-1)?.id === step.id) return null;
  const cause = causeText(step.errorCode, t);
  if (isRefused(step)) return { text: cause, tone: 'error' };
  if (!AI_REASONS.has(step.errorCode)) return { text: cause, tone: 'note' };
  const outcome = t(step.executionMode === 'ai_fallback' ? 'aiFlowsPage.trace.aiOutcome.fallback' : 'aiFlowsPage.trace.aiOutcome.skipped');
  return { text: `${cause} ${outcome}`, tone: 'note' };
}
