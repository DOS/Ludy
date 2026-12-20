// SPDX-License-Identifier: AGPL-3.0-only
// Step-level drip sequence funnel analytics and Uy optimization summary panel (#10762).
// - Works 100% deterministically with AI off via uyFindings from email.sequence.funnel
// - Optional metered AI summary via email.summarizeSequenceFunnelWithAi (tainted proposal surface)
// - Strictly Vy-only compliant: zero coworker chat triggers, drawers, or switchers
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  EMAIL_SEQUENCE_FUNNEL_DATE_RANGES,
  EMAIL_SEQUENCE_FUNNEL_STATUS_FILTERS,
  type EmailSequenceFunnelAiSummaryResult,
  type EmailSequenceFunnelDateRange,
  type EmailSequenceFunnelFindingSeverity,
  type EmailSequenceFunnelStatusFilter,
  type EmailTemplateLocale,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { InfoPopover } from '@ludy/ui/components/info-popover';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import { AiActionButton } from './ai-action-button.tsx';
import { CoworkerAttribution, ProposalSurface } from './proposal-surface.tsx';
import { CardSkeleton, ErrorText } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { useAiAvailability } from '../lib/ai-availability.ts';
import { errorMessage, orpc } from '../lib/api.ts';
import { useCoworkerNames } from '../lib/coworker-names.ts';
import { TOUCH_BUTTON } from '../lib/touch.ts';

const FINDING_SEVERITY_VARIANT: Record<EmailSequenceFunnelFindingSeverity, 'destructive' | 'secondary' | 'outline'> = {
  warning: 'destructive',
  positive: 'secondary',
  info: 'outline',
};

function formatDelayShort(
  delayHours: number,
  tSeq: ReturnType<typeof useTranslations<'email.sequences'>>,
): string {
  if (delayHours === 0) return tSeq('delayImmediate');
  if (delayHours % 24 === 0) return tSeq('delayDays', { days: String(delayHours / 24) });
  return tSeq('delayHours', { hours: String(delayHours) });
}

function formatPercent(value: number | null, locale: EmailTemplateLocale): string {
  if (value === null) return '-';
  const fixed = Number.isInteger(value) ? String(value) : value.toFixed(1);
  return locale === 'vi' ? `${fixed.replace('.', ',')}%` : `${fixed}%`;
}

