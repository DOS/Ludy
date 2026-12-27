// SPDX-License-Identifier: AGPL-3.0-only
// Stage 46 S46-3 (#13065, docs/plan/payroll.md Section 48):
// Slide-over Candidate 360 PeekSheet (PeekSheet size="wide" + ListPeekNav, gcTime: 0),
// 4 structured tabs (Overview, Interviews & Scorecards, Offer & Email, Hire & Self-Onboarding),
// stage transition timeline, and 1-Click Offer-to-Hire -> Stage 41 Self-Onboarding copy-once
// magic link wiped immediately on candidate switch, org switch, sheet close, or unmount.
import { useMutation, useQuery, type InfiniteData, type QueryKey } from '@tanstack/react-query';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import {
  HR_CANDIDATE_TRANSITION_STAGES,
  type HrCandidateHireResult,
  type HrCandidateStage,
  type HrCandidateView,
  type HrDepartmentView,
  type HrOpeningView,
  type HrPreboardingInviteCreated,
  type HrRecruitingCandidateDetail360Preboarding,
  type HrRecruitingCandidateDetail360Result,
} from '@ludy/kernel-contract';
import { checkCandidateTransition } from '@ludy/l10n-vn';
import { Alert } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { cn } from '@ludy/ui/lib/utils';
import { EngageInvitePanel } from '../hr-recruiting-stage5d.tsx';
import {
  CandidateCvAndConsentSummary,
  InterviewScorecardsPanel,
  JobOffersPanel,
} from '../hr-recruiting-stage7f.tsx';
import {
  InterviewBookingLinksPanel,
  ReturningApplicantBadge,
  ReturningApplicantHistoryPanel,
} from '../hr-recruiting-stage9d.tsx';
import { CandidateEmailPanel } from '../hr-recruiting-stage12c.tsx';
import { HrRecordMinutesPanel } from '../hr-record-minutes-panel.tsx';
import { StepUpPrompt } from '../two-factor.tsx';
import { ErrorText, PeekSheet } from '../ui.tsx';
import { useFormat } from '../../i18n/provider.tsx';
import { client, errorMessage, isStepUpRequired, orpc, queryClient } from '../../lib/api.ts';
import { useHrCurrency } from '../../lib/hr-currency.ts';
import { getCurrentOrg } from '../../lib/http-fetch.ts';
import type { ListPeekNav } from '../../lib/list-peek-nav.ts';
import { toast } from '../../lib/toast.ts';
import { applyOptimisticQueueRow, useMountedRef } from './hr-optimistic-queue.ts';

export const CANDIDATE_PEEK_TABS = ['all', 'overview', 'interviews', 'offer', 'hire'] as const;
export type CandidatePeekTab = (typeof CANDIDATE_PEEK_TABS)[number];

export function isSelfOnboardingInviteActive(
  invite: Pick<HrRecruitingCandidateDetail360Preboarding, 'status' | 'expiresAt'> | null | undefined,
  nowMs: number = Date.now(),
): boolean {
  if (!invite) return false;
  if (invite.status === 'submitted' || invite.status === 'approved') return true;
  if (invite.status === 'pending') {
    const expiresMs = Date.parse(invite.expiresAt);
    return Number.isFinite(expiresMs) && expiresMs > nowMs;
  }
  return false;
}

const ONCE = { staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false } as const;
const SENSITIVE_QUERY_OPTS = {
  gcTime: 0,
  refetchOnWindowFocus: false,
  refetchOnReconnect: false,
} as const;

const refreshHrQueries = () => queryClient.invalidateQueries({ queryKey: orpc.hr.key() });

type CandidateListSnapshot = ReadonlyArray<readonly [QueryKey, InfiniteData<HrCandidateView[]> | undefined]>;

export interface CandidateOptimisticContext {
  startedOrg: string | null;
  listSnapshots: CandidateListSnapshot;
  detailKey: QueryKey;
  detailSnapshot: HrCandidateView | undefined;
  seededDetail: boolean;
}

export function extractStageFilterFromQueryKey(key: QueryKey): string {
  const rawLast = key.at(-1) as { stage?: string; input?: { stage?: string } } | undefined;
  const keyInput = rawLast?.input && typeof rawLast.input === 'object' ? rawLast.input : rawLast;
  return typeof keyInput?.stage === 'string' ? keyInput.stage : '';
}

