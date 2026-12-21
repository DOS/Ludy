// SPDX-License-Identifier: AGPL-3.0-only
// Wave 28A Slice 3 (#9734, Refs #9731): On-demand read-only @Vy Milestone Revenue-at-Risk & Cash-Gap Advisor dialog.
// Strictly Vy (gm) only, zero DB writes, lazy-mounted (#9293), cross-org & cache-epoch guarded (#9331/#9364),
// >= 44px mobile touch targets, focusable scroll region, and 100% deterministic AI-off baseline.
import { useMutation } from '@tanstack/react-query';
import type {
  ProjectCashGapBriefResult,
  ProjectCashGapMilestoneRiskKind,
} from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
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
import { useFormat } from '../../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { getCacheEpoch } from '../../lib/cache-epoch.ts';
import { captureCurrentOrg, isSameOrgContext } from '../../lib/project-optimistic.ts';
import { formatDecimalMoney } from '../../lib/projects-time.ts';
import { ErrorText, ListSkeleton } from '../ui.tsx';

export interface ProjectCashGapBriefDialogProps {
  slug: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  includeArchived?: boolean | undefined;
  initialBrief?: ProjectCashGapBriefResult | null | undefined;
}

type CashGapStateNoticeKey =
  | 'stateOff'
  | 'statePaused'
  | 'stateForbidden'
  | 'stateBudget'
  | 'stateBusy'
  | 'stateUnavailable'
  | 'stateEmpty';

