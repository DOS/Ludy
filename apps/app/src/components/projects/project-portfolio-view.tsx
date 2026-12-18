// SPDX-License-Identifier: AGPL-3.0-only
// Cross-Project Portfolio Table with inline health & schedule editing, owner workload strip, and safe CSV export (Wave 17E Slice 2, Refs #8341).
import { useMutation } from '@tanstack/react-query';
import {
  isCalendarDate,
  PROJECT_META_FIELD_DEFAULT_CURRENCY,
  type HrOkrAlignmentObjective,
  type ProjectHealthStatus,
  type ProjectPortfolioItem,
  type ProjectPortfolioOverviewResult,
} from '@ludy/kernel-contract';
import { effectiveProjectBudgetBurnFloorInt, money } from '@ludy/l10n-vn';
import { Link } from '@tanstack/react-router';
import { useId, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@ludy/ui/components/popover';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import {
  Table,
  TableBody,
  TableCell,
  TableFooter,
  TableHead,
  TableHeader,
  TableRow,
} from '@ludy/ui/components/table';
import { VisibilityIcon } from '@ludy/ui/components/visibility-icon';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../../i18n/provider.tsx';
import { errorMessage, orpc } from '../../lib/api.ts';
import {
  PORTFOLIO_HEALTH_OPTIONS,
  buildPortfolioCsv,
  downloadPortfolioCsv,
  resolveEffectiveProjectSpan,
} from '../../lib/project-portfolio.ts';
import {
  formatMetaFieldDisplayValue,
  resolvePortfolioFieldRollups,
} from '../../lib/project-meta-fields.ts';
import {
  PROJECT_LABEL_SWATCH,
  PROJECT_LABEL_TONE,
  projectHealthVariant,
  projectStatusVariant,
} from '../../lib/projects.ts';
import { formatDecimalHours, formatDecimalMoney, formatSignedDecimalMoney } from '../../lib/projects-time.ts';
import { toast } from '../../lib/toast.ts';
import { refreshProjectQueries } from '../project-task-dialog.tsx';
import { Empty, ErrorText, ListSkeleton, LoadError } from '../ui.tsx';
import { ProjectPortfolioBriefDialog } from './project-portfolio-brief-dialog.tsx';
import { ProjectCashGapBriefDialog } from './project-cash-gap-brief-dialog.tsx';
import { ProjectRetainerAdvisorDialog } from './project-retainer-advisor-dialog.tsx';
import { ProjectHrOkrBadge } from './project-hr-okr-field.tsx';

export type PortfolioHealthFilter = 'all' | ProjectHealthStatus | 'unset';

export const healthBadgeVariant = projectHealthVariant;

export function healthSelectToneClass(health: ProjectHealthStatus | null): string {
  if (health === 'on_track') return '[&>select]:border-success/40 [&>select]:bg-success/10 [&>select]:text-success';
  if (health === 'at_risk') return '[&>select]:border-warning/40 [&>select]:bg-warning/10 [&>select]:text-warning';
  if (health === 'off_track') {
    return '[&>select]:border-destructive/40 [&>select]:bg-destructive/10 [&>select]:text-destructive';
  }
  return '[&>select]:border-border [&>select]:bg-muted/40 [&>select]:text-muted-foreground';
}

function memberDisplayName(m: { displayName: string | null; email: string | null; userId: string }): string {
  return m.displayName?.trim() || m.email?.trim() || m.userId.slice(0, 8);
}

function formatBudgetCellText(
  project: ProjectPortfolioItem,
  locale: 'vi' | 'en',
  hoursUnit: string,
): { primary: string; secondary: string | null; toneClass: string } | null {
  const summary = project.budgetSummary;
  if (!summary?.hasBudget) return null;

  const burnFloor = effectiveProjectBudgetBurnFloorInt(summary);
  const toneClass =
    summary.status === 'over_100'
      ? 'text-destructive'
      : summary.status === 'warning_80'
        ? 'text-warning'
        : 'text-foreground';

  if (summary.budgetAmount !== null) {
    const spent = formatDecimalMoney(summary.spentAmount, locale);
    const budget = formatDecimalMoney(summary.budgetAmount, locale);
    return {
      primary: burnFloor !== null ? `${burnFloor}%` : `${spent}/${budget}`,
      secondary: `${spent} / ${budget} ${summary.currency}`,
      toneClass,
    };
  }

  if (summary.budgetHours !== null) {
    const used = formatDecimalHours(summary.hoursUsed, locale);
    const cap = formatDecimalHours(summary.budgetHours, locale);
    return {
      primary: burnFloor !== null ? `${burnFloor}%` : `${used}/${cap} ${hoursUnit}`,
      secondary: `${used} / ${cap} ${hoursUnit}`,
      toneClass,
    };
  }

  return null;
}