export function EmailSequenceFunnelPanel({ sequenceId }: { sequenceId: string }) {
  const t = useTranslations('email.sequences.funnel');
  const tSeq = useTranslations('email.sequences');
  const tSurface = useTranslations('proposalSurface');
  const f = useFormat();
  const rawLocale = useLocale();
  const uiLocale: EmailTemplateLocale = rawLocale.startsWith('en') ? 'en' : 'vi';
  const coworkerNames = useCoworkerNames();
  const marketingName = coworkerNames.marketing;
  const aiAvailability = useAiAvailability('email');

  const [dateRange, setDateRange] = useState<EmailSequenceFunnelDateRange>('30d');
  const [statusFilter, setStatusFilter] = useState<EmailSequenceFunnelStatusFilter>('all');
  const dateSelectId = useId();
  const statusSelectId = useId();

  const scopeKey = `${sequenceId}|${dateRange}|${statusFilter}|${uiLocale}`;
  const scopeKeyRef = useRef(scopeKey);
  scopeKeyRef.current = scopeKey;

  const [summaryState, setSummaryState] = useState<(EmailSequenceFunnelAiSummaryResult & { scopeKey: string }) | null>(
    null,
  );

  const funnelQuery = useQuery(
    orpc.email.sequenceFunnel.queryOptions({
      input: {
        sequenceId,
        dateRange,
        statusFilter,
        language: uiLocale,
      },
    }),
  );

  const summarizeMutation = useMutation(orpc.email.summarizeSequenceFunnelWithAi.mutationOptions());
  const resetSummaryError = summarizeMutation.reset;
  useEffect(() => {
    resetSummaryError();
  }, [scopeKey, resetSummaryError]);

  const activeSummary = summaryState && summaryState.scopeKey === scopeKey ? summaryState : null;
  const funnel = funnelQuery.data;

  return (
    <section className="space-y-4 border-t border-border pt-4" data-testid="email-sequence-funnel-panel">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <h4 className="text-sm font-medium text-foreground">{t('heading')}</h4>
          <InfoPopover label={t('trackingInfoAria')} title={t('trackingInfoTitle')}>
            {t('trackingInfoBody')}
          </InfoPopover>
        </div>

        <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row sm:items-center">
          <div className="flex items-center gap-1.5">
            <label htmlFor={dateSelectId} className="sr-only">
              {t('dateRangeLabel')}
            </label>
            <NativeSelect
              id={dateSelectId}
              aria-label={t('dateRangeLabel')}
              className="w-full sm:w-auto [&_select]:min-h-11"
              value={dateRange}
              onChange={(e) => setDateRange(e.target.value as EmailSequenceFunnelDateRange)}
              data-testid="sequence-funnel-date-range"
            >
              {EMAIL_SEQUENCE_FUNNEL_DATE_RANGES.map((range) => (
                <NativeSelectOption key={range} value={range}>
                  {t(`dateRange.${range}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
          <div className="flex items-center gap-1.5">
            <label htmlFor={statusSelectId} className="sr-only">
              {t('statusFilterLabel')}
            </label>
            <NativeSelect
              id={statusSelectId}
              aria-label={t('statusFilterLabel')}
              className="w-full sm:w-auto [&_select]:min-h-11"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as EmailSequenceFunnelStatusFilter)}
              data-testid="sequence-funnel-status-filter"
            >
              {EMAIL_SEQUENCE_FUNNEL_STATUS_FILTERS.map((st) => (
                <NativeSelectOption key={st} value={st}>
                  {t(`statusFilter.${st}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        </div>
      </div>

      {funnelQuery.isPending ? (
        <CardSkeleton rows={3} />
      ) : funnelQuery.error ? (
        <ErrorText>{errorMessage(funnelQuery.error)}</ErrorText>
      ) : !funnel ? null : (
        <div className="space-y-4">
          {funnel.truncated && (
            <p
              className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
              data-testid="sequence-funnel-truncated-notice"
            >
              {t('truncatedNotice')}
            </p>
          )}

          <StatStrip columns={4}>
            <StatCard
              density="compact"
              label={t('kpiEnrolled')}
              value={f.number(funnel.kpis.enrolled)}
              hint={t('kpiCompletedHint', {
                completed: f.number(funnel.kpis.completed),
                rate: formatPercent(funnel.kpis.completionRatePct, uiLocale),
              })}
            />
            <StatCard
              density="compact"
              label={t('kpiDelivered')}
              value={formatPercent(funnel.kpis.deliveryRatePct, uiLocale)}
              hint={t('kpiDeliveredHint', {
                delivered: f.number(funnel.kpis.delivered),
                sent: f.number(funnel.kpis.totalSent),
                bounced: f.number(funnel.kpis.bounced),
              })}
            />
            <StatCard
              density="compact"
              label={t('kpiReplied')}
              value={formatPercent(funnel.kpis.replyRatePct, uiLocale)}
              hint={t('kpiRepliedHint', { count: f.number(funnel.kpis.replied) })}
            />
            <StatCard
              density="compact"
              label={t('kpiNegativeExits')}
              value={formatPercent(funnel.kpis.negativeExitRatePct, uiLocale)}
              hint={t('kpiNegativeExitsHint', { count: f.number(funnel.kpis.negativeExits) })}
              info={
                <InfoPopover label={t('negativeExitsBreakdownAria')} title={t('kpiNegativeExits')}>
                  {t('negativeExitsBreakdown', {
                    unsubscribed: f.number(funnel.kpis.unsubscribed),
                    suppressed: f.number(funnel.kpis.suppressed),
                    manual: f.number(funnel.kpis.manualStopped),
                    preStep1: f.number(funnel.kpis.preStep1Stopped),
                  })}
                </InfoPopover>
              }
            />
          </StatStrip>

          {funnel.kpis.enrolled === 0 ? (
            <p className="rounded-lg border border-border bg-muted/30 px-3 py-3 text-sm text-muted-foreground" data-testid="sequence-funnel-empty">
              {t('emptyFilter')}
            </p>
          ) : (
            <div className="space-y-2.5" data-testid="sequence-funnel-steps">
              {funnel.steps.map((step, idx) => {
                const barPct = step.reachSharePct ?? 0;
                const isSteepDrop = step.dropoffFromPrevPct !== null && step.dropoffFromPrevPct >= 30;
                return (
                  <div
                    key={step.stepId}
                    className="rounded-lg border border-border bg-card p-3 space-y-2.5"
                    data-testid={`sequence-funnel-step-${step.stepOrder}`}
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge variant="outline">{tSeq('stepBadge', { step: String(step.stepOrder) })}</Badge>
                          <Badge variant="secondary">{formatDelayShort(step.delayHours, tSeq)}</Badge>
                          {idx > 0 && step.conversionFromPrevPct !== null && (
                            <Badge variant="outline" className="tabular-nums">
                              {t('conversionBadge', { rate: formatPercent(step.conversionFromPrevPct, uiLocale) })}
                            </Badge>
                          )}
                          {idx > 0 && step.dropoffFromPrevPct !== null && (
                            <Badge variant={isSteepDrop ? 'destructive' : 'outline'} className="tabular-nums">
                              {t('dropoffBadge', { rate: formatPercent(step.dropoffFromPrevPct, uiLocale) })}
                            </Badge>
                          )}
                        </div>
                        <p className="truncate text-sm font-medium text-foreground">{step.subject}</p>
                      </div>

                      <div className="text-right text-xs tabular-nums text-muted-foreground">
                        <span className="font-semibold text-foreground">{formatPercent(step.reachSharePct, uiLocale)}</span>{' '}
                        <span>
                          ({f.number(step.reached)}/{f.number(funnel.kpis.enrolled)})
                        </span>
                      </div>
                    </div>

                    <div
                      role="progressbar"
                      aria-valuenow={Math.round(barPct)}
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-label={t('stepProgressAria', {
                        step: String(step.stepOrder),
                        reached: f.number(step.reached),
                        percent: formatPercent(step.reachSharePct, uiLocale),
                      })}
                      className="h-2.5 w-full overflow-hidden rounded-full bg-muted"
                    >
                      <div
                        className="h-full rounded-full bg-primary transition-[width] duration-200"
                        style={{ width: `${Math.max(0, Math.min(100, barPct))}%` }}
                      />
                    </div>

                    <dl className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-3 lg:grid-cols-6">
                      <div className="rounded-md bg-muted/40 px-2 py-1.5">
                        <dt className="text-muted-foreground">{t('metricReached')}</dt>
                        <dd className="font-medium tabular-nums text-foreground">
                          {f.number(step.reached)}
                          {step.waiting > 0 ? ` (${t('waitingInline', { count: f.number(step.waiting) })})` : ''}
                        </dd>
                      </div>
                      <div className="rounded-md bg-muted/40 px-2 py-1.5">
                        <dt className="text-muted-foreground">{t('metricDelivered')}</dt>
                        <dd className="font-medium tabular-nums text-foreground">
                          {f.number(step.delivered)}/{f.number(step.sent)} ({formatPercent(step.deliveryRatePct, uiLocale)})
                        </dd>
                      </div>
                      <div className="rounded-md bg-muted/40 px-2 py-1.5">
                        <dt className="text-muted-foreground">{t('metricBounced')}</dt>
                        <dd className="font-medium tabular-nums text-foreground">
                          {f.number(step.bounced)} ({formatPercent(step.bounceRatePct, uiLocale)})
                        </dd>
                      </div>
                      <div className="rounded-md bg-muted/40 px-2 py-1.5">
                        <dt className="text-muted-foreground">{t('metricReplied')}</dt>
                        <dd className="font-medium tabular-nums text-foreground">
                          {f.number(step.replied)} ({formatPercent(step.replyRatePct, uiLocale)})
                        </dd>
                      </div>
                      <div className="rounded-md bg-muted/40 px-2 py-1.5">
                        <dt className="text-muted-foreground">{t('metricUnsubscribed')}</dt>
                        <dd className="font-medium tabular-nums text-foreground">
                          {f.number(step.unsubscribed)} ({formatPercent(step.unsubscribeRatePct, uiLocale)})
                        </dd>
                      </div>
                      <div className="rounded-md bg-muted/40 px-2 py-1.5">
                        <dt className="text-muted-foreground">{t('metricNegativeExits')}</dt>
                        <dd className="font-medium tabular-nums text-foreground">
                          {f.number(step.negativeExits)} ({formatPercent(step.negativeExitRatePct, uiLocale)})
                        </dd>
                      </div>
                    </dl>
                  </div>
                );
              })}
            </div>
          )}

          <ProposalSurface proposed={false} className="space-y-3 p-3.5" data-testid="sequence-funnel-uy-card">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <CoworkerAttribution
                coworker="marketing"
                showRole={false}
                title={t('uyCardTitle', { name: marketingName })}
                badgeLabel={t('uyDeterministicBadge')}
                badgeVariant="outline"
                source={t('uyDeterministicSource')}
                tag="rule"
              />
              <AiActionButton
                aiModule="email"
                type="button"
                variant="outline"
                size="sm"
                className={TOUCH_BUTTON}
                data-testid="sequence-funnel-ai-summary-button"
                disabled={(funnel.kpis.enrolled === 0 && funnel.kpis.totalSent === 0) || summarizeMutation.isPending}
                onClick={() => {
                  const reqScopeKey = scopeKey;
                  summarizeMutation.mutate(
                    {
                      sequenceId,
                      dateRange,
                      statusFilter,
                      language: uiLocale,
                    },
                    {
                      onSuccess: (res) => {
                        if (scopeKeyRef.current !== reqScopeKey) return;
                        setSummaryState({ scopeKey: reqScopeKey, ...res });
                      },
                    },
                  );
                }}
              >
                {summarizeMutation.isPending
                  ? t('aiSummaryGenerating')
                  : activeSummary
                    ? t('aiSummaryRegenerateButton', { name: marketingName })
                    : t('aiSummaryButton', { name: marketingName })}
              </AiActionButton>
            </div>

            <ul className="space-y-2" data-testid="sequence-funnel-uy-findings">
              {funnel.uyFindings.map((finding, idx) => (
                <li
                  key={`${finding.code}-${finding.stepOrder ?? 'all'}-${idx}`}
                  className="rounded-lg border border-border bg-muted/30 p-2.5 space-y-1"
                  data-testid={`sequence-funnel-finding-${finding.code}`}
                >
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge variant={FINDING_SEVERITY_VARIANT[finding.severity]}>
                      {t(`severity.${finding.severity}`)}
                    </Badge>
                    {finding.stepOrder !== null && (
                      <Badge variant="outline">{tSeq('stepBadge', { step: String(finding.stepOrder) })}</Badge>
                    )}
                    <span className="text-xs font-medium text-foreground">{finding.title}</span>
                  </div>
                  <p className="text-xs text-muted-foreground">{finding.detail}</p>
                  <p className="text-xs text-foreground">{finding.recommendation}</p>
                </li>
              ))}
            </ul>

            {aiAvailability.status === 'off' && (
              <p className="text-xs text-muted-foreground" data-testid="sequence-funnel-ai-off-notice">
                {t('aiSummaryOffNotice')}
              </p>
            )}
            {summarizeMutation.error && <ErrorText>{errorMessage(summarizeMutation.error)}</ErrorText>}
            {activeSummary && (
              <ProposalSurface proposed className="space-y-2 p-3" data-testid="sequence-funnel-ai-summary-card">
                <CoworkerAttribution
                  coworker="marketing"
                  showRole={false}
                  badgeLabel={tSurface('draftLabels.suggestedBy', { name: marketingName })}
                  badgeVariant="proposal"
                  source={t('aiSummaryTaintedNote', { name: marketingName })}
                  tag="ai"
                />
                <p className="text-sm text-foreground">{activeSummary.overview}</p>
                <ul className="list-disc space-y-1 pl-4 text-xs text-muted-foreground">
                  {[...new Set(activeSummary.takeaways)].map((item) => (
                    <li key={item}>{item}</li>
                  ))}
                </ul>
              </ProposalSurface>
            )}
          </ProposalSurface>
        </div>
      )}
    </section>
  );
}
