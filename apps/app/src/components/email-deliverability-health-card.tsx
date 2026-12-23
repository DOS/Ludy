// SPDX-License-Identifier: AGPL-3.0-only
// Unified Deliverability Health Dashboard on /$slug/email?tab=domains (#10875):
// dual-stream 7-day bounce/complaint meters (Marketing vs External API), API guard pause banner + human R2 resume,
// warmup/monthly/API daily quota meters, provider-aware SES/Resend/SMTP diagnostics, and DMARC policy upgrade tips.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useTranslations } from 'use-intl';
import type { EmailDeliverabilityHealth, EmailDeliverabilityStreamHealth, EmailGuardPauseReason } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { CardSkeleton, ErrorText } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { toast } from '../lib/toast.ts';
import { TOUCH_BUTTON } from '../lib/touch.ts';

const STREAM_STATUS_VARIANT = {
  healthy: 'secondary',
  warning: 'outline',
  paused: 'destructive',
} as const;

function pct(rate: number): string {
  const value = Math.min(100, Math.max(0, rate * 100));
  if (value === 0) return '0%';
  if (value < 0.01) return '<0.01%';
  return `${value.toFixed(2)}%`;
}

function ratioPct(used: number, cap: number): number {
  if (cap <= 0) return 0;
  return Math.min(100, Math.max(0, Math.round((used / cap) * 100)));
}

function MeterBar({ percent, danger }: { percent: number; danger: boolean }) {
  return (
    <div className="h-2 w-full overflow-hidden rounded-full bg-muted" aria-hidden="true">
      <div
        className={danger ? 'h-full rounded-full bg-destructive transition-all' : 'h-full rounded-full bg-primary transition-all'}
        style={{ width: `${Math.min(100, Math.max(0, percent))}%` }}
      />
    </div>
  );
}

function pauseReasonLabel(t: ReturnType<typeof useTranslations<'email.deliverability'>>, reason: EmailGuardPauseReason | null): string {
  if (reason === 'complaint_rate') return t('pauseReason.complaint_rate');
  if (reason === 'hard_bounce_rate') return t('pauseReason.hard_bounce_rate');
  if (reason === 'both') return t('pauseReason.both');
  return t('pauseReason.unknown');
}

function StreamHealthBox({
  title,
  stream,
  complaintsSupported,
  testId,
}: {
  title: string;
  stream: EmailDeliverabilityStreamHealth;
  complaintsSupported: boolean;
  testId: string;
}) {
  const t = useTranslations('email.deliverability');
  const bouncePctOfLimit = ratioPct(stream.hardBounceRate * 1000, 50);
  const complaintPctOfLimit = ratioPct(stream.complaintRate * 10000, 30);

  return (
    <div className="space-y-3 rounded-lg border border-border bg-card p-4" data-testid={testId}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-medium text-foreground">{title}</h3>
        <Badge variant={STREAM_STATUS_VARIANT[stream.status]}>{t(`status.${stream.status}`)}</Badge>
      </div>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-xs sm:grid-cols-4">
        <div>
          <dt className="text-muted-foreground">{t('metrics.sent')}</dt>
          <dd className="font-medium text-foreground">{stream.sent}</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">{t('metrics.delivered')}</dt>
          <dd className="font-medium text-foreground">{stream.delivered}</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">{t('metrics.hardBounced')}</dt>
          <dd className="font-medium text-foreground">{stream.hardBounced}</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">{t('metrics.softBounced')}</dt>
          <dd className="font-medium text-foreground">{stream.softBounced}</dd>
        </div>
      </dl>
      <div className="space-y-2 text-xs">
        <div className="space-y-1">
          <div className="flex items-center justify-between gap-2">
            <span className="text-muted-foreground">{t('metrics.hardBounceRate')}</span>
            <span className="font-medium text-foreground">
              {pct(stream.hardBounceRate)} / 5.00%
            </span>
          </div>
          <MeterBar percent={bouncePctOfLimit} danger={stream.hardBounceRate >= 0.02} />
        </div>
        <div className="space-y-1">
          <div className="flex items-center justify-between gap-2">
            <span className="text-muted-foreground">{t('metrics.complaintRate')}</span>
            <span className="font-medium text-foreground">
              {pct(stream.complaintRate)} ({stream.complained}) / 0.30%
            </span>
          </div>
          <MeterBar percent={complaintPctOfLimit} danger={stream.complaintRate >= 0.001} />
          {!complaintsSupported && (
            <p className="text-xs text-subtle-foreground">{t('complaintsUnsupportedNote')}</p>
          )}
        </div>
      </div>
    </div>
  );
}