function InlineScheduleEditor({
  project,
  busy,
  onSave,
}: {
  project: ProjectPortfolioItem;
  busy: boolean;
  onSave: (projectId: string, startOn: string | null, targetOn: string | null, onDone: () => void) => void;
}) {
  const t = useTranslations('projects.portfolio');
  const tc = useTranslations('common');
  const f = useFormat();
  const baseId = useId();
  const [open, setOpen] = useState(false);
  const [startDraft, setStartDraft] = useState(project.startOn ?? '');
  const [targetDraft, setTargetDraft] = useState(project.targetOn ?? '');
  const [rangeError, setRangeError] = useState<string | null>(null);

  const span = resolveEffectiveProjectSpan(project);
  const canEdit = project.canManage && project.status !== 'archived';

  const handleOpenChange = (next: boolean) => {
    if (next) {
      setStartDraft(project.startOn ?? '');
      setTargetDraft(project.targetOn ?? '');
      setRangeError(null);
    }
    setOpen(next);
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    const cleanStart = startDraft.trim();
    const cleanTarget = targetDraft.trim();
    if ((cleanStart && !isCalendarDate(cleanStart)) || (cleanTarget && !isCalendarDate(cleanTarget))) {
      setRangeError(t('invalidDateFormat'));
      return;
    }
    if (cleanStart && cleanTarget && cleanTarget < cleanStart) {
      setRangeError(t('invalidDateRange'));
      return;
    }
    setRangeError(null);
    onSave(project.id, cleanStart || null, cleanTarget || null, () => setOpen(false));
  };

  const dateDisplay = span ? (
    <span className="inline-flex flex-wrap items-center gap-1.5 text-xs tabular-nums">
      <span>
        {f.date(`${span.startOn}T00:00:00Z`)} {'->'} {f.date(`${span.targetOn}T00:00:00Z`)}
      </span>
      {span.isDerived && (
        <Badge
          variant="outline"
          className="border-dashed text-xs font-normal text-muted-foreground"
          data-testid={`portfolio-derived-date-${project.id}`}
        >
          {t('derivedBadge')}
        </Badge>
      )}
    </span>
  ) : (
    <span className="text-xs text-muted-foreground">{t('unscheduled')}</span>
  );

  if (!canEdit) {
    return <div data-testid={`portfolio-schedule-readonly-${project.id}`}>{dateDisplay}</div>;
  }

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger
        data-testid={`portfolio-schedule-trigger-${project.id}`}
        render={
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-auto min-h-11 justify-start px-2 py-1.5 text-left font-normal md:min-h-8"
          />
        }
      >
        <span className="sr-only">{t('editDatesAria', { name: project.name })}: </span>
        {dateDisplay}
      </PopoverTrigger>
      <PopoverContent className="w-72" data-testid={`portfolio-schedule-popover-${project.id}`}>
        <PopoverTitle className="text-sm">{t('editDatesTitle')}</PopoverTitle>
        <form onSubmit={handleSubmit} className="mt-3 space-y-3">
          <div className="space-y-1">
            <Label htmlFor={`${baseId}-start`} className="text-xs">
              {t('startOnLabel')}
            </Label>
            <Input
              id={`${baseId}-start`}
              type="date"
              value={startDraft}
              onChange={(e) => {
                setStartDraft(e.target.value);
                setRangeError(null);
              }}
              className="min-h-11 md:min-h-9"
              data-testid={`portfolio-start-input-${project.id}`}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor={`${baseId}-target`} className="text-xs">
              {t('targetOnLabel')}
            </Label>
            <Input
              id={`${baseId}-target`}
              type="date"
              value={targetDraft}
              onChange={(e) => {
                setTargetDraft(e.target.value);
                setRangeError(null);
              }}
              className="min-h-11 md:min-h-9"
              data-testid={`portfolio-target-input-${project.id}`}
            />
          </div>
          {rangeError && <ErrorText>{rangeError}</ErrorText>}
          <div className="flex items-center justify-between gap-2 pt-1">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="min-h-11 md:min-h-8"
              disabled={busy || (project.startOn === null && project.targetOn === null)}
              onClick={() => onSave(project.id, null, null, () => setOpen(false))}
              data-testid={`portfolio-dates-clear-${project.id}`}
            >
              {t('clearDates')}
            </Button>
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11 md:min-h-8"
                onClick={() => setOpen(false)}
              >
                {tc('cancel')}
              </Button>
              <Button
                type="submit"
                size="sm"
                className="min-h-11 md:min-h-8"
                disabled={busy}
                data-testid={`portfolio-dates-save-${project.id}`}
              >
                {t('saveDates')}
              </Button>
            </div>
          </div>
        </form>
      </PopoverContent>
    </Popover>
  );
}

export interface ProjectPortfolioViewProps {
  slug: string;
  data: ProjectPortfolioOverviewResult | undefined;
  isPending: boolean;
  error: unknown;
  isFetching: boolean;
  refetch: () => void;
  healthFilter: PortfolioHealthFilter;
  ownerFilter: string;
  hrOkrFilter?: string | undefined;
  hrOkrOptions?: readonly HrOkrAlignmentObjective[] | undefined;
  search: string;
  includeArchived: boolean;
  onHealthFilterChange: (next: PortfolioHealthFilter) => void;
  onOwnerFilterChange: (next: string) => void;
  onHrOkrFilterChange?: ((next: string) => void) | undefined;
  onSearchChange: (next: string) => void;
  onIncludeArchivedChange: (next: boolean) => void;
  initialSummaryExpanded?: boolean | undefined;
}