export async function prepareCandidateOptimisticUpdate(args: {
  candidate: HrCandidateView;
  nextStage?: HrCandidateStage;
  updateRow: (row: HrCandidateView) => HrCandidateView;
}): Promise<CandidateOptimisticContext> {
  const startedOrg = getCurrentOrg();
  const detailKey = orpc.hr.recruiting.candidates.get.queryOptions({
    input: { candidateId: args.candidate.id },
  }).queryKey;
  const qc = queryClient as {
    cancelQueries?: (opts: { queryKey: QueryKey }) => Promise<void>;
    getQueriesData?: <T>(opts: { queryKey: QueryKey }) => Array<readonly [QueryKey, T | undefined]>;
    getQueryData?: <T>(key: QueryKey) => T | undefined;
    setQueryData?: <T>(key: QueryKey, updater: T) => void;
  };

  if (typeof qc.cancelQueries === 'function') {
    await qc.cancelQueries({ queryKey: orpc.hr.recruiting.candidates.key() });
  }
  if (getCurrentOrg() !== startedOrg) {
    return {
      startedOrg,
      listSnapshots: [],
      detailKey,
      detailSnapshot: undefined,
      seededDetail: false,
    };
  }

  const listSnapshots =
    typeof qc.getQueriesData === 'function'
      ? qc.getQueriesData<InfiniteData<HrCandidateView[]>>({
          queryKey: orpc.hr.recruiting.candidates.list.key(),
        })
      : [];
  const detailSnapshot = qc.getQueryData?.<HrCandidateView>(detailKey);
  let removedFromAnyList = false;

  if (typeof qc.setQueryData === 'function') {
    for (const [key, data] of listSnapshots) {
      if (!data?.pages) continue;
      const stageFilter = extractStageFilterFromQueryKey(key);
      if (args.nextStage && stageFilter !== '' && stageFilter !== args.nextStage) {
        removedFromAnyList = true;
      }
      const nextPages = data.pages.map((page) =>
        args.nextStage
          ? applyOptimisticQueueRow(page, args.candidate.id, stageFilter, args.nextStage, args.updateRow)
          : page.map((row) => (row.id === args.candidate.id ? args.updateRow(row) : row)),
      );
      qc.setQueryData(key, { ...data, pages: nextPages });
    }
    if (detailSnapshot !== undefined) {
      qc.setQueryData(detailKey, args.updateRow(detailSnapshot));
    } else if (removedFromAnyList) {
      qc.setQueryData(detailKey, args.updateRow(args.candidate));
    }
  }

  return {
    startedOrg,
    listSnapshots,
    detailKey,
    detailSnapshot,
    seededDetail: detailSnapshot === undefined && removedFromAnyList,
  };
}

export function restoreCandidateOptimisticUpdate(
  context: CandidateOptimisticContext | undefined,
): boolean {
  const sameOrg = !context || context.startedOrg === getCurrentOrg();
  if (!sameOrg) return false;
  if (!context) return true;
  const qc = queryClient as {
    setQueryData?: <T>(key: QueryKey, updater: T) => void;
    removeQueries?: (opts: { queryKey: QueryKey; exact?: boolean }) => void;
  };
  if (typeof qc.setQueryData === 'function') {
    for (const [key, prev] of context.listSnapshots) {
      qc.setQueryData(key, prev);
    }
    if (context.detailSnapshot !== undefined) {
      qc.setQueryData(context.detailKey, context.detailSnapshot);
    } else if (context.seededDetail) {
      qc.removeQueries?.({ queryKey: context.detailKey, exact: true });
    }
  }
  return true;
}

interface ScopedSelfOnboardingLink {
  candidateId: string;
  employeeId: string;
  startedOrg: string | null;
  invite: HrPreboardingInviteCreated;
}

export interface HrCandidatePeekSheetProps {
  open: boolean;
  candidateId: string | null;
  candidate: HrCandidateView | null;
  isLoadingCandidate?: boolean;
  candidateError?: unknown;
  openings: readonly HrOpeningView[];
  departments: readonly HrDepartmentView[];
  owner: boolean;
  isGlobalOrg?: boolean | undefined;
  localToday?: string | undefined;
  peek?: Pick<
    ListPeekNav<unknown>,
    'peekId' | 'activeIndex' | 'total' | 'canPrevious' | 'canNext' | 'step'
  > | undefined;
  onClose: () => void;
  renderEditForm?: ((args: { candidate: HrCandidateView; onClose: () => void }) => ReactNode) | undefined;
  renderInterviewSchedule?: ((args: { candidate: HrCandidateView }) => ReactNode) | undefined;
  renderRecruitingBrief?: ((args: { candidateId: string; candidateVersion: string }) => ReactNode) | undefined;
  renderCandidateScreen?: ((args: { candidateId: string; candidateVersion: string }) => ReactNode) | undefined;
  renderHirePanel?: ((args: {
    candidate: HrCandidateView;
    opening: HrOpeningView | null;
    departments: readonly HrDepartmentView[];
    isGlobalOrg: boolean;
    localToday?: string | undefined;
    onHired: (result: HrCandidateHireResult) => void;
  }) => ReactNode) | undefined;
}

function CandidatePeekSkeleton({ loadingLabel }: { loadingLabel: string }) {
  return (
    <div className="space-y-4" aria-busy="true" data-testid="hr-candidate-detail-skeleton">
      <span className="sr-only">{loadingLabel}</span>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="space-y-1.5">
          <Skeleton className="h-5 w-48" />
          <Skeleton className="h-3.5 w-36" />
        </div>
        <div className="flex gap-2">
          <Skeleton className="h-8 w-16 rounded-md" />
          <Skeleton className="h-8 w-16 rounded-md" />
        </div>
      </div>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {Array.from({ length: 9 }, (_, idx) => (
          <div key={idx} className="space-y-1.5">
            <Skeleton className="h-3 w-24" />
            <Skeleton className="h-4 w-40 max-w-full" />
          </div>
        ))}
      </div>
    </div>
  );
}

