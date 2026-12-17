// SPDX-License-Identifier: AGPL-3.0-only
// On-demand audience-aware weekly status card for a project (#2597, #2609, Wave 25 Slice 3 #9542):
// unites Delivery Progress, aligned OKRs, and Budget/Margin Health with strict server-side client redaction,
// deterministic AI-off fallback, and human-approved Note, Email, and 1-click Client Portal draft handoffs.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useId, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  NOTE_TITLE_MAX,
  PROJECT_WEEKLY_STATUS_SUMMARY_MAX,
  type ProjectBudgetStatus,
  type ProjectPortalLinkListResult,
  type ProjectVisibility,
  type ProjectWeeklyStatus as ProjectWeeklyStatusData,
  type ProjectWeeklyStatusAudience,
  type ProjectWeeklyStatusBudgetHealth,
  type ProjectWeeklyStatusGoal,
  type ProjectWeeklyStatusSendMailResult,
  type ProjectWeeklyStatusTask,
} from '@ludy/kernel-contract';
import { Decimal, money } from '@ludy/l10n-vn';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Textarea } from '@ludy/ui/components/textarea';
import { useFormat, useLocaleSetting } from '../i18n/provider.tsx';
import { taskDueDay } from '../lib/agents.ts';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { createOrgScopedKeepPreviousData, getCacheEpoch } from '../lib/cache-epoch.ts';
import { isSameOrgContext, readLiveOrgSlug } from '../lib/notes-cache-guard.ts';
import { installedModules } from '../lib/org-modules.ts';
import { COLUMN_COLOR_DOT_CLASS, projectWeeklyStatusQueryKey } from '../lib/projects.ts';
import { formatDecimalHours, formatDecimalMoney, formatSignedDecimalMoney } from '../lib/projects-time.ts';
import { taskTitleText } from '../lib/task-title.ts';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { ErrorText } from './ui.tsx';

export interface WeeklyStatusDraftState {
  title: string;
  body: string;
  aiUnedited: boolean;
  aiOrigin?: boolean | undefined;
}

export function weeklyStatusShareSuccessKey(
  projectVisibility?: ProjectVisibility,
): 'composer.sharedPrivateSuccess' | 'composer.sharedSuccess' {
  return projectVisibility === 'private' ? 'composer.sharedPrivateSuccess' : 'composer.sharedSuccess';
}

function truncateByCodePoint(value: string, max: number): string {
  const chars = Array.from(value);
  return (chars.length <= max ? value : chars.slice(0, max).join('')).trim();
}

export function buildWeeklyStatusDraftSeed(
  data: ProjectWeeklyStatusData,
  formatDate: (value: string) => string,
  copy: {
    defaultTitle: (values: { project: string; from: string; to: string }) => string;
    deterministicBody: (values: {
      from: string;
      to: string;
      done: string;
      overdue: string;
      waiting: string;
      nextFrom: string;
      nextTo: string;
      nextDue: string;
    }) => string;
  },
): WeeklyStatusDraftState {
  const from = formatDate(data.window.from);
  const to = formatDate(data.window.to);
  const nextFrom = formatDate(data.window.nextFrom);
  const nextTo = formatDate(data.window.nextTo);
  const title = truncateByCodePoint(
    copy.defaultTitle({
      project: data.project.name,
      from,
      to,
    }),
    NOTE_TITLE_MAX,
  );
  if (data.ai === 'used' && data.sentences.length > 0) {
    return {
      title,
      body: data.sentences.join(' '),
      aiUnedited: true,
      aiOrigin: true,
    };
  }
  const serverDeterministic = data.deterministicSummary?.trim();
  if (serverDeterministic) {
    return {
      title,
      body: serverDeterministic,
      aiUnedited: false,
      aiOrigin: false,
    };
  }
  return {
    title,
    body: copy.deterministicBody({
      from,
      to,
      done: String(data.counts.doneThisWeek),
      overdue: String(data.counts.overdue),
      waiting: String(data.counts.waiting),
      nextFrom,
      nextTo,
      nextDue: String(data.counts.dueNextWeek),
    }),
    aiUnedited: false,
    aiOrigin: false,
  };
}

export function updateWeeklyStatusDraftBody(draft: WeeklyStatusDraftState, body: string): WeeklyStatusDraftState {
  return {
    title: draft.title,
    body,
    aiUnedited: false,
    aiOrigin: draft.aiOrigin ?? draft.aiUnedited,
  };
}

function isNotesModuleEnabled(): boolean {
  try {
    return installedModules().includes('notes');
  } catch {
    return true;
  }
}

function hasPortalClient(): boolean {
  const projectsClient = (client as { projects?: { portal?: { linkList?: unknown; updateSaveDraft?: unknown } } } | undefined)?.projects;
  return typeof projectsClient?.portal?.linkList === 'function' && typeof projectsClient?.portal?.updateSaveDraft === 'function';
}

function budgetBadgeVariant(status: ProjectBudgetStatus): 'destructive' | 'warning' | 'success' | 'outline' {
  if (status === 'over_100') return 'destructive';
  if (status === 'warning_80') return 'warning';
  if (status === 'healthy') return 'success';
  return 'outline';
}

function budgetStatusKey(status: ProjectBudgetStatus): 'budgetFields.statusOver' | 'budgetFields.statusWarning' | 'budgetFields.statusHealthy' {
  if (status === 'over_100') return 'budgetFields.statusOver';
  if (status === 'warning_80') return 'budgetFields.statusWarning';
  return 'budgetFields.statusHealthy';
}

function marginBadgeVariant(status: ProjectWeeklyStatusBudgetHealth['marginStatus']): 'destructive' | 'warning' | 'success' | 'outline' {
  if (status === 'negative') return 'destructive';
  if (status === 'thin') return 'warning';
  if (status === 'healthy') return 'success';
  return 'outline';
}

function getExecutiveBudgetHealth(
  audience: ProjectWeeklyStatusAudience,
  canManage: boolean,
  budgetHealth: ProjectWeeklyStatusBudgetHealth | undefined,
): (ProjectWeeklyStatusBudgetHealth & { totalActualCostAmount: string }) | null {
  if (audience !== 'executive' || !canManage || !budgetHealth) return null;
  if (budgetHealth.hasCostData === false) return null;
  if (typeof budgetHealth.totalActualCostAmount !== 'string') return null;
  return budgetHealth as ProjectWeeklyStatusBudgetHealth & { totalActualCostAmount: string };
}

