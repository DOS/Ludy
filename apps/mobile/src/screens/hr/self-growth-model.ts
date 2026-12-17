// SPDX-License-Identifier: AGPL-3.0-only
// Pure TS models, validators, sealed-input wipe helpers, role/unlinked gating,
// exact decimal-string formatting, query keys, and AI-off fallback helpers for
// Mobile HR Staff Lifecycle, Compliance & Growth (Stage 36 S36-4, issue #9666).

import type { LudyClient } from '@ludy/client';
import type { MessageKey } from '../../i18n.ts';
import { formatMoney, type Locale } from '../approvals/format.ts';
import { readErrorCodeAndStatus } from '../approvals/model.ts';
import type { OrgRole } from '../conversations/model.ts';
import {
  canAccessHrSelfService,
  classifyHrActionError,
  formatDecimalString,
  hrFailureMessageKey,
  vietnamTodayDate,
  type HrActionFailureReason,
  type HrSelfProfile,
} from './model.ts';

// 1. Profile changes
export type HrSelfProfileChangesState = Awaited<
  ReturnType<LudyClient['hr']['self']['profileChanges']['get']>
>;
export type HrProfileChangeView = HrSelfProfileChangesState['requests'][number];
export type HrProfileChangeKind = HrProfileChangeView['requestKind'];
export type HrProfileChangeStatus = HrProfileChangeView['status'];
export type HrSelfProfileChangeSubmitInput = Parameters<
  LudyClient['hr']['self']['profileChanges']['submit']
>[0];
export type HrProfileChangeSubmitResult = Awaited<
  ReturnType<LudyClient['hr']['self']['profileChanges']['submit']>
>;
export type HrProfileChangeCancelInput = Parameters<
  LudyClient['hr']['self']['profileChanges']['cancel']
>[0];
export type HrProfileChangeActionResult = Awaited<
  ReturnType<LudyClient['hr']['self']['profileChanges']['cancel']>
>;

// 2. Employment & income letters
export type HrSelfEmploymentLetterListInput = Parameters<
  LudyClient['hr']['self']['letters']['list']
>[0];
export type HrSelfEmploymentLetterListResult = Awaited<
  ReturnType<LudyClient['hr']['self']['letters']['list']>
>;
export type HrEmploymentLetterView = HrSelfEmploymentLetterListResult[number];
export type HrEmploymentLetterKind = HrEmploymentLetterView['letterKind'];
export type HrEmploymentLetterStatus = HrEmploymentLetterView['status'];
export type HrSelfEmploymentLetterSubmitInput = Parameters<
  LudyClient['hr']['self']['letters']['submit']
>[0];
export type HrEmploymentLetterSubmitResult = Awaited<
  ReturnType<LudyClient['hr']['self']['letters']['submit']>
>;
export type HrEmploymentLetterCancelInput = Parameters<
  LudyClient['hr']['self']['letters']['cancel']
>[0];
export type HrEmploymentLetterActionResult = Awaited<
  ReturnType<LudyClient['hr']['self']['letters']['cancel']>
>;

// 3. Dependents
export type HrSelfDependentsState = Awaited<
  ReturnType<LudyClient['hr']['self']['dependents']['get']>
>;
export type HrDependentView = HrSelfDependentsState['dependents'][number];
export type HrDependentRequestView = HrSelfDependentsState['requests'][number];
export type HrDependentRelation = HrDependentRequestView['relationship'];
export type HrDependentRequestStatus = HrDependentRequestView['status'];
export type HrSelfDependentRequestSubmitInput = Parameters<
  LudyClient['hr']['self']['dependents']['submit']
>[0];
export type HrSelfDependentSubmitResult = Awaited<
  ReturnType<LudyClient['hr']['self']['dependents']['submit']>
>;
export type HrDependentRequestCancelInput = Parameters<
  LudyClient['hr']['self']['dependents']['cancel']
>[0];
export type HrDependentRequestActionResult = Awaited<
  ReturnType<LudyClient['hr']['self']['dependents']['cancel']>
>;

// 4. PIT authorization
export type HrSelfPitAuthorizationGetInput = Parameters<
  LudyClient['hr']['self']['pitAuthorization']['get']
>[0];
export type HrSelfPitAuthorizationState = Awaited<
  ReturnType<LudyClient['hr']['self']['pitAuthorization']['get']>
>;
export type HrPitFinalizationItemView = NonNullable<HrSelfPitAuthorizationState['item']>;
export type HrPitEligibilityStatus = HrPitFinalizationItemView['eligibilityStatus'];
export type HrPitAuthorizationStatus = HrPitFinalizationItemView['authorizationStatus'];
export type HrSelfPitAuthorizationSubmitInput = Parameters<
  LudyClient['hr']['self']['pitAuthorization']['submit']
>[0];
export type HrSelfPitAuthorizationSubmitResult = Awaited<
  ReturnType<LudyClient['hr']['self']['pitAuthorization']['submit']>
>;

// 5. Certificates
export type HrSelfCertificateListInput = Parameters<
  LudyClient['hr']['self']['certificates']['list']
>[0];
export type HrSelfCertificateListResult = Awaited<
  ReturnType<LudyClient['hr']['self']['certificates']['list']>
>;
export type HrSelfCertificateView = HrSelfCertificateListResult['items'][number];
export type HrCertificateCategory = HrSelfCertificateView['category'];
export type HrCertificateExpiryState = HrSelfCertificateView['expiryState'];
export type HrCertificateExpiringWindow = NonNullable<
  HrSelfCertificateListInput['expiringWindow']
>;

// 6. Employee documents
export type HrSelfEmployeeDocumentListInput = Parameters<
  LudyClient['hr']['self']['employeeDocuments']['list']
>[0];
export type HrSelfEmployeeDocumentListResult = Awaited<
  ReturnType<LudyClient['hr']['self']['employeeDocuments']['list']>
>;
export type HrEmployeeDocumentChecklistItem =
  HrSelfEmployeeDocumentListResult['checklist'][number];
export type HrSelfEmployeeDocumentView = HrSelfEmployeeDocumentListResult['items'][number];
export type HrEmployeeDocumentKind = HrSelfEmployeeDocumentView['documentKind'];
export type HrEmployeeDocumentStatus = HrSelfEmployeeDocumentView['status'];
export type HrEmployeeDocumentExpiryState = HrSelfEmployeeDocumentView['expiryState'];
export type HrEmployeeDocumentChecklistState = HrEmployeeDocumentChecklistItem['state'];
export type HrEmployeeDocumentFilterStatus = NonNullable<
  HrSelfEmployeeDocumentListInput['status']
>;
export type HrSelfEmployeeDocumentSubmitInput = Parameters<
  LudyClient['hr']['self']['employeeDocuments']['submit']
>[0];
export type HrEmployeeDocumentWriteResult = Awaited<
  ReturnType<LudyClient['hr']['self']['employeeDocuments']['submit']>
>;

// 7. Recognition & discipline (kudos)
export type HrSelfRecognitionDisciplineResult = Awaited<
  ReturnType<LudyClient['hr']['self']['recognitionDiscipline']['list']>
>;
export type HrSelfRecognitionRecordView =
  HrSelfRecognitionDisciplineResult['myRecords'][number];