export function EmailDeliverabilityHealthView({
  data,
  onResume,
  resuming,
  resumeError,
}: {
  data: EmailDeliverabilityHealth;
  onResume: () => void;
  resuming: boolean;
  resumeError: unknown;
}) {
  const t = useTranslations('email.deliverability');
  const { dateTime } = useFormat();

  const weakDmarcDomains = data.domains
    .filter((d) => d.status === 'verified' && (d.dmarcPolicy === 'none' || d.dmarcPolicy === 'missing'))
    .map((d) => d.domain);

  const effectiveMarketingDailyCap = Math.min(data.quotas.warmupDailyCap, data.quotas.maxDailyCap);
  const monthlyCap = data.quotas.monthlySendCap;

  return (
    <Card padding="md" className="space-y-4" data-testid="email-deliverability-health">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <h2 className="text-base font-medium text-foreground">{t('title')}</h2>
          <p className="text-xs text-muted-foreground">{t('subtitle')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="outline" data-testid="email-deliverability-provider">
            {t(`providerBadge.${data.provider.mailProvider}`)}
          </Badge>
          {data.provider.byoProvider && (
            <Badge
              variant={data.provider.byoProvider.status === 'auth_error' ? 'destructive' : 'secondary'}
              data-testid="email-deliverability-byo-badge"
            >
              {data.provider.byoProvider.status === 'auth_error' ? t('byoBadgeAuthError') : t('byoBadgeActive')}
            </Badge>
          )}
        </div>
      </div>

      {data.provider.byoProvider?.status === 'auth_error' && (
        <div
          role="alert"
          className="space-y-1 rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-xs"
          data-testid="email-byo-auth-error-banner"
        >
          <p className="font-medium text-destructive">{t('byoAuthErrorTitle')}</p>
          <p className="text-foreground">
            {t('byoAuthErrorBody', { code: data.provider.byoProvider.lastErrorCode ?? 'AUTH_ERROR' })}
          </p>
        </div>
      )}

      {data.apiV1.pausedAt && (
        <div
          role="alert"
          className="space-y-3 rounded-lg border border-destructive/40 bg-destructive/5 p-4"
          data-testid="email-api-guard-paused-banner"
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="space-y-1">
              <p className="text-sm font-medium text-destructive">{t('apiGuardPausedTitle')}</p>
              <p className="text-xs text-foreground">
                {t('apiGuardPausedBody', {
                  reason: pauseReasonLabel(t, data.apiV1.pauseReason),
                  at: dateTime(data.apiV1.pausedAt),
                  bounce: pct(data.apiV1.hardBounceRate),
                  complaint: pct(data.apiV1.complaintRate),
                })}
              </p>
            </div>
            <ConfirmDialog
              title={t('resumeDialogTitle')}
              description={t('resumeDialogBody')}
              confirm={t('resumeConfirm')}
              cancel={t('resumeCancel')}
              destructive
              disabled={resuming}
              onConfirm={onResume}
              render={
                <Button
                  type="button"
                  variant="destructive"
                  className={TOUCH_BUTTON}
                  data-testid="email-api-guard-resume-btn"
                />
              }
            >
              {t('resumeButton')}
            </ConfirmDialog>
          </div>
          {resumeError ? <ErrorText>{errorMessage(resumeError)}</ErrorText> : null}
        </div>
      )}

      <div className="grid gap-4 md:grid-cols-2">
        <StreamHealthBox
          title={t('streams.marketing')}
          stream={data.marketing}
          complaintsSupported={data.provider.complaintsSupported}
          testId="email-health-marketing"
        />
        <StreamHealthBox
          title={t('streams.apiV1')}
          stream={data.apiV1}
          complaintsSupported={data.provider.complaintsSupported}
          testId="email-health-api"
        />
      </div>

      <div className="grid gap-3 sm:grid-cols-3" data-testid="email-health-quotas">
        <div className="space-y-1.5 rounded-lg border border-border p-3 text-xs">
          <div className="flex items-center justify-between gap-2">
            <span className="text-muted-foreground">{t('quotas.warmupDaily')}</span>
            <span className="font-medium text-foreground">
              {data.quotas.marketingSentToday} / {effectiveMarketingDailyCap}
            </span>
          </div>
          <MeterBar
            percent={ratioPct(data.quotas.marketingSentToday, effectiveMarketingDailyCap)}
            danger={data.quotas.marketingSentToday >= effectiveMarketingDailyCap && effectiveMarketingDailyCap > 0}
          />
          <p className="text-subtle-foreground">
            {t('quotas.warmupMax', { max: String(data.quotas.maxDailyCap) })}
          </p>
        </div>

        <div className="space-y-1.5 rounded-lg border border-border p-3 text-xs">
          <div className="flex items-center justify-between gap-2">
            <span className="text-muted-foreground">{t('quotas.monthlyMarketing')}</span>
            <span className="font-medium text-foreground">
              {monthlyCap !== null
                ? `${data.quotas.marketingSentMonth} / ${monthlyCap}`
                : `${data.quotas.marketingSentMonth}`}
            </span>
          </div>
          <MeterBar
            percent={monthlyCap !== null ? ratioPct(data.quotas.marketingSentMonth, monthlyCap) : 0}
            danger={monthlyCap !== null && data.quotas.marketingSentMonth >= monthlyCap}
          />
          <p className="text-subtle-foreground">
            {monthlyCap !== null ? t('quotas.monthlyCapped') : t('quotas.monthlyDefault')}
          </p>
        </div>

        <div className="space-y-1.5 rounded-lg border border-border p-3 text-xs">
          <div className="flex items-center justify-between gap-2">
            <span className="text-muted-foreground">{t('quotas.apiDaily')}</span>
            <span className="font-medium text-foreground">
              {data.quotas.apiSentToday} / {data.quotas.apiDailyCap}
            </span>
          </div>
          <MeterBar
            percent={ratioPct(data.quotas.apiSentToday, data.quotas.apiDailyCap)}
            danger={data.quotas.apiSentToday >= data.quotas.apiDailyCap}
          />
          <p className="text-subtle-foreground">{t('quotas.apiDailyReset')}</p>
        </div>
      </div>

      <div className="space-y-2 rounded-lg border border-border bg-muted/40 p-3 text-xs" data-testid="email-health-guidance">
        <p className="font-medium text-foreground">{t('guidanceTitle')}</p>
        <p className="text-muted-foreground">
          {data.provider.mailProvider === 'ses'
            ? t('guidance.ses')
            : data.provider.mailProvider === 'resend'
              ? t('guidance.resend')
              : data.provider.mailProvider === 'postmark'
                ? t('guidance.postmark')
                : t('guidance.smtp')}
        </p>
        {data.provider.spfInclude && (
          <p className="font-mono text-subtle-foreground">
            {t('guidance.spfInclude', { include: data.provider.spfInclude })}
          </p>
        )}
        {weakDmarcDomains.length > 0 && (
          <p className="text-foreground" data-testid="email-dmarc-upgrade-tip">
            {t('guidance.dmarcUpgrade', { domains: weakDmarcDomains.join(', ') })}
          </p>
        )}
      </div>
    </Card>
  );
}

export function EmailDeliverabilityHealthCard() {
  const t = useTranslations('email.deliverability');
  const health = useQuery(orpc.email.deliverabilityHealth.queryOptions());
  const resume = useMutation(
    orpc.email.resumeApiGuard.mutationOptions({
      onSuccess: async () => {
        toast(t('resumeSuccessToast'));
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: orpc.email.deliverabilityHealth.key() }),
          queryClient.invalidateQueries({ queryKey: orpc.email.domains.key() }),
        ]);
      },
    }),
  );

  if (health.isError) {
    return <ErrorText>{errorMessage(health.error)}</ErrorText>;
  }
  if (!health.data) {
    return <CardSkeleton />;
  }

  return (
    <EmailDeliverabilityHealthView
      data={health.data}
      resuming={resume.isPending}
      resumeError={resume.error}
      onResume={() => resume.mutate({ idempotencyKey: crypto.randomUUID() })}
    />
  );
}
