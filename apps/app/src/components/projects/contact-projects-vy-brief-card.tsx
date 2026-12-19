// SPDX-License-Identifier: AGPL-3.0-only
// Wave 33A Slice 3 (#10461): Metered @Vy Client Account Delivery & Renewal Brief card
// rendered by default in ContactProjectsStrip's vySlot (CS Inbox & CRM Contact Sheet).
// - Zero queries on mount; calls clientForOrg(slug).projects.clientDeliveryBrief({ partyId, locale })
//   strictly on explicit button click.
// - Renders ProposalSurface + CoworkerAttribution (coworker="gm"), provenance badge, health/renewal badges,
//   highlights/risks/next steps, and copy-summary action (zero auto-send, zero DB writes).
// - Strictly discards stale responses across org switch, partyId/slug change, cache-epoch bump,
//   newer request sequence, or unmount.
import { useQueryClient } from '@tanstack/react-query';
import type {
  ProjectClientDeliveryBriefAiState,
  ProjectClientDeliveryBriefHealthVerdict,
  ProjectClientDeliveryBriefRenewalReadiness,
  ProjectClientDeliveryBriefResult,
} from '@ludy/kernel-contract';
import { useEffect, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { cn } from '@ludy/ui/lib/utils';
import { clientForOrg, errorMessage } from '../../lib/api.ts';
import { getCacheEpoch } from '../../lib/cache-epoch.ts';
import { captureCurrentOrg, isSameOrgContext } from '../../lib/project-optimistic.ts';
import { toast } from '../../lib/toast.ts';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import { ErrorText } from '../ui.tsx';

export interface ContactProjectsVyBriefCardProps {
  partyId: string;
  slug: string;
  compact?: boolean | undefined;
  canWrite?: boolean | undefined;
}

type ClientDeliveryBriefFallbackNoticeKey =
  | 'fallbackEmpty'
  | 'fallbackForbidden'
  | 'fallbackAiOff'
  | 'fallbackPaused'
  | 'fallbackBudget'
  | 'fallbackBusy'
  | 'fallbackRefused'
  | 'fallbackUnavailable';

export function resolveClientDeliveryBriefFallbackNoticeKey(
  aiState: ProjectClientDeliveryBriefAiState,
): ClientDeliveryBriefFallbackNoticeKey | null {
  switch (aiState) {
    case 'empty':
      return 'fallbackEmpty';
    case 'forbidden':
      return 'fallbackForbidden';
    case 'off':
      return 'fallbackAiOff';
    case 'paused':
      return 'fallbackPaused';
    case 'budget':
      return 'fallbackBudget';
    case 'busy':
      return 'fallbackBusy';
    case 'refused':
      return 'fallbackRefused';
    case 'failed':
      return 'fallbackUnavailable';
    case 'used':
      return null;
  }
}

const HEALTH_VERDICT_BADGE_VARIANT: Record<
  ProjectClientDeliveryBriefHealthVerdict,
  'success' | 'warning' | 'destructive'
> = {
  healthy: 'success',
  watch: 'warning',
  at_risk: 'destructive',
};

const RENEWAL_READINESS_BADGE_VARIANT: Record<
  ProjectClientDeliveryBriefRenewalReadiness,
  'success' | 'warning' | 'secondary'
> = {
  ready: 'success',
  needs_attention: 'warning',
  not_applicable: 'secondary',
};

export function formatClientDeliveryBriefForClipboard(
  result: ProjectClientDeliveryBriefResult,
  labels: {
    healthLabel: string;
    renewalLabel: string;
    highlightsHeading: string;
    risksHeading: string;
    nextStepsHeading: string;
  },
): string {
  const lines: string[] = [];
  if (result.summary.trim().length > 0) {
    lines.push(result.summary.trim());
  }
  lines.push(`${labels.healthLabel} | ${labels.renewalLabel}`);
  if (result.highlights.length > 0) {
    lines.push('');
    lines.push(labels.highlightsHeading);
    for (const item of result.highlights) {
      lines.push(`- ${item}`);
    }
  }
  if (result.risks.length > 0) {
    lines.push('');
    lines.push(labels.risksHeading);
    for (const item of result.risks) {
      lines.push(`- ${item}`);
    }
  }
  if (result.nextSteps.length > 0) {
    lines.push('');
    lines.push(labels.nextStepsHeading);
    for (const item of result.nextSteps) {
      lines.push(`- ${item}`);
    }
  }
  return lines.join('\n').trim();
}

export function ContactProjectsVyBriefCard({
  partyId,
  slug,
  compact = false,
  canWrite = false,
}: ContactProjectsVyBriefCardProps) {
  const t = useTranslations('projects.clientDeliveryBrief');
  const locale = useLocale();
  const resolvedLocale: 'vi' | 'en' = locale.toLowerCase().startsWith('en') ? 'en' : 'vi';
  const queryClient = useQueryClient();

  const [pending, setPending] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [result, setResult] = useState<ProjectClientDeliveryBriefResult | null>(null);

  const mountedRef = useRef(true);
  const requestSeqRef = useRef(0);
  const scopeRef = useRef({ slug, partyId });
  scopeRef.current = { slug, partyId };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    requestSeqRef.current += 1;
    setPending(false);
    setErrorText(null);
    setResult(null);
  }, [slug, partyId]);

  if (!canWrite || partyId.length === 0 || slug.length === 0) {
    return null;
  }

  const handleGenerate = async () => {
    if (pending) return;
    const reqSeq = requestSeqRef.current + 1;
    requestSeqRef.current = reqSeq;

    const capturedSlug = slug;
    const capturedPartyId = partyId;
    const originOrg = captureCurrentOrg();
    const originEpoch = getCacheEpoch(queryClient);

    setPending(true);
    setErrorText(null);

    try {
      const response = await clientForOrg(capturedSlug).projects.clientDeliveryBrief({
        partyId: capturedPartyId,
        locale: resolvedLocale,
      });

      const isFresh =
        mountedRef.current &&
        requestSeqRef.current === reqSeq &&
        scopeRef.current.slug === capturedSlug &&
        scopeRef.current.partyId === capturedPartyId &&
        isSameOrgContext(originOrg) &&
        getCacheEpoch(queryClient) === originEpoch;

      if (!isFresh) {
        if (mountedRef.current && requestSeqRef.current === reqSeq) {
          setPending(false);
        }
        return;
      }

      setResult(response);
      setPending(false);
    } catch (err: unknown) {
      const isFresh =
        mountedRef.current &&
        requestSeqRef.current === reqSeq &&
        scopeRef.current.slug === capturedSlug &&
        scopeRef.current.partyId === capturedPartyId &&
        isSameOrgContext(originOrg) &&
        getCacheEpoch(queryClient) === originEpoch;

      if (!isFresh) {
        if (mountedRef.current && requestSeqRef.current === reqSeq) {
          setPending(false);
        }
        return;
      }

      setErrorText(errorMessage(err));
      setPending(false);
    }
  };

  const handleCopySummary = async () => {
    if (!result || result.aiState === 'forbidden') return;
    const text = formatClientDeliveryBriefForClipboard(result, {
      healthLabel: t(`health.${result.healthVerdict}`),
      renewalLabel: t(`renewal.${result.renewalReadiness}`),
      highlightsHeading: t('highlightsHeading'),
      risksHeading: t('risksHeading'),
      nextStepsHeading: t('nextStepsHeading'),
    });
    if (!text) return;
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        toast(t('copiedToast'), 'success');
      } else {
        toast(t('copyFailedToast'), 'error');
      }
    } catch {
      toast(t('copyFailedToast'), 'error');
    }
  };

  const handleDismiss = () => {
    requestSeqRef.current += 1;
    setPending(false);
    setErrorText(null);
    setResult(null);
  };

  const fallbackKey = result ? resolveClientDeliveryBriefFallbackNoticeKey(result.aiState) : null;
  const hasVisibleBody = result !== null && result.aiState !== 'forbidden';

  return (
    <div
      className={cn('space-y-2', compact ? 'pt-1' : 'pt-1.5')}
      data-testid="contact-projects-vy-brief-card"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="min-h-11 gap-1.5 px-3 text-xs"
          loading={pending}
          disabled={pending}
          data-testid="contact-projects-vy-brief-trigger"
          onClick={() => {
            void handleGenerate();
          }}
        >
          <ProjectIcon name="sparkles" className="size-4" />
          <span>
            {pending ? t('loading') : result ? t('refreshButton') : t('triggerButton')}
          </span>
        </Button>
      </div>

      {errorText && (
        <div data-testid="contact-projects-vy-brief-error">
          <ErrorText>{errorText}</ErrorText>
        </div>
      )}

      {result && (
        <ProposalSurface
          as="div"
          proposed={result.source === 'ai'}
          data-testid="contact-projects-vy-brief-surface"
          className={cn('space-y-2.5', compact ? 'p-3' : 'p-3.5')}
        >
          <div className="flex flex-wrap items-start justify-between gap-2">
            <CoworkerAttribution
              coworker="gm"
              title={t('proposalTitle')}
              titleAs="h3"
              badgeLabel={result.aiState === 'used' ? t('badgeAi') : t('badgeDeterministic')}
              badgeVariant={result.aiState === 'used' ? 'proposal' : 'secondary'}
              badgeTestId="contact-projects-vy-brief-provenance-badge"
              tag={result.aiState === 'used' ? 'ai' : 'rule'}
            />
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="min-h-11 px-3 text-xs"
              data-testid="contact-projects-vy-brief-dismiss"
              onClick={handleDismiss}
            >
              {t('dismissButton')}
            </Button>
          </div>

          {fallbackKey && (
            <p
              className="rounded-lg border border-border bg-muted/50 px-2.5 py-2 text-xs text-muted-foreground"
              role="status"
              data-testid="contact-projects-vy-brief-fallback-notice"
            >
              {t(fallbackKey)}
            </p>
          )}

          {hasVisibleBody && (
            <div className="space-y-2.5">
              <div className="flex flex-wrap items-center gap-1.5" data-testid="contact-projects-vy-brief-verdicts">
                <Badge
                  variant={HEALTH_VERDICT_BADGE_VARIANT[result.healthVerdict]}
                  data-testid="contact-projects-vy-brief-health-badge"
                >
                  {t(`health.${result.healthVerdict}`)}
                </Badge>
                <Badge
                  variant={RENEWAL_READINESS_BADGE_VARIANT[result.renewalReadiness]}
                  data-testid="contact-projects-vy-brief-renewal-badge"
                >
                  {t(`renewal.${result.renewalReadiness}`)}
                </Badge>
              </div>

              {result.metrics.totalVisible > 0 && (
                <div
                  className="flex flex-wrap items-center gap-1.5 text-xs tabular-nums"
                  data-testid="contact-projects-vy-brief-stats"
                >
                  <Badge variant="outline">
                    {t('statProgress', { pct: String(result.metrics.avgProgressPct) })}
                  </Badge>
                  {result.metrics.overdueProjectCount > 0 && (
                    <Badge variant="destructive">
                      {t('statOverdueProjects', { count: String(result.metrics.overdueProjectCount) })}
                    </Badge>
                  )}
                  {result.metrics.pendingPortalDocCount > 0 && (
                    <Badge variant="warning">
                      {t('statPendingDocs', { count: String(result.metrics.pendingPortalDocCount) })}
                    </Badge>
                  )}
                  {result.metrics.handoverCompletedCount > 0 && (
                    <Badge variant="secondary">
                      {t('statHandovers', { count: String(result.metrics.handoverCompletedCount) })}
                    </Badge>
                  )}
                </div>
              )}

              <p
                className="text-xs leading-relaxed text-foreground"
                data-testid="contact-projects-vy-brief-summary"
              >
                {result.summary}
              </p>

              {result.highlights.length > 0 && (
                <div className="space-y-1" data-testid="contact-projects-vy-brief-highlights">
                  <p className="text-xs font-medium text-foreground">{t('highlightsHeading')}</p>
                  <ul className="list-disc space-y-0.5 pl-4 text-xs text-muted-foreground">
                    {result.highlights.map((item, idx) => (
                      <li key={`h-${idx}`}>{item}</li>
                    ))}
                  </ul>
                </div>
              )}

              {result.risks.length > 0 && (
                <div className="space-y-1" data-testid="contact-projects-vy-brief-risks">
                  <p className="text-xs font-medium text-foreground">{t('risksHeading')}</p>
                  <ul className="list-disc space-y-0.5 pl-4 text-xs text-muted-foreground">
                    {result.risks.map((item, idx) => (
                      <li key={`r-${idx}`}>{item}</li>
                    ))}
                  </ul>
                </div>
              )}

              {result.nextSteps.length > 0 && (
                <div className="space-y-1" data-testid="contact-projects-vy-brief-next-steps">
                  <p className="text-xs font-medium text-foreground">{t('nextStepsHeading')}</p>
                  <ul className="list-disc space-y-0.5 pl-4 text-xs text-muted-foreground">
                    {result.nextSteps.map((item, idx) => (
                      <li key={`n-${idx}`}>{item}</li>
                    ))}
                  </ul>
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <p className="text-xs text-muted-foreground" data-testid="contact-projects-vy-brief-safety-hint">
                  {t('safetyHint')}
                </p>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  className="min-h-11 gap-1.5 px-3 text-xs"
                  data-testid="contact-projects-vy-brief-copy"
                  onClick={() => {
                    void handleCopySummary();
                  }}
                >
                  <ProjectIcon name="template" className="size-4" />
                  <span>{t('copyButton')}</span>
                </Button>
              </div>
            </div>
          )}
        </ProposalSurface>
      )}
    </div>
  );
}