export type HrSelfKudosFeedItem = HrSelfRecognitionDisciplineResult['kudosFeed'][number];
export type HrSelfKudosPeerOption = HrSelfRecognitionDisciplineResult['peerOptions'][number];
export type HrRecognitionDisciplineKind = HrSelfRecognitionRecordView['entryKind'];
export type HrDisciplineForm = NonNullable<HrSelfRecognitionRecordView['disciplineForm']>;
export type HrRecognitionDisciplineStatus = HrSelfRecognitionRecordView['status'];
export type HrSelfKudosSubmitInput = Parameters<
  LudyClient['hr']['self']['recognitionDiscipline']['submitKudos']
>[0];
export type HrRecognitionDisciplineWriteResult = Awaited<
  ReturnType<LudyClient['hr']['self']['recognitionDiscipline']['submitKudos']>
>;

// 8. Pulse surveys
export type HrSelfPulseSurveyListResult = Awaited<
  ReturnType<LudyClient['hr']['self']['pulse']['list']>
>;
export type HrSelfPulseSurveyView = HrSelfPulseSurveyListResult[number];
export type HrSelfPulseSubmitInput = Parameters<
  LudyClient['hr']['self']['pulse']['submit']
>[0];
export type HrSelfPulseSubmitResult = Awaited<
  ReturnType<LudyClient['hr']['self']['pulse']['submit']>
>;
export type HrPulseAggregateView = Awaited<
  ReturnType<LudyClient['hr']['self']['pulse']['results']>
>;

// 9. OKR
export type HrOkrTreeInput = Parameters<LudyClient['hr']['okr']['tree']>[0];
export type HrOkrTreeResult = Awaited<ReturnType<LudyClient['hr']['okr']['tree']>>;
export type HrOkrObjectiveView = HrOkrTreeResult['objectives'][number];
export type HrOkrKeyResultView = HrOkrObjectiveView['keyResults'][number];
export type HrOkrScope = HrOkrObjectiveView['scope'];
export type HrOkrStatus = HrOkrObjectiveView['status'];
export type HrOkrMetricType = HrOkrKeyResultView['metricType'];
export type HrOkrKeyResultCheckinInput = Parameters<
  LudyClient['hr']['okr']['kr']['checkin']
>[0];
export type HrOkrKeyResultMutationResult = Awaited<
  ReturnType<LudyClient['hr']['okr']['kr']['checkin']>
>;
export type HrOkrDraftCheckinInput = Parameters<
  LudyClient['hr']['okr']['draftCheckin']
>[0];
export type HrOkrDraftCheckinResult = Awaited<
  ReturnType<LudyClient['hr']['okr']['draftCheckin']>
>;
export type HrOkrAiState = HrOkrDraftCheckinResult['status'];

// 10. Appraisal
export type HrAppraisalListInput = Parameters<LudyClient['hr']['appraisal']['list']>[0];
export type HrAppraisalListResult = Awaited<ReturnType<LudyClient['hr']['appraisal']['list']>>;
export type HrAppraisalParticipantView = HrAppraisalListResult['participants'][number];
export type HrReviewStepStatus = HrAppraisalParticipantView['stepStatus'];
export type HrReviewRatingBand = NonNullable<HrAppraisalParticipantView['selfRatingBand']>;
export type HrReviewFinalOutcome = NonNullable<HrAppraisalParticipantView['finalOutcome']>;
export type HrAppraisalSelfSubmitInput = Parameters<
  LudyClient['hr']['appraisal']['selfSubmit']
>[0];

// Segmented pills and constants
export const HR_SELF_GROWTH_PILLS = ['profile-tax', 'compliance', 'growth'] as const;
export type SelfGrowthPill = (typeof HR_SELF_GROWTH_PILLS)[number];

export const HR_PROFILE_CHANGE_KINDS: readonly HrProfileChangeKind[] = [
  'bank_account',
  'contact',
  'address',
  'emergency_contact',
] as const;

export const HR_EMPLOYMENT_LETTER_KINDS: readonly HrEmploymentLetterKind[] = [
  'employment_verification',
  'income_verification',
] as const;

export const HR_DEPENDENT_RELATIONS: readonly HrDependentRelation[] = [
  'child',
  'spouse',
  'parent',
  'other',
] as const;

export const HR_EMPLOYEE_DOCUMENT_KINDS: readonly HrEmployeeDocumentKind[] = [
  'cccd_id',
  'degree_certificate',
  'health_check',
  'tax_commitment_08',
  'prior_decision',
  'other',
] as const;

export const HR_EMPLOYEE_DOCUMENT_FILTER_STATUSES: readonly HrEmployeeDocumentFilterStatus[] = [
  'all',
  'valid',
  'pending_review',
  'expired',
  'revoked',
] as const;

export const HR_PULSE_SCORES = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10] as const;

export const HR_APPRAISAL_RATING_BANDS: readonly HrReviewRatingBand[] = [
  'exceeds',
  'meets',
  'developing',
  'needs_attention',
] as const;

export const HR_SELF_GROWTH_LINKED_QUERY_PREFIXES = [
  'self-profile-changes',
  'self-letters',
  'self-dependents',
  'self-pit-auth',
  'self-certificates',
  'self-emp-docs',
  'self-kudos',
] as const;

export const HR_SELF_GROWTH_SHARED_QUERY_PREFIXES = [
  'self-pulse',
  'okr',
  'appraisal',
] as const;

export const HR_PROFILE_BANK_NAME_MAX = 120;
export const HR_PROFILE_ADDRESS_MAX = 500;
export const HR_PROFILE_EMERGENCY_MIN = 3;
export const HR_PROFILE_EMERGENCY_MAX = 200;
export const HR_ESS_NOTE_MAX = 1000;
export const HR_LETTER_PURPOSE_MAX = 500;
export const HR_DEPENDENT_FULL_NAME_MAX = 200;
export const HR_DEPENDENT_NOTE_MAX = 2000;
export const HR_PIT_TAX_YEAR_MIN = 2020;
export const HR_PIT_TAX_YEAR_MAX = 2100;
export const HR_PIT_NOTE_MAX = 1000;
export const HR_EMPLOYEE_DOCUMENT_TITLE_MAX = 200;
export const HR_EMPLOYEE_DOCUMENT_ISSUER_MAX = 200;
export const HR_EMPLOYEE_DOCUMENT_NOTES_MAX = 1000;
export const HR_KUDOS_TITLE_MAX = 200;
export const HR_KUDOS_SUMMARY_MAX = 2000;
export const HR_PULSE_COMMENT_MAX = 1000;
export const HR_OKR_NOTE_MAX = 2000;
export const HR_APPRAISAL_TEXT_MAX = 2000;

const VN_OFFSET_MS = 7 * 3_600_000;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const BANK_CODE_RE = /^[A-Z0-9]{2,12}$/;
const ACCOUNT_NUMBER_RE = /^[A-Za-z0-9][A-Za-z0-9 .-]*$/;
const PHONE_RE = /^[+0-9][0-9\s().-]{4,38}$/;
const IDENTITY_NUMBER_RE = /^[A-Za-z0-9][A-Za-z0-9 .-]*$/;
const TAX_CODE_RE = /^(\d{10}|\d{12})$/;
const OKR_QUARTER_RE = /^[0-9]{4}-Q[1-4]$/;
const OKR_DECIMAL_RE = /^(?:0|[1-9]\d{0,11})(?:\.\d{1,2})?$/;

// Query keys (all start with 'hr' and scope by serverUrl, orgSlug, userId ?? '')
export function hrSelfProfileChangesQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
) {
  return ['hr', 'self-profile-changes', serverUrl, orgSlug, userId ?? ''] as const;
}

export function hrSelfLettersQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
) {
  return ['hr', 'self-letters', serverUrl, orgSlug, userId ?? ''] as const;
}