export function HrCandidatePeekSheet({
  open,
  candidateId,
  candidate,
  isLoadingCandidate = false,
  candidateError,
  openings,
  departments,
  owner,
  isGlobalOrg = false,
  localToday,
  peek,
  onClose,
  renderEditForm,
  renderInterviewSchedule,
  renderRecruitingBrief,
  renderCandidateScreen,
  renderHirePanel,
}: HrCandidatePeekSheetProps) {
  const t = useTranslations('hrRecruiting');
  const tp = useTranslations('hrRecruiting.peekSheet');
  const tCommon = useTranslations('common');
  const f = useFormat();
  const orgCurrency = useHrCurrency();
  const mountedRef = useMountedRef();
  const currentOrg = getCurrentOrg();

  const [activeTab, setActiveTab] = useState<CandidatePeekTab>('all');
  const [editing, setEditing] = useState(false);
  const [confirmErase, setConfirmErase] = useState(false);
  const [latestBookingPath, setLatestBookingPath] = useState<{
    candidateId: string;
    startedOrg: string | null;
    path: string;
  } | null>(null);
  const [hiredResult, setHiredResult] = useState<{
    candidateId: string;
    startedOrg: string | null;
    result: HrCandidateHireResult;
  } | null>(null);
  const [selfOnboardingLink, setSelfOnboardingLink] = useState<ScopedSelfOnboardingLink | null>(null);
  const [copiedSelfOnboarding, setCopiedSelfOnboarding] = useState(false);
  const [optimisticPatch, setOptimisticPatch] = useState<{
    candidateId: string;
    fromStage?: HrCandidateStage;
    patch: Partial<HrCandidateView>;
  } | null>(null);

  const activeCandidateIdRef = useRef<string | null>(candidateId);
  activeCandidateIdRef.current = candidateId;
  const openRef = useRef<boolean>(open);
  openRef.current = open;

  // Wipe ephemeral UI state & plaintext self-onboarding token on candidate switch, sheet close, or org change.
  const scopeKey = `${open ? '1' : '0'}:${candidateId ?? ''}:${currentOrg ?? ''}`;
  const [lastScopeKey, setLastScopeKey] = useState(scopeKey);
  if (lastScopeKey !== scopeKey) {
    setLastScopeKey(scopeKey);
    setActiveTab('all');
    setEditing(false);
    setConfirmErase(false);
    setLatestBookingPath(null);
    setHiredResult(null);
    setSelfOnboardingLink(null);
    setCopiedSelfOnboarding(false);
    setOptimisticPatch(null);
  }

  // Wipe plaintext token on unmount as well.
  useEffect(() => {
    return () => {
      setSelfOnboardingLink(null);
      setHiredResult(null);
      setCopiedSelfOnboarding(false);
    };
  }, []);

  const detail360Query = useQuery({
    ...orpc.hr.recruiting.candidates.detail360.queryOptions({
      input: { candidateId: candidateId ?? '' },
    }),
    enabled: open && Boolean(candidateId),
    ...SENSITIVE_QUERY_OPTS,
  });

  const detail360: HrRecruitingCandidateDetail360Result | null = detail360Query.data ?? null;
  const baseCandidate: HrCandidateView | null = detail360?.candidate ?? candidate;
  const activeCandidate: HrCandidateView | null =
    baseCandidate && optimisticPatch && optimisticPatch.candidateId === baseCandidate.id
      ? { ...baseCandidate, ...optimisticPatch.patch }
      : baseCandidate;

  const effectiveIsGlobal = detail360?.orgContext?.isGlobalPack ?? isGlobalOrg;
  const effectiveLocalToday = detail360?.orgContext?.localToday ?? localToday;
  const opening =
    detail360?.opening ??
    (activeCandidate ? openings.find((o) => o.id === activeCandidate.openingId) ?? null : null);

  const interviewersQuery = useQuery({
    ...orpc.hr.recruiting.interviewers.list.queryOptions(),
    enabled: open && Boolean(activeCandidate),
    ...ONCE,
  });

  const move = useMutation({
    mutationFn: (vars: {
      candidate: HrCandidateView;
      toStage: (typeof HR_CANDIDATE_TRANSITION_STAGES)[number];
    }) =>
      client.hr.recruiting.candidates.moveStage({
        candidateId: vars.candidate.id,
        toStage: vars.toStage,
        ...(vars.candidate.stage === 'rejected' ? { allowReopen: true } : {}),
      }),
    onMutate: async (vars) => {
      const fromStage = vars.candidate.stage;
      const ctx = await prepareCandidateOptimisticUpdate({
        candidate: vars.candidate,
        nextStage: vars.toStage,
        updateRow: (row) => ({ ...row, stage: vars.toStage }),
      });
      if (mountedRef.current && (!ctx || ctx.startedOrg === getCurrentOrg())) {
        setOptimisticPatch({ candidateId: vars.candidate.id, fromStage, patch: { stage: vars.toStage } });
      }
      return ctx;
    },
    onError: (err, vars, context) => {
      const sameOrg = restoreCandidateOptimisticUpdate(context);
      if (!sameOrg) return;
      if (mountedRef.current) {
        setOptimisticPatch((p) => (p?.candidateId === vars.candidate.id ? null : p));
      }
      toast(t('toast.rollbackFailed', { message: errorMessage(err) }), 'error');
    },
    onSuccess: (_res, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(t('toast.candidateStageMoved'), 'success');
    },
    onSettled: async (_res, _err, vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      await refreshHrQueries();
      if (mountedRef.current && (!context || context.startedOrg === getCurrentOrg())) {
        setOptimisticPatch((p) => (p?.candidateId === vars.candidate.id ? null : p));
      }
    },
  });

  const erase = useMutation({
    mutationFn: (vars: { candidate: HrCandidateView }) =>
      client.hr.recruiting.candidates.erase({ candidateId: vars.candidate.id }),
    onMutate: async (vars) => {
      const nowIso = new Date().toISOString();
      const ctx = await prepareCandidateOptimisticUpdate({
        candidate: vars.candidate,
        updateRow: (row) => ({ ...row, erasedAt: nowIso }),
      });
      if (mountedRef.current && (!ctx || ctx.startedOrg === getCurrentOrg())) {
        setOptimisticPatch({ candidateId: vars.candidate.id, patch: { erasedAt: nowIso } });
      }
      return ctx;
    },
    onError: (err, vars, context) => {
      const sameOrg = restoreCandidateOptimisticUpdate(context);
      if (!sameOrg) return;
      if (mountedRef.current) {
        setOptimisticPatch((p) => (p?.candidateId === vars.candidate.id ? null : p));
      }
      if (!isStepUpRequired(err)) {
        toast(t('toast.rollbackFailed', { message: errorMessage(err) }), 'error');
      }
    },
    onSuccess: (_res, vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      if (mountedRef.current && activeCandidateIdRef.current === vars.candidate.id) {
        setConfirmErase(false);
      }
      toast(t('toast.candidateErased'), 'success');
    },
    onSettled: async (_res, _err, vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      await refreshHrQueries();
      if (mountedRef.current && (!context || context.startedOrg === getCurrentOrg())) {
        setOptimisticPatch((p) => (p?.candidateId === vars.candidate.id ? null : p));
      }
    },
  });

  const createSelfOnboarding = useMutation({
    gcTime: 0,
    mutationFn: (vars: { candidateId: string; employeeId: string; startedOrg: string | null }) =>
      client.hr.preboarding.create({
        employeeId: vars.employeeId,
        inviteKind: 'employee_self_onboarding',
      }),
    onSuccess: async (created, vars) => {
      if (vars.startedOrg !== getCurrentOrg()) return;
      if (mountedRef.current && openRef.current && activeCandidateIdRef.current === vars.candidateId) {
        setSelfOnboardingLink({
          candidateId: vars.candidateId,
          employeeId: vars.employeeId,
          startedOrg: vars.startedOrg,
          invite: created,
        });
        setCopiedSelfOnboarding(false);
        toast(t('toast.selfOnboardingLinkCreated'), 'success');
      }
      await refreshHrQueries();
    },
    onError: (err, vars) => {
      if (!mountedRef.current) return;
      if (vars.startedOrg !== getCurrentOrg()) return;
      toast(t('toast.actionFailed', { message: errorMessage(err) }), 'error');
    },
  });

  // Reset mutation errors/results whenever candidate, open state, or org changes so prior candidate errors/step-up prompts never leak onto the next candidate.
  const prevMutationScopeRef = useRef(scopeKey);
  const resetMutationsRef = useRef({
    move: move.reset,
    erase: erase.reset,
    selfOnboarding: createSelfOnboarding.reset,
  });
  resetMutationsRef.current = {
    move: move.reset,
    erase: erase.reset,
    selfOnboarding: createSelfOnboarding.reset,
  };
  useEffect(() => {
    if (prevMutationScopeRef.current === scopeKey) return;
    prevMutationScopeRef.current = scopeKey;
    resetMutationsRef.current.move();
    resetMutationsRef.current.erase();
    resetMutationsRef.current.selfOnboarding();
  }, [scopeKey]);

  const handleClose = () => {
    openRef.current = false;
    setSelfOnboardingLink(null);
    setHiredResult(null);
    setCopiedSelfOnboarding(false);
    onClose();
  };

  const scopedHiredResult =
    hiredResult &&
    candidateId &&
    hiredResult.candidateId === candidateId &&
    hiredResult.startedOrg === currentOrg
      ? hiredResult.result
      : null;

  const scopedLatestBookingPath =
    latestBookingPath &&
    candidateId &&
    latestBookingPath.candidateId === candidateId &&
    latestBookingPath.startedOrg === currentOrg
      ? latestBookingPath.path
      : null;

  const scopedSelfOnboardingLink =
    selfOnboardingLink &&
    open &&
    candidateId &&
    selfOnboardingLink.candidateId === candidateId &&
    selfOnboardingLink.startedOrg === currentOrg
      ? selfOnboardingLink.invite
      : null;

  const movePendingForActive = Boolean(
    activeCandidate && move.isPending && move.variables?.candidate.id === activeCandidate.id,
  );
  const moveErrorForActive =
    activeCandidate && move.variables?.candidate.id === activeCandidate.id ? move.error : null;
  const erasePendingForActive = Boolean(
    activeCandidate && erase.isPending && erase.variables?.candidate.id === activeCandidate.id,
  );
  const eraseErrorForActive =
    activeCandidate && erase.variables?.candidate.id === activeCandidate.id ? erase.error : null;
  const selfOnboardingPendingForActive = Boolean(
    activeCandidate &&
      createSelfOnboarding.isPending &&
      createSelfOnboarding.variables?.candidateId === activeCandidate.id,
  );
  const selfOnboardingErrorForActive =
    activeCandidate && createSelfOnboarding.variables?.candidateId === activeCandidate.id
      ? createSelfOnboarding.error
      : null;

  const showNotErased = activeCandidate ? activeCandidate.erasedAt === null || erasePendingForActive : false;
  const showErasedBanner = activeCandidate ? activeCandidate.erasedAt !== null && !erasePendingForActive : false;
  const transitionBaseStage =
    activeCandidate && movePendingForActive && optimisticPatch?.candidateId === activeCandidate.id && optimisticPatch.fromStage
      ? optimisticPatch.fromStage
      : (activeCandidate?.stage ?? 'applied');
  const canErase =
    Boolean(activeCandidate) &&
    owner &&
    showNotErased &&
    !movePendingForActive &&
    (activeCandidate?.stage === 'hired' || activeCandidate?.stage === 'rejected');

  const hiredEmployeeId = scopedHiredResult?.employeeId ?? activeCandidate?.hiredEmployeeId ?? null;
  const hasSyncedPreboarding = Boolean(
    scopedHiredResult?.syncedPreboardingInviteId ||
      (hiredEmployeeId &&
        detail360?.preboarding &&
        detail360.preboarding.linkedEmployeeId === hiredEmployeeId &&
        (detail360.preboarding.status === 'submitted' || detail360.preboarding.status === 'approved')),
  );
  const existingSelfOnboardingInvite = detail360?.selfOnboardingInvite ?? null;
  const activeSelfOnboardingInvite = isSelfOnboardingInviteActive(existingSelfOnboardingInvite)
    ? existingSelfOnboardingInvite
    : null;
  const showSelfOnboardingOffer =
    Boolean(hiredEmployeeId) &&
    (activeCandidate?.stage === 'hired' || scopedHiredResult !== null);
  const detail360ReadyForSelfOnboarding =
    detail360 !== null && detail360.candidate.id === activeCandidate?.id;
  const canCreateSelfOnboardingLink =
    showSelfOnboardingOffer &&
    detail360ReadyForSelfOnboarding &&
    !hasSyncedPreboarding &&
    !activeSelfOnboardingInvite;

  const fullSelfOnboardingUrl = scopedSelfOnboardingLink
    ? `${typeof window !== 'undefined' ? (window.location?.origin ?? '') : ''}${scopedSelfOnboardingLink.path}`
    : null;

  const handleCopySelfOnboarding = async () => {
    if (!fullSelfOnboardingUrl) return;
    if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
      setCopiedSelfOnboarding(false);
      return;
    }
    try {
      await navigator.clipboard.writeText(fullSelfOnboardingUrl);
      setCopiedSelfOnboarding(true);
      toast(tp('selfOnboarding.copiedBtn'), 'success');
    } catch {
      setCopiedSelfOnboarding(false);
    }
  };

  const showOverview = activeTab === 'all' || activeTab === 'overview';
  const showInterviews = activeTab === 'all' || activeTab === 'interviews';
  const showOffer = activeTab === 'all' || activeTab === 'offer';
  const showHire = activeTab === 'all' || activeTab === 'hire';

  const positionLabel =
    peek && peek.total > 0 && peek.activeIndex >= 0
      ? tp('positionLabel', { current: f.number(peek.activeIndex + 1), total: f.number(peek.total) })
      : undefined;

  const sheetBadges = activeCandidate ? (
    <>
      <Badge variant="outline">{t(`stages.${activeCandidate.stage}`)}</Badge>
      {detail360 && (
        <Badge
          variant={detail360.slaBreached ? 'destructive' : 'secondary'}
          className="tabular-nums"
          data-testid="hr-candidate-peek-dwell"
        >
          {detail360.slaBreached
            ? tp('slaBreachedBadge')
            : tp('dwellBadge', { days: f.number(detail360.dwellDays) })}
        </Badge>
      )}
      <ReturningApplicantBadge count={activeCandidate.returningCount} />
    </>
  ) : undefined;

  const sheetTitle = activeCandidate ? activeCandidate.displayName : t('loading');
  const sheetDescription = activeCandidate
    ? `${activeCandidate.openingTitle ?? t('fields.noOpening')}${activeCandidate.departmentName ? ` (${activeCandidate.departmentName})` : ''}`
    : undefined;

  return (
    <PeekSheet
      open={open}
      onClose={handleClose}
      peekId={peek?.peekId ?? candidateId ?? 'candidate-peek'}
      size="wide"
      title={sheetTitle}
      description={sheetDescription}
      badges={sheetBadges}
      closeLabel={t('close')}
      positionLabel={positionLabel}
      canPrevious={peek?.canPrevious ?? false}
      canNext={peek?.canNext ?? false}
      previousLabel={tp('previousCandidate')}
      nextLabel={tp('nextCandidate')}
      onPrevious={peek ? () => peek.step(-1) : undefined}
      onNext={peek ? () => peek.step(1) : undefined}
      data-testid="hr-candidate-detail"
    >
      {!activeCandidate && (isLoadingCandidate || detail360Query.isPending) ? (
        <CandidatePeekSkeleton loadingLabel={t('loading')} />
      ) : !activeCandidate && (candidateError || detail360Query.error) ? (
        <div role="alert" data-testid="hr-recruiting-deeplink-error">
          <ErrorText>{errorMessage(candidateError ?? detail360Query.error)}</ErrorText>
        </div>
      ) : !activeCandidate ? null : (
        <div key={activeCandidate.id} className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div
              role="tablist"
              aria-label={tp('tabsAria')}
              className="flex flex-wrap items-center gap-1.5"
              data-testid="hr-candidate-peek-tabs"
            >
              {CANDIDATE_PEEK_TABS.map((tab) => {
                const selected = activeTab === tab;
                return (
                  <Button
                    key={tab}
                    type="button"
                    role="tab"
                    size="sm"
                    variant={selected ? 'default' : 'outline'}
                    aria-selected={selected}
                    className="min-h-11"
                    onClick={() => setActiveTab(tab)}
                    data-testid={`hr-candidate-peek-tab-${tab}`}
                  >
                    {tp(`tabs.${tab}`)}
                  </Button>
                );
              })}
            </div>

            {activeCandidate.stage !== 'hired' && showNotErased && renderEditForm && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="min-h-11"
                aria-expanded={editing}
                onClick={() => setEditing((v) => !v)}
                data-testid="hr-candidate-peek-edit-btn"
              >
                {t('edit')}
              </Button>
            )}
          </div>

          {editing && showNotErased && renderEditForm && (
            <div>{renderEditForm({ candidate: activeCandidate, onClose: () => setEditing(false) })}</div>
          )}

          <div
            className={cn('space-y-4', !showOverview && 'hidden')}
            hidden={!showOverview}
            aria-hidden={!showOverview || undefined}
            data-testid="hr-candidate-peek-section-overview"
          >
              <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-2 lg:grid-cols-3">
                <div>
                  <dt className="text-xs text-muted-foreground">{t('fields.email')}</dt>
                  <dd>{activeCandidate.email ?? '-'}</dd>
                </div>
                <div>
                  <dt className="text-xs text-muted-foreground">{t('fields.phone')}</dt>
                  <dd>{activeCandidate.phone ?? '-'}</dd>
                </div>
                <div>
                  <dt className="text-xs text-muted-foreground">{t('fields.yearsExperience')}</dt>
                  <dd>{activeCandidate.yearsExperience !== null ? String(activeCandidate.yearsExperience) : '-'}</dd>
                </div>
                <div>
                  <dt className="text-xs text-muted-foreground">{t('fields.expectedWage', { currency: orgCurrency })}</dt>
                  <dd className="tabular-nums">{activeCandidate.expectedWage ? f.money(activeCandidate.expectedWage) : '-'}</dd>
                </div>
                <div>
                  <dt className="text-xs text-muted-foreground">{t('fields.agreedWage', { currency: orgCurrency })}</dt>
                  <dd className="tabular-nums">{activeCandidate.agreedWage ? f.money(activeCandidate.agreedWage) : '-'}</dd>
                </div>
                <div>
                  <dt className="text-xs text-muted-foreground">{t('sourceLabel')}</dt>
                  <dd>{t(`sources.${activeCandidate.source}`)}</dd>
                </div>
                <div>
                  <dt className="text-xs text-muted-foreground">{t('channelLabel')}</dt>
                  <dd>{activeCandidate.sourceChannel ? t(`channels.${activeCandidate.sourceChannel}`) : '-'}</dd>
                </div>
                <div>
                  <dt className="text-xs text-muted-foreground">{t('fields.plannedStartOn')}</dt>
                  <dd>{activeCandidate.plannedStartOn ? f.date(activeCandidate.plannedStartOn) : '-'}</dd>
                </div>
                {activeCandidate.hiredAt && (
                  <div>
                    <dt className="text-xs text-muted-foreground">{t('stages.hired')}</dt>
                    <dd>{f.dateTime(activeCandidate.hiredAt)}</dd>
                  </div>
                )}
                <div className="sm:col-span-2 lg:col-span-3">
                  <dt className="text-xs text-muted-foreground">{t('fields.matchedSkills')}</dt>
                  <dd>{activeCandidate.matchedSkills.length > 0 ? activeCandidate.matchedSkills.join(', ') : '-'}</dd>
                </div>
                {activeCandidate.notes && (
                  <div className="sm:col-span-2 lg:col-span-3">
                    <dt className="text-xs text-muted-foreground">{t('fields.notes')}</dt>
                    <dd className="whitespace-pre-wrap text-muted-foreground">{activeCandidate.notes}</dd>
                  </div>
                )}
              </dl>

              {showNotErased && (
                <CandidateCvAndConsentSummary candidate={activeCandidate} isGlobalOrg={effectiveIsGlobal} />
              )}
              {showNotErased && <ReturningApplicantHistoryPanel candidate={activeCandidate} />}

              {detail360 && (
                <section
                  className="space-y-2 rounded-md border border-border bg-muted/25 p-3"
                  data-testid="hr-candidate-stage-history"
                >
                  <h3 className="text-xs font-semibold text-foreground">{tp('stageHistoryTitle')}</h3>
                  {detail360.stageHistory.length === 0 ? (
                    <p className="text-xs text-muted-foreground">{tp('stageHistoryEmpty')}</p>
                  ) : (
                    <ol className="space-y-1.5 text-xs">
                      {detail360.stageHistory.map((item) => (
                        <li
                          key={item.id}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-sm bg-card px-2.5 py-1.5"
                        >
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-medium text-foreground">
                              {item.fromStage
                                ? tp('stageHistoryMove', {
                                    from: t(`stages.${item.fromStage}`),
                                    to: t(`stages.${item.toStage}`),
                                  })
                                : tp('stageHistoryInitial', { to: t(`stages.${item.toStage}`) })}
                            </span>
                            {item.actorName && (
                              <span className="text-muted-foreground">
                                {tp('stageHistoryBy', { actor: item.actorName })}
                              </span>
                            )}
                          </div>
                          <div className="flex items-center gap-2 text-muted-foreground tabular-nums">
                            <Badge variant="outline" className="tabular-nums">
                              {tp('stageHistoryDwell', { days: f.number(item.dwellDays) })}
                            </Badge>
                            <span>{f.dateTime(item.occurredAt)}</span>
                          </div>
                        </li>
                      ))}
                    </ol>
                  )}
                </section>
              )}

              {showNotErased && activeCandidate.stage !== 'hired' && (
                <section className="border-t pt-4">
                  <p className="mb-2 text-xs font-medium text-foreground">{t('pipeline.moveTo')}</p>
                  <div className="flex flex-wrap gap-2">
                    {HR_CANDIDATE_TRANSITION_STAGES.filter((s) => s !== transitionBaseStage).map((targetStage) => {
                      const check = checkCandidateTransition({
                        from: transitionBaseStage,
                        to: targetStage,
                        hasScheduledInterview: activeCandidate.interviewEventId !== null,
                        agreedWage: activeCandidate.agreedWage,
                        startDate: activeCandidate.plannedStartOn,
                        allowReopen: transitionBaseStage === 'rejected',
                      });
                      return (
                        <Button
                          key={targetStage}
                          size="sm"
                          variant={targetStage === 'rejected' ? 'outline' : 'secondary'}
                          className="min-h-11"
                          disabled={!check.allowed || movePendingForActive || erasePendingForActive}
                          loading={movePendingForActive && move.variables?.toStage === targetStage}
                          onClick={() => move.mutate({ candidate: activeCandidate, toStage: targetStage })}
                          data-testid={`hr-stage-${targetStage}`}
                        >
                          {t(`stages.${targetStage}`)}
                        </Button>
                      );
                    })}
                  </div>
                  {moveErrorForActive && <ErrorText>{errorMessage(moveErrorForActive)}</ErrorText>}
                </section>
              )}

              {showNotErased && renderRecruitingBrief && (
                <div>
                  {renderRecruitingBrief({
                    candidateId: activeCandidate.id,
                    candidateVersion: `${activeCandidate.updatedAt}:${activeCandidate.openingId ?? ''}:${activeCandidate.interviewEventId ?? ''}:${opening?.updatedAt ?? ''}:${activeCandidate.openingTitle ?? ''}:${activeCandidate.departmentName ?? ''}`,
                  })}
                </div>
              )}

              {showNotErased && renderCandidateScreen && (
                <div>
                  {renderCandidateScreen({
                    candidateId: activeCandidate.id,
                    candidateVersion: `${activeCandidate.updatedAt}:${activeCandidate.openingId ?? ''}:${opening?.updatedAt ?? ''}:${activeCandidate.matchedSkills.join(',')}:${activeCandidate.yearsExperience ?? ''}:${activeCandidate.expectedWage ?? ''}`,
                  })}
                </div>
              )}

              {showErasedBanner && activeCandidate.erasedAt !== null && (
                <Alert className="mt-4">{t('erase.done', { at: f.dateTime(activeCandidate.erasedAt) })}</Alert>
              )}

              {canErase && (
                <section className="mt-4 border-t pt-4" data-testid="hr-candidate-erase-panel">
                  {!confirmErase ? (
                    <Button
                      size="sm"
                      variant="destructive"
                      className="min-h-11"
                      aria-expanded={confirmErase}
                      onClick={() => setConfirmErase(true)}
                      data-testid="hr-candidate-erase-ask"
                    >
                      {t('erase.action')}
                    </Button>
                  ) : (
                    <div className="space-y-2 rounded-md bg-destructive/10 p-3">
                      <p className="text-sm text-foreground">{t('erase.confirmText')}</p>
                      <div className="flex gap-2">
                        <Button
                          size="sm"
                          variant="destructive"
                          className="min-h-11"
                          loading={erasePendingForActive}
                          disabled={erasePendingForActive || movePendingForActive}
                          onClick={() => erase.mutate({ candidate: activeCandidate })}
                          data-testid="hr-candidate-erase-confirm"
                        >
                          {t('erase.confirmButton')}
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          className="min-h-11"
                          disabled={erasePendingForActive}
                          onClick={() => setConfirmErase(false)}
                        >
                          {t('cancel')}
                        </Button>
                      </div>
                      {eraseErrorForActive &&
                        (isStepUpRequired(eraseErrorForActive) ? (
                          <StepUpPrompt
                            action={t('erase.confirmButton')}
                            onVerified={() => erase.mutate({ candidate: activeCandidate })}
                            onCancel={() => erase.reset()}
                          />
                        ) : (
                          <ErrorText>{errorMessage(eraseErrorForActive)}</ErrorText>
                        ))}
                    </div>
                  )}
                </section>
              )}
          </div>

          {showNotErased && (
            <div
              className={cn('space-y-4', !showInterviews && 'hidden')}
              hidden={!showInterviews}
              aria-hidden={!showInterviews || undefined}
              data-testid="hr-candidate-peek-section-interviews"
            >
              {renderInterviewSchedule?.({ candidate: activeCandidate })}
              <InterviewBookingLinksPanel
                candidate={activeCandidate}
                interviewers={interviewersQuery.data ?? []}
                onCreatedPath={(path) => {
                  if (
                    mountedRef.current &&
                    activeCandidateIdRef.current === activeCandidate.id &&
                    getCurrentOrg() === currentOrg
                  ) {
                    setLatestBookingPath({
                      candidateId: activeCandidate.id,
                      startedOrg: currentOrg,
                      path,
                    });
                  }
                }}
              />
              <InterviewScorecardsPanel
                candidate={activeCandidate}
                interviewers={interviewersQuery.data ?? []}
              />
              <HrRecordMinutesPanel candidateId={activeCandidate.id} />
            </div>
          )}

          {showNotErased && (
            <div
              className={cn('space-y-4', !showOffer && 'hidden')}
              hidden={!showOffer}
              aria-hidden={!showOffer || undefined}
              data-testid="hr-candidate-peek-section-offer"
            >
              <JobOffersPanel
                candidate={activeCandidate}
                opening={opening}
                localToday={effectiveLocalToday}
                isGlobalOrg={effectiveIsGlobal}
              />
              <CandidateEmailPanel
                key={`email:${activeCandidate.id}`}
                candidate={activeCandidate}
                opening={opening}
                latestBookingPath={scopedLatestBookingPath}
              />
              {activeCandidate.stage !== 'hired' && activeCandidate.stage !== 'rejected' && (
                <EngageInvitePanel candidate={activeCandidate} isGlobalOrg={effectiveIsGlobal} />
              )}
            </div>
          )}

          {showNotErased && (
            <div
              className={cn('space-y-4', !showHire && 'hidden')}
              hidden={!showHire}
              aria-hidden={!showHire || undefined}
              data-testid="hr-candidate-peek-section-hire"
            >
              {renderHirePanel?.({
                candidate: activeCandidate,
                opening,
                departments,
                isGlobalOrg: effectiveIsGlobal,
                localToday: effectiveLocalToday,
                onHired: (result) => {
                  setHiredResult({
                    candidateId: activeCandidate.id,
                    startedOrg: getCurrentOrg(),
                    result,
                  });
                },
              })}

              {showSelfOnboardingOffer && hiredEmployeeId && (
                <section
                  className={cn(
                    'space-y-2.5 rounded-md border border-border bg-muted/30 p-3 text-xs',
                    canCreateSelfOnboardingLink && 'border-warning/60',
                  )}
                  data-testid="hr-candidate-self-onboarding-panel"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="font-semibold text-foreground">{tp('selfOnboarding.title')}</h3>
                    {hasSyncedPreboarding ? (
                      <Badge variant="success" data-testid="hr-candidate-self-onboarding-synced">
                        {tp('selfOnboarding.syncedBadge')}
                      </Badge>
                    ) : activeSelfOnboardingInvite ? (
                      <Badge variant="brand" data-testid="hr-candidate-self-onboarding-active">
                        {tp('selfOnboarding.activeInviteBadge', {
                          status: t(`hireHandover.preboardingStatuses.${activeSelfOnboardingInvite.status}`),
                        })}
                      </Badge>
                    ) : null}
                  </div>

                  {hasSyncedPreboarding ? (
                    <p className="text-muted-foreground">{tp('selfOnboarding.syncedNotice')}</p>
                  ) : scopedSelfOnboardingLink && fullSelfOnboardingUrl ? (
                    <div
                      className="space-y-2 rounded-md border border-warning/60 bg-card p-3"
                      data-testid="hr-candidate-self-onboarding-link-box"
                    >
                      <p className="font-medium text-foreground">{tp('selfOnboarding.copyOnceTitle')}</p>
                      <p className="text-muted-foreground">{tp('selfOnboarding.copyOnceWarning')}</p>
                      <code
                        className="block break-all rounded-sm bg-muted px-2 py-1.5 font-mono text-xs text-foreground"
                        data-testid="hr-candidate-self-onboarding-link"
                      >
                        {fullSelfOnboardingUrl}
                      </code>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-muted-foreground tabular-nums">
                          {tp('selfOnboarding.expiresLabel', {
                            at: f.dateTime(scopedSelfOnboardingLink.expiresAt),
                          })}
                        </span>
                        <Button
                          type="button"
                          size="sm"
                          variant="secondary"
                          className="min-h-11"
                          onClick={() => void handleCopySelfOnboarding()}
                          data-testid="hr-candidate-self-onboarding-copy"
                        >
                          {copiedSelfOnboarding ? tp('selfOnboarding.copiedBtn') : tp('selfOnboarding.copyBtn')}
                        </Button>
                      </div>
                    </div>
                  ) : detail360Query.error && !detail360ReadyForSelfOnboarding ? (
                    <div className="space-y-2" data-testid="hr-candidate-self-onboarding-detail-error">
                      <ErrorText>{errorMessage(detail360Query.error)}</ErrorText>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="min-h-11"
                        onClick={() => void detail360Query.refetch()}
                      >
                        {tCommon('retry')}
                      </Button>
                    </div>
                  ) : canCreateSelfOnboardingLink ? (
                    <div className="space-y-2">
                      <p className="text-muted-foreground">{tp('selfOnboarding.missingNotice')}</p>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="min-h-11"
                        loading={selfOnboardingPendingForActive}
                        disabled={selfOnboardingPendingForActive}
                        onClick={() =>
                          createSelfOnboarding.mutate({
                            candidateId: activeCandidate.id,
                            employeeId: hiredEmployeeId,
                            startedOrg: getCurrentOrg(),
                          })
                        }
                        data-testid="hr-candidate-self-onboarding-create"
                      >
                        {tp('selfOnboarding.createBtn')}
                      </Button>
                      {selfOnboardingErrorForActive && (
                        <ErrorText>{errorMessage(selfOnboardingErrorForActive)}</ErrorText>
                      )}
                    </div>
                  ) : null}
                </section>
              )}
            </div>
          )}
        </div>
      )}
    </PeekSheet>
  );
}
