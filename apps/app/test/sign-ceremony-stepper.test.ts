// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for pure deterministic 3-step ceremony stepper state helper and VI/EN public-sign chunk parity (#12406).
import { describe, expect, it } from 'vitest';
import {
  buildCeremonyStepperState,
  hasCeremonySharedSummary,
} from '../src/features/sign/ceremony-stepper.ts';
import {
  getRequiredFieldProgress,
  type PublicSignNavField,
} from '../src/features/sign/public-sign-field-nav.ts';
import type { CeremonyFieldAnswer } from '../src/lib/sign-ceremony-validation.ts';
import { extractChunkFromCatalog } from '../src/i18n/chunk-manifest.ts';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';

const SAMPLE_FIELDS: readonly PublicSignNavField[] = [
  { id: 'f-name', fieldType: 'text', required: true, pageNumber: 1, yNorm: 0.2, xNorm: 0.1 },
  { id: 'f-date', fieldType: 'date', required: true, pageNumber: 1, yNorm: 0.4, xNorm: 0.1 },
  { id: 'f-sig', fieldType: 'signature', required: true, pageNumber: 2, yNorm: 0.7, xNorm: 0.2 },
  { id: 'f-opt', fieldType: 'text', required: false, pageNumber: 2, yNorm: 0.85, xNorm: 0.2 },
];