export function hrSelfDependentsQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
) {
  return ['hr', 'self-dependents', serverUrl, orgSlug, userId ?? ''] as const;
}

export function hrSelfPitAuthQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  taxYear: number | null,
) {
  return ['hr', 'self-pit-auth', serverUrl, orgSlug, userId ?? '', taxYear ?? 'current'] as const;
}

export function hrSelfCertificatesQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
) {
  return ['hr', 'self-certificates', serverUrl, orgSlug, userId ?? ''] as const;
}

export function hrSelfEmpDocsQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  status: HrEmployeeDocumentFilterStatus,
) {
  return ['hr', 'self-emp-docs', serverUrl, orgSlug, userId ?? '', status] as const;
}

export function hrSelfKudosQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
) {
  return ['hr', 'self-kudos', serverUrl, orgSlug, userId ?? ''] as const;
}

export function hrSelfPulseQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
) {
  return ['hr', 'self-pulse', serverUrl, orgSlug, userId ?? ''] as const;
}

export function hrSelfPulseResultsQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  surveyId: string,
) {
  return ['hr', 'self-pulse', serverUrl, orgSlug, userId ?? '', 'results', surveyId] as const;
}

export function hrOkrQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  quarter: string,
) {
  return ['hr', 'okr', serverUrl, orgSlug, userId ?? '', quarter] as const;
}

export function hrAppraisalQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
) {
  return ['hr', 'appraisal', serverUrl, orgSlug, userId ?? ''] as const;
}

// Role & unlinked gating
export function canOpenSelfGrowthSubTab(role: OrgRole): boolean {
  return canAccessHrSelfService(role);
}

export function resolveInitialSelfGrowthPill(employeeLinked: boolean): SelfGrowthPill {
  return employeeLinked ? 'profile-tax' : 'growth';
}

export function isLinkedOnlySelfGrowthPill(pill: SelfGrowthPill): boolean {
  return pill === 'profile-tax' || pill === 'compliance';
}

export function isEmployeeActiveForWrites(
  employeeLinked: boolean,
  employeeStatus: HrSelfProfile['status'] | null | undefined,
): boolean {
  return employeeLinked && employeeStatus === 'active';
}

// Sealed local-memory draft state & explicit wipe helpers
export interface SealedProfileBankDraft {
  bankAccountNumber: string;
}

export interface SealedDependentDraft {
  identityNumber: string;
  taxCode: string;
}

export function createEmptySealedBankDraft(): SealedProfileBankDraft {
  return { bankAccountNumber: '' };
}

export function wipeSealedBankDraft(): SealedProfileBankDraft {
  return { bankAccountNumber: '' };
}

export function createEmptySealedDependentDraft(): SealedDependentDraft {
  return { identityNumber: '', taxCode: '' };
}

export function wipeSealedDependentDraft(): SealedDependentDraft {
  return { identityNumber: '', taxCode: '' };
}

export function hasSealedDraftValues(
  bank: SealedProfileBankDraft,
  dep: SealedDependentDraft,
): boolean {
  return (
    bank.bankAccountNumber.length > 0 ||
    dep.identityNumber.length > 0 ||
    dep.taxCode.length > 0
  );
}

// Error classification
export type SelfGrowthFailureReason =
  | HrActionFailureReason
  | 'employee-erased'
  | 'employee-inactive'
  | 'bank-unknown'
  | 'invalid-dates'
  | 'document-self-update-forbidden'
  | 'kudos-self-forbidden'
  | 'pulse-already-submitted'
  | 'pulse-not-started'
  | 'pulse-expired'
  | 'pulse-closed'
  | 'appraisal-cycle-not-open'
  | 'appraisal-invalid-step'
  | 'appraisal-finalized'
  | 'validation'
  | 'conflict'
  | 'rate-limited';

export function classifySelfGrowthError(error: unknown): {
  reason: SelfGrowthFailureReason;
  code: string | null;
  status: number | null;
  message: string;
} {
  const base = classifyHrActionError(error);
  if (
    base.reason === 'kernel-step-up' ||
    base.reason === 'auth' ||
    base.reason === 'module-disabled' ||
    base.reason === 'not-linked'
  ) {
    return base;
  }
  const { code, status, message } = readErrorCodeAndStatus(error);
  if (code === 'HR_EMPLOYEE_ERASED') {
    return { reason: 'employee-erased', code, status, message };
  }
  if (code === 'HR_EMPLOYEE_INACTIVE') {
    return { reason: 'employee-inactive', code, status, message };
  }
  if (code === 'HR_BANK_UNKNOWN') {
    return { reason: 'bank-unknown', code, status, message };
  }
  if (code === 'HR_DOCUMENT_INVALID_DATES') {
    return { reason: 'invalid-dates', code, status, message };
  }
  if (code === 'HR_DOCUMENT_SELF_UPDATE_FORBIDDEN') {
    return { reason: 'document-self-update-forbidden', code, status, message };
  }
  if (code === 'HR_KUDOS_SELF_FORBIDDEN') {
    return { reason: 'kudos-self-forbidden', code, status, message };
  }
  if (code === 'HR_PULSE_ALREADY_SUBMITTED') {
    return { reason: 'pulse-already-submitted', code, status, message };
  }
  if (code === 'HR_PULSE_SURVEY_NOT_STARTED') {
    return { reason: 'pulse-not-started', code, status, message };
  }
  if (code === 'HR_PULSE_SURVEY_EXPIRED') {
    return { reason: 'pulse-expired', code, status, message };
  }
  if (code === 'HR_PULSE_SURVEY_CLOSED_OR_OUT_OF_SCOPE') {
    return { reason: 'pulse-closed', code, status, message };
  }
  if (code === 'HR_REVIEW_CYCLE_NOT_OPEN') {
    return { reason: 'appraisal-cycle-not-open', code, status, message };
  }
  if (code === 'HR_REVIEW_INVALID_STEP') {
    return { reason: 'appraisal-invalid-step', code, status, message };
  }
  if (code === 'HR_REVIEW_FINALIZED_IMMUTABLE') {
    return { reason: 'appraisal-finalized', code, status, message };
  }
  if (
    code === 'HR_PROFILE_CHANGE_NOT_FOUND' ||
    code === 'HR_EMPLOYMENT_LETTER_NOT_FOUND' ||
    code === 'HR_DEPENDENT_REQUEST_NOT_FOUND' ||
    code === 'HR_DOCUMENT_NOT_FOUND' ||
    code === 'HR_DOCUMENT_FILE_NOT_FOUND' ||
    code === 'HR_EMPLOYEE_NOT_FOUND' ||
    code === 'HR_PULSE_SURVEY_NOT_FOUND' ||
    code === 'HR_OKR_KEY_RESULT_NOT_FOUND' ||
    code === 'HR_OKR_OBJECTIVE_NOT_FOUND' ||
    code === 'HR_REVIEW_PARTICIPANT_NOT_FOUND'
  ) {
    return { reason: 'not-found', code, status, message };
  }
  if (
    code === 'HR_PROFILE_CHANGE_INVALID_STATE' ||
    code === 'HR_EMPLOYMENT_LETTER_INVALID_STATE' ||
    code === 'HR_DEPENDENT_REQUEST_INVALID_STATE' ||
    code === 'HR_PIT_FINALIZATION_INVALID_STATE' ||
    status === 409
  ) {
    return { reason: 'conflict', code, status, message };
  }
  if (code === 'RATE_LIMITED' || status === 429) {
    return { reason: 'rate-limited', code, status, message };
  }
  if (code === 'VALIDATION' || status === 422) {
    return { reason: 'validation', code, status, message };
  }
  return base;
}

