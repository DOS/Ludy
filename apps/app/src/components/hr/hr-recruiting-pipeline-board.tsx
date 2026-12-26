// SPDX-License-Identifier: AGPL-3.0-only
// Stage 46 S46-3 (#13065, docs/plan/payroll.md Section 48):
// Visual Recruiting Pipeline Board (6-column Kanban + Table switcher), compact Ly 4 deterministic
// checks strip + click-only metered pipeline brief (#1210 Vy-only compliant), URL deep-link sync,
// and 1-click stage transitions via hr.recruiting.candidate.move_stage.
import { keepPreviousData, useMutation, useQuery } from '@tanstack/react-query';
import { startTransition, useEffect, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  HR_CANDIDATE_STAGES,
  HR_CANDIDATE_TRANSITION_STAGES,
  RECRUITING_PIPELINE_BOARD_MAX_CANDIDATES,
  RECRUITING_PIPELINE_FOCUS_MODES,
  RECRUITING_PIPELINE_STAGES,
  RECRUITING_STAGE_SLA_DAYS,
  type HrCandidateSource,
  type HrCandidateStage,
  type HrOpeningView,
  type HrRecruitingOrgContext,
  type HrRecruitingPipelineBoardResult,
  type HrRecruitingPipelineBriefResult,
  type HrRecruitingPipelineCard,
  type HrRecruitingPipelineCheck,
  type HrRecruitingPipelineCheckCode,
  type RecruitingPipelineFocusMode,
} from '@ludy/kernel-contract';
import { checkCandidateTransition } from '@ludy/l10n-vn';
import { Alert } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { cn } from '@ludy/ui/lib/utils';
import { ErrorText } from '../ui.tsx';
import { useDebounced } from '../../lib/use-debounced.ts';
import { useFormat } from '../../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { getCurrentOrg } from '../../lib/http-fetch.ts';
import { toast } from '../../lib/toast.ts';
import { useMountedRef } from './hr-optimistic-queue.ts';

export const RECRUITING_PIPELINE_VIEWS = ['board', 'table'] as const;
export type RecruitingPipelineView = (typeof RECRUITING_PIPELINE_VIEWS)[number];

const UUID_RE = /^[0-9a-f-]{36}$/i;
const SENSITIVE_QUERY_OPTS = {
  gcTime: 0,
  refetchOnWindowFocus: false,
  refetchOnReconnect: false,
} as const;

export interface RecruitingPipelineUrlState {
  view: RecruitingPipelineView;
  viewExplicit: boolean;
  focus: RecruitingPipelineFocusMode;
  stage: HrCandidateStage | '';
  candidateId: string | null;
}

function isCandidateStage(value: string | null): value is HrCandidateStage {
  return value !== null && (HR_CANDIDATE_STAGES as readonly string[]).includes(value);
}

function isFocusMode(value: string | null): value is RecruitingPipelineFocusMode {
  return value !== null && (RECRUITING_PIPELINE_FOCUS_MODES as readonly string[]).includes(value);
}

function isForbiddenQueryError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { status?: unknown; code?: unknown; data?: { code?: unknown } };
  return err.status === 403 || err.code === 'FORBIDDEN' || err.data?.code === 'FORBIDDEN';
}

export function resolveRecruitingPipelineUrlState(search: string): RecruitingPipelineUrlState {
  const qs = new URLSearchParams(search);
  const rawView = qs.get('view');
  const rawFocus = qs.get('focus');
  const rawStage = qs.get('stage');
  const rawCandidateId = qs.get('candidateId');

  const focus: RecruitingPipelineFocusMode = isFocusMode(rawFocus) ? rawFocus : 'all';
  const stage: HrCandidateStage | '' = isCandidateStage(rawStage) ? rawStage : '';
  const candidateId = rawCandidateId && UUID_RE.test(rawCandidateId) ? rawCandidateId : null;

  if (rawView === 'board' || rawView === 'table') {
    return { view: rawView, viewExplicit: true, focus, stage, candidateId };
  }
  if (focus !== 'all') {
    return { view: 'board', viewExplicit: false, focus, stage, candidateId };
  }
  return { view: 'table', viewExplicit: false, focus, stage, candidateId };
}

