// SPDX-License-Identifier: AGPL-3.0-only
// Typed @ludy/client oRPC wrappers for Mobile HR Staff Lifecycle, Compliance & Growth
// (Stage 36 S36-4, issue #9666). Covers all 10 namespaces with offline, validation, and MFA/auth forwarding.

import type { Locale } from '../approvals/format.ts';
import type { HrActionDeps } from './attendance-actions.ts';
import {
  buildAppraisalSelfListInput,
  buildAppraisalSelfSubmitInput,
  buildDependentCancelInput,
  buildDependentSubmitInput,
  buildEmployeeDocumentSubmitInput,
  buildEmploymentLetterCancelInput,
  buildEmploymentLetterListInput,
  buildEmploymentLetterSubmitInput,
  buildOkrDraftCheckinInput,
  buildOkrKrCheckinInput,
  buildOkrTreeInput,
  buildPitAuthorizationGetInput,
  buildPitAuthorizationSubmitInput,
  buildProfileChangeCancelInput,
  buildProfileChangeSubmitInput,
  buildSelfCertificatesListInput,
  buildSelfEmployeeDocumentsListInput,
  buildSelfKudosSubmitInput,
  buildSelfPulseSubmitInput,
  classifySelfGrowthError,
  type HrAppraisalListResult,
  type HrAppraisalParticipantView,
  type HrCertificateExpiringWindow,
  type HrDependentRelation,
  type HrDependentRequestActionResult,
  type HrEmployeeDocumentFilterStatus,
  type HrEmployeeDocumentKind,
  type HrEmployeeDocumentWriteResult,
  type HrEmploymentLetterActionResult,
  type HrEmploymentLetterKind,
  type HrEmploymentLetterStatus,
  type HrEmploymentLetterSubmitResult,
  type HrOkrDraftCheckinResult,
  type HrOkrKeyResultMutationResult,
  type HrOkrMetricType,
  type HrOkrTreeResult,
  type HrProfileChangeActionResult,
  type HrProfileChangeKind,
  type HrProfileChangeSubmitResult,
  type HrPulseAggregateView,
  type HrRecognitionDisciplineWriteResult,
  type HrReviewRatingBand,
  type HrSelfCertificateListResult,
  type HrSelfDependentsState,
  type HrSelfDependentSubmitResult,
  type HrSelfEmployeeDocumentListResult,
  type HrSelfEmploymentLetterListResult,
  type HrSelfPitAuthorizationState,
  type HrSelfPitAuthorizationSubmitResult,
  type HrSelfProfileChangesState,
  type HrSelfPulseSubmitResult,
  type HrSelfPulseSurveyListResult,
  type HrSelfRecognitionDisciplineResult,
  type SelfGrowthFailureReason,
} from './self-growth-model.ts';

export type SelfGrowthActionOutcome<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      reason: SelfGrowthFailureReason;
      code?: string | null;
      status?: number | null;
      message?: string;
    };

function mapSelfGrowthError<T>(
  error: unknown,
  onKernelError?: (error: unknown) => void,
): SelfGrowthActionOutcome<T> {
  const classified = classifySelfGrowthError(error);
  if (classified.reason === 'kernel-step-up' || classified.reason === 'auth') {
    onKernelError?.(error);
  }
  return {
    ok: false,
    reason: classified.reason,
    code: classified.code,
    status: classified.status,
    message: classified.message,
  };
}

// 1. Profile changes
export async function loadHrSelfProfileChanges(
  deps: HrActionDeps,
): Promise<SelfGrowthActionOutcome<HrSelfProfileChangesState>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  try {
    const value = await deps.client.hr.self.profileChanges.get({});
    return { ok: true, value };
  } catch (error) {
    return mapSelfGrowthError(error, deps.onKernelError);
  }
}

export async function submitHrSelfProfileChange(
  deps: HrActionDeps,
  input: {
    requestKind: HrProfileChangeKind;
    bankCode?: string | null;
    bankName?: string | null;
    bankAccountNumber?: string | null;
    phone?: string | null;
    address?: string | null;
    emergencyContact?: string | null;
    reason?: string | null;
  },
): Promise<SelfGrowthActionOutcome<HrProfileChangeSubmitResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const built = buildProfileChangeSubmitInput(input);
  if (!built.ok) return { ok: false, reason: built.reason };
  try {
    const value = await deps.client.hr.self.profileChanges.submit(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapSelfGrowthError(error, deps.onKernelError);
  }
}

export async function cancelHrSelfProfileChange(
  deps: HrActionDeps,
  requestId: string,
): Promise<SelfGrowthActionOutcome<HrProfileChangeActionResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const built = buildProfileChangeCancelInput(requestId);
  if (!built.ok) return { ok: false, reason: built.reason };
  try {
    const value = await deps.client.hr.self.profileChanges.cancel(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapSelfGrowthError(error, deps.onKernelError);
  }
}

// 2. Employment & income letters
export async function loadHrSelfLetters(
  deps: HrActionDeps,
  input?: { status?: HrEmploymentLetterStatus | null; limit?: number },
): Promise<SelfGrowthActionOutcome<HrSelfEmploymentLetterListResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  try {
    const value = await deps.client.hr.self.letters.list(buildEmploymentLetterListInput(input));
    return { ok: true, value };
  } catch (error) {
    return mapSelfGrowthError(error, deps.onKernelError);
  }
}