export function selfGrowthFailureMessageKey(reason: SelfGrowthFailureReason): MessageKey {
  switch (reason) {
    case 'employee-erased':
      return 'hr.selfGrowth.error.employeeErased';
    case 'employee-inactive':
      return 'hr.selfGrowth.error.employeeInactive';
    case 'bank-unknown':
      return 'hr.selfGrowth.error.bankUnknown';
    case 'invalid-dates':
      return 'hr.selfGrowth.error.invalidDates';
    case 'document-self-update-forbidden':
      return 'hr.selfGrowth.error.documentSelfUpdateForbidden';
    case 'kudos-self-forbidden':
      return 'hr.selfGrowth.error.kudosSelfForbidden';
    case 'pulse-already-submitted':
      return 'hr.selfGrowth.error.pulseAlreadySubmitted';
    case 'pulse-not-started':
      return 'hr.selfGrowth.error.pulseNotStarted';
    case 'pulse-expired':
      return 'hr.selfGrowth.error.pulseExpired';
    case 'pulse-closed':
      return 'hr.selfGrowth.error.pulseClosed';
    case 'appraisal-cycle-not-open':
      return 'hr.selfGrowth.error.appraisalCycleNotOpen';
    case 'appraisal-invalid-step':
      return 'hr.selfGrowth.error.appraisalInvalidStep';
    case 'appraisal-finalized':
      return 'hr.selfGrowth.error.appraisalFinalized';
    case 'validation':
      return 'hr.selfGrowth.error.validation';
    case 'conflict':
      return 'hr.selfGrowth.error.conflict';
    case 'rate-limited':
      return 'hr.selfGrowth.error.rateLimited';
    case 'refused':
      return 'hr.selfGrowth.error.generic';
    default:
      return hrFailureMessageKey(reason);
  }
}

// Pure date, quarter, and string helpers
function cleanId(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function cleanBoundedText(
  raw: string | null | undefined,
  maxLength: number,
): { ok: true; value: string | undefined } | { ok: false } {
  if (raw === null || raw === undefined) return { ok: true, value: undefined };
  if (raw.includes('\u0000')) return { ok: false };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: undefined };
  if (trimmed.length > maxLength) return { ok: false };
  return { ok: true, value: trimmed };
}

export function isValidLocalDate(raw: string | null | undefined): boolean {
  if (!raw) return false;
  const trimmed = raw.trim();
  const match = DATE_RE.exec(trimmed);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const utc = Date.UTC(year, month - 1, day);
  const check = new Date(utc);
  return (
    check.getUTCFullYear() === year &&
    check.getUTCMonth() + 1 === month &&
    check.getUTCDate() === day
  );
}

export function isValidBirthDate(
  raw: string | null | undefined,
  todayVn: string = vietnamTodayDate(),
): boolean {
  if (!raw || !isValidLocalDate(raw)) return false;
  const trimmed = raw.trim();
  return trimmed >= '1900-01-01' && trimmed <= todayVn;
}

export function vietnamCurrentQuarter(now: Date = new Date()): string {
  const vnDate = new Date(now.getTime() + VN_OFFSET_MS);
  const year = vnDate.getUTCFullYear();
  const month = vnDate.getUTCMonth() + 1;
  const quarter = Math.floor((month - 1) / 3) + 1;
  return `${year}-Q${quarter}`;
}

export function vietnamCurrentYear(now: Date = new Date()): number {
  return new Date(now.getTime() + VN_OFFSET_MS).getUTCFullYear();
}

export function isValidOkrQuarter(raw: string | null | undefined): boolean {
  if (!raw) return false;
  return OKR_QUARTER_RE.test(raw.trim());
}

// Decimal-string normalization and pure BigInt comparison (zero JS float math)
export function normalizeOkrDecimalInput(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let cleaned = raw.trim();
  if (!cleaned || cleaned.includes('\u0000')) return null;
  if (!cleaned.includes('.') && cleaned.includes(',')) {
    const commaCount = cleaned.split(',').length - 1;
    if (commaCount === 1) {
      cleaned = cleaned.replace(',', '.');
    }
  }
  if (!OKR_DECIMAL_RE.test(cleaned)) return null;
  return cleaned;
}

function toScaledDecimalBigInt(decimalStr: string): bigint | null {
  if (!OKR_DECIMAL_RE.test(decimalStr)) return null;
  const [intPart, fracPart = ''] = decimalStr.split('.');
  return BigInt(intPart ?? '0') * 100n + BigInt(fracPart.padEnd(2, '0'));
}

export function compareOkrDecimalStrings(a: string, b: string): number | null {
  const scaledA = toScaledDecimalBigInt(a);
  const scaledB = toScaledDecimalBigInt(b);
  if (scaledA === null || scaledB === null) return null;
  if (scaledA < scaledB) return -1;
  if (scaledA > scaledB) return 1;
  return 0;
}

export function formatOkrMetricValue(
  raw: string,
  metricType: HrOkrMetricType,
  unit: string | null | undefined,
  locale: Locale = 'vi',
): string {
  if (metricType === 'currency') {
    return formatMoney(raw, 'VND', locale) || raw;
  }
  const formatted = formatDecimalString(raw, locale) || raw;
  if (metricType === 'percent') {
    return `${formatted}%`;
  }
  const cleanUnit = unit?.trim();
  return cleanUnit ? `${formatted} ${cleanUnit}` : formatted;
}

// Input builders (strictly aligned with @ludy/kernel-contract Zod schemas)
export function buildProfileChangeSubmitInput(input: {
  requestKind: HrProfileChangeKind;
  bankCode?: string | null;
  bankName?: string | null;
  bankAccountNumber?: string | null;
  phone?: string | null;
  address?: string | null;
  emergencyContact?: string | null;
  reason?: string | null;
}):
  | { ok: true; payload: HrSelfProfileChangeSubmitInput }
  | { ok: false; reason: 'validation' } {
  const reasonRes = cleanBoundedText(input.reason, HR_ESS_NOTE_MAX);
  if (!reasonRes.ok) return { ok: false, reason: 'validation' };

  if (input.requestKind === 'bank_account') {
    const bankCode = input.bankCode?.trim().toUpperCase() ?? '';
    const bankAccountNumber = input.bankAccountNumber?.trim() ?? '';
    const bankNameRes = cleanBoundedText(input.bankName, HR_PROFILE_BANK_NAME_MAX);
    if (!bankNameRes.ok) return { ok: false, reason: 'validation' };
    if (
      !BANK_CODE_RE.test(bankCode) ||
      bankAccountNumber.length < 6 ||
      bankAccountNumber.length > 34 ||
      !ACCOUNT_NUMBER_RE.test(bankAccountNumber)
    ) {
      return { ok: false, reason: 'validation' };
    }
    return {
      ok: true,
      payload: {
        requestKind: 'bank_account',
        bankCode,
        bankAccountNumber,
        ...(bankNameRes.value ? { bankName: bankNameRes.value } : {}),
        ...(reasonRes.value ? { reason: reasonRes.value } : {}),
      },
    };
  }

  if (input.requestKind === 'contact') {
    const phoneRes = cleanBoundedText(input.phone, 40);
    if (!phoneRes.ok || !phoneRes.value) return { ok: false, reason: 'validation' };
    if (phoneRes.value.length < 6 || !PHONE_RE.test(phoneRes.value)) {
      return { ok: false, reason: 'validation' };
    }
    return {
      ok: true,
      payload: {
        requestKind: 'contact',
        phone: phoneRes.value,
        ...(reasonRes.value ? { reason: reasonRes.value } : {}),
      },
    };
  }

  if (input.requestKind === 'address') {
    const addrRes = cleanBoundedText(input.address, HR_PROFILE_ADDRESS_MAX);
    if (!addrRes.ok || !addrRes.value) return { ok: false, reason: 'validation' };
    return {
      ok: true,
      payload: {
        requestKind: 'address',
        address: addrRes.value,
        ...(reasonRes.value ? { reason: reasonRes.value } : {}),
      },
    };
  }

  const emergencyRes = cleanBoundedText(input.emergencyContact, HR_PROFILE_EMERGENCY_MAX);
  if (!emergencyRes.ok || !emergencyRes.value || emergencyRes.value.length < HR_PROFILE_EMERGENCY_MIN) {
    return { ok: false, reason: 'validation' };
  }
  return {
    ok: true,
    payload: {
      requestKind: 'emergency_contact',
      emergencyContact: emergencyRes.value,
      ...(reasonRes.value ? { reason: reasonRes.value } : {}),
    },
  };
}

