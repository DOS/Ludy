// SPDX-License-Identifier: AGPL-3.0-only
// Stage 36 S36-3 Mobile Recruiting Pipeline, Post-Interview Scorecards, and Ly Brief/Summary view
// inside 'hr-ops' -> 'recruiting' (issue #9665). Strictly gated to owner/admin; keeps hire, erase,
// offer letters, and CV downloads on Ludy Web.

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  RefreshControl,
  ScrollView,
  Text,
  TextInput,
  View,
} from 'react-native';
import { clientFor, session, t } from '../../runtime.ts';
import {
  Badge,
  Banner,
  Body,
  CheckboxRow,
  ChoiceChip,
  DangerButton,
  LinkButton,
  PrimaryButton,
  SecondaryButton,
  SectionHeading,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import { formatDateShort, formatDateTimeShort, type Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import { DEFAULT_HR_CURRENCY, resolveHrCurrency } from './currency.ts';
import {
  loadCandidateScorecards,
  loadRecruitingCandidateDetail,
  loadRecruitingCandidates,
  loadRecruitingFollowUpQueue,
  loadRecruitingOpenings,
  requestRecruitingBrief,
  requestScorecardSummary,
  submitCandidateMoveStage,
  submitScorecardCreate,
  submitScorecardUpdate,
} from './recruiting-actions.ts';
import {
  buildBriefDisplayModel,
  buildScorecardSummaryDisplayModel,
  canAccessHrRecruiting,
  candidateSourceMessageKey,
  candidateStageBadgeTone,
  candidateStageMessageKey,
  canMoveCandidateStage,
  canWriteCandidateScorecard,
  computeScorecardAverageDecimal,
  evaluateMobileStageTransition,
  followUpMilestoneBadgeTone,
  followUpMilestoneMessageKey,
  formatOpeningBudgetRange,
  formatRecruitingWage,
  getAllowedMobileStageTargets,
  HR_CANDIDATE_STAGES,
  HR_DEFAULT_SCORECARD_CRITERIA,
  HR_EXTRA_SCORECARD_CRITERION,
  HR_OPENING_STATUS_FILTERS,
  HR_RECRUITING_HORIZON_DEFAULT,
  HR_RECRUITING_HORIZON_OPTIONS,
  HR_SCORECARD_MAX_CRITERIA,
  HR_SCORECARD_MIN_CRITERIA,
  HR_SCORECARD_NOTES_MAX,
  HR_SCORECARD_RECOMMENDATIONS,
  HR_SCORECARD_SCORE_OPTIONS,
  hrRecruitingCandidateDetailKey,
  hrRecruitingCandidatesKey,
  hrRecruitingFollowUpKey,
  hrRecruitingOpeningsKey,
  hrRecruitingScopeKey,
  hrRecruitingScorecardsKey,
  isCandidateErased,
  isCandidateHired,
  lyAiReasonMessageKey,
  readinessFlagMessageKey,
  recruitingFailureMessageKey,
  resolveFollowUpHoursDisplay,
  scorecardConsensusBadgeTone,
  scorecardConsensusMessageKey,
  scorecardRecommendationBadgeTone,
  scorecardRecommendationMessageKey,
  scorecardValidationMessageKey,
  wageComparisonMessageKey,
  type HrCandidateStage,
  type HrCandidateTransitionStage,
  type HrCandidateView,
  type HrOpeningStatusFilter,
  type HrOpeningView,
  type HrRecruitingBriefResult,
  type HrRecruitingFollowUpMilestone,
  type HrRecruitingFollowUpQueueItem,
  type HrRecruitingFollowUpQueueView,
  type HrScorecardRecommendation,
  type HrScorecardSummaryResult,
  type HrScorecardView,
  type RecruitingActionFailureReason,
  type ScorecardCriterionDraft,
} from './recruiting-model.ts';

export interface HrRecruitingSectionProps {
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  locale: Locale;
  baseCurrency?: string;
  isActive: boolean;
  isReadOnly: boolean;
  headerContent?: ReactNode;
  onScopeRevoked?: (reason: 'module-disabled' | 'auth') => void;
}

function RowSeparator() {
  return <View style={{ height: 10 }} />;
}

function isActiveTenantSession(serverUrl: string, orgSlug: string, userId: string | null): boolean {
  const cur = session.state();
  const bound = session.boundUserId();
  return (
    cur.status === 'active' &&
    !cur.readOnly &&
    cur.serverUrl === serverUrl &&
    cur.orgSlug === orgSlug &&
    (!userId || bound === null || bound === userId)
  );
}

function buildDefaultCriteriaDraft(): ScorecardCriterionDraft[] {
  return HR_DEFAULT_SCORECARD_CRITERIA.map((item) => ({
    key: item.key,
    label: t(item.labelKey),
    score: null,
  }));
}

function formatFollowUpHoursLabel(
  milestone: HrRecruitingFollowUpMilestone,
  hoursDelta: number,
): string {
  const resolved = resolveFollowUpHoursDisplay(milestone, hoursDelta);
  return resolved.hours !== undefined
    ? t(resolved.key, { hours: resolved.hours })
    : t(resolved.key);
}

interface CandidateListRowProps {
  candidate: HrCandidateView;
  locale: Locale;
  currency: string;
  onSelect: (candidateId: string) => void;
}

// Privacy/clarity rule: never render candidate phone or email in list rows (detail card only).
const CandidateListRow = memo(function CandidateListRow(props: CandidateListRowProps) {
  const { candidate, locale, currency, onSelect } = props;
  const palette = usePalette();
  const erased = isCandidateErased(candidate);
  const wageText = formatRecruitingWage(candidate.expectedWage, locale, currency);
  const openingLabel = candidate.openingTitle?.trim() || t('hr.recruiting.candidates.noOpening');
  const metaParts = [
    openingLabel,
    candidate.departmentName?.trim() || null,
    t(candidateSourceMessageKey(candidate.source)),
  ].filter((part): part is string => Boolean(part));

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={t('hr.recruiting.candidates.openDetailA11y', {
        name: candidate.displayName,
      })}
      onPress={() => onSelect(candidate.id)}
      style={[
        styles.card,
        {
          minHeight: 48,
          borderColor: palette.border,
          backgroundColor: palette.surface,
          gap: 6,
        },
      ]}
    >
      <View style={styles.row}>
        <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
          {candidate.displayName}
        </Text>
        <Badge
          tone={candidateStageBadgeTone(candidate.stage)}
          label={t(candidateStageMessageKey(candidate.stage))}
        />
      </View>

      <Text style={[styles.meta, { color: palette.muted }]}>{metaParts.join(' · ')}</Text>

      <View style={styles.actionsRow}>
        {erased ? (
          <Badge tone="warn" label={t('hr.recruiting.candidates.erasedBadge')} />
        ) : null}
        {wageText ? (
          <Badge
            tone="info"
            label={t('hr.recruiting.candidates.expectedWage', { wage: wageText })}
          />
        ) : null}
        {candidate.interviewStartsAt ? (
          <Badge
            tone="info"
            label={t('hr.recruiting.candidates.interviewAt', {
              time: formatDateTimeShort(candidate.interviewStartsAt, locale),
            })}
          />
        ) : null}
      </View>
    </Pressable>
  );
});

export function HrRecruitingSection(props: HrRecruitingSectionProps) {
  const {
    serverUrl,
    orgSlug,
    userId,
    role,
    locale,
    baseCurrency = DEFAULT_HR_CURRENCY,
    isActive,
    isReadOnly,
    headerContent,
    onScopeRevoked,
  } = props;
  const currency = resolveHrCurrency(baseCurrency);
  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);

  const canAccess = canAccessHrRecruiting(role);
  const currentScope = `${serverUrl}:${orgSlug}:${userId ?? ''}`;
  const mountedRef = useRef(true);
  const scopeRef = useRef(currentScope);
  scopeRef.current = currentScope;

  // Monotonic per-operation request tokens + active in-flight token locks (prevents double-submit
  // AND guarantees stale responses from a previous candidate or tenant scope never overwrite state).
  const stageReqSeqRef = useRef(0);
  const stageActiveReqRef = useRef<number | null>(null);
  const scorecardReqSeqRef = useRef(0);
  const scorecardActiveReqRef = useRef<number | null>(null);
  const briefReqSeqRef = useRef(0);
  const briefActiveReqRef = useRef<number | null>(null);
  const summaryReqSeqRef = useRef(0);
  const summaryActiveReqRef = useRef<number | null>(null);

  // List filters
  const [horizonDays, setHorizonDays] = useState<number>(HR_RECRUITING_HORIZON_DEFAULT);
  const [milestoneFilter, setMilestoneFilter] = useState<HrRecruitingFollowUpMilestone | 'all'>(
    'all',
  );
  const [openingStatus, setOpeningStatus] = useState<HrOpeningStatusFilter>('open');
  const [selectedOpeningId, setSelectedOpeningId] = useState<string | null>(null);
  const [stageFilter, setStageFilter] = useState<HrCandidateStage | 'all'>('all');

  // Detail state
  const [selectedCandidateId, setSelectedCandidateId] = useState<string | null>(null);
  const selectedCandidateIdRef = useRef<string | null>(null);
  selectedCandidateIdRef.current = selectedCandidateId;

  // Stage transition state
  const [targetStage, setTargetStage] = useState<HrCandidateTransitionStage | null>(null);
  const [offerAgreedWage, setOfferAgreedWage] = useState('');
  const [offerPlannedStart, setOfferPlannedStart] = useState('');
  const [confirmingReject, setConfirmingReject] = useState(false);
  const [submittingStage, setSubmittingStage] = useState(false);
  const [stageFeedback, setStageFeedback] = useState<{
    tone: 'info' | 'danger';
    text: string;
  } | null>(null);

  // Scorecard form state
  const [scorecardFormOpen, setScorecardFormOpen] = useState(false);
  const [editingScorecardId, setEditingScorecardId] = useState<string | null>(null);
  const [criteriaDraft, setCriteriaDraft] = useState<ScorecardCriterionDraft[]>(() =>
    buildDefaultCriteriaDraft(),
  );
  const [recommendationDraft, setRecommendationDraft] = useState<HrScorecardRecommendation | null>(
    null,
  );
  const [notesDraft, setNotesDraft] = useState('');
  const [submittingScorecard, setSubmittingScorecard] = useState(false);
  const [scorecardFeedback, setScorecardFeedback] = useState<{
    tone: 'info' | 'danger';
    text: string;
  } | null>(null);

  // Ly brief & summary state (PDPL opt-in strictly false by default)
  const [includeNotesForBrief, setIncludeNotesForBrief] = useState(false);
  const [includeNotesForSummary, setIncludeNotesForSummary] = useState(false);
  const [runningBrief, setRunningBrief] = useState(false);
  const [runningSummary, setRunningSummary] = useState(false);
  const [briefResult, setBriefResult] = useState<HrRecruitingBriefResult | null>(null);
  const [summaryResult, setSummaryResult] = useState<HrScorecardSummaryResult | null>(null);
  const [briefError, setBriefError] = useState<string | null>(null);
  const [summaryError, setSummaryError] = useState<string | null>(null);

  // Step-up MFA state
  const [verifyingMfa, setVerifyingMfa] = useState(false);
  const [mfaRequiredError, setMfaRequiredError] = useState(false);
  const [mfaFeedback, setMfaFeedback] = useState<string | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Reset all state on tenant/user scope switch and invalidate any in-flight request tokens.
  useEffect(() => {
    stageReqSeqRef.current += 1;
    stageActiveReqRef.current = null;
    scorecardReqSeqRef.current += 1;
    scorecardActiveReqRef.current = null;
    briefReqSeqRef.current += 1;
    briefActiveReqRef.current = null;
    summaryReqSeqRef.current += 1;
    summaryActiveReqRef.current = null;
    setHorizonDays(HR_RECRUITING_HORIZON_DEFAULT);
    setMilestoneFilter('all');
    setOpeningStatus('open');
    setSelectedOpeningId(null);
    setStageFilter('all');
    setSelectedCandidateId(null);
    setTargetStage(null);
    setOfferAgreedWage('');
    setOfferPlannedStart('');
    setConfirmingReject(false);
    setSubmittingStage(false);
    setStageFeedback(null);
    setScorecardFormOpen(false);
    setEditingScorecardId(null);
    setCriteriaDraft(buildDefaultCriteriaDraft());
    setRecommendationDraft(null);
    setNotesDraft('');
    setSubmittingScorecard(false);
    setScorecardFeedback(null);
    setIncludeNotesForBrief(false);
    setIncludeNotesForSummary(false);
    setRunningBrief(false);
    setRunningSummary(false);
    setBriefResult(null);
    setSummaryResult(null);
    setBriefError(null);
    setSummaryError(null);
    setVerifyingMfa(false);
    setMfaRequiredError(false);
    setMfaFeedback(null);
  }, [serverUrl, orgSlug, userId]);

  // Reset candidate-scoped form, Ly state, and invalidate in-flight candidate request tokens.
  useEffect(() => {
    stageReqSeqRef.current += 1;
    stageActiveReqRef.current = null;
    scorecardReqSeqRef.current += 1;
    scorecardActiveReqRef.current = null;
    briefReqSeqRef.current += 1;
    briefActiveReqRef.current = null;
    summaryReqSeqRef.current += 1;
    summaryActiveReqRef.current = null;
    setTargetStage(null);
    setOfferAgreedWage('');
    setOfferPlannedStart('');
    setConfirmingReject(false);
    setSubmittingStage(false);
    setStageFeedback(null);
    setScorecardFormOpen(false);
    setEditingScorecardId(null);
    setCriteriaDraft(buildDefaultCriteriaDraft());
    setRecommendationDraft(null);
    setNotesDraft('');
    setSubmittingScorecard(false);
    setScorecardFeedback(null);
    setIncludeNotesForBrief(false);
    setIncludeNotesForSummary(false);
    setRunningBrief(false);
    setRunningSummary(false);
    setBriefResult(null);
    setSummaryResult(null);
    setBriefError(null);
    setSummaryError(null);
  }, [selectedCandidateId]);

  const handleActionFailureReason = useCallback(
    (reason: RecruitingActionFailureReason) => {
      if (reason === 'module-disabled' || reason === 'auth') {
        onScopeRevoked?.(reason);
      } else if (reason === 'forbidden') {
        qc.removeQueries({ queryKey: hrRecruitingScopeKey(serverUrl, orgSlug) });
      } else if (reason === 'kernel-step-up') {
        setMfaRequiredError(true);
      }
    },
    [onScopeRevoked, qc, serverUrl, orgSlug],
  );

  const queryEnabled = canAccess && !isReadOnly && isActive;

  const followUpQuery = useQuery<
    HrRecruitingFollowUpQueueView,
    Error & { reason?: RecruitingActionFailureReason }
  >({
    queryKey: hrRecruitingFollowUpKey(serverUrl, orgSlug, userId, milestoneFilter, horizonDays),
    queryFn: async ({ signal }) => {
      const outcome = await loadRecruitingFollowUpQueue(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        { milestone: milestoneFilter, horizonDays },
      );
      if (signal.aborted || !isActiveTenantSession(serverUrl, orgSlug, userId)) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        handleActionFailureReason(outcome.reason);
        throw Object.assign(new Error(outcome.message ?? outcome.reason), {
          reason: outcome.reason,
        });
      }
      return outcome.value;
    },
    enabled: queryEnabled && selectedCandidateId === null,
    retry: false,
    staleTime: 20_000,
  });

  const openingsQuery = useQuery<
    HrOpeningView[],
    Error & { reason?: RecruitingActionFailureReason }
  >({
    queryKey: hrRecruitingOpeningsKey(serverUrl, orgSlug, userId, openingStatus),
    queryFn: async ({ signal }) => {
      const outcome = await loadRecruitingOpenings(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        { status: openingStatus },
      );
      if (signal.aborted || !isActiveTenantSession(serverUrl, orgSlug, userId)) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        handleActionFailureReason(outcome.reason);
        throw Object.assign(new Error(outcome.message ?? outcome.reason), {
          reason: outcome.reason,
        });
      }
      return outcome.value;
    },
    enabled: queryEnabled && selectedCandidateId === null,
    retry: false,
    staleTime: 30_000,
  });

  const candidatesQuery = useQuery<
    HrCandidateView[],
    Error & { reason?: RecruitingActionFailureReason }
  >({
    queryKey: hrRecruitingCandidatesKey(
      serverUrl,
      orgSlug,
      userId,
      selectedOpeningId,
      stageFilter,
    ),
    queryFn: async ({ signal }) => {
      const outcome = await loadRecruitingCandidates(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        { openingId: selectedOpeningId, stage: stageFilter },
      );
      if (signal.aborted || !isActiveTenantSession(serverUrl, orgSlug, userId)) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        handleActionFailureReason(outcome.reason);
        throw Object.assign(new Error(outcome.message ?? outcome.reason), {
          reason: outcome.reason,
        });
      }
      return outcome.value;
    },
    enabled: queryEnabled && selectedCandidateId === null,
    retry: false,
    staleTime: 20_000,
  });

  const candidateDetailQuery = useQuery<
    HrCandidateView,
    Error & { reason?: RecruitingActionFailureReason }
  >({
    queryKey: hrRecruitingCandidateDetailKey(
      serverUrl,
      orgSlug,
      userId,
      selectedCandidateId ?? '',
    ),
    queryFn: async ({ signal }) => {
      if (!selectedCandidateId) throw new Error('missing-candidate');
      const outcome = await loadRecruitingCandidateDetail(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        selectedCandidateId,
      );
      if (signal.aborted || !isActiveTenantSession(serverUrl, orgSlug, userId)) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        handleActionFailureReason(outcome.reason);
        throw Object.assign(new Error(outcome.message ?? outcome.reason), {
          reason: outcome.reason,
        });
      }
      return outcome.value;
    },
    enabled: queryEnabled && selectedCandidateId !== null,
    retry: false,
    staleTime: 15_000,
  });

  const scorecardsQuery = useQuery<
    HrScorecardView[],
    Error & { reason?: RecruitingActionFailureReason }
  >({
    queryKey: hrRecruitingScorecardsKey(serverUrl, orgSlug, userId, selectedCandidateId ?? ''),
    queryFn: async ({ signal }) => {
      if (!selectedCandidateId) throw new Error('missing-candidate');
      const outcome = await loadCandidateScorecards(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        selectedCandidateId,
      );
      if (signal.aborted || !isActiveTenantSession(serverUrl, orgSlug, userId)) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        handleActionFailureReason(outcome.reason);
        throw Object.assign(new Error(outcome.message ?? outcome.reason), {
          reason: outcome.reason,
        });
      }
      return outcome.value;
    },
    enabled: queryEnabled && selectedCandidateId !== null,
    retry: false,
    staleTime: 15_000,
  });

  const handleSelectCandidate = useCallback((candidateId: string) => {
    setSelectedCandidateId(candidateId);
  }, []);

  const candidateKeyExtractor = useCallback((item: HrCandidateView) => item.id, []);

  const renderCandidateRow = useCallback(
    ({ item }: { item: HrCandidateView }) => (
      <CandidateListRow
        candidate={item}
        locale={locale}
        currency={currency}
        onSelect={handleSelectCandidate}
      />
    ),
    [locale, currency, handleSelectCandidate],
  );

  const handleRefreshList = useCallback(() => {
    if (!queryEnabled) return;
    setMfaRequiredError(false);
    void followUpQuery.refetch();
    void openingsQuery.refetch();
    void candidatesQuery.refetch();
  }, [queryEnabled, followUpQuery, openingsQuery, candidatesQuery]);

  const handleRefreshDetail = useCallback(() => {
    if (!queryEnabled || !selectedCandidateId) return;
    setMfaRequiredError(false);
    void candidateDetailQuery.refetch();
    void scorecardsQuery.refetch();
  }, [queryEnabled, selectedCandidateId, candidateDetailQuery, scorecardsQuery]);

  async function handleVerifyMfa() {
    if (isReadOnly || verifyingMfa) return;
    const callScope = scopeRef.current;
    setVerifyingMfa(true);
    setMfaFeedback(null);
    try {
      const mfa = await session.stepUpMfa();
      if (!mountedRef.current || scopeRef.current !== callScope) return;
      if (!mfa.ok) {
        setMfaFeedback(
          mfa.reason === 'cancelled'
            ? t('stepUp.mfaCancelled')
            : mfa.reason === 'account-mismatch'
              ? t('stepUp.accountMismatch')
              : t('stepUp.mfaFailed'),
        );
        return;
      }
      setMfaRequiredError(false);
      await qc.invalidateQueries({ queryKey: hrRecruitingScopeKey(serverUrl, orgSlug) });
    } finally {
      if (mountedRef.current) setVerifyingMfa(false);
    }
  }

  async function executeMoveStage(
    candidate: HrCandidateView,
    nextStage: HrCandidateTransitionStage,
    confirmedRejection: boolean,
  ) {
    if (isReadOnly || stageActiveReqRef.current !== null) return;
    const callScope = scopeRef.current;
    const targetCandidateId = candidate.id;
    const reqId = stageReqSeqRef.current + 1;
    stageReqSeqRef.current = reqId;
    stageActiveReqRef.current = reqId;
    setSubmittingStage(true);
    setStageFeedback(null);
    try {
      const outcome = await submitCandidateMoveStage(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        {
          candidate,
          toStage: nextStage,
          ...(nextStage === 'offer'
            ? {
                agreedWage: offerAgreedWage.trim() || undefined,
                plannedStartOn: offerPlannedStart.trim() || undefined,
              }
            : {}),
          confirmedRejection,
        },
      );
      if (!mountedRef.current || scopeRef.current !== callScope) return;
      if (outcome.ok) {
        void qc.invalidateQueries({ queryKey: hrRecruitingScopeKey(serverUrl, orgSlug) });
      }
      if (
        selectedCandidateIdRef.current !== targetCandidateId ||
        stageReqSeqRef.current !== reqId
      ) {
        return;
      }
      if (!outcome.ok) {
        handleActionFailureReason(outcome.reason);
        const text =
          outcome.fieldError === 'agreedWage'
            ? t('hr.recruiting.moveStage.error.agreedWage')
            : outcome.fieldError === 'plannedStartOn'
              ? t('hr.recruiting.moveStage.error.plannedStartOn')
              : t(recruitingFailureMessageKey(outcome.reason));
        setStageFeedback({ tone: 'danger', text });
        return;
      }
      setTargetStage(null);
      setConfirmingReject(false);
      setOfferAgreedWage('');
      setOfferPlannedStart('');
      setBriefResult(null);
      setBriefError(null);
      setStageFeedback({ tone: 'info', text: t('hr.recruiting.moveStage.success') });
    } finally {
      if (stageActiveReqRef.current === reqId) {
        stageActiveReqRef.current = null;
        if (mountedRef.current) setSubmittingStage(false);
      }
    }
  }

  function handleOpenCreateScorecard() {
    setEditingScorecardId(null);
    setCriteriaDraft(buildDefaultCriteriaDraft());
    setRecommendationDraft(null);
    setNotesDraft('');
    setScorecardFeedback(null);
    setScorecardFormOpen(true);
  }

  function handleOpenEditScorecard(sc: HrScorecardView) {
    setEditingScorecardId(sc.id);
    setCriteriaDraft(
      sc.criteria.map((c) => ({
        key: c.key,
        label: c.label,
        score: c.score,
      })),
    );
    setRecommendationDraft(sc.recommendation);
    setNotesDraft(sc.notes ?? '');
    setScorecardFeedback(null);
    setScorecardFormOpen(true);
  }

  function handleSetCriterionScore(index: number, score: number) {
    setCriteriaDraft((prev) =>
      prev.map((item, idx) => (idx === index ? { ...item, score } : item)),
    );
  }

  function handleAddExtraCriterion() {
    setCriteriaDraft((prev) => {
      if (prev.length >= HR_SCORECARD_MAX_CRITERIA) return prev;
      if (prev.some((c) => c.key === HR_EXTRA_SCORECARD_CRITERION.key)) return prev;
      return [
        ...prev,
        {
          key: HR_EXTRA_SCORECARD_CRITERION.key,
          label: t(HR_EXTRA_SCORECARD_CRITERION.labelKey),
          score: null,
        },
      ];
    });
  }

  function handleRemoveCriterion(index: number) {
    setCriteriaDraft((prev) => {
      if (prev.length <= HR_SCORECARD_MIN_CRITERIA) return prev;
      return prev.filter((_, idx) => idx !== index);
    });
  }

  async function handleSaveScorecard(candidate: HrCandidateView) {
    if (isReadOnly || scorecardActiveReqRef.current !== null || isCandidateErased(candidate)) {
      return;
    }
    const callScope = scopeRef.current;
    const targetCandidateId = candidate.id;
    const reqId = scorecardReqSeqRef.current + 1;
    scorecardReqSeqRef.current = reqId;
    scorecardActiveReqRef.current = reqId;
    setSubmittingScorecard(true);
    setScorecardFeedback(null);
    try {
      const outcome = editingScorecardId
        ? await submitScorecardUpdate(
            {
              client,
              isOffline: isReadOnly,
              onKernelError: (err) => void session.reportKernelError(err),
            },
            {
              scorecardId: editingScorecardId,
              criteria: criteriaDraft,
              recommendation: recommendationDraft,
              notes: notesDraft,
            },
          )
        : await submitScorecardCreate(
            {
              client,
              isOffline: isReadOnly,
              onKernelError: (err) => void session.reportKernelError(err),
            },
            {
              candidateId: targetCandidateId,
              criteria: criteriaDraft,
              recommendation: recommendationDraft,
              notes: notesDraft,
            },
          );
      if (!mountedRef.current || scopeRef.current !== callScope) return;
      if (outcome.ok) {
        void qc.invalidateQueries({ queryKey: hrRecruitingScopeKey(serverUrl, orgSlug) });
      }
      if (
        selectedCandidateIdRef.current !== targetCandidateId ||
        scorecardReqSeqRef.current !== reqId
      ) {
        return;
      }
      if (!outcome.ok) {
        handleActionFailureReason(outcome.reason);
        const text =
          outcome.fieldError &&
          outcome.fieldError !== 'agreedWage' &&
          outcome.fieldError !== 'plannedStartOn' &&
          outcome.fieldError !== 'rejectionConfirmation'
            ? t(scorecardValidationMessageKey(outcome.fieldError))
            : t(recruitingFailureMessageKey(outcome.reason));
        setScorecardFeedback({ tone: 'danger', text });
        return;
      }
      const successText = editingScorecardId
        ? t('hr.recruiting.scorecard.updatedSuccess')
        : t('hr.recruiting.scorecard.createdSuccess');
      setScorecardFormOpen(false);
      setEditingScorecardId(null);
      setSummaryResult(null);
      setSummaryError(null);
      setScorecardFeedback({ tone: 'info', text: successText });
    } finally {
      if (scorecardActiveReqRef.current === reqId) {
        scorecardActiveReqRef.current = null;
        if (mountedRef.current) setSubmittingScorecard(false);
      }
    }
  }

  async function handleRunLyBrief(candidate: HrCandidateView) {
    if (isReadOnly || briefActiveReqRef.current !== null || isCandidateErased(candidate)) return;
    const callScope = scopeRef.current;
    const targetCandidateId = candidate.id;
    const reqId = briefReqSeqRef.current + 1;
    briefReqSeqRef.current = reqId;
    briefActiveReqRef.current = reqId;
    setRunningBrief(true);
    setBriefError(null);
    try {
      const outcome = await requestRecruitingBrief(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        {
          candidateId: targetCandidateId,
          lang: locale,
          includeNotes: includeNotesForBrief,
        },
      );
      if (
        !mountedRef.current ||
        scopeRef.current !== callScope ||
        selectedCandidateIdRef.current !== targetCandidateId ||
        briefReqSeqRef.current !== reqId
      ) {
        return;
      }
      if (!outcome.ok) {
        handleActionFailureReason(outcome.reason);
        setBriefError(t(recruitingFailureMessageKey(outcome.reason)));
        return;
      }
      setBriefResult(outcome.value);
    } finally {
      if (briefActiveReqRef.current === reqId) {
        briefActiveReqRef.current = null;
        if (mountedRef.current) setRunningBrief(false);
      }
    }
  }

  async function handleRunLyScorecardSummary(candidate: HrCandidateView) {
    if (isReadOnly || summaryActiveReqRef.current !== null || isCandidateErased(candidate)) return;
    const callScope = scopeRef.current;
    const targetCandidateId = candidate.id;
    const reqId = summaryReqSeqRef.current + 1;
    summaryReqSeqRef.current = reqId;
    summaryActiveReqRef.current = reqId;
    setRunningSummary(true);
    setSummaryError(null);
    try {
      const outcome = await requestScorecardSummary(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        {
          candidateId: targetCandidateId,
          lang: locale,
          includeNotes: includeNotesForSummary,
        },
      );
      if (
        !mountedRef.current ||
        scopeRef.current !== callScope ||
        selectedCandidateIdRef.current !== targetCandidateId ||
        summaryReqSeqRef.current !== reqId
      ) {
        return;
      }
      if (!outcome.ok) {
        handleActionFailureReason(outcome.reason);
        setSummaryError(t(recruitingFailureMessageKey(outcome.reason)));
        return;
      }
      setSummaryResult(outcome.value);
    } finally {
      if (summaryActiveReqRef.current === reqId) {
        summaryActiveReqRef.current = null;
        if (mountedRef.current) setRunningSummary(false);
      }
    }
  }

  // Strictly block non-owner/admin callers.
  if (!canAccess) {
    return (
      <ScrollView
        style={[styles.scrollContainer, { backgroundColor: palette.background }]}
        contentContainerStyle={styles.scrollContent}
      >
        {headerContent}
        <Banner tone="warn">
          <Body tone="warning">{t('hr.ops.error.forbidden')}</Body>
        </Banner>
      </ScrollView>
    );
  }

  const mfaBanner = mfaRequiredError ? (
    <Banner tone="warn">
      <Body tone="warning">{t('stepUp.kernelMfaPrompt')}</Body>
      {mfaFeedback ? <Body tone="danger">{mfaFeedback}</Body> : null}
      <PrimaryButton
        label={verifyingMfa ? t('stepUp.verifying') : t('stepUp.verifyButton')}
        busy={verifyingMfa}
        onPress={() => void handleVerifyMfa()}
      />
    </Banner>
  ) : null;

  // Candidate detail view
  if (selectedCandidateId !== null) {
    const candidate = candidateDetailQuery.data ?? null;
    const scorecards = scorecardsQuery.data ?? [];
    const detailErrorReason =
      candidateDetailQuery.isError && candidateDetailQuery.error.message !== 'stale-session'
        ? (candidateDetailQuery.error.reason ?? 'refused')
        : null;
    const erased = candidate ? isCandidateErased(candidate) : false;
    const hired = candidate ? isCandidateHired(candidate) : false;
    const allowedTargets = candidate ? getAllowedMobileStageTargets(candidate) : [];
    const activeTransitionCheck =
      candidate && targetStage
        ? evaluateMobileStageTransition({
            candidate,
            toStage: targetStage,
            allowReopen:
              candidate.stage === 'rejected' &&
              (targetStage === 'applied' || targetStage === 'screening'),
          })
        : null;
    const previewAverage = computeScorecardAverageDecimal(criteriaDraft);
    const canAddExtraCriterion =
      criteriaDraft.length < HR_SCORECARD_MAX_CRITERIA &&
      !criteriaDraft.some((c) => c.key === HR_EXTRA_SCORECARD_CRITERION.key);
    const briefDisplay = briefResult ? buildBriefDisplayModel(briefResult, locale) : null;
    const summaryDisplay = summaryResult
      ? buildScorecardSummaryDisplayModel(summaryResult, locale)
      : null;

    return (
      <ScrollView
        style={[styles.scrollContainer, { backgroundColor: palette.background }]}
        contentContainerStyle={styles.scrollContent}
        refreshControl={
          !isReadOnly ? (
            <RefreshControl
              refreshing={
                (candidateDetailQuery.isFetching && !candidateDetailQuery.isPending) ||
                (scorecardsQuery.isFetching && !scorecardsQuery.isPending)
              }
              onRefresh={handleRefreshDetail}
            />
          ) : undefined
        }
      >
        {headerContent}

        <View style={styles.row}>
          <SecondaryButton
            label={t('hr.recruiting.backToList')}
            onPress={() => setSelectedCandidateId(null)}
          />
          {!isReadOnly ? (
            <LinkButton label={t('hr.recruiting.refresh')} onPress={handleRefreshDetail} />
          ) : null}
        </View>

        {isReadOnly ? (
          <Banner tone="warn">
            <Body tone="warning">{t('hr.error.offline')}</Body>
          </Banner>
        ) : null}

        {mfaBanner}

        {!isReadOnly && candidateDetailQuery.isPending ? (
          <View style={{ paddingVertical: 24, alignItems: 'center', gap: 10 }}>
            <ActivityIndicator accessibilityLabel={t('hr.recruiting.detail.loading')} />
            <Body tone="muted">{t('hr.recruiting.detail.loading')}</Body>
          </View>
        ) : detailErrorReason && detailErrorReason !== 'kernel-step-up' ? (
          <Banner tone={detailErrorReason === 'candidate-not-found' ? 'warn' : 'danger'}>
            <Body tone={detailErrorReason === 'candidate-not-found' ? 'warning' : 'danger'}>
              {t(recruitingFailureMessageKey(detailErrorReason))}
            </Body>
            <SecondaryButton label={t('home.retry')} onPress={handleRefreshDetail} />
          </Banner>
        ) : candidate ? (
          <View style={{ gap: 12 }}>
            {/* Candidate Profile & Contact Card (phone & email shown ONLY here) */}
            <View
              style={[
                styles.card,
                { borderColor: palette.border, backgroundColor: palette.surface, gap: 8 },
              ]}
            >
              <View style={styles.row}>
                <Text style={[styles.title, { color: palette.text, flex: 1 }]}>
                  {candidate.displayName}
                </Text>
                <Badge
                  tone={candidateStageBadgeTone(candidate.stage)}
                  label={t(candidateStageMessageKey(candidate.stage))}
                />
              </View>

              {erased ? (
                <Banner tone="warn">
                  <Badge tone="warn" label={t('hr.recruiting.candidates.erasedBadge')} />
                  <Body tone="warning">{t('hr.recruiting.detail.erasedBanner')}</Body>
                </Banner>
              ) : null}

              {hired ? (
                <Banner tone="info">
                  <Body tone="muted">{t('hr.recruiting.detail.hiredBanner')}</Body>
                </Banner>
              ) : null}

              <Text style={[styles.meta, { color: palette.muted }]}>
                {[candidate.openingTitle ?? t('hr.recruiting.candidates.noOpening'), candidate.departmentName]
                  .filter((p): p is string => Boolean(p && p.trim()))
                  .join(' · ')}
              </Text>

              <SectionHeading>{t('hr.recruiting.detail.contactHeading')}</SectionHeading>

              {!erased && candidate.phone ? (
                <Body>{t('hr.recruiting.detail.phone', { phone: candidate.phone })}</Body>
              ) : null}
              {!erased && candidate.email ? (
                <Body>{t('hr.recruiting.detail.email', { email: candidate.email })}</Body>
              ) : null}

              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.recruiting.detail.source', {
                  source: t(candidateSourceMessageKey(candidate.source)),
                })}
              </Text>

              {candidate.yearsExperience !== null ? (
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('hr.recruiting.detail.experience', {
                    years: String(candidate.yearsExperience),
                  })}
                </Text>
              ) : null}

              {candidate.expectedWage ? (
                <Text style={[styles.meta, { color: palette.text }]}>
                  {t('hr.recruiting.detail.expectedWage', {
                    wage: formatRecruitingWage(candidate.expectedWage, locale, currency),
                  })}
                </Text>
              ) : null}

              {candidate.agreedWage ? (
                <Text style={[styles.meta, { color: palette.text }]}>
                  {t('hr.recruiting.detail.agreedWage', {
                    wage: formatRecruitingWage(candidate.agreedWage, locale, currency),
                  })}
                </Text>
              ) : null}

              {candidate.plannedStartOn ? (
                <Text style={[styles.meta, { color: palette.text }]}>
                  {t('hr.recruiting.detail.plannedStartOn', {
                    date: formatDateShort(candidate.plannedStartOn, locale),
                  })}
                </Text>
              ) : null}

              {candidate.interviewStartsAt ? (
                <Text style={[styles.meta, { color: palette.text }]}>
                  {t('hr.recruiting.detail.interview', {
                    time: formatDateTimeShort(candidate.interviewStartsAt, locale),
                  })}
                </Text>
              ) : null}

              {candidate.interviewerName ? (
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('hr.recruiting.detail.interviewer', { name: candidate.interviewerName })}
                </Text>
              ) : null}

              {candidate.matchedSkills.length > 0 ? (
                <View style={styles.actionsRow}>
                  {candidate.matchedSkills.map((skill) => (
                    <Badge key={skill} tone="info" label={skill} />
                  ))}
                </View>
              ) : null}

              {candidate.hasCv && candidate.cvFilename ? (
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('hr.recruiting.detail.cvWebOnly', { filename: candidate.cvFilename })}
                </Text>
              ) : null}

              {!erased && candidate.notes ? (
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('hr.recruiting.detail.notes', { notes: candidate.notes })}
                </Text>
              ) : null}

              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.recruiting.webOnlyHint')}
              </Text>
            </View>

            {/* Stage Transition Panel */}
            <View
              style={[
                styles.card,
                { borderColor: palette.border, backgroundColor: palette.surface, gap: 8 },
              ]}
            >
              <SectionHeading>{t('hr.recruiting.moveStage.title')}</SectionHeading>
              <Body tone="muted">{t('hr.recruiting.moveStage.subtitle')}</Body>

              {stageFeedback ? (
                <Banner tone={stageFeedback.tone}>
                  <Body tone={stageFeedback.tone === 'danger' ? 'danger' : 'normal'}>
                    {stageFeedback.text}
                  </Body>
                </Banner>
              ) : null}

              {candidate.stage === 'rejected' && !erased ? (
                <Body tone="muted">{t('hr.recruiting.moveStage.reopenHint')}</Body>
              ) : null}

              {canMoveCandidateStage(candidate) ? (
                <View style={{ gap: 10 }}>
                  <View style={styles.actionsRow}>
                    {allowedTargets.map((nextStage) => (
                      <ChoiceChip
                        key={nextStage}
                        label={t(candidateStageMessageKey(nextStage))}
                        selected={targetStage === nextStage}
                        disabled={submittingStage || isReadOnly}
                        onPress={() => {
                          setStageFeedback(null);
                          if (nextStage === 'rejected') {
                            setTargetStage('rejected');
                            setConfirmingReject(true);
                          } else {
                            setConfirmingReject(false);
                            setTargetStage((prev) => (prev === nextStage ? null : nextStage));
                          }
                        }}
                      />
                    ))}
                  </View>

                  {targetStage === 'offer' && !confirmingReject ? (
                    <View style={{ gap: 8 }}>
                      {activeTransitionCheck?.missingInterviewWarning ? (
                        <Banner tone="warn">
                          <Body tone="warning">
                            {t('hr.recruiting.moveStage.offerMissingInterviewWarn')}
                          </Body>
                        </Banner>
                      ) : null}
                      <Text style={[styles.meta, { color: palette.text }]}>
                        {t('hr.recruiting.moveStage.agreedWageLabel', { currency })}
                      </Text>
                      <TextInput
                        value={offerAgreedWage}
                        onChangeText={setOfferAgreedWage}
                        placeholder={t('hr.recruiting.moveStage.agreedWagePlaceholder')}
                        placeholderTextColor={palette.muted}
                        keyboardType="decimal-pad"
                        editable={!submittingStage && !isReadOnly}
                        accessibilityLabel={t('hr.recruiting.moveStage.agreedWageLabel', {
                          currency,
                        })}
                        style={[
                          styles.input,
                          {
                            color: palette.text,
                            borderColor: palette.border,
                            backgroundColor: palette.background,
                          },
                        ]}
                      />
                      <Text style={[styles.meta, { color: palette.text }]}>
                        {t('hr.recruiting.moveStage.plannedStartLabel')}
                      </Text>
                      <TextInput
                        value={offerPlannedStart}
                        onChangeText={setOfferPlannedStart}
                        placeholder={t('hr.recruiting.moveStage.plannedStartPlaceholder')}
                        placeholderTextColor={palette.muted}
                        editable={!submittingStage && !isReadOnly}
                        accessibilityLabel={t('hr.recruiting.moveStage.plannedStartLabel')}
                        style={[
                          styles.input,
                          {
                            color: palette.text,
                            borderColor: palette.border,
                            backgroundColor: palette.background,
                          },
                        ]}
                      />
                    </View>
                  ) : null}

                  {confirmingReject && targetStage === 'rejected' ? (
                    <Banner tone="danger">
                      <Text style={[styles.cardTitle, { color: palette.danger }]}>
                        {t('hr.recruiting.moveStage.rejectConfirmTitle')}
                      </Text>
                      <Body>{t('hr.recruiting.moveStage.rejectConfirmBody')}</Body>
                      {activeTransitionCheck?.cancelsScheduledInterview ? (
                        <Body tone="warning">
                          {t('hr.recruiting.moveStage.rejectCancelsInterviewWarn')}
                        </Body>
                      ) : null}
                      <View style={styles.actionsRow}>
                        <View style={{ flex: 1, minWidth: 140 }}>
                          <DangerButton
                            label={
                              submittingStage
                                ? t('hr.recruiting.moveStage.submitting')
                                : t('hr.recruiting.moveStage.rejectConfirmBtn')
                            }
                            busy={submittingStage}
                            disabled={isReadOnly}
                            onPress={() => void executeMoveStage(candidate, 'rejected', true)}
                          />
                        </View>
                        <View style={{ flex: 1, minWidth: 100 }}>
                          <SecondaryButton
                            label={t('hr.recruiting.moveStage.cancel')}
                            disabled={submittingStage}
                            onPress={() => {
                              setConfirmingReject(false);
                              setTargetStage(null);
                            }}
                          />
                        </View>
                      </View>
                    </Banner>
                  ) : targetStage !== null ? (
                    <PrimaryButton
                      label={
                        submittingStage
                          ? t('hr.recruiting.moveStage.submitting')
                          : t('hr.recruiting.moveStage.submit', {
                              stage: t(candidateStageMessageKey(targetStage)),
                            })
                      }
                      busy={submittingStage}
                      disabled={isReadOnly}
                      onPress={() => void executeMoveStage(candidate, targetStage, false)}
                    />
                  ) : null}
                </View>
              ) : null}
            </View>

            {/* Post-Interview Scorecards Panel */}
            <View
              style={[
                styles.card,
                { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 },
              ]}
            >
              <View style={styles.row}>
                <SectionHeading>
                  {t('hr.recruiting.scorecard.title', { count: String(scorecards.length) })}
                </SectionHeading>
                {canWriteCandidateScorecard(candidate) && !scorecardFormOpen ? (
                  <SecondaryButton
                    label={t('hr.recruiting.scorecard.newButton')}
                    disabled={isReadOnly || submittingScorecard}
                    onPress={handleOpenCreateScorecard}
                  />
                ) : null}
              </View>

              {scorecardFeedback ? (
                <Banner tone={scorecardFeedback.tone}>
                  <Body tone={scorecardFeedback.tone === 'danger' ? 'danger' : 'normal'}>
                    {scorecardFeedback.text}
                  </Body>
                </Banner>
              ) : null}

              {scorecardFormOpen && canWriteCandidateScorecard(candidate) ? (
                <View
                  style={[
                    styles.card,
                    { borderColor: palette.primary, backgroundColor: palette.background, gap: 10 },
                  ]}
                >
                  <Text style={[styles.cardTitle, { color: palette.text }]}>
                    {editingScorecardId
                      ? t('hr.recruiting.scorecard.formTitleEdit')
                      : t('hr.recruiting.scorecard.formTitleCreate')}
                  </Text>

                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('hr.recruiting.scorecard.criteriaHeading')}
                  </Text>

                  {criteriaDraft.map((criterion, index) => (
                    <View
                      key={criterion.key}
                      style={{
                        gap: 6,
                        paddingVertical: 6,
                        borderBottomWidth: 1,
                        borderBottomColor: palette.border,
                      }}
                    >
                      <View style={styles.row}>
                        <Text style={[styles.body, { color: palette.text, flex: 1 }]}>
                          {criterion.label}
                        </Text>
                        {criteriaDraft.length > HR_SCORECARD_MIN_CRITERIA ? (
                          <LinkButton
                            label={t('hr.recruiting.scorecard.removeCriterion')}
                            disabled={submittingScorecard || isReadOnly}
                            onPress={() => handleRemoveCriterion(index)}
                          />
                        ) : null}
                      </View>
                      <View style={styles.actionsRow}>
                        {HR_SCORECARD_SCORE_OPTIONS.map((score) => (
                          <ChoiceChip
                            key={score}
                            label={String(score)}
                            accessibilityLabel={t('hr.recruiting.scorecard.scoreA11y', {
                              label: criterion.label,
                              score: String(score),
                            })}
                            selected={criterion.score === score}
                            disabled={submittingScorecard || isReadOnly}
                            onPress={() => handleSetCriterionScore(index, score)}
                          />
                        ))}
                      </View>
                    </View>
                  ))}

                  {canAddExtraCriterion ? (
                    <SecondaryButton
                      label={t('hr.recruiting.scorecard.addExtraCriterion')}
                      disabled={submittingScorecard || isReadOnly}
                      onPress={handleAddExtraCriterion}
                    />
                  ) : null}

                  {previewAverage ? (
                    <Badge
                      tone="info"
                      label={t('hr.recruiting.scorecard.previewAverage', { avg: previewAverage })}
                    />
                  ) : null}

                  <Text style={[styles.meta, { color: palette.text }]}>
                    {t('hr.recruiting.scorecard.recommendationHeading')}
                  </Text>
                  <View style={styles.actionsRow}>
                    {HR_SCORECARD_RECOMMENDATIONS.map((rec) => (
                      <ChoiceChip
                        key={rec}
                        label={t(scorecardRecommendationMessageKey(rec))}
                        selected={recommendationDraft === rec}
                        disabled={submittingScorecard || isReadOnly}
                        onPress={() => setRecommendationDraft(rec)}
                      />
                    ))}
                  </View>

                  <Text style={[styles.meta, { color: palette.text }]}>
                    {t('hr.recruiting.scorecard.notesLabel')}
                  </Text>
                  <TextInput
                    value={notesDraft}
                    onChangeText={setNotesDraft}
                    placeholder={t('hr.recruiting.scorecard.notesPlaceholder')}
                    placeholderTextColor={palette.muted}
                    multiline
                    maxLength={HR_SCORECARD_NOTES_MAX}
                    editable={!submittingScorecard && !isReadOnly}
                    accessibilityLabel={t('hr.recruiting.scorecard.notesLabel')}
                    style={[
                      styles.input,
                      {
                        minHeight: 88,
                        textAlignVertical: 'top',
                        color: palette.text,
                        borderColor: palette.border,
                        backgroundColor: palette.surface,
                      },
                    ]}
                  />
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('hr.recruiting.scorecard.notesCount', {
                      count: String(notesDraft.length),
                      max: String(HR_SCORECARD_NOTES_MAX),
                    })}
                  </Text>

                  <View style={styles.actionsRow}>
                    <View style={{ flex: 1, minWidth: 140 }}>
                      <PrimaryButton
                        label={
                          submittingScorecard
                            ? t('hr.recruiting.scorecard.saving')
                            : editingScorecardId
                              ? t('hr.recruiting.scorecard.saveUpdate')
                              : t('hr.recruiting.scorecard.saveCreate')
                        }
                        busy={submittingScorecard}
                        disabled={isReadOnly}
                        onPress={() => void handleSaveScorecard(candidate)}
                      />
                    </View>
                    <View style={{ flex: 1, minWidth: 100 }}>
                      <SecondaryButton
                        label={t('hr.recruiting.scorecard.cancel')}
                        disabled={submittingScorecard}
                        onPress={() => {
                          setScorecardFormOpen(false);
                          setEditingScorecardId(null);
                        }}
                      />
                    </View>
                  </View>
                </View>
              ) : null}

              {!isReadOnly && scorecardsQuery.isPending ? (
                <ActivityIndicator accessibilityLabel={t('hr.recruiting.loading')} />
              ) : scorecardsQuery.isError &&
                scorecardsQuery.error.message !== 'stale-session' &&
                scorecardsQuery.error.reason !== 'kernel-step-up' ? (
                <Banner tone="danger">
                  <Body tone="danger">
                    {t(recruitingFailureMessageKey(scorecardsQuery.error.reason ?? 'refused'))}
                  </Body>
                  <SecondaryButton label={t('home.retry')} onPress={handleRefreshDetail} />
                </Banner>
              ) : scorecards.length === 0 ? (
                <Body tone="muted">{t('hr.recruiting.scorecard.empty')}</Body>
              ) : (
                scorecards.map((sc) => (
                  <View
                    key={sc.id}
                    style={[
                      styles.card,
                      { borderColor: palette.border, backgroundColor: palette.background, gap: 6 },
                    ]}
                  >
                    <View style={styles.row}>
                      <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
                        {sc.interviewerName ?? t('hr.recruiting.scorecard.unknownInterviewer')}
                      </Text>
                      <Badge
                        tone={scorecardRecommendationBadgeTone(sc.recommendation)}
                        label={t(scorecardRecommendationMessageKey(sc.recommendation))}
                      />
                    </View>

                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {[
                        sc.averageScore
                          ? t('hr.recruiting.scorecard.averageLabel', { avg: sc.averageScore })
                          : null,
                        formatDateTimeShort(sc.updatedAt, locale),
                      ]
                        .filter((p): p is string => Boolean(p))
                        .join(' · ')}
                    </Text>

                    {sc.criteria.map((c) => (
                      <Text key={c.key} style={[styles.meta, { color: palette.text }]}>
                        {`${c.label}: ${c.score}/5`}
                      </Text>
                    ))}

                    {sc.notes ? (
                      <Text style={[styles.meta, { color: palette.muted }]}>{sc.notes}</Text>
                    ) : null}

                    {canWriteCandidateScorecard(candidate) ? (
                      <SecondaryButton
                        label={t('hr.recruiting.scorecard.editButton')}
                        disabled={isReadOnly || submittingScorecard}
                        onPress={() => handleOpenEditScorecard(sc)}
                      />
                    ) : null}
                  </View>
                ))
              )}
            </View>

            {/* Ly Coworker Advisory Panel (Task-framed, PDPL default includeNotes: false, Law 134/2025/QH15) */}
            <View
              style={[
                styles.card,
                { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 },
              ]}
            >
              <SectionHeading>{t('hr.recruiting.ly.heading')}</SectionHeading>

              <Banner tone="info">
                <Body>{t('hr.recruiting.ly.humanDecisionBanner')}</Body>
              </Banner>

              {/* Ly Candidate Brief */}
              <View style={{ gap: 8 }}>
                <CheckboxRow
                  label={t('hr.recruiting.ly.includeNotesBrief')}
                  checked={includeNotesForBrief}
                  disabled={runningBrief || isReadOnly || erased}
                  onToggle={() => setIncludeNotesForBrief((prev) => !prev)}
                />
                <PrimaryButton
                  label={
                    runningBrief
                      ? t('hr.recruiting.ly.briefRunning')
                      : t('hr.recruiting.ly.briefButton')
                  }
                  busy={runningBrief}
                  disabled={isReadOnly || erased}
                  onPress={() => void handleRunLyBrief(candidate)}
                />
                {briefError ? (
                  <Banner tone="danger">
                    <Body tone="danger">{briefError}</Body>
                  </Banner>
                ) : null}

                {briefResult && briefDisplay ? (
                  <View
                    style={[
                      styles.card,
                      { borderColor: palette.border, backgroundColor: palette.background, gap: 8 },
                    ]}
                  >
                    <View style={styles.actionsRow}>
                      <Badge
                        tone={briefDisplay.aiOk ? 'warn' : 'info'}
                        label={t(
                          briefDisplay.aiOk
                            ? 'hr.recruiting.ly.advisoryBadge'
                            : 'hr.recruiting.ly.deterministicBadge',
                        )}
                      />
                      <Badge
                        tone="info"
                        label={t(wageComparisonMessageKey(briefResult.readiness.wageComparison))}
                      />
                    </View>

                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t(lyAiReasonMessageKey(briefDisplay.aiReason))}
                    </Text>

                    <Body>{briefDisplay.summary}</Body>

                    <Text style={[styles.meta, { color: palette.text }]}>
                      {t('hr.recruiting.ly.skillsMatch', {
                        matched: String(briefResult.readiness.skillsMatchedCount),
                        required: String(briefResult.readiness.skillsRequiredCount),
                      })}
                    </Text>

                    {briefResult.readiness.wageVariance ? (
                      <Text style={[styles.meta, { color: palette.text }]}>
                        {t('hr.recruiting.ly.wageVariance', {
                          variance: formatRecruitingWage(
                            briefResult.readiness.wageVariance,
                            locale,
                            currency,
                          ),
                        })}
                      </Text>
                    ) : null}

                    {briefResult.readiness.flags.length > 0 ? (
                      <View style={styles.actionsRow}>
                        {briefResult.readiness.flags.map((flag) => (
                          <Badge
                            key={flag}
                            tone={flag === 'within_budget' ? 'success' : 'warn'}
                            label={t(readinessFlagMessageKey(flag))}
                          />
                        ))}
                      </View>
                    ) : null}

                    {briefDisplay.strengths.length > 0 ? (
                      <View style={{ gap: 4 }}>
                        <Text style={[styles.cardTitle, { color: palette.text }]}>
                          {t('hr.recruiting.ly.strengthsHeading')}
                        </Text>
                        {briefDisplay.strengths.map((line, idx) => (
                          <Body key={`str-${idx}`}>{`- ${line}`}</Body>
                        ))}
                      </View>
                    ) : null}

                    {briefDisplay.risks.length > 0 ? (
                      <View style={{ gap: 4 }}>
                        <Text style={[styles.cardTitle, { color: palette.text }]}>
                          {t('hr.recruiting.ly.risksHeading')}
                        </Text>
                        {briefDisplay.risks.map((line, idx) => (
                          <Body key={`risk-${idx}`}>{`- ${line}`}</Body>
                        ))}
                      </View>
                    ) : null}

                    {briefDisplay.questions.length > 0 ? (
                      <View style={{ gap: 4 }}>
                        <Text style={[styles.cardTitle, { color: palette.text }]}>
                          {t('hr.recruiting.ly.questionsHeading')}
                        </Text>
                        {briefDisplay.questions.map((line, idx) => (
                          <Body key={`q-${idx}`}>{`- ${line}`}</Body>
                        ))}
                      </View>
                    ) : null}

                    {briefResult.returningDelta ? (
                      <Banner tone="info">
                        <Text style={[styles.cardTitle, { color: palette.text }]}>
                          {t('hr.recruiting.ly.returningDeltaHeading', {
                            count: String(briefResult.returningDelta.previousApplicationsCount),
                          })}
                        </Text>
                        <Body>{briefResult.returningDelta.deltaSummary}</Body>
                      </Banner>
                    ) : null}
                  </View>
                ) : null}
              </View>

              <View style={[styles.divider, { backgroundColor: palette.border }]} />

              {/* Ly Scorecard Summary */}
              <View style={{ gap: 8 }}>
                <CheckboxRow
                  label={t('hr.recruiting.ly.includeNotesSummary')}
                  checked={includeNotesForSummary}
                  disabled={runningSummary || isReadOnly || erased}
                  onToggle={() => setIncludeNotesForSummary((prev) => !prev)}
                />
                <SecondaryButton
                  label={
                    runningSummary
                      ? t('hr.recruiting.ly.summaryRunning')
                      : t('hr.recruiting.ly.summaryButton')
                  }
                  busy={runningSummary}
                  disabled={isReadOnly || erased}
                  onPress={() => void handleRunLyScorecardSummary(candidate)}
                />
                {summaryError ? (
                  <Banner tone="danger">
                    <Body tone="danger">{summaryError}</Body>
                  </Banner>
                ) : null}

                {summaryResult && summaryDisplay ? (
                  <View
                    style={[
                      styles.card,
                      { borderColor: palette.border, backgroundColor: palette.background, gap: 8 },
                    ]}
                  >
                    <View style={styles.actionsRow}>
                      <Badge
                        tone={summaryDisplay.aiOk ? 'warn' : 'info'}
                        label={t(
                          summaryDisplay.aiOk
                            ? 'hr.recruiting.ly.advisoryBadge'
                            : 'hr.recruiting.ly.deterministicBadge',
                        )}
                      />
                      <Badge
                        tone={scorecardConsensusBadgeTone(summaryResult.consensusSignal)}
                        label={t(scorecardConsensusMessageKey(summaryResult.consensusSignal))}
                      />
                    </View>

                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t(lyAiReasonMessageKey(summaryDisplay.aiReason))}
                    </Text>

                    <Text style={[styles.cardTitle, { color: palette.text }]}>
                      {t('hr.recruiting.ly.summaryMetrics', {
                        count: String(summaryResult.scorecardCount),
                        avg: summaryResult.overallAverageScore ?? '-',
                      })}
                    </Text>

                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('hr.recruiting.ly.summaryRecCounts', {
                        strongYes: String(summaryResult.recommendationCounts.strong_yes),
                        yes: String(summaryResult.recommendationCounts.yes),
                        neutral: String(summaryResult.recommendationCounts.neutral),
                        no: String(summaryResult.recommendationCounts.no),
                      })}
                    </Text>

                    <Body>{summaryDisplay.summary}</Body>

                    {summaryResult.criterionAverages.length > 0 ? (
                      <View style={{ gap: 4 }}>
                        <Text style={[styles.cardTitle, { color: palette.text }]}>
                          {t('hr.recruiting.ly.criteriaAveragesHeading')}
                        </Text>
                        {summaryResult.criterionAverages.map((agg) => (
                          <Text key={agg.key} style={[styles.meta, { color: palette.text }]}>
                            {t('hr.recruiting.ly.criterionAvgRow', {
                              label: agg.label,
                              avg: agg.averageScore,
                              min: String(agg.minScore),
                              max: String(agg.maxScore),
                              count: String(agg.count),
                            })}
                          </Text>
                        ))}
                      </View>
                    ) : null}

                    {summaryDisplay.highlights.length > 0 ? (
                      <View style={{ gap: 4 }}>
                        <Text style={[styles.cardTitle, { color: palette.text }]}>
                          {t('hr.recruiting.ly.highlightsHeading')}
                        </Text>
                        {summaryDisplay.highlights.map((line, idx) => (
                          <Body key={`hl-${idx}`}>{`- ${line}`}</Body>
                        ))}
                      </View>
                    ) : null}

                    {summaryDisplay.concerns.length > 0 ? (
                      <View style={{ gap: 4 }}>
                        <Text style={[styles.cardTitle, { color: palette.text }]}>
                          {t('hr.recruiting.ly.concernsHeading')}
                        </Text>
                        {summaryDisplay.concerns.map((line, idx) => (
                          <Body key={`cn-${idx}`}>{`- ${line}`}</Body>
                        ))}
                      </View>
                    ) : null}

                    {summaryDisplay.followUpQuestions.length > 0 ? (
                      <View style={{ gap: 4 }}>
                        <Text style={[styles.cardTitle, { color: palette.text }]}>
                          {t('hr.recruiting.ly.followUpHeading')}
                        </Text>
                        {summaryDisplay.followUpQuestions.map((line, idx) => (
                          <Body key={`fq-${idx}`}>{`- ${line}`}</Body>
                        ))}
                      </View>
                    ) : null}
                  </View>
                ) : null}
              </View>
            </View>
          </View>
        ) : null}
      </ScrollView>
    );
  }

  // Pipeline List Mode
  const followUp = followUpQuery.data ?? null;
  const openings = openingsQuery.data ?? [];
  const candidates = candidatesQuery.data ?? [];
  const selectedOpening = openings.find((op) => op.id === selectedOpeningId) ?? null;
  const selectedOpeningBudget = selectedOpening
    ? formatOpeningBudgetRange(
        selectedOpening.budgetMinWage,
        selectedOpening.budgetMaxWage,
        locale,
        currency,
      )
    : '';
  const listErrorReason =
    candidatesQuery.isError && candidatesQuery.error.message !== 'stale-session'
      ? (candidatesQuery.error.reason ?? 'refused')
      : followUpQuery.isError && followUpQuery.error.message !== 'stale-session'
        ? (followUpQuery.error.reason ?? 'refused')
        : null;

  const listHeader = (
    <View style={{ gap: 12, marginBottom: 10 }}>
      {headerContent}

      <View style={styles.row}>
        <View style={{ flex: 1, gap: 2 }}>
          <SectionHeading>{t('hr.recruiting.title')}</SectionHeading>
          <Body tone="muted">{t('hr.recruiting.subtitle')}</Body>
        </View>
        {!isReadOnly ? (
          <LinkButton label={t('hr.recruiting.refresh')} onPress={handleRefreshList} />
        ) : null}
      </View>

      {isReadOnly ? (
        <Banner tone="warn">
          <Body tone="warning">{t('hr.error.offline')}</Body>
        </Banner>
      ) : null}

      {mfaBanner}

      {listErrorReason && listErrorReason !== 'kernel-step-up' ? (
        <Banner tone="danger">
          <Body tone="danger">{t(recruitingFailureMessageKey(listErrorReason))}</Body>
          <SecondaryButton label={t('home.retry')} onPress={handleRefreshList} />
        </Banner>
      ) : null}

      {/* Follow-up Queue Card */}
      <View
        style={[
          styles.card,
          { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 },
        ]}
      >
        <View style={styles.row}>
          <SectionHeading>{t('hr.recruiting.followUp.title')}</SectionHeading>
          {followUp ? (
            <Badge
              tone={followUp.totalPending > 0 ? 'warn' : 'success'}
              label={t('hr.recruiting.followUp.totalBadge', {
                count: String(followUp.totalPending),
              })}
            />
          ) : null}
        </View>

        <View style={styles.actionsRow}>
          {HR_RECRUITING_HORIZON_OPTIONS.map((days) => (
            <ChoiceChip
              key={days}
              label={t('hr.recruiting.followUp.horizonOption', { days: String(days) })}
              selected={horizonDays === days}
              onPress={() => setHorizonDays(days)}
            />
          ))}
        </View>

        {followUp ? (
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            style={{ flexGrow: 0 }}
            contentContainerStyle={styles.actionsRow}
          >
            <ChoiceChip
              label={t('hr.recruiting.followUp.filterAll', {
                count: String(followUp.totalPending),
              })}
              selected={milestoneFilter === 'all'}
              onPress={() => setMilestoneFilter('all')}
            />
            <ChoiceChip
              label={t('hr.recruiting.followUp.filterInterview', {
                count: String(followUp.interviewUpcomingCount),
              })}
              selected={milestoneFilter === 'interview_upcoming'}
              onPress={() => setMilestoneFilter('interview_upcoming')}
            />
            <ChoiceChip
              label={t('hr.recruiting.followUp.filterScorecard', {
                count: String(followUp.scorecardOverdueCount),
              })}
              selected={milestoneFilter === 'scorecard_overdue'}
              onPress={() => setMilestoneFilter('scorecard_overdue')}
            />
            <ChoiceChip
              label={t('hr.recruiting.followUp.filterOffer', {
                count: String(followUp.offerReadyToHireCount),
              })}
              selected={milestoneFilter === 'offer_ready_to_hire'}
              onPress={() => setMilestoneFilter('offer_ready_to_hire')}
            />
          </ScrollView>
        ) : null}

        {!isReadOnly && followUpQuery.isPending ? (
          <ActivityIndicator accessibilityLabel={t('hr.recruiting.loading')} />
        ) : followUp && followUp.items.length > 0 ? (
          <View style={{ gap: 8 }}>
            {followUp.items.map((item: HrRecruitingFollowUpQueueItem) => (
              <Pressable
                key={`${item.candidateId}:${item.milestone}`}
                accessibilityRole="button"
                accessibilityLabel={t('hr.recruiting.candidates.openDetailA11y', {
                  name: item.displayName,
                })}
                onPress={() => handleSelectCandidate(item.candidateId)}
                style={[
                  styles.card,
                  {
                    minHeight: 48,
                    borderColor: palette.border,
                    backgroundColor: palette.background,
                    gap: 4,
                  },
                ]}
              >
                <View style={styles.row}>
                  <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
                    {item.displayName}
                  </Text>
                  <Badge
                    tone={followUpMilestoneBadgeTone(item.milestone)}
                    label={t(followUpMilestoneMessageKey(item.milestone))}
                  />
                </View>
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {[
                    item.openingTitle ?? t('hr.recruiting.candidates.noOpening'),
                    formatFollowUpHoursLabel(item.milestone, item.hoursDelta),
                  ].join(' · ')}
                </Text>
                {item.interviewerName ? (
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('hr.recruiting.followUp.interviewer', { name: item.interviewerName })}
                  </Text>
                ) : null}
              </Pressable>
            ))}
          </View>
        ) : (
          <Body tone="muted">
            {t('hr.recruiting.followUp.empty', { days: String(horizonDays) })}
          </Body>
        )}
      </View>

      {/* Openings Strip */}
      <View
        style={[
          styles.card,
          { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 },
        ]}
      >
        <SectionHeading>{t('hr.recruiting.openings.title')}</SectionHeading>

        <View style={styles.actionsRow}>
          {HR_OPENING_STATUS_FILTERS.map((status) => (
            <ChoiceChip
              key={status}
              label={t(
                status === 'open'
                  ? 'hr.recruiting.openings.statusOpen'
                  : status === 'closed'
                    ? 'hr.recruiting.openings.statusClosed'
                    : 'hr.recruiting.openings.statusAll',
              )}
              selected={openingStatus === status}
              onPress={() => {
                setOpeningStatus(status);
                setSelectedOpeningId(null);
              }}
            />
          ))}
        </View>

        {!isReadOnly && openingsQuery.isPending ? (
          <ActivityIndicator accessibilityLabel={t('hr.recruiting.loading')} />
        ) : openingsQuery.isError &&
          openingsQuery.error.message !== 'stale-session' &&
          openingsQuery.error.reason !== 'kernel-step-up' ? (
          <Banner tone="danger">
            <Body tone="danger">
              {t(recruitingFailureMessageKey(openingsQuery.error.reason ?? 'refused'))}
            </Body>
            <SecondaryButton label={t('home.retry')} onPress={handleRefreshList} />
          </Banner>
        ) : openings.length === 0 ? (
          <Body tone="muted">{t('hr.recruiting.openings.empty')}</Body>
        ) : (
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            style={{ flexGrow: 0 }}
            contentContainerStyle={styles.actionsRow}
          >
            <ChoiceChip
              label={t('hr.recruiting.openings.allOption', { count: String(openings.length) })}
              selected={selectedOpeningId === null}
              onPress={() => setSelectedOpeningId(null)}
            />
            {openings.map((op) => (
              <ChoiceChip
                key={op.id}
                label={t('hr.recruiting.openings.optionWithCount', {
                  title: op.title,
                  count: String(op.candidateCount),
                })}
                selected={selectedOpeningId === op.id}
                onPress={() => setSelectedOpeningId((prev) => (prev === op.id ? null : op.id))}
              />
            ))}
          </ScrollView>
        )}

        {selectedOpeningBudget ? (
          <Text style={[styles.meta, { color: palette.muted }]}>
            {t('hr.recruiting.openings.budgetLabel', { range: selectedOpeningBudget })}
          </Text>
        ) : null}
      </View>

      {/* Candidate Stage Filter */}
      <View style={{ gap: 8 }}>
        <SectionHeading>
          {t('hr.recruiting.candidates.title', { count: String(candidates.length) })}
        </SectionHeading>
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          style={{ flexGrow: 0 }}
          contentContainerStyle={styles.actionsRow}
        >
          <ChoiceChip
            label={t('hr.recruiting.candidates.stageAll')}
            selected={stageFilter === 'all'}
            onPress={() => setStageFilter('all')}
          />
          {HR_CANDIDATE_STAGES.map((stage) => (
            <ChoiceChip
              key={stage}
              label={t(candidateStageMessageKey(stage))}
              selected={stageFilter === stage}
              onPress={() => setStageFilter(stage)}
            />
          ))}
        </ScrollView>
      </View>
    </View>
  );

  const listEmpty =
    !isReadOnly && candidatesQuery.isPending ? (
      <View style={{ paddingVertical: 20, alignItems: 'center', gap: 8 }}>
        <ActivityIndicator accessibilityLabel={t('hr.recruiting.loading')} />
        <Body tone="muted">{t('hr.recruiting.loading')}</Body>
      </View>
    ) : (
      <Banner tone="info">
        <Body tone="muted">{t('hr.recruiting.candidates.empty')}</Body>
      </Banner>
    );

  const listFooter = (
    <View style={{ marginTop: 12 }}>
      <Text style={[styles.meta, { color: palette.muted }]}>{t('hr.recruiting.webOnlyHint')}</Text>
    </View>
  );

  return (
    <FlatList
      data={candidates}
      keyExtractor={candidateKeyExtractor}
      renderItem={renderCandidateRow}
      ItemSeparatorComponent={RowSeparator}
      ListHeaderComponent={listHeader}
      ListEmptyComponent={listEmpty}
      ListFooterComponent={listFooter}
      style={[styles.scrollContainer, { backgroundColor: palette.background }]}
      contentContainerStyle={styles.scrollContent}
      refreshControl={
        !isReadOnly ? (
          <RefreshControl
            refreshing={
              (candidatesQuery.isFetching && !candidatesQuery.isPending) ||
              (followUpQuery.isFetching && !followUpQuery.isPending)
            }
            onRefresh={handleRefreshList}
          />
        ) : undefined
      }
    />
  );
}
