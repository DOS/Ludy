// SPDX-License-Identifier: AGPL-3.0-only
// Wave 27 Slice 3 (#9638, Refs #9635): On-demand read-only @Vy Company OKR Delivery Risk Advisor dialog.
// Strictly Vy (gm) only, zero DB writes, lazy-mounted (#9293), cross-org & cache-epoch guarded (#9331/#9364),
// >= 44px mobile touch targets, focusable scroll region, and 100% deterministic AI-off baseline.
import { useMutation } from '@tanstack/react-query';
import type { ProjectOkrRiskBriefResult } from '@ludy/kernel-contract';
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
import { errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { getCacheEpoch } from '../../lib/cache-epoch.ts';
import { isSameOrgContext } from '../../lib/notes-cache-guard.ts';
import { ErrorText, ListSkeleton } from '../ui.tsx';

export interface OkrDeliveryRiskDialogProps {
  slug: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  quarter?: string | undefined;
  objectiveId?: string | undefined;
  initialBrief?: ProjectOkrRiskBriefResult | null | undefined;
}

type RiskStateNoticeKey =
  | 'stateOff'
  | 'statePaused'
  | 'stateForbidden'
  | 'stateBudget'
  | 'stateBusy'
  | 'stateUnavailable'
  | 'stateEmpty'
  | 'stateHrOff';

function riskStateNoticeKey(
  state: ProjectOkrRiskBriefResult['aiState'],
): RiskStateNoticeKey | null {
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
    case 'hr_off':
      return 'stateHrOff';
    default:
      return null;
  }
}

function isZeroGap(raw: string): boolean {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(raw.trim());
  if (!m) return true;
  return BigInt(m[1]!) === 0n && (m[2] ?? '').replace(/0+$/, '') === '';
}

function formatPctDisplay(raw: string, locale: 'vi' | 'en'): string {
  const trimmed = raw.trim();
  return locale === 'vi' ? trimmed.replace('.', ',') : trimmed;
}