export function buildProfileChangeCancelInput(
  requestId: string,
): { ok: true; payload: HrProfileChangeCancelInput } | { ok: false; reason: 'validation' } {
  const id = cleanId(requestId);
  if (!id) return { ok: false, reason: 'validation' };
  return { ok: true, payload: { requestId: id } };
}

export function buildEmploymentLetterListInput(input?: {
  status?: HrEmploymentLetterStatus | null;
  limit?: number;
}): HrSelfEmploymentLetterListInput {
  const rawLimit = input?.limit;
  const limit =
    rawLimit !== undefined && Number.isFinite(rawLimit)
      ? Math.min(100, Math.max(1, Math.trunc(rawLimit)))
      : 50;
  return {
    ...(input?.status ? { status: input.status } : {}),
    limit,
  };
}

export function buildEmploymentLetterSubmitInput(input: {
  letterKind: HrEmploymentLetterKind;
  includeSalary?: boolean;
  purpose?: string | null;
}):
  | { ok: true; payload: HrSelfEmploymentLetterSubmitInput }
  | { ok: false; reason: 'validation' } {
  const purposeRes = cleanBoundedText(input.purpose, HR_LETTER_PURPOSE_MAX);
  if (!purposeRes.ok) return { ok: false, reason: 'validation' };
  const includeSalary =
    input.letterKind === 'income_verification' ? Boolean(input.includeSalary) : false;
  return {
    ok: true,
    payload: {
      letterKind: input.letterKind,
      includeSalary,
      ...(purposeRes.value ? { purpose: purposeRes.value } : {}),
    },
  };
}

export function buildEmploymentLetterCancelInput(
  requestId: string,
): { ok: true; payload: HrEmploymentLetterCancelInput } | { ok: false; reason: 'validation' } {
  const id = cleanId(requestId);
  if (!id) return { ok: false, reason: 'validation' };
  return { ok: true, payload: { requestId: id } };
}

export function buildDependentSubmitInput(input: {
  fullName: string;
  relationship: HrDependentRelation;
  birthDate?: string | null;
  registeredOn?: string | null;
  identityNumber?: string | null;
  taxCode?: string | null;
  note?: string | null;
  todayVn?: string;
}):
  | { ok: true; payload: HrSelfDependentRequestSubmitInput }
  | { ok: false; reason: 'validation' } {
  const fullNameRes = cleanBoundedText(input.fullName, HR_DEPENDENT_FULL_NAME_MAX);
  if (!fullNameRes.ok || !fullNameRes.value) return { ok: false, reason: 'validation' };

  const noteRes = cleanBoundedText(input.note, HR_DEPENDENT_NOTE_MAX);
  if (!noteRes.ok) return { ok: false, reason: 'validation' };

  const birthRaw = input.birthDate?.trim() ?? '';
  if (birthRaw.length > 0 && !isValidBirthDate(birthRaw, input.todayVn ?? vietnamTodayDate())) {
    return { ok: false, reason: 'validation' };
  }

  const regRaw = input.registeredOn?.trim() ?? '';
  if (regRaw.length > 0 && !isValidLocalDate(regRaw)) {
    return { ok: false, reason: 'validation' };
  }

  const idNumRaw = input.identityNumber?.trim() ?? '';
  if (
    idNumRaw.length > 0 &&
    (idNumRaw.length < 6 || idNumRaw.length > 30 || !IDENTITY_NUMBER_RE.test(idNumRaw))
  ) {
    return { ok: false, reason: 'validation' };
  }

  const taxRaw = input.taxCode?.trim() ?? '';
  if (taxRaw.length > 0 && !TAX_CODE_RE.test(taxRaw)) {
    return { ok: false, reason: 'validation' };
  }

  return {
    ok: true,
    payload: {
      fullName: fullNameRes.value,
      relationship: input.relationship,
      ...(birthRaw.length > 0 ? { birthDate: birthRaw } : {}),
      ...(regRaw.length > 0 ? { registeredOn: regRaw } : {}),
      ...(idNumRaw.length > 0 ? { identityNumber: idNumRaw } : {}),
      ...(taxRaw.length > 0 ? { taxCode: taxRaw } : {}),
      ...(noteRes.value ? { note: noteRes.value } : {}),
    },
  };
}

export function buildDependentCancelInput(
  requestId: string,
): { ok: true; payload: HrDependentRequestCancelInput } | { ok: false; reason: 'validation' } {
  const id = cleanId(requestId);
  if (!id) return { ok: false, reason: 'validation' };
  return { ok: true, payload: { requestId: id } };
}

export function canSubmitPitAuthorization(
  item: Pick<
    HrPitFinalizationItemView,
    'authorizationStatus' | 'employeeStatus' | 'erased'
  > | null,
): boolean {
  if (!item) return true;
  if (item.erased || item.employeeStatus !== 'active') return false;
  return (
    item.authorizationStatus === 'not_requested' ||
    item.authorizationStatus === 'pending_employee' ||
    item.authorizationStatus === 'declined'
  );
}

export function buildPitAuthorizationGetInput(
  taxYear?: number | null,
): HrSelfPitAuthorizationGetInput {
  if (
    taxYear !== null &&
    taxYear !== undefined &&
    Number.isInteger(taxYear) &&
    taxYear >= HR_PIT_TAX_YEAR_MIN &&
    taxYear <= HR_PIT_TAX_YEAR_MAX
  ) {
    return { taxYear };
  }
  return {};
}

export function buildPitAuthorizationSubmitInput(input: {
  taxYear: number;
  singleIncomeAttested: boolean;
  employeeNote?: string | null;
}):
  | { ok: true; payload: HrSelfPitAuthorizationSubmitInput }
  | { ok: false; reason: 'validation' } {
  if (
    !Number.isInteger(input.taxYear) ||
    input.taxYear < HR_PIT_TAX_YEAR_MIN ||
    input.taxYear > HR_PIT_TAX_YEAR_MAX
  ) {
    return { ok: false, reason: 'validation' };
  }
  const noteRes = cleanBoundedText(input.employeeNote, HR_PIT_NOTE_MAX);
  if (!noteRes.ok) return { ok: false, reason: 'validation' };
  return {
    ok: true,
    payload: {
      taxYear: input.taxYear,
      singleIncomeAttested: Boolean(input.singleIncomeAttested),
      ...(noteRes.value ? { employeeNote: noteRes.value } : {}),
    },
  };
}

