// SPDX-License-Identifier: AGPL-3.0-only
// Mobile HR Staff Lifecycle, Compliance & Growth view (Stage 36 S36-4, issue #9666):
// 3 segmented pills (Profile & Tax, Certificates & Docs, Growth & Goals) with memory-only sealed
// input wipe, unlinked-safe Growth defaults, AI-off deterministic OKR draft fallback, and strict tenancy scoping.

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  ActivityIndicator,
  AppState,
  RefreshControl,
  ScrollView,
  Text,
  TextInput,
  View,
} from 'react-native';
import type { MessageKey } from '../../i18n.ts';
import { clientFor, session, t } from '../../runtime.ts';
import {
  Badge,
  Banner,
  Body,
  CheckboxRow,
  ChoiceChip,
  PrimaryButton,
  SecondaryButton,
  SectionHeading,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import { formatDateShort, type Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import { purgeSelfCommissionQueries } from './commission-model.ts';
import {
  DEFAULT_HR_CURRENCY,
  formatHrMoney,
  resolveHrCurrency,
  type HrLocalizationPack,
} from './currency.ts';
import { HrSelfCommissionSection } from './HrSelfCommissionSection.tsx';
import { formatDecimalString, type HrSelfProfile } from './model.ts';
import {
  cancelHrSelfDependent,
  cancelHrSelfLetter,
  cancelHrSelfProfileChange,
  draftHrOkrCheckin,
  loadHrAppraisalList,
  loadHrOkrTree,
  loadHrSelfCertificates,
  loadHrSelfDependents,
  loadHrSelfEmployeeDocuments,
  loadHrSelfLetters,
  loadHrSelfPitAuthorization,
  loadHrSelfProfileChanges,
  loadHrSelfPulseResults,
  loadHrSelfPulseSurveys,
  loadHrSelfRecognitionDiscipline,
  submitHrAppraisalSelf,
  submitHrOkrKrCheckin,
  submitHrSelfDependent,
  submitHrSelfEmployeeDocument,
  submitHrSelfKudos,
  submitHrSelfLetter,
  submitHrSelfPitAuthorization,
  submitHrSelfProfileChange,
  submitHrSelfPulse,
} from './self-growth-actions.ts';
import {
  appraisalOutcomeMessageKey,
  appraisalRatingMessageKey,
  appraisalStepBadgeTone,
  appraisalStepMessageKey,
  buildDeterministicOkrCheckinFallback,
  canOpenSelfGrowthSubTab,
  canSubmitPitAuthorization,
  certificateCategoryMessageKey,
  createEmptySealedBankDraft,
  createEmptySealedDependentDraft,
  dependentRelationMessageKey,
  disciplineFormMessageKey,
  employeeDocumentKindMessageKey,
  expiryStateBadgeTone,
  expiryStateMessageKey,
  filterKudosPeerOptions,
  formatOkrMetricValue,
  HR_APPRAISAL_RATING_BANDS,
  HR_DEPENDENT_RELATIONS,
  HR_EMPLOYEE_DOCUMENT_FILTER_STATUSES,
  HR_EMPLOYEE_DOCUMENT_KINDS,
  HR_EMPLOYMENT_LETTER_KINDS,
  HR_PROFILE_CHANGE_KINDS,
  HR_PULSE_SCORES,
  HR_SELF_GROWTH_PILLS,
  hrAppraisalQueryKey,
  hrOkrQueryKey,
  hrSelfCertificatesQueryKey,
  hrSelfDependentsQueryKey,
  hrSelfEmpDocsQueryKey,
  hrSelfKudosQueryKey,
  hrSelfLettersQueryKey,
  hrSelfPitAuthQueryKey,
  hrSelfProfileChangesQueryKey,
  hrSelfPulseQueryKey,
  hrSelfPulseResultsQueryKey,
  isEmployeeActiveForWrites,
  letterKindMessageKey,
  okrAiStateMessageKey,
  okrScopeMessageKey,
  pitAuthStatusBadgeTone,
  pitAuthStatusMessageKey,
  pitEligibilityMessageKey,
  profileChangeKindMessageKey,
  recognitionKindMessageKey,
  requestStatusBadgeTone,
  requestStatusMessageKey,
  resolveInitialSelfGrowthPill,
  resolveOkrDraftDisplay,
  selfGrowthFailureMessageKey,
  vietnamCurrentQuarter,
  vietnamCurrentYear,
  wipeSealedBankDraft,
  wipeSealedDependentDraft,
  type HrAppraisalListResult,
  type HrDependentRelation,
  type HrEmployeeDocumentFilterStatus,
  type HrEmployeeDocumentKind,
  type HrEmploymentLetterKind,
  type HrOkrKeyResultView,
  type HrOkrTreeResult,
  type HrProfileChangeKind,
  type HrPulseAggregateView,
  type HrReviewRatingBand,
  type HrSelfCertificateListResult,
  type HrSelfDependentsState,
  type HrSelfEmployeeDocumentListResult,
  type HrSelfEmploymentLetterListResult,
  type HrSelfPitAuthorizationState,
  type HrSelfProfileChangesState,
  type HrSelfPulseSurveyListResult,
  type HrSelfRecognitionDisciplineResult,
  type ResolvedOkrDraftView,
  type SealedDependentDraft,
  type SealedProfileBankDraft,
  type SelfGrowthFailureReason,
  type SelfGrowthPill,
} from './self-growth-model.ts';

export interface HrSelfGrowthViewProps {
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  locale: Locale;
  baseCurrency?: string;
  localizationPack?: HrLocalizationPack;
  employeeLinked: boolean;
  employeeStatus: HrSelfProfile['status'] | null;
  isActiveTab: boolean;
  isReadOnly: boolean;
  headerContent?: ReactNode;
  onScopeRevoked?: (reason: 'module-disabled' | 'auth' | 'not-linked' | 'forbidden') => void;
}

type QueryError = Error & { reason?: SelfGrowthFailureReason };

const PILL_LABEL_KEYS: Record<SelfGrowthPill, MessageKey> = {
  'profile-tax': 'hr.selfGrowth.pills.profileTax',
  compliance: 'hr.selfGrowth.pills.compliance',
  growth: 'hr.selfGrowth.pills.growth',
};

const DOC_FILTER_KEYS: Record<HrEmployeeDocumentFilterStatus, MessageKey> = {
  all: 'hr.selfGrowth.docs.filter.all',
  valid: 'hr.selfGrowth.docs.filter.valid',
  pending_review: 'hr.selfGrowth.docs.filter.pending_review',
  expired: 'hr.selfGrowth.docs.filter.expired',
  revoked: 'hr.selfGrowth.docs.filter.revoked',
};

function recordStatusKey(status: 'active' | 'expunged' | 'revoked'): MessageKey {
  if (status === 'expunged') return 'hr.selfGrowth.kudos.recordStatus.expunged';
  if (status === 'revoked') return 'hr.selfGrowth.kudos.recordStatus.revoked';
  return 'hr.selfGrowth.kudos.recordStatus.active';
}

export function HrSelfGrowthView(props: HrSelfGrowthViewProps) {
  const {
    serverUrl,
    orgSlug,
    userId,
    role,
    locale,
    baseCurrency = DEFAULT_HR_CURRENCY,
    employeeLinked,
    employeeStatus,
    isActiveTab,
    isReadOnly,
    headerContent,
    onScopeRevoked,
  } = props;
  const currency = resolveHrCurrency(baseCurrency);

  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);

  const isAllowed = canOpenSelfGrowthSubTab(role);
  const canWriteLinked = isEmployeeActiveForWrites(employeeLinked, employeeStatus) && !isReadOnly;

  const [pill, setPill] = useState<SelfGrowthPill>(() =>
    resolveInitialSelfGrowthPill(employeeLinked),
  );
  const [feedback, setFeedback] = useState<{ tone: 'info' | 'danger'; text: string } | null>(null);
  const [needsMfaStepUp, setNeedsMfaStepUp] = useState(false);
  const [verifyingMfa, setVerifyingMfa] = useState(false);
  const [busyActions, setBusyActions] = useState<ReadonlySet<string>>(() => new Set());
  const isActionBusy = (key: string) => busyActions.has(key);

  // Pill 1: Profile change form (bankAccountNumber strictly in local sealed state)
  const [profileFormOpen, setProfileFormOpen] = useState(false);
  const [profileKind, setProfileKind] = useState<HrProfileChangeKind>('bank_account');
  const [bankCode, setBankCode] = useState('');
  const [bankName, setBankName] = useState('');
  const [sealedBankDraft, setSealedBankDraft] = useState<SealedProfileBankDraft>(
    createEmptySealedBankDraft,
  );
  const [phoneInput, setPhoneInput] = useState('');
  const [addressInput, setAddressInput] = useState('');
  const [emergencyInput, setEmergencyInput] = useState('');
  const [profileReason, setProfileReason] = useState('');

  // Pill 1: Letters form
  const [letterFormOpen, setLetterFormOpen] = useState(false);
  const [letterKind, setLetterKind] = useState<HrEmploymentLetterKind>('employment_verification');
  const [letterIncludeSalary, setLetterIncludeSalary] = useState(false);
  const [letterPurpose, setLetterPurpose] = useState('');

  // Pill 1: Dependents form (identityNumber & taxCode strictly in local sealed state)
  const [depFormOpen, setDepFormOpen] = useState(false);
  const [depFullName, setDepFullName] = useState('');
  const [depRelation, setDepRelation] = useState<HrDependentRelation>('child');
  const [depBirthDate, setDepBirthDate] = useState('');
  const [depRegisteredOn, setDepRegisteredOn] = useState('');
  const [sealedDependentDraft, setSealedDependentDraft] = useState<SealedDependentDraft>(
    createEmptySealedDependentDraft,
  );
  const [depNote, setDepNote] = useState('');

  // Pill 1: PIT authorization
  const [selectedPitYear, setSelectedPitYear] = useState<number>(() => vietnamCurrentYear());
  const [pitAttested, setPitAttested] = useState(false);
  const [pitNote, setPitNote] = useState('');

  // Pill 2: Employee documents
  const [docFilter, setDocFilter] = useState<HrEmployeeDocumentFilterStatus>('all');
  const [docFormOpen, setDocFormOpen] = useState(false);
  const [docKind, setDocKind] = useState<HrEmployeeDocumentKind>('cccd_id');
  const [docTitle, setDocTitle] = useState('');
  const [docIssuer, setDocIssuer] = useState('');
  const [docIssuedOn, setDocIssuedOn] = useState('');
  const [docExpiresOn, setDocExpiresOn] = useState('');
  const [docNotes, setDocNotes] = useState('');

  // Pill 3: Kudos
  const [kudosFormOpen, setKudosFormOpen] = useState(false);
  const [kudosPeerId, setKudosPeerId] = useState('');
  const [kudosTitle, setKudosTitle] = useState('');
  const [kudosSummary, setKudosSummary] = useState('');

  // Pill 3: Pulse
  const [pulseScoreBySurvey, setPulseScoreBySurvey] = useState<Record<string, number>>({});
  const [pulseCommentBySurvey, setPulseCommentBySurvey] = useState<Record<string, string>>({});
  const [expandedPulseResultsId, setExpandedPulseResultsId] = useState<string | null>(null);

  // Pill 3: OKR
  const [okrQuarter, setOkrQuarter] = useState<string>(() => vietnamCurrentQuarter());
  const [openCheckinKrId, setOpenCheckinKrId] = useState<string | null>(null);
  const [okrValueInput, setOkrValueInput] = useState('');
  const [okrSyncFromProjects, setOkrSyncFromProjects] = useState(false);
  const [okrNoteInput, setOkrNoteInput] = useState('');
  const [okrDraftByKr, setOkrDraftByKr] = useState<Record<string, ResolvedOkrDraftView>>({});

  // Pill 3: Appraisal
  const [openAppraisalId, setOpenAppraisalId] = useState<string | null>(null);
  const [appraisalBand, setAppraisalBand] = useState<HrReviewRatingBand>('meets');
  const [appraisalSummary, setAppraisalSummary] = useState('');
  const [appraisalHighlights, setAppraisalHighlights] = useState('');
  const [appraisalChallenges, setAppraisalChallenges] = useState('');
  const [commissionRefreshSignal, setCommissionRefreshSignal] = useState(0);

  const mountedRef = useRef(true);
  const inFlightRef = useRef<Set<string>>(new Set());
  const seededPitKeyRef = useRef<string | null>(null);
  const currentScope = `${serverUrl}:${orgSlug}:${userId ?? ''}`;
  const scopeRef = useRef(currentScope);
  scopeRef.current = currentScope;

  const wipeAllSealedInputs = useCallback(() => {
    setSealedBankDraft(wipeSealedBankDraft());
    setSealedDependentDraft(wipeSealedDependentDraft());
  }, []);

  const isScopeStillActive = useCallback(
    (callScope: string, signal?: AbortSignal): boolean => {
      if (signal?.aborted) return false;
      if (!mountedRef.current || scopeRef.current !== callScope) return false;
      const cur = session.state();
      const bound = session.boundUserId();
      return (
        cur.status === 'active' &&
        !cur.readOnly &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        (!userId || bound === null || bound === userId)
      );
    },
    [serverUrl, orgSlug, userId],
  );

  // Unmount wipe
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      setSealedBankDraft(wipeSealedBankDraft());
      setSealedDependentDraft(wipeSealedDependentDraft());
      purgeSelfCommissionQueries(qc);
    };
  }, [qc]);

  // Org / user / server switch wipe & reset
  useEffect(() => {
    setPill(resolveInitialSelfGrowthPill(employeeLinked));
    setFeedback(null);
    setNeedsMfaStepUp(false);
    setVerifyingMfa(false);
    setBusyActions(new Set());
    seededPitKeyRef.current = null;
    setProfileFormOpen(false);
    setBankCode('');
    setBankName('');
    setSealedBankDraft(wipeSealedBankDraft());
    setPhoneInput('');
    setAddressInput('');
    setEmergencyInput('');
    setProfileReason('');
    setLetterFormOpen(false);
    setLetterPurpose('');
    setLetterIncludeSalary(false);
    setDepFormOpen(false);
    setDepFullName('');
    setDepBirthDate('');
    setDepRegisteredOn('');
    setSealedDependentDraft(wipeSealedDependentDraft());
    setDepNote('');
    setPitAttested(false);
    setPitNote('');
    setDocFormOpen(false);
    setDocTitle('');
    setDocIssuer('');
    setDocIssuedOn('');
    setDocExpiresOn('');
    setDocNotes('');
    setKudosFormOpen(false);
    setKudosPeerId('');
    setKudosTitle('');
    setKudosSummary('');
    setPulseScoreBySurvey({});
    setPulseCommentBySurvey({});
    setExpandedPulseResultsId(null);
    setOpenCheckinKrId(null);
    setOkrValueInput('');
    setOkrSyncFromProjects(false);
    setOkrNoteInput('');
    setOkrDraftByKr({});
    setOpenAppraisalId(null);
    setAppraisalSummary('');
    setAppraisalHighlights('');
    setAppraisalChallenges('');
    purgeSelfCommissionQueries(qc);
  }, [serverUrl, orgSlug, userId, employeeLinked, qc]);

  // Tab leave, pill leave, read-only, or unlink wipes sealed inputs immediately
  useEffect(() => {
    if (!isActiveTab || isReadOnly || !employeeLinked || pill !== 'profile-tax') {
      wipeAllSealedInputs();
      if (pill !== 'profile-tax') {
        setProfileFormOpen(false);
        setDepFormOpen(false);
      }
    }
    if (!isActiveTab || isReadOnly || !employeeLinked || pill !== 'growth') {
      purgeSelfCommissionQueries(qc);
    }
  }, [isActiveTab, isReadOnly, employeeLinked, pill, wipeAllSealedInputs, qc]);

  // AppState background / inactive wipes sealed inputs immediately
  useEffect(() => {
    const sub = AppState.addEventListener('change', (nextState) => {
      if (nextState !== 'active') {
        wipeAllSealedInputs();
        setProfileFormOpen(false);
        setDepFormOpen(false);
      }
    });
    return () => {
      sub.remove();
    };
  }, [wipeAllSealedInputs]);

  const handleFailure = useCallback(
    (reason: SelfGrowthFailureReason, linkedSource: boolean) => {
      if (reason === 'module-disabled' || reason === 'auth' || reason === 'forbidden') {
        wipeAllSealedInputs();
        onScopeRevoked?.(reason);
        return;
      }
      if (reason === 'not-linked') {
        wipeAllSealedInputs();
        if (linkedSource) {
          onScopeRevoked?.('not-linked');
          return;
        }
        setFeedback({ tone: 'danger', text: t('hr.selfGrowth.unlinkedPulseSubmitHint') });
        return;
      }
      if (reason === 'employee-erased' || reason === 'employee-inactive') {
        wipeAllSealedInputs();
        setProfileFormOpen(false);
        setDepFormOpen(false);
      }
      if (reason === 'kernel-step-up') {
        setNeedsMfaStepUp(true);
      }
      setFeedback({ tone: 'danger', text: t(selfGrowthFailureMessageKey(reason)) });
    },
    [onScopeRevoked, wipeAllSealedInputs],
  );

  const canQueryLinked = isAllowed && !isReadOnly && isActiveTab && employeeLinked;
  const canQueryShared = isAllowed && !isReadOnly && isActiveTab;

  const actionDeps = useMemo(
    () => ({
      client,
      isOffline: isReadOnly,
      onKernelError: (err: unknown) => void session.reportKernelError(err),
    }),
    [client, isReadOnly],
  );

  // Pill 1 Queries (linked-only)
  const profileChangesQuery = useQuery<HrSelfProfileChangesState, QueryError>({
    queryKey: hrSelfProfileChangesQueryKey(serverUrl, orgSlug, userId),
    queryFn: async ({ signal }) => {
      const callScope = scopeRef.current;
      const outcome = await loadHrSelfProfileChanges(actionDeps);
      if (!isScopeStillActive(callScope, signal)) throw new Error('stale-session');
      if (!outcome.ok) {
        handleFailure(outcome.reason, true);
        throw Object.assign(new Error(outcome.message ?? outcome.reason), {
          reason: outcome.reason,
        });
      }
      return outcome.value;
    },
    enabled: canQueryLinked && pill === 'profile-tax',
    retry: false,
    staleTime: 15_000,
  });

  const lettersQuery = useQuery<HrSelfEmploymentLetterListResult, QueryError>({
    queryKey: hrSelfLettersQueryKey(serverUrl, orgSlug, userId),
    queryFn: async ({ signal }) => {
      const callScope = scopeRef.current;
      const outcome = await loadHrSelfLetters(actionDeps);
      if (!isScopeStillActive(callScope, signal)) throw new Error('stale-session');
      if (!outcome.ok) {
        handleFailure(outcome.reason, true);
        throw Object.assign(new Error(outcome.message ?? outcome.reason), {
          reason: outcome.reason,
        });
      }
      return outcome.value;
    },
    enabled: canQueryLinked && pill === 'profile-tax',
    retry: false,
    staleTime: 15_000,
  });

  const dependentsQuery = useQuery<HrSelfDependentsState, QueryError>({
    queryKey: hrSelfDependentsQueryKey(serverUrl, orgSlug, userId),
    queryFn: async ({ signal }) => {
      const callScope = scopeRef.current;
      const outcome = await loadHrSelfDependents(actionDeps);
      if (!isScopeStillActive(callScope, signal)) throw new Error('stale-session');
      if (!outcome.ok) {
        handleFailure(outcome.reason, true);
        throw Object.assign(new Error(outcome.message ?? outcome.reason), {
          reason: outcome.reason,
        });
      }
      return outcome.value;
    },
    enabled: canQueryLinked && pill === 'profile-tax',
    retry: false,
    staleTime: 15_000,
  });

  const pitAuthQuery = useQuery<HrSelfPitAuthorizationState, QueryError>({
    queryKey: hrSelfPitAuthQueryKey(serverUrl, orgSlug, userId, selectedPitYear),
    queryFn: async ({ signal }) => {
      const callScope = scopeRef.current;
      const outcome = await loadHrSelfPitAuthorization(actionDeps, selectedPitYear);
      if (!isScopeStillActive(callScope, signal)) throw new Error('stale-session');
      if (!outcome.ok) {
        handleFailure(outcome.reason, true);
        throw Object.assign(new Error(outcome.message ?? outcome.reason), {
          reason: outcome.reason,
        });
      }
      return outcome.value;
    },
    enabled: canQueryLinked && pill === 'profile-tax',
    retry: false,
    staleTime: 15_000,
  });

  useEffect(() => {
    const pitKey = `${currentScope}:${selectedPitYear}`;
    if (!pitAuthQuery.data || seededPitKeyRef.current === pitKey) return;
    seededPitKeyRef.current = pitKey;
    if (pitAuthQuery.data.item) {
      setPitAttested(pitAuthQuery.data.item.singleIncomeAttested);
      setPitNote(pitAuthQuery.data.item.employeeNote ?? '');
    } else {
      setPitAttested(false);
      setPitNote('');
    }
  }, [pitAuthQuery.data, currentScope, selectedPitYear]);

  // Pill 2 Queries (linked-only)
  const certificatesQuery = useQuery<HrSelfCertificateListResult, QueryError>({
    queryKey: hrSelfCertificatesQueryKey(serverUrl, orgSlug, userId),
    queryFn: async ({ signal }) => {
      const callScope = scopeRef.current;
      const outcome = await loadHrSelfCertificates(actionDeps);
      if (!isScopeStillActive(callScope, signal)) throw new Error('stale-session');
      if (!outcome.ok) {
        handleFailure(outcome.reason, true);
        throw Object.assign(new Error(outcome.message ?? outcome.reason), {
          reason: outcome.reason,
        });
      }
      return outcome.value;
    },
    enabled: canQueryLinked && pill === 'compliance',
    retry: false,
    staleTime: 30_000,
  });

  const empDocsQuery = useQuery<HrSelfEmployeeDocumentListResult, QueryError>({
    queryKey: hrSelfEmpDocsQueryKey(serverUrl, orgSlug, userId, docFilter),
    queryFn: async ({ signal }) => {
      const callScope = scopeRef.current;
      const outcome = await loadHrSelfEmployeeDocuments(actionDeps, docFilter);
      if (!isScopeStillActive(callScope, signal)) throw new Error('stale-session');
      if (!outcome.ok) {
        handleFailure(outcome.reason, true);
        throw Object.assign(new Error(outcome.message ?? outcome.reason), {
          reason: outcome.reason,
        });
      }
      return outcome.value;
    },
    enabled: canQueryLinked && pill === 'compliance',
    retry: false,
    staleTime: 15_000,
  });

  // Pill 3 Queries (kudos is linked-only; pulse/okr/appraisal work even unlinked!)
  const kudosQuery = useQuery<HrSelfRecognitionDisciplineResult, QueryError>({
    queryKey: hrSelfKudosQueryKey(serverUrl, orgSlug, userId),
    queryFn: async ({ signal }) => {
      const callScope = scopeRef.current;
      const outcome = await loadHrSelfRecognitionDiscipline(actionDeps);
      if (!isScopeStillActive(callScope, signal)) throw new Error('stale-session');
      if (!outcome.ok) {
        handleFailure(outcome.reason, true);
        throw Object.assign(new Error(outcome.message ?? outcome.reason), {
          reason: outcome.reason,
        });
      }
      return outcome.value;
    },
    enabled: canQueryLinked && pill === 'growth',
    retry: false,
    staleTime: 15_000,
  });

  const pulseListQuery = useQuery<HrSelfPulseSurveyListResult, QueryError>({
    queryKey: hrSelfPulseQueryKey(serverUrl, orgSlug, userId),
    queryFn: async ({ signal }) => {
      const callScope = scopeRef.current;
      const outcome = await loadHrSelfPulseSurveys(actionDeps);
      if (!isScopeStillActive(callScope, signal)) throw new Error('stale-session');
      if (!outcome.ok) {
        handleFailure(outcome.reason, false);
        throw Object.assign(new Error(outcome.message ?? outcome.reason), {
          reason: outcome.reason,
        });
      }
      return outcome.value;
    },
    enabled: canQueryShared && pill === 'growth',
    retry: false,
    staleTime: 15_000,
  });

  const pulseResultsQuery = useQuery<HrPulseAggregateView, QueryError>({
    queryKey: hrSelfPulseResultsQueryKey(
      serverUrl,
      orgSlug,
      userId,
      expandedPulseResultsId ?? '',
    ),
    queryFn: async ({ signal }) => {
      const callScope = scopeRef.current;
      const outcome = await loadHrSelfPulseResults(actionDeps, expandedPulseResultsId ?? '');
      if (!isScopeStillActive(callScope, signal)) throw new Error('stale-session');
      if (!outcome.ok) {
        handleFailure(outcome.reason, false);
        throw Object.assign(new Error(outcome.message ?? outcome.reason), {
          reason: outcome.reason,
        });
      }
      return outcome.value;
    },
    enabled: canQueryShared && pill === 'growth' && Boolean(expandedPulseResultsId),
    retry: false,
    staleTime: 15_000,
  });

  const okrQuery = useQuery<HrOkrTreeResult, QueryError>({
    queryKey: hrOkrQueryKey(serverUrl, orgSlug, userId, okrQuarter),
    queryFn: async ({ signal }) => {
      const callScope = scopeRef.current;
      const outcome = await loadHrOkrTree(actionDeps, okrQuarter);
      if (!isScopeStillActive(callScope, signal)) throw new Error('stale-session');
      if (!outcome.ok) {
        handleFailure(outcome.reason, false);
        throw Object.assign(new Error(outcome.message ?? outcome.reason), {
          reason: outcome.reason,
        });
      }
      return outcome.value;
    },
    enabled: canQueryShared && pill === 'growth',
    retry: false,
    staleTime: 15_000,
  });

  const appraisalQuery = useQuery<HrAppraisalListResult, QueryError>({
    queryKey: hrAppraisalQueryKey(serverUrl, orgSlug, userId),
    queryFn: async ({ signal }) => {
      const callScope = scopeRef.current;
      const outcome = await loadHrAppraisalList(actionDeps);
      if (!isScopeStillActive(callScope, signal)) throw new Error('stale-session');
      if (!outcome.ok) {
        handleFailure(outcome.reason, false);
        throw Object.assign(new Error(outcome.message ?? outcome.reason), {
          reason: outcome.reason,
        });
      }
      return outcome.value;
    },
    enabled: canQueryShared && pill === 'growth',
    retry: false,
    staleTime: 15_000,
  });

  async function runGuardedAction(actionKey: string, task: () => Promise<void>) {
    if (isReadOnly || inFlightRef.current.has(actionKey)) return;
    const callScope = scopeRef.current;
    inFlightRef.current.add(actionKey);
    setBusyActions((prev) => {
      const next = new Set(prev);
      next.add(actionKey);
      return next;
    });
    setFeedback(null);
    try {
      await task();
    } finally {
      inFlightRef.current.delete(actionKey);
      if (mountedRef.current && scopeRef.current === callScope) {
        setBusyActions((prev) => {
          if (!prev.has(actionKey)) return prev;
          const next = new Set(prev);
          next.delete(actionKey);
          return next;
        });
      }
    }
  }

  async function handleVerifyMfa() {
    if (isReadOnly || verifyingMfa) return;
    const callScope = scopeRef.current;
    setVerifyingMfa(true);
    setFeedback(null);
    try {
      const mfa = await session.stepUpMfa();
      if (!isScopeStillActive(callScope)) return;
      if (!mfa.ok) {
        setFeedback({
          tone: 'danger',
          text:
            mfa.reason === 'cancelled'
              ? t('stepUp.mfaCancelled')
              : mfa.reason === 'account-mismatch'
                ? t('stepUp.accountMismatch')
                : t('stepUp.mfaFailed'),
        });
        return;
      }
      setNeedsMfaStepUp(false);
      await handleRefresh();
    } finally {
      if (mountedRef.current) setVerifyingMfa(false);
    }
  }

  async function handleRefresh() {
    if (isReadOnly) return;
    setFeedback(null);
    if (pill === 'profile-tax' && employeeLinked) {
      await Promise.all([
        profileChangesQuery.refetch(),
        lettersQuery.refetch(),
        dependentsQuery.refetch(),
        pitAuthQuery.refetch(),
      ]);
      return;
    }
    if (pill === 'compliance' && employeeLinked) {
      await Promise.all([certificatesQuery.refetch(), empDocsQuery.refetch()]);
      return;
    }
    if (pill === 'growth') {
      const tasks: Array<Promise<unknown>> = [
        pulseListQuery.refetch(),
        okrQuery.refetch(),
        appraisalQuery.refetch(),
      ];
      if (employeeLinked) {
        setCommissionRefreshSignal((prev) => prev + 1);
        tasks.push(kudosQuery.refetch());
      }
      if (expandedPulseResultsId) tasks.push(pulseResultsQuery.refetch());
      await Promise.all(tasks);
    }
  }

  // Mutation handlers
  async function handleSubmitProfileChange() {
    const callScope = scopeRef.current;
    await runGuardedAction('profile-submit', async () => {
      const outcome = await submitHrSelfProfileChange(actionDeps, {
        requestKind: profileKind,
        bankCode,
        bankName,
        bankAccountNumber: sealedBankDraft.bankAccountNumber,
        phone: phoneInput,
        address: addressInput,
        emergencyContact: emergencyInput,
        reason: profileReason,
      });
      if (!isScopeStillActive(callScope)) {
        wipeAllSealedInputs();
        return;
      }
      if (!outcome.ok) {
        handleFailure(outcome.reason, true);
        return;
      }
      setSealedBankDraft(wipeSealedBankDraft());
      setBankCode('');
      setBankName('');
      setPhoneInput('');
      setAddressInput('');
      setEmergencyInput('');
      setProfileReason('');
      setProfileFormOpen(false);
      setFeedback({ tone: 'info', text: t('hr.selfGrowth.profileChange.submitted') });
      await qc.invalidateQueries({
        queryKey: hrSelfProfileChangesQueryKey(serverUrl, orgSlug, userId),
      });
    });
  }

  async function handleCancelProfileChange(requestId: string) {
    const callScope = scopeRef.current;
    await runGuardedAction(`profile-cancel:${requestId}`, async () => {
      const outcome = await cancelHrSelfProfileChange(actionDeps, requestId);
      if (!isScopeStillActive(callScope)) return;
      if (!outcome.ok) {
        handleFailure(outcome.reason, true);
        return;
      }
      setFeedback({ tone: 'info', text: t('hr.selfGrowth.profileChange.cancelled') });
      await qc.invalidateQueries({
        queryKey: hrSelfProfileChangesQueryKey(serverUrl, orgSlug, userId),
      });
    });
  }

  async function handleSubmitLetter() {
    const callScope = scopeRef.current;
    await runGuardedAction('letter-submit', async () => {
      const outcome = await submitHrSelfLetter(actionDeps, {
        letterKind,
        includeSalary: letterKind === 'income_verification' ? letterIncludeSalary : false,
        purpose: letterPurpose,
      });
      if (!isScopeStillActive(callScope)) return;
      if (!outcome.ok) {
        handleFailure(outcome.reason, true);
        return;
      }
      setLetterPurpose('');
      setLetterIncludeSalary(false);
      setLetterFormOpen(false);
      setFeedback({ tone: 'info', text: t('hr.selfGrowth.letters.submitted') });
      await qc.invalidateQueries({
        queryKey: hrSelfLettersQueryKey(serverUrl, orgSlug, userId),
      });
    });
  }

  async function handleCancelLetter(requestId: string) {
    const callScope = scopeRef.current;
    await runGuardedAction(`letter-cancel:${requestId}`, async () => {
      const outcome = await cancelHrSelfLetter(actionDeps, requestId);
      if (!isScopeStillActive(callScope)) return;
      if (!outcome.ok) {
        handleFailure(outcome.reason, true);
        return;
      }
      setFeedback({ tone: 'info', text: t('hr.selfGrowth.letters.cancelled') });
      await qc.invalidateQueries({
        queryKey: hrSelfLettersQueryKey(serverUrl, orgSlug, userId),
      });
    });
  }

  async function handleSubmitDependent() {
    const callScope = scopeRef.current;
    await runGuardedAction('dep-submit', async () => {
      const outcome = await submitHrSelfDependent(actionDeps, {
        fullName: depFullName,
        relationship: depRelation,
        birthDate: depBirthDate,
        registeredOn: depRegisteredOn,
        identityNumber: sealedDependentDraft.identityNumber,
        taxCode: sealedDependentDraft.taxCode,
        note: depNote,
      });
      if (!isScopeStillActive(callScope)) {
        wipeAllSealedInputs();
        return;
      }
      if (!outcome.ok) {
        handleFailure(outcome.reason, true);
        return;
      }
      setSealedDependentDraft(wipeSealedDependentDraft());
      setDepFullName('');
      setDepBirthDate('');
      setDepRegisteredOn('');
      setDepNote('');
      setDepFormOpen(false);
      setFeedback({ tone: 'info', text: t('hr.selfGrowth.dependents.submitted') });
      await qc.invalidateQueries({
        queryKey: hrSelfDependentsQueryKey(serverUrl, orgSlug, userId),
      });
    });
  }

  async function handleCancelDependent(requestId: string) {
    const callScope = scopeRef.current;
    await runGuardedAction(`dep-cancel:${requestId}`, async () => {
      const outcome = await cancelHrSelfDependent(actionDeps, requestId);
      if (!isScopeStillActive(callScope)) return;
      if (!outcome.ok) {
        handleFailure(outcome.reason, true);
        return;
      }
      setFeedback({ tone: 'info', text: t('hr.selfGrowth.dependents.cancelled') });
      await qc.invalidateQueries({
        queryKey: hrSelfDependentsQueryKey(serverUrl, orgSlug, userId),
      });
    });
  }

  async function handleSubmitPitAuth() {
    const callScope = scopeRef.current;
    await runGuardedAction('pit-submit', async () => {
      const outcome = await submitHrSelfPitAuthorization(actionDeps, {
        taxYear: selectedPitYear,
        singleIncomeAttested: pitAttested,
        employeeNote: pitNote,
      });
      if (!isScopeStillActive(callScope)) return;
      if (!outcome.ok) {
        handleFailure(outcome.reason, true);
        return;
      }
      seededPitKeyRef.current = null;
      setFeedback({
        tone: 'info',
        text: t('hr.selfGrowth.pit.submitted', { year: String(selectedPitYear) }),
      });
      await qc.invalidateQueries({
        queryKey: hrSelfPitAuthQueryKey(serverUrl, orgSlug, userId, selectedPitYear),
      });
    });
  }

  async function handleSubmitEmployeeDoc() {
    const callScope = scopeRef.current;
    await runGuardedAction('doc-submit', async () => {
      const outcome = await submitHrSelfEmployeeDocument(actionDeps, {
        documentKind: docKind,
        title: docTitle,
        issuer: docIssuer,
        issuedOn: docIssuedOn,
        expiresOn: docExpiresOn,
        notes: docNotes,
      });
      if (!isScopeStillActive(callScope)) return;
      if (!outcome.ok) {
        handleFailure(outcome.reason, true);
        return;
      }
      setDocTitle('');
      setDocIssuer('');
      setDocIssuedOn('');
      setDocExpiresOn('');
      setDocNotes('');
      setDocFormOpen(false);
      setFeedback({ tone: 'info', text: t('hr.selfGrowth.docs.submitted') });
      await qc.invalidateQueries({
        queryKey: ['hr', 'self-emp-docs', serverUrl, orgSlug, userId ?? ''],
      });
    });
  }

  async function handleSubmitKudos() {
    const callScope = scopeRef.current;
    await runGuardedAction('kudos-submit', async () => {
      const outcome = await submitHrSelfKudos(actionDeps, {
        employeeId: kudosPeerId,
        selfEmployeeId: kudosQuery.data?.selfEmployeeId ?? null,
        title: kudosTitle,
        summary: kudosSummary,
      });
      if (!isScopeStillActive(callScope)) return;
      if (!outcome.ok) {
        handleFailure(outcome.reason, true);
        return;
      }
      setKudosPeerId('');
      setKudosTitle('');
      setKudosSummary('');
      setKudosFormOpen(false);
      setFeedback({ tone: 'info', text: t('hr.selfGrowth.kudos.submitted') });
      await qc.invalidateQueries({
        queryKey: hrSelfKudosQueryKey(serverUrl, orgSlug, userId),
      });
    });
  }

  async function handleSubmitPulse(surveyId: string) {
    const callScope = scopeRef.current;
    const score = pulseScoreBySurvey[surveyId] ?? null;
    const comment = pulseCommentBySurvey[surveyId] ?? '';
    await runGuardedAction(`pulse-submit:${surveyId}`, async () => {
      const outcome = await submitHrSelfPulse(actionDeps, {
        surveyId,
        score,
        comment,
      });
      if (!isScopeStillActive(callScope)) return;
      if (!outcome.ok) {
        handleFailure(outcome.reason, false);
        return;
      }
      setPulseScoreBySurvey((prev) => {
        const next = { ...prev };
        delete next[surveyId];
        return next;
      });
      setPulseCommentBySurvey((prev) => {
        const next = { ...prev };
        delete next[surveyId];
        return next;
      });
      setFeedback({ tone: 'info', text: t('hr.selfGrowth.pulse.submitted') });
      await qc.invalidateQueries({
        queryKey: ['hr', 'self-pulse', serverUrl, orgSlug, userId ?? ''],
      });
    });
  }

  async function handleDraftOkrCheckin(kr: HrOkrKeyResultView) {
    const callScope = scopeRef.current;
    await runGuardedAction(`okr-draft:${kr.id}`, async () => {
      const outcome = await draftHrOkrCheckin(actionDeps, {
        keyResultId: kr.id,
        lang: locale,
      });
      if (!isScopeStillActive(callScope)) return;
      if (!outcome.ok) {
        if (
          outcome.reason === 'module-disabled' ||
          outcome.reason === 'auth' ||
          outcome.reason === 'forbidden' ||
          outcome.reason === 'kernel-step-up'
        ) {
          handleFailure(outcome.reason, false);
          return;
        }
        const localFallback = buildDeterministicOkrCheckinFallback(kr, locale);
        setOkrDraftByKr((prev) => ({
          ...prev,
          [kr.id]: {
            isAiDraft: false,
            status: 'failed',
            text: localFallback,
            deterministicSummary: localFallback,
            progressPct: kr.progressPct,
          },
        }));
        return;
      }
      const resolved = resolveOkrDraftDisplay(outcome.value);
      setOkrDraftByKr((prev) => ({ ...prev, [kr.id]: resolved }));
    });
  }

  async function handleSubmitOkrCheckin(kr: HrOkrKeyResultView) {
    const callScope = scopeRef.current;
    await runGuardedAction(`okr-checkin:${kr.id}`, async () => {
      const outcome = await submitHrOkrKrCheckin(actionDeps, {
        keyResultId: kr.id,
        metricType: kr.metricType,
        currentValue: okrValueInput,
        syncFromProjects: okrSyncFromProjects,
        note: okrNoteInput,
      });
      if (!isScopeStillActive(callScope)) return;
      if (!outcome.ok) {
        handleFailure(outcome.reason, false);
        return;
      }
      setOpenCheckinKrId(null);
      setOkrValueInput('');
      setOkrSyncFromProjects(false);
      setOkrNoteInput('');
      setOkrDraftByKr((prev) => {
        if (!(kr.id in prev)) return prev;
        const next = { ...prev };
        delete next[kr.id];
        return next;
      });
      setFeedback({ tone: 'info', text: t('hr.selfGrowth.okr.checkinSaved') });
      await qc.invalidateQueries({
        queryKey: ['hr', 'okr', serverUrl, orgSlug, userId ?? ''],
      });
    });
  }

  async function handleSubmitAppraisalSelf(participantId: string) {
    const callScope = scopeRef.current;
    await runGuardedAction(`appraisal-self:${participantId}`, async () => {
      const outcome = await submitHrAppraisalSelf(actionDeps, {
        participantId,
        selfRatingBand: appraisalBand,
        selfSummary: appraisalSummary,
        selfHighlights: appraisalHighlights,
        selfChallenges: appraisalChallenges,
      });
      if (!isScopeStillActive(callScope)) return;
      if (!outcome.ok) {
        handleFailure(outcome.reason, false);
        return;
      }
      setOpenAppraisalId(null);
      setAppraisalSummary('');
      setAppraisalHighlights('');
      setAppraisalChallenges('');
      setFeedback({ tone: 'info', text: t('hr.selfGrowth.appraisal.selfSubmitted') });
      await qc.invalidateQueries({
        queryKey: hrAppraisalQueryKey(serverUrl, orgSlug, userId),
      });
    });
  }

  const isRefreshing =
    profileChangesQuery.isFetching ||
    lettersQuery.isFetching ||
    dependentsQuery.isFetching ||
    pitAuthQuery.isFetching ||
    certificatesQuery.isFetching ||
    empDocsQuery.isFetching ||
    kudosQuery.isFetching ||
    pulseListQuery.isFetching ||
    okrQuery.isFetching ||
    appraisalQuery.isFetching;

  const pitAvailableYears = useMemo(() => {
    const fromServer = pitAuthQuery.data?.availableYears ?? [];
    if (fromServer.length > 0) {
      return fromServer.includes(selectedPitYear)
        ? fromServer
        : [selectedPitYear, ...fromServer];
    }
    const curYear = vietnamCurrentYear();
    return curYear === selectedPitYear ? [curYear, curYear - 1] : [selectedPitYear, curYear];
  }, [pitAuthQuery.data, selectedPitYear]);

  const okrAvailableQuarters = useMemo(() => {
    const fromServer = okrQuery.data?.availableQuarters ?? [];
    if (fromServer.length > 0) {
      return fromServer.includes(okrQuarter) ? fromServer : [okrQuarter, ...fromServer];
    }
    return [okrQuarter];
  }, [okrQuery.data, okrQuarter]);

  const peerOptions = useMemo(
    () => filterKudosPeerOptions(kudosQuery.data?.peerOptions ?? [], kudosQuery.data?.selfEmployeeId),
    [kudosQuery.data],
  );

  if (!isAllowed) {
    return (
      <ScrollView
        style={[styles.scrollContainer, { backgroundColor: palette.background }]}
        contentContainerStyle={styles.scrollContent}
      >
        {headerContent}
        <Banner tone="warn">
          <Body tone="warning">{t('hr.error.viewer')}</Body>
        </Banner>
      </ScrollView>
    );
  }

  const unlinkedLinkedOnlyBanner = (
    <Banner tone="info">
      <Text style={[styles.cardTitle, { color: palette.text }]}>
        {t('hr.selfGrowth.unlinkedBannerTitle')}
      </Text>
      <Body>{t('hr.selfGrowth.unlinkedBannerBody')}</Body>
      <PrimaryButton
        label={t('hr.selfGrowth.unlinkedOpenGrowthBtn')}
        onPress={() => {
          wipeAllSealedInputs();
          setPill('growth');
        }}
      />
    </Banner>
  );

  return (
    <ScrollView
      style={[styles.scrollContainer, { backgroundColor: palette.background }]}
      contentContainerStyle={styles.scrollContent}
      keyboardShouldPersistTaps="handled"
      refreshControl={
        !isReadOnly ? (
          <RefreshControl refreshing={isRefreshing} onRefresh={() => void handleRefresh()} />
        ) : undefined
      }
    >
      {headerContent}

      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        accessibilityRole="tablist"
        style={{ flexGrow: 0 }}
        contentContainerStyle={styles.actionsRow}
      >
        {HR_SELF_GROWTH_PILLS.map((pillId) => (
          <ChoiceChip
            key={pillId}
            accessibilityRole="tab"
            label={t(PILL_LABEL_KEYS[pillId])}
            selected={pill === pillId}
            onPress={() => {
              if (pillId !== pill) {
                wipeAllSealedInputs();
                setFeedback(null);
                setPill(pillId);
              }
            }}
          />
        ))}
      </ScrollView>

      {isReadOnly ? (
        <Banner tone="warn">
          <Body tone="warning">{t('hr.error.offline')}</Body>
        </Banner>
      ) : null}

      {employeeLinked && employeeStatus === 'ended' ? (
        <Banner tone="warn">
          <Body tone="warning">{t('hr.selfGrowth.endedReadOnly')}</Body>
        </Banner>
      ) : null}

      {needsMfaStepUp ? (
        <Banner tone="warn">
          <Body tone="warning">{t('stepUp.kernelMfaPrompt')}</Body>
          <PrimaryButton
            label={verifyingMfa ? t('stepUp.verifying') : t('stepUp.verifyButton')}
            busy={verifyingMfa}
            onPress={() => void handleVerifyMfa()}
          />
        </Banner>
      ) : null}

      {feedback ? (
        <Banner tone={feedback.tone}>
          <Body tone={feedback.tone === 'danger' ? 'danger' : 'normal'}>{feedback.text}</Body>
        </Banner>
      ) : null}

      {/* PILL 1: PROFILE & TAX */}
      {pill === 'profile-tax' ? (
        !employeeLinked ? (
          unlinkedLinkedOnlyBanner
        ) : (
          <View style={{ gap: 14 }}>
            {/* 1.1 Profile Changes */}
            <View
              style={[
                styles.card,
                { borderColor: palette.border, backgroundColor: palette.surface },
              ]}
            >
              <SectionHeading>{t('hr.selfGrowth.profileChange.heading')}</SectionHeading>
              <Body tone="muted">{t('hr.selfGrowth.profileChange.subtitle')}</Body>

              {profileChangesQuery.isPending ? (
                <ActivityIndicator accessibilityLabel={t('hr.selfGrowth.loading')} />
              ) : profileChangesQuery.data ? (
                <View style={{ gap: 4 }}>
                  <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                    {t('hr.selfGrowth.profileChange.currentSnapshot')}
                  </Text>
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {profileChangesQuery.data.hasBankAccount
                      ? t('hr.selfGrowth.profileChange.bankMaskedHas', {
                          bank: profileChangesQuery.data.bankCode ?? '---',
                        })
                      : t('hr.selfGrowth.profileChange.bankMaskedNone')}
                  </Text>
                  {profileChangesQuery.data.phone ? (
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('hr.selfGrowth.profileChange.phoneValue', {
                        value: profileChangesQuery.data.phone,
                      })}
                    </Text>
                  ) : null}
                  {profileChangesQuery.data.address ? (
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('hr.selfGrowth.profileChange.addressValue', {
                        value: profileChangesQuery.data.address,
                      })}
                    </Text>
                  ) : null}
                  {profileChangesQuery.data.emergencyContact ? (
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('hr.selfGrowth.profileChange.emergencyValue', {
                        value: profileChangesQuery.data.emergencyContact,
                      })}
                    </Text>
                  ) : null}
                </View>
              ) : null}

              {canWriteLinked ? (
                <SecondaryButton
                  label={
                    profileFormOpen
                      ? t('hr.selfGrowth.closeForm')
                      : t('hr.selfGrowth.profileChange.openForm')
                  }
                  expanded={profileFormOpen}
                  onPress={() => {
                    if (profileFormOpen) {
                      setSealedBankDraft(wipeSealedBankDraft());
                    }
                    setProfileFormOpen((cur) => !cur);
                  }}
                />
              ) : null}

              {profileFormOpen && canWriteLinked ? (
                <View style={{ gap: 10 }}>
                  <View style={styles.actionsRow}>
                    {HR_PROFILE_CHANGE_KINDS.map((kind) => (
                      <ChoiceChip
                        key={kind}
                        label={t(profileChangeKindMessageKey(kind))}
                        selected={profileKind === kind}
                        onPress={() => {
                          if (kind !== 'bank_account') {
                            setSealedBankDraft(wipeSealedBankDraft());
                          }
                          setProfileKind(kind);
                        }}
                      />
                    ))}
                  </View>

                  {profileKind === 'bank_account' ? (
                    <View style={{ gap: 8 }}>
                      <Text style={[styles.meta, { color: palette.text }]}>
                        {t('hr.selfGrowth.profileChange.bankCodeLabel')}
                      </Text>
                      <TextInput
                        accessibilityLabel={t('hr.selfGrowth.profileChange.bankCodeLabel')}
                        value={bankCode}
                        onChangeText={setBankCode}
                        autoCapitalize="characters"
                        autoCorrect={false}
                        placeholder={t('hr.selfGrowth.profileChange.bankCodePlaceholder')}
                        placeholderTextColor={palette.muted}
                        style={[
                          styles.input,
                          { borderColor: palette.border, color: palette.text },
                        ]}
                      />
                      <Text style={[styles.meta, { color: palette.text }]}>
                        {t('hr.selfGrowth.profileChange.bankNameLabel')}
                      </Text>
                      <TextInput
                        accessibilityLabel={t('hr.selfGrowth.profileChange.bankNameLabel')}
                        value={bankName}
                        onChangeText={setBankName}
                        placeholder={t('hr.selfGrowth.profileChange.bankNamePlaceholder')}
                        placeholderTextColor={palette.muted}
                        style={[
                          styles.input,
                          { borderColor: palette.border, color: palette.text },
                        ]}
                      />
                      <Text style={[styles.meta, { color: palette.text }]}>
                        {t('hr.selfGrowth.profileChange.bankAccountLabel')}
                      </Text>
                      <TextInput
                        accessibilityLabel={t('hr.selfGrowth.profileChange.bankAccountLabel')}
                        value={sealedBankDraft.bankAccountNumber}
                        onChangeText={(text) => setSealedBankDraft({ bankAccountNumber: text })}
                        secureTextEntry
                        autoComplete="off"
                        autoCorrect={false}
                        spellCheck={false}
                        textContentType="none"
                        placeholder={t('hr.selfGrowth.profileChange.bankAccountPlaceholder')}
                        placeholderTextColor={palette.muted}
                        style={[
                          styles.input,
                          { borderColor: palette.border, color: palette.text },
                        ]}
                      />
                      <Body tone="muted">
                        {t('hr.selfGrowth.profileChange.sealedPrivacyNotice')}
                      </Body>
                    </View>
                  ) : null}

                  {profileKind === 'contact' ? (
                    <View style={{ gap: 6 }}>
                      <Text style={[styles.meta, { color: palette.text }]}>
                        {t('hr.selfGrowth.profileChange.phoneLabel')}
                      </Text>
                      <TextInput
                        accessibilityLabel={t('hr.selfGrowth.profileChange.phoneLabel')}
                        value={phoneInput}
                        onChangeText={setPhoneInput}
                        keyboardType="phone-pad"
                        placeholder={t('hr.selfGrowth.profileChange.phonePlaceholder')}
                        placeholderTextColor={palette.muted}
                        style={[
                          styles.input,
                          { borderColor: palette.border, color: palette.text },
                        ]}
                      />
                    </View>
                  ) : null}

                  {profileKind === 'address' ? (
                    <View style={{ gap: 6 }}>
                      <Text style={[styles.meta, { color: palette.text }]}>
                        {t('hr.selfGrowth.profileChange.addressLabel')}
                      </Text>
                      <TextInput
                        accessibilityLabel={t('hr.selfGrowth.profileChange.addressLabel')}
                        value={addressInput}
                        onChangeText={setAddressInput}
                        placeholder={t('hr.selfGrowth.profileChange.addressPlaceholder')}
                        placeholderTextColor={palette.muted}
                        style={[
                          styles.input,
                          { borderColor: palette.border, color: palette.text },
                        ]}
                      />
                    </View>
                  ) : null}

                  {profileKind === 'emergency_contact' ? (
                    <View style={{ gap: 6 }}>
                      <Text style={[styles.meta, { color: palette.text }]}>
                        {t('hr.selfGrowth.profileChange.emergencyLabel')}
                      </Text>
                      <TextInput
                        accessibilityLabel={t('hr.selfGrowth.profileChange.emergencyLabel')}
                        value={emergencyInput}
                        onChangeText={setEmergencyInput}
                        placeholder={t('hr.selfGrowth.profileChange.emergencyPlaceholder')}
                        placeholderTextColor={palette.muted}
                        style={[
                          styles.input,
                          { borderColor: palette.border, color: palette.text },
                        ]}
                      />
                    </View>
                  ) : null}

                  <Text style={[styles.meta, { color: palette.text }]}>
                    {t('hr.selfGrowth.profileChange.reasonLabel')}
                  </Text>
                  <TextInput
                    accessibilityLabel={t('hr.selfGrowth.profileChange.reasonLabel')}
                    value={profileReason}
                    onChangeText={setProfileReason}
                    placeholder={t('hr.selfGrowth.profileChange.reasonPlaceholder')}
                    placeholderTextColor={palette.muted}
                    style={[styles.input, { borderColor: palette.border, color: palette.text }]}
                  />

                  <PrimaryButton
                    label={
                      isActionBusy('profile-submit')
                        ? t('hr.selfGrowth.submitting')
                        : t('hr.selfGrowth.submitAction')
                    }
                    busy={isActionBusy('profile-submit')}
                    onPress={() => void handleSubmitProfileChange()}
                  />
                </View>
              ) : null}

              {profileChangesQuery.data && profileChangesQuery.data.requests.length === 0 ? (
                <Body tone="muted">{t('hr.selfGrowth.profileChange.empty')}</Body>
              ) : (
                profileChangesQuery.data?.requests.map((req) => (
                  <View
                    key={req.id}
                    style={[
                      styles.card,
                      { borderColor: palette.border, backgroundColor: palette.background },
                    ]}
                  >
                    <View style={styles.row}>
                      <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
                        {t(profileChangeKindMessageKey(req.requestKind))}
                      </Text>
                      <Badge
                        tone={requestStatusBadgeTone(req.status)}
                        label={t(requestStatusMessageKey(req.status))}
                      />
                    </View>
                    {req.requestKind === 'bank_account' && req.proposedBankAccountMasked ? (
                      <Text style={[styles.meta, { color: palette.text }]}>
                        {t('hr.selfGrowth.profileChange.proposedBank', {
                          bank: req.proposedBankCode ?? '---',
                          masked: req.proposedBankAccountMasked,
                        })}
                      </Text>
                    ) : null}
                    {req.proposedPhone ? (
                      <Text style={[styles.meta, { color: palette.text }]}>
                        {req.proposedPhone}
                      </Text>
                    ) : null}
                    {req.proposedAddress ? (
                      <Text style={[styles.meta, { color: palette.text }]}>
                        {req.proposedAddress}
                      </Text>
                    ) : null}
                    {req.proposedEmergencyContact ? (
                      <Text style={[styles.meta, { color: palette.text }]}>
                        {req.proposedEmergencyContact}
                      </Text>
                    ) : null}
                    {req.decisionNote ? (
                      <Text style={[styles.meta, { color: palette.muted }]}>
                        {req.decisionNote}
                      </Text>
                    ) : null}
                    {req.status === 'pending' && canWriteLinked ? (
                      <SecondaryButton
                        label={
                          isActionBusy(`profile-cancel:${req.id}`)
                            ? t('hr.selfGrowth.cancelling')
                            : t('hr.selfGrowth.cancelAction')
                        }
                        busy={isActionBusy(`profile-cancel:${req.id}`)}
                        onPress={() => void handleCancelProfileChange(req.id)}
                      />
                    ) : null}
                  </View>
                ))
              )}
            </View>

            {/* 1.2 Employment & Income Letters */}
            <View
              style={[
                styles.card,
                { borderColor: palette.border, backgroundColor: palette.surface },
              ]}
            >
              <SectionHeading>{t('hr.selfGrowth.letters.heading')}</SectionHeading>
              <Body tone="muted">{t('hr.selfGrowth.letters.subtitle')}</Body>
              <Body tone="muted">{t('hr.selfGrowth.letters.webDownloadHint')}</Body>

              {canWriteLinked ? (
                <SecondaryButton
                  label={
                    letterFormOpen
                      ? t('hr.selfGrowth.closeForm')
                      : t('hr.selfGrowth.letters.openForm')
                  }
                  expanded={letterFormOpen}
                  onPress={() => setLetterFormOpen((cur) => !cur)}
                />
              ) : null}

              {letterFormOpen && canWriteLinked ? (
                <View style={{ gap: 10 }}>
                  <View style={styles.actionsRow}>
                    {HR_EMPLOYMENT_LETTER_KINDS.map((kind) => (
                      <ChoiceChip
                        key={kind}
                        label={t(letterKindMessageKey(kind))}
                        selected={letterKind === kind}
                        onPress={() => {
                          setLetterKind(kind);
                          if (kind !== 'income_verification') {
                            setLetterIncludeSalary(false);
                          }
                        }}
                      />
                    ))}
                  </View>
                  {letterKind === 'income_verification' ? (
                    <CheckboxRow
                      label={t('hr.selfGrowth.letters.includeSalary')}
                      checked={letterIncludeSalary}
                      onToggle={() => setLetterIncludeSalary((cur) => !cur)}
                    />
                  ) : null}
                  <Text style={[styles.meta, { color: palette.text }]}>
                    {t('hr.selfGrowth.letters.purposeLabel')}
                  </Text>
                  <TextInput
                    accessibilityLabel={t('hr.selfGrowth.letters.purposeLabel')}
                    value={letterPurpose}
                    onChangeText={setLetterPurpose}
                    placeholder={t('hr.selfGrowth.letters.purposePlaceholder')}
                    placeholderTextColor={palette.muted}
                    style={[styles.input, { borderColor: palette.border, color: palette.text }]}
                  />
                  <PrimaryButton
                    label={
                      isActionBusy('letter-submit')
                        ? t('hr.selfGrowth.submitting')
                        : t('hr.selfGrowth.submitAction')
                    }
                    busy={isActionBusy('letter-submit')}
                    onPress={() => void handleSubmitLetter()}
                  />
                </View>
              ) : null}

              {lettersQuery.isPending ? (
                <ActivityIndicator accessibilityLabel={t('hr.selfGrowth.loading')} />
              ) : lettersQuery.data && lettersQuery.data.length === 0 ? (
                <Body tone="muted">{t('hr.selfGrowth.letters.empty')}</Body>
              ) : (
                lettersQuery.data?.map((letter) => (
                  <View
                    key={letter.id}
                    style={[
                      styles.card,
                      { borderColor: palette.border, backgroundColor: palette.background },
                    ]}
                  >
                    <View style={styles.row}>
                      <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
                        {t(letterKindMessageKey(letter.letterKind))}
                      </Text>
                      <Badge
                        tone={requestStatusBadgeTone(letter.status)}
                        label={t(requestStatusMessageKey(letter.status))}
                      />
                    </View>
                    {letter.includeSalary ? (
                      <Badge tone="info" label={t('hr.selfGrowth.letters.includeSalaryBadge')} />
                    ) : null}
                    {letter.purpose ? (
                      <Text style={[styles.meta, { color: palette.text }]}>{letter.purpose}</Text>
                    ) : null}
                    {letter.decisionNote ? (
                      <Text style={[styles.meta, { color: palette.muted }]}>
                        {letter.decisionNote}
                      </Text>
                    ) : null}
                    {letter.status === 'pending' && canWriteLinked ? (
                      <SecondaryButton
                        label={
                          isActionBusy(`letter-cancel:${letter.id}`)
                            ? t('hr.selfGrowth.cancelling')
                            : t('hr.selfGrowth.cancelAction')
                        }
                        busy={isActionBusy(`letter-cancel:${letter.id}`)}
                        onPress={() => void handleCancelLetter(letter.id)}
                      />
                    ) : null}
                  </View>
                ))
              )}
            </View>

            {/* 1.3 Dependents */}
            <View
              style={[
                styles.card,
                { borderColor: palette.border, backgroundColor: palette.surface },
              ]}
            >
              <SectionHeading>{t('hr.selfGrowth.dependents.heading')}</SectionHeading>
              <Body tone="muted">{t('hr.selfGrowth.dependents.subtitle')}</Body>

              {canWriteLinked ? (
                <SecondaryButton
                  label={
                    depFormOpen
                      ? t('hr.selfGrowth.closeForm')
                      : t('hr.selfGrowth.dependents.openForm')
                  }
                  expanded={depFormOpen}
                  onPress={() => {
                    if (depFormOpen) {
                      setSealedDependentDraft(wipeSealedDependentDraft());
                    }
                    setDepFormOpen((cur) => !cur);
                  }}
                />
              ) : null}

              {depFormOpen && canWriteLinked ? (
                <View style={{ gap: 8 }}>
                  <Text style={[styles.meta, { color: palette.text }]}>
                    {t('hr.selfGrowth.dependents.fullNameLabel')}
                  </Text>
                  <TextInput
                    accessibilityLabel={t('hr.selfGrowth.dependents.fullNameLabel')}
                    value={depFullName}
                    onChangeText={setDepFullName}
                    placeholder={t('hr.selfGrowth.dependents.fullNamePlaceholder')}
                    placeholderTextColor={palette.muted}
                    style={[styles.input, { borderColor: palette.border, color: palette.text }]}
                  />
                  <View style={styles.actionsRow}>
                    {HR_DEPENDENT_RELATIONS.map((rel) => (
                      <ChoiceChip
                        key={rel}
                        label={t(dependentRelationMessageKey(rel))}
                        selected={depRelation === rel}
                        onPress={() => setDepRelation(rel)}
                      />
                    ))}
                  </View>
                  <Text style={[styles.meta, { color: palette.text }]}>
                    {t('hr.selfGrowth.dependents.birthDateLabel')}
                  </Text>
                  <TextInput
                    accessibilityLabel={t('hr.selfGrowth.dependents.birthDateLabel')}
                    value={depBirthDate}
                    onChangeText={setDepBirthDate}
                    placeholder={t('hr.selfGrowth.dependents.birthDatePlaceholder')}
                    placeholderTextColor={palette.muted}
                    style={[styles.input, { borderColor: palette.border, color: palette.text }]}
                  />
                  <Text style={[styles.meta, { color: palette.text }]}>
                    {t('hr.selfGrowth.dependents.registeredOnLabel')}
                  </Text>
                  <TextInput
                    accessibilityLabel={t('hr.selfGrowth.dependents.registeredOnLabel')}
                    value={depRegisteredOn}
                    onChangeText={setDepRegisteredOn}
                    placeholder={t('hr.selfGrowth.dependents.registeredOnPlaceholder')}
                    placeholderTextColor={palette.muted}
                    style={[styles.input, { borderColor: palette.border, color: palette.text }]}
                  />
                  <Text style={[styles.meta, { color: palette.text }]}>
                    {t('hr.selfGrowth.dependents.identityLabel')}
                  </Text>
                  <TextInput
                    accessibilityLabel={t('hr.selfGrowth.dependents.identityLabel')}
                    value={sealedDependentDraft.identityNumber}
                    onChangeText={(text) =>
                      setSealedDependentDraft((cur) => ({ ...cur, identityNumber: text }))
                    }
                    secureTextEntry
                    autoComplete="off"
                    autoCorrect={false}
                    spellCheck={false}
                    textContentType="none"
                    placeholder={t('hr.selfGrowth.dependents.identityPlaceholder')}
                    placeholderTextColor={palette.muted}
                    style={[styles.input, { borderColor: palette.border, color: palette.text }]}
                  />
                  <Text style={[styles.meta, { color: palette.text }]}>
                    {t('hr.selfGrowth.dependents.taxCodeLabel')}
                  </Text>
                  <TextInput
                    accessibilityLabel={t('hr.selfGrowth.dependents.taxCodeLabel')}
                    value={sealedDependentDraft.taxCode}
                    onChangeText={(text) =>
                      setSealedDependentDraft((cur) => ({ ...cur, taxCode: text }))
                    }
                    secureTextEntry
                    autoComplete="off"
                    autoCorrect={false}
                    spellCheck={false}
                    textContentType="none"
                    keyboardType="number-pad"
                    placeholder={t('hr.selfGrowth.dependents.taxCodePlaceholder')}
                    placeholderTextColor={palette.muted}
                    style={[styles.input, { borderColor: palette.border, color: palette.text }]}
                  />
                  <Body tone="muted">{t('hr.selfGrowth.dependents.sealedPrivacyNotice')}</Body>
                  <Text style={[styles.meta, { color: palette.text }]}>
                    {t('hr.selfGrowth.dependents.noteLabel')}
                  </Text>
                  <TextInput
                    accessibilityLabel={t('hr.selfGrowth.dependents.noteLabel')}
                    value={depNote}
                    onChangeText={setDepNote}
                    placeholder={t('hr.selfGrowth.dependents.notePlaceholder')}
                    placeholderTextColor={palette.muted}
                    style={[styles.input, { borderColor: palette.border, color: palette.text }]}
                  />
                  <PrimaryButton
                    label={
                      isActionBusy('dep-submit')
                        ? t('hr.selfGrowth.submitting')
                        : t('hr.selfGrowth.submitAction')
                    }
                    busy={isActionBusy('dep-submit')}
                    onPress={() => void handleSubmitDependent()}
                  />
                </View>
              ) : null}

              {dependentsQuery.isPending ? (
                <ActivityIndicator accessibilityLabel={t('hr.selfGrowth.loading')} />
              ) : dependentsQuery.data ? (
                <View style={{ gap: 10 }}>
                  <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                    {t('hr.selfGrowth.dependents.approvedListTitle', {
                      count: String(dependentsQuery.data.dependents.length),
                    })}
                  </Text>
                  {dependentsQuery.data.dependents.length === 0 ? (
                    <Body tone="muted">{t('hr.selfGrowth.dependents.emptyApproved')}</Body>
                  ) : (
                    dependentsQuery.data.dependents.map((dep) => (
                      <View
                        key={dep.id}
                        style={[
                          styles.card,
                          { borderColor: palette.border, backgroundColor: palette.background },
                        ]}
                      >
                        <View style={styles.row}>
                          <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
                            {dep.displayName}
                          </Text>
                          <Badge tone="info" label={t(dependentRelationMessageKey(dep.relation))} />
                        </View>
                        <Text style={[styles.meta, { color: palette.muted }]}>
                          {t('hr.selfGrowth.dependents.registeredRange', {
                            start: formatDateShort(dep.registeredOn, locale),
                          })}
                        </Text>
                        {dep.endedOn ? (
                          <Text style={[styles.meta, { color: palette.muted }]}>
                            {t('hr.selfGrowth.dependents.endedOn', {
                              date: formatDateShort(dep.endedOn, locale),
                            })}
                          </Text>
                        ) : null}
                        <View style={styles.actionsRow}>
                          {dep.hasIdentityNumber ? (
                            <Badge
                              tone="success"
                              label={t('hr.selfGrowth.dependents.hasIdentityBadge')}
                            />
                          ) : null}
                          {dep.hasTaxCode ? (
                            <Badge
                              tone="success"
                              label={t('hr.selfGrowth.dependents.hasTaxCodeBadge')}
                            />
                          ) : null}
                        </View>
                      </View>
                    ))
                  )}

                  <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                    {t('hr.selfGrowth.dependents.requestsListTitle', {
                      count: String(dependentsQuery.data.requests.length),
                    })}
                  </Text>
                  {dependentsQuery.data.requests.length === 0 ? (
                    <Body tone="muted">{t('hr.selfGrowth.dependents.emptyRequests')}</Body>
                  ) : (
                    dependentsQuery.data.requests.map((req) => (
                      <View
                        key={req.id}
                        style={[
                          styles.card,
                          { borderColor: palette.border, backgroundColor: palette.background },
                        ]}
                      >
                        <View style={styles.row}>
                          <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
                            {req.fullName}
                          </Text>
                          <Badge
                            tone={requestStatusBadgeTone(req.status)}
                            label={t(requestStatusMessageKey(req.status))}
                          />
                        </View>
                        <View style={styles.actionsRow}>
                          <Badge
                            tone="info"
                            label={t(dependentRelationMessageKey(req.relationship))}
                          />
                          {req.hasIdentityNumber ? (
                            <Badge
                              tone="success"
                              label={t('hr.selfGrowth.dependents.hasIdentityBadge')}
                            />
                          ) : null}
                          {req.hasTaxCode ? (
                            <Badge
                              tone="success"
                              label={t('hr.selfGrowth.dependents.hasTaxCodeBadge')}
                            />
                          ) : null}
                        </View>
                        {req.decisionNote ? (
                          <Text style={[styles.meta, { color: palette.muted }]}>
                            {req.decisionNote}
                          </Text>
                        ) : null}
                        {req.status === 'pending' && canWriteLinked ? (
                          <SecondaryButton
                            label={
                              isActionBusy(`dep-cancel:${req.id}`)
                                ? t('hr.selfGrowth.cancelling')
                                : t('hr.selfGrowth.cancelAction')
                            }
                            busy={isActionBusy(`dep-cancel:${req.id}`)}
                            onPress={() => void handleCancelDependent(req.id)}
                          />
                        ) : null}
                      </View>
                    ))
                  )}
                </View>
              ) : null}
            </View>

            {/* 1.4 PIT Authorization */}
            <View
              style={[
                styles.card,
                { borderColor: palette.border, backgroundColor: palette.surface },
              ]}
            >
              <SectionHeading>{t('hr.selfGrowth.pit.heading')}</SectionHeading>
              <Body tone="muted">{t('hr.selfGrowth.pit.subtitle')}</Body>
              <Body tone="muted">{t('hr.selfGrowth.pit.webPdfHint')}</Body>

              <View style={styles.actionsRow}>
                {pitAvailableYears.map((yr) => (
                  <ChoiceChip
                    key={String(yr)}
                    label={String(yr)}
                    selected={selectedPitYear === yr}
                    onPress={() => setSelectedPitYear(yr)}
                  />
                ))}
              </View>

              {pitAuthQuery.isPending ? (
                <ActivityIndicator accessibilityLabel={t('hr.selfGrowth.loading')} />
              ) : pitAuthQuery.data ? (
                <View style={{ gap: 8 }}>
                  {pitAuthQuery.data.item ? (
                    <View style={styles.actionsRow}>
                      <Badge
                        tone={pitAuthStatusBadgeTone(pitAuthQuery.data.item.authorizationStatus)}
                        label={t(pitAuthStatusMessageKey(pitAuthQuery.data.item.authorizationStatus))}
                      />
                      <Badge
                        tone="info"
                        label={t(pitEligibilityMessageKey(pitAuthQuery.data.item.eligibilityStatus))}
                      />
                    </View>
                  ) : null}
                  {pitAuthQuery.data.item?.certificate03Issued &&
                  pitAuthQuery.data.item.certificate03Ref ? (
                    <Text style={[styles.meta, { color: palette.text }]}>
                      {t('hr.selfGrowth.pit.cert03Issued', {
                        ref: pitAuthQuery.data.item.certificate03Ref,
                      })}
                    </Text>
                  ) : null}
                  {pitAuthQuery.data.item?.hrNote ? (
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {pitAuthQuery.data.item.hrNote}
                    </Text>
                  ) : null}

                  {canSubmitPitAuthorization(pitAuthQuery.data.item) && canWriteLinked ? (
                    <View style={{ gap: 8 }}>
                      <CheckboxRow
                        label={t('hr.selfGrowth.pit.singleIncomeCheckbox', {
                          year: String(selectedPitYear),
                        })}
                        checked={pitAttested}
                        onToggle={() => setPitAttested((cur) => !cur)}
                      />
                      <Text style={[styles.meta, { color: palette.text }]}>
                        {t('hr.selfGrowth.pit.noteLabel')}
                      </Text>
                      <TextInput
                        accessibilityLabel={t('hr.selfGrowth.pit.noteLabel')}
                        value={pitNote}
                        onChangeText={setPitNote}
                        placeholder={t('hr.selfGrowth.pit.notePlaceholder')}
                        placeholderTextColor={palette.muted}
                        style={[
                          styles.input,
                          { borderColor: palette.border, color: palette.text },
                        ]}
                      />
                      <PrimaryButton
                        label={
                          isActionBusy('pit-submit')
                            ? t('hr.selfGrowth.submitting')
                            : t('hr.selfGrowth.pit.submitBtn')
                        }
                        busy={isActionBusy('pit-submit')}
                        onPress={() => void handleSubmitPitAuth()}
                      />
                    </View>
                  ) : (
                    <Body tone="muted">
                      {t('hr.selfGrowth.pit.lockedHint', { year: String(selectedPitYear) })}
                    </Body>
                  )}
                </View>
              ) : null}
            </View>
          </View>
        )
      ) : null}

      {/* PILL 2: COMPLIANCE (CERTIFICATES & EMPLOYEE DOCUMENTS) */}
      {pill === 'compliance' ? (
        !employeeLinked ? (
          unlinkedLinkedOnlyBanner
        ) : (
          <View style={{ gap: 14 }}>
            {/* 2.1 Certificates (read-only) */}
            <View
              style={[
                styles.card,
                { borderColor: palette.border, backgroundColor: palette.surface },
              ]}
            >
              <SectionHeading>{t('hr.selfGrowth.certificates.heading')}</SectionHeading>
              <Body tone="muted">{t('hr.selfGrowth.certificates.subtitle')}</Body>

              {certificatesQuery.isPending ? (
                <ActivityIndicator accessibilityLabel={t('hr.selfGrowth.loading')} />
              ) : certificatesQuery.data ? (
                <View style={{ gap: 8 }}>
                  <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                    {t('hr.selfGrowth.certificates.counts', {
                      total: String(certificatesQuery.data.counts.total),
                      valid: String(certificatesQuery.data.counts.valid),
                      expiring: String(certificatesQuery.data.counts.expiringSoon),
                      expired: String(certificatesQuery.data.counts.expired),
                    })}
                  </Text>
                  {certificatesQuery.data.items.length === 0 ? (
                    <Body tone="muted">{t('hr.selfGrowth.certificates.empty')}</Body>
                  ) : (
                    certificatesQuery.data.items.map((cert) => (
                      <View
                        key={cert.id}
                        style={[
                          styles.card,
                          { borderColor: palette.border, backgroundColor: palette.background },
                        ]}
                      >
                        <View style={styles.row}>
                          <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
                            {cert.title}
                          </Text>
                          <Badge
                            tone={expiryStateBadgeTone(cert.expiryState)}
                            label={t(expiryStateMessageKey(cert.expiryState))}
                          />
                        </View>
                        <Badge
                          tone="info"
                          label={t(certificateCategoryMessageKey(cert.category))}
                        />
                        {cert.issuer ? (
                          <Text style={[styles.meta, { color: palette.muted }]}>
                            {t('hr.selfGrowth.certificates.issuerLine', { issuer: cert.issuer })}
                          </Text>
                        ) : null}
                        {cert.certificateNo ? (
                          <Text style={[styles.meta, { color: palette.muted }]}>
                            {t('hr.selfGrowth.certificates.numberLine', {
                              number: cert.certificateNo,
                            })}
                          </Text>
                        ) : null}
                        <Text style={[styles.meta, { color: palette.muted }]}>
                          {cert.expiresOn
                            ? t('hr.selfGrowth.certificates.datesLine', {
                                issued: formatDateShort(cert.issuedOn, locale),
                                expires: formatDateShort(cert.expiresOn, locale),
                              })
                            : t('hr.selfGrowth.certificates.issuedOnlyLine', {
                                issued: formatDateShort(cert.issuedOn, locale),
                              })}
                        </Text>
                        {cert.daysRemaining !== null ? (
                          <Text style={[styles.meta, { color: palette.text }]}>
                            {cert.daysRemaining >= 0
                              ? t('hr.selfGrowth.certificates.daysRemaining', {
                                  days: String(cert.daysRemaining),
                                })
                              : t('hr.selfGrowth.certificates.daysOverdue', {
                                  days: String(Math.abs(cert.daysRemaining)),
                                })}
                          </Text>
                        ) : null}
                      </View>
                    ))
                  )}
                </View>
              ) : null}
            </View>

            {/* 2.2 Employee Documents */}
            <View
              style={[
                styles.card,
                { borderColor: palette.border, backgroundColor: palette.surface },
              ]}
            >
              <SectionHeading>{t('hr.selfGrowth.docs.heading')}</SectionHeading>
              <Body tone="muted">{t('hr.selfGrowth.docs.subtitle')}</Body>
              <Body tone="muted">{t('hr.selfGrowth.docs.webUploadHint')}</Body>

              {empDocsQuery.data ? (
                <View style={{ gap: 8 }}>
                  <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                    {t('hr.selfGrowth.docs.checklistTitle')}
                  </Text>
                  {empDocsQuery.data.checklist.map((item) => (
                    <View key={item.documentKind} style={styles.row}>
                      <Text style={[styles.meta, { color: palette.text, flex: 1 }]}>
                        {t(employeeDocumentKindMessageKey(item.documentKind))}
                      </Text>
                      <Badge
                        tone={expiryStateBadgeTone(item.state)}
                        label={t(expiryStateMessageKey(item.state))}
                      />
                    </View>
                  ))}
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('hr.selfGrowth.docs.counts', {
                      total: String(empDocsQuery.data.counts.total),
                      valid: String(empDocsQuery.data.counts.valid),
                      pending: String(empDocsQuery.data.counts.pendingReview),
                      expired: String(empDocsQuery.data.counts.expired),
                    })}
                  </Text>
                </View>
              ) : null}

              {canWriteLinked ? (
                <SecondaryButton
                  label={
                    docFormOpen ? t('hr.selfGrowth.closeForm') : t('hr.selfGrowth.docs.openForm')
                  }
                  expanded={docFormOpen}
                  onPress={() => setDocFormOpen((cur) => !cur)}
                />
              ) : null}

              {docFormOpen && canWriteLinked ? (
                <View style={{ gap: 8 }}>
                  <View style={styles.actionsRow}>
                    {HR_EMPLOYEE_DOCUMENT_KINDS.map((kind) => (
                      <ChoiceChip
                        key={kind}
                        label={t(employeeDocumentKindMessageKey(kind))}
                        selected={docKind === kind}
                        onPress={() => setDocKind(kind)}
                      />
                    ))}
                  </View>
                  <Text style={[styles.meta, { color: palette.text }]}>
                    {t('hr.selfGrowth.docs.titleLabel')}
                  </Text>
                  <TextInput
                    accessibilityLabel={t('hr.selfGrowth.docs.titleLabel')}
                    value={docTitle}
                    onChangeText={setDocTitle}
                    placeholder={t('hr.selfGrowth.docs.titlePlaceholder')}
                    placeholderTextColor={palette.muted}
                    style={[styles.input, { borderColor: palette.border, color: palette.text }]}
                  />
                  <Text style={[styles.meta, { color: palette.text }]}>
                    {t('hr.selfGrowth.docs.issuerLabel')}
                  </Text>
                  <TextInput
                    accessibilityLabel={t('hr.selfGrowth.docs.issuerLabel')}
                    value={docIssuer}
                    onChangeText={setDocIssuer}
                    placeholder={t('hr.selfGrowth.docs.issuerPlaceholder')}
                    placeholderTextColor={palette.muted}
                    style={[styles.input, { borderColor: palette.border, color: palette.text }]}
                  />
                  <Text style={[styles.meta, { color: palette.text }]}>
                    {t('hr.selfGrowth.docs.issuedOnLabel')}
                  </Text>
                  <TextInput
                    accessibilityLabel={t('hr.selfGrowth.docs.issuedOnLabel')}
                    value={docIssuedOn}
                    onChangeText={setDocIssuedOn}
                    placeholder="2026-01-15"
                    placeholderTextColor={palette.muted}
                    style={[styles.input, { borderColor: palette.border, color: palette.text }]}
                  />
                  <Text style={[styles.meta, { color: palette.text }]}>
                    {t('hr.selfGrowth.docs.expiresOnLabel')}
                  </Text>
                  <TextInput
                    accessibilityLabel={t('hr.selfGrowth.docs.expiresOnLabel')}
                    value={docExpiresOn}
                    onChangeText={setDocExpiresOn}
                    placeholder="2027-01-15"
                    placeholderTextColor={palette.muted}
                    style={[styles.input, { borderColor: palette.border, color: palette.text }]}
                  />
                  <Text style={[styles.meta, { color: palette.text }]}>
                    {t('hr.selfGrowth.docs.notesLabel')}
                  </Text>
                  <TextInput
                    accessibilityLabel={t('hr.selfGrowth.docs.notesLabel')}
                    value={docNotes}
                    onChangeText={setDocNotes}
                    placeholder={t('hr.selfGrowth.docs.notesPlaceholder')}
                    placeholderTextColor={palette.muted}
                    style={[styles.input, { borderColor: palette.border, color: palette.text }]}
                  />
                  <PrimaryButton
                    label={
                      isActionBusy('doc-submit')
                        ? t('hr.selfGrowth.submitting')
                        : t('hr.selfGrowth.submitAction')
                    }
                    busy={isActionBusy('doc-submit')}
                    onPress={() => void handleSubmitEmployeeDoc()}
                  />
                </View>
              ) : null}

              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                style={{ flexGrow: 0 }}
                contentContainerStyle={styles.actionsRow}
              >
                {HR_EMPLOYEE_DOCUMENT_FILTER_STATUSES.map((st) => (
                  <ChoiceChip
                    key={st}
                    label={t(DOC_FILTER_KEYS[st])}
                    selected={docFilter === st}
                    onPress={() => setDocFilter(st)}
                  />
                ))}
              </ScrollView>

              {empDocsQuery.isPending ? (
                <ActivityIndicator accessibilityLabel={t('hr.selfGrowth.loading')} />
              ) : empDocsQuery.data && empDocsQuery.data.items.length === 0 ? (
                <Body tone="muted">{t('hr.selfGrowth.docs.empty')}</Body>
              ) : (
                empDocsQuery.data?.items.map((doc) => (
                  <View
                    key={doc.id}
                    style={[
                      styles.card,
                      { borderColor: palette.border, backgroundColor: palette.background },
                    ]}
                  >
                    <View style={styles.row}>
                      <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
                        {doc.title}
                      </Text>
                      <Badge
                        tone={expiryStateBadgeTone(doc.expiryState)}
                        label={t(expiryStateMessageKey(doc.expiryState))}
                      />
                    </View>
                    <Badge tone="info" label={t(employeeDocumentKindMessageKey(doc.documentKind))} />
                    {doc.issuer ? (
                      <Text style={[styles.meta, { color: palette.muted }]}>{doc.issuer}</Text>
                    ) : null}
                    {doc.notes ? (
                      <Text style={[styles.meta, { color: palette.muted }]}>{doc.notes}</Text>
                    ) : null}
                  </View>
                ))
              )}
            </View>
          </View>
        )
      ) : null}

      {/* PILL 3: GROWTH & GOALS (COMMISSION STATEMENT, KUDOS, PULSE, OKR, APPRAISAL) */}
      {pill === 'growth' ? (
        <View style={{ gap: 14 }}>
          {/* 3.0 Sales Commission Statement (linked-only, auto-hides for non-sales staff) */}
          {employeeLinked ? (
            <HrSelfCommissionSection
              serverUrl={serverUrl}
              orgSlug={orgSlug}
              userId={userId}
              locale={locale}
              baseCurrency={currency}
              employeeLinked={employeeLinked}
              isActive={isActiveTab && pill === 'growth'}
              isReadOnly={isReadOnly}
              refreshSignal={commissionRefreshSignal}
              onScopeRevoked={onScopeRevoked}
            />
          ) : null}

          {/* 3.1 Peer Kudos & Own Records (linked-only) */}
          <View
            style={[
              styles.card,
              { borderColor: palette.border, backgroundColor: palette.surface },
            ]}
          >
            <SectionHeading>{t('hr.selfGrowth.kudos.heading')}</SectionHeading>
            <Body tone="muted">{t('hr.selfGrowth.kudos.subtitle')}</Body>

            {!employeeLinked ? (
              <Banner tone="info">
                <Body>{t('hr.selfGrowth.unlinkedKudosBody')}</Body>
              </Banner>
            ) : kudosQuery.isPending ? (
              <ActivityIndicator accessibilityLabel={t('hr.selfGrowth.loading')} />
            ) : kudosQuery.data ? (
              <View style={{ gap: 10 }}>
                {canWriteLinked ? (
                  <SecondaryButton
                    label={
                      kudosFormOpen
                        ? t('hr.selfGrowth.closeForm')
                        : t('hr.selfGrowth.kudos.openForm')
                    }
                    expanded={kudosFormOpen}
                    onPress={() => setKudosFormOpen((cur) => !cur)}
                  />
                ) : null}

                {kudosFormOpen && canWriteLinked ? (
                  <View style={{ gap: 8 }}>
                    <Text style={[styles.meta, { color: palette.text }]}>
                      {t('hr.selfGrowth.kudos.pickPeer')}
                    </Text>
                    {peerOptions.length === 0 ? (
                      <Body tone="muted">{t('hr.selfGrowth.kudos.noPeers')}</Body>
                    ) : (
                      <View style={styles.actionsRow}>
                        {peerOptions.slice(0, 20).map((peer) => (
                          <ChoiceChip
                            key={peer.id}
                            label={peer.displayName}
                            selected={kudosPeerId === peer.id}
                            onPress={() => setKudosPeerId(peer.id)}
                          />
                        ))}
                      </View>
                    )}
                    <Text style={[styles.meta, { color: palette.text }]}>
                      {t('hr.selfGrowth.kudos.titleLabel')}
                    </Text>
                    <TextInput
                      accessibilityLabel={t('hr.selfGrowth.kudos.titleLabel')}
                      value={kudosTitle}
                      onChangeText={setKudosTitle}
                      placeholder={t('hr.selfGrowth.kudos.titlePlaceholder')}
                      placeholderTextColor={palette.muted}
                      style={[styles.input, { borderColor: palette.border, color: palette.text }]}
                    />
                    <Text style={[styles.meta, { color: palette.text }]}>
                      {t('hr.selfGrowth.kudos.summaryLabel')}
                    </Text>
                    <TextInput
                      accessibilityLabel={t('hr.selfGrowth.kudos.summaryLabel')}
                      value={kudosSummary}
                      onChangeText={setKudosSummary}
                      placeholder={t('hr.selfGrowth.kudos.summaryPlaceholder')}
                      placeholderTextColor={palette.muted}
                      style={[styles.input, { borderColor: palette.border, color: palette.text }]}
                    />
                    <PrimaryButton
                      label={
                        isActionBusy('kudos-submit')
                          ? t('hr.selfGrowth.submitting')
                          : t('hr.selfGrowth.kudos.submitBtn')
                      }
                      busy={isActionBusy('kudos-submit')}
                      onPress={() => void handleSubmitKudos()}
                    />
                  </View>
                ) : null}

                <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                  {t('hr.selfGrowth.kudos.feedTitle', {
                    count: String(kudosQuery.data.kudosFeed.length),
                  })}
                </Text>
                {kudosQuery.data.kudosFeed.length === 0 ? (
                  <Body tone="muted">{t('hr.selfGrowth.kudos.feedEmpty')}</Body>
                ) : (
                  kudosQuery.data.kudosFeed.slice(0, 15).map((item) => (
                    <View
                      key={item.id}
                      style={[
                        styles.card,
                        { borderColor: palette.border, backgroundColor: palette.background },
                      ]}
                    >
                      <Text style={[styles.cardTitle, { color: palette.text }]}>
                        {item.employeeName} · {item.title}
                      </Text>
                      {item.summary ? (
                        <Text style={[styles.meta, { color: palette.text }]}>{item.summary}</Text>
                      ) : null}
                      <Text style={[styles.meta, { color: palette.muted }]}>
                        {formatDateShort(item.issuedOn, locale)}
                        {item.recordedByName
                          ? ` · ${t('hr.selfGrowth.kudos.bySender', { name: item.recordedByName })}`
                          : ''}
                      </Text>
                    </View>
                  ))
                )}

                <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                  {t('hr.selfGrowth.kudos.myRecordsTitle', {
                    count: String(kudosQuery.data.myRecords.length),
                  })}
                </Text>
                {kudosQuery.data.myRecords.length === 0 ? (
                  <Body tone="muted">{t('hr.selfGrowth.kudos.myRecordsEmpty')}</Body>
                ) : (
                  kudosQuery.data.myRecords.map((rec) => (
                    <View
                      key={rec.id}
                      style={[
                        styles.card,
                        { borderColor: palette.border, backgroundColor: palette.background },
                      ]}
                    >
                      <View style={styles.row}>
                        <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
                          {rec.title}
                        </Text>
                        <Badge
                          tone={rec.entryKind === 'discipline' ? 'warn' : 'success'}
                          label={t(recognitionKindMessageKey(rec.entryKind))}
                        />
                      </View>
                      <View style={styles.actionsRow}>
                        <Badge tone="info" label={t(recordStatusKey(rec.status))} />
                        {rec.disciplineForm ? (
                          <Badge
                            tone="danger"
                            label={t(disciplineFormMessageKey(rec.disciplineForm))}
                          />
                        ) : null}
                      </View>
                      {rec.summary ? (
                        <Text style={[styles.meta, { color: palette.text }]}>{rec.summary}</Text>
                      ) : null}
                      {rec.spotBonusAmount ? (
                        <Text style={[styles.meta, { color: palette.text }]}>
                          {t('hr.selfGrowth.kudos.spotBonus', {
                            amount: formatHrMoney(rec.spotBonusAmount, currency, locale),
                          })}
                        </Text>
                      ) : null}
                      {rec.daysUntilExpungement !== null && rec.expungedAfterOn ? (
                        <Text style={[styles.meta, { color: palette.muted }]}>
                          {t('hr.selfGrowth.kudos.expungementDays', {
                            days: String(rec.daysUntilExpungement),
                            date: formatDateShort(rec.expungedAfterOn, locale),
                          })}
                        </Text>
                      ) : null}
                    </View>
                  ))
                )}
              </View>
            ) : null}
          </View>

          {/* 3.2 Pulse Surveys (works unlinked for viewing/results) */}
          <View
            style={[
              styles.card,
              { borderColor: palette.border, backgroundColor: palette.surface },
            ]}
          >
            <SectionHeading>{t('hr.selfGrowth.pulse.heading')}</SectionHeading>
            <Body tone="muted">{t('hr.selfGrowth.pulse.subtitle')}</Body>

            {pulseListQuery.isPending ? (
              <ActivityIndicator accessibilityLabel={t('hr.selfGrowth.loading')} />
            ) : pulseListQuery.data && pulseListQuery.data.length === 0 ? (
              <Body tone="muted">{t('hr.selfGrowth.pulse.empty')}</Body>
            ) : (
              pulseListQuery.data?.map((survey) => {
                const selectedScore = pulseScoreBySurvey[survey.id] ?? null;
                const commentVal = pulseCommentBySurvey[survey.id] ?? '';
                const showingResults = expandedPulseResultsId === survey.id;
                const agg = showingResults ? pulseResultsQuery.data : null;

                return (
                  <View
                    key={survey.id}
                    style={[
                      styles.card,
                      { borderColor: palette.border, backgroundColor: palette.background },
                    ]}
                  >
                    <View style={styles.row}>
                      <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
                        {survey.title}
                      </Text>
                      <Badge
                        tone={survey.status === 'open' ? 'success' : 'info'}
                        label={
                          survey.status === 'open'
                            ? t('hr.selfGrowth.pulse.statusOpen')
                            : t('hr.selfGrowth.pulse.statusClosed')
                        }
                      />
                    </View>
                    {survey.questionPrompt ? (
                      <Text style={[styles.body, { color: palette.text }]}>
                        {survey.questionPrompt}
                      </Text>
                    ) : null}
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('hr.selfGrowth.pulse.metaLine', {
                        closesOn: formatDateShort(survey.closesOn, locale),
                        count: String(survey.responseCount),
                        min: String(survey.minThreshold),
                      })}
                    </Text>

                    {survey.hasSubmitted ? (
                      <Badge tone="success" label={t('hr.selfGrowth.pulse.submittedBadge')} />
                    ) : survey.status === 'open' ? (
                      !employeeLinked ? (
                        <Body tone="muted">{t('hr.selfGrowth.unlinkedPulseSubmitHint')}</Body>
                      ) : canWriteLinked ? (
                        <View style={{ gap: 8 }}>
                          <Text style={[styles.meta, { color: palette.text }]}>
                            {t('hr.selfGrowth.pulse.scoreLabel')}
                          </Text>
                          <View style={styles.actionsRow}>
                            {HR_PULSE_SCORES.map((num) => (
                              <ChoiceChip
                                key={String(num)}
                                label={String(num)}
                                selected={selectedScore === num}
                                onPress={() =>
                                  setPulseScoreBySurvey((prev) => ({ ...prev, [survey.id]: num }))
                                }
                              />
                            ))}
                          </View>
                          <Text style={[styles.meta, { color: palette.text }]}>
                            {t('hr.selfGrowth.pulse.commentLabel')}
                          </Text>
                          <TextInput
                            accessibilityLabel={t('hr.selfGrowth.pulse.commentLabel')}
                            value={commentVal}
                            onChangeText={(text) =>
                              setPulseCommentBySurvey((prev) => ({ ...prev, [survey.id]: text }))
                            }
                            placeholder={t('hr.selfGrowth.pulse.commentPlaceholder')}
                            placeholderTextColor={palette.muted}
                            style={[
                              styles.input,
                              { borderColor: palette.border, color: palette.text },
                            ]}
                          />
                          <Body tone="muted">
                            {t('hr.selfGrowth.pulse.anonymityNotice', {
                              min: String(survey.minThreshold),
                            })}
                          </Body>
                          <PrimaryButton
                            label={
                              isActionBusy(`pulse-submit:${survey.id}`)
                                ? t('hr.selfGrowth.submitting')
                                : t('hr.selfGrowth.pulse.submitBtn')
                            }
                            busy={isActionBusy(`pulse-submit:${survey.id}`)}
                            disabled={selectedScore === null}
                            onPress={() => void handleSubmitPulse(survey.id)}
                          />
                        </View>
                      ) : null
                    ) : null}

                    <SecondaryButton
                      label={
                        showingResults
                          ? t('hr.selfGrowth.pulse.hideResults')
                          : t('hr.selfGrowth.pulse.viewResults')
                      }
                      expanded={showingResults}
                      onPress={() =>
                        setExpandedPulseResultsId((cur) => (cur === survey.id ? null : survey.id))
                      }
                    />

                    {showingResults ? (
                      pulseResultsQuery.isPending ? (
                        <ActivityIndicator accessibilityLabel={t('hr.selfGrowth.loading')} />
                      ) : agg ? (
                        agg.privacyLocked ? (
                          <Banner tone="info">
                            <Body>
                              {t('hr.selfGrowth.pulse.privacyLocked', {
                                count: String(agg.responseCount),
                                min: String(agg.minThreshold),
                              })}
                            </Body>
                          </Banner>
                        ) : (
                          <View style={{ gap: 6 }}>
                            <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                              {t('hr.selfGrowth.pulse.aggregateSummary', {
                                enps: formatDecimalString(agg.enpsScore, locale) || '0',
                                avg: formatDecimalString(agg.averageScore, locale) || '0',
                                count: String(agg.responseCount),
                              })}
                            </Text>
                            <Text style={[styles.meta, { color: palette.muted }]}>
                              {t('hr.selfGrowth.pulse.breakdown', {
                                promoters: String(agg.promotersCount ?? 0),
                                passives: String(agg.passivesCount ?? 0),
                                detractors: String(agg.detractorsCount ?? 0),
                              })}
                            </Text>
                            {agg.anonymizedComments.length > 0 ? (
                              <View style={{ gap: 4 }}>
                                <Text style={[styles.meta, { color: palette.text }]}>
                                  {t('hr.selfGrowth.pulse.commentsHeading', {
                                    count: String(agg.anonymizedComments.length),
                                  })}
                                </Text>
                                {agg.anonymizedComments.slice(0, 10).map((c, idx) => (
                                  <Text key={String(idx)} style={[styles.meta, { color: palette.muted }]}>
                                    {c}
                                  </Text>
                                ))}
                              </View>
                            ) : null}
                          </View>
                        )
                      ) : null
                    ) : null}
                  </View>
                );
              })
            )}
          </View>

          {/* 3.3 OKR & Ly Draft Check-in (works unlinked) */}
          <View
            style={[
              styles.card,
              { borderColor: palette.border, backgroundColor: palette.surface },
            ]}
          >
            <SectionHeading>{t('hr.selfGrowth.okr.heading')}</SectionHeading>
            <Body tone="muted">{t('hr.selfGrowth.okr.subtitle')}</Body>

            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              style={{ flexGrow: 0 }}
              contentContainerStyle={styles.actionsRow}
            >
              {okrAvailableQuarters.map((q) => (
                <ChoiceChip
                  key={q}
                  label={q}
                  selected={okrQuarter === q}
                  onPress={() => {
                    setOkrQuarter(q);
                    setOpenCheckinKrId(null);
                  }}
                />
              ))}
            </ScrollView>

            {okrQuery.isPending ? (
              <ActivityIndicator accessibilityLabel={t('hr.selfGrowth.loading')} />
            ) : okrQuery.data && okrQuery.data.objectives.length === 0 ? (
              <Body tone="muted">
                {t('hr.selfGrowth.okr.empty', { quarter: okrQuery.data.quarter })}
              </Body>
            ) : (
              okrQuery.data?.objectives.map((obj) => (
                <View
                  key={obj.id}
                  style={[
                    styles.card,
                    { borderColor: palette.border, backgroundColor: palette.background },
                  ]}
                >
                  <View style={styles.row}>
                    <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
                      {obj.title}
                    </Text>
                    <Badge
                      tone="info"
                      label={t('hr.selfGrowth.okr.progressBadge', {
                        pct: formatDecimalString(obj.progressPct, locale) || obj.progressPct,
                      })}
                    />
                  </View>
                  <View style={styles.actionsRow}>
                    <Badge tone="info" label={t(okrScopeMessageKey(obj.scope))} />
                    {obj.ownerEmployeeName ? (
                      <Text style={[styles.meta, { color: palette.muted }]}>
                        {obj.ownerEmployeeName}
                      </Text>
                    ) : null}
                  </View>

                  {obj.keyResults.map((kr) => {
                    const isOpen = openCheckinKrId === kr.id;
                    const draftView = okrDraftByKr[kr.id] ?? null;
                    return (
                      <View
                        key={kr.id}
                        style={[
                          styles.card,
                          { borderColor: palette.border, backgroundColor: palette.surface },
                        ]}
                      >
                        <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                          {kr.title}
                        </Text>
                        <Text style={[styles.meta, { color: palette.muted }]}>
                          {t('hr.selfGrowth.okr.krProgress', {
                            current: formatOkrMetricValue(
                              kr.currentValue,
                              kr.metricType,
                              kr.unit,
                              locale,
                              currency,
                            ),
                            target: formatOkrMetricValue(
                              kr.targetValue,
                              kr.metricType,
                              kr.unit,
                              locale,
                              currency,
                            ),
                            pct: formatDecimalString(kr.progressPct, locale) || kr.progressPct,
                          })}
                        </Text>
                        {kr.totalLinkedTasks > 0 ? (
                          <Text style={[styles.meta, { color: palette.muted }]}>
                            {t('hr.selfGrowth.okr.linkedTasks', {
                              done: String(kr.completedLinkedTasks),
                              total: String(kr.totalLinkedTasks),
                            })}
                          </Text>
                        ) : null}
                        {kr.lastCheckinNote ? (
                          <Text style={[styles.meta, { color: palette.text }]}>
                            {kr.lastCheckinNote}
                          </Text>
                        ) : null}

                        {kr.canCheckin && !isReadOnly ? (
                          <SecondaryButton
                            label={
                              isOpen
                                ? t('hr.selfGrowth.closeForm')
                                : t('hr.selfGrowth.okr.openCheckin')
                            }
                            expanded={isOpen}
                            onPress={() => {
                              if (isOpen) {
                                setOpenCheckinKrId(null);
                              } else {
                                setOpenCheckinKrId(kr.id);
                                setOkrValueInput(kr.currentValue);
                                setOkrSyncFromProjects(false);
                                setOkrNoteInput('');
                              }
                            }}
                          />
                        ) : null}

                        {isOpen && kr.canCheckin && !isReadOnly ? (
                          <View style={{ gap: 8 }}>
                            {kr.metricType === 'project_tasks' && kr.linkedProjectAccessible ? (
                              <CheckboxRow
                                label={t('hr.selfGrowth.okr.syncFromProjects')}
                                checked={okrSyncFromProjects}
                                onToggle={() => setOkrSyncFromProjects((cur) => !cur)}
                              />
                            ) : null}

                            {!okrSyncFromProjects ? (
                              kr.metricType === 'boolean' ? (
                                <View style={styles.actionsRow}>
                                  <ChoiceChip
                                    label={t('hr.selfGrowth.okr.booleanPending')}
                                    selected={okrValueInput === '0'}
                                    onPress={() => setOkrValueInput('0')}
                                  />
                                  <ChoiceChip
                                    label={t('hr.selfGrowth.okr.booleanDone')}
                                    selected={okrValueInput === '1'}
                                    onPress={() => setOkrValueInput('1')}
                                  />
                                </View>
                              ) : (
                                <View style={{ gap: 6 }}>
                                  <Text style={[styles.meta, { color: palette.text }]}>
                                    {t('hr.selfGrowth.okr.valueLabel')}
                                  </Text>
                                  <TextInput
                                    accessibilityLabel={t('hr.selfGrowth.okr.valueLabel')}
                                    value={okrValueInput}
                                    onChangeText={setOkrValueInput}
                                    keyboardType="decimal-pad"
                                    placeholder={t('hr.selfGrowth.okr.valuePlaceholder')}
                                    placeholderTextColor={palette.muted}
                                    style={[
                                      styles.input,
                                      { borderColor: palette.border, color: palette.text },
                                    ]}
                                  />
                                </View>
                              )
                            ) : null}

                            <SecondaryButton
                              label={
                                isActionBusy(`okr-draft:${kr.id}`)
                                  ? t('hr.selfGrowth.okr.lyDraftLoading')
                                  : t('hr.selfGrowth.okr.lyDraftBtn')
                              }
                              busy={isActionBusy(`okr-draft:${kr.id}`)}
                              onPress={() => void handleDraftOkrCheckin(kr)}
                            />

                            {draftView ? (
                              <Banner tone="info">
                                <Badge
                                  tone={draftView.isAiDraft ? 'warn' : 'info'}
                                  label={t(okrAiStateMessageKey(draftView.status))}
                                />
                                <Body>{draftView.text}</Body>
                                <Body tone="muted">
                                  {draftView.isAiDraft
                                    ? t('hr.selfGrowth.okr.lyDraftAiNotice')
                                    : t('hr.selfGrowth.okr.lyDraftFallbackNotice')}
                                </Body>
                                <SecondaryButton
                                  label={t('hr.selfGrowth.okr.lyDraftUseBtn')}
                                  onPress={() => setOkrNoteInput(draftView.text)}
                                />
                              </Banner>
                            ) : null}

                            <Text style={[styles.meta, { color: palette.text }]}>
                              {t('hr.selfGrowth.okr.noteLabel')}
                            </Text>
                            <TextInput
                              accessibilityLabel={t('hr.selfGrowth.okr.noteLabel')}
                              value={okrNoteInput}
                              onChangeText={setOkrNoteInput}
                              placeholder={t('hr.selfGrowth.okr.notePlaceholder')}
                              placeholderTextColor={palette.muted}
                              style={[
                                styles.input,
                                { borderColor: palette.border, color: palette.text },
                              ]}
                            />

                            <PrimaryButton
                              label={
                                isActionBusy(`okr-checkin:${kr.id}`)
                                  ? t('hr.selfGrowth.submitting')
                                  : t('hr.selfGrowth.okr.submitCheckin')
                              }
                              busy={isActionBusy(`okr-checkin:${kr.id}`)}
                              onPress={() => void handleSubmitOkrCheckin(kr)}
                            />
                          </View>
                        ) : null}
                      </View>
                    );
                  })}
                </View>
              ))
            )}
          </View>

          {/* 3.4 Performance Appraisal (scope: 'self', works unlinked) */}
          <View
            style={[
              styles.card,
              { borderColor: palette.border, backgroundColor: palette.surface },
            ]}
          >
            <SectionHeading>{t('hr.selfGrowth.appraisal.heading')}</SectionHeading>
            <Body tone="muted">{t('hr.selfGrowth.appraisal.subtitle')}</Body>

            {appraisalQuery.isPending ? (
              <ActivityIndicator accessibilityLabel={t('hr.selfGrowth.loading')} />
            ) : appraisalQuery.data && appraisalQuery.data.participants.length === 0 ? (
              <Body tone="muted">{t('hr.selfGrowth.appraisal.empty')}</Body>
            ) : (
              appraisalQuery.data?.participants.map((p) => {
                const isOpen = openAppraisalId === p.id;
                return (
                  <View
                    key={p.id}
                    style={[
                      styles.card,
                      { borderColor: palette.border, backgroundColor: palette.background },
                    ]}
                  >
                    <View style={styles.row}>
                      <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
                        {p.cycleTitle} · {p.periodLabel}
                      </Text>
                      <Badge
                        tone={appraisalStepBadgeTone(p.stepStatus)}
                        label={t(appraisalStepMessageKey(p.stepStatus))}
                      />
                    </View>
                    {p.selfDueOn ? (
                      <Text style={[styles.meta, { color: palette.muted }]}>
                        {t('hr.selfGrowth.appraisal.dueLine', {
                          date: formatDateShort(p.selfDueOn, locale),
                        })}
                      </Text>
                    ) : null}
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('hr.selfGrowth.appraisal.evidenceLine', {
                        okrs: String(p.evidence.okrs.length),
                        recognitions: String(p.evidence.recognitionCount + p.evidence.kudosCount),
                        tasks: String(p.evidence.completedTasksCount),
                      })}
                    </Text>

                    {p.selfRatingBand ? (
                      <Text style={[styles.meta, { color: palette.text }]}>
                        {t('hr.selfGrowth.appraisal.selfResult', {
                          band: t(appraisalRatingMessageKey(p.selfRatingBand)),
                        })}
                      </Text>
                    ) : null}
                    {p.managerRatingBand ? (
                      <Text style={[styles.meta, { color: palette.text }]}>
                        {t('hr.selfGrowth.appraisal.managerResult', {
                          band: t(appraisalRatingMessageKey(p.managerRatingBand)),
                        })}
                      </Text>
                    ) : null}
                    {p.finalRatingBand && p.finalOutcome ? (
                      <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                        {t('hr.selfGrowth.appraisal.finalResult', {
                          band: t(appraisalRatingMessageKey(p.finalRatingBand)),
                          outcome: t(appraisalOutcomeMessageKey(p.finalOutcome)),
                        })}
                      </Text>
                    ) : null}

                    {p.canSelfSubmit && !isReadOnly ? (
                      <SecondaryButton
                        label={
                          isOpen
                            ? t('hr.selfGrowth.closeForm')
                            : t('hr.selfGrowth.appraisal.openSelfForm')
                        }
                        expanded={isOpen}
                        onPress={() => {
                          if (isOpen) {
                            setOpenAppraisalId(null);
                          } else {
                            setOpenAppraisalId(p.id);
                            setAppraisalBand(p.selfRatingBand ?? 'meets');
                            setAppraisalSummary(p.selfSummary ?? '');
                            setAppraisalHighlights(p.selfHighlights ?? '');
                            setAppraisalChallenges(p.selfChallenges ?? '');
                          }
                        }}
                      />
                    ) : null}

                    {isOpen && p.canSelfSubmit && !isReadOnly ? (
                      <View style={{ gap: 8 }}>
                        <Text style={[styles.meta, { color: palette.text }]}>
                          {t('hr.selfGrowth.appraisal.bandLabel')}
                        </Text>
                        <View style={styles.actionsRow}>
                          {HR_APPRAISAL_RATING_BANDS.map((band) => (
                            <ChoiceChip
                              key={band}
                              label={t(appraisalRatingMessageKey(band))}
                              selected={appraisalBand === band}
                              onPress={() => setAppraisalBand(band)}
                            />
                          ))}
                        </View>
                        <Text style={[styles.meta, { color: palette.text }]}>
                          {t('hr.selfGrowth.appraisal.summaryLabel')}
                        </Text>
                        <TextInput
                          accessibilityLabel={t('hr.selfGrowth.appraisal.summaryLabel')}
                          value={appraisalSummary}
                          onChangeText={setAppraisalSummary}
                          multiline
                          placeholder={t('hr.selfGrowth.appraisal.summaryPlaceholder')}
                          placeholderTextColor={palette.muted}
                          style={[
                            styles.input,
                            { borderColor: palette.border, color: palette.text },
                          ]}
                        />
                        <Text style={[styles.meta, { color: palette.text }]}>
                          {t('hr.selfGrowth.appraisal.highlightsLabel')}
                        </Text>
                        <TextInput
                          accessibilityLabel={t('hr.selfGrowth.appraisal.highlightsLabel')}
                          value={appraisalHighlights}
                          onChangeText={setAppraisalHighlights}
                          multiline
                          placeholder={t('hr.selfGrowth.appraisal.highlightsPlaceholder')}
                          placeholderTextColor={palette.muted}
                          style={[
                            styles.input,
                            { borderColor: palette.border, color: palette.text },
                          ]}
                        />
                        <Text style={[styles.meta, { color: palette.text }]}>
                          {t('hr.selfGrowth.appraisal.challengesLabel')}
                        </Text>
                        <TextInput
                          accessibilityLabel={t('hr.selfGrowth.appraisal.challengesLabel')}
                          value={appraisalChallenges}
                          onChangeText={setAppraisalChallenges}
                          multiline
                          placeholder={t('hr.selfGrowth.appraisal.challengesPlaceholder')}
                          placeholderTextColor={palette.muted}
                          style={[
                            styles.input,
                            { borderColor: palette.border, color: palette.text },
                          ]}
                        />
                        <PrimaryButton
                          label={
                            isActionBusy(`appraisal-self:${p.id}`)
                              ? t('hr.selfGrowth.submitting')
                              : t('hr.selfGrowth.appraisal.submitSelf')
                          }
                          busy={isActionBusy(`appraisal-self:${p.id}`)}
                          onPress={() => void handleSubmitAppraisalSelf(p.id)}
                        />
                      </View>
                    ) : null}
                  </View>
                );
              })
            )}
          </View>
        </View>
      ) : null}
    </ScrollView>
  );
}