export async function submitHrSelfLetter(
  deps: HrActionDeps,
  input: {
    letterKind: HrEmploymentLetterKind;
    includeSalary?: boolean;
    purpose?: string | null;
  },
): Promise<SelfGrowthActionOutcome<HrEmploymentLetterSubmitResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const built = buildEmploymentLetterSubmitInput(input);
  if (!built.ok) return { ok: false, reason: built.reason };
  try {
    const value = await deps.client.hr.self.letters.submit(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapSelfGrowthError(error, deps.onKernelError);
  }
}

export async function cancelHrSelfLetter(
  deps: HrActionDeps,
  requestId: string,
): Promise<SelfGrowthActionOutcome<HrEmploymentLetterActionResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const built = buildEmploymentLetterCancelInput(requestId);
  if (!built.ok) return { ok: false, reason: built.reason };
  try {
    const value = await deps.client.hr.self.letters.cancel(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapSelfGrowthError(error, deps.onKernelError);
  }
}

// 3. Dependents
export async function loadHrSelfDependents(
  deps: HrActionDeps,
): Promise<SelfGrowthActionOutcome<HrSelfDependentsState>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  try {
    const value = await deps.client.hr.self.dependents.get({});
    return { ok: true, value };
  } catch (error) {
    return mapSelfGrowthError(error, deps.onKernelError);
  }
}

export async function submitHrSelfDependent(
  deps: HrActionDeps,
  input: {
    fullName: string;
    relationship: HrDependentRelation;
    birthDate?: string | null;
    registeredOn?: string | null;
    identityNumber?: string | null;
    taxCode?: string | null;
    note?: string | null;
    todayVn?: string;
  },
): Promise<SelfGrowthActionOutcome<HrSelfDependentSubmitResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const built = buildDependentSubmitInput(input);
  if (!built.ok) return { ok: false, reason: built.reason };
  try {
    const value = await deps.client.hr.self.dependents.submit(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapSelfGrowthError(error, deps.onKernelError);
  }
}

export async function cancelHrSelfDependent(
  deps: HrActionDeps,
  requestId: string,
): Promise<SelfGrowthActionOutcome<HrDependentRequestActionResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const built = buildDependentCancelInput(requestId);
  if (!built.ok) return { ok: false, reason: built.reason };
  try {
    const value = await deps.client.hr.self.dependents.cancel(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapSelfGrowthError(error, deps.onKernelError);
  }
}

// 4. PIT authorization
export async function loadHrSelfPitAuthorization(
  deps: HrActionDeps,
  taxYear?: number | null,
): Promise<SelfGrowthActionOutcome<HrSelfPitAuthorizationState>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  try {
    const value = await deps.client.hr.self.pitAuthorization.get(
      buildPitAuthorizationGetInput(taxYear),
    );
    return { ok: true, value };
  } catch (error) {
    return mapSelfGrowthError(error, deps.onKernelError);
  }
}

export async function submitHrSelfPitAuthorization(
  deps: HrActionDeps,
  input: {
    taxYear: number;
    singleIncomeAttested: boolean;
    employeeNote?: string | null;
  },
): Promise<SelfGrowthActionOutcome<HrSelfPitAuthorizationSubmitResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const built = buildPitAuthorizationSubmitInput(input);
  if (!built.ok) return { ok: false, reason: built.reason };
  try {
    const value = await deps.client.hr.self.pitAuthorization.submit(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapSelfGrowthError(error, deps.onKernelError);
  }
}

// 5. Certificates
export async function loadHrSelfCertificates(
  deps: HrActionDeps,
  input?: { expiringWindow?: HrCertificateExpiringWindow | null; expiredOnly?: boolean },
): Promise<SelfGrowthActionOutcome<HrSelfCertificateListResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  try {
    const value = await deps.client.hr.self.certificates.list(
      buildSelfCertificatesListInput(input),
    );
    return { ok: true, value };
  } catch (error) {
    return mapSelfGrowthError(error, deps.onKernelError);
  }
}

// 6. Employee documents
export async function loadHrSelfEmployeeDocuments(
  deps: HrActionDeps,
  status?: HrEmployeeDocumentFilterStatus | null,
): Promise<SelfGrowthActionOutcome<HrSelfEmployeeDocumentListResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  try {
    const value = await deps.client.hr.self.employeeDocuments.list(
      buildSelfEmployeeDocumentsListInput(status),
    );
    return { ok: true, value };
  } catch (error) {
    return mapSelfGrowthError(error, deps.onKernelError);
  }
}

export async function submitHrSelfEmployeeDocument(
  deps: HrActionDeps,
  input: {
    documentId?: string | null;
    documentKind: HrEmployeeDocumentKind;
    title: string;
    issuer?: string | null;
    issuedOn?: string | null;
    expiresOn?: string | null;
    notes?: string | null;
  },
): Promise<SelfGrowthActionOutcome<HrEmployeeDocumentWriteResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const built = buildEmployeeDocumentSubmitInput(input);
  if (!built.ok) return { ok: false, reason: built.reason };
  try {
    const value = await deps.client.hr.self.employeeDocuments.submit(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapSelfGrowthError(error, deps.onKernelError);
  }
}