export function buildSelfCertificatesListInput(input?: {
  expiringWindow?: HrCertificateExpiringWindow | null;
  expiredOnly?: boolean;
}): HrSelfCertificateListInput {
  return {
    ...(input?.expiringWindow ? { expiringWindow: input.expiringWindow } : {}),
    ...(input?.expiredOnly ? { expiredOnly: true } : {}),
  };
}

export function buildSelfEmployeeDocumentsListInput(
  status?: HrEmployeeDocumentFilterStatus | null,
): HrSelfEmployeeDocumentListInput {
  if (
    status === 'all' ||
    status === 'valid' ||
    status === 'pending_review' ||
    status === 'expired' ||
    status === 'revoked'
  ) {
    return { status };
  }
  return {};
}

export function buildEmployeeDocumentSubmitInput(input: {
  documentId?: string | null;
  documentKind: HrEmployeeDocumentKind;
  title: string;
  issuer?: string | null;
  issuedOn?: string | null;
  expiresOn?: string | null;
  notes?: string | null;
}):
  | { ok: true; payload: HrSelfEmployeeDocumentSubmitInput }
  | { ok: false; reason: 'validation' | 'invalid-dates' } {
  const titleRes = cleanBoundedText(input.title, HR_EMPLOYEE_DOCUMENT_TITLE_MAX);
  if (!titleRes.ok || !titleRes.value) return { ok: false, reason: 'validation' };

  const issuerRes = cleanBoundedText(input.issuer, HR_EMPLOYEE_DOCUMENT_ISSUER_MAX);
  if (!issuerRes.ok) return { ok: false, reason: 'validation' };

  const notesRes = cleanBoundedText(input.notes, HR_EMPLOYEE_DOCUMENT_NOTES_MAX);
  if (!notesRes.ok) return { ok: false, reason: 'validation' };

  const issuedRaw = input.issuedOn?.trim() ?? '';
  if (issuedRaw.length > 0 && !isValidLocalDate(issuedRaw)) {
    return { ok: false, reason: 'validation' };
  }

  const expiresRaw = input.expiresOn?.trim() ?? '';
  if (expiresRaw.length > 0 && !isValidLocalDate(expiresRaw)) {
    return { ok: false, reason: 'validation' };
  }

  if (issuedRaw.length > 0 && expiresRaw.length > 0 && expiresRaw < issuedRaw) {
    return { ok: false, reason: 'invalid-dates' };
  }

  const documentId = cleanId(input.documentId);
  return {
    ok: true,
    payload: {
      ...(documentId ? { documentId } : {}),
      documentKind: input.documentKind,
      title: titleRes.value,
      ...(issuerRes.value ? { issuer: issuerRes.value } : {}),
      ...(issuedRaw.length > 0 ? { issuedOn: issuedRaw } : {}),
      ...(expiresRaw.length > 0 ? { expiresOn: expiresRaw } : {}),
      ...(notesRes.value ? { notes: notesRes.value } : {}),
    },
  };
}

export function buildSelfKudosSubmitInput(input: {
  employeeId: string;
  selfEmployeeId?: string | null;
  title: string;
  summary?: string | null;
  issuedOn?: string | null;
}):
  | { ok: true; payload: HrSelfKudosSubmitInput }
  | { ok: false; reason: 'validation' | 'kudos-self-forbidden' } {
  const employeeId = cleanId(input.employeeId);
  if (!employeeId) return { ok: false, reason: 'validation' };
  const selfId = cleanId(input.selfEmployeeId);
  if (selfId && employeeId.toLowerCase() === selfId.toLowerCase()) {
    return { ok: false, reason: 'kudos-self-forbidden' };
  }

  const titleRes = cleanBoundedText(input.title, HR_KUDOS_TITLE_MAX);
  if (!titleRes.ok || !titleRes.value) return { ok: false, reason: 'validation' };

  const summaryRes = cleanBoundedText(input.summary, HR_KUDOS_SUMMARY_MAX);
  if (!summaryRes.ok) return { ok: false, reason: 'validation' };

  const issuedRaw = input.issuedOn?.trim() ?? '';
  if (issuedRaw.length > 0 && !isValidLocalDate(issuedRaw)) {
    return { ok: false, reason: 'validation' };
  }

  return {
    ok: true,
    payload: {
      employeeId,
      title: titleRes.value,
      ...(summaryRes.value ? { summary: summaryRes.value } : {}),
      ...(issuedRaw.length > 0 ? { issuedOn: issuedRaw } : {}),
    },
  };
}

export function filterKudosPeerOptions(
  peers: readonly HrSelfKudosPeerOption[],
  selfEmployeeId: string | null | undefined,
): HrSelfKudosPeerOption[] {
  const selfNorm = selfEmployeeId?.trim().toLowerCase() ?? '';
  if (!selfNorm) return [...peers];
  return peers.filter((p) => p.id.toLowerCase() !== selfNorm);
}

export function buildSelfPulseSubmitInput(input: {
  surveyId: string;
  score: number | null;
  comment?: string | null;
}):
  | { ok: true; payload: HrSelfPulseSubmitInput }
  | { ok: false; reason: 'validation' } {
  const surveyId = cleanId(input.surveyId);
  if (!surveyId) return { ok: false, reason: 'validation' };
  if (
    input.score === null ||
    !Number.isInteger(input.score) ||
    input.score < 0 ||
    input.score > 10
  ) {
    return { ok: false, reason: 'validation' };
  }
  const commentRes = cleanBoundedText(input.comment, HR_PULSE_COMMENT_MAX);
  if (!commentRes.ok) return { ok: false, reason: 'validation' };
  return {
    ok: true,
    payload: {
      surveyId,
      score: input.score,
      ...(commentRes.value ? { comment: commentRes.value } : {}),
    },
  };
}

export function buildOkrTreeInput(quarter?: string | null): HrOkrTreeInput {
  const trimmed = quarter?.trim() ?? '';
  if (isValidOkrQuarter(trimmed)) {
    return { quarter: trimmed };
  }
  return {};
}

export function buildOkrKrCheckinInput(input: {
  keyResultId: string;
  metricType: HrOkrMetricType;
  currentValue?: string | null;
  syncFromProjects?: boolean;
  note?: string | null;
}):
  | { ok: true; payload: HrOkrKeyResultCheckinInput }
  | { ok: false; reason: 'validation' } {
  const keyResultId = cleanId(input.keyResultId);
  if (!keyResultId) return { ok: false, reason: 'validation' };

  const noteRes = cleanBoundedText(input.note, HR_OKR_NOTE_MAX);
  if (!noteRes.ok) return { ok: false, reason: 'validation' };

  if (input.syncFromProjects && input.metricType === 'project_tasks') {
    return {
      ok: true,
      payload: {
        keyResultId,
        syncFromProjects: true,
        ...(noteRes.value ? { note: noteRes.value } : {}),
      },
    };
  }

  if (input.metricType === 'boolean') {
    const cleanBool = input.currentValue?.trim();
    if (cleanBool !== '0' && cleanBool !== '1') {
      return { ok: false, reason: 'validation' };
    }
    return {
      ok: true,
      payload: {
        keyResultId,
        currentValue: cleanBool,
        ...(noteRes.value ? { note: noteRes.value } : {}),
      },
    };
  }

  const normalized = normalizeOkrDecimalInput(input.currentValue);
  if (!normalized) return { ok: false, reason: 'validation' };

  if (input.metricType === 'percent') {
    const cmp = compareOkrDecimalStrings(normalized, '100');
    if (cmp === null || cmp > 0) {
      return { ok: false, reason: 'validation' };
    }
  }

  return {
    ok: true,
    payload: {
      keyResultId,
      currentValue: normalized,
      ...(noteRes.value ? { note: noteRes.value } : {}),
    },
  };
}