export function buildRecruitingPipelineSearchParams(
  currentSearch: string,
  patch: Partial<{
    view: RecruitingPipelineView;
    focus: RecruitingPipelineFocusMode;
    stage: HrCandidateStage | '';
    candidateId: string | null;
  }>,
): string {
  const qs = new URLSearchParams(currentSearch);
  if (patch.view !== undefined) {
    qs.set('view', patch.view);
  }
  if (patch.focus !== undefined) {
    if (patch.focus === 'all') qs.delete('focus');
    else qs.set('focus', patch.focus);
  }
  if (patch.stage !== undefined) {
    if (patch.stage === '') qs.delete('stage');
    else qs.set('stage', patch.stage);
  }
  if (patch.candidateId !== undefined) {
    if (patch.candidateId === null) qs.delete('candidateId');
    else qs.set('candidateId', patch.candidateId);
  }
  const encoded = qs.toString();
  return encoded ? `?${encoded}` : '';
}

export function nextForwardStage(
  stage: HrCandidateStage,
): (typeof HR_CANDIDATE_TRANSITION_STAGES)[number] | null {
  switch (stage) {
    case 'applied':
      return 'screening';
    case 'screening':
      return 'interview';
    case 'interview':
      return 'offer';
    case 'offer':
    case 'hired':
    case 'rejected':
      return null;
  }
}

function focusForCheckCode(code: HrRecruitingPipelineCheckCode): RecruitingPipelineFocusMode {
  switch (code) {
    case 'recruiting_stage_sla_bottleneck':
    case 'recruiting_scorecard_overdue':
      return 'bottleneck';
    case 'recruiting_offer_expiring_or_ready_to_hire':
      return 'offer_ready';
    case 'recruiting_hired_missing_onboarding':
      return 'missing_onboarding';
  }
}

function severityBadgeVariant(severity: HrRecruitingPipelineCheck['severity']): 'destructive' | 'warning' | 'secondary' {
  if (severity === 'block') return 'destructive';
  if (severity === 'warn') return 'warning';
  return 'secondary';
}

export interface HrRecruitingLyStripProps {
  isManager: boolean;
  openingId?: string | undefined;
  onFocusSelect?: ((focus: RecruitingPipelineFocusMode) => void) | undefined;
  onOrgContext?: ((ctx: HrRecruitingOrgContext) => void) | undefined;
}

