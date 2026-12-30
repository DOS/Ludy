// SPDX-License-Identifier: AGPL-3.0-only
// Anomaly alerts section for Analytics Executive Overview (#13893):
// Renders analytics.alert.list as scannable semantic cards with filter toggle,
// role-gated Acknowledge action (owner/admin/member only; hidden for viewer),
// org/alert currency formatting, 44px mobile touch targets, zero native title=,
// and plain-text rendering of tainted AI summary output.
import { useTranslations } from 'use-intl';
import type { AnalyticsAlertSeverity, AnalyticsAlertView } from '@ludy/kernel-contract';
import { Alert } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { SegmentedControl, SegmentedControlItem } from '@ludy/ui/components/segmented-control';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { AnalyticsDeltaBadge } from './analytics-charts.tsx';
import { Empty, ErrorText } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import {
  alertToPeriodDelta,
  formatMetricLabel,
  isMonetaryMetricKey,
} from '../lib/analytics-ux.ts';

export type AnalyticsAlertFilter = 'unacknowledged' | 'all';

function severityBadgeVariant(
  severity: AnalyticsAlertSeverity,
): 'destructive' | 'warning' | 'secondary' {
  switch (severity) {
    case 'critical':
      return 'destructive';
    case 'warning':
      return 'warning';
    case 'info':
      return 'secondary';
  }
}