function averageGoalProgressPct(goals: readonly ProjectWeeklyStatusGoal[]): string {
  if (goals.length === 0) return '0';
  if (goals.length === 1) return goals[0]!.computedProgressPct;
  let sum = new Decimal(0);
  for (const goal of goals) {
    try {
      sum = sum.plus(money(goal.computedProgressPct));
    } catch {
      // Ignore malformed progress strings defensively.
    }
  }
  return sum.dividedBy(goals.length).toDecimalPlaces(1, Decimal.ROUND_HALF_UP).toFixed(1);
}

type BucketKey = 'doneThisWeek' | 'overdue' | 'waiting' | 'dueNextWeek';

const BUCKET_KEYS: readonly BucketKey[] = ['doneThisWeek', 'overdue', 'waiting', 'dueNextWeek'];

export { projectWeeklyStatusQueryKey };

function bucketTestId(key: BucketKey): string {
  if (key === 'doneThisWeek') return 'weekly-count-done';
  if (key === 'overdue') return 'weekly-count-overdue';
  if (key === 'waiting') return 'weekly-count-waiting';
  return 'weekly-count-next';
}

function WeeklyBucketList({
  bucketKey,
  tasks,
  title,
  commentLabel,
  formatDate,
  dueLabel,
}: {
  bucketKey: BucketKey;
  tasks: readonly ProjectWeeklyStatusTask[];
  title: string;
  commentLabel: (count: number) => string;
  formatDate: (value: string | null | undefined) => string;
  dueLabel: (date: string) => string;
}) {
  if (tasks.length === 0) return null;
  return (
    <div className="space-y-1.5" data-testid={`weekly-bucket-${bucketKey}`}>
      <h3 className="text-xs font-medium text-muted-foreground">{title}</h3>
      <ul className="space-y-1.5">
        {tasks.map((task) => (
          <li
            key={task.id}
            className="flex flex-col gap-0.5 rounded-md border border-border bg-background px-2.5 py-2 text-xs"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium text-foreground">{taskTitleText(task)}</span>
              <div className="flex flex-wrap items-center gap-2 text-subtle-foreground tabular-nums">
                {task.due && <span>{dueLabel(formatDate(task.due))}</span>}
                {task.commentCount > 0 && <span>{commentLabel(task.commentCount)}</span>}
              </div>
            </div>
            {task.latestComment && (
              <p className="line-clamp-2 text-subtle-foreground">{task.latestComment}</p>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

export function ProjectWeeklyStatus({
  slug,
  projectId,
  projectStatus,
  projectVisibility,
  canManage = false,
  otherMemberCount,
  notesEnabled,
  defaultOpen = false,
  defaultComposerOpen = false,
  defaultAudience = 'executive',
  open: controlledOpen,
  onOpenChange,
  hideTrigger = false,
}: {
  slug: string;
  projectId: string;
  projectStatus?: string | undefined;
  projectVisibility?: ProjectVisibility | undefined;
  canManage?: boolean | undefined;
  otherMemberCount?: number | undefined;
  notesEnabled?: boolean | undefined;
  defaultOpen?: boolean | undefined;
  defaultComposerOpen?: boolean | undefined;
  defaultAudience?: ProjectWeeklyStatusAudience | undefined;
  open?: boolean | undefined;
  onOpenChange?: ((open: boolean) => void) | undefined;
  hideTrigger?: boolean | undefined;
}) {
  const t = useTranslations('projects.weeklyStatus');
  const tProjects = useTranslations('projects');
  const f = useFormat();
  const { locale } = useLocaleSetting();
  const language: 'vi' | 'en' = locale === 'en' ? 'en' : 'vi';
  const titleInputId = useId();
  const bodyInputId = useId();
  const portalLinkSelectId = useId();

  const activeSlugRef = useRef(slug);
  activeSlugRef.current = slug;

  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen);
  const open = controlledOpen ?? uncontrolledOpen;
  const setOpen = (next: boolean) => {
    if (controlledOpen === undefined) setUncontrolledOpen(next);
    onOpenChange?.(next);
  };
  const [audience, setAudience] = useState<ProjectWeeklyStatusAudience>(defaultAudience);
  const [composerOpen, setComposerOpen] = useState(defaultComposerOpen);
  const [draft, setDraft] = useState<WeeklyStatusDraftState | null>(null);
  const [shareResult, setShareResult] = useState<{ noteId: string } | null>(null);
  const [mailResult, setMailResult] = useState<ProjectWeeklyStatusSendMailResult | null>(null);
  const [portalDraftResult, setPortalDraftResult] = useState<{ updateId: string; linkLabel: string } | null>(null);
  const [portalSwitchNotice, setPortalSwitchNotice] = useState(false);
  const [selectedPortalLinkId, setSelectedPortalLinkId] = useState('');

  const shareKeyRef = useRef<string>(crypto.randomUUID());
  const mailKeyRef = useRef<string>(crypto.randomUUID());
  const portalDraftKeyRef = useRef<string>(crypto.randomUUID());

  const orgScopedKeepPrevious = useMemo(
    () => createOrgScopedKeepPreviousData(queryClient, slug, readLiveOrgSlug),
    [slug],
  );

  const weekly = useQuery<ProjectWeeklyStatusData>({
    queryKey: projectWeeklyStatusQueryKey(slug, projectId, language, audience),
    queryFn: () => client.projects.weeklyStatus({ projectId, language, audience }),
    // Never retain executive financial data as placeholder while switching to client mode.
    placeholderData: (previousData, previousQuery) => {
      if (!previousData) return undefined;
      const prevAudience = previousData.audience ?? 'executive';
      if (prevAudience !== audience) return undefined;
      return orgScopedKeepPrevious(previousData, previousQuery);
    },
    enabled: open,
    staleTime: 60 * 1000,
    gcTime: 30 * 60 * 1000,
    refetchOnWindowFocus: false,
    retry: false,
  });

  const portalQueryEnabled =
    open &&
    composerOpen &&
    canManage &&
    projectStatus !== 'archived' &&
    weekly.data?.project.status !== 'archived' &&
    hasPortalClient();

  const portalLinkListQueryKey = useMemo(() => {
    const portalApi = (orpc as {
      projects?: { portal?: { linkList?: { queryOptions?: (opts: { input: { projectId: string } }) => { queryKey: readonly unknown[] } } } };
    } | undefined)?.projects?.portal;
    if (typeof portalApi?.linkList?.queryOptions === 'function') {
      return portalApi.linkList.queryOptions({ input: { projectId } }).queryKey;
    }
    return ['projects', 'portal', 'linkList', slug, projectId] as const;
  }, [projectId, slug]);

  const portalLinksQuery = useQuery<ProjectPortalLinkListResult>({
    queryKey: portalLinkListQueryKey,
    queryFn: () => client.projects.portal.linkList({ projectId }),
    enabled: portalQueryEnabled,
    staleTime: 30 * 1000,
    refetchOnWindowFocus: false,
    retry: false,
  });

  const livePortalLinks = useMemo(
    () => (portalLinksQuery.data?.links ?? []).filter((link) => link.state === 'live' && link.canManage),
    [portalLinksQuery.data?.links],
  );

  const shareNote = useMutation({
    mutationFn: (vars: {
      title: string;
      body: string;
      tainted: boolean;
      idempotencyKey: string;
      originSlug: string;
      originEpoch: number;
    }) =>
      client.projects.weeklyStatusShareNote({
        projectId,
        title: vars.title,
        body: vars.body,
        tainted: vars.tainted,
        idempotencyKey: vars.idempotencyKey,
      }),
    onSuccess: (res, vars) => {
      if (!isSameOrgContext(vars.originSlug, activeSlugRef) || getCacheEpoch(queryClient) !== vars.originEpoch) {
        return;
      }
      shareKeyRef.current = crypto.randomUUID();
      setShareResult(res);
      const notesApi = (orpc as { notes?: { key?: () => unknown[] } } | undefined)?.notes;
      void queryClient.invalidateQueries({
        queryKey: typeof notesApi?.key === 'function' ? notesApi.key() : ['notes'],
      });
    },
  });

  const sendMail = useMutation({
    mutationFn: (vars: {
      subject: string;
      summary: string;
      language: 'vi' | 'en';
      audience: ProjectWeeklyStatusAudience;
      tainted: boolean;
      idempotencyKey: string;
      originSlug: string;
      originEpoch: number;
    }) =>
      client.projects.weeklyStatusSendMail({
        projectId,
        subject: vars.subject,
        summary: vars.summary,
        language: vars.language,
        audience: vars.audience,
        tainted: vars.tainted,
        confirmed: true,
        idempotencyKey: vars.idempotencyKey,
      }),
    onSuccess: (res, vars) => {
      if (!isSameOrgContext(vars.originSlug, activeSlugRef) || getCacheEpoch(queryClient) !== vars.originEpoch) {
        return;
      }
      mailKeyRef.current = crypto.randomUUID();
      setMailResult(res);
    },
  });

  const savePortalDraft = useMutation({
    mutationFn: (vars: {
      portalLinkId: string;
      linkLabel: string;
      title: string;
      bodyMd: string;
      aiAssisted: boolean;
      idempotencyKey: string;
      originSlug: string;
      originEpoch: number;
    }) =>
      client.projects.portal.updateSaveDraft({
        portalLinkId: vars.portalLinkId,
        title: vars.title,
        bodyMd: vars.bodyMd,
        aiAssisted: vars.aiAssisted,
        idempotencyKey: vars.idempotencyKey,
      }),
    onSuccess: (res, vars) => {
      if (!isSameOrgContext(vars.originSlug, activeSlugRef) || getCacheEpoch(queryClient) !== vars.originEpoch) {
        return;
      }
      portalDraftKeyRef.current = crypto.randomUUID();
      setPortalDraftResult({ updateId: res.update.id, linkLabel: vars.linkLabel });
      setPortalSwitchNotice(false);
      const portalApi = (orpc as { projects?: { portal?: { key?: () => unknown[] } } } | undefined)?.projects?.portal;
      void queryClient.invalidateQueries({
        queryKey: typeof portalApi?.key === 'function' ? portalApi.key() : ['projects', 'portal'],
      });
    },
  });

  const handleAudienceChange = (next: ProjectWeeklyStatusAudience) => {
    if (next === audience) return;
    setAudience(next);
    setDraft(null);
    setShareResult(null);
    setMailResult(null);
    setPortalDraftResult(null);
    setPortalSwitchNotice(false);
    shareNote.reset();
    sendMail.reset();
    savePortalDraft.reset();
    shareKeyRef.current = crypto.randomUUID();
    mailKeyRef.current = crypto.randomUUID();
    portalDraftKeyRef.current = crypto.randomUUID();
  };

  if (!open) {
    if (hideTrigger) return null;
    return (
      <div className="flex justify-start" data-testid="project-weekly-status-trigger">
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="min-h-11 sm:min-h-8"
          onClick={() => setOpen(true)}
          data-testid="project-weekly-status-button"
        >
          <ProjectIcon name="calendar" />
          {t('ask')}
        </Button>
      </div>
    );
  }

  const data = weekly.data;
  const effectiveAudience: ProjectWeeklyStatusAudience = data?.audience ?? audience;
  const executiveBudget = getExecutiveBudgetHealth(effectiveAudience, canManage, data?.budgetHealth);

  return (
    <Card className="block border-border bg-card p-4" data-testid="project-weekly-status-card" data-audience={effectiveAudience}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-sm font-semibold text-foreground">{t('title')}</h2>
          {data && (
            <span className="text-xs text-subtle-foreground tabular-nums">
              {t('window', { from: f.date(data.window.from), to: f.date(data.window.to) })}
            </span>
          )}
          {data?.ai === 'used' && (
            <Badge variant="proposal" data-testid="project-weekly-status-ai-badge">
              {t('aiBadge')}
            </Badge>
          )}
          {effectiveAudience === 'client' && (
            <Badge variant="outline" data-testid="project-weekly-status-client-redaction-badge">
              {t('audience.clientRedactionBadge')}
            </Badge>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="min-h-11 sm:min-h-8"
            loading={weekly.isFetching}
            onClick={() => void weekly.refetch()}
            data-testid="project-weekly-status-refresh"
          >
            {t('refresh')}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="min-h-11 sm:min-h-8"
            onClick={() => setOpen(false)}
            aria-label={t('close')}
            data-testid="project-weekly-status-close"
          >
            <NavIcon name="close" />
            {t('close')}
          </Button>
        </div>
      </div>

      <div
        className="mt-3 flex flex-wrap items-center gap-2"
        role="group"
        aria-label={t('audience.label')}
        data-testid="project-weekly-status-audience-switcher"
      >
        <Button
          type="button"
          size="sm"
          variant={audience === 'executive' ? 'default' : 'outline'}
          className="min-h-11 sm:min-h-8"
          aria-pressed={audience === 'executive'}
          onClick={() => handleAudienceChange('executive')}
          data-testid="project-weekly-status-audience-executive"
        >
          {t('audience.executive')}
        </Button>
        <Button
          type="button"
          size="sm"
          variant={audience === 'client' ? 'default' : 'outline'}
          className="min-h-11 sm:min-h-8"
          aria-pressed={audience === 'client'}
          onClick={() => handleAudienceChange('client')}
          data-testid="project-weekly-status-audience-client"
        >
          {t('audience.client')}
        </Button>
      </div>

      {weekly.isPending && !data && (
        <div aria-busy="true" className="mt-3 h-24 animate-pulse rounded-lg border border-border bg-muted/40 motion-reduce:animate-none">
          <span className="sr-only">{t('loading')}</span>
        </div>
      )}

      {weekly.isError && !data && (
        <Alert className="mt-3 border-destructive/30 bg-destructive/10" data-testid="project-weekly-status-error">
          <NavIcon name="info" className="text-destructive" />
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2 text-xs text-foreground">
            <span>{errorMessage(weekly.error) || t('loadError')}</span>
            <Button type="button" variant="outline" size="xs" className="min-h-11 sm:min-h-7" onClick={() => void weekly.refetch()}>
              {t('retry')}
            </Button>
          </AlertDescription>
        </Alert>
      )}

      {data && (
        <div className="mt-3 space-y-4">
          <div className="flex flex-wrap items-center gap-2" data-testid="project-weekly-status-summary-strip">
            <Badge variant="outline" className="h-auto py-1 text-xs tabular-nums" data-testid="weekly-strip-delivery">
              {t('strip.delivery', {
                done: f.number(data.counts.doneThisWeek),
                overdue: f.number(data.counts.overdue),
                waiting: f.number(data.counts.waiting),
              })}
            </Badge>

            {data.goals && data.goals.length > 0 && (
              <Badge variant="outline" className="h-auto py-1 text-xs tabular-nums" data-testid="weekly-strip-okrs">
                {data.goals.length === 1
                  ? t('strip.okrs', {
                      count: '1',
                      pct: formatDecimalMoney(data.goals[0]!.computedProgressPct, language),
                    })
                  : t('strip.okrsAvg', {
                      count: String(data.goals.length),
                      pct: formatDecimalMoney(averageGoalProgressPct(data.goals), language),
                    })}
              </Badge>
            )}

            {data.budgetHealth?.hasBudget && (
              <Badge
                variant={budgetBadgeVariant(data.budgetHealth.status)}
                className="h-auto py-1 text-xs tabular-nums"
                data-testid="weekly-strip-budget"
              >
                {data.budgetHealth.burnPct !== null
                  ? t('strip.budgetPct', { pct: formatDecimalMoney(data.budgetHealth.burnPct, language) })
                  : data.budgetHealth.budgetHours !== null
                    ? t('strip.budgetHours', {
                        used: formatDecimalHours(data.budgetHealth.hoursUsed, language),
                        total: formatDecimalHours(data.budgetHealth.budgetHours, language),
                      })
                    : t('strip.budgetConfigured')}
              </Badge>
            )}

            {executiveBudget && (
              <>
                {executiveBudget.grossMarginAmount !== null &&
                executiveBudget.grossMarginAmount !== undefined &&
                executiveBudget.grossMarginPct !== null &&
                executiveBudget.grossMarginPct !== undefined ? (
                  <Badge
                    variant={marginBadgeVariant(executiveBudget.marginStatus)}
                    className="h-auto py-1 text-xs tabular-nums"
                    data-testid="weekly-strip-margin"
                  >
                    {executiveBudget.marginStatus === 'negative'
                      ? t('strip.marginNegative', {
                          amount: formatSignedDecimalMoney(executiveBudget.grossMarginAmount, language),
                          currency: executiveBudget.currency,
                          pct: formatSignedDecimalMoney(executiveBudget.grossMarginPct, language),
                        })
                      : t('strip.marginHealthy', {
                          amount: formatSignedDecimalMoney(executiveBudget.grossMarginAmount, language),
                          currency: executiveBudget.currency,
                          pct: formatSignedDecimalMoney(executiveBudget.grossMarginPct, language),
                        })}
                  </Badge>
                ) : (
                  <Badge variant="outline" className="h-auto py-1 text-xs tabular-nums" data-testid="weekly-strip-margin">
                    {t('strip.actualCost', {
                      amount: formatDecimalMoney(executiveBudget.totalActualCostAmount, language),
                      currency: executiveBudget.currency,
                    })}
                  </Badge>
                )}

                {executiveBudget.estimatedRunwayWeeks !== null &&
                  executiveBudget.estimatedRunwayWeeks !== undefined && (
                    <Badge variant="outline" className="h-auto py-1 text-xs tabular-nums" data-testid="weekly-strip-runway">
                      {t('strip.runwayWeeks', {
                        weeks: formatDecimalMoney(executiveBudget.estimatedRunwayWeeks, language),
                      })}
                    </Badge>
                  )}
              </>
            )}
          </div>

          <dl className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
            {BUCKET_KEYS.map((key) => (
              <div
                key={key}
                className="rounded-lg border border-border bg-muted/30 px-3 py-2"
                data-testid={bucketTestId(key)}
              >
                <dt className="text-xs text-subtle-foreground">{t(`counts.${key}`)}</dt>
                <dd className="mt-0.5 text-lg font-semibold text-foreground tabular-nums">
                  {f.number(data.counts[key])}
                </dd>
              </div>
            ))}
          </dl>

          {data.timeThisWeek && data.timeThisWeek.entryCount > 0 && (
            <dl className="grid grid-cols-2 gap-2.5" data-testid="project-weekly-status-time">
              <div className="rounded-lg border border-border bg-muted/30 px-3 py-2">
                <dt className="text-xs text-subtle-foreground">{t('counts.hoursThisWeek')}</dt>
                <dd className="mt-0.5 text-base font-semibold text-foreground tabular-nums">
                  {formatDecimalHours(data.timeThisWeek.totalHours, language)} h
                </dd>
              </div>
              <div className="rounded-lg border border-border bg-muted/30 px-3 py-2">
                <dt className="text-xs text-subtle-foreground">{t('counts.billableAmountThisWeek')}</dt>
                <dd className="mt-0.5 text-base font-semibold text-primary tabular-nums">
                  {formatDecimalMoney(data.timeThisWeek.billableAmount, language)} VND
                </dd>
              </div>
            </dl>
          )}

          {data.goals && data.goals.length > 0 && (
            <div className="space-y-1.5 rounded-lg border border-border bg-muted/20 p-3" data-testid="project-weekly-status-goals">
              <h3 className="text-xs font-semibold text-foreground">{t('goalsTitle')}</h3>
              <ul className="space-y-1.5">
                {data.goals.map((goal) => (
                  <li key={goal.id} className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <span className="font-medium text-foreground">{goal.title}</span>
                      {goal.quarter && (
                        <Badge variant="outline" className="h-5 px-1.5 text-xs tabular-nums">
                          {goal.quarter}
                        </Badge>
                      )}
                    </div>
                    <Badge
                      variant={goal.status === 'at_risk' ? 'warning' : goal.status === 'achieved' ? 'success' : 'outline'}
                      className="h-5 shrink-0 px-1.5 text-xs tabular-nums"
                    >
                      {formatDecimalMoney(goal.computedProgressPct, language)}%
                    </Badge>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {data.budgetHealth && (
            <div className="space-y-2.5 rounded-lg border border-border bg-muted/20 p-3" data-testid="project-weekly-status-budget-health">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-xs font-semibold text-foreground">
                  {effectiveAudience === 'client' ? t('budgetClientTitle') : t('budgetTitle')}
                </h3>
                {data.budgetHealth.hasBudget && data.budgetHealth.status !== 'none' && (
                  <Badge variant={budgetBadgeVariant(data.budgetHealth.status)} className="h-5 px-1.5 text-xs">
                    {t(budgetStatusKey(data.budgetHealth.status))}
                  </Badge>
                )}
              </div>

              {data.budgetHealth.hasBudget && (
                <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4" data-testid="project-weekly-status-budget-safe">
                  {data.budgetHealth.burnPct !== null && (
                    <div className="rounded-md border border-border bg-background px-2.5 py-2">
                      <dt className="text-xs text-subtle-foreground">{t('budgetFields.burnPct')}</dt>
                      <dd className="mt-0.5 text-sm font-semibold text-foreground tabular-nums">
                        {formatDecimalMoney(data.budgetHealth.burnPct, language)}%
                      </dd>
                    </div>
                  )}
                  <div className="rounded-md border border-border bg-background px-2.5 py-2">
                    <dt className="text-xs text-subtle-foreground">{t('budgetFields.hoursUsed')}</dt>
                    <dd className="mt-0.5 text-sm font-semibold text-foreground tabular-nums">
                      {data.budgetHealth.budgetHours !== null
                        ? `${formatDecimalHours(data.budgetHealth.hoursUsed, language)} / ${formatDecimalHours(data.budgetHealth.budgetHours, language)} h`
                        : `${formatDecimalHours(data.budgetHealth.hoursUsed, language)} h`}
                    </dd>
                  </div>
                  {data.budgetHealth.budgetAmount !== null && (
                    <div className="rounded-md border border-border bg-background px-2.5 py-2">
                      <dt className="text-xs text-subtle-foreground">{t('budgetFields.contractBudget')}</dt>
                      <dd className="mt-0.5 text-sm font-semibold text-foreground tabular-nums">
                        {formatDecimalMoney(data.budgetHealth.budgetAmount, language)} {data.budgetHealth.currency}
                      </dd>
                    </div>
                  )}
                  {data.budgetHealth.budgetAmount !== null && (
                    <div className="rounded-md border border-border bg-background px-2.5 py-2">
                      <dt className="text-xs text-subtle-foreground">{t('budgetFields.billableSpent')}</dt>
                      <dd className="mt-0.5 text-sm font-semibold text-foreground tabular-nums">
                        {formatDecimalMoney(data.budgetHealth.spentAmount, language)} {data.budgetHealth.currency}
                      </dd>
                    </div>
                  )}
                </dl>
              )}

              {executiveBudget && (
                <dl
                  className="grid grid-cols-2 gap-2 border-t border-border pt-2 sm:grid-cols-3"
                  data-testid="project-weekly-status-executive-financials"
                >
                  <div className="rounded-md border border-border bg-background px-2.5 py-2">
                    <dt className="text-xs text-subtle-foreground">{t('budgetFields.laborCost')}</dt>
                    <dd className="mt-0.5 text-sm font-semibold text-foreground tabular-nums" data-testid="weekly-exec-labor-cost">
                      {formatDecimalMoney(executiveBudget.laborCostAmount ?? '0', language)} {executiveBudget.currency}
                    </dd>
                  </div>
                  <div className="rounded-md border border-border bg-background px-2.5 py-2">
                    <dt className="text-xs text-subtle-foreground">{t('budgetFields.expenseTotal')}</dt>
                    <dd className="mt-0.5 text-sm font-semibold text-foreground tabular-nums" data-testid="weekly-exec-expense-total">
                      {formatDecimalMoney(executiveBudget.expenseTotalAmount ?? '0', language)} {executiveBudget.currency}
                    </dd>
                  </div>
                  <div className="rounded-md border border-border bg-background px-2.5 py-2">
                    <dt className="text-xs text-subtle-foreground">{t('budgetFields.totalActualCost')}</dt>
                    <dd className="mt-0.5 text-sm font-semibold text-foreground tabular-nums" data-testid="weekly-exec-actual-cost">
                      {formatDecimalMoney(executiveBudget.totalActualCostAmount, language)} {executiveBudget.currency}
                    </dd>
                  </div>
                  {executiveBudget.grossMarginAmount !== null && executiveBudget.grossMarginAmount !== undefined && (
                    <div className="rounded-md border border-border bg-background px-2.5 py-2">
                      <dt className="text-xs text-subtle-foreground">{t('budgetFields.grossMargin')}</dt>
                      <dd
                        className={
                          executiveBudget.marginStatus === 'negative'
                            ? 'mt-0.5 text-sm font-semibold text-destructive tabular-nums'
                            : 'mt-0.5 text-sm font-semibold text-foreground tabular-nums'
                        }
                        data-testid="weekly-exec-gross-margin"
                      >
                        {formatSignedDecimalMoney(executiveBudget.grossMarginAmount, language)} {executiveBudget.currency}
                        {executiveBudget.grossMarginPct !== null && executiveBudget.grossMarginPct !== undefined
                          ? ` (${formatSignedDecimalMoney(executiveBudget.grossMarginPct, language)}%)`
                          : ''}
                      </dd>
                    </div>
                  )}
                  {executiveBudget.weeklyBurnRateAmount !== undefined && (
                    <div className="rounded-md border border-border bg-background px-2.5 py-2">
                      <dt className="text-xs text-subtle-foreground">{t('budgetFields.weeklyBurnRate')}</dt>
                      <dd className="mt-0.5 text-sm font-semibold text-foreground tabular-nums" data-testid="weekly-exec-burn-rate">
                        {formatDecimalMoney(executiveBudget.weeklyBurnRateAmount, language)} {executiveBudget.currency}
                      </dd>
                    </div>
                  )}
                  {executiveBudget.estimatedRunwayWeeks !== null && executiveBudget.estimatedRunwayWeeks !== undefined && (
                    <div className="rounded-md border border-border bg-background px-2.5 py-2">
                      <dt className="text-xs text-subtle-foreground">{t('budgetFields.estimatedRunway')}</dt>
                      <dd className="mt-0.5 text-sm font-semibold text-foreground tabular-nums" data-testid="weekly-exec-runway">
                        {t('budgetFields.runwayWeeksValue', {
                          weeks: formatDecimalMoney(executiveBudget.estimatedRunwayWeeks, language),
                        })}
                      </dd>
                    </div>
                  )}
                </dl>
              )}

              {effectiveAudience === 'executive' && !canManage && (
                <p className="text-xs text-subtle-foreground" data-testid="project-weekly-status-exec-restricted-note">
                  {t('audience.executiveRestrictedNote')}
                </p>
              )}
            </div>
          )}

          {data.columns && data.columns.length > 0 && (
            <div className="space-y-1.5" data-testid="project-weekly-status-columns">
              <h3 className="text-xs font-medium text-muted-foreground">{t('columnsTitle')}</h3>
              <div className="flex flex-wrap gap-2">
                {data.columns.map((col) => {
                  const overWip = col.wipLimit !== null && col.taskCount > col.wipLimit;
                  return (
                    <Badge
                      key={col.id}
                      variant={overWip ? 'warning' : 'outline'}
                      className="gap-1.5 py-1 text-xs tabular-nums"
                    >
                      <span className={`size-2 rounded-full ${COLUMN_COLOR_DOT_CLASS[col.color]}`} aria-hidden="true" />
                      <span>{col.name}</span>
                      <span>
                        {col.wipLimit === null
                          ? f.number(col.taskCount)
                          : overWip
                            ? t('columnsOverWip', { count: String(col.taskCount), limit: String(col.wipLimit) })
                            : `${col.taskCount}/${col.wipLimit}`}
                      </span>
                    </Badge>
                  );
                })}
              </div>
            </div>
          )}

          {data.ai === 'used' && data.sentences.length > 0 ? (
            <div className="rounded-lg border border-border bg-muted/25 p-3" data-testid="project-weekly-status-summary">
              <p className="text-sm leading-relaxed text-foreground">{data.sentences.join(' ')}</p>
              <p className="mt-2 text-xs text-subtle-foreground">{t('byVy')}</p>
            </div>
          ) : (
            <div className="space-y-2">
              <p
                className="rounded-lg border border-border bg-muted/25 px-3 py-2 text-xs text-muted-foreground"
                data-testid="project-weekly-status-unavailable"
              >
                {t(`unavailable.${data.ai === 'used' ? 'empty' : data.ai}`)}
              </p>
              {data.deterministicSummary && (
                <div
                  className="rounded-lg border border-border bg-muted/15 p-3"
                  data-testid="project-weekly-status-deterministic-summary"
                >
                  <p className="text-sm leading-relaxed text-foreground">{data.deterministicSummary}</p>
                  <p className="mt-1.5 text-xs text-subtle-foreground">{t('deterministicByCode')}</p>
                </div>
              )}
            </div>
          )}

          <div className="grid gap-3 md:grid-cols-2">
            {BUCKET_KEYS.map((key) => (
              <WeeklyBucketList
                key={key}
                bucketKey={key}
                tasks={data.tasks[key]}
                title={t(`buckets.${key}`)}
                commentLabel={(count) => t('commentCount', { count: String(count) })}
                formatDate={(due) => f.date(due ? (taskDueDay(due, data.window.timeZone) || due) : due)}
                dueLabel={(date) => t('dueLabel', { date })}
              />
            ))}
          </div>

          {(data.bottlenecks ?? []).length > 0 && (
            <div className="rounded-lg border border-border bg-muted/15 p-3" data-testid="project-weekly-status-bottlenecks">
              <p className="mb-2 text-xs font-semibold text-foreground">{t('bottlenecksTitle')}</p>
              <ul className="space-y-1.5">
                {(data.bottlenecks ?? []).map((item) => (
                  <li key={item.id} className="flex items-center justify-between gap-2 text-xs">
                    <span className="truncate font-medium text-foreground">{taskTitleText(item)}</span>
                    <Badge variant="warning" className="h-5 shrink-0 px-1.5 text-xs tabular-nums">
                      {t('bottlenecksBlockedCount', { count: item.blockedCount })}
                    </Badge>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {data.hiddenByEntityCount > 0 && (
            <p className="text-xs text-subtle-foreground" data-testid="project-weekly-status-hidden-notice">
              {t('hiddenNotice', { count: String(data.hiddenByEntityCount) })}
            </p>
          )}

          {data.truncated && (
            <p className="text-xs text-subtle-foreground" data-testid="project-weekly-status-truncated">
              {t('truncatedNotice')}
            </p>
          )}

          {canManage && projectStatus !== 'archived' && data.project.status !== 'archived' && (() => {
            const notesOn = notesEnabled ?? isNotesModuleEnabled();
            const currentDraft =
              draft ??
              buildWeeklyStatusDraftSeed(data, (day) => f.date(day), {
                defaultTitle: (values) => t('composer.defaultTitle', values),
                deterministicBody: (values) => t('composer.deterministicBody', values),
              });
            const trimmedTitle = currentDraft.title.trim();
            const trimmedBody = currentDraft.body.trim();
            const canSubmit =
              trimmedTitle.length > 0 &&
              trimmedTitle.length <= NOTE_TITLE_MAX &&
              trimmedBody.length > 0 &&
              trimmedBody.length <= PROJECT_WEEKLY_STATUS_SUMMARY_MAX;
            const busy = shareNote.isPending || sendMail.isPending || savePortalDraft.isPending;
            const noOtherMembers = otherMemberCount === 0;
            const activePortalLink =
              livePortalLinks.find((link) => link.id === selectedPortalLinkId) ?? livePortalLinks[0] ?? null;
            const isClientAudience = audience === 'client' && effectiveAudience === 'client';
            const confirmMailDescription =
              otherMemberCount !== undefined && otherMemberCount > 0
                ? t('composer.confirmMailDescCount', {
                    count: String(otherMemberCount),
                    subject: trimmedTitle,
                  })
                : t('composer.confirmMailDesc', { subject: trimmedTitle });

            return (
              <div className="border-t border-border pt-3" data-testid="project-weekly-status-share-section">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="min-h-11 sm:min-h-8"
                    onClick={() => {
                      const next = !composerOpen;
                      setComposerOpen(next);
                      if (next) {
                        setDraft(null);
                        setShareResult(null);
                        setMailResult(null);
                        setPortalDraftResult(null);
                        setPortalSwitchNotice(false);
                        shareNote.reset();
                        sendMail.reset();
                        savePortalDraft.reset();
                        shareKeyRef.current = crypto.randomUUID();
                        mailKeyRef.current = crypto.randomUUID();
                        portalDraftKeyRef.current = crypto.randomUUID();
                      }
                    }}
                    data-testid="project-weekly-status-share-toggle"
                  >
                    {composerOpen ? t('composer.close') : t('shareAction')}
                  </Button>
                </div>

                {composerOpen && (
                  <div
                    className={
                      currentDraft.aiUnedited
                        ? 'mt-3 space-y-3 rounded-lg border border-dashed border-proposal/60 bg-proposal/5 p-3'
                        : 'mt-3 space-y-3 rounded-lg border border-border bg-muted/20 p-3'
                    }
                    data-testid="project-weekly-status-composer"
                    data-ai-unedited={currentDraft.aiUnedited ? 'true' : 'false'}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      {currentDraft.aiUnedited ? (
                        <Badge variant="proposal" data-testid="project-weekly-status-composer-ai-badge">
                          {t('composer.aiUneditedBadge')}
                        </Badge>
                      ) : (
                        <span />
                      )}
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="min-h-11 sm:min-h-8"
                        disabled={busy}
                        onClick={() => {
                          setDraft(null);
                          setPortalDraftResult(null);
                          shareKeyRef.current = crypto.randomUUID();
                          mailKeyRef.current = crypto.randomUUID();
                          portalDraftKeyRef.current = crypto.randomUUID();
                        }}
                        data-testid="project-weekly-status-reset-draft"
                      >
                        {t('composer.resetDraft')}
                      </Button>
                    </div>

                    {currentDraft.aiUnedited && (
                      <p className="text-xs text-muted-foreground" data-testid="project-weekly-status-composer-ai-hint">
                        {t('composer.aiUneditedHint')}
                      </p>
                    )}

                    {executiveBudget !== null && (
                      <Alert className="border-border bg-background" data-testid="project-weekly-status-exec-share-warning">
                        <NavIcon name="info" className="text-primary" />
                        <AlertDescription className="flex flex-wrap items-center justify-between gap-2 text-xs text-foreground">
                          <span>{t('composer.executiveShareWarning')}</span>
                          <Button
                            type="button"
                            variant="outline"
                            size="xs"
                            className="min-h-11 sm:min-h-7"
                            disabled={busy}
                            onClick={() => handleAudienceChange('client')}
                            data-testid="project-weekly-status-switch-client-safe"
                          >
                            {t('composer.switchToClientSafeBtn')}
                          </Button>
                        </AlertDescription>
                      </Alert>
                    )}

                    {portalSwitchNotice && (
                      <Alert className="border-border bg-background" data-testid="project-weekly-status-portal-switch-notice">
                        <NavIcon name="info" className="text-primary" />
                        <AlertDescription className="text-xs text-foreground">
                          {t('composer.portalSwitchedToClientHint')}
                        </AlertDescription>
                      </Alert>
                    )}

                    <div className="space-y-1">
                      <Label htmlFor={titleInputId} className="text-xs">
                        {t('composer.titleLabel')}
                      </Label>
                      <Input
                        id={titleInputId}
                        value={currentDraft.title}
                        maxLength={NOTE_TITLE_MAX}
                        onChange={(e) => {
                          setDraft({ ...currentDraft, title: e.target.value });
                          setShareResult(null);
                          setMailResult(null);
                          setPortalDraftResult(null);
                          shareKeyRef.current = crypto.randomUUID();
                          mailKeyRef.current = crypto.randomUUID();
                          portalDraftKeyRef.current = crypto.randomUUID();
                        }}
                        disabled={busy}
                        data-testid="project-weekly-status-composer-title"
                      />
                    </div>

                    <div className="space-y-1">
                      <Label htmlFor={bodyInputId} className="text-xs">
                        {t('composer.bodyLabel')}
                      </Label>
                      <Textarea
                        id={bodyInputId}
                        rows={4}
                        value={currentDraft.body}
                        maxLength={PROJECT_WEEKLY_STATUS_SUMMARY_MAX}
                        onChange={(e) => {
                          setDraft(updateWeeklyStatusDraftBody(currentDraft, e.target.value));
                          setShareResult(null);
                          setMailResult(null);
                          setPortalDraftResult(null);
                          shareKeyRef.current = crypto.randomUUID();
                          mailKeyRef.current = crypto.randomUUID();
                          portalDraftKeyRef.current = crypto.randomUUID();
                        }}
                        disabled={busy}
                        data-testid="project-weekly-status-composer-body"
                      />
                    </div>

                    {livePortalLinks.length > 1 && (
                      <div className="space-y-1">
                        <Label htmlFor={portalLinkSelectId} className="text-xs">
                          {t('composer.portalLinkLabel')}
                        </Label>
                        <NativeSelect
                          id={portalLinkSelectId}
                          className="min-h-11 sm:min-h-9"
                          value={activePortalLink?.id ?? ''}
                          onChange={(e) => {
                            setSelectedPortalLinkId(e.target.value);
                            setPortalDraftResult(null);
                            portalDraftKeyRef.current = crypto.randomUUID();
                          }}
                          disabled={busy}
                          data-testid="project-weekly-status-portal-link-select"
                        >
                          {livePortalLinks.map((link) => (
                            <NativeSelectOption key={link.id} value={link.id}>
                              {link.label}
                            </NativeSelectOption>
                          ))}
                        </NativeSelect>
                      </div>
                    )}

                    {shareNote.error ? <ErrorText>{errorMessage(shareNote.error)}</ErrorText> : null}
                    {sendMail.error ? <ErrorText>{errorMessage(sendMail.error)}</ErrorText> : null}
                    {savePortalDraft.error ? <ErrorText>{errorMessage(savePortalDraft.error)}</ErrorText> : null}
                    {portalLinksQuery.isError ? (
                      <ErrorText>{errorMessage(portalLinksQuery.error) || t('composer.portalLinksLoadError')}</ErrorText>
                    ) : null}

                    {notesOn && projectVisibility === 'private' && (
                      <p className="text-xs text-muted-foreground" data-testid="project-weekly-status-private-note-hint">
                        {tProjects('visibility.weeklyNotePrivateHint')}
                      </p>
                    )}

                    <div className="flex flex-wrap items-center gap-2">
                      {notesOn ? (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="min-h-11 sm:min-h-8"
                          loading={shareNote.isPending}
                          disabled={!canSubmit || busy}
                          onClick={() =>
                            shareNote.mutate({
                              title: trimmedTitle,
                              body: trimmedBody,
                              tainted: currentDraft.aiUnedited,
                              idempotencyKey: shareKeyRef.current,
                              originSlug: slug,
                              originEpoch: getCacheEpoch(queryClient),
                            })
                          }
                          data-testid="project-weekly-status-share-note"
                        >
                          {shareNote.isPending ? t('composer.sharingNote') : t('composer.shareNoteBtn')}
                        </Button>
                      ) : (
                        <p className="text-xs text-muted-foreground" data-testid="project-weekly-status-notes-off">
                          {t('composer.notesOff')}
                        </p>
                      )}

                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="min-h-11 sm:min-h-8"
                        loading={savePortalDraft.isPending}
                        disabled={
                          busy ||
                          weekly.isFetching ||
                          (isClientAudience && (!canSubmit || !activePortalLink)) ||
                          (!isClientAudience && portalLinksQuery.isSuccess && livePortalLinks.length === 0)
                        }
                        onClick={() => {
                          if (!isClientAudience) {
                            handleAudienceChange('client');
                            setPortalSwitchNotice(true);
                            return;
                          }
                          if (!activePortalLink) return;
                          savePortalDraft.mutate({
                            portalLinkId: activePortalLink.id,
                            linkLabel: activePortalLink.label,
                            title: trimmedTitle,
                            bodyMd: trimmedBody,
                            aiAssisted: Boolean(currentDraft.aiOrigin ?? currentDraft.aiUnedited),
                            idempotencyKey: portalDraftKeyRef.current,
                            originSlug: slug,
                            originEpoch: getCacheEpoch(queryClient),
                          });
                        }}
                        data-testid="project-weekly-status-save-portal-draft"
                      >
                        {savePortalDraft.isPending ? t('composer.savingPortalDraft') : t('composer.savePortalDraftBtn')}
                      </Button>

                      {noOtherMembers ? (
                        <Button
                          type="button"
                          variant="default"
                          size="sm"
                          className="min-h-11 sm:min-h-8"
                          disabled
                          data-testid="project-weekly-status-send-mail"
                        >
                          {t('composer.sendMailBtn')}
                        </Button>
                      ) : (
                        <ConfirmDialog
                          title={t('composer.confirmMailTitle')}
                          description={confirmMailDescription}
                          confirm={t('composer.confirmMailAction')}
                          disabled={!canSubmit || busy}
                          onConfirm={() =>
                            sendMail.mutate({
                              subject: trimmedTitle,
                              summary: trimmedBody,
                              language,
                              audience: effectiveAudience,
                              tainted: currentDraft.aiUnedited,
                              idempotencyKey: mailKeyRef.current,
                              originSlug: slug,
                              originEpoch: getCacheEpoch(queryClient),
                            })
                          }
                          render={
                            <Button
                              type="button"
                              variant="default"
                              size="sm"
                              className="min-h-11 sm:min-h-8"
                              loading={sendMail.isPending}
                              disabled={!canSubmit || busy}
                              data-testid="project-weekly-status-send-mail"
                            />
                          }
                        >
                          {sendMail.isPending ? t('composer.sendingMail') : t('composer.sendMailBtn')}
                        </ConfirmDialog>
                      )}
                    </div>

                    {isClientAudience && activePortalLink && (
                      <p className="text-xs text-muted-foreground" data-testid="project-weekly-status-portal-review-note">
                        {t('composer.portalDraftReviewNote')}
                      </p>
                    )}

                    {portalLinksQuery.isSuccess && livePortalLinks.length === 0 && (
                      <p className="text-xs text-muted-foreground" data-testid="project-weekly-status-no-portal-links">
                        {t('composer.portalNoLiveLinks')}
                      </p>
                    )}

                    {noOtherMembers && (
                      <p className="text-xs text-muted-foreground" data-testid="project-weekly-status-no-other-members">
                        {t('composer.noOtherMembers')}
                      </p>
                    )}

                    {shareResult && (
                      <p className="text-xs text-foreground" data-testid="project-weekly-status-share-result">
                        {t(weeklyStatusShareSuccessKey(projectVisibility))}
                      </p>
                    )}

                    {portalDraftResult && (
                      <p className="text-xs text-foreground" data-testid="project-weekly-status-portal-draft-result">
                        {t('composer.portalDraftSaved', { label: portalDraftResult.linkLabel })}
                      </p>
                    )}

                    {mailResult && (
                      <p className="text-xs text-foreground" data-testid="project-weekly-status-mail-result">
                        {mailResult.sentCount === 0 && mailResult.skippedCount === 0
                          ? t('composer.sentZeroMembers')
                          : mailResult.sentCount === 0
                            ? t('composer.sentNone', { skipped: String(mailResult.skippedCount) })
                            : mailResult.skippedCount > 0
                              ? t('composer.sentWithSkipped', {
                                  sent: String(mailResult.sentCount),
                                  skipped: String(mailResult.skippedCount),
                                })
                              : t('composer.sentSuccess', { sent: String(mailResult.sentCount) })}
                      </p>
                    )}
                  </div>
                )}
              </div>
            );
          })()}
        </div>
      )}
    </Card>
  );
}
