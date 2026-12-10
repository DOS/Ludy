// SPDX-License-Identifier: AGPL-3.0-only
// Sprint Delivery Analytics tab (#6487, ADR-0065 section D2): deterministic Scope Creep,
// Burndown, Multi-Sprint Predictability, Velocity, Lead Time (median/P75), Distribution & Risks,
// Formula-Safe CSV export, and explicit human-triggered Vy Insights + confirmed Project Note save.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  NOTE_TITLE_MAX,
  PROJECT_DELIVERY_ANALYTICS_WINDOW_DEFAULT,
  PROJECT_DELIVERY_ANALYTICS_WINDOW_MAX,
  PROJECT_DELIVERY_INSIGHTS_NOTE_BODY_MAX,
  type ProjectCycle,
  type ProjectDeliveryAnalytics,
  type ProjectDeliveryInsightsResult,
  type ProjectStatus,
  type ProjectVisibility,
} from '@ludy/kernel-contract';
import { useEffect, useId, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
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
import { Textarea } from '@ludy/ui/components/textarea';
import { Link } from '@tanstack/react-router';
import { useFormat, useLocaleSetting } from '../i18n/provider.tsx';
import { errorMessage, orpc } from '../lib/api.ts';
import {
  buildAnalyticsBurndownCoords,
  buildAnalyticsNoteDraftSeed,
  buildDeliveryAnalyticsCsvFilename,
  serializeDeliveryAnalyticsCsv,
  triggerDeliveryCsvDownload,
} from '../lib/projects-analytics.ts';
import { toast } from '../lib/toast.ts';
import { AiActionButton } from './ai-action-button.tsx';
import { notesInstalled as isNotesModuleEnabled } from './notes-panel.tsx';
import { ErrorText, ListSkeleton } from './ui.tsx';

function pctWidth(part: number, total: number): number {
  if (total <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((part / total) * 100)));
}

function formatHours(value: number | null, notAvailable: string, unitLabel: string, fmtNum: (n: number) => string): string {
  if (value === null) return notAvailable;
  return `${fmtNum(value)} ${unitLabel}`;
}