// 7. Recognition & discipline (kudos)
export async function loadHrSelfRecognitionDiscipline(
  deps: HrActionDeps,
): Promise<SelfGrowthActionOutcome<HrSelfRecognitionDisciplineResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  try {
    const value = await deps.client.hr.self.recognitionDiscipline.list({});
    return { ok: true, value };
  } catch (error) {
    return mapSelfGrowthError(error, deps.onKernelError);
  }
}

export async function submitHrSelfKudos(
  deps: HrActionDeps,
  input: {
    employeeId: string;
    selfEmployeeId?: string | null;
    title: string;
    summary?: string | null;
    issuedOn?: string | null;
  },
): Promise<SelfGrowthActionOutcome<HrRecognitionDisciplineWriteResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const built = buildSelfKudosSubmitInput(input);
  if (!built.ok) return { ok: false, reason: built.reason };
  try {
    const value = await deps.client.hr.self.recognitionDiscipline.submitKudos(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapSelfGrowthError(error, deps.onKernelError);
  }
}

// 8. Pulse surveys
export async function loadHrSelfPulseSurveys(
  deps: HrActionDeps,
): Promise<SelfGrowthActionOutcome<HrSelfPulseSurveyListResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  try {
    const value = await deps.client.hr.self.pulse.list({});
    return { ok: true, value };
  } catch (error) {
    return mapSelfGrowthError(error, deps.onKernelError);
  }
}

export async function submitHrSelfPulse(
  deps: HrActionDeps,
  input: { surveyId: string; score: number | null; comment?: string | null },
): Promise<SelfGrowthActionOutcome<HrSelfPulseSubmitResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const built = buildSelfPulseSubmitInput(input);
  if (!built.ok) return { ok: false, reason: built.reason };
  try {
    const value = await deps.client.hr.self.pulse.submit(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapSelfGrowthError(error, deps.onKernelError);
  }
}

export async function loadHrSelfPulseResults(
  deps: HrActionDeps,
  surveyId: string,
): Promise<SelfGrowthActionOutcome<HrPulseAggregateView>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const cleanId = surveyId.trim();
  if (!cleanId) return { ok: false, reason: 'validation' };
  try {
    const value = await deps.client.hr.self.pulse.results({ surveyId: cleanId });
    return { ok: true, value };
  } catch (error) {
    return mapSelfGrowthError(error, deps.onKernelError);
  }
}

// 9. OKR
export async function loadHrOkrTree(
  deps: HrActionDeps,
  quarter?: string | null,
): Promise<SelfGrowthActionOutcome<HrOkrTreeResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  try {
    const value = await deps.client.hr.okr.tree(buildOkrTreeInput(quarter));
    return { ok: true, value };
  } catch (error) {
    return mapSelfGrowthError(error, deps.onKernelError);
  }
}

export async function submitHrOkrKrCheckin(
  deps: HrActionDeps,
  input: {
    keyResultId: string;
    metricType: HrOkrMetricType;
    currentValue?: string | null;
    syncFromProjects?: boolean;
    note?: string | null;
  },
): Promise<SelfGrowthActionOutcome<HrOkrKeyResultMutationResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const built = buildOkrKrCheckinInput(input);
  if (!built.ok) return { ok: false, reason: built.reason };
  try {
    const value = await deps.client.hr.okr.kr.checkin(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapSelfGrowthError(error, deps.onKernelError);
  }
}

export async function draftHrOkrCheckin(
  deps: HrActionDeps,
  input: { keyResultId: string; lang: Locale },
): Promise<SelfGrowthActionOutcome<HrOkrDraftCheckinResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const built = buildOkrDraftCheckinInput(input);
  if (!built.ok) return { ok: false, reason: built.reason };
  try {
    const value = await deps.client.hr.okr.draftCheckin(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapSelfGrowthError(error, deps.onKernelError);
  }
}

// 10. Appraisal
export async function loadHrAppraisalList(
  deps: HrActionDeps,
): Promise<SelfGrowthActionOutcome<HrAppraisalListResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  try {
    const value = await deps.client.hr.appraisal.list(buildAppraisalSelfListInput());
    return { ok: true, value };
  } catch (error) {
    return mapSelfGrowthError(error, deps.onKernelError);
  }
}

export async function submitHrAppraisalSelf(
  deps: HrActionDeps,
  input: {
    participantId: string;
    selfRatingBand: HrReviewRatingBand | null;
    selfSummary: string;
    selfHighlights?: string | null;
    selfChallenges?: string | null;
  },
): Promise<SelfGrowthActionOutcome<HrAppraisalParticipantView>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const built = buildAppraisalSelfSubmitInput(input);
  if (!built.ok) return { ok: false, reason: built.reason };
  try {
    const value = await deps.client.hr.appraisal.selfSubmit(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapSelfGrowthError(error, deps.onKernelError);
  }
}