export function buildOkrDraftCheckinInput(input: {
  keyResultId: string;
  lang: Locale;
}): { ok: true; payload: HrOkrDraftCheckinInput } | { ok: false; reason: 'validation' } {
  const keyResultId = cleanId(input.keyResultId);
  if (!keyResultId) return { ok: false, reason: 'validation' };
  return {
    ok: true,
    payload: {
      keyResultId,
      lang: input.lang === 'en' ? 'en' : 'vi',
    },
  };
}

export interface ResolvedOkrDraftView {
  isAiDraft: boolean;
  status: HrOkrAiState;
  text: string;
  deterministicSummary: string;
  progressPct: string;
}

export function resolveOkrDraftDisplay(result: HrOkrDraftCheckinResult): ResolvedOkrDraftView {
  const aiText = result.draftNote?.trim() ?? '';
  if (result.status === 'used' && aiText.length > 0) {
    return {
      isAiDraft: true,
      status: 'used',
      text: aiText,
      deterministicSummary: result.deterministicSummary,
      progressPct: result.progressPct,
    };
  }
  return {
    isAiDraft: false,
    status: result.status,
    text: result.deterministicSummary,
    deterministicSummary: result.deterministicSummary,
    progressPct: result.progressPct,
  };
}

export function buildDeterministicOkrCheckinFallback(
  kr: Pick<
    HrOkrKeyResultView,
    | 'title'
    | 'metricType'
    | 'currentValue'
    | 'targetValue'
    | 'unit'
    | 'progressPct'
    | 'completedLinkedTasks'
    | 'totalLinkedTasks'
  >,
  locale: Locale = 'vi',
): string {
  const cur = formatOkrMetricValue(kr.currentValue, kr.metricType, kr.unit, locale);
  const target = formatOkrMetricValue(kr.targetValue, kr.metricType, kr.unit, locale);
  const pct = formatDecimalString(kr.progressPct, locale) || kr.progressPct;
  const tasksPart =
    kr.totalLinkedTasks > 0
      ? locale === 'en'
        ? ` (${kr.completedLinkedTasks}/${kr.totalLinkedTasks} linked tasks done)`
        : ` (${kr.completedLinkedTasks}/${kr.totalLinkedTasks} công việc liên kết đã xong)`
      : '';
  if (locale === 'en') {
    return `${kr.title}: ${cur} / ${target} (${pct}%)${tasksPart}.`;
  }
  return `${kr.title}: ${cur} / ${target} (${pct}%)${tasksPart}.`;
}

export function buildAppraisalSelfListInput(): HrAppraisalListInput {
  return { scope: 'self', stepStatus: 'all', limit: 100 };
}

export function buildAppraisalSelfSubmitInput(input: {
  participantId: string;
  selfRatingBand: HrReviewRatingBand | null;
  selfSummary: string;
  selfHighlights?: string | null;
  selfChallenges?: string | null;
}):
  | { ok: true; payload: HrAppraisalSelfSubmitInput }
  | { ok: false; reason: 'validation' } {
  const participantId = cleanId(input.participantId);
  if (!participantId || !input.selfRatingBand) {
    return { ok: false, reason: 'validation' };
  }
  const summaryRes = cleanBoundedText(input.selfSummary, HR_APPRAISAL_TEXT_MAX);
  if (!summaryRes.ok || !summaryRes.value) return { ok: false, reason: 'validation' };

  const highlightsRes = cleanBoundedText(input.selfHighlights, HR_APPRAISAL_TEXT_MAX);
  if (!highlightsRes.ok) return { ok: false, reason: 'validation' };

  const challengesRes = cleanBoundedText(input.selfChallenges, HR_APPRAISAL_TEXT_MAX);
  if (!challengesRes.ok) return { ok: false, reason: 'validation' };

  return {
    ok: true,
    payload: {
      participantId,
      selfRatingBand: input.selfRatingBand,
      selfSummary: summaryRes.value,
      ...(highlightsRes.value ? { selfHighlights: highlightsRes.value } : {}),
      ...(challengesRes.value ? { selfChallenges: challengesRes.value } : {}),
    },
  };
}

// Badge tones and i18n key mappers
export function requestStatusBadgeTone(
  status: 'pending' | 'approved' | 'rejected' | 'cancelled' | 'issued',
): 'info' | 'warn' | 'danger' | 'success' {
  if (status === 'approved' || status === 'issued') return 'success';
  if (status === 'rejected') return 'danger';
  if (status === 'pending') return 'warn';
  return 'info';
}

export function requestStatusMessageKey(
  status: 'pending' | 'approved' | 'rejected' | 'cancelled' | 'issued',
): MessageKey {
  switch (status) {
    case 'pending':
      return 'hr.selfGrowth.status.pending';
    case 'approved':
      return 'hr.selfGrowth.status.approved';
    case 'rejected':
      return 'hr.selfGrowth.status.rejected';
    case 'issued':
      return 'hr.selfGrowth.status.issued';
    case 'cancelled':
      return 'hr.selfGrowth.status.cancelled';
  }
}

export function profileChangeKindMessageKey(kind: HrProfileChangeKind): MessageKey {
  switch (kind) {
    case 'bank_account':
      return 'hr.selfGrowth.profileChange.kind.bank_account';
    case 'contact':
      return 'hr.selfGrowth.profileChange.kind.contact';
    case 'address':
      return 'hr.selfGrowth.profileChange.kind.address';
    case 'emergency_contact':
      return 'hr.selfGrowth.profileChange.kind.emergency_contact';
  }
}

export function letterKindMessageKey(kind: HrEmploymentLetterKind): MessageKey {
  return kind === 'income_verification'
    ? 'hr.selfGrowth.letters.kind.income_verification'
    : 'hr.selfGrowth.letters.kind.employment_verification';
}

export function dependentRelationMessageKey(relation: HrDependentRelation): MessageKey {
  switch (relation) {
    case 'child':
      return 'hr.selfGrowth.dependents.relation.child';
    case 'spouse':
      return 'hr.selfGrowth.dependents.relation.spouse';
    case 'parent':
      return 'hr.selfGrowth.dependents.relation.parent';
    case 'other':
      return 'hr.selfGrowth.dependents.relation.other';
  }
}

export function pitAuthStatusBadgeTone(
  status: HrPitAuthorizationStatus,
): 'info' | 'warn' | 'danger' | 'success' {
  if (status === 'authorized') return 'success';
  if (status === 'declined') return 'danger';
  if (status === 'pending_employee' || status === 'pending_sign') return 'warn';
  return 'info';
}

export function pitAuthStatusMessageKey(status: HrPitAuthorizationStatus): MessageKey {
  switch (status) {
    case 'not_requested':
      return 'hr.selfGrowth.pit.authStatus.not_requested';
    case 'pending_employee':
      return 'hr.selfGrowth.pit.authStatus.pending_employee';
    case 'pending_sign':
      return 'hr.selfGrowth.pit.authStatus.pending_sign';
    case 'authorized':
      return 'hr.selfGrowth.pit.authStatus.authorized';
    case 'declined':
      return 'hr.selfGrowth.pit.authStatus.declined';
    case 'not_applicable':
      return 'hr.selfGrowth.pit.authStatus.not_applicable';
  }
}