export function ProjectDeliveryAnalyticsPanel({
  slug,
  projectId,
  projectStatus,
  projectVisibility,
  canWrite,
  cycles,
  selectedCycleId,
  onSelectCycleId,
  notesEnabled,
}: {
  slug: string;
  projectId: string;
  projectStatus: ProjectStatus;
  projectVisibility: ProjectVisibility;
  canWrite: boolean;
  cycles: readonly ProjectCycle[];
  selectedCycleId: string;
  onSelectCycleId: (id: string) => void;
  notesEnabled?: boolean | undefined;
}) {
  const t = useTranslations('projects');
  const f = useFormat();
  const { locale } = useLocaleSetting();
  const queryClient = useQueryClient();
  const language: 'vi' | 'en' = locale === 'en' ? 'en' : 'vi';
  const [windowCycles, setWindowCycles] = useState<number>(PROJECT_DELIVERY_ANALYTICS_WINDOW_DEFAULT);
  const [showTables, setShowTables] = useState(false);
  const [insightsData, setInsightsData] = useState<ProjectDeliveryInsightsResult | null>(null);
  const [saveNoteOpen, setSaveNoteOpen] = useState(false);
  const [noteTitle, setNoteTitle] = useState('');
  const [noteBody, setNoteBody] = useState('');
  const [noteSubmitError, setNoteSubmitError] = useState<string | null>(null);
  const [notePrivateOnly, setNotePrivateOnly] = useState(projectVisibility === 'private');
  const [savedNoteId, setSavedNoteId] = useState<string | null>(null);

  const cycleSelectId = useId();
  const windowSelectId = useId();
  const noteTitleInputId = useId();
  const noteBodyInputId = useId();

  const analyticsQuery = useQuery({
    ...orpc.projects.deliveryAnalytics.queryOptions({
      input: {
        projectId,
        ...(selectedCycleId ? { cycleId: selectedCycleId } : {}),
        windowCycles,
      },
    }),
  });

  const insightsMutation = useMutation({
    ...orpc.projects.delivery.insights.mutationOptions({
      onSuccess: (res) => {
        setInsightsData(res);
      },
    }),
  });

  const saveNoteMutation = useMutation({
    ...orpc.notes.create.mutationOptions({
      onSuccess: (created) => {
        setSavedNoteId(created.noteId);
        setSaveNoteOpen(false);
        const notesApi = (orpc as { notes?: { key?: () => unknown[] } } | undefined)?.notes;
        void queryClient.invalidateQueries({
          queryKey: typeof notesApi?.key === 'function' ? notesApi.key() : ['notes'],
        });
        toast(t('analytics.vy.noteSavedToast'), 'success');
      },
    }),
  });

  useEffect(() => {
    setInsightsData(null);
    setSavedNoteId(null);
    insightsMutation.reset();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, selectedCycleId, windowCycles]);

  const analytics: ProjectDeliveryAnalytics | undefined = analyticsQuery.data;
  const notesOn = notesEnabled ?? isNotesModuleEnabled();

  const handleExportCsv = () => {
    if (!analytics) return;
    const csv = serializeDeliveryAnalyticsCsv(analytics, language);
    const today = new Date().toISOString().slice(0, 10);
    const filename = buildDeliveryAnalyticsCsvFilename(analytics.projectName, today);
    triggerDeliveryCsvDownload(filename, csv);
  };

  const openSaveNoteDialog = () => {
    if (!analytics || !insightsData || insightsData.ai !== 'used') return;
    const seed = buildAnalyticsNoteDraftSeed(insightsData, analytics, t('analytics.vy.noteTitlePrefix'));
    setNoteTitle(seed.title);
    setNoteBody(seed.body);
    setNoteSubmitError(null);
    setNotePrivateOnly(projectVisibility === 'private');
    saveNoteMutation.reset();
    setSaveNoteOpen(true);
  };

  const noteTitleTooLong = noteTitle.trim().length > NOTE_TITLE_MAX;
  const noteBodyTooLong = noteBody.trim().length > PROJECT_DELIVERY_INSIGHTS_NOTE_BODY_MAX;
  const noteOverLimit = noteTitleTooLong || noteBodyTooLong;

  const handleConfirmSaveNote = (e: FormEvent) => {
    e.preventDefault();
    const cleanTitle = noteTitle.trim();
    const cleanBody = noteBody.trim();
    if (!cleanTitle || !cleanBody) {
      setNoteSubmitError(t('analytics.vy.noteRequiredError'));
      return;
    }
    if (cleanTitle.length > NOTE_TITLE_MAX || cleanBody.length > PROJECT_DELIVERY_INSIGHTS_NOTE_BODY_MAX) {
      setNoteSubmitError(
        t('analytics.vy.noteTooLongError', {
          titleMax: String(NOTE_TITLE_MAX),
          bodyMax: String(PROJECT_DELIVERY_INSIGHTS_NOTE_BODY_MAX),
        }),
      );
      return;
    }
    setNoteSubmitError(null);
    saveNoteMutation.mutate({
      title: cleanTitle,
      body: cleanBody,
      tags: ['delivery-analytics', 'ai-draft'],
      visibility: projectVisibility === 'private' || notePrivateOnly ? 'private' : 'org',
      tainted: true,
      link: { targetType: 'projects.project', targetId: projectId },
    });
  };

  if (analyticsQuery.isError) {
    return (
      <Card padding="md" className="border-border bg-card" data-testid="project-delivery-analytics-error">
        <div className="space-y-3">
          <ErrorText>{errorMessage(analyticsQuery.error)}</ErrorText>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-11 md:min-h-8"
            onClick={() => void analyticsQuery.refetch()}
          >
            {t('analytics.retryBtn')}
          </Button>
        </div>
      </Card>
    );
  }

  if (!analytics) {
    return (
      <div data-testid="project-delivery-analytics-loading">
        <ListSkeleton rows={4} />
      </div>
    );
  }

  const usePoints = analytics.pointsEnabled;
  const idealCoords = buildAnalyticsBurndownCoords(analytics.burndown, usePoints, 'ideal', 320, 110);
  const actualCoords = buildAnalyticsBurndownCoords(analytics.burndown, usePoints, 'actual', 320, 110);
  const idealPolyline = idealCoords.map((c) => `${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(' ');
  const actualPolyline = actualCoords.map((c) => `${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(' ');
  const maxPriorityTotal = Math.max(1, ...analytics.distribution.byPriority.map((b) => b.totalCount));
  const maxTypeTotal = Math.max(1, ...analytics.distribution.byIssueType.map((b) => b.totalCount));
  const maxMilestoneTotal = Math.max(1, ...analytics.distribution.byMilestone.map((b) => b.totalCount));

  return (
    <section
      aria-label={t('analytics.heading')}
      className="space-y-4"
      data-testid="project-delivery-analytics-panel"
    >
      <Card padding="md" className="border-border bg-card">
        <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
          <div>
            <h2 className="text-base font-semibold text-foreground">{t('analytics.heading')}</h2>
            <p className="text-xs text-muted-foreground">{t('analytics.subtitle')}</p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {cycles.length > 0 && (
              <div className="min-w-40">
                <Label htmlFor={cycleSelectId} className="sr-only">
                  {t('analytics.cycleSelectLabel')}
                </Label>
                <NativeSelect
                  id={cycleSelectId}
                  aria-label={t('analytics.cycleSelectLabel')}
                  data-testid="analytics-cycle-select"
                  value={selectedCycleId || analytics.selectedCycle?.id || ''}
                  onChange={(e) => onSelectCycleId(e.target.value)}
                  className="w-full text-xs [&>select]:min-h-11 md:[&>select]:min-h-8"
                >
                  {cycles.map((c) => (
                    <NativeSelectOption key={c.id} value={c.id}>
                      {t('cycles.cycleLabel', { number: c.number, name: c.name })}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
            )}

            <div className="min-w-36">
              <Label htmlFor={windowSelectId} className="sr-only">
                {t('analytics.windowLabel')}
              </Label>
              <NativeSelect
                id={windowSelectId}
                aria-label={t('analytics.windowLabel')}
                data-testid="analytics-window-select"
                value={String(windowCycles)}
                onChange={(e) => setWindowCycles(Number(e.target.value))}
                className="w-full text-xs [&>select]:min-h-11 md:[&>select]:min-h-8"
              >
                <NativeSelectOption value={String(PROJECT_DELIVERY_ANALYTICS_WINDOW_DEFAULT)}>
                  {t('analytics.windowOption', { count: String(PROJECT_DELIVERY_ANALYTICS_WINDOW_DEFAULT) })}
                </NativeSelectOption>
                <NativeSelectOption value={String(PROJECT_DELIVERY_ANALYTICS_WINDOW_MAX)}>
                  {t('analytics.windowOption', { count: String(PROJECT_DELIVERY_ANALYTICS_WINDOW_MAX) })}
                </NativeSelectOption>
              </NativeSelect>
            </div>

            <Button
              type="button"
              variant="outline"
              size="sm"
              aria-expanded={showTables}
              onClick={() => setShowTables((v) => !v)}
              data-testid="analytics-toggle-tables-btn"
              className="min-h-11 md:min-h-8"
            >
              {showTables ? t('analytics.hideTablesBtn') : t('analytics.showTablesBtn')}
            </Button>

            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={handleExportCsv}
              data-testid="analytics-export-csv-btn"
              className="min-h-11 gap-1.5 md:min-h-8"
            >
              <ProjectIcon name="download" className="size-3.5" />
              <span>{t('analytics.exportCsvBtn')}</span>
            </Button>
          </div>
        </div>

        {analytics.hiddenByEntityCount > 0 && (
          <Alert className="mt-3 border-warning/30 bg-warning/10" data-testid="analytics-hidden-entity-banner">
            <ProjectIcon name="alertTriangle" className="text-warning" />
            <AlertDescription className="text-xs text-foreground">
              {t('analytics.hiddenEntityNotice', { count: String(analytics.hiddenByEntityCount) })}
            </AlertDescription>
          </Alert>
        )}
      </Card>

      {/* Risk Counters + Lead Time + Average Predictability */}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5" data-testid="analytics-kpi-grid">
        <Card padding="sm" className="border-border bg-card">
          <p className="text-xs text-muted-foreground">{t('analytics.kpi.predictabilityAvg')}</p>
          <p className="mt-1 text-xl font-semibold text-primary tabular-nums" data-testid="analytics-predictability-avg">
            {`${f.number(analytics.predictability.averagePredictabilityPct)}%`}
          </p>
          <p className="mt-0.5 text-xs text-subtle-foreground tabular-nums">
            {t('analytics.kpi.cyclesMeasured', { count: String(analytics.predictability.cycles.length) })}
          </p>
        </Card>

        <Card padding="sm" className="border-border bg-card">
          <p className="text-xs text-muted-foreground">{t('analytics.kpi.leadTimeMedian')}</p>
          <p className="mt-1 text-xl font-semibold text-foreground tabular-nums" data-testid="analytics-leadtime-median">
            {formatHours(
              analytics.leadTime.medianHours,
              t('analytics.notAvailable'),
              t('analytics.hoursShort'),
              (n) => f.number(n),
            )}
          </p>
          <p className="mt-0.5 text-xs text-subtle-foreground tabular-nums" data-testid="analytics-leadtime-p75">
            {t('analytics.kpi.leadTimeP75', {
              value: formatHours(
                analytics.leadTime.p75Hours,
                t('analytics.notAvailable'),
                t('analytics.hoursShort'),
                (n) => f.number(n),
              ),
              count: String(analytics.leadTime.completedCount),
            })}
          </p>
        </Card>

        <Card padding="sm" className="border-border bg-card">
          <p className="text-xs text-muted-foreground">{t('analytics.kpi.overdue')}</p>
          <p
            className={`mt-1 text-xl font-semibold tabular-nums ${
              analytics.distribution.overdueCount > 0 ? 'text-destructive' : 'text-foreground'
            }`}
            data-testid="analytics-risk-overdue"
          >
            {f.number(analytics.distribution.overdueCount)}
          </p>
          <p className="mt-0.5 text-xs text-subtle-foreground">{t('analytics.kpi.overdueHint')}</p>
        </Card>

        <Card padding="sm" className="border-border bg-card">
          <p className="text-xs text-muted-foreground">{t('analytics.kpi.blocked')}</p>
          <p
            className={`mt-1 text-xl font-semibold tabular-nums ${
              analytics.distribution.blockedCount > 0 ? 'text-warning' : 'text-foreground'
            }`}
            data-testid="analytics-risk-blocked"
          >
            {f.number(analytics.distribution.blockedCount)}
          </p>
          <p className="mt-0.5 text-xs text-subtle-foreground">{t('analytics.kpi.blockedHint')}</p>
        </Card>

        <Card padding="sm" className="border-border bg-card">
          <p className="text-xs text-muted-foreground">{t('analytics.kpi.stalledPrs')}</p>
          <p
            className={`mt-1 text-xl font-semibold tabular-nums ${
              analytics.distribution.stalledPrCount > 0 ? 'text-warning' : 'text-foreground'
            }`}
            data-testid="analytics-risk-stalled-pr"
          >
            {f.number(analytics.distribution.stalledPrCount)}
          </p>
          <p className="mt-0.5 text-xs text-subtle-foreground">{t('analytics.kpi.stalledPrHint')}</p>
        </Card>
      </div>

      {/* Scope Creep Card */}
      <Card padding="md" className="border-border bg-card" data-testid="analytics-scope-creep-card">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold text-foreground">{t('analytics.scopeCreep.title')}</h3>
            <p className="text-xs text-muted-foreground">
              {analytics.selectedCycle
                ? t('cycles.cycleLabel', { number: analytics.selectedCycle.number, name: analytics.selectedCycle.name })
                : t('analytics.scopeCreep.noCycle')}
            </p>
          </div>
          {analytics.selectedCycle && (
            <Badge variant={analytics.selectedCycle.status === 'active' ? 'default' : 'outline'}>
              {analytics.selectedCycle.status === 'active'
                ? t('cycles.statusLabels.active')
                : analytics.selectedCycle.status === 'completed'
                  ? t('cycles.statusLabels.completed')
                  : t('cycles.statusLabels.upcoming')}
            </Badge>
          )}
        </div>
        <dl className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
          <div className="rounded-lg border border-border bg-muted/25 p-3">
            <dt className="text-xs text-muted-foreground">{t('analytics.scopeCreep.committed')}</dt>
            <dd className="mt-1 text-base font-semibold text-foreground tabular-nums" data-testid="scope-committed">
              {t('analytics.scopeCreep.countPair', {
                tasks: String(analytics.scopeCreep.committedTasks),
                points: String(analytics.scopeCreep.committedPoints),
              })}
            </dd>
          </div>
          <div className="rounded-lg border border-border bg-muted/25 p-3">
            <dt className="text-xs text-muted-foreground">{t('analytics.scopeCreep.addedMidSprint')}</dt>
            <dd
              className={`mt-1 text-base font-semibold tabular-nums ${
                analytics.scopeCreep.addedMidSprintTasks > 0 ? 'text-warning' : 'text-foreground'
              }`}
              data-testid="scope-added"
            >
              {t('analytics.scopeCreep.countPair', {
                tasks: String(analytics.scopeCreep.addedMidSprintTasks),
                points: String(analytics.scopeCreep.addedMidSprintPoints),
              })}
            </dd>
          </div>
          <div className="rounded-lg border border-border bg-muted/25 p-3">
            <dt className="text-xs text-muted-foreground">{t('analytics.scopeCreep.removed')}</dt>
            <dd className="mt-1 text-base font-semibold text-foreground tabular-nums" data-testid="scope-removed">
              {t('analytics.scopeCreep.countPair', {
                tasks: String(analytics.scopeCreep.removedTasks),
                points: String(analytics.scopeCreep.removedPoints),
              })}
            </dd>
          </div>
          <div className="rounded-lg border border-border bg-muted/25 p-3">
            <dt className="text-xs text-muted-foreground">{t('analytics.scopeCreep.carriedOver')}</dt>
            <dd className="mt-1 text-base font-semibold text-foreground tabular-nums" data-testid="scope-carried">
              {t('analytics.scopeCreep.countPair', {
                tasks: String(analytics.scopeCreep.carriedOverTasks),
                points: String(analytics.scopeCreep.carriedOverPoints),
              })}
            </dd>
          </div>
        </dl>
      </Card>

      {/* Burndown & Predictability Charts (with unconditional accessible tables) */}
      <div className="grid gap-4 lg:grid-cols-2">
        <Card padding="md" className="border-border bg-card">
          <div className="mb-2 flex items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-foreground">{t('cycles.metrics.burndownTitle')}</h3>
            <div className="flex items-center gap-3 text-xs text-muted-foreground">
              <span>{t('cycles.metrics.idealLegend')}</span>
              <span className="font-medium text-primary">{t('cycles.metrics.actualLegend')}</span>
            </div>
          </div>
          {analytics.burndown.length === 0 ? (
            <p className="text-xs text-muted-foreground">{t('cycles.metrics.emptyBurndown')}</p>
          ) : (
            <svg
              aria-hidden="true"
              viewBox="0 0 320 110"
              className="h-32 w-full overflow-visible"
              data-testid="analytics-burndown-svg"
            >
              <line x1="8" y1="102" x2="312" y2="102" stroke="currentColor" strokeWidth="1" className="text-border" />
              {idealCoords.length >= 2 && (
                <polyline
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeDasharray="4 4"
                  className="text-muted-foreground"
                  points={idealPolyline}
                />
              )}
              {idealCoords.length === 1 && idealCoords[0] && (
                <circle cx={idealCoords[0].x} cy={idealCoords[0].y} r="3" fill="currentColor" className="text-muted-foreground" />
              )}
              {actualCoords.length >= 2 && (
                <polyline fill="none" stroke="currentColor" strokeWidth="2" className="text-primary" points={actualPolyline} />
              )}
              {actualCoords.length === 1 && actualCoords[0] && (
                <circle cx={actualCoords[0].x} cy={actualCoords[0].y} r="3.5" fill="currentColor" className="text-primary" />
              )}
            </svg>
          )}
        </Card>

        <Card padding="md" className="border-border bg-card">
          <div className="mb-2 flex items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-foreground">{t('analytics.predictability.title')}</h3>
            <span className="text-xs text-muted-foreground tabular-nums">
              {t('analytics.predictability.avgInline', {
                pct: String(analytics.predictability.averagePredictabilityPct),
              })}
            </span>
          </div>
          {analytics.predictability.cycles.length === 0 ? (
            <p className="text-xs text-muted-foreground">{t('analytics.predictability.empty')}</p>
          ) : (
            <svg
              aria-hidden="true"
              viewBox="0 0 320 110"
              className="h-32 w-full overflow-visible"
              data-testid="analytics-predictability-svg"
            >
              <line x1="8" y1="92" x2="312" y2="92" stroke="currentColor" strokeWidth="1" className="text-border" />
              {analytics.predictability.cycles.map((item, idx) => {
                const count = analytics.predictability.cycles.length;
                const slotW = 304 / Math.max(1, count);
                const barW = Math.max(8, Math.min(28, slotW * 0.6));
                const x = 8 + idx * slotW + (slotW - barW) / 2;
                const ratioClamped = Math.max(0, Math.min(100, item.ratioPct));
                const barH = Math.max(3, (ratioClamped / 100) * 78);
                const y = 92 - barH;
                return (
                  <g key={item.cycleId}>
                    <rect x={x} y={y} width={barW} height={barH} rx="2" fill="currentColor" className="text-primary" />
                    <text
                      x={x + barW / 2}
                      y="105"
                      textAnchor="middle"
                      fontSize="9"
                      fill="currentColor"
                      className="text-muted-foreground"
                    >
                      {`#${item.number}`}
                    </text>
                  </g>
                );
              })}
            </svg>
          )}
        </Card>
      </div>

      {/* Distribution Breakdowns (Priority, Issue Type, Milestone) */}
      <div className="grid gap-4 md:grid-cols-3" data-testid="analytics-distribution-grid">
        <Card padding="md" className="border-border bg-card">
          <h3 className="mb-3 text-sm font-semibold text-foreground">{t('analytics.distribution.byPriorityTitle')}</h3>
          <ul className="space-y-2">
            {analytics.distribution.byPriority.map((b) => (
              <li key={b.priority} className="space-y-1 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-foreground">{t(`softwareMeta.priorities.${b.priority}`)}</span>
                  <span className="text-muted-foreground tabular-nums">{`${b.doneCount}/${b.totalCount}`}</span>
                </div>
                <div className="h-2 w-full overflow-hidden rounded bg-muted">
                  <div
                    className="h-full rounded bg-primary"
                    style={{ width: `${pctWidth(b.totalCount, maxPriorityTotal)}%` }}
                  />
                </div>
              </li>
            ))}
          </ul>
        </Card>

        <Card padding="md" className="border-border bg-card">
          <h3 className="mb-3 text-sm font-semibold text-foreground">{t('analytics.distribution.byTypeTitle')}</h3>
          <ul className="space-y-2">
            {analytics.distribution.byIssueType.map((b) => (
              <li key={b.issueType} className="space-y-1 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-foreground">{t(`softwareMeta.issueTypes.${b.issueType}`)}</span>
                  <span className="text-muted-foreground tabular-nums">{`${b.doneCount}/${b.totalCount}`}</span>
                </div>
                <div className="h-2 w-full overflow-hidden rounded bg-muted">
                  <div
                    className="h-full rounded bg-success"
                    style={{ width: `${pctWidth(b.totalCount, maxTypeTotal)}%` }}
                  />
                </div>
              </li>
            ))}
          </ul>
        </Card>

        <Card padding="md" className="border-border bg-card">
          <h3 className="mb-3 text-sm font-semibold text-foreground">{t('analytics.distribution.byMilestoneTitle')}</h3>
          {analytics.distribution.byMilestone.length === 0 ? (
            <p className="text-xs text-muted-foreground">{t('analytics.distribution.emptyMilestones')}</p>
          ) : (
            <ul className="space-y-2">
              {analytics.distribution.byMilestone.map((b) => (
                <li key={b.milestoneId ?? 'unassigned'} className="space-y-1 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-foreground">
                      {b.milestoneId === null ? t('analytics.distribution.unassignedMilestone') : b.name}
                    </span>
                    <span className="shrink-0 text-muted-foreground tabular-nums">{`${b.doneCount}/${b.totalCount}`}</span>
                  </div>
                  <div className="h-2 w-full overflow-hidden rounded bg-muted">
                    <div
                      className="h-full rounded bg-primary"
                      style={{ width: `${pctWidth(b.totalCount, maxMilestoneTotal)}%` }}
                    />
                  </div>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>

      {/* Unconditional semantic accessible tables for screen readers & visible table toggle */}
      <div className={showTables ? 'space-y-4 rounded-xl border border-border bg-card p-4' : 'sr-only'} data-testid="analytics-semantic-tables">
        {analytics.burndown.length > 0 && (
          <Table
            className="text-left text-xs"
            data-testid="analytics-burndown-table"
            container={{
              tabIndex: 0,
              role: 'region',
              'aria-label': t('cycles.metrics.burndownTitle'),
              className: 'focus-visible:outline-2 focus-visible:outline-ring',
            }}
          >
              <TableCaption className="mt-0 mb-1 caption-top text-left font-semibold text-foreground">{t('cycles.metrics.burndownTitle')}</TableCaption>
              <TableHeader>
                <TableRow className="text-muted-foreground">
                  <TableHead scope="col" className="h-auto py-1.5 pr-3 pl-0">
                    {t('cycles.metrics.colDate')}
                  </TableHead>
                  <TableHead scope="col" className="h-auto py-1.5 pr-3">
                    {t('cycles.metrics.colIdealTasks')}
                  </TableHead>
                  <TableHead scope="col" className="h-auto py-1.5 pr-3">
                    {t('cycles.metrics.colActualTasks')}
                  </TableHead>
                  {usePoints && (
                    <>
                      <TableHead scope="col" className="h-auto py-1.5 pr-3">
                        {t('cycles.metrics.colIdealPoints')}
                      </TableHead>
                      <TableHead scope="col" className="h-auto py-1.5 pr-0">
                        {t('cycles.metrics.colActualPoints')}
                      </TableHead>
                    </>
                  )}
                </TableRow>
              </TableHeader>
              <TableBody>
                {analytics.burndown.map((row) => (
                  <TableRow key={row.date} className="tabular-nums">
                    <TableCell className="py-1 pr-3 pl-0 text-xs text-foreground">{f.date(row.date)}</TableCell>
                    <TableCell className="py-1 pr-3 text-xs text-muted-foreground">{row.idealRemainingTasks}</TableCell>
                    <TableCell className="py-1 pr-3 text-xs text-foreground">{row.remainingTasks ?? '-'}</TableCell>
                    {usePoints && (
                      <>
                        <TableCell className="py-1 pr-3 text-xs text-muted-foreground">{row.idealRemainingPoints}</TableCell>
                        <TableCell className="py-1 pr-0 text-xs text-foreground">{row.remainingPoints ?? '-'}</TableCell>
                      </>
                    )}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
        )}

        {analytics.predictability.cycles.length > 0 && (
          <Table
            className="text-left text-xs"
            data-testid="analytics-predictability-table"
            container={{
              tabIndex: 0,
              role: 'region',
              'aria-label': t('analytics.predictability.title'),
              className: 'focus-visible:outline-2 focus-visible:outline-ring',
            }}
          >
              <TableCaption className="mt-0 mb-1 caption-top text-left font-semibold text-foreground">{t('analytics.predictability.title')}</TableCaption>
              <TableHeader>
                <TableRow className="text-muted-foreground">
                  <TableHead scope="col" className="h-auto py-1.5 pr-3 pl-0">
                    {t('cycles.metrics.colCycle')}
                  </TableHead>
                  <TableHead scope="col" className="h-auto py-1.5 pr-3">
                    {t('analytics.predictability.colCommitted')}
                  </TableHead>
                  <TableHead scope="col" className="h-auto py-1.5 pr-3">
                    {t('analytics.predictability.colCompleted')}
                  </TableHead>
                  <TableHead scope="col" className="h-auto py-1.5 pr-0">
                    {t('analytics.predictability.colRatio')}
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {analytics.predictability.cycles.map((row) => (
                  <TableRow key={row.cycleId} className="tabular-nums">
                    <TableCell className="py-1 pr-3 pl-0 text-xs text-foreground">{t('cycles.cycleLabel', { number: row.number, name: row.name })}</TableCell>
                    <TableCell className="py-1 pr-3 text-xs text-foreground">{row.committedPoints}</TableCell>
                    <TableCell className="py-1 pr-3 text-xs text-foreground">{row.completedPoints}</TableCell>
                    <TableCell className="py-1 pr-0 text-xs text-foreground">{`${row.ratioPct}%`}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
        )}

        <Table
          className="text-left text-xs"
          data-testid="analytics-distribution-table"
          container={{
            tabIndex: 0,
            role: 'region',
            'aria-label': t('analytics.distribution.tableCaption'),
            className: 'focus-visible:outline-2 focus-visible:outline-ring',
          }}
        >
            <TableCaption className="mt-0 mb-1 caption-top text-left font-semibold text-foreground">{t('analytics.distribution.tableCaption')}</TableCaption>
            <TableHeader>
              <TableRow className="text-muted-foreground">
                <TableHead scope="col" className="h-auto py-1.5 pr-3 pl-0">
                  {t('analytics.distribution.colCategory')}
                </TableHead>
                <TableHead scope="col" className="h-auto py-1.5 pr-3">
                  {t('analytics.distribution.colTotal')}
                </TableHead>
                <TableHead scope="col" className="h-auto py-1.5 pr-3">
                  {t('analytics.distribution.colOpen')}
                </TableHead>
                <TableHead scope="col" className="h-auto py-1.5 pr-0">
                  {t('analytics.distribution.colDone')}
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {analytics.distribution.byPriority.map((b) => (
                <TableRow key={`p-${b.priority}`} className="tabular-nums">
                  <TableCell className="py-1 pr-3 pl-0 text-xs text-foreground">{t(`softwareMeta.priorities.${b.priority}`)}</TableCell>
                  <TableCell className="py-1 pr-3 text-xs text-foreground">{b.totalCount}</TableCell>
                  <TableCell className="py-1 pr-3 text-xs text-foreground">{b.openCount}</TableCell>
                  <TableCell className="py-1 pr-0 text-xs text-foreground">{b.doneCount}</TableCell>
                </TableRow>
              ))}
              {analytics.distribution.byIssueType.map((b) => (
                <TableRow key={`t-${b.issueType}`} className="tabular-nums">
                  <TableCell className="py-1 pr-3 pl-0 text-xs text-foreground">{t(`softwareMeta.issueTypes.${b.issueType}`)}</TableCell>
                  <TableCell className="py-1 pr-3 text-xs text-foreground">{b.totalCount}</TableCell>
                  <TableCell className="py-1 pr-3 text-xs text-foreground">{b.openCount}</TableCell>
                  <TableCell className="py-1 pr-0 text-xs text-foreground">{b.doneCount}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
      </div>

      {/* Explicit Human-Triggered Metered Vy Delivery Insights + Human-Confirmed Project Note Save */}
      <Card padding="md" className="border-border bg-card" data-testid="analytics-vy-insights-card">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-semibold text-foreground">{t('analytics.vy.title')}</h3>
            {insightsData?.ai === 'used' && (
              <Badge variant="proposal" data-testid="analytics-vy-ai-badge">
                {t('analytics.vy.aiBadge')}
              </Badge>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <AiActionButton
              aiModule="projects"
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11 gap-1.5 md:min-h-8"
              data-testid="analytics-vy-insights-btn"
              {...(!canWrite ? { blockedReason: t('analytics.vy.states.forbidden') } : {})}
              disabled={insightsMutation.isPending}
              onClick={() =>
                insightsMutation.mutate({
                  projectId,
                  ...(selectedCycleId ? { cycleId: selectedCycleId } : {}),
                  windowCycles,
                  language,
                })
              }
            >
              <ProjectIcon name="sparkles" className="size-3.5" />
              <span>{insightsMutation.isPending ? t('analytics.vy.loadingBtn') : t('analytics.vy.askBtn')}</span>
            </AiActionButton>

            {insightsData?.ai === 'used' && canWrite && projectStatus !== 'archived' && notesOn && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11 gap-1.5 md:min-h-8"
                data-testid="analytics-save-note-btn"
                onClick={openSaveNoteDialog}
              >
                <ProjectIcon name="file" className="size-3.5" />
                <span>{t('analytics.vy.saveAsNoteBtn')}</span>
              </Button>
            )}
          </div>
        </div>

        <p className="mt-1 text-xs text-muted-foreground">{t('analytics.vy.subtitle')}</p>

        {insightsMutation.isError && (
          <div className="mt-3">
            <ErrorText>{errorMessage(insightsMutation.error)}</ErrorText>
          </div>
        )}

        {insightsData && insightsData.ai !== 'used' && (
          <Alert className="mt-3 border-border bg-muted/25" data-testid="analytics-vy-unavailable">
            <AlertDescription className="text-xs text-muted-foreground">
              {t(`analytics.vy.states.${insightsData.ai}`)}
            </AlertDescription>
          </Alert>
        )}

        {insightsData?.ai === 'used' && (
          <div
            className="mt-3 space-y-3 rounded-lg border border-dashed border-proposal/60 bg-proposal/5 p-3"
            data-testid="analytics-vy-result"
          >
            {insightsData.summary && (
              <div>
                <h4 className="text-xs font-semibold text-foreground">{t('analytics.vy.summaryHeading')}</h4>
                <p className="mt-1 text-sm leading-relaxed text-foreground">{insightsData.summary}</p>
              </div>
            )}

            {insightsData.risks.length > 0 && (
              <div>
                <h4 className="text-xs font-semibold text-foreground">{t('analytics.vy.risksHeading')}</h4>
                <ul className="mt-1 list-disc space-y-1 pl-4 text-xs text-foreground">
                  {insightsData.risks.map((risk, idx) => (
                    <li key={`risk-${String(idx)}`}>{risk}</li>
                  ))}
                </ul>
              </div>
            )}

            {insightsData.bottlenecks.length > 0 && (
              <div>
                <h4 className="text-xs font-semibold text-foreground">{t('analytics.vy.bottlenecksHeading')}</h4>
                <ul className="mt-1 list-disc space-y-1 pl-4 text-xs text-foreground">
                  {insightsData.bottlenecks.map((item, idx) => (
                    <li key={`bn-${String(idx)}`}>{item}</li>
                  ))}
                </ul>
              </div>
            )}

            {insightsData.retroSummary && (
              <div>
                <h4 className="text-xs font-semibold text-foreground">{t('analytics.vy.retroHeading')}</h4>
                <p className="mt-1 text-xs leading-relaxed text-foreground">{insightsData.retroSummary}</p>
              </div>
            )}

            {!notesOn && canWrite && (
              <p className="text-xs text-muted-foreground" data-testid="analytics-vy-notes-off-hint">
                {t('analytics.vy.notesOffHint')}
              </p>
            )}

            {savedNoteId && (
              <p className="text-xs text-success" data-testid="analytics-vy-note-saved-link">
                <Link
                  to="/o/$slug/notes"
                  params={{ slug }}
                  search={{ note: savedNoteId }}
                  className="font-medium underline"
                >
                  {t('analytics.vy.openSavedNote')}
                </Link>
              </p>
            )}
          </div>
        )}
      </Card>

      <Dialog open={saveNoteOpen} onOpenChange={setSaveNoteOpen}>
        <DialogContent closeLabel={t('analytics.vy.closeDialog')} data-testid="analytics-save-note-dialog">
          <DialogHeader>
            <DialogTitle>{t('analytics.vy.saveNoteDialogTitle')}</DialogTitle>
            <DialogDescription>{t('analytics.vy.saveNoteDialogDesc')}</DialogDescription>
          </DialogHeader>
          <form onSubmit={handleConfirmSaveNote} className="space-y-3">
            <div className="space-y-1">
              <Label htmlFor={noteTitleInputId} className="text-xs">
                {t('analytics.vy.noteTitleLabel')}
              </Label>
              <Input
                id={noteTitleInputId}
                value={noteTitle}
                maxLength={NOTE_TITLE_MAX}
                onChange={(e) => {
                  setNoteTitle(e.target.value);
                  setNoteSubmitError(null);
                }}
                data-testid="analytics-save-note-title-input"
              />
            </div>

            <div className="space-y-1">
              <Label htmlFor={noteBodyInputId} className="text-xs">
                {t('analytics.vy.noteBodyLabel')}
              </Label>
              <Textarea
                id={noteBodyInputId}
                value={noteBody}
                rows={6}
                maxLength={PROJECT_DELIVERY_INSIGHTS_NOTE_BODY_MAX}
                onChange={(e) => {
                  setNoteBody(e.target.value);
                  setNoteSubmitError(null);
                }}
                data-testid="analytics-save-note-body-input"
              />
              <p className="text-xs text-muted-foreground tabular-nums">
                {t('analytics.vy.noteLengthHint', {
                  bodyCount: String(noteBody.length),
                  bodyMax: String(PROJECT_DELIVERY_INSIGHTS_NOTE_BODY_MAX),
                  titleMax: String(NOTE_TITLE_MAX),
                })}
              </p>
            </div>

            {projectVisibility === 'private' ? (
              <p className="text-xs text-muted-foreground">{t('visibility.weeklyNotePrivateHint')}</p>
            ) : (
              <label className="flex min-h-11 cursor-pointer items-center gap-2 text-xs text-foreground">
                <input
                  type="checkbox"
                  checked={notePrivateOnly}
                  onChange={(e) => setNotePrivateOnly(e.target.checked)}
                />
                <span>{t('analytics.vy.notePrivateCheckbox')}</span>
              </label>
            )}

            {noteOverLimit ? (
              <ErrorText>
                {t('analytics.vy.noteTooLongError', {
                  titleMax: String(NOTE_TITLE_MAX),
                  bodyMax: String(PROJECT_DELIVERY_INSIGHTS_NOTE_BODY_MAX),
                })}
              </ErrorText>
            ) : noteSubmitError ? (
              <ErrorText>{noteSubmitError}</ErrorText>
            ) : null}
            {saveNoteMutation.isError && <ErrorText>{errorMessage(saveNoteMutation.error)}</ErrorText>}

            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                className="min-h-11 md:min-h-9"
                onClick={() => setSaveNoteOpen(false)}
              >
                {t('analytics.vy.cancelBtn')}
              </Button>
              <Button
                type="submit"
                className="min-h-11 md:min-h-9"
                loading={saveNoteMutation.isPending}
                disabled={
                  noteTitle.trim().length === 0 ||
                  noteBody.trim().length === 0 ||
                  noteOverLimit
                }
                data-testid="analytics-confirm-save-note-btn"
              >
                {t('analytics.vy.confirmSaveBtn')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </section>
  );
}