describe('Wave 42A: ceremony-stepper pure deterministic helper (#12406)', () => {
  it('starts on step 1 (Read & consent) with live 0/3 field progress and 3 remaining steps', () => {
    const progress = getRequiredFieldProgress(SAMPLE_FIELDS, {});
    const state = buildCeremonyStepperState({
      consentChecked: false,
      requiredFieldProgress: progress,
      canSubmit: false,
      hasSharedSummary: false,
    });

    expect(state.activeStepId).toBe('consent');
    expect(state.activeStepIndex).toBe(1);
    expect(state.totalSteps).toBe(3);
    expect(state.completedSteps).toBe(0);
    expect(state.remainingSteps).toBe(3);
    expect(state.hasSharedSummary).toBe(false);
    expect(state.canSubmit).toBe(false);

    const [step1, step2, step3] = state.steps;
    expect(step1).toMatchObject({
      id: 'consent',
      index: 1,
      status: 'current',
      isCurrent: true,
      isCompleted: false,
      jumpTarget: 'consent',
      badgeKind: 'required',
      hasSharedSummary: false,
    });
    expect(step2).toMatchObject({
      id: 'fill',
      index: 2,
      status: 'upcoming',
      isCurrent: false,
      isCompleted: false,
      jumpTarget: 'next_required_field',
      badgeKind: 'field_progress',
      completedCount: 0,
      totalCount: 3,
      remainingCount: 3,
      nextFieldId: 'f-name',
    });
    expect(step3).toMatchObject({
      id: 'submit',
      index: 3,
      status: 'upcoming',
      isCurrent: false,
      isCompleted: false,
      jumpTarget: 'submit_dock',
      badgeKind: 'waiting',
    });
  });

  it('advances from step 1 -> step 2 -> step 3 live as consent is ticked and required fields complete', () => {
    const partialAnswers: Record<string, CeremonyFieldAnswer> = {
      'f-name': { valueText: 'Nguyen Van A' },
      'f-date': { valueText: '2026-12-24' },
    };
    const partialProgress = getRequiredFieldProgress(SAMPLE_FIELDS, partialAnswers);
    const step2State = buildCeremonyStepperState({
      consentChecked: true,
      requiredFieldProgress: partialProgress,
      canSubmit: false,
      hasSharedSummary: true,
    });

    expect(step2State.activeStepId).toBe('fill');
    expect(step2State.activeStepIndex).toBe(2);
    expect(step2State.completedSteps).toBe(1);
    expect(step2State.remainingSteps).toBe(2);
    expect(step2State.steps[0].status).toBe('completed');
    expect(step2State.steps[0].badgeKind).toBe('done');
    expect(step2State.steps[0].hasSharedSummary).toBe(true);
    expect(step2State.steps[1]).toMatchObject({
      status: 'current',
      isCurrent: true,
      isCompleted: false,
      badgeKind: 'field_progress',
      completedCount: 2,
      totalCount: 3,
      remainingCount: 1,
      nextFieldId: 'f-sig',
    });
    expect(step2State.steps[2].status).toBe('upcoming');

    const fullAnswers: Record<string, CeremonyFieldAnswer> = {
      ...partialAnswers,
      'f-sig': { signaturePngDataUrl: 'data:image/png;base64,AAA' },
    };
    const fullProgress = getRequiredFieldProgress(SAMPLE_FIELDS, fullAnswers);
    const step3State = buildCeremonyStepperState({
      consentChecked: true,
      requiredFieldProgress: fullProgress,
      canSubmit: true,
      hasSharedSummary: true,
    });

    expect(step3State.activeStepId).toBe('submit');
    expect(step3State.activeStepIndex).toBe(3);
    expect(step3State.completedSteps).toBe(2);
    expect(step3State.remainingSteps).toBe(1);
    expect(step3State.canSubmit).toBe(true);
    expect(step3State.steps[0].status).toBe('completed');
    expect(step3State.steps[1]).toMatchObject({
      status: 'completed',
      isCurrent: false,
      isCompleted: true,
      badgeKind: 'done',
      completedCount: 3,
      totalCount: 3,
      remainingCount: 0,
      nextFieldId: null,
    });
    expect(step3State.steps[2]).toMatchObject({
      status: 'current',
      isCurrent: true,
      isCompleted: false,
      badgeKind: 'ready',
    });
  });

  it('keeps step 1 current when signer fills all fields before ticking consent so consent is never missed', () => {
    const fullAnswers: Record<string, CeremonyFieldAnswer> = {
      'f-name': { valueText: 'Nguyen Van A' },
      'f-date': { valueText: '2026-12-24' },
      'f-sig': { signaturePngDataUrl: 'data:image/png;base64,AAA' },
    };
    const fullProgress = getRequiredFieldProgress(SAMPLE_FIELDS, fullAnswers);

    const state = buildCeremonyStepperState({
      consentChecked: false,
      requiredFieldProgress: fullProgress,
      canSubmit: true,
    });

    expect(state.activeStepId).toBe('consent');
    expect(state.activeStepIndex).toBe(1);
    expect(state.completedSteps).toBe(1);
    expect(state.remainingSteps).toBe(2);
    expect(state.canSubmit).toBe(false);
    expect(state.steps[0]).toMatchObject({ status: 'current', badgeKind: 'required' });
    expect(state.steps[1]).toMatchObject({ status: 'completed', badgeKind: 'done', completedCount: 3, totalCount: 3 });
    expect(state.steps[2]).toMatchObject({ status: 'upcoming', badgeKind: 'waiting' });
  });

  it('respects extra incomplete validation errors and submitting/waiting states on step 3', () => {
    const fullAnswers: Record<string, CeremonyFieldAnswer> = {
      'f-name': { valueText: 'Nguyen Van A' },
      'f-date': { valueText: '2026-12-24' },
      'f-sig': { signaturePngDataUrl: 'data:image/png;base64,AAA' },
    };
    const fullProgress = getRequiredFieldProgress(SAMPLE_FIELDS, fullAnswers);

    // Optional field has invalid format -> incompleteFieldCount = 1 keeps step 2 active with needs_fix badge
    const invalidOptional = buildCeremonyStepperState({
      consentChecked: true,
      requiredFieldProgress: fullProgress,
      incompleteFieldCount: 1,
      nextIncompleteFieldId: 'f-opt',
      canSubmit: false,
    });
    expect(invalidOptional.activeStepId).toBe('fill');
    expect(invalidOptional.steps[1].badgeKind).toBe('needs_fix');
    expect(invalidOptional.steps[1].remainingCount).toBe(1);
    expect(invalidOptional.steps[1].nextFieldId).toBe('f-opt');
    expect(invalidOptional.canSubmit).toBe(false);

    // Zero required fields + 1 invalid optional field also uses needs_fix instead of 0/0
    const zeroRequiredInvalidOptional = buildCeremonyStepperState({
      consentChecked: true,
      requiredFieldProgress: getRequiredFieldProgress([], {}),
      incompleteFieldCount: 1,
      nextIncompleteFieldId: 'f-opt',
      canSubmit: false,
    });
    expect(zeroRequiredInvalidOptional.activeStepId).toBe('fill');
    expect(zeroRequiredInvalidOptional.steps[1].badgeKind).toBe('needs_fix');

    // PDF still loading / uploading attachment -> step 3 current with waiting badge
    const waitingPdf = buildCeremonyStepperState({
      consentChecked: true,
      requiredFieldProgress: fullProgress,
      canSubmit: false,
    });
    expect(waitingPdf.activeStepId).toBe('submit');
    expect(waitingPdf.steps[2].badgeKind).toBe('waiting');
    expect(waitingPdf.canSubmit).toBe(false);

    // Active submission in flight -> submitting badge
    const submittingState = buildCeremonyStepperState({
      consentChecked: true,
      requiredFieldProgress: fullProgress,
      canSubmit: true,
      submitting: true,
    });
    expect(submittingState.steps[2].badgeKind).toBe('submitting');
  });

  it('handles 0-field approver ceremonies and defensive non-finite inputs cleanly', () => {
    const emptyProgress = getRequiredFieldProgress([], {});
    const beforeConsent = buildCeremonyStepperState({
      consentChecked: false,
      requiredFieldProgress: emptyProgress,
      canSubmit: false,
      isApproverCeremony: true,
    });
    expect(beforeConsent.activeStepId).toBe('consent');
    expect(beforeConsent.steps[1]).toMatchObject({
      status: 'completed',
      badgeKind: 'no_fields',
      completedCount: 0,
      totalCount: 0,
    });

    const afterConsent = buildCeremonyStepperState({
      consentChecked: true,
      requiredFieldProgress: emptyProgress,
      canSubmit: true,
      isApproverCeremony: true,
    });
    expect(afterConsent.activeStepId).toBe('submit');
    expect(afterConsent.completedSteps).toBe(2);
    expect(afterConsent.remainingSteps).toBe(1);
    expect(afterConsent.steps[2].badgeKind).toBe('ready');

    const sanitized = buildCeremonyStepperState({
      consentChecked: false,
      requiredFieldProgress: {
        total: Number.NaN,
        completed: -3,
        remaining: Number.POSITIVE_INFINITY,
        isComplete: true,
        firstIncompleteField: null,
      },
      canSubmit: false,
    });
    expect(sanitized.steps[1].totalCount).toBe(0);
    expect(sanitized.steps[1].completedCount).toBe(0);
    expect(sanitized.steps[1].remainingCount).toBe(0);
  });

  it('detects sender-approved shared summary accurately with zero AI calls', () => {
    expect(hasCeremonySharedSummary(null)).toBe(false);
    expect(hasCeremonySharedSummary(undefined)).toBe(false);
    expect(hasCeremonySharedSummary({ summaryText: '   ', keyTerms: [] })).toBe(false);
    expect(hasCeremonySharedSummary({ summaryText: 'Hop dong 12 thang.', keyTerms: [] })).toBe(true);
    expect(
      hasCeremonySharedSummary({
        summaryText: null,
        keyTerms: [{ label: 'Gia tri', value: '50.000.000 VND', pageNumber: 1, quoteExcerpt: null }],
      }),
    ).toBe(true);
  });

  it('keeps VI/EN stepper copy in parity, <= 140 chars, free of em/en dashes, and present in public-sign chunks', () => {
    const expectedKeys = [
      'navLabel',
      'step1Label',
      'step2Label',
      'step2ApproverLabel',
      'step3Label',
      'statusCompleted',
      'statusRequired',
      'statusNeedsFix',
      'statusNoFields',
      'statusReady',
      'statusWaiting',
      'statusSubmitting',
      'fieldProgress',
      'summaryRowHint',
      'summaryLinkButton',
      'jumpedConsentAnnouncement',
      'jumpedSummaryAnnouncement',
      'jumpedFieldsDoneAnnouncement',
      'jumpedDocumentAnnouncement',
      'jumpedSubmitReadyAnnouncement',
      'jumpedSubmitReviewAnnouncement',
    ] as const;

    const viChunk = extractChunkFromCatalog(viCatalog as unknown as Record<string, unknown>, 'public-sign');
    const enChunk = extractChunkFromCatalog(en as unknown as Record<string, unknown>, 'public-sign');
    const viStepper = (viChunk.sign as { ceremony: { stepper: Record<string, string> } }).ceremony.stepper;
    const enStepper = (enChunk.sign as { ceremony: { stepper: Record<string, string> } }).ceremony.stepper;

    expect(Object.keys(viStepper).sort()).toEqual([...expectedKeys].sort());
    expect(Object.keys(enStepper).sort()).toEqual([...expectedKeys].sort());

    for (const key of expectedKeys) {
      const viVal = viStepper[key]!;
      const enVal = enStepper[key]!;
      expect(typeof viVal).toBe('string');
      expect(typeof enVal).toBe('string');
      expect(viVal.length).toBeGreaterThan(0);
      expect(enVal.length).toBeGreaterThan(0);
      expect(viVal.length).toBeLessThanOrEqual(140);
      expect(enVal.length).toBeLessThanOrEqual(140);
      expect(viVal).not.toMatch(/[\u2013\u2014]/);
      expect(enVal).not.toMatch(/[\u2013\u2014]/);
      expect(viVal).not.toMatch(/(?<![\p{L}\p{N}_])(Vy|Ly|Dy|Uy|Hy)(?![\p{L}\p{N}_])/u);
      expect(enVal).not.toMatch(/(?<![\p{L}\p{N}_])(Vy|Ly|Dy|Uy|Hy)(?![\p{L}\p{N}_])/u);
    }
  });
});
