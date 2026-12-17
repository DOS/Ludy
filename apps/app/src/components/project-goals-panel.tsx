// SPDX-License-Identifier: AGPL-3.0-only
// Wave 13 Slice 1 (#6619, ADR-0066): Unified Projects Goals / OKR Bridge UI, org toggle, and project/milestone alignment selectors.
import { useMutation, useQuery, type QueryKey } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { money } from '@ludy/l10n-vn';
import {
  PROJECT_GOAL_CHECKIN_NOTE_MAX,
  PROJECT_GOAL_CREATE_STATUSES,
  PROJECT_GOAL_DESCRIPTION_MAX,
  PROJECT_GOAL_HEALTHS,
  PROJECT_GOAL_MAX_ACTIVE_CHILDREN,
  PROJECT_GOAL_METRIC_TYPES,
  PROJECT_GOAL_PROGRESS_MODES,
  PROJECT_GOAL_QUARTER_RE,
  PROJECT_GOAL_STATUSES,
  PROJECT_GOAL_TITLE_MAX,
  PROJECT_GOAL_UNIT_MAX,
  type ProjectGoalAlignmentBadge,
  type ProjectGoalCheckinItem,
  type ProjectGoalHealth,
  type ProjectGoalLinkView,
  type ProjectGoalListResult,
  type ProjectGoalMetricType,
  type ProjectGoalProgressMode,
  type ProjectGoalStatus,
  type ProjectGoalView,
  type ProjectMilestone,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Switch } from '@ludy/ui/components/switch';
import { Textarea } from '@ludy/ui/components/textarea';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import {
  createOrgScopedKeepPreviousData,
  getCacheEpoch,
  invalidateQueriesWithOptimisticGuard,
} from '../lib/cache-epoch.ts';
import {
  findQueryCacheEntry,
  isSameOrgContext,
  isSameQueryCacheEntry,
  readLiveOrgSlug,
  wasObservedCacheCleared,
} from '../lib/notes-cache-guard.ts';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { DateInput, hasInvalidDate } from './date-input.tsx';
import { Empty, ErrorText } from './ui.tsx';

function goalStatusVariant(status: ProjectGoalStatus): 'default' | 'secondary' | 'outline' | 'destructive' {
  switch (status) {
    case 'active':
    case 'achieved':
      return 'default';
    case 'at_risk':
      return 'destructive';
    case 'archived':
      return 'outline';
    default:
      return 'secondary';
  }
}

function goalHealthVariant(health: ProjectGoalHealth): 'default' | 'secondary' | 'outline' | 'destructive' {
  switch (health) {
    case 'off_track':
      return 'destructive';
    case 'at_risk':
      return 'outline';
    default:
      return 'secondary';
  }
}

export function GoalCheckinVyDraftBar({
  pending,
  draftMeta,
  onDraft,
}: {
  pending: boolean;
  draftMeta: { usedAi: boolean } | null;
  onDraft: () => void;
}) {
  const t = useTranslations('projects');
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="min-h-11"
        disabled={pending}
        onClick={onDraft}
        data-testid="project-goal-checkin-vy-btn"
      >
        <ProjectIcon name="sparkles" className="size-3.5 text-primary" />
        {pending ? t('goals.vyDraftLoading') : t('goals.vyDraftBtn')}
      </Button>
      {draftMeta && (
        <Badge
          variant="secondary"
          className="text-xs font-normal"
          data-testid="project-goal-checkin-vy-disclosure"
        >
          {draftMeta.usedAi ? t('goals.vyDraftDisclosureAi') : t('goals.vyDraftDisclosureFallback')}
        </Badge>
      )}
    </div>
  );
}

export function GoalHealthBadge({
  health,
  testId,
}: {
  health: ProjectGoalHealth;
  testId?: string | undefined;
}) {
  const t = useTranslations('projects');
  return (
    <Badge
      variant={goalHealthVariant(health)}
      className={health === 'at_risk' ? 'border-destructive/50 text-foreground' : undefined}
      data-testid={testId}
    >
      {t(`goals.healths.${health}`)}
    </Badge>
  );
}

export function GoalCheckinHistoryList({
  checkins,
  loading,
}: {
  checkins: readonly ProjectGoalCheckinItem[];
  loading?: boolean | undefined;
}) {
  const t = useTranslations('projects');
  const tc = useTranslations('common');
  const f = useFormat();

  if (loading) {
    return <p className="text-xs text-muted-foreground">{tc('loading')}</p>;
  }
  if (checkins.length === 0) {
    return (
      <p className="text-xs text-muted-foreground" data-testid="project-goal-checkin-history-empty">
        {t('goals.checkinHistoryEmpty')}
      </p>
    );
  }
  return (
    <ul className="max-h-56 space-y-2 overflow-y-auto pr-1" data-testid="project-goal-checkin-history">
      {checkins.map((item) => (
        <li
          key={item.id}
          className="space-y-1 rounded-md border border-border bg-muted/20 px-2.5 py-2 text-xs"
          data-testid={`project-goal-checkin-item-${item.id}`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <GoalHealthBadge health={item.health} />
              {item.progressPct !== null && (
                <span className="font-medium text-foreground tabular-nums">{item.progressPct}%</span>
              )}
              {item.currentValue !== null && (
                <span className="text-muted-foreground tabular-nums">({item.currentValue})</span>
              )}
              {item.hasNote && (
                <Badge variant="outline" className="px-1.5 py-0 text-xs">
                  {t('goals.checkinHasNoteBadge')}
                </Badge>
              )}
            </div>
            <span className="text-muted-foreground tabular-nums">
              {item.actorName ? `${item.actorName} · ` : ''}
              {f.date(item.occurredAt)}
            </span>
          </div>
        </li>
      ))}
    </ul>
  );
}

function goalLinkDisplayLabel(link: ProjectGoalLinkView): string {
  if (link.taskTitle) return `${link.projectName} · ${link.taskTitle}`;
  if (link.milestoneName) return `${link.projectName} · ${link.milestoneName}`;
  return link.projectName;
}

function formatGoalMetricSummary(
  goal: Pick<ProjectGoalView, 'metricType' | 'currentValue' | 'targetValue' | 'unit'>,
  f: ReturnType<typeof useFormat>,
): string | null {
  if (goal.targetValue === null) return null;
  const current = goal.currentValue ?? '0';
  if (goal.metricType === 'currency') {
    const unitSuffix = goal.unit ? ` ${goal.unit}` : '';
    return `${f.money(current)} / ${f.money(goal.targetValue)}${unitSuffix}`;
  }
  const unitSuffix = goal.unit ? ` ${goal.unit}` : goal.metricType === 'percent' ? '%' : '';
  return `${current} / ${goal.targetValue}${unitSuffix}`;
}

export function clampProgressPct(pctText: string): number {
  const n = Number(pctText);
  if (!Number.isFinite(n) || n <= 0) return 0;
  if (n >= 100) return 100;
  return Math.round(n);
}

export function formatGoalProgressMeta(
  g: Pick<ProjectGoalView, 'progressMode' | 'visibleDoneCount' | 'visibleTotalCount' | 'metricType' | 'currentValue' | 'targetValue' | 'unit'>,
  t: ReturnType<typeof useTranslations<'projects'>>,
  f: ReturnType<typeof useFormat>,
): string {
  if (g.progressMode === 'auto_tasks') {
    return t('goals.progressTasksCount', {
      done: String(g.visibleDoneCount),
      total: String(g.visibleTotalCount),
    });
  }
  if (g.progressMode === 'auto_milestones') {
    return t('goals.progressMilestonesCount', {
      done: String(g.visibleDoneCount),
      total: String(g.visibleTotalCount),
    });
  }
  if (g.progressMode === 'auto_children') {
    return t('goals.progressChildrenCount', {
      done: String(g.visibleDoneCount),
      total: String(g.visibleTotalCount),
    });
  }
  if (g.progressMode === 'metric') {
    return formatGoalMetricSummary(g, f) ?? t('goals.progressModes.metric');
  }
  return t('goals.progressManualLabel');
}

export function computeHrOkrDriftPct(
  computedProgressPct: string,
  keyResultProgressPct: string | null | undefined,
): string | null {
  if (keyResultProgressPct === null || keyResultProgressPct === undefined) return null;
  try {
    const drift = money(computedProgressPct).minus(money(keyResultProgressPct)).abs();
    if (drift.lt(10)) return null;
    const fixed = drift.toDecimalPlaces(2).toFixed();
    return fixed.replace(/\.00$/, '').replace(/(\.\d)0$/, '$1');
  } catch {
    return null;
  }
}

const QUARTER_OPTIONS = [1, 2, 3, 4] as const;

export function currentCalendarQuarter(now: Date = new Date()): string {
  const year = now.getFullYear();
  const q = Math.floor(now.getMonth() / 3) + 1;
  return `${year}-Q${q}`;
}

export function parseQuarterValue(value: string): { year: number; quarter: 1 | 2 | 3 | 4 } | null {
  const m = /^(\d{4})-Q([1-4])$/.exec(value.trim());
  if (!m) return null;
  return { year: Number(m[1]), quarter: Number(m[2]) as 1 | 2 | 3 | 4 };
}

export function GoalQuarterPicker({
  id,
  value,
  onChange,
  now,
}: {
  id?: string | undefined;
  value: string;
  onChange: (next: string) => void;
  now?: Date | undefined;
}) {
  const t = useTranslations('projects');
  const fallbackYear = (now ?? new Date()).getFullYear();
  const parsed = parseQuarterValue(value);
  const [selectedYear, setSelectedYear] = useState<number>(parsed?.year ?? fallbackYear);
  const activeYear = parsed?.year ?? selectedYear;
  const yearOptions = Array.from(
    new Set([fallbackYear - 1, fallbackYear, fallbackYear + 1, fallbackYear + 2, fallbackYear + 3, activeYear]),
  ).sort((a, b) => a - b);

  return (
    <div className="space-y-1.5" data-testid="project-goal-quarter-picker">
      <div className="flex flex-wrap items-center gap-1.5">
        <NativeSelect
          id={id}
          value={String(activeYear)}
          onChange={(e) => {
            const nextYear = Number(e.target.value);
            setSelectedYear(nextYear);
            if (parsed) {
              onChange(`${nextYear}-Q${parsed.quarter}`);
            }
          }}
          aria-label={t('goals.quarterYearLabel')}
          className="min-h-11 w-24 tabular-nums"
          data-testid="project-goal-quarter-year"
        >
          {yearOptions.map((y) => (
            <NativeSelectOption key={y} value={String(y)}>
              {y}
            </NativeSelectOption>
          ))}
        </NativeSelect>
        <div className="flex items-center gap-1" role="group" aria-label={t('goals.quarterLabel')}>
          {QUARTER_OPTIONS.map((q) => {
            const code = `${activeYear}-Q${q}`;
            const isSelected = value === code;
            return (
              <Button
                key={q}
                type="button"
                size="sm"
                variant={isSelected ? 'default' : 'outline'}
                aria-pressed={isSelected}
                className="min-h-11 min-w-11 px-2.5 tabular-nums"
                onClick={() => onChange(code)}
                data-testid={`project-goal-quarter-btn-Q${q}`}
              >
                {`Q${q}`}
              </Button>
            );
          })}
        </div>
        {value ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="min-h-11 px-2 text-xs text-muted-foreground"
            onClick={() => onChange('')}
            data-testid="project-goal-quarter-clear"
          >
            {t('goals.quarterClearBtn')}
          </Button>
        ) : null}
      </div>
      <p className="text-xs text-muted-foreground tabular-nums" data-testid="project-goal-quarter-selected">
        {value || t('goals.quarterNoneSelected')}
      </p>
    </div>
  );
}

