// SPDX-License-Identifier: AGPL-3.0-only
// Wave 34B Slice 3 (#10694): On-demand read-only @Vy Portfolio Margin Leak & Rate-Card Advisor dialog.
// Strictly Vy (gm) only, zero DB writes, lazy-mounted (#9293), cross-org & cache-epoch guarded (#9331/#9364),
// per-currency separated figures, anonymous M1..M6 utilization hotspots, >= 44px mobile touch targets,
// focusable scroll region, and 100% deterministic AI-off baseline.
import { useMutation } from '@tanstack/react-query';
import type {
  ProjectBudgetCurrency,
  ProjectMarginStatus,
  ProjectPortfolioMarginAuditResult,
  ProjectPortfolioUtilizationStatus,
} from '@ludy/kernel-contract';
import { useEffect, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { cn } from '@ludy/ui/lib/utils';
import { useAiAvailability } from '../../lib/ai-availability.ts';
import { errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { getCacheEpoch } from '../../lib/cache-epoch.ts';
import { captureCurrentOrg, isSameOrgContext } from '../../lib/project-optimistic.ts';
import { formatDecimalHours, formatDecimalMoney } from '../../lib/projects-time.ts';
import { ErrorText, ListSkeleton } from '../ui.tsx';

export interface ProjectMarginAuditFilters {
  fromOn?: string | undefined;
  toOn?: string | undefined;
  currency?: ProjectBudgetCurrency | undefined;
  includeArchived?: boolean | undefined;
}

export interface ProjectMarginAuditDialogProps {
  slug: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  filters?: ProjectMarginAuditFilters | undefined;
  initialAudit?: ProjectPortfolioMarginAuditResult | null | undefined;
}

export interface ProjectMarginAuditTriggerProps {
  slug: string;
  filters?: ProjectMarginAuditFilters | undefined;
  disabled?: boolean | undefined;
}

type MarginAuditStateNoticeKey =
  | 'stateOff'
  | 'statePaused'
  | 'stateForbidden'
  | 'stateBudget'
  | 'stateBusy'
  | 'stateUnavailable'
  | 'stateEmpty';

function marginAuditStateNoticeKey(
  state: ProjectPortfolioMarginAuditResult['aiState'],
): MarginAuditStateNoticeKey | null {
  switch (state) {
    case 'off':
      return 'stateOff';
    case 'paused':
      return 'statePaused';
    case 'forbidden':
      return 'stateForbidden';
    case 'budget':
      return 'stateBudget';
    case 'busy':
      return 'stateBusy';
    case 'unavailable':
      return 'stateUnavailable';
    case 'empty':
      return 'stateEmpty';
    default:
      return null;
  }
}

function formatPctDisplay(raw: string, locale: 'vi' | 'en'): string {
  const trimmed = raw.trim();
  return locale === 'vi' ? trimmed.replace('.', ',') : trimmed;
}

function marginHealthBadgeVariant(
  health: ProjectMarginStatus,
): 'destructive' | 'warning' | 'secondary' | 'outline' {
  switch (health) {
    case 'negative':
      return 'destructive';
    case 'thin':
      return 'warning';
    case 'healthy':
      return 'secondary';
    default:
      return 'outline';
  }
}

function utilizationStatusBadgeVariant(
  status: ProjectPortfolioUtilizationStatus,
): 'destructive' | 'warning' | 'secondary' | 'outline' {
  switch (status) {
    case 'overloaded':
      return 'destructive';
    case 'high':
      return 'warning';
    case 'underutilized':
      return 'outline';
    case 'optimal':
      return 'secondary';
    default:
      return 'outline';
  }
}

function serializeFiltersKey(filters: ProjectMarginAuditFilters | undefined): string {
  if (!filters) return ':::';
  return `${filters.fromOn ?? ''}:${filters.toOn ?? ''}:${filters.currency ?? ''}:${filters.includeArchived ? '1' : '0'}`;
}

function buildAuditRequestPayload(
  locale: 'vi' | 'en',
  filters: ProjectMarginAuditFilters | undefined,
) {
  return {
    language: locale,
    ...(filters?.fromOn !== undefined && filters?.toOn !== undefined
      ? { fromOn: filters.fromOn, toOn: filters.toOn }
      : {}),
    ...(filters?.currency !== undefined ? { currency: filters.currency } : {}),
    ...(filters?.includeArchived ? { includeArchived: true } : {}),
  };
}

function ProjectMarginAuditDialogContent({
  slug,
  open,
  onOpenChange,
  filters,
  initialAudit = null,
}: ProjectMarginAuditDialogProps) {
  const tm = useTranslations('projects.profitability.marginAudit');
  const tp = useTranslations('projects.profitability');
  const tc = useTranslations('common');
  const locale: 'vi' | 'en' = useLocale() === 'en' ? 'en' : 'vi';
  const filtersKey = serializeFiltersKey(filters);

  const activeSlugRef = useRef(slug);
  activeSlugRef.current = slug;
  const activeFiltersRef = useRef(filters);
  activeFiltersRef.current = filters;
  const activeFiltersKeyRef = useRef(filtersKey);
  activeFiltersKeyRef.current = filtersKey;
  const prevSlugRef = useRef(slug);
  const requestSeqRef = useRef(0);
  const hasFetchedOnOpenRef = useRef(false);

  const [audit, setAudit] = useState<ProjectPortfolioMarginAuditResult | null>(initialAudit);
  const [actionError, setActionError] = useState<string | null>(null);
  const [copyStatus, setCopyStatus] = useState<string | null>(null);

  const generateAudit = useMutation(
    orpc.projects.portfolioMarginAudit.mutationOptions({
      onMutate: () => {
        const seq = requestSeqRef.current + 1;
        requestSeqRef.current = seq;
        return {
          originOrg: captureCurrentOrg(),
          originSlug: activeSlugRef.current,
          originFiltersKey: activeFiltersKeyRef.current,
          originEpoch: getCacheEpoch(queryClient),
          seq,
        };
      },
      onSuccess: (res, _vars, context) => {
        const originOrg = context?.originOrg;
        const originSlug = context?.originSlug ?? '';
        const originFiltersKey = context?.originFiltersKey;
        const originEpoch = context?.originEpoch ?? getCacheEpoch(queryClient);
        const seq = context?.seq ?? requestSeqRef.current;
        if (
          requestSeqRef.current !== seq ||
          !isSameOrgContext(originOrg) ||
          (originSlug !== '' && activeSlugRef.current !== originSlug) ||
          activeFiltersKeyRef.current !== originFiltersKey ||
          getCacheEpoch(queryClient) !== originEpoch
        ) {
          return;
        }
        setAudit(res);
        setActionError(null);
        setCopyStatus(null);
      },
      onError: (err, _vars, context) => {
        const originOrg = context?.originOrg;
        const originSlug = context?.originSlug ?? '';
        const originFiltersKey = context?.originFiltersKey;
        const originEpoch = context?.originEpoch ?? getCacheEpoch(queryClient);
        const seq = context?.seq ?? requestSeqRef.current;
        if (
          requestSeqRef.current !== seq ||
          !isSameOrgContext(originOrg) ||
          (originSlug !== '' && activeSlugRef.current !== originSlug) ||
          activeFiltersKeyRef.current !== originFiltersKey ||
          getCacheEpoch(queryClient) !== originEpoch
        ) {
          return;
        }
        setActionError(errorMessage(err));
      },
    }),
  );

  const triggerFetch = () => {
    setActionError(null);
    setCopyStatus(null);
    generateAudit.mutate(buildAuditRequestPayload(locale, activeFiltersRef.current));
  };

  const generateMutate = generateAudit.mutate;

  useEffect(() => {
    if (prevSlugRef.current !== slug) {
      prevSlugRef.current = slug;
      requestSeqRef.current += 1;
      hasFetchedOnOpenRef.current = true;
      setAudit(null);
      setActionError(null);
      setCopyStatus(null);
      onOpenChange(false);
      return;
    }
    if (initialAudit) {
      setAudit(initialAudit);
      return;
    }
    if (!hasFetchedOnOpenRef.current) {
      hasFetchedOnOpenRef.current = true;
      setActionError(null);
      setCopyStatus(null);
      generateMutate(buildAuditRequestPayload(locale, activeFiltersRef.current));
    }
  }, [slug, initialAudit, generateMutate, locale, onOpenChange]);

  const handleCopy = async () => {
    if (!audit) return;
    if (!navigator.clipboard?.writeText) {
      setCopyStatus(tm('copyUnsupported'));
      return;
    }
    try {
      await navigator.clipboard.writeText(audit.markdown);
      setCopyStatus(tm('copiedStatus'));
    } catch {
      setCopyStatus(tm('copyUnsupported'));
    }
  };

  const stateKey = audit ? marginAuditStateNoticeKey(audit.aiState) : null;
  const counts = audit?.counts;
  const unassignedClient = tp('unassignedClient');

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={tc('close')}
        className="sm:max-w-2xl"
        data-testid="margin-audit-dialog"
      >
        <DialogHeader>
          <div className="flex flex-wrap items-center gap-2">
            <DialogTitle className="flex items-center gap-2">
              <ProjectIcon name="sparkles" className="size-4 text-primary" />
              <span>{tm('title')}</span>
            </DialogTitle>
            {audit && (
              <Badge
                variant={audit.source === 'ai' ? 'secondary' : 'outline'}
                data-testid="margin-audit-source-badge"
              >
                {audit.source === 'ai' ? tm('badgeAi') : tm('badgeDeterministic')}
              </Badge>
            )}
          </div>
          <DialogDescription>{tm('subtitle')}</DialogDescription>
        </DialogHeader>

        {generateAudit.isPending && !audit ? (
          <ListSkeleton />
        ) : audit ? (
          <div
            tabIndex={0}
            role="region"
            aria-label={tm('scrollRegionLabel')}
            className="max-h-[62vh] space-y-4 overflow-y-auto rounded-md pr-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="margin-audit-scroll-region"
          >
            {audit.tainted ? (
              <p
                className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
                data-testid="margin-audit-tainted-notice"
              >
                {tm('taintedNotice')}
              </p>
            ) : stateKey ? (
              <p
                className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
                data-testid="margin-audit-state-notice"
              >
                {tm(stateKey)}
              </p>
            ) : null}

            {audit.includesPrivateProjects && (
              <p
                className="rounded-lg border border-border bg-muted/30 px-3 py-1.5 text-xs text-muted-foreground"
                data-testid="margin-audit-private-notice"
              >
                {tm('privateProjectsNotice')}
              </p>
            )}

            {audit.truncated && (
              <p
                className="rounded-lg border border-border bg-muted/30 px-3 py-1.5 text-xs text-muted-foreground"
                data-testid="margin-audit-truncated-notice"
              >
                {tm('truncatedNotice')}
              </p>
            )}

            {counts && (
              <div
                className="grid grid-cols-2 gap-2.5 sm:grid-cols-4"
                data-testid="margin-audit-kpi-strip"
              >
                <Card className="p-2.5">
                  <p className="text-xs text-muted-foreground">{tm('kpiManagedProjects')}</p>
                  <p
                    className="mt-1 text-base font-semibold text-foreground tabular-nums"
                    data-testid="margin-audit-kpi-projects"
                  >
                    {counts.managedProjectCount}
                  </p>
                </Card>
                <Card className="p-2.5">
                  <p className="text-xs text-muted-foreground">{tm('kpiNegativeOrThin')}</p>
                  <p
                    className={cn(
                      'mt-1 text-base font-semibold tabular-nums',
                      counts.negativeMarginProjectCount > 0
                        ? 'text-destructive'
                        : counts.thinMarginProjectCount > 0
                          ? 'text-warning'
                          : 'text-foreground',
                    )}
                    data-testid="margin-audit-kpi-margin-risk"
                  >
                    {counts.negativeMarginProjectCount + counts.thinMarginProjectCount}
                  </p>
                </Card>
                <Card className="p-2.5">
                  <p className="text-xs text-muted-foreground">{tm('kpiOverServicedRetainers')}</p>
                  <p
                    className={cn(
                      'mt-1 text-base font-semibold tabular-nums',
                      counts.overServicedRetainerCount > 0 ? 'text-warning' : 'text-foreground',
                    )}
                    data-testid="margin-audit-kpi-retainers"
                  >
                    {counts.overServicedRetainerCount}
                  </p>
                </Card>
                <Card className="p-2.5">
                  <p className="text-xs text-muted-foreground">{tm('kpiUnbilledWip')}</p>
                  <p
                    className="mt-1 text-base font-semibold text-foreground tabular-nums"
                    data-testid="margin-audit-kpi-wip"
                  >
                    {counts.unbilledWipProjectCount}
                  </p>
                </Card>
              </div>
            )}

            <div className="space-y-2" data-testid="margin-audit-bullets">
              <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                {tm('bulletsHeading')}
              </h3>
              <ul className="list-disc space-y-1.5 pl-5 text-sm text-foreground">
                {audit.bullets.map((bullet, idx) => (
                  <li key={idx}>{bullet}</li>
                ))}
              </ul>
            </div>

            {audit.currencyTotals.length > 0 && (
              <div className="space-y-2" data-testid="margin-audit-currencies">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  {tm('currenciesHeading')}
                </h3>
                <div className="grid gap-2 sm:grid-cols-2">
                  {audit.currencyTotals.map((bucket) => (
                    <Card key={bucket.currency} className="space-y-1.5 p-3">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-sm font-semibold text-foreground">
                          {bucket.currency}
                        </span>
                        <Badge variant={marginHealthBadgeVariant(bucket.marginHealth)}>
                          {tp(`health.${bucket.marginHealth}`)}
                        </Badge>
                      </div>
                      <dl className="grid grid-cols-2 gap-x-2 gap-y-1 text-xs">
                        <dt className="text-muted-foreground">{tm('labelRecognized')}</dt>
                        <dd className="text-right font-medium tabular-nums text-foreground">
                          {formatDecimalMoney(bucket.recognizedRevenueAmount, bucket.currency, locale)}
                        </dd>
                        <dt className="text-muted-foreground">{tm('labelNetProfit')}</dt>
                        <dd className="text-right font-medium tabular-nums text-foreground">
                          {formatDecimalMoney(bucket.netProfitAmount, bucket.currency, locale)}
                          {bucket.netMarginPct !== null
                            ? ` (${formatPctDisplay(bucket.netMarginPct, locale)}%)`
                            : ''}
                        </dd>
                        <dt className="text-muted-foreground">{tm('labelUnbilledWip')}</dt>
                        <dd className="text-right font-medium tabular-nums text-foreground">
                          {formatDecimalMoney(bucket.unbilledWipAmount, bucket.currency, locale)}
                        </dd>
                        {bucket.effectiveHourlyRate !== null && (
                          <>
                            <dt className="text-muted-foreground">{tm('labelEffectiveRate')}</dt>
                            <dd className="text-right font-medium tabular-nums text-foreground">
                              {formatDecimalMoney(bucket.effectiveHourlyRate, bucket.currency, locale)}/h
                            </dd>
                          </>
                        )}
                      </dl>
                    </Card>
                  ))}
                </div>
              </div>
            )}

            {audit.overServicedRetainers.length > 0 && (
              <div className="space-y-2" data-testid="margin-audit-retainers">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  {tm('retainersHeading')}
                </h3>
                <div className="space-y-2">
                  {audit.overServicedRetainers.map((item, idx) => (
                    <Card key={`${item.projectName}-${idx}`} className="p-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="min-w-0">
                          <p className="truncate text-sm font-medium text-foreground">
                            {item.projectName}
                          </p>
                          {item.clientLabel && (
                            <p className="truncate text-xs text-muted-foreground">
                              {item.clientLabel}
                            </p>
                          )}
                        </div>
                        <Badge variant={marginHealthBadgeVariant(item.marginHealth)}>
                          {item.retainerHoursUsedPct !== null
                            ? `${formatPctDisplay(item.retainerHoursUsedPct, locale)}%`
                            : tp(`health.${item.marginHealth}`)}
                        </Badge>
                      </div>
                      <p className="mt-1.5 text-xs text-muted-foreground tabular-nums">
                        {formatDecimalHours(item.billableLoggedHours, locale)}
                        {item.retainerHoursCap !== null
                          ? ` / ${formatDecimalHours(item.retainerHoursCap, locale)}`
                          : ''}{' '}
                        h · {formatDecimalMoney(item.netProfitAmount, item.currency, locale)}
                        {item.netMarginPct !== null
                          ? ` (${formatPctDisplay(item.netMarginPct, locale)}%)`
                          : ''}
                      </p>
                    </Card>
                  ))}
                </div>
              </div>
            )}

            {audit.unbilledWipDrains.length > 0 && (
              <div className="space-y-2" data-testid="margin-audit-wip">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  {tm('wipHeading')}
                </h3>
                <div className="space-y-2">
                  {audit.unbilledWipDrains.map((item, idx) => (
                    <Card key={`${item.projectName}-${idx}`} className="flex flex-wrap items-center justify-between gap-2 p-3">
                      <div className="min-w-0">
                        <p className="truncate text-sm font-medium text-foreground">
                          {item.projectName}
                        </p>
                        {item.clientLabel && (
                          <p className="truncate text-xs text-muted-foreground">
                            {item.clientLabel}
                          </p>
                        )}
                      </div>
                      <span className="text-sm font-semibold tabular-nums text-foreground">
                        {formatDecimalMoney(item.unbilledWipAmount, item.currency, locale)}
                      </span>
                    </Card>
                  ))}
                </div>
              </div>
            )}

            {audit.lowRateClients.length > 0 && (
              <div className="space-y-2" data-testid="margin-audit-clients">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  {tm('clientsHeading')}
                </h3>
                <div className="space-y-2">
                  {audit.lowRateClients.map((client, idx) => (
                    <Card key={`${client.clientLabel ?? 'unassigned'}-${client.currency}-${idx}`} className="p-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-sm font-medium text-foreground">
                          {client.clientLabel ?? unassignedClient} ({client.currency})
                        </span>
                        <Badge variant={marginHealthBadgeVariant(client.marginHealth)}>
                          {tp(`health.${client.marginHealth}`)}
                        </Badge>
                      </div>
                      <p className="mt-1 text-xs text-muted-foreground tabular-nums">
                        {tm('clientProjectsCount', { count: client.projectCount })}
                        {client.effectiveHourlyRate !== null
                          ? ` · ${formatDecimalMoney(client.effectiveHourlyRate, client.currency, locale)}/h`
                          : ''}
                        {client.netMarginPct !== null
                          ? ` · ${formatPctDisplay(client.netMarginPct, locale)}%`
                          : ''}
                      </p>
                    </Card>
                  ))}
                </div>
              </div>
            )}

            {audit.utilizationHotspots.length > 0 && (
              <div className="space-y-2" data-testid="margin-audit-hotspots">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  {tm('hotspotsHeading')}
                </h3>
                <p className="text-xs text-muted-foreground">{tm('hotspotsAnonymizedHint')}</p>
                <div className="grid gap-2 sm:grid-cols-2">
                  {audit.utilizationHotspots.map((hotspot) => (
                    <Card key={hotspot.memberLabel} className="p-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-sm font-semibold text-foreground">
                          {hotspot.memberLabel}
                        </span>
                        <Badge variant={utilizationStatusBadgeVariant(hotspot.status)}>
                          {tp(`utilization.status.${hotspot.status}`)}
                        </Badge>
                      </div>
                      <p className="mt-1 text-xs text-muted-foreground tabular-nums">
                        {formatDecimalHours(hotspot.billableLoggedHours, locale)} /{' '}
                        {formatDecimalHours(hotspot.availableCapacityHours, locale)} h
                        {hotspot.totalUtilizationPct !== null
                          ? ` · ${formatPctDisplay(hotspot.totalUtilizationPct, locale)}%`
                          : ''}
                      </p>
                    </Card>
                  ))}
                </div>
              </div>
            )}
          </div>
        ) : null}

        {actionError && <ErrorText message={actionError} />}
        {copyStatus && (
          <p className="text-xs text-muted-foreground" role="status" data-testid="margin-audit-copy-status">
            {copyStatus}
          </p>
        )}

        <DialogFooter className="flex-wrap gap-2">
          <Button
            type="button"
            variant="outline"
            className="min-h-11 md:min-h-9"
            onClick={() => void handleCopy()}
            disabled={!audit || generateAudit.isPending}
            data-testid="margin-audit-copy-btn"
          >
            {tm('copyMarkdown')}
          </Button>
          <Button
            type="button"
            variant="outline"
            className="min-h-11 md:min-h-9"
            onClick={triggerFetch}
            disabled={generateAudit.isPending}
            data-testid="margin-audit-refresh-btn"
          >
            {tm('refresh')}
          </Button>
          <Button
            type="button"
            variant="secondary"
            className="min-h-11 md:min-h-9"
            onClick={() => onOpenChange(false)}
            data-testid="margin-audit-close-btn"
          >
            {tc('close')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Lazy-mounted dialog: renders nothing and fires zero RPC mutations while closed. */
export function ProjectMarginAuditDialog(props: ProjectMarginAuditDialogProps) {
  if (!props.open) return null;
  return <ProjectMarginAuditDialogContent {...props} />;
}

/** Manager-only trigger banner mounted into ProjectProfitabilityView's advisorSlot; fires zero AI calls until clicked. */
export function ProjectMarginAuditTrigger({
  slug,
  filters,
  disabled = false,
}: ProjectMarginAuditTriggerProps) {
  const tm = useTranslations('projects.profitability.marginAudit');
  const ai = useAiAvailability('projects');
  const [open, setOpen] = useState(false);

  return (
    <>
      <Card
        className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between"
        data-testid="margin-audit-trigger-card"
      >
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <ProjectIcon name="sparkles" className="size-4 shrink-0 text-primary" />
            <h2 className="text-sm font-semibold text-foreground">{tm('triggerTitle')}</h2>
            {ai.status === 'off' && (
              <Badge variant="outline" data-testid="margin-audit-ai-off-hint">
                {tm('badgeDeterministic')}
              </Badge>
            )}
            {ai.status === 'budgetStop' && (
              <Badge variant="warning" data-testid="margin-audit-ai-budget-hint">
                {tm('badgeBudgetFallback')}
              </Badge>
            )}
          </div>
          <p className="text-xs text-muted-foreground">{tm('triggerSubtitle')}</p>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="min-h-11 shrink-0 md:min-h-9"
          disabled={disabled}
          onClick={() => setOpen(true)}
          data-testid="margin-audit-open-btn"
        >
          {tm('triggerCta')}
        </Button>
      </Card>

      <ProjectMarginAuditDialog
        slug={slug}
        open={open}
        onOpenChange={setOpen}
        filters={filters}
      />
    </>
  );
}