export function ProjectPortfolioView({
  slug,
  data,
  isPending,
  error,
  isFetching,
  refetch,
  healthFilter,
  ownerFilter,
  hrOkrFilter = '',
  hrOkrOptions = [],
  search,
  includeArchived,
  onHealthFilterChange,
  onOwnerFilterChange,
  onHrOkrFilterChange,
  onSearchChange,
  onIncludeArchivedChange,
  initialSummaryExpanded = false,
}: ProjectPortfolioViewProps) {
  const t = useTranslations('projects');
  const tp = useTranslations('projects.portfolio');
  const tcg = useTranslations('projects.cashGap');
  const tra = useTranslations('projects.retainerAdvisor');
  const f = useFormat();
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const [savingProjectId, setSavingProjectId] = useState<string | null>(null);
  const [briefOpen, setBriefOpen] = useState(false);
  const [cashGapOpen, setCashGapOpen] = useState(false);
  const [retainerAdvisorOpen, setRetainerAdvisorOpen] = useState(false);
  const [summaryExpanded, setSummaryExpanded] = useState(initialSummaryExpanded);

  const updateProject = useMutation(orpc.projects.update.mutationOptions());

  const handleHealthChange = (project: ProjectPortfolioItem, rawValue: string) => {
    const nextHealth: ProjectHealthStatus | null =
      rawValue === '' ? null : (rawValue as ProjectHealthStatus);
    setSavingProjectId(project.id);
    updateProject.mutate(
      {
        projectId: project.id,
        healthStatus: nextHealth,
        idempotencyKey: crypto.randomUUID(),
      },
      {
        onSuccess: () => {
          void refreshProjectQueries();
          toast(tp('healthSaved'), 'success');
        },
        onError: (err) => {
          toast(errorMessage(err), 'error');
        },
        onSettled: () => {
          setSavingProjectId((curr) => (curr === project.id ? null : curr));
        },
      },
    );
  };

  const handleDatesSave = (
    projectId: string,
    startOn: string | null,
    targetOn: string | null,
    onDone: () => void,
  ) => {
    setSavingProjectId(projectId);
    updateProject.mutate(
      {
        projectId,
        startOn,
        targetOn,
        idempotencyKey: crypto.randomUUID(),
      },
      {
        onSuccess: () => {
          void refreshProjectQueries();
          toast(tp('datesSaved'), 'success');
          onDone();
        },
        onError: (err) => {
          toast(errorMessage(err), 'error');
        },
        onSettled: () => {
          setSavingProjectId((curr) => (curr === projectId ? null : curr));
        },
      },
    );
  };

  const handleExportCsv = () => {
    if (!data || data.projects.length === 0) return;
    const csv = buildPortfolioCsv(
      data.projects,
      {
        headers: {
          project: tp('columns.project'),
          status: tp('csv.status'),
          visibility: tp('csv.visibility'),
          health: tp('columns.health'),
          startOn: tp('startOnLabel'),
          targetOn: tp('targetOnLabel'),
          scheduleSource: tp('csv.scheduleSource'),
          progress: tp('columns.progress'),
          tasks: tp('csv.tasks'),
          overdue: tp('columns.overdue'),
          budgetBurn: tp('columns.budget'),
          actualCost: tp('csv.actualCost'),
          grossMargin: tp('csv.grossMargin'),
          owner: tp('columns.owner'),
        },
        statusLabels: {
          active: t('status.active'),
          on_hold: t('status.on_hold'),
          done: t('status.done'),
          archived: t('status.archived'),
        },
        visibilityLabels: {
          org: t('visibility.org'),
          private: t('visibility.privateBadge'),
        },
        healthLabels: {
          on_track: tp('health.on_track'),
          at_risk: tp('health.at_risk'),
          off_track: tp('health.off_track'),
          unset: tp('health.unset'),
        },
        scheduleSourceExplicit: tp('csv.sourceExplicit'),
        scheduleSourceDerived: tp('csv.sourceDerived'),
        scheduleSourceUnset: tp('csv.sourceUnset'),
        unassignedOwner: tp('unassigned'),
      },
      activeMetaFields,
    );
    downloadPortfolioCsv(csv, data.asOfDate);
  };

  const projects = data?.projects ?? [];
  const owners = data?.owners ?? [];
  const workload = data?.workload ?? [];
  const totals = data?.totals;
  const cashLoopByCurrency = data?.cashLoopByCurrency ?? [];
  const hasManageableProjects =
    cashLoopByCurrency.length > 0 || projects.some((p) => p.canManage);
  const activeMetaFields = (data?.metaFields ?? []).filter((mf) => mf.archivedAt === null);
  const hasNumericMetaFields = activeMetaFields.some(
    (mf) => mf.fieldType === 'money' || mf.fieldType === 'number',
  );
  const metaRollups = hasNumericMetaFields
    ? resolvePortfolioFieldRollups(activeMetaFields, projects, data?.metaFieldRollups)
    : [];
  const metaRollupByFieldId = new Map(metaRollups.map((r) => [r.fieldId, r]));
  const hasSummaryContent = Boolean((totals && totals.projectCount > 0) || workload.length > 0);

  return (
    <div className="space-y-4" data-testid="projects-portfolio-view">
      {/* Compact filter + export toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <NativeSelect
            value={healthFilter}
            onChange={(e) => onHealthFilterChange(e.target.value as PortfolioHealthFilter)}
            aria-label={tp('filters.healthLabel')}
            className="w-40 [&>select]:min-h-11 md:[&>select]:min-h-9"
            data-testid="portfolio-health-filter"
          >
            <NativeSelectOption value="all">{tp('filters.healthAll')}</NativeSelectOption>
            {PORTFOLIO_HEALTH_OPTIONS.map((h) => (
              <NativeSelectOption key={h} value={h}>
                {tp(`health.${h}`)}
              </NativeSelectOption>
            ))}
            <NativeSelectOption value="unset">{tp('health.unset')}</NativeSelectOption>
          </NativeSelect>

          <NativeSelect
            value={ownerFilter}
            onChange={(e) => onOwnerFilterChange(e.target.value)}
            aria-label={tp('filters.ownerLabel')}
            className="w-44 [&>select]:min-h-11 md:[&>select]:min-h-9"
            data-testid="portfolio-owner-filter"
          >
            <NativeSelectOption value="">{tp('filters.ownerAll')}</NativeSelectOption>
            {owners.map((owner) => (
              <NativeSelectOption key={owner.userId} value={owner.userId}>
                {memberDisplayName(owner)}
              </NativeSelectOption>
            ))}
          </NativeSelect>

          {onHrOkrFilterChange && (hrOkrOptions.length > 0 || hrOkrFilter !== '') && (
            <NativeSelect
              value={hrOkrFilter}
              onChange={(e) => onHrOkrFilterChange(e.target.value)}
              aria-label={tp('filters.companyOkrLabel')}
              className="w-full sm:w-52 [&>select]:min-h-11 md:[&>select]:min-h-9"
              data-testid="portfolio-hr-okr-filter"
            >
              <NativeSelectOption value="">{tp('filters.companyOkrAll')}</NativeSelectOption>
              {hrOkrFilter !== '' && !hrOkrOptions.some((obj) => obj.id === hrOkrFilter) && (
                <NativeSelectOption value={hrOkrFilter}>{t('hrOkr.restrictedBadge')}</NativeSelectOption>
              )}
              {hrOkrOptions.map((obj) => (
                <NativeSelectOption key={obj.id} value={obj.id}>
                  {`${obj.quarter} · ${obj.title}`}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          )}

          <div className="w-full sm:w-56">
            <Input
              type="search"
              aria-label={t('searchLabel')}
              placeholder={tp('filters.searchPlaceholder')}
              value={search}
              maxLength={120}
              onChange={(e) => onSearchChange(e.target.value)}
              className="min-h-11 md:min-h-9"
              data-testid="portfolio-search-input"
            />
          </div>

          <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-md px-2 text-xs text-muted-foreground md:min-h-9">
            <Checkbox
              checked={includeArchived}
              onCheckedChange={(checked) => onIncludeArchivedChange(checked === true)}
              data-testid="portfolio-include-archived"
            />
            <span>{tp('filters.includeArchived')}</span>
          </label>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {hasSummaryContent && (
            <Button
              type="button"
              variant={summaryExpanded ? 'secondary' : 'outline'}
              size="sm"
              aria-expanded={summaryExpanded}
              className="min-h-11 md:min-h-9"
              onClick={() => setSummaryExpanded((prev) => !prev)}
              data-testid="portfolio-summary-toggle"
            >
              <ProjectIcon name="filters" />
              <span>{tp('summaryToggle')}</span>
            </Button>
          )}
          <Button
            type="button"
            variant="secondary"
            size="sm"
            className="min-h-11 md:min-h-9"
            onClick={() => setBriefOpen(true)}
            data-testid="portfolio-vy-brief-trigger"
          >
            <ProjectIcon name="sparkles" />
            {tp('brief.trigger')}
          </Button>
          {hasManageableProjects && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11 md:min-h-9"
              onClick={() => setCashGapOpen(true)}
              data-testid="portfolio-cash-gap-vy-trigger"
            >
              <ProjectIcon name="sparkles" />
              {tcg('triggerBtn')}
            </Button>
          )}
          {hasManageableProjects && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11 md:min-h-9"
              onClick={() => setRetainerAdvisorOpen(true)}
              data-testid="portfolio-retainer-advisor-vy-trigger"
            >
              <ProjectIcon name="sparkles" />
              {tra('triggerBtn')}
            </Button>
          )}
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-11 md:min-h-9"
            disabled={projects.length === 0}
            onClick={handleExportCsv}
            data-testid="portfolio-export-csv"
          >
            <ProjectIcon name="download" />
            {tp('exportCsv')}
          </Button>
        </div>
      </div>

      {isPending ? (
        <ListSkeleton />
      ) : error ? (
        <LoadError error={error} refetch={refetch} isFetching={isFetching} />
      ) : (
        <>
          {/* Collapsible KPI & Workload summary strips */}
          {summaryExpanded && totals && totals.projectCount > 0 && (
            <div
              className="grid grid-cols-2 gap-3 sm:grid-cols-4"
              data-testid="portfolio-summary-strip"
            >
              <Card className="p-3">
                <p className="text-xs text-muted-foreground">{tp('summary.projects')}</p>
                <p className="mt-1 text-lg font-semibold tabular-nums text-foreground">
                  {totals.projectCount}
                </p>
              </Card>
              <Card className="p-3">
                <p className="text-xs text-muted-foreground">{tp('summary.onTrack')}</p>
                <p className="mt-1 text-lg font-semibold tabular-nums text-success">
                  {totals.onTrackCount}
                </p>
              </Card>
              <Card className="p-3">
                <p className="text-xs text-muted-foreground">{tp('summary.atRiskOrOffTrack')}</p>
                <p className="mt-1 text-lg font-semibold tabular-nums text-warning">
                  {totals.atRiskCount + totals.offTrackCount}
                </p>
              </Card>
              <Card className="p-3">
                <p className="text-xs text-muted-foreground">{tp('summary.overdueTasks')}</p>
                <p
                  className={cn(
                    'mt-1 text-lg font-semibold tabular-nums',
                    totals.overdueTasks > 0 ? 'text-destructive' : 'text-foreground',
                  )}
                >
                  {totals.overdueTasks}
                </p>
              </Card>
            </div>
          )}

          {/* Owner / Assignee Workload Bottleneck Strip */}
          {summaryExpanded && workload.length > 0 && (
            <Card className="p-3.5" data-testid="portfolio-workload-strip">
              <div className="mb-2.5 flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                  <ProjectIcon name="users" className="size-3.5 text-muted-foreground" />
                  <span>{tp('workload.title')}</span>
                </div>
                <span className="text-xs text-muted-foreground">{tp('workload.hint')}</span>
              </div>
              <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
                {workload.slice(0, 8).map((item) => (
                  <div
                    key={item.userId}
                    className="flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/25 px-3 py-2 text-xs"
                    data-testid={`portfolio-workload-card-${item.userId}`}
                  >
                    <div className="min-w-0">
                      <p className="truncate font-medium text-foreground">{memberDisplayName(item)}</p>
                      <p className="tabular-nums text-muted-foreground">
                        {tp('workload.activeAndProjects', {
                          active: String(item.activeTaskCount),
                          projects: String(item.projectCount),
                        })}
                      </p>
                    </div>
                    {item.overdueTaskCount > 0 ? (
                      <Badge variant="destructive" className="shrink-0 tabular-nums">
                        {tp('workload.overdueBadge', { count: String(item.overdueTaskCount) })}
                      </Badge>
                    ) : (
                      <Badge variant="outline" className="shrink-0 tabular-nums text-muted-foreground">
                        {tp('workload.noOverdue')}
                      </Badge>
                    )}
                  </div>
                ))}
              </div>
            </Card>
          )}

          {/* Manager-only per-currency Milestone Cash-Loop Summary Strip (never mixes currencies) */}
          {cashLoopByCurrency.length > 0 && (
            <Card className="space-y-3 p-3.5" data-testid="portfolio-cash-loop-strip">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-sm font-semibold text-foreground">{tcg('stripTitle')}</h2>
                  <p className="text-xs text-muted-foreground">{tcg('stripHint')}</p>
                </div>
              </div>
              <div className="space-y-3">
                {cashLoopByCurrency.map((bucket) => {
                  const hasGap = money(bucket.cashGapAmount).greaterThan(money('0'));
                  const pctDisplay =
                    bucket.collectionPct !== null
                      ? locale === 'vi'
                        ? bucket.collectionPct.replace('.', ',')
                        : bucket.collectionPct
                      : null;
                  return (
                    <div
                      key={bucket.currency}
                      className="space-y-2 rounded-lg border border-border/70 bg-muted/15 p-3"
                      data-testid={`portfolio-cash-loop-currency-${bucket.currency}`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge variant="outline" className="text-xs font-medium">
                            {bucket.currency}
                          </Badge>
                          {pctDisplay !== null && (
                            <span className="text-xs text-muted-foreground tabular-nums">
                              {tcg('collectionPctLabel', { pct: pctDisplay })}
                            </span>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          {bucket.readyForAcceptanceCount > 0 && (
                            <Badge
                              variant="brand"
                              className="text-xs tabular-nums"
                              data-testid={`portfolio-cash-loop-ready-${bucket.currency}`}
                            >
                              {tcg('readyBadge', { count: String(bucket.readyForAcceptanceCount) })}
                            </Badge>
                          )}
                          {bucket.overdueCount > 0 && (
                            <Badge
                              variant="destructive"
                              className="text-xs tabular-nums"
                              data-testid={`portfolio-cash-loop-overdue-${bucket.currency}`}
                            >
                              {tcg('overdueBadge', { count: String(bucket.overdueCount) })}
                            </Badge>
                          )}
                        </div>
                      </div>
                      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                        <div className="rounded-md border border-border/60 bg-card px-3 py-2">
                          <p className="text-xs text-muted-foreground">{tcg('metricPendingAcceptance')}</p>
                          <p
                            className="mt-0.5 text-sm font-semibold text-foreground tabular-nums"
                            data-testid={`portfolio-cash-loop-pending-${bucket.currency}`}
                          >
                            {formatDecimalMoney(bucket.pendingAcceptanceAmount, locale)} {bucket.currency}
                          </p>
                        </div>
                        <div className="rounded-md border border-border/60 bg-card px-3 py-2">
                          <p className="text-xs text-muted-foreground">{tcg('metricBilled')}</p>
                          <p
                            className="mt-0.5 text-sm font-semibold text-foreground tabular-nums"
                            data-testid={`portfolio-cash-loop-billed-${bucket.currency}`}
                          >
                            {formatDecimalMoney(bucket.billedAmount, locale)} {bucket.currency}
                          </p>
                        </div>
                        <div className="rounded-md border border-border/60 bg-card px-3 py-2">
                          <p className="text-xs text-muted-foreground">{tcg('metricCollected')}</p>
                          <p
                            className="mt-0.5 text-sm font-semibold text-success tabular-nums"
                            data-testid={`portfolio-cash-loop-collected-${bucket.currency}`}
                          >
                            {formatDecimalMoney(bucket.collectedAmount, locale)} {bucket.currency}
                          </p>
                        </div>
                        <div className="rounded-md border border-border/60 bg-card px-3 py-2">
                          <p className="text-xs text-muted-foreground">{tcg('metricCashGap')}</p>
                          <p
                            className={cn(
                              'mt-0.5 text-sm font-semibold tabular-nums',
                              hasGap ? 'text-destructive' : 'text-foreground',
                            )}
                            data-testid={`portfolio-cash-loop-gap-${bucket.currency}`}
                          >
                            {formatDecimalMoney(bucket.cashGapAmount, locale)} {bucket.currency}
                          </p>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </Card>
          )}

          {projects.length === 0 ? (
            <Empty
              title={tp('emptyTitle')}
              hint={tp('emptyHint')}
            />
          ) : (
            <>
              {data?.truncated && (
                <p className="text-xs text-muted-foreground">
                  {t('truncated', { count: String(projects.length) })}
                </p>
              )}
              <Card className="overflow-hidden">
                <Table
                  data-testid="portfolio-table"
                  container={{
                    tabIndex: 0,
                    role: 'region',
                    'aria-label': tp('tableAria'),
                  }}
                >
                  <TableHeader>
                    <TableRow>
                      <TableHead className="min-w-52">{tp('columns.project')}</TableHead>
                      <TableHead className="min-w-44">{tp('columns.companyOkr')}</TableHead>
                      <TableHead className="min-w-40">{tp('columns.health')}</TableHead>
                      <TableHead className="min-w-52">{tp('columns.schedule')}</TableHead>
                      <TableHead className="min-w-36">{tp('columns.progress')}</TableHead>
                      <TableHead className="w-24 text-right">{tp('columns.overdue')}</TableHead>
                      <TableHead className="min-w-36">{tp('columns.budget')}</TableHead>
                      <TableHead className="min-w-44">{tp('columns.actualCost')}</TableHead>
                      <TableHead className="min-w-36">{tp('columns.owner')}</TableHead>
                      {activeMetaFields.map((mf) => (
                        <TableHead
                          key={mf.id}
                          className={cn(
                            'min-w-36',
                            (mf.fieldType === 'money' || mf.fieldType === 'number') && 'text-right',
                          )}
                          data-testid={`portfolio-meta-head-${mf.id}`}
                        >
                          {mf.label}
                        </TableHead>
                      ))}
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {projects.map((project) => {
                      const canEdit = project.canManage && project.status !== 'archived';
                      const isRowBusy = savingProjectId === project.id && updateProject.isPending;
                      const budgetCell = formatBudgetCellText(project, locale, tp('hoursUnit'));
                      const metaValueByFieldId = new Map(
                        (project.metaFieldValues ?? []).map((v) => [v.fieldId, v]),
                      );

                      return (
                        <TableRow key={project.id} data-testid={`portfolio-row-${project.id}`}>
                          <TableCell>
                            <div className="flex flex-wrap items-center gap-1.5">
                              <Link
                                to="/$slug/projects/$id"
                                params={{ slug, id: project.id }}
                                className="font-medium text-foreground hover:text-primary hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                                data-testid={`portfolio-project-link-${project.id}`}
                              >
                                {project.name}
                              </Link>
                              {project.visibility === 'private' && (
                                <Badge variant="secondary" className="gap-1 text-xs">
                                  <VisibilityIcon shared={false} className="size-3" />
                                  {t('visibility.privateBadge')}
                                </Badge>
                              )}
                              {project.status !== 'active' && (
                                <Badge variant={projectStatusVariant(project.status)} className="text-xs">
                                  {t(`status.${project.status}`)}
                                </Badge>
                              )}
                            </div>
                          </TableCell>

                          <TableCell data-testid={`portfolio-okr-cell-${project.id}`}>
                            {project.hrAlignment ? (
                              <ProjectHrOkrBadge
                                alignment={project.hrAlignment}
                                testId={`portfolio-okr-badge-${project.id}`}
                                compact
                              />
                            ) : (
                              <span className="text-xs text-muted-foreground">-</span>
                            )}
                          </TableCell>

                          <TableCell>
                            {canEdit ? (
                              <NativeSelect
                                value={project.healthStatus ?? ''}
                                disabled={isRowBusy}
                                aria-label={tp('editHealthAria', { name: project.name })}
                                onChange={(e) => handleHealthChange(project, e.target.value)}
                                className={cn(
                                  'w-36 [&>select]:min-h-11 md:[&>select]:min-h-8 [&>select]:text-xs',
                                  healthSelectToneClass(project.healthStatus),
                                )}
                                data-testid={`portfolio-health-select-${project.id}`}
                              >
                                <NativeSelectOption value="">{tp('health.unset')}</NativeSelectOption>
                                {PORTFOLIO_HEALTH_OPTIONS.map((h) => (
                                  <NativeSelectOption key={h} value={h}>
                                    {tp(`health.${h}`)}
                                  </NativeSelectOption>
                                ))}
                              </NativeSelect>
                            ) : (
                              <Badge
                                variant={healthBadgeVariant(project.healthStatus)}
                                data-testid={`portfolio-health-badge-${project.id}`}
                              >
                                {project.healthStatus
                                  ? tp(`health.${project.healthStatus}`)
                                  : tp('health.unset')}
                              </Badge>
                            )}
                          </TableCell>

                          <TableCell>
                            <InlineScheduleEditor
                              project={project}
                              busy={isRowBusy}
                              onSave={handleDatesSave}
                            />
                          </TableCell>

                          <TableCell>
                            <div className="space-y-1">
                              <div className="flex items-center justify-between gap-2 text-xs tabular-nums">
                                <span className="text-muted-foreground">
                                  {project.completedTasks}/{project.totalTasks}
                                </span>
                                <span className="font-medium text-foreground">{project.completionPct}%</span>
                              </div>
                              <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted" aria-hidden="true">
                                <div
                                  className={cn(
                                    'h-full rounded-full transition-all',
                                    project.completionPct === 100 && project.totalTasks > 0
                                      ? 'bg-success'
                                      : 'bg-primary',
                                  )}
                                  style={{ width: `${project.completionPct}%` }}
                                />
                              </div>
                            </div>
                          </TableCell>

                          <TableCell className="text-right tabular-nums">
                            {project.overdueTasks > 0 ? (
                              <Badge
                                variant="destructive"
                                data-testid={`portfolio-overdue-badge-${project.id}`}
                              >
                                {project.overdueTasks}
                              </Badge>
                            ) : (
                              <span className="text-xs text-muted-foreground">0</span>
                            )}
                          </TableCell>

                          <TableCell>
                            <div className="space-y-1">
                              {budgetCell ? (
                                <div className="text-xs tabular-nums">
                                  <p className={cn('font-medium', budgetCell.toneClass)}>{budgetCell.primary}</p>
                                  {budgetCell.secondary && (
                                    <p className="text-xs text-muted-foreground">{budgetCell.secondary}</p>
                                  )}
                                </div>
                              ) : !project.canManage ||
                                (!project.milestoneBillingSummary?.hasBillableMilestones &&
                                  !project.retainerSummary) ? (
                                <span className="text-xs text-muted-foreground">-</span>
                              ) : null}
                              {project.canManage && project.retainerSummary && (
                                <div
                                  className="flex flex-wrap items-center gap-1"
                                  data-testid={`portfolio-retainer-row-${project.id}`}
                                >
                                  {project.retainerSummary.burnPct !== null ? (
                                    <Badge
                                      variant={
                                        project.retainerSummary.burnStatus === 'over_100'
                                          ? 'destructive'
                                          : project.retainerSummary.burnStatus === 'warning_80'
                                            ? 'warning'
                                            : project.retainerSummary.burnStatus === 'healthy'
                                              ? 'success'
                                              : 'outline'
                                      }
                                      className="text-xs tabular-nums"
                                      data-testid={`portfolio-retainer-burn-chip-${project.id}`}
                                    >
                                      {project.retainerSummary.burnStatus === 'over_100'
                                        ? tra('rowChipBurnOver', {
                                            pct:
                                              locale === 'vi'
                                                ? project.retainerSummary.burnPct.replace('.', ',')
                                                : project.retainerSummary.burnPct,
                                          })
                                        : tra('rowChipBurnPct', {
                                            pct:
                                              locale === 'vi'
                                                ? project.retainerSummary.burnPct.replace('.', ',')
                                                : project.retainerSummary.burnPct,
                                          })}
                                    </Badge>
                                  ) : (
                                    <Badge
                                      variant="outline"
                                      className="text-xs tabular-nums"
                                      data-testid={`portfolio-retainer-burn-chip-${project.id}`}
                                    >
                                      {tra('rowChipNoCap', {
                                        hours: formatDecimalHours(
                                          project.retainerSummary.usedBillableHours,
                                          locale,
                                        ),
                                      })}
                                    </Badge>
                                  )}
                                  {project.retainerSummary.renewalStatus !== 'none' && (
                                    <Badge
                                      variant={
                                        project.retainerSummary.renewalStatus === 'expired'
                                          ? 'destructive'
                                          : 'warning'
                                      }
                                      className="text-xs tabular-nums"
                                      data-testid={`portfolio-retainer-renewal-chip-${project.id}`}
                                    >
                                      {project.retainerSummary.renewalStatus === 'expired'
                                        ? tra('rowChipRenewalExpired')
                                        : project.retainerSummary.daysUntilRenewal === 0
                                          ? tra('rowChipRenewalToday')
                                          : project.retainerSummary.renewalStatus === 'urgent_7'
                                            ? tra('rowChipRenewalUrgent', {
                                                days: String(project.retainerSummary.daysUntilRenewal ?? 0),
                                              })
                                            : tra('rowChipRenewalUpcoming', {
                                                days: String(project.retainerSummary.daysUntilRenewal ?? 0),
                                              })}
                                    </Badge>
                                  )}
                                </div>
                              )}
                              {project.canManage && project.milestoneBillingSummary?.hasBillableMilestones && (
                                <div
                                  className="flex flex-wrap items-center gap-1"
                                  data-testid={`portfolio-cash-loop-row-${project.id}`}
                                >
                                  {project.milestoneBillingSummary.currencies
                                    .filter((b) => money(b.cashGapAmount).greaterThan(money('0')))
                                    .map((b) => (
                                      <Badge key={b.currency} variant="warning" className="text-xs tabular-nums">
                                        {tcg('rowGapBadge', {
                                          amount: formatDecimalMoney(b.cashGapAmount, locale),
                                          currency: b.currency,
                                        })}
                                      </Badge>
                                    ))}
                                  {project.milestoneBillingSummary.overdueCount > 0 && (
                                    <Badge variant="destructive" className="text-xs tabular-nums">
                                      {tcg('rowOverdueBadge', {
                                        count: String(project.milestoneBillingSummary.overdueCount),
                                      })}
                                    </Badge>
                                  )}
                                  {project.milestoneBillingSummary.readyForAcceptanceCount > 0 && (
                                    <Badge variant="brand" className="text-xs tabular-nums">
                                      {tcg('rowPendingBadge', {
                                        count: String(project.milestoneBillingSummary.readyForAcceptanceCount),
                                      })}
                                    </Badge>
                                  )}
                                  {project.milestoneBillingSummary.overdueCount === 0 &&
                                    project.milestoneBillingSummary.readyForAcceptanceCount === 0 &&
                                    !project.milestoneBillingSummary.currencies.some((b) =>
                                      money(b.cashGapAmount).greaterThan(money('0')),
                                    ) &&
                                    project.milestoneBillingSummary.currencies[0]?.collectionPct !== null &&
                                    project.milestoneBillingSummary.currencies[0]?.collectionPct !== undefined && (
                                      <Badge variant="outline" className="text-xs tabular-nums">
                                        {tcg('rowCollectedBadge', {
                                          pct:
                                            locale === 'vi'
                                              ? project.milestoneBillingSummary.currencies[0].collectionPct.replace('.', ',')
                                              : project.milestoneBillingSummary.currencies[0].collectionPct,
                                        })}
                                      </Badge>
                                    )}
                                </div>
                              )}
                            </div>
                          </TableCell>

                          <TableCell data-testid={`portfolio-margin-cell-${project.id}`}>
                            {project.canManage && project.marginSummary?.hasCostData ? (
                              <div className="space-y-1 text-xs tabular-nums">
                                <p className="font-medium text-foreground">
                                  {tp('actualCostAmount', {
                                    amount: formatDecimalMoney(project.marginSummary.totalActualCostAmount, locale),
                                    currency: project.marginSummary.currency,
                                  })}
                                </p>
                                {project.marginSummary.grossMarginPct !== null && (
                                  <Badge
                                    variant={
                                      project.marginSummary.marginStatus === 'negative'
                                        ? 'destructive'
                                        : project.marginSummary.marginStatus === 'thin'
                                          ? 'warning'
                                          : 'success'
                                    }
                                    className="text-xs tabular-nums"
                                  >
                                    {project.marginSummary.marginStatus === 'negative'
                                      ? tp('marginNegativeBadge', {
                                          pct: formatDecimalMoney(
                                            project.marginSummary.grossMarginPct.replace(/^-/, ''),
                                            locale,
                                            false,
                                          ),
                                        })
                                      : tp('marginPctValue', {
                                          pct: formatSignedDecimalMoney(
                                            project.marginSummary.grossMarginPct,
                                            locale,
                                            false,
                                          ),
                                        })}
                                  </Badge>
                                )}
                              </div>
                            ) : (
                              <span className="text-xs text-muted-foreground">-</span>
                            )}
                          </TableCell>

                          <TableCell>
                            <span className="text-xs text-foreground">
                              {project.ownerName ?? tp('unassigned')}
                            </span>
                          </TableCell>
                          {activeMetaFields.map((mf) => {
                            const formatted = formatMetaFieldDisplayValue(mf, metaValueByFieldId.get(mf.id), {
                              money: f.money,
                              number: f.number,
                              date: f.date,
                            });
                            const isNumeric = mf.fieldType === 'money' || mf.fieldType === 'number';
                            return (
                              <TableCell
                                key={mf.id}
                                className={isNumeric ? 'text-right tabular-nums' : undefined}
                                data-testid={`portfolio-meta-cell-${project.id}-${mf.id}`}
                              >
                                {formatted === null ? (
                                  <span className="text-xs text-muted-foreground">-</span>
                                ) : mf.fieldType === 'select' && formatted.option ? (
                                  <Badge
                                    variant="outline"
                                    className={cn('gap-1 text-xs', PROJECT_LABEL_TONE[formatted.option.colorToken])}
                                  >
                                    <span
                                      className={`size-1.5 shrink-0 rounded-full ${PROJECT_LABEL_SWATCH[formatted.option.colorToken]}`}
                                      aria-hidden="true"
                                    />
                                    <span className="max-w-36 truncate">{formatted.text}</span>
                                  </Badge>
                                ) : (
                                  <span className="inline-block max-w-48 truncate align-middle text-xs text-foreground">
                                    {formatted.text}
                                  </span>
                                )}
                              </TableCell>
                            );
                          })}
                        </TableRow>
                      );
                    })}
                  </TableBody>
                  {hasNumericMetaFields && projects.length > 0 && (
                    <TableFooter data-testid="portfolio-totals-footer">
                      <TableRow data-testid="portfolio-totals-row">
                        <TableCell className="text-xs font-semibold text-foreground">
                          {data?.truncated
                            ? `${tp('totalsRowLabel')} (${tp('totalsTruncatedShort')})`
                            : tp('totalsRowLabel')}
                        </TableCell>
                        <TableCell />
                        <TableCell />
                        <TableCell />
                        <TableCell />
                        <TableCell />
                        <TableCell />
                        <TableCell />
                        <TableCell />
                        {activeMetaFields.map((mf) => {
                          if (mf.fieldType !== 'money' && mf.fieldType !== 'number') {
                            return <TableCell key={mf.id} />;
                          }
                          const rollup = metaRollupByFieldId.get(mf.id);
                          if (!rollup || rollup.totalsByCurrency.length === 0) {
                            return (
                              <TableCell
                                key={mf.id}
                                className="text-right text-xs text-muted-foreground tabular-nums"
                                data-testid={`portfolio-totals-cell-${mf.id}`}
                              >
                                -
                              </TableCell>
                            );
                          }
                          if (mf.fieldType === 'number') {
                            const entry = rollup.totalsByCurrency[0];
                            return (
                              <TableCell
                                key={mf.id}
                                className="text-right text-xs font-semibold text-foreground tabular-nums"
                                data-testid={`portfolio-totals-cell-${mf.id}`}
                              >
                                {entry ? f.number(entry.sum) : '-'}
                              </TableCell>
                            );
                          }
                          return (
                            <TableCell
                              key={mf.id}
                              className="text-right tabular-nums"
                              data-testid={`portfolio-totals-cell-${mf.id}`}
                            >
                              <div className="flex flex-col items-end gap-0.5">
                                {rollup.totalsByCurrency.map((entry) => {
                                  const code =
                                    entry.currencyCode ?? mf.currencyCode ?? PROJECT_META_FIELD_DEFAULT_CURRENCY;
                                  return (
                                    <span
                                      key={code}
                                      className="text-xs font-semibold text-foreground"
                                      data-testid={`portfolio-totals-currency-${mf.id}-${code}`}
                                    >
                                      {`${f.money(entry.sum, code)} (${tp('totalsCountHint', { count: String(entry.count) })})`}
                                    </span>
                                  );
                                })}
                              </div>
                            </TableCell>
                          );
                        })}
                      </TableRow>
                    </TableFooter>
                  )}
                </Table>
              </Card>
            </>
          )}
        </>
      )}

      <ProjectPortfolioBriefDialog
        slug={slug}
        open={briefOpen}
        onOpenChange={setBriefOpen}
        includeArchived={includeArchived}
        projects={projects}
      />
      <ProjectCashGapBriefDialog
        slug={slug}
        open={cashGapOpen}
        onOpenChange={setCashGapOpen}
        includeArchived={includeArchived}
      />
      <ProjectRetainerAdvisorDialog
        slug={slug}
        open={retainerAdvisorOpen}
        onOpenChange={setRetainerAdvisorOpen}
      />
    </div>
  );
}