export function ProjectGoalLinksBreakdown({
  goalId,
  progressMode,
  links,
  orgSlug,
}: {
  goalId: string;
  progressMode: ProjectGoalProgressMode;
  links: readonly ProjectGoalLinkView[];
  orgSlug?: string | undefined;
}) {
  const t = useTranslations('projects');
  if (links.length === 0) return null;

  return (
    <div
      className="space-y-2 rounded-lg border border-border bg-muted/20 p-2.5"
      data-testid={`project-goal-breakdown-${goalId}`}
    >
      <p className="text-xs font-medium text-muted-foreground">{t('goals.breakdownHeading')}</p>
      <ul className="space-y-2" aria-label={t('goals.breakdownHeading')}>
        {links.map((link) => {
          const label = goalLinkDisplayLabel(link);
          const linkPct = clampProgressPct(link.progressPct);
          const countLabel =
            progressMode === 'auto_milestones' && link.taskId === null
              ? t('goals.progressMilestonesCount', {
                  done: String(link.doneCount),
                  total: String(link.totalCount),
                })
              : t('goals.progressTasksCount', {
                  done: String(link.doneCount),
                  total: String(link.totalCount),
                });
          return (
            <li
              key={link.id}
              className="space-y-1 rounded-md border border-border/60 bg-card px-2.5 py-2"
              data-testid={`project-goal-breakdown-row-${link.id}`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="min-w-0 font-medium text-foreground">
                  {orgSlug ? (
                    <Link
                      to="/$slug/projects/$id"
                      params={{ slug: orgSlug, id: link.projectId }}
                      className="inline-flex min-h-6 max-md:min-h-11 items-center rounded-sm text-link hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                      data-testid={`project-goal-breakdown-link-${link.id}`}
                    >
                      {label}
                    </Link>
                  ) : (
                    <span>{label}</span>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-1.5 tabular-nums">
                  {link.overdueCount > 0 && (
                    <Badge
                      variant="destructive"
                      className="px-1.5 py-0 text-xs"
                      data-testid={`project-goal-link-overdue-${link.id}`}
                    >
                      {t('goals.breakdownOverdue', { count: String(link.overdueCount) })}
                    </Badge>
                  )}
                  <span className="text-muted-foreground">{countLabel}</span>
                  <span className="font-medium text-foreground" data-testid={`project-goal-link-pct-${link.id}`}>
                    {link.progressPct}%
                  </span>
                </div>
              </div>
              <div
                role="progressbar"
                aria-valuenow={linkPct}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-label={label}
                className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
              >
                <div className="h-full rounded-full bg-primary transition-all" style={{ width: `${linkPct}%` }} />
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

async function invalidateGoalQueries(): Promise<void> {
  await Promise.all([
    invalidateQueriesWithOptimisticGuard(queryClient, { queryKey: orpc.projects.key() }),
    invalidateQueriesWithOptimisticGuard(queryClient, { queryKey: orpc.tasks.key() }),
  ]);
}

function patchGoalInListCache(key: QueryKey, updatedGoal: ProjectGoalView, observedEntry: unknown): void {
  if (!observedEntry || !isSameQueryCacheEntry(queryClient, key, observedEntry)) return;
  queryClient.setQueryData<ProjectGoalListResult>(key, (prev) => {
    if (!prev) return prev;
    return {
      ...prev,
      goals: prev.goals.map((item) => (item.id === updatedGoal.id ? updatedGoal : item)),
    };
  });
}

interface ProjectGoalCheckinDialogProps {
  goal: ProjectGoalView | null;
  onClose: () => void;
  onGoalUpdated?: ((goal: ProjectGoalView) => void) | undefined;
  onAfterCheckin?: ((goal: ProjectGoalView) => Promise<void> | void) | undefined;
  orgSlug?: string | undefined;
  closeOnSuccess?: boolean | undefined;
}

function ProjectGoalCheckinDialogBody({
  goal,
  onClose,
  onGoalUpdated,
  onAfterCheckin,
  orgSlug,
  closeOnSuccess = false,
}: Omit<ProjectGoalCheckinDialogProps, 'goal'> & { goal: ProjectGoalView }) {
  const t = useTranslations('projects');
  const locale = useLocale();
  const checkinHealthId = useId();
  const checkinCurrentValId = useId();
  const checkinManualPctId = useId();
  const checkinNoteId = useId();

  const resolvedOrg = orgSlug ?? readLiveOrgSlug() ?? '';
  const activeSlugRef = useRef(resolvedOrg);
  activeSlugRef.current = orgSlug ?? readLiveOrgSlug() ?? '';
  const goalIdRef = useRef<string | null>(goal.id);
  goalIdRef.current = goal.id;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const [checkinHealth, setCheckinHealth] = useState<ProjectGoalHealth>(goal.health);
  const [checkinCurrentValue, setCheckinCurrentValue] = useState(goal.currentValue ?? '');
  const [checkinManualPct, setCheckinManualPct] = useState(goal.manualProgressPct);
  const [checkinNote, setCheckinNote] = useState('');
  const [checkinDraftMeta, setCheckinDraftMeta] = useState<{ usedAi: boolean } | null>(null);

  const checkinsQueryOptions = orpc.projects.goal.checkins.queryOptions({ input: { goalId: goal.id } });
  const checkinsQueryFn = checkinsQueryOptions.queryFn;
  const checkinsQuery = useQuery({
    ...checkinsQueryOptions,
    ...(typeof checkinsQueryFn === 'function'
      ? {
          queryFn: async (ctx: Parameters<typeof checkinsQueryFn>[0]) => {
            const originOrg = activeSlugRef.current;
            const originEpoch = getCacheEpoch(queryClient);
            const result = await checkinsQueryFn(ctx);
            if (
              getCacheEpoch(queryClient) !== originEpoch ||
              (originOrg && !isSameOrgContext(originOrg, activeSlugRef))
            ) {
              throw new Error('Stale org context');
            }
            return result;
          },
        }
      : {}),
    ...(resolvedOrg
      ? { placeholderData: createOrgScopedKeepPreviousData(queryClient, resolvedOrg, () => readLiveOrgSlug()) }
      : {}),
  });

  const overviewGoalsKey = orpc.projects.goal.list.queryOptions({
    input: { includeArchived: false, includeHrOptions: false },
  }).queryKey;
  const panelGoalsKey = orpc.projects.goal.list.queryOptions({
    input: { includeArchived: false, includeHrOptions: true },
  }).queryKey;

  const submitCheckin = useMutation(
    orpc.projects.goal.checkin.mutationOptions({
      onMutate: () => {
        const originOrg = activeSlugRef.current;
        const originEpoch = getCacheEpoch(queryClient);
        return {
          originOrg,
          originEpoch,
          observedOverviewEntry: findQueryCacheEntry(queryClient, overviewGoalsKey),
          observedPanelEntry: findQueryCacheEntry(queryClient, panelGoalsKey),
        };
      },
      onSuccess: async (res, _vars, context) => {
        const originOrg = context?.originOrg ?? '';
        const originEpoch = context?.originEpoch ?? getCacheEpoch(queryClient);
        const observed = [
          ...(context?.observedOverviewEntry
            ? [{ key: overviewGoalsKey, entry: context.observedOverviewEntry }]
            : []),
          ...(context?.observedPanelEntry
            ? [{ key: panelGoalsKey, entry: context.observedPanelEntry }]
            : []),
        ];
        if (
          getCacheEpoch(queryClient) !== originEpoch ||
          (originOrg && !isSameOrgContext(originOrg, activeSlugRef)) ||
          wasObservedCacheCleared(queryClient, observed)
        ) {
          return;
        }
        patchGoalInListCache(overviewGoalsKey, res.goal, context?.observedOverviewEntry ?? null);
        patchGoalInListCache(panelGoalsKey, res.goal, context?.observedPanelEntry ?? null);
        if (mountedRef.current) {
          setCheckinHealth(res.goal.health);
          setCheckinCurrentValue(res.goal.currentValue ?? '');
          setCheckinManualPct(res.goal.manualProgressPct);
          setCheckinNote('');
          setCheckinDraftMeta(null);
          onGoalUpdated?.(res.goal);
          if (closeOnSuccess) {
            onClose();
          }
        }
        await invalidateGoalQueries();
        if (
          !mountedRef.current ||
          getCacheEpoch(queryClient) !== originEpoch ||
          (originOrg && !isSameOrgContext(originOrg, activeSlugRef))
        ) {
          return;
        }
        await onAfterCheckin?.(res.goal);
      },
    }),
  );

  const draftCheckin = useMutation(
    orpc.projects.goal.draftCheckin.mutationOptions({
      onMutate: () => ({
        originOrg: activeSlugRef.current,
        originEpoch: getCacheEpoch(queryClient),
      }),
      onSuccess: (res, _vars, context) => {
        const originOrg = context?.originOrg ?? '';
        const originEpoch = context?.originEpoch ?? getCacheEpoch(queryClient);
        if (
          !mountedRef.current ||
          goalIdRef.current !== res.goalId ||
          getCacheEpoch(queryClient) !== originEpoch ||
          (originOrg && !isSameOrgContext(originOrg, activeSlugRef))
        ) {
          return;
        }
        setCheckinHealth(res.suggestedHealth);
        setCheckinNote(res.summary);
        setCheckinDraftMeta({ usedAi: res.usedAi });
      },
    }),
  );

  const handleSubmitCheckin = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    submitCheckin.mutate({
      goalId: goal.id,
      health: checkinHealth,
      note: checkinNote.trim() || null,
      ...(goal.progressMode === 'metric'
        ? { currentValue: checkinCurrentValue.trim() || null }
        : {}),
      ...(goal.progressMode === 'manual' && checkinManualPct.trim()
        ? { manualProgressPct: checkinManualPct.trim() }
        : {}),
      idempotencyKey: crypto.randomUUID(),
    });
  };

  return (
    <div className="space-y-4">
      <form onSubmit={handleSubmitCheckin} className="space-y-3">
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1">
            <Label htmlFor={checkinHealthId}>{t('goals.healthLabel')}</Label>
            <NativeSelect
              id={checkinHealthId}
              value={checkinHealth}
              onChange={(e) => setCheckinHealth(e.target.value as ProjectGoalHealth)}
              className="min-h-11"
              data-testid="project-goal-checkin-health"
            >
              {PROJECT_GOAL_HEALTHS.map((h) => (
                <NativeSelectOption key={h} value={h}>
                  {t(`goals.healths.${h}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>

          {goal.progressMode === 'metric' && (
            <div className="space-y-1">
              <Label htmlFor={checkinCurrentValId}>{t('goals.metricCurrentLabel')}</Label>
              <Input
                id={checkinCurrentValId}
                type="number"
                step="0.0001"
                value={checkinCurrentValue}
                onChange={(e) => setCheckinCurrentValue(e.target.value)}
                className="min-h-11 tabular-nums"
                data-testid="project-goal-checkin-current-value"
              />
            </div>
          )}

          {goal.progressMode === 'manual' && (
            <div className="space-y-1">
              <Label htmlFor={checkinManualPctId}>{t('goals.manualPctLabel')}</Label>
              <Input
                id={checkinManualPctId}
                type="number"
                min={0}
                max={100}
                step="0.01"
                value={checkinManualPct}
                onChange={(e) => setCheckinManualPct(e.target.value)}
                className="min-h-11 tabular-nums"
                data-testid="project-goal-checkin-manual-pct"
              />
            </div>
          )}
        </div>

        <GoalCheckinVyDraftBar
          pending={draftCheckin.isPending}
          draftMeta={checkinDraftMeta}
          onDraft={() =>
            draftCheckin.mutate({
              goalId: goal.id,
              locale: locale === 'en' ? 'en' : 'vi',
            })
          }
        />

        {draftCheckin.error && <ErrorText>{errorMessage(draftCheckin.error)}</ErrorText>}

        <div className="space-y-1">
          <Label htmlFor={checkinNoteId}>{t('goals.checkinNoteLabel')}</Label>
          <Textarea
            id={checkinNoteId}
            rows={3}
            maxLength={PROJECT_GOAL_CHECKIN_NOTE_MAX}
            value={checkinNote}
            onChange={(e) => setCheckinNote(e.target.value)}
            placeholder={t('goals.checkinNotePlaceholder')}
            data-testid="project-goal-checkin-note"
          />
        </div>

        {submitCheckin.error && <ErrorText>{errorMessage(submitCheckin.error)}</ErrorText>}

        <DialogFooter>
          <Button type="button" variant="outline" className="min-h-11" onClick={onClose}>
            {t('goals.cancelBtn')}
          </Button>
          <Button
            type="submit"
            className="min-h-11"
            disabled={submitCheckin.isPending}
            data-testid="project-goal-checkin-submit"
          >
            {t('goals.checkinSubmit')}
          </Button>
        </DialogFooter>
      </form>

      {goal.lastCheckinNote && (
        <div
          className="space-y-1 rounded-md border border-border bg-muted/20 p-2.5 text-xs"
          data-testid="project-goal-checkin-latest-note"
        >
          <p className="font-medium text-muted-foreground">{t('goals.checkinLatestNoteLabel')}</p>
          <p className="whitespace-pre-wrap text-foreground">{goal.lastCheckinNote}</p>
        </div>
      )}

      <div className="space-y-2 border-t border-border pt-3">
        <p className="text-xs font-medium text-muted-foreground">{t('goals.checkinHistoryHeading')}</p>
        {checkinsQuery.error ? (
          <ErrorText>{errorMessage(checkinsQuery.error)}</ErrorText>
        ) : (
          <GoalCheckinHistoryList
            checkins={checkinsQuery.data?.checkins ?? []}
            loading={checkinsQuery.isLoading}
          />
        )}
      </div>
    </div>
  );
}

/**
 * Reusable Goal check-in dialog with Vy AI drafting, deterministic fallback, and cross-org cache safety (#9478).
 * Dialog form, query, and mutation state are lazily mounted only while open (#9293).
 */
export function ProjectGoalCheckinDialog({
  goal,
  onClose,
  onGoalUpdated,
  onAfterCheckin,
  orgSlug,
  closeOnSuccess = false,
}: ProjectGoalCheckinDialogProps) {
  const t = useTranslations('projects');
  const tc = useTranslations('common');

  const resolvedOrg = orgSlug ?? readLiveOrgSlug() ?? '';

  return (
    <Dialog
      open={goal !== null}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent closeLabel={tc('close')} className="sm:max-w-lg" data-testid="project-goal-checkin-dialog">
        <DialogHeader>
          <DialogTitle>{t('goals.checkinDialogTitle')}</DialogTitle>
          <DialogDescription>
            {goal ? `${goal.title} · ${t('goals.checkinDialogDesc')}` : t('goals.checkinDialogDesc')}
          </DialogDescription>
        </DialogHeader>
        {goal && (
          <ProjectGoalCheckinDialogBody
            key={`${resolvedOrg}:${goal.id}`}
            goal={goal}
            onClose={onClose}
            onGoalUpdated={onGoalUpdated}
            onAfterCheckin={onAfterCheckin}
            orgSlug={orgSlug}
            closeOnSuccess={closeOnSuccess}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

export function ProjectsGoalsToggleControl({
  goalsEnabled,
  canToggle,
  onToggled,
  variant = 'card',
}: {
  goalsEnabled: boolean;
  canToggle: boolean;
  onToggled?: (nextEnabled: boolean) => void;
  variant?: 'card' | 'inline' | undefined;
}) {
  const t = useTranslations('projects');
  const toggleId = useId();
  const [toggleError, setToggleError] = useState<unknown>(null);

  const toggleMutation = useMutation(
    orpc.projects.settings.goalsToggle.mutationOptions({
      onSuccess: async (res) => {
        setToggleError(null);
        await invalidateGoalQueries();
        onToggled?.(res.goalsEnabled);
      },
      onError: (err) => setToggleError(err),
    }),
  );

  if (!canToggle) return null;

  return (
    <div
      className={
        variant === 'inline'
          ? 'flex flex-wrap items-center justify-between gap-3'
          : 'flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-card px-3 py-2'
      }
      data-testid="projects-goals-toggle-bar"
    >
      <div className="flex min-w-0 items-center gap-2.5">
        <ProjectIcon name="target" className="shrink-0 text-muted-foreground" />
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <Label htmlFor={toggleId} className="cursor-pointer text-sm font-medium text-foreground">
              {t('goals.toggleLabel')}
            </Label>
            <Badge variant={goalsEnabled ? 'default' : 'outline'} data-testid="projects-goals-toggle-state">
              {goalsEnabled ? t('goals.toggleEnabledBadge') : t('goals.toggleDisabledBadge')}
            </Badge>
          </div>
          <p className="text-xs text-muted-foreground">{t('goals.toggleDescription')}</p>
        </div>
      </div>
      <div className="flex items-center gap-2">
        <Switch
          id={toggleId}
          checked={goalsEnabled}
          disabled={toggleMutation.isPending}
          onCheckedChange={(checked) => {
            toggleMutation.mutate({ enabled: checked, idempotencyKey: crypto.randomUUID() });
          }}
          aria-label={t('goals.toggleLabel')}
          className="min-h-11 min-w-11"
          data-testid="projects-goals-toggle"
        />
      </div>
      {toggleError ? <ErrorText>{errorMessage(toggleError)}</ErrorText> : null}
    </div>
  );
}

export function GoalOwnerSelectField({
  ownerUserId,
  onChange,
  canReassign,
  members,
  fallbackOwnerLabel,
}: {
  ownerUserId: string;
  onChange: (nextOwnerUserId: string) => void;
  canReassign: boolean;
  members: ReadonlyArray<{ userId: string; email?: string | null; displayName: string | null }>;
  fallbackOwnerLabel?: string | null;
}) {
  const t = useTranslations('projects');
  const ownerSelectId = useId();
  const ownerLockHintId = useId();
  const missingCurrentOwner = Boolean(ownerUserId) && !members.some((m) => m.userId === ownerUserId);

  return (
    <div className="space-y-1">
      <Label htmlFor={ownerSelectId}>{t('goals.ownerLabel')}</Label>
      <NativeSelect
        id={ownerSelectId}
        value={ownerUserId}
        disabled={!canReassign}
        aria-describedby={!canReassign ? ownerLockHintId : undefined}
        onChange={(e) => onChange(e.target.value)}
        className="min-h-11"
        data-testid="project-goal-owner-select"
      >
        <NativeSelectOption value="">{t('goals.ownerUnassigned')}</NativeSelectOption>
        {missingCurrentOwner && (
          <NativeSelectOption value={ownerUserId}>{fallbackOwnerLabel || ownerUserId}</NativeSelectOption>
        )}
        {members.map((m) => (
          <NativeSelectOption key={m.userId} value={m.userId}>
            {m.displayName || m.email || m.userId}
          </NativeSelectOption>
        ))}
      </NativeSelect>
      {!canReassign && (
        <p id={ownerLockHintId} className="text-xs text-muted-foreground" data-testid="project-goal-owner-locked-hint">
          {t('goals.ownerReassignRestrictedHint')}
        </p>
      )}
    </div>
  );
}

export function ProjectGoalsPanel({ orgSlug }: { orgSlug?: string | undefined } = {}) {
  const t = useTranslations('projects');
  const tc = useTranslations('common');
  const f = useFormat();

  const quarterFilterId = useId();
  const statusFilterId = useId();
  const archiveFilterId = useId();

  const [quarterFilter, setQuarterFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | ProjectGoalStatus>('all');
  const [includeArchived, setIncludeArchived] = useState(false);
  const [expandedGoalIds, setExpandedGoalIds] = useState<Set<string>>(() => new Set());

  const [dialogOpen, setDialogOpen] = useState(false);
  const [editingGoal, setEditingGoal] = useState<ProjectGoalView | null>(null);
  const [parentObjectiveForDialog, setParentObjectiveForDialog] = useState<ProjectGoalView | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<ProjectGoalView | null>(null);
  const [linkingGoalId, setLinkingGoalId] = useState<string | null>(null);
  const [linkProjectId, setLinkProjectId] = useState('');
  const [linkMilestoneId, setLinkMilestoneId] = useState('');
  const [linkTaskId, setLinkTaskId] = useState('');
  const [checkinState, setCheckinState] = useState<{ slug: string; goal: ProjectGoalView } | null>(null);
  const checkinGoal = checkinState?.slug === (orgSlug ?? '') ? checkinState.goal : null;

  // Form state for create / edit dialog
  const titleInputId = useId();
  const descInputId = useId();
  const quarterInputId = useId();
  const targetDateInputId = useId();
  const statusSelectId = useId();
  const healthSelectId = useId();
  const modeSelectId = useId();
  const metricTypeSelectId = useId();
  const targetValueInputId = useId();
  const currentValueInputId = useId();
  const unitInputId = useId();
  const manualPctInputId = useId();
  const hrObjSelectId = useId();
  const hrKrSelectId = useId();
  const linkProjectSelectId = useId();
  const linkMilestoneSelectId = useId();
  const linkTaskSelectId = useId();

  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [quarter, setQuarter] = useState('');
  const [targetDate, setTargetDate] = useState('');
  const [status, setStatus] = useState<ProjectGoalStatus>('active');
  const [health, setHealth] = useState<ProjectGoalHealth>('on_track');
  const [progressMode, setProgressMode] = useState<ProjectGoalProgressMode>('auto_tasks');
  const [metricType, setMetricType] = useState<ProjectGoalMetricType>('percent');
  const [targetValue, setTargetValue] = useState('');
  const [currentValue, setCurrentValue] = useState('');
  const [unit, setUnit] = useState('');
  const [manualProgressPct, setManualProgressPct] = useState('0');
  const [ownerUserId, setOwnerUserId] = useState('');
  const [hrOkrObjectiveId, setHrOkrObjectiveId] = useState('');
  const [hrOkrKeyResultId, setHrOkrKeyResultId] = useState('');
  const [formValidationError, setFormValidationError] = useState<string | null>(null);

  const goalsQuery = useQuery(
    orpc.projects.goal.list.queryOptions({
      input: {
        includeArchived,
        includeHrOptions: true,
        ...(quarterFilter ? { quarter: quarterFilter } : {}),
        ...(statusFilter !== 'all' ? { status: statusFilter } : {}),
      },
    }),
  );

  const orgQuery = useQuery(orpc.org.get.queryOptions());
  const projectsListQuery = useQuery({
    ...orpc.projects.list.queryOptions({ input: { status: ['active', 'on_hold', 'done'] } }),
    enabled: linkingGoalId !== null,
  });
  const milestonesForLinkQuery = useQuery({
    ...orpc.projects.milestones.list.queryOptions({ input: { projectId: linkProjectId, includeArchived: false } }),
    enabled: linkingGoalId !== null && Boolean(linkProjectId),
  });
  const boardForLinkQuery = useQuery({
    ...orpc.projects.board.queryOptions({ input: { projectId: linkProjectId } }),
    enabled: linkingGoalId !== null && Boolean(linkProjectId),
  });

  const data = goalsQuery.data;
  const goals = data?.goals ?? [];
  const hrAvailable = data?.hrAvailable ?? false;
  const hrObjectives = data?.hrOkrOptions ?? [];
  const canCreateGoals = data?.canCreateGoals ?? false;

  const availableQuarters = Array.from(
    new Set(
      goals
        .map((g) => g.quarter)
        .concat(hrObjectives.map((o) => o.quarter))
        .filter((q): q is string => Boolean(q)),
    ),
  ).sort((a, b) => b.localeCompare(a));

  const selectedHrObjective = hrObjectives.find((o) => o.id === hrOkrObjectiveId) ?? null;

  const createGoal = useMutation(
    orpc.projects.goal.create.mutationOptions({
      onSuccess: async () => {
        setDialogOpen(false);
        await invalidateGoalQueries();
      },
    }),
  );

  const updateGoal = useMutation(
    orpc.projects.goal.update.mutationOptions({
      onSuccess: async () => {
        setDialogOpen(false);
        await invalidateGoalQueries();
      },
    }),
  );

  const deleteGoal = useMutation(
    orpc.projects.goal.delete.mutationOptions({
      onSuccess: async () => {
        setConfirmDelete(null);
        await invalidateGoalQueries();
      },
    }),
  );

  const linkGoal = useMutation(
    orpc.projects.goal.link.mutationOptions({
      onSuccess: async () => {
        setLinkingGoalId(null);
        setLinkProjectId('');
        setLinkMilestoneId('');
        setLinkTaskId('');
        await invalidateGoalQueries();
      },
    }),
  );

  const unlinkGoal = useMutation(
    orpc.projects.goal.unlink.mutationOptions({
      onSuccess: async () => {
        await invalidateGoalQueries();
      },
    }),
  );

  const openCreateDialog = (parentObjective: ProjectGoalView | null = null) => {
    setEditingGoal(null);
    setParentObjectiveForDialog(parentObjective);
    setTitle('');
    setDescription('');
    setQuarter(parentObjective?.quarter ?? currentCalendarQuarter());
    setTargetDate(parentObjective?.targetDate ?? '');
    setStatus('active');
    setHealth('on_track');
    setProgressMode(parentObjective ? 'metric' : 'auto_tasks');
    setMetricType('number');
    setTargetValue('');
    setCurrentValue('');
    setUnit('');
    setManualProgressPct('0');
    setOwnerUserId('');
    setHrOkrObjectiveId('');
    setHrOkrKeyResultId('');
    setFormValidationError(null);
    setDialogOpen(true);
  };

  const openEditDialog = (goal: ProjectGoalView) => {
    const parentObj = goal.parentGoalId ? (goals.find((g) => g.id === goal.parentGoalId) ?? null) : null;
    setEditingGoal(goal);
    setParentObjectiveForDialog(parentObj);
    setTitle(goal.title);
    setDescription(goal.description ?? '');
    setQuarter(goal.quarter ?? '');
    setTargetDate(goal.targetDate ?? '');
    setStatus(goal.status);
    setHealth(goal.health);
    setProgressMode(goal.progressMode);
    setMetricType(goal.metricType);
    setTargetValue(goal.targetValue ?? '');
    setCurrentValue(goal.currentValue ?? '');
    setUnit(goal.unit ?? '');
    setManualProgressPct(goal.manualProgressPct);
    setOwnerUserId(goal.ownerUserId ?? '');
    setHrOkrObjectiveId(goal.hrOkrObjectiveId ?? '');
    setHrOkrKeyResultId(goal.hrOkrKeyResultId ?? '');
    setFormValidationError(null);
    setDialogOpen(true);
  };

  const openCheckinDialog = (goal: ProjectGoalView) => {
    setCheckinState({ slug: orgSlug ?? '', goal });
  };

  const handleSubmitGoal = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setFormValidationError(null);
    const trimmedTitle = title.trim();
    if (!trimmedTitle || hasInvalidDate(e.currentTarget)) return;

    const trimmedQuarter = quarter.trim();
    if (trimmedQuarter && !PROJECT_GOAL_QUARTER_RE.test(trimmedQuarter)) {
      setFormValidationError(t('goals.quarterInvalid'));
      return;
    }

    const pct = manualProgressPct.trim() || '0';
    const nextQuarter = trimmedQuarter || null;
    const nextDesc = description.trim() || null;
    const nextTargetDate = targetDate.trim() || null;
    const nextOwner = ownerUserId || null;
    const nextTargetVal = targetValue.trim() || null;
    const nextCurrentVal = currentValue.trim() || null;
    const nextUnit = unit.trim() || null;

    if (editingGoal) {
      const ownerChanged = editingGoal.canReassignOwner && nextOwner !== (editingGoal.ownerUserId ?? null);
      const hrObjChanged = hrOkrObjectiveId !== (editingGoal.hrOkrObjectiveId ?? '');
      const hrKrChanged = hrOkrKeyResultId !== (editingGoal.hrOkrKeyResultId ?? '');
      const hrPatch = hrAvailable && (hrObjChanged || hrKrChanged)
        ? {
            ...(hrObjChanged ? { hrOkrObjectiveId: hrOkrObjectiveId || null } : {}),
            ...(hrObjChanged || hrKrChanged
              ? { hrOkrKeyResultId: hrOkrObjectiveId ? (hrOkrKeyResultId || null) : null }
              : {}),
          }
        : {};
      updateGoal.mutate({
        goalId: editingGoal.id,
        title: trimmedTitle,
        description: nextDesc,
        quarter: nextQuarter,
        targetDate: nextTargetDate,
        status,
        health,
        progressMode,
        ...(progressMode === 'metric'
          ? { metricType, targetValue: nextTargetVal, currentValue: nextCurrentVal, unit: nextUnit }
          : {}),
        ...(progressMode === 'manual' ? { manualProgressPct: pct } : {}),
        ...(ownerChanged ? { ownerUserId: nextOwner } : {}),
        ...hrPatch,
        idempotencyKey: crypto.randomUUID(),
      });
    } else {
      const createStatus = status === 'archived' ? 'active' : status;
      const nextObjId = hrAvailable ? (hrOkrObjectiveId || null) : undefined;
      const nextKrId = hrAvailable ? (hrOkrObjectiveId ? (hrOkrKeyResultId || null) : null) : undefined;
      createGoal.mutate({
        ...(parentObjectiveForDialog ? { parentGoalId: parentObjectiveForDialog.id } : {}),
        title: trimmedTitle,
        description: nextDesc,
        quarter: nextQuarter,
        targetDate: nextTargetDate,
        status: createStatus,
        health,
        progressMode,
        ...(progressMode === 'metric'
          ? { metricType, targetValue: nextTargetVal, currentValue: nextCurrentVal, unit: nextUnit }
          : {}),
        manualProgressPct: pct,
        ownerUserId: nextOwner,
        ...(nextObjId !== undefined ? { hrOkrObjectiveId: nextObjId } : {}),
        ...(nextKrId !== undefined ? { hrOkrKeyResultId: nextKrId } : {}),
        idempotencyKey: crypto.randomUUID(),
      });
    }
  };

  if (goalsQuery.isLoading) {
    return (
      <div className="py-8 text-sm text-muted-foreground" data-testid="project-goals-loading">
        {tc('loading')}
      </div>
    );
  }

  if (goalsQuery.error) {
    return <ErrorText>{errorMessage(goalsQuery.error)}</ErrorText>;
  }

  if (!data?.goalsEnabled) {
    return (
      <Card data-testid="project-goals-disabled-notice">
        <CardHeader>
          <CardTitle className="text-base">{t('goals.disabledTitle')}</CardTitle>
          <CardDescription>{t('goals.disabledHint')}</CardDescription>
        </CardHeader>
      </Card>
    );
  }

  const members = orgQuery.data?.members ?? [];
  const projectsForLink = (projectsListQuery.data?.projects ?? []).filter((p) => p.canManage && p.status !== 'archived');
  const milestonesForLink = milestonesForLinkQuery.data?.milestones ?? [];
  const tasksForLink = (boardForLinkQuery.data?.tasks ?? []).filter((tk) => tk.status !== 'cancelled');
  const activeError = editingGoal ? updateGoal.error : createGoal.error;

  const goalIdsInList = new Set(goals.map((g) => g.id));
  const childrenByParent = new Map<string, ProjectGoalView[]>();
  const topLevelGoals: ProjectGoalView[] = [];
  for (const g of goals) {
    if (g.parentGoalId !== null && goalIdsInList.has(g.parentGoalId)) {
      const list = childrenByParent.get(g.parentGoalId) ?? [];
      list.push(g);
      childrenByParent.set(g.parentGoalId, list);
    } else {
      topLevelGoals.push(g);
    }
  }

  const isDialogForKr = parentObjectiveForDialog !== null || editingGoal?.parentGoalId !== null;
  const availableProgressModes = isDialogForKr
    ? PROJECT_GOAL_PROGRESS_MODES.filter((m) => m !== 'auto_children')
    : PROJECT_GOAL_PROGRESS_MODES;

  const renderProgressMeta = (g: ProjectGoalView): string => formatGoalProgressMeta(g, t, f);

  const renderLinkForm = (goalId: string) => (
    <form
      className="space-y-2 rounded-lg border border-border bg-muted/25 p-2.5"
      onSubmit={(e) => {
        e.preventDefault();
        if (!linkProjectId) return;
        linkGoal.mutate({
          goalId,
          projectId: linkProjectId,
          milestoneId: linkMilestoneId || null,
          taskId: linkTaskId || null,
          idempotencyKey: crypto.randomUUID(),
        });
      }}
      data-testid={`project-goal-link-form-${goalId}`}
    >
      <div className="grid gap-2 sm:grid-cols-3">
        <div className="space-y-1">
          <Label htmlFor={linkProjectSelectId} className="text-xs">
            {t('goals.linkProjectLabel')}
          </Label>
          <NativeSelect
            id={linkProjectSelectId}
            value={linkProjectId}
            onChange={(e) => {
              setLinkProjectId(e.target.value);
              setLinkMilestoneId('');
              setLinkTaskId('');
            }}
            className="min-h-11"
            data-testid={`project-goal-link-project-${goalId}`}
          >
            <NativeSelectOption value="">{t('goals.linkProjectPlaceholder')}</NativeSelectOption>
            {projectsForLink.map((p) => (
              <NativeSelectOption key={p.id} value={p.id}>
                {p.name}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>

        <div className="space-y-1">
          <Label htmlFor={linkMilestoneSelectId} className="text-xs">
            {t('goals.linkMilestoneLabel')}
          </Label>
          <NativeSelect
            id={linkMilestoneSelectId}
            value={linkMilestoneId}
            disabled={!linkProjectId}
            onChange={(e) => {
              setLinkMilestoneId(e.target.value);
              if (e.target.value) setLinkTaskId('');
            }}
            className="min-h-11"
            data-testid={`project-goal-link-milestone-${goalId}`}
          >
            <NativeSelectOption value="">{t('goals.linkMilestoneWholeProject')}</NativeSelectOption>
            {milestonesForLink.map((ms) => (
              <NativeSelectOption key={ms.id} value={ms.id}>
                {ms.name}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>

        <div className="space-y-1">
          <Label htmlFor={linkTaskSelectId} className="text-xs">
            {t('goals.linkTaskLabel')}
          </Label>
          <NativeSelect
            id={linkTaskSelectId}
            value={linkTaskId}
            disabled={!linkProjectId}
            onChange={(e) => {
              setLinkTaskId(e.target.value);
              if (e.target.value) setLinkMilestoneId('');
            }}
            className="min-h-11"
            data-testid={`project-goal-link-task-${goalId}`}
          >
            <NativeSelectOption value="">{t('goals.linkTaskNone')}</NativeSelectOption>
            {tasksForLink.map((tk) => (
              <NativeSelectOption key={tk.id} value={tk.id}>
                {tk.title}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
      </div>

      <div className="flex justify-end gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="min-h-11"
          onClick={() => setLinkingGoalId(null)}
        >
          {t('goals.cancelBtn')}
        </Button>
        <Button
          type="submit"
          size="sm"
          className="min-h-11"
          disabled={!linkProjectId || linkGoal.isPending}
          data-testid={`project-goal-link-submit-${goalId}`}
        >
          {t('goals.linkSubmit')}
        </Button>
      </div>
    </form>
  );

  return (
    <div className="space-y-4" data-testid="project-goals-panel">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold text-foreground">{t('goals.panelTitle')}</h2>
          <p className="text-sm text-muted-foreground">{t('goals.panelSubtitle')}</p>
        </div>
        {canCreateGoals && (
          <Button className="min-h-11" onClick={() => openCreateDialog(null)} data-testid="project-goal-create-open">
            <ProjectIcon name="plus" />
            {t('goals.newGoal')}
          </Button>
        )}
      </div>

      {!hrAvailable && (
        <Alert className="border-border bg-muted/30" data-testid="project-goals-standalone-notice">
          <AlertDescription className="text-xs text-muted-foreground">{t('goals.hrUnavailableNote')}</AlertDescription>
        </Alert>
      )}

      <div className="flex flex-wrap items-end gap-3 rounded-lg border border-border bg-card p-3">
        <div className="min-w-40 space-y-1">
          <Label htmlFor={quarterFilterId} className="text-xs text-muted-foreground">
            {t('goals.quarterFilterLabel')}
          </Label>
          <NativeSelect
            id={quarterFilterId}
            value={quarterFilter}
            onChange={(e) => setQuarterFilter(e.target.value)}
            className="min-h-11"
            data-testid="project-goals-quarter-filter"
          >
            <NativeSelectOption value="">{t('goals.quarterAll')}</NativeSelectOption>
            {availableQuarters.map((q) => (
              <NativeSelectOption key={q} value={q}>
                {q}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>

        <div className="min-w-40 space-y-1">
          <Label htmlFor={statusFilterId} className="text-xs text-muted-foreground">
            {t('goals.statusFilterLabel')}
          </Label>
          <NativeSelect
            id={statusFilterId}
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as 'all' | ProjectGoalStatus)}
            className="min-h-11"
            data-testid="project-goals-status-filter"
          >
            <NativeSelectOption value="all">{t('goals.statusAll')}</NativeSelectOption>
            {PROJECT_GOAL_STATUSES.map((s) => (
              <NativeSelectOption key={s} value={s}>
                {t(`goals.statuses.${s}`)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>

        <label htmlFor={archiveFilterId} className="flex min-h-11 cursor-pointer items-center gap-2 px-1 text-xs text-foreground">
          <Checkbox
            id={archiveFilterId}
            checked={includeArchived}
            onCheckedChange={(checked) => setIncludeArchived(Boolean(checked))}
            data-testid="project-goals-include-archived"
          />
          <span>{t('goals.archiveFilterLabel')}</span>
        </label>
      </div>

      {linkGoal.error ? <ErrorText>{errorMessage(linkGoal.error)}</ErrorText> : null}
      {unlinkGoal.error ? <ErrorText>{errorMessage(unlinkGoal.error)}</ErrorText> : null}

      {topLevelGoals.length === 0 ? (
        <div data-testid="project-goals-empty">
          <Empty title={t('goals.emptyTitle')} hint={t('goals.emptyHint')} />
        </div>
      ) : (
        <ul className="grid gap-4 md:grid-cols-2" aria-label={t('goals.panelTitle')}>
          {topLevelGoals.map((goal) => {
            const pctValue = clampProgressPct(goal.computedProgressPct);
            const isLinkingThis = linkingGoalId === goal.id;
            const isExpanded = expandedGoalIds.has(goal.id);
            const childKrs = childrenByParent.get(goal.id) ?? [];
            const canAddKr =
              goal.parentGoalId === null &&
              canCreateGoals &&
              goal.status !== 'archived' &&
              goal.childGoalCount < PROJECT_GOAL_MAX_ACTIVE_CHILDREN;
            return (
              <li key={goal.id} data-testid={`project-goal-card-${goal.id}`}>
                <Card className="h-full">
                  <CardHeader className="space-y-2 pb-3">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge variant={goalStatusVariant(goal.status)} data-testid={`project-goal-status-${goal.id}`}>
                            {t(`goals.statuses.${goal.status}`)}
                          </Badge>
                          <GoalHealthBadge health={goal.health} testId={`project-goal-health-${goal.id}`} />
                          {goal.staleCheckin && (
                            <Badge variant="outline" className="border-destructive/50 text-destructive" data-testid={`project-goal-stale-${goal.id}`}>
                              {t('goals.staleCheckinBadge')}
                            </Badge>
                          )}
                          {goal.quarter && (
                            <Badge variant="outline" data-testid={`project-goal-quarter-${goal.id}`}>
                              {goal.quarter}
                            </Badge>
                          )}
                          {goal.targetDate && (
                            <Badge variant="outline" className="tabular-nums">
                              {f.date(goal.targetDate)}
                            </Badge>
                          )}
                        </div>
                        <CardTitle className="text-base break-words">{goal.title}</CardTitle>
                      </div>
                      {goal.canEdit && (
                        <div className="flex items-center gap-1">
                          {goal.status !== 'archived' && (
                            <Button
                              variant="outline"
                              size="sm"
                              className="min-h-11"
                              onClick={() => openCheckinDialog(goal)}
                              data-testid={`project-goal-checkin-open-${goal.id}`}
                            >
                              {t('goals.checkinBtn')}
                            </Button>
                          )}
                          <Button
                            variant="outline"
                            size="sm"
                            className="min-h-11"
                            onClick={() => openEditDialog(goal)}
                            aria-label={`${t('goals.editGoal')} ${goal.title}`}
                            data-testid={`project-goal-edit-${goal.id}`}
                          >
                            <ProjectIcon name="edit" />
                          </Button>
                          <Button
                            variant="outline"
                            size="sm"
                            className="min-h-11 text-destructive"
                            onClick={() => setConfirmDelete(goal)}
                            aria-label={`${t('goals.deleteBtn')} ${goal.title}`}
                            data-testid={`project-goal-delete-${goal.id}`}
                          >
                            <ProjectIcon name="trash" />
                          </Button>
                        </div>
                      )}
                    </div>
                    {goal.description && (
                      <CardDescription className="text-xs whitespace-pre-wrap">{goal.description}</CardDescription>
                    )}
                    {goal.ownerName && (
                      <p className="text-xs text-muted-foreground">{t('goals.ownerName', { name: goal.ownerName })}</p>
                    )}
                    {goal.lastCheckinAt && (
                      <p className="text-xs text-muted-foreground" data-testid={`project-goal-last-checkin-${goal.id}`}>
                        {t('goals.checkinLastLabel', { date: f.date(goal.lastCheckinAt) })}
                        {goal.lastCheckinNote ? ` · ${goal.lastCheckinNote}` : ''}
                      </p>
                    )}
                  </CardHeader>

                  <CardContent className="space-y-3">
                    <div className="space-y-1.5">
                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                        <span className="font-medium text-foreground tabular-nums" data-testid={`project-goal-pct-${goal.id}`}>
                          {t('goals.progressValue', { pct: goal.computedProgressPct })}
                        </span>
                        <span className="text-muted-foreground tabular-nums" data-testid={`project-goal-meta-${goal.id}`}>
                          {renderProgressMeta(goal)}
                        </span>
                      </div>
                      <div
                        role="progressbar"
                        aria-valuenow={pctValue}
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-label={goal.title}
                        className="h-2 w-full overflow-hidden rounded-full bg-muted"
                      >
                        <div className="h-full rounded-full bg-primary transition-all" style={{ width: `${pctValue}%` }} />
                      </div>
                    </div>

                    {goal.hrAlignment && (() => {
                      const hrDriftPct = goal.hrAlignment.accessible
                        ? computeHrOkrDriftPct(goal.computedProgressPct, goal.hrAlignment.keyResultProgressPct)
                        : null;
                      return (
                        <div
                          className="flex flex-wrap items-center gap-1.5 rounded-md border border-border bg-muted/30 px-2.5 py-1.5 text-xs"
                          data-testid={`project-goal-hr-badge-${goal.id}`}
                        >
                          <ProjectIcon name="trendingUp" className="size-3.5 text-primary" />
                          {goal.hrAlignment.accessible ? (
                            <>
                              <span className="font-medium text-foreground">
                                {t('goals.hrLinkedPrefix', {
                                  title: goal.hrAlignment.keyResultTitle
                                    ? `${goal.hrAlignment.objectiveTitle ?? ''} / ${goal.hrAlignment.keyResultTitle} (${goal.hrAlignment.keyResultProgressPct ?? '0'}%)`
                                    : (goal.hrAlignment.objectiveTitle ?? ''),
                                })}
                              </span>
                              {hrDriftPct !== null && (
                                <Badge
                                  variant="outline"
                                  className="border-destructive/50 text-destructive tabular-nums"
                                  data-testid="project-goal-hr-drift-badge"
                                >
                                  {t('goals.hrDriftBadge', { delta: hrDriftPct })}
                                </Badge>
                              )}
                              {orgSlug && (
                                <a
                                  href={`/${encodeURIComponent(orgSlug)}/hr?tab=okr`}
                                  className="inline-flex items-center rounded px-1.5 py-0.5 font-medium text-primary underline-offset-4 hover:underline max-md:min-h-11"
                                  data-testid={`project-goal-open-hr-okr-${goal.id}`}
                                >
                                  {t('goals.openHrOkrLink')}
                                </a>
                              )}
                            </>
                          ) : (
                            <span className="italic text-muted-foreground">{t('goals.hrRestrictedBadge')}</span>
                          )}
                        </div>
                      );
                    })()}

                    {goal.parentGoalId === null && (
                      <div
                        className="space-y-2 border-t border-border pt-2.5"
                        data-testid={`project-goal-krs-${goal.id}`}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="text-xs font-medium text-muted-foreground">
                            {t('goals.krHeading')} ({childKrs.length})
                          </span>
                          {canAddKr ? (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              className="min-h-11"
                              onClick={() => openCreateDialog(goal)}
                              data-testid={`project-goal-add-kr-${goal.id}`}
                            >
                              <ProjectIcon name="plus" />
                              {t('goals.addKrBtn')}
                            </Button>
                          ) : goal.childGoalCount >= PROJECT_GOAL_MAX_ACTIVE_CHILDREN ? (
                            <span className="text-xs text-muted-foreground">{t('goals.krLimitReached')}</span>
                          ) : null}
                        </div>

                        {childKrs.length > 0 && (
                          <ul className="space-y-2" aria-label={t('goals.krHeading')}>
                            {childKrs.map((kr) => {
                              const krPct = clampProgressPct(kr.computedProgressPct);
                              const isLinkingKr = linkingGoalId === kr.id;
                              return (
                                <li
                                  key={kr.id}
                                  className="space-y-1.5 rounded-md border border-border/70 bg-muted/15 p-2.5"
                                  data-testid={`project-goal-kr-row-${kr.id}`}
                                >
                                  <div className="flex flex-wrap items-start justify-between gap-2">
                                    <div className="min-w-0 space-y-1">
                                      <div className="flex flex-wrap items-center gap-1.5">
                                        <span className="text-xs font-medium text-foreground break-words">
                                          {kr.title}
                                        </span>
                                        <GoalHealthBadge health={kr.health} testId={`project-goal-health-${kr.id}`} />
                                        {kr.staleCheckin && (
                                          <Badge
                                            variant="outline"
                                            className="border-destructive/50 text-destructive"
                                            data-testid={`project-goal-stale-${kr.id}`}
                                          >
                                            {t('goals.staleCheckinBadge')}
                                          </Badge>
                                        )}
                                      </div>
                                      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground tabular-nums">
                                        <span className="font-medium text-foreground" data-testid={`project-goal-pct-${kr.id}`}>
                                          {t('goals.progressValue', { pct: kr.computedProgressPct })}
                                        </span>
                                        <span data-testid={`project-goal-meta-${kr.id}`}>{renderProgressMeta(kr)}</span>
                                      </div>
                                    </div>

                                    <div className="flex flex-wrap items-center gap-1">
                                      {kr.canEdit && kr.status !== 'archived' && (
                                        <Button
                                          type="button"
                                          variant="outline"
                                          size="sm"
                                          className="min-h-11"
                                          onClick={() => openCheckinDialog(kr)}
                                          data-testid={`project-goal-checkin-open-${kr.id}`}
                                        >
                                          {t('goals.checkinBtn')}
                                        </Button>
                                      )}
                                      {kr.status !== 'archived' && canCreateGoals && (
                                        <Button
                                          type="button"
                                          variant="outline"
                                          size="sm"
                                          className="min-h-11"
                                          onClick={() => {
                                            setLinkingGoalId(isLinkingKr ? null : kr.id);
                                            setLinkProjectId('');
                                            setLinkMilestoneId('');
                                            setLinkTaskId('');
                                          }}
                                          aria-label={`${t('goals.linkTrigger')} ${kr.title}`}
                                          data-testid={`project-goal-link-toggle-${kr.id}`}
                                        >
                                          <ProjectIcon name="link" />
                                        </Button>
                                      )}
                                      {kr.canEdit && (
                                        <>
                                          <Button
                                            type="button"
                                            variant="outline"
                                            size="sm"
                                            className="min-h-11"
                                            onClick={() => openEditDialog(kr)}
                                            aria-label={`${t('goals.editKrTitle')} ${kr.title}`}
                                            data-testid={`project-goal-edit-${kr.id}`}
                                          >
                                            <ProjectIcon name="edit" />
                                          </Button>
                                          <Button
                                            type="button"
                                            variant="outline"
                                            size="sm"
                                            className="min-h-11 text-destructive"
                                            onClick={() => setConfirmDelete(kr)}
                                            aria-label={`${t('goals.deleteBtn')} ${kr.title}`}
                                            data-testid={`project-goal-delete-${kr.id}`}
                                          >
                                            <ProjectIcon name="trash" />
                                          </Button>
                                        </>
                                      )}
                                    </div>
                                  </div>

                                  <div
                                    role="progressbar"
                                    aria-valuenow={krPct}
                                    aria-valuemin={0}
                                    aria-valuemax={100}
                                    aria-label={kr.title}
                                    className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
                                  >
                                    <div className="h-full rounded-full bg-primary transition-all" style={{ width: `${krPct}%` }} />
                                  </div>

                                  {kr.links.length > 0 && (
                                    <ul className="flex flex-wrap gap-1" aria-label={t('goals.linksHeading')}>
                                      {kr.links.map((link) => {
                                        const label = goalLinkDisplayLabel(link);
                                        return (
                                          <li key={link.id}>
                                            <Badge
                                              variant="secondary"
                                              className="h-auto min-h-11 gap-1.5 py-1 pr-1 md:min-h-6 md:py-0.5"
                                              data-testid={`project-goal-link-chip-${link.id}`}
                                            >
                                              {orgSlug ? (
                                                <Link
                                                  to="/$slug/projects/$id"
                                                  params={{ slug: orgSlug, id: link.projectId }}
                                                  className="inline-flex max-md:min-h-11 items-center rounded-sm hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                                                >
                                                  {label}
                                                </Link>
                                              ) : (
                                                <span>{label}</span>
                                              )}
                                              {link.canUnlink && (
                                                <button
                                                  type="button"
                                                  onClick={() => unlinkGoal.mutate({ linkId: link.id, idempotencyKey: crypto.randomUUID() })}
                                                  disabled={unlinkGoal.isPending}
                                                  aria-label={t('goals.unlinkBtn', { name: label })}
                                                  className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-sm text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-6 md:min-w-6"
                                                  data-testid={`project-goal-unlink-${link.id}`}
                                                >
                                                  <ProjectIcon name="remove" className="size-3" />
                                                </button>
                                              )}
                                            </Badge>
                                          </li>
                                        );
                                      })}
                                    </ul>
                                  )}

                                  {isLinkingKr && renderLinkForm(kr.id)}
                                </li>
                              );
                            })}
                          </ul>
                        )}
                      </div>
                    )}

                    <div className="space-y-2 border-t border-border pt-2.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-xs font-medium text-muted-foreground">{t('goals.linksHeading')}</span>
                        {goal.status !== 'archived' && canCreateGoals && (
                          <Button
                            variant="outline"
                            size="sm"
                            className="min-h-11"
                            onClick={() => {
                              setLinkingGoalId(isLinkingThis ? null : goal.id);
                              setLinkProjectId('');
                              setLinkMilestoneId('');
                              setLinkTaskId('');
                            }}
                            data-testid={`project-goal-link-toggle-${goal.id}`}
                          >
                            <ProjectIcon name="link" />
                            {t('goals.linkTrigger')}
                          </Button>
                        )}
                      </div>

                      {goal.links.length === 0 ? (
                        <p className="text-xs text-muted-foreground">{t('goals.linksEmpty')}</p>
                      ) : (
                        <>
                          <ul className="flex flex-wrap gap-1.5" aria-label={t('goals.linksHeading')}>
                            {goal.links.map((link) => {
                              const label = goalLinkDisplayLabel(link);
                              return (
                                <li key={link.id}>
                                  <Badge
                                    variant="secondary"
                                    className="h-auto min-h-11 gap-1.5 py-1 pr-1 md:min-h-6 md:py-0.5"
                                    data-testid={`project-goal-link-chip-${link.id}`}
                                  >
                                    {orgSlug ? (
                                      <Link
                                        to="/$slug/projects/$id"
                                        params={{ slug: orgSlug, id: link.projectId }}
                                        className="inline-flex max-md:min-h-11 items-center rounded-sm hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                                        data-testid={`project-goal-link-nav-${link.id}`}
                                      >
                                        {label}
                                      </Link>
                                    ) : (
                                      <span>{label}</span>
                                    )}
                                    {link.canUnlink && (
                                      <button
                                        type="button"
                                        onClick={() => unlinkGoal.mutate({ linkId: link.id, idempotencyKey: crypto.randomUUID() })}
                                        disabled={unlinkGoal.isPending}
                                        aria-label={t('goals.unlinkBtn', { name: label })}
                                        className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-sm text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-6 md:min-w-6"
                                        data-testid={`project-goal-unlink-${link.id}`}
                                      >
                                        <ProjectIcon name="remove" className="size-3" />
                                      </button>
                                    )}
                                  </Badge>
                                </li>
                              );
                            })}
                          </ul>

                          <div className="pt-1">
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              aria-expanded={isExpanded}
                              className="min-h-11 px-2 text-xs text-muted-foreground hover:text-foreground"
                              onClick={() => {
                                setExpandedGoalIds((prev) => {
                                  const next = new Set(prev);
                                  if (next.has(goal.id)) next.delete(goal.id);
                                  else next.add(goal.id);
                                  return next;
                                });
                              }}
                              data-testid={`project-goal-breakdown-toggle-${goal.id}`}
                            >
                              <ProjectIcon name={isExpanded ? 'arrowUp' : 'arrowDown'} className="size-3.5" />
                              {isExpanded ? t('goals.breakdownHide') : t('goals.breakdownShow')}
                            </Button>
                          </div>

                          {isExpanded && (
                            <ProjectGoalLinksBreakdown
                              goalId={goal.id}
                              progressMode={goal.progressMode}
                              links={goal.links}
                              orgSlug={orgSlug}
                            />
                          )}
                        </>
                      )}

                      {isLinkingThis && renderLinkForm(goal.id)}
                    </div>
                  </CardContent>
                </Card>
              </li>
            );
          })}
        </ul>
      )}

      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent closeLabel={tc('close')} className="sm:max-w-lg" data-testid="project-goal-dialog">
          <DialogHeader>
            <DialogTitle>
              {editingGoal
                ? (isDialogForKr ? t('goals.editKrTitle') : t('goals.editGoal'))
                : (isDialogForKr ? t('goals.newKrTitle') : t('goals.newGoal'))}
            </DialogTitle>
            <DialogDescription>
              {parentObjectiveForDialog
                ? t('goals.krParentContext', { title: parentObjectiveForDialog.title })
                : t('goals.panelSubtitle')}
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={handleSubmitGoal} className="space-y-3">
            <div className="space-y-1">
              <Label htmlFor={titleInputId}>{t('goals.titleLabel')}</Label>
              <Input
                id={titleInputId}
                required
                maxLength={PROJECT_GOAL_TITLE_MAX}
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder={t('goals.titlePlaceholder')}
                className="min-h-11"
                data-testid="project-goal-title-input"
              />
            </div>

            <div className="space-y-1">
              <Label htmlFor={descInputId}>{t('goals.descLabel')}</Label>
              <Textarea
                id={descInputId}
                rows={2}
                maxLength={PROJECT_GOAL_DESCRIPTION_MAX}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder={t('goals.descPlaceholder')}
                data-testid="project-goal-description-input"
              />
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor={quarterInputId}>{t('goals.quarterLabel')}</Label>
                <GoalQuarterPicker
                  id={quarterInputId}
                  value={quarter}
                  onChange={setQuarter}
                />
              </div>

              <div className="space-y-1">
                <Label htmlFor={targetDateInputId}>{t('goals.targetDateLabel')}</Label>
                <div data-testid="project-goal-target-date-input">
                  <DateInput
                    id={targetDateInputId}
                    value={targetDate}
                    onChange={setTargetDate}
                    inputClassName="min-h-11"
                  />
                </div>
              </div>
            </div>

            <div className="grid gap-3 sm:grid-cols-3">
              <div className="space-y-1">
                <Label htmlFor={statusSelectId}>{t('goals.statusLabel')}</Label>
                <NativeSelect
                  id={statusSelectId}
                  value={status}
                  onChange={(e) => setStatus(e.target.value as ProjectGoalStatus)}
                  className="min-h-11"
                  data-testid="project-goal-status-select"
                >
                  {(editingGoal ? PROJECT_GOAL_STATUSES : PROJECT_GOAL_CREATE_STATUSES).map((s) => (
                    <NativeSelectOption key={s} value={s}>
                      {t(`goals.statuses.${s}`)}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>

              <div className="space-y-1">
                <Label htmlFor={healthSelectId}>{t('goals.healthLabel')}</Label>
                <NativeSelect
                  id={healthSelectId}
                  value={health}
                  onChange={(e) => setHealth(e.target.value as ProjectGoalHealth)}
                  className="min-h-11"
                  data-testid="project-goal-health-select"
                >
                  {PROJECT_GOAL_HEALTHS.map((h) => (
                    <NativeSelectOption key={h} value={h}>
                      {t(`goals.healths.${h}`)}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>

              <div className="space-y-1">
                <Label htmlFor={modeSelectId}>{t('goals.progressModeLabel')}</Label>
                <NativeSelect
                  id={modeSelectId}
                  value={progressMode}
                  onChange={(e) => setProgressMode(e.target.value as ProjectGoalProgressMode)}
                  className="min-h-11"
                  data-testid="project-goal-progress-mode-select"
                >
                  {availableProgressModes.map((m) => (
                    <NativeSelectOption key={m} value={m}>
                      {t(`goals.progressModes.${m}`)}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
            </div>

            {progressMode === 'metric' && (
              <div className="grid gap-3 rounded-lg border border-border bg-muted/20 p-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label htmlFor={metricTypeSelectId}>{t('goals.metricTypeLabel')}</Label>
                  <NativeSelect
                    id={metricTypeSelectId}
                    value={metricType}
                    onChange={(e) => setMetricType(e.target.value as ProjectGoalMetricType)}
                    className="min-h-11"
                    data-testid="project-goal-metric-type-select"
                  >
                    {PROJECT_GOAL_METRIC_TYPES.map((mt) => (
                      <NativeSelectOption key={mt} value={mt}>
                        {t(`goals.metricTypes.${mt}`)}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>

                <div className="space-y-1">
                  <Label htmlFor={unitInputId}>{t('goals.metricUnitLabel')}</Label>
                  <Input
                    id={unitInputId}
                    maxLength={PROJECT_GOAL_UNIT_MAX}
                    value={unit}
                    onChange={(e) => setUnit(e.target.value)}
                    placeholder={t('goals.metricUnitPlaceholder')}
                    className="min-h-11"
                    data-testid="project-goal-unit-input"
                  />
                </div>

                <div className="space-y-1">
                  <Label htmlFor={targetValueInputId}>{t('goals.metricTargetLabel')}</Label>
                  <Input
                    id={targetValueInputId}
                    type="number"
                    step="0.0001"
                    value={targetValue}
                    onChange={(e) => setTargetValue(e.target.value)}
                    className="min-h-11 tabular-nums"
                    data-testid="project-goal-target-value-input"
                  />
                </div>

                <div className="space-y-1">
                  <Label htmlFor={currentValueInputId}>{t('goals.metricCurrentLabel')}</Label>
                  <Input
                    id={currentValueInputId}
                    type="number"
                    step="0.0001"
                    value={currentValue}
                    onChange={(e) => setCurrentValue(e.target.value)}
                    className="min-h-11 tabular-nums"
                    data-testid="project-goal-current-value-input"
                  />
                </div>
              </div>
            )}

            {progressMode === 'manual' && (
              <div className="space-y-1">
                <Label htmlFor={manualPctInputId}>{t('goals.manualPctLabel')}</Label>
                <Input
                  id={manualPctInputId}
                  type="number"
                  min={0}
                  max={100}
                  step="0.01"
                  value={manualProgressPct}
                  onChange={(e) => setManualProgressPct(e.target.value)}
                  className="min-h-11"
                  data-testid="project-goal-manual-pct-input"
                />
              </div>
            )}

            <GoalOwnerSelectField
              ownerUserId={ownerUserId}
              onChange={setOwnerUserId}
              canReassign={editingGoal === null || editingGoal.canReassignOwner}
              members={members}
              fallbackOwnerLabel={editingGoal?.ownerName ?? null}
            />

            {hrAvailable && (
              <div className="space-y-2 rounded-lg border border-border bg-muted/25 p-3">
                <p className="text-xs font-medium text-foreground">{t('goals.hrSectionLabel')}</p>
                <div className="space-y-1">
                  <Label htmlFor={hrObjSelectId} className="text-xs">
                    {t('goals.hrObjectiveLabel')}
                  </Label>
                  <NativeSelect
                    id={hrObjSelectId}
                    value={hrOkrObjectiveId}
                    onChange={(e) => {
                      setHrOkrObjectiveId(e.target.value);
                      setHrOkrKeyResultId('');
                    }}
                    className="min-h-11"
                    data-testid="project-goal-hr-objective-select"
                  >
                    <NativeSelectOption value="">{t('goals.hrObjectiveNone')}</NativeSelectOption>
                    {editingGoal?.hrOkrObjectiveId &&
                      !hrObjectives.some((o) => o.id === editingGoal.hrOkrObjectiveId) && (
                        <NativeSelectOption value={editingGoal.hrOkrObjectiveId}>
                          {editingGoal.hrAlignment?.accessible
                            ? (editingGoal.hrAlignment.objectiveTitle ?? editingGoal.hrOkrObjectiveId)
                            : t('goals.hrRestrictedBadge')}
                        </NativeSelectOption>
                      )}
                    {hrObjectives.map((obj) => (
                      <NativeSelectOption key={obj.id} value={obj.id}>
                        {obj.quarter} · {obj.title} ({obj.progressPct}%)
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>

                {((selectedHrObjective && selectedHrObjective.keyResults.length > 0) ||
                  (editingGoal?.hrOkrObjectiveId === hrOkrObjectiveId && Boolean(editingGoal.hrOkrKeyResultId))) && (
                  <div className="space-y-1">
                    <Label htmlFor={hrKrSelectId} className="text-xs">
                      {t('goals.hrKrLabel')}
                    </Label>
                    <NativeSelect
                      id={hrKrSelectId}
                      value={hrOkrKeyResultId}
                      onChange={(e) => setHrOkrKeyResultId(e.target.value)}
                      className="min-h-11"
                      data-testid="project-goal-hr-kr-select"
                    >
                      <NativeSelectOption value="">{t('goals.hrKrNone')}</NativeSelectOption>
                      {editingGoal?.hrOkrObjectiveId === hrOkrObjectiveId &&
                        editingGoal.hrOkrKeyResultId &&
                        !selectedHrObjective?.keyResults.some((k) => k.id === editingGoal.hrOkrKeyResultId) && (
                          <NativeSelectOption value={editingGoal.hrOkrKeyResultId}>
                            {editingGoal.hrAlignment?.accessible
                              ? (editingGoal.hrAlignment.keyResultTitle ?? editingGoal.hrOkrKeyResultId)
                              : t('goals.hrRestrictedBadge')}
                          </NativeSelectOption>
                        )}
                      {selectedHrObjective?.keyResults.map((kr) => (
                        <NativeSelectOption key={kr.id} value={kr.id}>
                          {kr.title} ({kr.progressPct}%)
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  </div>
                )}
              </div>
            )}

            {formValidationError && <ErrorText>{formValidationError}</ErrorText>}
            {activeError && <ErrorText>{errorMessage(activeError)}</ErrorText>}

            <DialogFooter>
              <Button type="button" variant="outline" className="min-h-11" onClick={() => setDialogOpen(false)}>
                {t('goals.cancelBtn')}
              </Button>
              <Button
                type="submit"
                className="min-h-11"
                disabled={createGoal.isPending || updateGoal.isPending}
                data-testid="project-goal-submit"
              >
                {editingGoal ? t('goals.saveSubmit') : t('goals.createSubmit')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <ProjectGoalCheckinDialog
        goal={checkinGoal}
        orgSlug={orgSlug}
        onClose={() => setCheckinState(null)}
        onGoalUpdated={(nextGoal) => setCheckinState({ slug: orgSlug ?? '', goal: nextGoal })}
      />

      <ConfirmDialog
        open={confirmDelete !== null}
        onOpenChange={(next) => {
          if (!next) setConfirmDelete(null);
        }}
        destructive
        disabled={deleteGoal.isPending}
        title={t('goals.deleteTitle')}
        description={t('goals.deleteDesc')}
        confirm={t('goals.deleteBtn')}
        onConfirm={() => {
          if (!confirmDelete) return;
          deleteGoal.mutate({ goalId: confirmDelete.id, idempotencyKey: crypto.randomUUID() });
        }}
      />
    </div>
  );
}

function GoalAlignmentSelector({
  projectId,
  milestoneId,
  alignedGoals,
  canManage,
  badgePrefix,
  unlinkPrefix,
  selectTestId,
  submitTestId,
  placeholderText,
  submitText,
  groupLabel,
  emptyHint,
}: {
  projectId: string;
  milestoneId: string | null;
  alignedGoals: readonly ProjectGoalAlignmentBadge[];
  canManage: boolean;
  badgePrefix: string;
  unlinkPrefix: string;
  selectTestId: string;
  submitTestId: string;
  placeholderText: string;
  submitText: string;
  groupLabel: string;
  emptyHint: string;
}) {
  const t = useTranslations('projects');
  const selectId = useId();
  const [selectedGoalId, setSelectedGoalId] = useState('');

  const goalsListQuery = useQuery({
    ...orpc.projects.goal.list.queryOptions({ input: { includeArchived: false, includeHrOptions: false } }),
    enabled: canManage,
  });

  const linkMutation = useMutation(
    orpc.projects.goal.link.mutationOptions({
      onSuccess: async () => {
        setSelectedGoalId('');
        await invalidateGoalQueries();
      },
    }),
  );

  const unlinkMutation = useMutation(
    orpc.projects.goal.unlink.mutationOptions({
      onSuccess: async () => {
        await invalidateGoalQueries();
      },
    }),
  );

  const linkedGoalIds = new Set(alignedGoals.map((g) => g.id));
  const linkableGoals = (goalsListQuery.data?.goals ?? []).filter((g) => !linkedGoalIds.has(g.id));

  return (
    <div className="flex flex-wrap items-center gap-2" aria-label={groupLabel}>
      {alignedGoals.map((goal) => (
        <Badge
          key={goal.linkId}
          variant="outline"
          className="h-auto min-h-11 gap-1.5 border-primary/40 bg-primary/5 py-1 pr-1 text-foreground md:min-h-6 md:py-0.5"
          data-testid={`${badgePrefix}-${goal.id}`}
        >
          <ProjectIcon name="target" className="size-3 text-primary" />
          <span className="max-w-44 truncate">{goal.title}</span>
          <span className="tabular-nums text-muted-foreground">{goal.computedProgressPct}%</span>
          {canManage && (
            <button
              type="button"
              disabled={unlinkMutation.isPending}
              onClick={() => unlinkMutation.mutate({ linkId: goal.linkId, idempotencyKey: crypto.randomUUID() })}
              aria-label={t('goals.unlinkBtn', { name: goal.title })}
              className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-sm text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-6 md:min-w-6"
              data-testid={`${unlinkPrefix}-${goal.id}`}
            >
              <ProjectIcon name="remove" className="size-3" />
            </button>
          )}
        </Badge>
      ))}

      {canManage && (
        <div className="flex flex-wrap items-center gap-1.5">
          {linkableGoals.length > 0 ? (
            <>
              <Label htmlFor={selectId} className="sr-only">
                {groupLabel}
              </Label>
              <NativeSelect
                id={selectId}
                value={selectedGoalId}
                onChange={(e) => setSelectedGoalId(e.target.value)}
                className="min-h-11 max-w-52 text-xs"
                data-testid={selectTestId}
              >
                <NativeSelectOption value="">{placeholderText}</NativeSelectOption>
                {linkableGoals.map((g) => (
                  <NativeSelectOption key={g.id} value={g.id}>
                    {g.quarter ? `${g.quarter} · ${g.title}` : g.title}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11"
                disabled={!selectedGoalId || linkMutation.isPending}
                onClick={() => {
                  if (!selectedGoalId) return;
                  linkMutation.mutate({
                    goalId: selectedGoalId,
                    projectId,
                    milestoneId,
                    idempotencyKey: crypto.randomUUID(),
                  });
                }}
                data-testid={submitTestId}
              >
                <ProjectIcon name="link" />
                {submitText}
              </Button>
            </>
          ) : alignedGoals.length === 0 ? (
            <span className="text-xs text-muted-foreground">{emptyHint}</span>
          ) : null}
        </div>
      )}

      {linkMutation.error ? <ErrorText>{errorMessage(linkMutation.error)}</ErrorText> : null}
      {unlinkMutation.error ? <ErrorText>{errorMessage(unlinkMutation.error)}</ErrorText> : null}
    </div>
  );
}

export function ProjectHeaderGoalAlignment({
  projectId,
  alignedGoals,
  goalsEnabled,
  canManage,
}: {
  projectId: string;
  alignedGoals: readonly ProjectGoalAlignmentBadge[];
  goalsEnabled: boolean;
  canManage: boolean;
}) {
  const t = useTranslations('projects');
  if (!goalsEnabled) return null;
  return (
    <div className="flex flex-wrap items-center gap-2" data-testid="project-header-goal-alignment">
      <GoalAlignmentSelector
        projectId={projectId}
        milestoneId={null}
        alignedGoals={alignedGoals}
        canManage={canManage}
        badgePrefix="project-header-goal-badge"
        unlinkPrefix="project-header-goal-unlink"
        selectTestId="project-header-goal-link-select"
        submitTestId="project-header-goal-link-submit"
        placeholderText={t('goals.headerGoalPlaceholder')}
        submitText={t('goals.headerLinkGoalBtn')}
        groupLabel={t('goals.headerGoalsLabel')}
        emptyHint={t('goals.noGoalsAvailable')}
      />
    </div>
  );
}

export function MilestoneGoalAlignment({
  projectId,
  milestone,
  goalsEnabled,
  canManage,
}: {
  projectId: string;
  milestone: ProjectMilestone;
  goalsEnabled: boolean;
  canManage: boolean;
}) {
  const t = useTranslations('projects');
  if (!goalsEnabled) return null;
  const editable = canManage && milestone.status !== 'archived';
  return (
    <div className="border-t border-border/60 pt-2" data-testid={`milestone-goal-alignment-${milestone.id}`}>
      <GoalAlignmentSelector
        projectId={projectId}
        milestoneId={milestone.id}
        alignedGoals={milestone.goals ?? []}
        canManage={editable}
        badgePrefix={`milestone-goal-badge-${milestone.id}`}
        unlinkPrefix={`milestone-goal-unlink-${milestone.id}`}
        selectTestId={`milestone-goal-link-select-${milestone.id}`}
        submitTestId={`milestone-goal-link-submit-${milestone.id}`}
        placeholderText={t('goals.milestoneLinkPlaceholder')}
        submitText={t('goals.milestoneLinkBtn')}
        groupLabel={t('goals.milestoneGoalsLabel')}
        emptyHint={t('goals.noGoalsAvailable')}
      />
    </div>
  );
}