export function pitEligibilityMessageKey(status: HrPitEligibilityStatus): MessageKey {
  switch (status) {
    case 'eligible':
      return 'hr.selfGrowth.pit.eligibility.eligible';
    case 'ineligible_mid_year':
      return 'hr.selfGrowth.pit.eligibility.ineligible_mid_year';
    case 'ineligible_multi_income':
      return 'hr.selfGrowth.pit.eligibility.ineligible_multi_income';
    case 'ineligible_ended':
      return 'hr.selfGrowth.pit.eligibility.ineligible_ended';
    case 'ineligible_flat_tax':
      return 'hr.selfGrowth.pit.eligibility.ineligible_flat_tax';
    case 'unverified':
      return 'hr.selfGrowth.pit.eligibility.unverified';
  }
}

export function certificateCategoryMessageKey(category: HrCertificateCategory): MessageKey {
  switch (category) {
    case 'safety_atld':
      return 'hr.selfGrowth.certificates.category.safety_atld';
    case 'fire_pccc':
      return 'hr.selfGrowth.certificates.category.fire_pccc';
    case 'driver_forklift':
      return 'hr.selfGrowth.certificates.category.driver_forklift';
    case 'practicing_cpa':
      return 'hr.selfGrowth.certificates.category.practicing_cpa';
    case 'food_hygiene':
      return 'hr.selfGrowth.certificates.category.food_hygiene';
    case 'training_course':
      return 'hr.selfGrowth.certificates.category.training_course';
    case 'other':
      return 'hr.selfGrowth.certificates.category.other';
  }
}

export function expiryStateBadgeTone(
  state: HrCertificateExpiryState | HrEmployeeDocumentExpiryState | HrEmployeeDocumentChecklistState,
): 'info' | 'warn' | 'danger' | 'success' {
  if (state === 'valid' || state === 'no_expiry' || state === 'renewed') return 'success';
  if (state === 'expiring_soon' || state === 'pending_review') return 'warn';
  if (state === 'expired' || state === 'revoked' || state === 'missing') return 'danger';
  return 'info';
}

export function expiryStateMessageKey(
  state: HrCertificateExpiryState | HrEmployeeDocumentExpiryState | HrEmployeeDocumentChecklistState,
): MessageKey {
  switch (state) {
    case 'no_expiry':
      return 'hr.selfGrowth.expiry.no_expiry';
    case 'valid':
      return 'hr.selfGrowth.expiry.valid';
    case 'expiring_soon':
      return 'hr.selfGrowth.expiry.expiring_soon';
    case 'expired':
      return 'hr.selfGrowth.expiry.expired';
    case 'renewed':
      return 'hr.selfGrowth.expiry.renewed';
    case 'revoked':
      return 'hr.selfGrowth.expiry.revoked';
    case 'pending_review':
      return 'hr.selfGrowth.expiry.pending_review';
    case 'missing':
      return 'hr.selfGrowth.expiry.missing';
  }
}

export function employeeDocumentKindMessageKey(kind: HrEmployeeDocumentKind): MessageKey {
  switch (kind) {
    case 'cccd_id':
      return 'hr.selfGrowth.docs.kind.cccd_id';
    case 'degree_certificate':
      return 'hr.selfGrowth.docs.kind.degree_certificate';
    case 'health_check':
      return 'hr.selfGrowth.docs.kind.health_check';
    case 'tax_commitment_08':
      return 'hr.selfGrowth.docs.kind.tax_commitment_08';
    case 'prior_decision':
      return 'hr.selfGrowth.docs.kind.prior_decision';
    case 'other':
      return 'hr.selfGrowth.docs.kind.other';
  }
}

export function recognitionKindMessageKey(kind: HrRecognitionDisciplineKind): MessageKey {
  switch (kind) {
    case 'kudos':
      return 'hr.selfGrowth.kudos.entryKind.kudos';
    case 'recognition':
      return 'hr.selfGrowth.kudos.entryKind.recognition';
    case 'discipline':
      return 'hr.selfGrowth.kudos.entryKind.discipline';
  }
}

export function disciplineFormMessageKey(form: HrDisciplineForm): MessageKey {
  switch (form) {
    case 'khien_trach':
      return 'hr.selfGrowth.kudos.disciplineForm.khien_trach';
    case 'keo_dai_nang_luong':
      return 'hr.selfGrowth.kudos.disciplineForm.keo_dai_nang_luong';
    case 'cach_chuc':
      return 'hr.selfGrowth.kudos.disciplineForm.cach_chuc';
    case 'sa_thai':
      return 'hr.selfGrowth.kudos.disciplineForm.sa_thai';
  }
}

export function okrScopeMessageKey(scope: HrOkrScope): MessageKey {
  switch (scope) {
    case 'company':
      return 'hr.selfGrowth.okr.scope.company';
    case 'department':
      return 'hr.selfGrowth.okr.scope.department';
    case 'individual':
      return 'hr.selfGrowth.okr.scope.individual';
  }
}

export function okrAiStateMessageKey(state: HrOkrAiState): MessageKey {
  switch (state) {
    case 'used':
      return 'hr.selfGrowth.okr.aiState.used';
    case 'off':
      return 'hr.selfGrowth.okr.aiState.off';
    case 'budget':
      return 'hr.selfGrowth.okr.aiState.budget';
    case 'busy':
      return 'hr.selfGrowth.okr.aiState.busy';
    case 'no_data':
      return 'hr.selfGrowth.okr.aiState.no_data';
    case 'failed':
      return 'hr.selfGrowth.okr.aiState.failed';
  }
}

export function appraisalStepBadgeTone(
  step: HrReviewStepStatus,
): 'info' | 'warn' | 'danger' | 'success' {
  if (step === 'finalized') return 'success';
  if (step === 'pending_self') return 'warn';
  return 'info';
}

export function appraisalStepMessageKey(step: HrReviewStepStatus): MessageKey {
  switch (step) {
    case 'pending_self':
      return 'hr.selfGrowth.appraisal.step.pending_self';
    case 'pending_manager':
      return 'hr.selfGrowth.appraisal.step.pending_manager';
    case 'pending_final':
      return 'hr.selfGrowth.appraisal.step.pending_final';
    case 'finalized':
      return 'hr.selfGrowth.appraisal.step.finalized';
  }
}

export function appraisalRatingMessageKey(band: HrReviewRatingBand): MessageKey {
  switch (band) {
    case 'exceeds':
      return 'hr.selfGrowth.appraisal.band.exceeds';
    case 'meets':
      return 'hr.selfGrowth.appraisal.band.meets';
    case 'developing':
      return 'hr.selfGrowth.appraisal.band.developing';
    case 'needs_attention':
      return 'hr.selfGrowth.appraisal.band.needs_attention';
  }
}

export function appraisalOutcomeMessageKey(outcome: HrReviewFinalOutcome): MessageKey {
  switch (outcome) {
    case 'keep':
      return 'hr.selfGrowth.appraisal.outcome.keep';
    case 'commend':
      return 'hr.selfGrowth.appraisal.outcome.commend';
    case 'coaching':
      return 'hr.selfGrowth.appraisal.outcome.coaching';
    case 'followup_later':
      return 'hr.selfGrowth.appraisal.outcome.followup_later';
  }
}