function OkrDeliveryRiskDialogContent({
  slug,
  open,
  onOpenChange,
  quarter,
  objectiveId,
  initialBrief = null,
}: OkrDeliveryRiskDialogProps) {
  const tr = useTranslations('projects.okrRisk');
  const tc = useTranslations('common');
  const locale: 'vi' | 'en' = useLocale() === 'en' ? 'en' : 'vi';

  const activeSlugRef = useRef(slug);
  activeSlugRef.current = slug;
  const prevSlugRef = useRef(slug);
  const requestSeqRef = useRef(0);
  const fetchedOnMountRef = useRef(false);

  const [brief, setBrief] = useState<ProjectOkrRiskBriefResult | null>(initialBrief);
  const [actionError, setActionError] = useState<string | null>(null);
  const [copyStatus, setCopyStatus] = useState<string | null>(null);

  const baseMutationOpts = orpc.projects.okrRiskBrief.mutationOptions();
  const baseMutationFn = baseMutationOpts.mutationFn;

  const generateBrief = useMutation({
    ...baseMutationOpts,
    mutationFn: async (vars: {
      input: { language: 'vi' | 'en'; quarter?: string; objectiveId?: string };
      originOrg: string;
      originEpoch: number;
      seq: number;
    }) => {
      if (typeof baseMutationFn !== 'function') {
        throw new Error('okrRiskBrief mutation unavailable');
      }
      const res = await (
        baseMutationFn as (input: {
          language: 'vi' | 'en';
          quarter?: string;
          objectiveId?: string;
        }) => Promise<ProjectOkrRiskBriefResult>
      )(vars.input);
      return { res, originOrg: vars.originOrg, originEpoch: vars.originEpoch, seq: vars.seq };
    },
    onSuccess: ({ res, originOrg, originEpoch, seq }) => {
      if (
        requestSeqRef.current !== seq ||
        (originOrg !== '' && !isSameOrgContext(originOrg, activeSlugRef)) ||
        getCacheEpoch(queryClient) !== originEpoch
      ) {
        return;
      }
      setBrief(res);
      setActionError(null);
      setCopyStatus(null);
    },
    onError: (err, vars) => {
      if (
        requestSeqRef.current !== vars.seq ||
        (vars.originOrg !== '' && !isSameOrgContext(vars.originOrg, activeSlugRef)) ||
        getCacheEpoch(queryClient) !== vars.originEpoch
      ) {
        return;
      }
      setActionError(errorMessage(err));
    },
  });

  const triggerFetch = () => {
    const seq = requestSeqRef.current + 1;
    requestSeqRef.current = seq;
    setActionError(null);
    setCopyStatus(null);
    generateBrief.mutate({
      input: {
        language: locale,
        ...(quarter ? { quarter } : {}),
        ...(objectiveId ? { objectiveId } : {}),
      },
      originOrg: slug,
      originEpoch: getCacheEpoch(queryClient),
      seq,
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
      const seq = requestSeqRef.current + 1;
      requestSeqRef.current = seq;
      generateMutate({
        input: {
          language: locale,
          ...(quarter ? { quarter } : {}),
          ...(objectiveId ? { objectiveId } : {}),
        },
        originOrg: slug,
        originEpoch: getCacheEpoch(queryClient),
        seq,
      });
    }
  }, [initialBrief, generateMutate, locale, quarter, objectiveId, slug]);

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

  const stateKey = brief ? riskStateNoticeKey(brief.aiState) : null;
  const counts = brief?.counts;
  const orgPrefix = slug ? `/${encodeURIComponent(slug)}` : '';

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={tc('close')}
        className="sm:max-w-2xl"
        data-testid="okr-risk-brief-dialog"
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
                data-testid="okr-risk-brief-source-badge"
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
            data-testid="okr-risk-brief-scroll-region"
          >
            {brief.tainted ? (
              <p
                className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
                data-testid="okr-risk-brief-tainted-notice"
              >
                {tr('taintedNotice')}
              </p>
            ) : stateKey ? (
              <p
                className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
                data-testid="okr-risk-brief-state-notice"
              >
                {tr(stateKey)}
              </p>
            ) : null}

            {counts && (
              <div
                className="grid grid-cols-2 gap-2.5 sm:grid-cols-4"
                data-testid="okr-risk-brief-kpi-strip"
              >
                <Card className="p-2.5">
                  <p className="text-xs text-muted-foreground">{tr('kpiAtRiskOkrs')}</p>
                  <p
                    className={cn(
                      'mt-1 text-base font-semibold tabular-nums',
                      counts.atRiskObjectives > 0 ? 'text-warning' : 'text-foreground',
                    )}
                    data-testid="okr-risk-brief-kpi-okrs"
                  >
                    {counts.atRiskObjectives}/{counts.totalObjectives}
                  </p>
                </Card>
                <Card className="p-2.5">
                  <p className="text-xs text-muted-foreground">{tr('kpiSlippingProjects')}</p>
                  <p
                    className={cn(
                      'mt-1 text-base font-semibold tabular-nums',
                      counts.slippingProjects > 0 ? 'text-warning' : 'text-foreground',
                    )}
                    data-testid="okr-risk-brief-kpi-projects"
                  >
                    {counts.slippingProjects}/{counts.linkedProjects}
                  </p>
                </Card>
                <Card className="p-2.5">
                  <p className="text-xs text-muted-foreground">{tr('kpiOverdueTasks')}</p>
                  <p
                    className={cn(
                      'mt-1 text-base font-semibold tabular-nums',
                      counts.overdueTasks > 0 ? 'text-destructive' : 'text-foreground',
                    )}
                    data-testid="okr-risk-brief-kpi-overdue"
                  >
                    {counts.overdueTasks}
                  </p>
                </Card>
                <Card className="p-2.5">
                  <p className="text-xs text-muted-foreground">{tr('kpiBudgetAlerts')}</p>
                  <p
                    className={cn(
                      'mt-1 text-base font-semibold tabular-nums',
                      counts.budgetAlertProjects > 0 ? 'text-destructive' : 'text-foreground',
                    )}
                    data-testid="okr-risk-brief-kpi-budget"
                  >
                    {counts.budgetAlertProjects}
                  </p>
                </Card>
              </div>
            )}

            {brief.includesPrivateProjects && (
              <p className="text-xs text-muted-foreground" data-testid="okr-risk-brief-private-notice">
                {tr('privateNotice')}
              </p>
            )}

            <section className="space-y-2" aria-label={tr('summaryHeading')}>
              <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                {tr('summaryHeading')}
              </h3>
              <ul
                className="space-y-2 rounded-lg border border-border bg-muted/20 p-3 text-sm leading-relaxed text-foreground"
                data-testid="okr-risk-brief-bullets"
              >
                {brief.bullets.map((bullet, idx) => (
                  <li key={`${idx}-${bullet.slice(0, 24)}`} className="flex items-start gap-2">
                    <span aria-hidden="true" className="mt-1.5 size-1.5 shrink-0 rounded-full bg-primary" />
                    <span className="min-w-0 break-words">{bullet}</span>
                  </li>
                ))}
              </ul>
            </section>

            {brief.atRiskOkrs.length > 0 ? (
              <section className="space-y-2" aria-label={tr('breakdownHeading')}>
                <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  {tr('breakdownHeading')}
                </h3>
                <ul className="space-y-2.5" data-testid="okr-risk-brief-okr-list">
                  {brief.atRiskOkrs.map((okr) => {
                    const krDisplay = formatPctDisplay(okr.krProgressPct, locale);
                    const gapDisplay = formatPctDisplay(okr.progressGapPct, locale);
                    const gapBadgeText = isZeroGap(okr.progressGapPct)
                      ? tr('gapAligned')
                      : okr.deliveryLaggingBehindKr
                        ? tr('gapLagging', { gap: gapDisplay })
                        : tr('gapLeading', { gap: gapDisplay });
                    const portfolioHref = orgPrefix
                      ? `${orgPrefix}/projects?view=portfolio&okr=${encodeURIComponent(okr.objectiveId)}`
                      : null;
                    return (
                      <li
                        key={okr.objectiveId}
                        className="space-y-2 rounded-lg border border-border bg-card p-3"
                        data-testid={`okr-risk-brief-okr-${okr.objectiveId}`}
                      >
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <div className="min-w-0 space-y-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="break-words text-sm font-medium text-foreground">
                                {okr.title}
                              </span>
                              {okr.quarter && (
                                <Badge variant="outline" className="tabular-nums">
                                  {okr.quarter}
                                </Badge>
                              )}
                              <Badge variant="warning" className="tabular-nums">
                                {tr('slippingCountBadge', {
                                  slipping: okr.slippingProjectCount,
                                  total: okr.linkedProjectCount,
                                })}
                              </Badge>
                            </div>
                            <p className="text-xs text-muted-foreground tabular-nums">
                              {tr('deliveryVsKr', {
                                delivery: okr.avgDeliveryPct,
                                kr: krDisplay,
                              })}
                              {' · '}
                              <span
                                className={cn(
                                  'font-medium',
                                  okr.deliveryLaggingBehindKr && !isZeroGap(okr.progressGapPct)
                                    ? 'text-warning'
                                    : 'text-foreground',
                                )}
                              >
                                {gapBadgeText}
                              </span>
                            </p>
                            <p className="text-xs text-muted-foreground tabular-nums">
                              {tr('okrMetricsLine', {
                                overdue: okr.overdueTaskCount,
                                milestones: okr.slippingMilestoneCount,
                                budget: okr.budgetAlertCount,
                              })}
                            </p>
                          </div>
                          {portfolioHref && (
                            <a
                              href={portfolioHref}
                              className="inline-flex min-h-11 shrink-0 items-center rounded-md px-2 text-xs font-medium text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                              data-testid={`okr-risk-brief-portfolio-link-${okr.objectiveId}`}
                            >
                              {tr('openPortfolioLink')}
                            </a>
                          )}
                        </div>

                        {okr.slippingProjects.length > 0 && (
                          <ul className="flex flex-wrap gap-1.5 pt-1">
                            {okr.slippingProjects.map((proj) => {
                              const projHref = orgPrefix
                                ? `${orgPrefix}/projects/${encodeURIComponent(proj.projectId)}`
                                : null;
                              const label = `${proj.name} (${tr('projectCompletion', { pct: proj.completionPct })})`;
                              return (
                                <li key={proj.projectId}>
                                  {projHref ? (
                                    <a
                                      href={projHref}
                                      aria-label={tr('openProjectAria', { name: proj.name })}
                                      className="inline-flex min-h-11 items-center rounded-md border border-border bg-muted/30 px-2.5 text-xs font-medium text-foreground hover:bg-muted/60 hover:text-link focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-8"
                                      data-testid={`okr-risk-brief-project-link-${proj.projectId}`}
                                    >
                                      {label}
                                    </a>
                                  ) : (
                                    <span className="inline-flex min-h-8 items-center rounded-md border border-border bg-muted/30 px-2.5 text-xs text-foreground">
                                      {label}
                                    </span>
                                  )}
                                </li>
                              );
                            })}
                          </ul>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </section>
            ) : brief.hrAvailable ? (
              <p
                className="rounded-lg border border-border bg-muted/20 px-3 py-2 text-xs text-muted-foreground"
                data-testid="okr-risk-brief-healthy-empty"
              >
                {tr('emptyAllHealthy')}
              </p>
            ) : null}

            {copyStatus && (
              <span
                role="status"
                className="block text-xs text-muted-foreground"
                data-testid="okr-risk-brief-copy-status"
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
            data-testid="okr-risk-brief-refresh-btn"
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
              data-testid="okr-risk-brief-copy-btn"
            >
              <ProjectIcon name="template" />
              {tr('copyBtn')}
            </Button>
            <Button
              type="button"
              size="sm"
              className="min-h-11 md:min-h-9"
              onClick={() => onOpenChange(false)}
              data-testid="okr-risk-brief-close-btn"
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
export function OkrDeliveryRiskDialog(props: OkrDeliveryRiskDialogProps) {
  if (!props.open) return null;
  return <OkrDeliveryRiskDialogContent {...props} />;
}
