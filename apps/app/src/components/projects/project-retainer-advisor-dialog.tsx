// SPDX-License-Identifier: AGPL-3.0-only
// Wave 29D Slice 3 (#9793, Refs #9790): On-demand read-only @Vy Retainer Health & Renewal Advisor dialog.
// Strictly Vy (gm) only, zero DB writes, lazy-mounted (#9293), cross-org & cache-epoch guarded (#9331/#9364),
// >= 44px mobile touch targets, focusable scroll region, and 100% deterministic AI-off baseline.
import { useMutation } from '@tanstack/react-query';
import type {
  ProjectRetainerAdvisorResult,
  ProjectRetainerAdvisorRiskKind,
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
import { useFormat } from '../../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { getCacheEpoch } from '../../lib/cache-epoch.ts';
import { captureCurrentOrg, isSameOrgContext } from '../../lib/project-optimistic.ts';
import { formatDecimalHours, formatDecimalMoney } from '../../lib/projects-time.ts';
import { ErrorText, ListSkeleton } from '../ui.tsx';

export interface ProjectRetainerAdvisorDialogProps {
  slug: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId?: string | undefined;
  initialAdvisor?: ProjectRetainerAdvisorResult | null | undefined;
}

type RetainerAdvisorStateNoticeKey =
  | 'stateOff'
  | 'statePaused'
  | 'stateForbidden'
  | 'stateBudget'
  | 'stateBusy'
  | 'stateUnavailable'
  | 'stateEmpty';

function retainerAdvisorStateNoticeKey(
  state: ProjectRetainerAdvisorResult['aiState'],
): RetainerAdvisorStateNoticeKey | null {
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

function riskKindBadgeMeta(kind: ProjectRetainerAdvisorRiskKind): {
  variant: 'destructive' | 'warning' | 'brand' | 'outline';
  key:
    | 'riskHoursCapOver'
    | 'riskHoursCapWarning'
    | 'riskRenewalExpired'
    | 'riskRenewalUrgent'
    | 'riskRenewalUpcoming'
    | 'riskCycleUnmaterialized';
} {
  switch (kind) {
    case 'hours_cap_over':
      return { variant: 'destructive', key: 'riskHoursCapOver' };
    case 'hours_cap_warning':
      return { variant: 'warning', key: 'riskHoursCapWarning' };
    case 'renewal_expired':
      return { variant: 'destructive', key: 'riskRenewalExpired' };
    case 'renewal_urgent':
      return { variant: 'warning', key: 'riskRenewalUrgent' };
    case 'renewal_upcoming':
      return { variant: 'brand', key: 'riskRenewalUpcoming' };
    case 'cycle_unmaterialized':
      return { variant: 'outline', key: 'riskCycleUnmaterialized' };
  }
}

function ProjectRetainerAdvisorDialogContent({
  slug,
  open,
  onOpenChange,
  projectId,
  initialAdvisor = null,
}: ProjectRetainerAdvisorDialogProps) {
  const tr = useTranslations('projects.retainerAdvisor');
  const tc = useTranslations('common');
  const f = useFormat();
  const locale: 'vi' | 'en' = useLocale() === 'en' ? 'en' : 'vi';

  const activeSlugRef = useRef(slug);
  activeSlugRef.current = slug;
  const activeProjectIdRef = useRef(projectId);
  activeProjectIdRef.current = projectId;
  const prevSlugRef = useRef(slug);
  const requestSeqRef = useRef(0);
  const fetchedKeyRef = useRef<string | null>(null);

  const [advisor, setAdvisor] = useState<ProjectRetainerAdvisorResult | null>(initialAdvisor);
  const [actionError, setActionError] = useState<string | null>(null);
  const [copyStatus, setCopyStatus] = useState<string | null>(null);

  const generateAdvisor = useMutation(
    orpc.projects.retainer.advisor.mutationOptions({
      onMutate: () => {
        const seq = requestSeqRef.current + 1;
        requestSeqRef.current = seq;
        return {
          originOrg: captureCurrentOrg(),
          originSlug: activeSlugRef.current,
          originProjectId: activeProjectIdRef.current,
          originEpoch: getCacheEpoch(queryClient),
          seq,
        };
      },
      onSuccess: (res, _vars, context) => {
        const originOrg = context?.originOrg;
        const originSlug = context?.originSlug ?? '';
        const originProjectId = context?.originProjectId;
        const originEpoch = context?.originEpoch ?? getCacheEpoch(queryClient);
        const seq = context?.seq ?? requestSeqRef.current;
        if (
          requestSeqRef.current !== seq ||
          !isSameOrgContext(originOrg) ||
          (originSlug !== '' && activeSlugRef.current !== originSlug) ||
          activeProjectIdRef.current !== originProjectId ||
          getCacheEpoch(queryClient) !== originEpoch
        ) {
          return;
        }
        setAdvisor(res);
        setActionError(null);
        setCopyStatus(null);
      },
      onError: (err, _vars, context) => {
        const originOrg = context?.originOrg;
        const originSlug = context?.originSlug ?? '';
        const originProjectId = context?.originProjectId;
        const originEpoch = context?.originEpoch ?? getCacheEpoch(queryClient);
        const seq = context?.seq ?? requestSeqRef.current;
        if (
          requestSeqRef.current !== seq ||
          !isSameOrgContext(originOrg) ||
          (originSlug !== '' && activeSlugRef.current !== originSlug) ||
          activeProjectIdRef.current !== originProjectId ||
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
    generateAdvisor.mutate({
      language: locale,
      ...(projectId ? { projectId } : {}),
    });
  };

  useEffect(() => {
    if (prevSlugRef.current !== slug) {
      prevSlugRef.current = slug;
      requestSeqRef.current += 1;
      setAdvisor(null);
      setActionError(null);
      setCopyStatus(null);
      onOpenChange(false);
    }
  }, [slug, onOpenChange]);

  const generateMutate = generateAdvisor.mutate;

  useEffect(() => {
    if (initialAdvisor) {
      setAdvisor(initialAdvisor);
      return;
    }
    const fetchKey = `${slug}:${locale}:${projectId ?? ''}`;
    if (fetchedKeyRef.current !== fetchKey) {
      fetchedKeyRef.current = fetchKey;
      setActionError(null);
      setCopyStatus(null);
      generateMutate({
        language: locale,
        ...(projectId ? { projectId } : {}),
      });
    }
  }, [initialAdvisor, generateMutate, slug, locale, projectId]);

  const handleCopy = async () => {
    if (!advisor) return;
    if (!navigator.clipboard?.writeText) {
      setCopyStatus(tr('copyUnsupported'));
      return;
    }
    try {
      await navigator.clipboard.writeText(advisor.markdown);
      setCopyStatus(tr('copiedStatus'));
    } catch {
      setCopyStatus(tr('copyUnsupported'));
    }
  };

  const stateKey = advisor ? retainerAdvisorStateNoticeKey(advisor.aiState) : null;
  const counts = advisor?.counts;
  const orgPrefix = slug ? `/${encodeURIComponent(slug)}` : '';

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={tc('close')}
        className="sm:max-w-2xl"
        data-testid="retainer-advisor-dialog"
      >
        <DialogHeader>
          <div className="flex flex-wrap items-center gap-2">
            <DialogTitle className="flex items-center gap-2">
              <ProjectIcon name="sparkles" className="size-4 text-primary" />
              <span>{tr('title')}</span>
            </DialogTitle>
            {advisor && (
              <Badge
                variant={advisor.source === 'ai' ? 'secondary' : 'outline'}
                data-testid="retainer-advisor-source-badge"
              >
                {advisor.source === 'ai' ? tr('badgeAi') : tr('badgeDeterministic')}
              </Badge>
            )}
          </div>
          <DialogDescription>{tr('subtitle')}</DialogDescription>
        </DialogHeader>

        {generateAdvisor.isPending && !advisor ? (
          <ListSkeleton />
        ) : advisor ? (
          <div
            tabIndex={0}
            role="region"
            aria-label={tr('scrollRegionLabel')}
            className="max-h-[60vh] space-y-4 overflow-y-auto rounded-md pr-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="retainer-advisor-scroll-region"
          >
            {advisor.tainted ? (
              <p
                className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
                data-testid="retainer-advisor-tainted-notice"
              >
                {tr('taintedNotice')}
              </p>
            ) : stateKey ? (
              <p
                className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
                data-testid="retainer-advisor-state-notice"
              >
                {tr(stateKey)}
              </p>
            ) : null}

            {counts && (
              <div
                className="grid grid-cols-2 gap-2.5 sm:grid-cols-4"
                data-testid="retainer-advisor-kpi-strip"
              >
                <Card className="p-2.5">
                  <p className="text-xs text-muted-foreground">{tr('kpiActiveRetainers')}</p>
                  <p
                    className="mt-1 text-base font-semibold text-foreground tabular-nums"
                    data-testid="retainer-advisor-kpi-active"
                  >
                    {counts.activeRetainerProjects}
                  </p>
                </Card>
                <Card className="p-2.5">
                  <p className="text-xs text-muted-foreground">{tr('kpiOverCap')}</p>
                  <p
                    className={cn(
                      'mt-1 text-base font-semibold tabular-nums',
                      counts.overCapCount > 0 ? 'text-destructive' : 'text-foreground',
                    )}
                    data-testid="retainer-advisor-kpi-over"
                  >
                    {counts.overCapCount}
                  </p>
                </Card>
                <Card className="p-2.5">
                  <p className="text-xs text-muted-foreground">{tr('kpiWarningCap')}</p>
                  <p
                    className={cn(
                      'mt-1 text-base font-semibold tabular-nums',
                      counts.warningCapCount > 0 ? 'text-warning' : 'text-foreground',
                    )}
                    data-testid="retainer-advisor-kpi-warning"
                  >
                    {counts.warningCapCount}
                  </p>
                </Card>
                <Card className="p-2.5">
                  <p className="text-xs text-muted-foreground">{tr('kpiRenewalDue')}</p>
                  <p
                    className={cn(
                      'mt-1 text-base font-semibold tabular-nums',
                      counts.renewalExpiredCount > 0
                        ? 'text-destructive'
                        : counts.renewalDueCount > 0
                          ? 'text-warning'
                          : 'text-foreground',
                    )}
                    data-testid="retainer-advisor-kpi-renewal"
                  >
                    {counts.renewalDueCount}
                  </p>
                </Card>
              </div>
            )}

            {advisor.includesPrivateProjects && (
              <p className="text-xs text-muted-foreground" data-testid="retainer-advisor-private-notice">
                {tr('privateNotice')}
              </p>
            )}

            <section className="space-y-2" aria-label={tr('summaryHeading')}>
              <h3 className="text-xs font-semibold text-muted-foreground">{tr('summaryHeading')}</h3>
              <ul
                className="space-y-2 rounded-lg border border-border bg-muted/20 p-3 text-sm leading-relaxed text-foreground"
                data-testid="retainer-advisor-bullets"
              >
                {advisor.bullets.map((bullet, idx) => (
                  <li key={`${idx}-${bullet.slice(0, 24)}`} className="flex items-start gap-2">
                    <span aria-hidden="true" className="mt-1.5 size-1.5 shrink-0 rounded-full bg-primary" />
                    <span className="min-w-0 break-words">{bullet}</span>
                  </li>
                ))}
              </ul>
            </section>

            {advisor.projects.length > 0 ? (
              <section className="space-y-2" aria-label={tr('projectsHeading')}>
                <h3 className="text-xs font-semibold text-muted-foreground">{tr('projectsHeading')}</h3>
                <ul className="space-y-2.5" data-testid="retainer-advisor-project-list">
                  {advisor.projects.map((proj) => {
                    const projectHref = orgPrefix
                      ? `${orgPrefix}/projects/${encodeURIComponent(proj.projectId)}?view=time`
                      : null;
                    const renewalText = (() => {
                      if (!proj.renewalOn || proj.daysUntilRenewal === null) return null;
                      const formattedDate = f.date(proj.renewalOn);
                      if (proj.renewalStatus === 'expired') {
                        return tr('projectRenewalExpired', {
                          days: String(Math.abs(proj.daysUntilRenewal)),
                          date: formattedDate,
                        });
                      }
                      if (proj.renewalStatus === 'urgent_7' && proj.daysUntilRenewal === 0) {
                        return tr('projectRenewalToday', { date: formattedDate });
                      }
                      if (proj.renewalStatus === 'urgent_7' || proj.renewalStatus === 'upcoming_30') {
                        return tr('projectRenewalInDays', {
                          days: String(proj.daysUntilRenewal),
                          date: formattedDate,
                        });
                      }
                      return null;
                    })();

                    return (
                      <li
                        key={proj.projectId}
                        className="space-y-2 rounded-lg border border-border bg-card p-3"
                        data-testid={`retainer-advisor-project-${proj.projectId}`}
                      >
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <div className="min-w-0 space-y-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="break-words text-sm font-medium text-foreground">
                                {proj.name}
                              </span>
                              <Badge variant="outline" className="text-xs tabular-nums">
                                {proj.periodKey}
                              </Badge>
                              {proj.feeAmount !== null && proj.feeCurrency !== null && (
                                <Badge
                                  variant="secondary"
                                  className="text-xs tabular-nums"
                                  data-testid={`retainer-advisor-fee-${proj.projectId}`}
                                >
                                  {tr('projectFee', {
                                    amount: formatDecimalMoney(proj.feeAmount, locale),
                                    currency: proj.feeCurrency,
                                  })}
                                </Badge>
                              )}
                            </div>

                            {proj.riskKinds.length > 0 && (
                              <div className="flex flex-wrap items-center gap-1.5">
                                {proj.riskKinds.map((kind) => {
                                  const meta = riskKindBadgeMeta(kind);
                                  return (
                                    <Badge key={kind} variant={meta.variant} className="text-xs">
                                      {tr(meta.key)}
                                    </Badge>
                                  );
                                })}
                              </div>
                            )}

                            <p className="text-xs text-muted-foreground tabular-nums">
                              {proj.effectiveCapHours !== null && proj.burnPct !== null
                                ? tr('projectHoursWithCap', {
                                    used: formatDecimalHours(proj.usedBillableHours, locale),
                                    cap: formatDecimalHours(proj.effectiveCapHours, locale),
                                    pct: formatPctDisplay(proj.burnPct, locale),
                                  })
                                : tr('projectHoursNoCap', {
                                    used: formatDecimalHours(proj.usedBillableHours, locale),
                                  })}
                              {proj.burnStatus === 'over_100' && proj.overageHours !== '0.00' && (
                                <>
                                  {' · '}
                                  <span className="font-medium text-destructive">
                                    {tr('projectOverage', {
                                      hours: formatDecimalHours(proj.overageHours, locale),
                                    })}
                                  </span>
                                </>
                              )}
                              {renewalText && (
                                <>
                                  {' · '}
                                  <span>{renewalText}</span>
                                </>
                              )}
                            </p>
                          </div>

                          {projectHref && projectId !== proj.projectId && (
                            <a
                              href={projectHref}
                              aria-label={tr('openProjectAria', { name: proj.name })}
                              className="inline-flex min-h-11 shrink-0 items-center rounded-md px-2 text-xs font-medium text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-8"
                              data-testid={`retainer-advisor-project-link-${proj.projectId}`}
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
            ) : (
              <p
                className="rounded-lg border border-border bg-muted/20 px-3 py-2 text-xs text-muted-foreground"
                data-testid="retainer-advisor-empty"
              >
                {tr('emptyAllHealthy')}
              </p>
            )}

            {copyStatus && (
              <span
                role="status"
                className="block text-xs text-muted-foreground"
                data-testid="retainer-advisor-copy-status"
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
            disabled={generateAdvisor.isPending}
            loading={generateAdvisor.isPending}
            onClick={triggerFetch}
            data-testid="retainer-advisor-refresh-btn"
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
              disabled={!advisor}
              onClick={() => {
                void handleCopy();
              }}
              data-testid="retainer-advisor-copy-btn"
            >
              <ProjectIcon name="template" />
              {tr('copyBtn')}
            </Button>
            <Button
              type="button"
              size="sm"
              className="min-h-11 md:min-h-9"
              onClick={() => onOpenChange(false)}
              data-testid="retainer-advisor-close-btn"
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
export function ProjectRetainerAdvisorDialog(props: ProjectRetainerAdvisorDialogProps) {
  if (!props.open) return null;
  return <ProjectRetainerAdvisorDialogContent {...props} />;
}
