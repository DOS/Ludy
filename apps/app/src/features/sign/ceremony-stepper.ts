// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic 3-step ceremony progress stepper helper for external signers (/-/sign#<token>, #12406).
// Syncs live with legal consent, required-field progress from public-sign-field-nav.ts, and submit readiness.
// Works 100% deterministically with AI off and zero network calls.
import type { SignSharedSummary } from '../../lib/sign-api.ts';
import type { RequiredFieldProgress } from './public-sign-field-nav.ts';

export type CeremonyStepId = 'consent' | 'fill' | 'submit';

export type CeremonyStepStatus = 'completed' | 'current' | 'upcoming';

export type CeremonyStepJumpTarget = 'consent' | 'next_required_field' | 'submit_dock';

export type CeremonyStepBadgeKind =
  | 'done'
  | 'required'
  | 'needs_fix'
  | 'field_progress'
  | 'no_fields'
  | 'ready'
  | 'waiting'
  | 'submitting';

export interface CeremonyStepperStep {
  readonly id: CeremonyStepId;
  readonly index: 1 | 2 | 3;
  readonly status: CeremonyStepStatus;
  readonly isCurrent: boolean;
  readonly isCompleted: boolean;
  readonly jumpTarget: CeremonyStepJumpTarget;
  readonly badgeKind: CeremonyStepBadgeKind;
  readonly completedCount?: number | undefined;
  readonly totalCount?: number | undefined;
  readonly remainingCount?: number | undefined;
  readonly nextFieldId?: string | null | undefined;
  readonly hasSharedSummary?: boolean | undefined;
}

export interface CeremonyStepperInput {
  readonly consentChecked: boolean;
  readonly requiredFieldProgress: Pick<
    RequiredFieldProgress,
    'total' | 'completed' | 'remaining' | 'isComplete' | 'firstIncompleteField'
  >;
  readonly incompleteFieldCount?: number | undefined;
  readonly nextIncompleteFieldId?: string | null | undefined;
  readonly canSubmit: boolean;
  readonly submitting?: boolean | undefined;
  readonly hasSharedSummary?: boolean | undefined;
  readonly isApproverCeremony?: boolean | undefined;
}

export interface CeremonyStepperState {
  readonly steps: readonly [CeremonyStepperStep, CeremonyStepperStep, CeremonyStepperStep];
  readonly activeStepId: CeremonyStepId;
  readonly activeStepIndex: 1 | 2 | 3;
  readonly totalSteps: 3;
  readonly completedSteps: number;
  readonly remainingSteps: number;
  readonly hasSharedSummary: boolean;
  readonly canSubmit: boolean;
  readonly isApproverCeremony: boolean;
}

function clampNonNegativeInt(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

/**
 * Returns true when a sender-approved pre-sign summary (share_summary_with_signers)
 * has displayable text or key terms attached to the public ceremony payload.
 */
export function hasCeremonySharedSummary(sharedSummary: SignSharedSummary | null | undefined): boolean {
  if (!sharedSummary) return false;
  if (typeof sharedSummary.summaryText === 'string' && sharedSummary.summaryText.trim().length > 0) {
    return true;
  }
  return Array.isArray(sharedSummary.keyTerms) && sharedSummary.keyTerms.length > 0;
}

/**
 * Computes the 3-step ceremony stepper model:
 *   1. Read & consent (legal consent tick + optional sender-approved pre-sign summary link)
 *   2. Fill & sign (live required-field progress from public-sign-field-nav.ts)
 *   3. Confirm & submit (final review and submit readiness)
 *
 * If a signer fills all required fields before ticking consent, Step 2 shows as completed
 * while Step 1 remains current so the signer never misses the legal consent tick.
 */
export function buildCeremonyStepperState(input: CeremonyStepperInput): CeremonyStepperState {
  const totalRequired = clampNonNegativeInt(input.requiredFieldProgress.total);
  const rawRemainingRequired = clampNonNegativeInt(input.requiredFieldProgress.remaining);
  const remainingRequired = Math.min(totalRequired, rawRemainingRequired);
  const completedRequired = Math.max(0, totalRequired - remainingRequired);

  const extraIncomplete =
    input.incompleteFieldCount !== undefined
      ? clampNonNegativeInt(input.incompleteFieldCount)
      : remainingRequired;
  const effectiveRemaining = Math.max(remainingRequired, extraIncomplete);

  const consentComplete = Boolean(input.consentChecked);
  const fieldsComplete = effectiveRemaining === 0;
  const hasSharedSummary = Boolean(input.hasSharedSummary);
  const isApproverCeremony = Boolean(input.isApproverCeremony);
  const submitting = Boolean(input.submitting);
  const canSubmit = Boolean(input.canSubmit) && consentComplete && fieldsComplete;

  const activeStepId: CeremonyStepId = !consentComplete
    ? 'consent'
    : !fieldsComplete
      ? 'fill'
      : 'submit';
  const activeStepIndex: 1 | 2 | 3 =
    activeStepId === 'consent' ? 1 : activeStepId === 'fill' ? 2 : 3;

  const step1Status: CeremonyStepStatus = consentComplete ? 'completed' : 'current';
  const step1: CeremonyStepperStep = {
    id: 'consent',
    index: 1,
    status: step1Status,
    isCurrent: activeStepId === 'consent',
    isCompleted: consentComplete,
    jumpTarget: 'consent',
    badgeKind: consentComplete ? 'done' : 'required',
    hasSharedSummary,
  };

  const step2Status: CeremonyStepStatus = fieldsComplete
    ? 'completed'
    : activeStepId === 'fill'
      ? 'current'
      : 'upcoming';
  const step2BadgeKind: CeremonyStepBadgeKind =
    totalRequired === 0 && fieldsComplete
      ? 'no_fields'
      : fieldsComplete
        ? 'done'
        : remainingRequired === 0
          ? 'needs_fix'
          : 'field_progress';
  const nextFieldId = fieldsComplete
    ? null
    : (input.nextIncompleteFieldId ?? input.requiredFieldProgress.firstIncompleteField?.id ?? null);
  const step2: CeremonyStepperStep = {
    id: 'fill',
    index: 2,
    status: step2Status,
    isCurrent: activeStepId === 'fill',
    isCompleted: fieldsComplete,
    jumpTarget: 'next_required_field',
    badgeKind: step2BadgeKind,
    completedCount: completedRequired,
    totalCount: totalRequired,
    remainingCount: effectiveRemaining,
    nextFieldId,
  };

  const step3Status: CeremonyStepStatus = activeStepId === 'submit' ? 'current' : 'upcoming';
  const step3BadgeKind: CeremonyStepBadgeKind = submitting
    ? 'submitting'
    : canSubmit
      ? 'ready'
      : 'waiting';
  const step3: CeremonyStepperStep = {
    id: 'submit',
    index: 3,
    status: step3Status,
    isCurrent: activeStepId === 'submit',
    isCompleted: false,
    jumpTarget: 'submit_dock',
    badgeKind: step3BadgeKind,
  };

  const completedSteps = (consentComplete ? 1 : 0) + (fieldsComplete ? 1 : 0);
  const remainingSteps = 3 - completedSteps;

  return {
    steps: [step1, step2, step3],
    activeStepId,
    activeStepIndex,
    totalSteps: 3,
    completedSteps,
    remainingSteps,
    hasSharedSummary,
    canSubmit,
    isApproverCeremony,
  };
}