export function HrRecruitingLyStrip({
  isManager,
  openingId,
  onFocusSelect,
  onOrgContext,
}: HrRecruitingLyStripProps) {
  const t = useTranslations('hrRecruiting.pipelineBoard.ly');
  const tCommon = useTranslations('hrRecruiting');
  const locale: 'vi' | 'en' = useLocale() === 'en' ? 'en' : 'vi';
  const mountedRef = useMountedRef();
  const [brief, setBrief] = useState<HrRecruitingPipelineBriefResult | null>(null);
  const requestSeqRef = useRef(0);
  const scopeKey = `${openingId ?? ''}:${locale}`;
  const scopeKeyRef = useRef(scopeKey);
  const [lastScopeKey, setLastScopeKey] = useState(scopeKey);

  if (lastScopeKey !== scopeKey) {
    setLastScopeKey(scopeKey);
    setBrief(null);
  }

  const aiStatusQuery = useQuery({
    ...orpc.hr.recruiting.pipeline.aiStatus.queryOptions({
      input: openingId ? { openingId } : {},
    }),
    enabled: isManager,
    ...SENSITIVE_QUERY_OPTS,
  });

  useEffect(() => {
    if (aiStatusQuery.data?.orgContext) {
      onOrgContext?.(aiStatusQuery.data.orgContext);
    }
  }, [aiStatusQuery.data?.orgContext, onOrgContext]);

  const briefMutation = useMutation({
    mutationFn: (vars: {
      seq: number;
      scope: string;
      startedOrg: string | null;
      openingId?: string | undefined;
      lang: 'vi' | 'en';
    }) =>
      client.hr.recruiting.pipeline.brief({
        ...(vars.openingId ? { openingId: vars.openingId } : {}),
        lang: vars.lang,
        withAi: true,
      }),
    onSuccess: (res, vars) => {
      if (!mountedRef.current) return;
      if (vars.startedOrg !== getCurrentOrg()) return;
      if (vars.seq !== requestSeqRef.current || vars.scope !== scopeKeyRef.current) return;
      setBrief(res);
    },
    onError: (err, vars) => {
      if (!mountedRef.current) return;
      if (vars.startedOrg !== getCurrentOrg()) return;
      if (vars.seq !== requestSeqRef.current || vars.scope !== scopeKeyRef.current) return;
      toast(tCommon('toast.actionFailed', { message: errorMessage(err) }), 'error');
    },
  });

  const resetBriefMutationRef = useRef(briefMutation.reset);
  resetBriefMutationRef.current = briefMutation.reset;
  useEffect(() => {
    if (scopeKeyRef.current === scopeKey) return;
    scopeKeyRef.current = scopeKey;
    requestSeqRef.current += 1;
    resetBriefMutationRef.current();
  }, [scopeKey]);

  if (!isManager) return null;
  if (aiStatusQuery.error && isForbiddenQueryError(aiStatusQuery.error)) return null;

  const statusData = aiStatusQuery.data ?? null;
  const checks = statusData?.checks ?? brief?.checks ?? [];
  const briefPendingForScope =
    briefMutation.isPending && briefMutation.variables?.scope === scopeKey;
  const briefErrorForScope =
    briefMutation.variables?.scope === scopeKey ? briefMutation.error : null;

  const handleRunBrief = () => {
    const seq = requestSeqRef.current + 1;
    requestSeqRef.current = seq;
    briefMutation.mutate({
      seq,
      scope: scopeKey,
      startedOrg: getCurrentOrg(),
      ...(openingId ? { openingId } : {}),
      lang: locale,
    });
  };

  return (
    <section
      className="min-w-0 space-y-3 rounded-lg border border-dashed border-proposal/60 bg-proposal/5 p-3"
      data-testid="hr-pipeline-ly-strip"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-medium text-foreground">{t('title')}</h3>
            <Badge variant="outline">{t('checksOnlyBadge')}</Badge>
            <Badge variant="proposal">{t('privacyBadge')}</Badge>
          </div>
          <p className="text-xs text-muted-foreground">{t('humanNotice')}</p>
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="min-h-11 shrink-0"
          loading={briefPendingForScope}
          disabled={briefPendingForScope}
          onClick={handleRunBrief}
          data-testid="hr-pipeline-ly-brief-btn"
        >
          {briefPendingForScope ? t('runningBrief') : t('runBriefBtn')}
        </Button>
      </div>

      {statusData?.aiStopped && (
        <p className="text-xs text-muted-foreground" data-testid="hr-pipeline-ly-ai-off-hint">
          {t('aiOffHint')}
        </p>
      )}
      {!statusData?.aiStopped && statusData?.aiBudgetSpent && (
        <p className="text-xs text-muted-foreground" data-testid="hr-pipeline-ly-budget-hint">
          {t('budgetHint')}
        </p>
      )}

      {aiStatusQuery.isPending ? (
        <div
          className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4"
          aria-busy="true"
          data-testid="hr-pipeline-ly-skeleton"
        >
          <span className="sr-only">{tCommon('loading')}</span>
          {Array.from({ length: 4 }, (_, idx) => (
            <div key={idx} className="space-y-1.5 rounded-md border border-border bg-card p-2.5">
              <Skeleton className="h-4 w-32" />
              <Skeleton className="h-3 w-full" />
            </div>
          ))}
        </div>
      ) : aiStatusQuery.error ? (
        <ErrorText>{errorMessage(aiStatusQuery.error)}</ErrorText>
      ) : checks.length > 0 ? (
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4" data-testid="hr-pipeline-ly-checks">
          {checks.map((chk) => {
            const targetFocus = focusForCheckCode(chk.code);
            const summary = locale === 'en' ? chk.summaryEn : chk.summaryVi;
            const clickable = Boolean(onFocusSelect) && chk.count > 0;
            const inner = (
              <>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-foreground">
                    {t(`checkLabels.${chk.code}`)}
                  </span>
                  <Badge variant={chk.count > 0 ? severityBadgeVariant(chk.severity) : 'secondary'} className="tabular-nums">
                    {chk.count}
                  </Badge>
                </div>
                <p className="mt-1 text-xs text-muted-foreground">{summary}</p>
              </>
            );
            return clickable ? (
              <button
                key={chk.code}
                type="button"
                onClick={() => onFocusSelect?.(targetFocus)}
                data-testid={`hr-pipeline-ly-check-${chk.code}`}
                className={cn(
                  'min-h-11 w-full rounded-md border border-border bg-card p-2.5 text-left transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  chk.count > 0 && chk.severity === 'block' && 'border-destructive/50',
                  chk.count > 0 && chk.severity === 'warn' && 'border-warning/50',
                )}
              >
                {inner}
              </button>
            ) : (
              <div
                key={chk.code}
                data-testid={`hr-pipeline-ly-check-${chk.code}`}
                className="rounded-md border border-border bg-card p-2.5"
              >
                {inner}
              </div>
            );
          })}
        </div>
      ) : null}

      {briefErrorForScope && <ErrorText>{errorMessage(briefErrorForScope)}</ErrorText>}

      {brief && (
        <div
          className="space-y-2 rounded-md border border-border bg-card p-3 text-xs"
          data-testid="hr-pipeline-ly-brief-result"
        >
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="proposal">{t('proposalBadge')}</Badge>
            <Badge variant="outline" data-testid="hr-pipeline-ly-brief-mode">
              {t(`aiModes.${brief.aiMode}`)}
            </Badge>
          </div>
          <p className="whitespace-pre-wrap text-foreground">{brief.narrative}</p>
          {brief.priorities.length > 0 && (
            <div>
              <p className="font-medium text-foreground">{t('prioritiesTitle')}</p>
              <ul className="mt-1 list-disc space-y-0.5 pl-4 text-muted-foreground">
                {brief.priorities.map((item, idx) => (
                  <li key={`p-${idx}`}>{item}</li>
                ))}
              </ul>
            </div>
          )}
          {brief.highlights.length > 0 && (
            <div>
              <p className="font-medium text-foreground">{t('highlightsTitle')}</p>
              <ul className="mt-1 list-disc space-y-0.5 pl-4 text-muted-foreground">
                {brief.highlights.map((item, idx) => (
                  <li key={`h-${idx}`}>{item}</li>
                ))}
              </ul>
            </div>
          )}
          {brief.nextActions.length > 0 && (
            <div>
              <p className="font-medium text-foreground">{t('nextActionsTitle')}</p>
              <ul className="mt-1 list-disc space-y-0.5 pl-4 text-muted-foreground">
                {brief.nextActions.map((item, idx) => (
                  <li key={`a-${idx}`}>{item}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

export interface HrRecruitingPipelineBoardProps {
  isManager: boolean;
  openings?: readonly HrOpeningView[] | undefined;
  openingId?: string | undefined;
  onSelectOpeningId?: ((openingId: string) => void) | undefined;
  hasActiveTableFilters?: boolean | undefined;
  onClearFilters?: (() => void) | undefined;
  source?: HrCandidateSource | '' | undefined;
  focus: RecruitingPipelineFocusMode;
  stageHighlight: HrCandidateStage | '';
  selectedCandidateId: string | null;
  onFocusChange: (focus: RecruitingPipelineFocusMode) => void;
  onClearStageHighlight: () => void;
  onSelectCandidate: (candidateId: string, trigger?: HTMLElement | null) => void;
  onBoardCardsChange?: ((cards: readonly HrRecruitingPipelineCard[]) => void) | undefined;
  onOrgContext?: ((ctx: HrRecruitingOrgContext) => void) | undefined;
}

export function HrRecruitingPipelineBoard({
  isManager,
  openings,
  openingId,
  onSelectOpeningId,
  hasActiveTableFilters = false,
  onClearFilters,
  source,
  focus,
  stageHighlight,
  selectedCandidateId,
  onFocusChange,
  onClearStageHighlight,
  onSelectCandidate,
  onBoardCardsChange,
  onOrgContext,
}: HrRecruitingPipelineBoardProps) {
  const t = useTranslations('hrRecruiting');
  const tb = useTranslations('hrRecruiting.pipelineBoard');
  const f = useFormat();
  const mountedRef = useMountedRef();
  const [searchInput, setSearchInput] = useState('');
  const debouncedSearch = useDebounced(searchInput.trim(), 300);
  const [movingCandidateIds, setMovingCandidateIds] = useState<ReadonlySet<string>>(() => new Set());

  const boardQuery = useQuery({
    ...orpc.hr.recruiting.pipeline.board.queryOptions({
      input: {
        ...(openingId ? { openingId } : {}),
        ...(source ? { source } : {}),
        ...(debouncedSearch ? { search: debouncedSearch } : {}),
        focus,
      },
    }),
    enabled: isManager,
    placeholderData: keepPreviousData,
    ...SENSITIVE_QUERY_OPTS,
  });

  const board: HrRecruitingPipelineBoardResult | null = boardQuery.data ?? null;

  useEffect(() => {
    if (board?.orgContext) {
      onOrgContext?.(board.orgContext);
    }
  }, [board?.orgContext, onOrgContext]);

  useEffect(() => {
    if (!board || !onBoardCardsChange) return;
    const flatCards = board.columns.flatMap((col) =>
      stageHighlight && col.stage !== stageHighlight ? [] : col.cards,
    );
    onBoardCardsChange(flatCards);
  }, [board, stageHighlight, onBoardCardsChange]);

  const moveStage = useMutation({
    mutationFn: (vars: {
      candidateId: string;
      fromStage: HrCandidateStage;
      toStage: (typeof HR_CANDIDATE_TRANSITION_STAGES)[number];
      startedOrg: string | null;
    }) =>
      client.hr.recruiting.candidates.moveStage({
        candidateId: vars.candidateId,
        toStage: vars.toStage,
        ...(vars.fromStage === 'rejected' ? { allowReopen: true } : {}),
      }),
    onMutate: (vars) => {
      setMovingCandidateIds((prev) => {
        const next = new Set(prev);
        next.add(vars.candidateId);
        return next;
      });
      return { startedOrg: vars.startedOrg };
    },
    onSuccess: async (_res, _vars, ctx) => {
      if (ctx && ctx.startedOrg !== getCurrentOrg()) return;
      toast(t('toast.candidateStageMoved'), 'success');
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: orpc.hr.recruiting.pipeline.board.key() }),
        queryClient.invalidateQueries({ queryKey: orpc.hr.recruiting.pipeline.aiStatus.key() }),
        queryClient.invalidateQueries({ queryKey: orpc.hr.recruiting.candidates.key() }),
        queryClient.invalidateQueries({ queryKey: orpc.hr.key() }),
      ]);
    },
    onError: (err, _vars, ctx) => {
      if (ctx && ctx.startedOrg !== getCurrentOrg()) return;
      toast(t('toast.actionFailed', { message: errorMessage(err) }), 'error');
    },
    onSettled: (_res, _err, vars, ctx) => {
      if (ctx && ctx.startedOrg !== getCurrentOrg()) return;
      if (mountedRef.current) {
        setMovingCandidateIds((prev) => {
          if (!prev.has(vars.candidateId)) return prev;
          const next = new Set(prev);
          next.delete(vars.candidateId);
          return next;
        });
      }
    },
  });

  if (!isManager) return null;
  if (boardQuery.error && isForbiddenQueryError(boardQuery.error)) return null;

  const summary = board?.summary;
  const focusCounts: Record<RecruitingPipelineFocusMode, number> = {
    all: summary?.totalCandidates ?? 0,
    bottleneck: summary?.bottleneckCount ?? 0,
    offer_ready: summary?.offerReadyCount ?? 0,
    missing_onboarding: summary?.missingOnboardingCount ?? 0,
  };

  const columns = board?.columns ?? RECRUITING_PIPELINE_STAGES.map((stage) => ({
    stage,
    count: 0,
    slaBreachedCount: 0,
    cards: [] as HrRecruitingPipelineCard[],
  }));

  const visibleColumns = stageHighlight
    ? columns.filter((col) => col.stage === stageHighlight)
    : columns;

  return (
    <div className="min-w-0 space-y-3" data-testid="hr-recruiting-pipeline-board">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div
          role="group"
          aria-label={tb('focusGroupAria')}
          className="flex flex-wrap items-center gap-1.5"
          data-testid="hr-pipeline-focus-bar"
        >
          {RECRUITING_PIPELINE_FOCUS_MODES.map((mode) => {
            const active = focus === mode;
            return (
              <Button
                key={mode}
                type="button"
                size="sm"
                variant={active ? 'default' : 'outline'}
                className="min-h-11"
                aria-pressed={active}
                onClick={() => startTransition(() => onFocusChange(mode))}
                data-testid={`hr-pipeline-focus-${mode}`}
              >
                {tb(`focus.${mode}`, { count: f.number(focusCounts[mode]) })}
              </Button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {board?.orgContext?.orgTimezone && (
            <Badge variant="outline" data-testid="hr-pipeline-timezone-badge">
              {tb('timezoneBadge', { timeZone: board.orgContext.orgTimezone })}
            </Badge>
          )}
          {openings && onSelectOpeningId && (
            <NativeSelect
              className="min-w-0 max-w-full [&_select]:min-h-11"
              value={openingId ?? ''}
              onChange={(e) => {
                const next = e.target.value;
                startTransition(() => onSelectOpeningId(next));
              }}
              aria-label={t('fields.opening')}
              data-testid="hr-pipeline-opening-filter"
            >
              <NativeSelectOption value="">{t('allOpenings')}</NativeSelectOption>
              {openings.map((o) => (
                <NativeSelectOption key={o.id} value={o.id}>
                  {o.title}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          )}
          <Input
            type="search"
            value={searchInput}
            maxLength={120}
            onChange={(e) => setSearchInput(e.target.value)}
            placeholder={tb('searchPlaceholder')}
            aria-label={tb('searchAria')}
            className="min-h-11 w-full sm:w-56"
            data-testid="hr-pipeline-search"
          />
          {(Boolean(openingId) ||
            focus !== 'all' ||
            stageHighlight !== '' ||
            searchInput.trim() !== '' ||
            hasActiveTableFilters) && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="min-h-11"
              onClick={() => {
                setSearchInput('');
                if (onClearFilters) {
                  onClearFilters();
                } else {
                  onSelectOpeningId?.('');
                  if (focus !== 'all') onFocusChange('all');
                  if (stageHighlight !== '') onClearStageHighlight();
                }
              }}
              data-testid="hr-pipeline-clear-filters"
            >
              {t('clearFilters')}
            </Button>
          )}
        </div>
      </div>

      {stageHighlight && (
        <div
          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs"
          data-testid="hr-pipeline-stage-highlight"
        >
          <span className="font-medium text-foreground">
            {tb('stageHighlightLabel', { stage: t(`stages.${stageHighlight}`) })}
          </span>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="min-h-11"
            onClick={onClearStageHighlight}
            data-testid="hr-pipeline-clear-stage-highlight"
          >
            {tb('clearStageHighlight')}
          </Button>
        </div>
      )}

      {board?.summary.truncated && (
        <Alert data-testid="hr-pipeline-truncated-notice">
          {tb('truncatedNotice', { limit: f.number(RECRUITING_PIPELINE_BOARD_MAX_CANDIDATES) })}
        </Alert>
      )}

      {boardQuery.isPending ? (
        <div
          className="grid gap-3 md:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-6"
          aria-busy="true"
          data-testid="hr-pipeline-board-skeleton"
        >
          <span className="sr-only">{tb('loadingBoard')}</span>
          {RECRUITING_PIPELINE_STAGES.map((stage) => (
            <div key={stage} className="space-y-2 rounded-lg border border-border bg-muted/25 p-3">
              <div className="flex items-center justify-between gap-2">
                <Skeleton className="h-4 w-24" />
                <Skeleton className="h-5 w-8 rounded-full" />
              </div>
              <Skeleton className="h-24 w-full rounded-md" />
              <Skeleton className="h-24 w-full rounded-md" />
            </div>
          ))}
        </div>
      ) : boardQuery.error ? (
        <ErrorText>{errorMessage(boardQuery.error)}</ErrorText>
      ) : (
        <div
          className={cn(
            'grid min-w-0 gap-3',
            stageHighlight
              ? 'grid-cols-1 md:grid-cols-2 lg:grid-cols-3'
              : 'grid-cols-1 md:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-6',
          )}
          data-testid="hr-kanban-columns"
        >
          {visibleColumns.map((col) => (
            <section
              key={col.stage}
              aria-label={t(`stages.${col.stage}`)}
              data-testid={`hr-kanban-col-${col.stage}`}
              className="flex min-w-0 flex-col gap-2 rounded-lg border border-border bg-muted/25 p-2.5"
            >
              <header className="flex flex-wrap items-center justify-between gap-1.5 border-b border-border pb-2">
                <div className="flex items-center gap-1.5">
                  <h3 className="text-xs font-semibold text-foreground">{t(`stages.${col.stage}`)}</h3>
                  <Badge variant="secondary" className="tabular-nums" data-testid={`hr-kanban-count-${col.stage}`}>
                    {col.count}
                  </Badge>
                </div>
                {col.slaBreachedCount > 0 && (
                  <Badge variant="destructive" className="tabular-nums" data-testid={`hr-kanban-sla-count-${col.stage}`}>
                    {tb('slaColumnCount', { count: f.number(col.slaBreachedCount) })}
                  </Badge>
                )}
              </header>

              {col.cards.length === 0 ? (
                <p className="py-6 text-center text-xs text-muted-foreground">{tb('columnEmpty')}</p>
              ) : (
                <div className="flex flex-col gap-2">
                  {col.cards.map((card) => {
                    const isSelected = selectedCandidateId === card.candidateId;
                    const isMoving = movingCandidateIds.has(card.candidateId);
                    const canMove = card.stage !== 'hired' && card.erasedAt === null;
                    const allowedTargets = canMove
                      ? HR_CANDIDATE_TRANSITION_STAGES.filter((targetStage) => {
                          if (targetStage === card.stage) return false;
                          return checkCandidateTransition({
                            from: card.stage,
                            to: targetStage,
                            hasScheduledInterview: card.upcomingInterviewAt !== null,
                            agreedWage: card.agreedWage,
                            startDate: card.plannedStartOn,
                            allowReopen: card.stage === 'rejected',
                          }).allowed;
                        })
                      : [];
                    const forwardStage = canMove ? nextForwardStage(card.stage) : null;
                    const canAdvanceForward =
                      forwardStage !== null && allowedTargets.includes(forwardStage);

                    return (
                      <Card
                        key={card.candidateId}
                        padding="sm"
                        data-peek-row={card.candidateId}
                        data-testid={`hr-kanban-card-${card.candidateId}`}
                        className={cn(
                          'min-w-0 space-y-2 transition-colors',
                          isSelected && 'ring-2 ring-ring',
                          card.slaBreached && 'border-destructive/50',
                        )}
                      >
                        <div className="space-y-1">
                          <button
                            type="button"
                            onClick={(e) => onSelectCandidate(card.candidateId, e.currentTarget)}
                            data-peek-trigger={card.candidateId}
                            aria-label={tb('openCandidateAria', { name: card.displayName })}
                            data-testid={`hr-kanban-open-${card.candidateId}`}
                            className="inline-flex min-h-11 w-full items-center text-left text-sm font-medium text-foreground underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          >
                            <span className="truncate">{card.displayName}</span>
                          </button>
                          <p className="truncate text-xs text-muted-foreground">
                            {card.openingTitle ?? t('fields.noOpening')}
                            {card.departmentName ? ` (${card.departmentName})` : ''}
                          </p>
                        </div>

                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge
                            variant={card.slaBreached ? 'destructive' : 'outline'}
                            className="tabular-nums"
                            data-testid={`hr-kanban-dwell-${card.candidateId}`}
                          >
                            {card.slaBreached
                              ? tb('slaBreachedBadge', { days: f.number(RECRUITING_STAGE_SLA_DAYS) })
                              : tb('dwellDaysChip', { days: f.number(card.dwellDays) })}
                          </Badge>

                          {card.scorecardCount > 0 && card.avgScore && (
                            <Badge variant="secondary" className="tabular-nums">
                              {tb('scorecardAvgBadge', {
                                avg: f.decimal(card.avgScore, 1),
                                count: f.number(card.scorecardCount),
                              })}
                            </Badge>
                          )}

                          {card.scorecardOverdue && (
                            <Badge variant="warning">{tb('scorecardOverdueBadge')}</Badge>
                          )}

                          {card.latestOffer && (
                            <Badge
                              variant={
                                card.latestOffer.status === 'accepted'
                                  ? 'success'
                                  : card.latestOffer.isExpiringSoon
                                    ? 'warning'
                                    : 'brand'
                              }
                            >
                              {card.latestOffer.status === 'accepted'
                                ? tb('offerReadyBadge')
                                : card.latestOffer.isExpiringSoon
                                  ? tb('offerExpiringBadge')
                                  : tb('offerStatusBadge', {
                                      status: t(`hireHandover.offerStatuses.${card.latestOffer.status}`),
                                    })}
                            </Badge>
                          )}

                          {card.upcomingInterviewAt && (
                            <Badge variant="outline" className="tabular-nums">
                              {tb('interviewUpcomingBadge', { at: f.dateTime(card.upcomingInterviewAt) })}
                            </Badge>
                          )}

                          {card.hasSubmittedPreboarding && (
                            <Badge variant="success">{tb('preboardingSubmittedBadge')}</Badge>
                          )}

                          {card.hasSelfOnboardingInvite && (
                            <Badge variant="brand">{tb('selfOnboardingActiveBadge')}</Badge>
                          )}

                          {card.missingOnboarding && (
                            <Badge variant="warning" data-testid={`hr-kanban-missing-onboarding-${card.candidateId}`}>
                              {tb('missingOnboardingBadge')}
                            </Badge>
                          )}
                        </div>

                        {canMove && allowedTargets.length > 0 && (
                          <div className="flex flex-wrap items-center gap-1.5 border-t border-border pt-2">
                            {canAdvanceForward && forwardStage && (
                              <Button
                                type="button"
                                size="xs"
                                variant="secondary"
                                className="min-h-11 flex-1"
                                loading={isMoving}
                                disabled={isMoving}
                                onClick={() =>
                                  moveStage.mutate({
                                    candidateId: card.candidateId,
                                    fromStage: card.stage,
                                    toStage: forwardStage,
                                    startedOrg: getCurrentOrg(),
                                  })
                                }
                                data-testid={`hr-kanban-advance-${card.candidateId}`}
                              >
                                {tb('advanceToBtn', { stage: t(`stages.${forwardStage}`) })}
                              </Button>
                            )}
                            <NativeSelect
                              aria-label={tb('moveStageAria', { name: card.displayName })}
                              value=""
                              disabled={isMoving}
                              className="min-w-0 flex-1 [&_select]:min-h-11"
                              data-testid={`hr-kanban-move-select-${card.candidateId}`}
                              onChange={(e) => {
                                const nextStage = e.target.value as (typeof HR_CANDIDATE_TRANSITION_STAGES)[number] | '';
                                if (!nextStage) return;
                                moveStage.mutate({
                                  candidateId: card.candidateId,
                                  fromStage: card.stage,
                                  toStage: nextStage,
                                  startedOrg: getCurrentOrg(),
                                });
                              }}
                            >
                              <NativeSelectOption value="">{tb('moveStagePlaceholder')}</NativeSelectOption>
                              {allowedTargets.map((targetStage) => (
                                <NativeSelectOption key={targetStage} value={targetStage}>
                                  {t(`stages.${targetStage}`)}
                                </NativeSelectOption>
                              ))}
                            </NativeSelect>
                          </div>
                        )}
                      </Card>
                    );
                  })}
                </div>
              )}
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