function cashGapStateNoticeKey(
  state: ProjectCashGapBriefResult['aiState'],
): CashGapStateNoticeKey | null {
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

function riskKindBadgeMeta(
  kind: ProjectCashGapMilestoneRiskKind,
): { variant: 'destructive' | 'warning' | 'brand'; key: 'riskBillingOverdue' | 'riskAcceptedStale' | 'riskPendingAcceptance' } {
  if (kind === 'billing_overdue') {
    return { variant: 'destructive', key: 'riskBillingOverdue' };
  }
  if (kind === 'accepted_unbilled_stale') {
    return { variant: 'warning', key: 'riskAcceptedStale' };
  }
  return { variant: 'brand', key: 'riskPendingAcceptance' };
}

const ZERO = money('0');

function ProjectCashGapBriefDialogContent({
  slug,
  open,
  onOpenChange,
  includeArchived = false,
  initialBrief = null,
}: ProjectCashGapBriefDialogProps) {
  const tr = useTranslations('projects.cashGap');
  const tc = useTranslations('common');
  const f = useFormat();
  const locale: 'vi' | 'en' = useLocale() === 'en' ? 'en' : 'vi';

  const activeSlugRef = useRef(slug);
  activeSlugRef.current = slug;
  const prevSlugRef = useRef(slug);
  const requestSeqRef = useRef(0);
  const fetchedOnMountRef = useRef(false);

  const [brief, setBrief] = useState<ProjectCashGapBriefResult | null>(initialBrief);
  const [actionError, setActionError] = useState<string | null>(null);
  const [copyStatus, setCopyStatus] = useState<string | null>(null);

  const generateBrief = useMutation(
    orpc.projects.cashGapBrief.mutationOptions({
      onMutate: () => {
        const seq = requestSeqRef.current + 1;
        requestSeqRef.current = seq;
        return {
          originOrg: captureCurrentOrg(),
          originSlug: activeSlugRef.current,
          originEpoch: getCacheEpoch(queryClient),
          seq,
        };
      },
      onSuccess: (res, _vars, context) => {
        const originOrg = context?.originOrg;
        const originSlug = context?.originSlug ?? '';
        const originEpoch = context?.originEpoch ?? getCacheEpoch(queryClient);
        const seq = context?.seq ?? requestSeqRef.current;
        if (
          requestSeqRef.current !== seq ||
          !isSameOrgContext(originOrg) ||
          (originSlug !== '' && activeSlugRef.current !== originSlug) ||
          getCacheEpoch(queryClient) !== originEpoch
        ) {
          return;
        }
        setBrief(res);
        setActionError(null);
        setCopyStatus(null);
      },
      onError: (err, _vars, context) => {
        const originOrg = context?.originOrg;
        const originSlug = context?.originSlug ?? '';
        const originEpoch = context?.originEpoch ?? getCacheEpoch(queryClient);
        const seq = context?.seq ?? requestSeqRef.current;
        if (
          requestSeqRef.current !== seq ||
          !isSameOrgContext(originOrg) ||
          (originSlug !== '' && activeSlugRef.current !== originSlug) ||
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
    generateBrief.mutate({
      language: locale,
      ...(includeArchived ? { includeArchived: true } : {}),
    });
  };

  useEffect(() => {
    if (prevSlugRef.current !== slug) {
      prevSlugRef.current = slug;
      requestSeqRef.current += 1;
      setBrief(null);
      setActionError(null);
      setCopyStatus(null);
      onOpenChange(false);
    }
  }, [slug, onOpenChange]);

  const generateMutate = generateBrief.mutate;

  useEffect(() => {
    if (initialBrief) {
      setBrief(initialBrief);
      return;
    }
    if (!fetchedOnMountRef.current) {
      fetchedOnMountRef.current = true;
      generateMutate({
        language: locale,
        ...(includeArchived ? { includeArchived: true } : {}),
      });
    }
  }, [initialBrief, generateMutate, locale, includeArchived]);

  const handleCopy = async () => {
    if (!brief) return;
    if (!navigator.clipboard?.writeText) {
      setCopyStatus(tr('copyUnsupported'));
      return;
    }
    try {
      await navigator.clipboard.writeText(brief.markdown);
      setCopyStatus(tr('copiedStatus'));
    } catch {
      setCopyStatus(tr('copyUnsupported'));
    }
  };

  const stateKey = brief ? cashGapStateNoticeKey(brief.aiState) : null;
  const counts = brief?.counts;
  const orgPrefix = slug ? `/${encodeURIComponent(slug)}` : '';

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={tc('close')}
        className="sm:max-w-2xl"
        data-testid="cash-gap-brief-dialog"
      >
        <DialogHeader>
          <div className="flex flex-wrap items-center gap-2">
            <DialogTitle className="flex items-center gap-2">
              <ProjectIcon name="sparkles" className="size-4 text-primary" />
              <span>{tr('title')}</span>
            </DialogTitle>
            {brief && (
              <Badge
                variant={brief.source === 'ai' ? 'secondary' : 'outline'}
                data-testid="cash-gap-brief-source-badge"
              >
                {brief.source === 'ai' ? tr('badgeAi') : tr('badgeDeterministic')}
              </Badge>
            )}
          </div>
          <DialogDescription>{tr('subtitle')}</DialogDescription>
        </DialogHeader>

        {generateBrief.isPending && !brief ? (
          <ListSkeleton />
        ) : brief ? (
          <div
            tabIndex={0}
            role="region"
            aria-label={tr('scrollRegionLabel')}
            className="max-h-[60vh] space-y-4 overflow-y-auto rounded-md pr-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="cash-gap-brief-scroll-region"
          >
            {brief.tainted ? (
              <p
                className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
                data-testid="cash-gap-brief-tainted-notice"
              >
                {tr('taintedNotice')}
              </p>
            ) : stateKey ? (
              <p
                className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
                data-testid="cash-gap-brief-state-notice"
              >
                {tr(stateKey)}
              </p>
            ) : null}

            {counts && (
              <div
                className="grid grid-cols-2 gap-2.5 sm:grid-cols-4"
                data-testid="cash-gap-brief-kpi-strip"
              >
                <Card className="p-2.5">
                  <p className="text-xs text-muted-foreground">{tr('kpiAtRiskProjects')}</p>
                  <p
                    className={cn(
                      'mt-1 text-base font-semibold tabular-nums',
                      counts.atRiskProjects > 0 ? 'text-warning' : 'text-foreground',
                    )}
                    data-testid="cash-gap-brief-kpi-projects"
                  >
                    {counts.atRiskProjects}/{counts.manageableProjectsWithBillable}
                  </p>
                </Card>
                <Card className="p-2.5">
                  <p className="text-xs text-muted-foreground">{tr('kpiPendingAcceptance')}</p>
                  <p
                    className={cn(
                      'mt-1 text-base font-semibold tabular-nums',
                      counts.pendingAcceptanceMilestones > 0 ? 'text-warning' : 'text-foreground',
                    )}
                    data-testid="cash-gap-brief-kpi-pending"
                  >
                    {counts.pendingAcceptanceMilestones}
                  </p>
                </Card>
                <Card className="p-2.5">
                  <p className="text-xs text-muted-foreground">{tr('kpiOverdueBilling')}</p>
                  <p
                    className={cn(
                      'mt-1 text-base font-semibold tabular-nums',
                      counts.billingOverdueMilestones > 0 ? 'text-destructive' : 'text-foreground',
                    )}
                    data-testid="cash-gap-brief-kpi-overdue"
                  >
                    {counts.billingOverdueMilestones}
                  </p>
                </Card>
                <Card className="p-2.5">
                  <p className="text-xs text-muted-foreground">{tr('kpiAcceptedStale')}</p>
                  <p
                    className={cn(
                      'mt-1 text-base font-semibold tabular-nums',
                      counts.acceptedStaleMilestones > 0 ? 'text-warning' : 'text-foreground',
                    )}
                    data-testid="cash-gap-brief-kpi-stale"
                  >
                    {counts.acceptedStaleMilestones}
                  </p>
                </Card>
              </div>
            )}

            {brief.includesPrivateProjects && (
              <p className="text-xs text-muted-foreground" data-testid="cash-gap-brief-private-notice">
                {tr('privateNotice')}
              </p>
            )}

            {brief.cashLoopByCurrency.length > 0 && (
              <section className="space-y-2" aria-label={tr('currencyHeading')}>
                <h3 className="text-xs font-semibold text-muted-foreground">
                  {tr('currencyHeading')}
                </h3>
                <div className="space-y-2" data-testid="cash-gap-brief-currencies">
                  {brief.cashLoopByCurrency.map((bucket) => {
                    const hasGap = money(bucket.cashGapAmount).greaterThan(ZERO);
                    return (
                      <div
                        key={bucket.currency}
                        className="space-y-2 rounded-lg border border-border bg-card p-3"
                        data-testid={`cash-gap-brief-currency-${bucket.currency}`}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                          <Badge variant="outline" className="font-medium">
                            {bucket.currency}
                          </Badge>
                          {bucket.collectionPct !== null && (
                            <span className="text-muted-foreground tabular-nums">
                              {tr('collectionPctLabel', { pct: formatPctDisplay(bucket.collectionPct, locale) })}
                            </span>
                          )}
                        </div>
                        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                          <div className="rounded-md bg-muted/25 px-2.5 py-1.5">
                            <p className="text-xs text-muted-foreground">{tr('metricPendingAcceptance')}</p>
                            <p className="mt-0.5 text-xs font-semibold text-foreground tabular-nums">
                              {formatDecimalMoney(bucket.pendingAcceptanceAmount, locale)} {bucket.currency}
                            </p>
                          </div>
                          <div className="rounded-md bg-muted/25 px-2.5 py-1.5">
                            <p className="text-xs text-muted-foreground">{tr('metricBilled')}</p>
                            <p className="mt-0.5 text-xs font-semibold text-foreground tabular-nums">
                              {formatDecimalMoney(bucket.billedAmount, locale)} {bucket.currency}
                            </p>
                          </div>
                          <div className="rounded-md bg-muted/25 px-2.5 py-1.5">
                            <p className="text-xs text-muted-foreground">{tr('metricCollected')}</p>
                            <p className="mt-0.5 text-xs font-semibold text-success tabular-nums">
                              {formatDecimalMoney(bucket.collectedAmount, locale)} {bucket.currency}
                            </p>
                          </div>
                          <div className="rounded-md bg-muted/25 px-2.5 py-1.5">
                            <p className="text-xs text-muted-foreground">{tr('metricCashGap')}</p>
                            <p
                              className={cn(
                                'mt-0.5 text-xs font-semibold tabular-nums',
                                hasGap ? 'text-destructive' : 'text-foreground',
                              )}
                            >
                              {formatDecimalMoney(bucket.cashGapAmount, locale)} {bucket.currency}
                            </p>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>
            )}

            <section className="space-y-2" aria-label={tr('summaryHeading')}>
              <h3 className="text-xs font-semibold text-muted-foreground">
                {tr('summaryHeading')}
              </h3>
              <ul
                className="space-y-2 rounded-lg border border-border bg-muted/20 p-3 text-sm leading-relaxed text-foreground"
                data-testid="cash-gap-brief-bullets"
              >
                {brief.bullets.map((bullet, idx) => (
                  <li key={`${idx}-${bullet.slice(0, 24)}`} className="flex items-start gap-2">
                    <span aria-hidden="true" className="mt-1.5 size-1.5 shrink-0 rounded-full bg-primary" />
                    <span className="min-w-0 break-words">{bullet}</span>
                  </li>
                ))}
              </ul>
            </section>

            {brief.riskMilestones.length > 0 ? (
              <section className="space-y-2" aria-label={tr('milestonesHeading')}>
                <h3 className="text-xs font-semibold text-muted-foreground">
                  {tr('milestonesHeading')}
                </h3>
                <ul className="space-y-2.5" data-testid="cash-gap-brief-milestone-list">
                  {brief.riskMilestones.map((ms) => {
                    const projectHref = orgPrefix
                      ? `${orgPrefix}/projects/${encodeURIComponent(ms.projectId)}?view=time`
                      : null;
                    return (
                      <li
                        key={ms.milestoneId}
                        className="space-y-2 rounded-lg border border-border bg-card p-3"
                        data-testid={`cash-gap-brief-milestone-${ms.milestoneId}`}
                      >
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <div className="min-w-0 space-y-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="break-words text-sm font-medium text-foreground">
                                {ms.milestoneName}
                              </span>
                              <span className="text-xs text-muted-foreground">({ms.projectName})</span>
                            </div>
                            <div className="flex flex-wrap items-center gap-1.5">
                              {ms.riskKinds.map((kind) => {
                                const meta = riskKindBadgeMeta(kind);
                                return (
                                  <Badge key={kind} variant={meta.variant} className="text-xs">
                                    {tr(meta.key)}
                                  </Badge>
                                );
                              })}
                              {ms.daysOverdue !== null && ms.daysOverdue > 0 && (
                                <Badge variant="outline" className="text-xs tabular-nums">
                                  {tr('milestoneDaysOverdue', { days: String(ms.daysOverdue) })}
                                </Badge>
                              )}
                            </div>
                            <p className="text-xs text-muted-foreground tabular-nums">
                              {tr('milestoneOutstanding', {
                                amount: formatDecimalMoney(ms.outstandingAmount, locale),
                                currency: ms.currency,
                              })}
                              {ms.billingDueOn && (
                                <>
                                  {' · '}
                                  {tr('milestoneDueOn', { date: f.date(`${ms.billingDueOn}T00:00:00Z`) })}
                                </>
                              )}
                              {ms.taskCount > 0 && (
                                <>
                                  {' · '}
                                  {tr('milestoneProgress', {
                                    done: String(ms.doneTaskCount),
                                    total: String(ms.taskCount),
                                  })}
                                </>
                              )}
                            </p>
                          </div>
                          {projectHref && (
                            <a
                              href={projectHref}
                              aria-label={tr('openProjectAria', { name: ms.projectName })}
                              className="inline-flex min-h-11 shrink-0 items-center rounded-md px-2 text-xs font-medium text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-8"
                              data-testid={`cash-gap-brief-project-link-${ms.milestoneId}`}
                            >
                              {tr('openProjectLink')}
                            </a>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </section>
            ) : brief.atRiskProjects.length > 0 ? (
              <section className="space-y-2" aria-label={tr('kpiAtRiskProjects')}>
                <h3 className="text-xs font-semibold text-muted-foreground">
                  {tr('kpiAtRiskProjects')}
                </h3>
                <ul className="space-y-2" data-testid="cash-gap-brief-project-list">
                  {brief.atRiskProjects.map((proj) => {
                    const projectHref = orgPrefix
                      ? `${orgPrefix}/projects/${encodeURIComponent(proj.projectId)}?view=time`
                      : null;
                    return (
                      <li
                        key={proj.projectId}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-card p-3"
                        data-testid={`cash-gap-brief-project-${proj.projectId}`}
                      >
                        <div className="min-w-0 space-y-1">
                          <p className="break-words text-sm font-medium text-foreground">{proj.name}</p>
                          <div className="flex flex-wrap items-center gap-1.5">
                            {proj.currencySummary
                              .filter((b) => money(b.cashGapAmount).greaterThan(ZERO))
                              .map((b) => (
                                <Badge key={b.currency} variant="warning" className="text-xs tabular-nums">
                                  {tr('rowGapBadge', {
                                    amount: formatDecimalMoney(b.cashGapAmount, locale),
                                    currency: b.currency,
                                  })}
                                </Badge>
                              ))}
                          </div>
                        </div>
                        {projectHref && (
                          <a
                            href={projectHref}
                            aria-label={tr('openProjectAria', { name: proj.name })}
                            className="inline-flex min-h-11 shrink-0 items-center rounded-md px-2 text-xs font-medium text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-8"
                            data-testid={`cash-gap-brief-at-risk-project-link-${proj.projectId}`}
                          >
                            {tr('openProjectLink')}
                          </a>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </section>
            ) : (
              <p
                className="rounded-lg border border-border bg-muted/20 px-3 py-2 text-xs text-muted-foreground"
                data-testid="cash-gap-brief-healthy-empty"
              >
                {tr('emptyAllHealthy')}
              </p>
            )}

            {copyStatus && (
              <span
                role="status"
                className="block text-xs text-muted-foreground"
                data-testid="cash-gap-brief-copy-status"
              >
                {copyStatus}
              </span>
            )}
            {actionError && <ErrorText>{actionError}</ErrorText>}
          </div>
        ) : actionError ? (
          <ErrorText>{actionError}</ErrorText>
        ) : null}

        <DialogFooter className="flex-wrap items-center justify-between gap-2 sm:justify-between">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="min-h-11 md:min-h-9"
            disabled={generateBrief.isPending}
            loading={generateBrief.isPending}
            onClick={triggerFetch}
            data-testid="cash-gap-brief-refresh-btn"
          >
            <ProjectIcon name="repeat" />
            {tr('refreshBtn')}
          </Button>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11 md:min-h-9"
              disabled={!brief}
              onClick={() => {
                void handleCopy();
              }}
              data-testid="cash-gap-brief-copy-btn"
            >
              <ProjectIcon name="template" />
              {tr('copyBtn')}
            </Button>
            <Button
              type="button"
              size="sm"
              className="min-h-11 md:min-h-9"
              onClick={() => onOpenChange(false)}
              data-testid="cash-gap-brief-close-btn"
            >
              {tc('close')}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Lazy-mounted wrapper (#9293): renders zero hooks/queries while closed. */
export function ProjectCashGapBriefDialog(props: ProjectCashGapBriefDialogProps) {
  if (!props.open) return null;
  return <ProjectCashGapBriefDialogContent {...props} />;
}