export function AnalyticsAlertsSection({
  items,
  unacknowledgedCount,
  filter,
  onFilterChange,
  canAcknowledge,
  showReadOnlyHint,
  onAcknowledge,
  acknowledgingIds,
  isPending = false,
  error = null,
  acknowledgeError = null,
  onRetry,
}: {
  items: readonly AnalyticsAlertView[];
  unacknowledgedCount: number;
  filter: AnalyticsAlertFilter;
  onFilterChange: (filter: AnalyticsAlertFilter) => void;
  canAcknowledge: boolean;
  showReadOnlyHint?: boolean | undefined;
  onAcknowledge: (alertId: string) => void;
  acknowledgingIds?: ReadonlySet<string> | undefined;
  isPending?: boolean | undefined;
  error?: string | null | undefined;
  acknowledgeError?: string | null | undefined;
  onRetry?: (() => void) | undefined;
}) {
  const t = useTranslations('analyticsPage');
  const f = useFormat();

  const metricLabel = (key: string): string =>
    formatMetricLabel(key, (known) => t(`metrics.${known}`));

  const formatAlertValue = (raw: string, metricKey: string, currencyCode: string): string =>
    isMonetaryMetricKey(metricKey) ? f.money(raw, currencyCode) : f.number(raw);

  return (
    <Card data-testid="analytics-alerts-section" className="min-w-0">
      <CardHeader className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <CardTitle>{t('alerts.title')}</CardTitle>
            <Badge
              variant={unacknowledgedCount > 0 ? 'warning' : 'success'}
              data-testid="analytics-alerts-count"
            >
              {unacknowledgedCount > 0
                ? t('alerts.unacknowledgedBadge', { count: f.number(unacknowledgedCount) })
                : t('alerts.allCaughtUpBadge')}
            </Badge>
          </div>
          <CardDescription>{t('alerts.subtitle')}</CardDescription>
        </div>
        <SegmentedControl
          size="sm"
          value={filter}
          onValueChange={(value) => onFilterChange(value as AnalyticsAlertFilter)}
          aria-label={t('alerts.filterLabel')}
        >
          <SegmentedControlItem value="unacknowledged" className="max-md:min-h-11">
            {t('alerts.filterUnacknowledged')}
          </SegmentedControlItem>
          <SegmentedControlItem value="all" className="max-md:min-h-11">
            {t('alerts.filterAll')}
          </SegmentedControlItem>
        </SegmentedControl>
      </CardHeader>

      <CardContent className="space-y-3">
        {(showReadOnlyHint ?? !canAcknowledge) && items.length > 0 && (
          <Alert>
            <p className="text-xs text-muted-foreground">{t('alerts.readOnlyHint')}</p>
          </Alert>
        )}

        {acknowledgeError && (
          <ErrorText>
            {t('alerts.ackErrorPrefix')} {acknowledgeError}
          </ErrorText>
        )}

        {isPending ? (
          <div className="space-y-2" role="status" aria-busy="true" aria-label={t('loading')}>
            <span className="sr-only">{t('loading')}</span>
            <Skeleton className="h-20 rounded-xl" />
          </div>
        ) : error ? (
          <div className="space-y-3">
            <ErrorText>{error}</ErrorText>
            {onRetry && (
              <Button type="button" variant="outline" className="max-md:min-h-11" onClick={onRetry}>
                {t('retry')}
              </Button>
            )}
          </div>
        ) : items.length === 0 ? (
          filter === 'unacknowledged' && unacknowledgedCount === 0 ? (
            <p className="text-sm text-muted-foreground" data-testid="analytics-alerts-empty">
              {t('alerts.emptyCaughtUp')}
            </p>
          ) : (
            <Empty
              compact
              title={t('alerts.emptyTitle')}
              hint={t('alerts.emptyHint')}
            />
          )
        ) : (
          <ul className="space-y-3" data-testid="analytics-alerts-list">
            {items.map((alert) => {
              const isAcknowledged = alert.acknowledgedAt !== null;
              const isAcknowledging = acknowledgingIds?.has(alert.id) ?? false;
              const delta = alertToPeriodDelta(alert);
              return (
                <li
                  key={alert.id}
                  data-testid={`analytics-alert-card-${alert.id}`}
                  data-severity={alert.severity}
                  data-acknowledged={isAcknowledged ? 'true' : 'false'}
                  className={
                    isAcknowledged
                      ? 'flex flex-col gap-3 rounded-xl border border-border bg-muted/30 p-3 sm:flex-row sm:items-start sm:justify-between'
                      : alert.severity === 'critical'
                        ? 'flex flex-col gap-3 rounded-xl border border-destructive/40 bg-card p-3 sm:flex-row sm:items-start sm:justify-between'
                        : alert.severity === 'warning'
                          ? 'flex flex-col gap-3 rounded-xl border border-warning/40 bg-card p-3 sm:flex-row sm:items-start sm:justify-between'
                          : 'flex flex-col gap-3 rounded-xl border border-border bg-card p-3 sm:flex-row sm:items-start sm:justify-between'
                  }
                >
                  <div className="min-w-0 flex-1 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge variant={severityBadgeVariant(alert.severity)}>
                        {t(`alerts.severities.${alert.severity}`)}
                      </Badge>
                      <span className="font-medium text-foreground">
                        {metricLabel(alert.metricKey)}
                      </span>
                      <span className="text-xs text-muted-foreground tabular-nums">
                        {f.date(alert.metricDate)}
                      </span>
                      <AnalyticsDeltaBadge delta={delta} metricKey={alert.metricKey} />
                      {isAcknowledged && (
                        <Badge variant="outline">{t('alerts.acknowledgedBadge')}</Badge>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground tabular-nums">
                      <span>
                        {t('alerts.baselineLabel', {
                          value: formatAlertValue(alert.baselineValue, alert.metricKey, alert.currencyCode),
                        })}
                      </span>
                      <span>
                        {t('alerts.actualLabel', {
                          value: formatAlertValue(alert.actualValue, alert.metricKey, alert.currencyCode),
                        })}
                      </span>
                    </div>

                    {alert.aiSummary && (
                      <div className="rounded-lg bg-muted/40 px-2.5 py-1.5 text-xs text-foreground break-words">
                        <span className="mr-1.5 font-medium text-muted-foreground">
                          {t('alerts.aiSummaryLabel')}:
                        </span>
                        <span>{alert.aiSummary}</span>
                      </div>
                    )}

                    {isAcknowledged && alert.acknowledgedAt && (
                      <p className="text-xs text-muted-foreground tabular-nums">
                        {t('alerts.acknowledgedAt', { at: f.dateTime(alert.acknowledgedAt) })}
                      </p>
                    )}
                  </div>

                  {canAcknowledge && !isAcknowledged && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={isAcknowledging}
                      aria-label={t('alerts.acknowledgeAriaLabel', {
                        metric: metricLabel(alert.metricKey),
                        date: f.date(alert.metricDate),
                      })}
                      className="w-full shrink-0 max-md:min-h-11 sm:w-auto"
                      data-testid={`analytics-alert-ack-${alert.id}`}
                      onClick={() => onAcknowledge(alert.id)}
                    >
                      {isAcknowledging ? t('alerts.acknowledging') : t('alerts.acknowledge')}
                    </Button>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
