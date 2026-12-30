// SPDX-License-Identifier: AGPL-3.0-only
// Ly AI Quality & Efficiency Metrics Strip (Wave 68c, Issue #8067).
// Compact 4-KPI strip showing straight-through approval rate, zero-AI hit rate,
// median triage speed with conservative time-saved estimate, and learned org rules.
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import type { AiEfficiencyWindowDaysContract } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { LoadError } from './ui.tsx';
import { orpc } from '../lib/api.ts';

const WINDOW_OPTIONS: readonly AiEfficiencyWindowDaysContract[] = [30, 60, 90];

export interface AiEfficiencyStripProps {
  legalEntityId?: string | undefined;
}

function formatRatePct(value: number | null, fallback: string): string {
  if (value === null) return fallback;
  return `${value.toFixed(1)}%`;
}

export function AiEfficiencyStrip({ legalEntityId }: AiEfficiencyStripProps) {
  const t = useTranslations('financeIntake.efficiency');
  const [windowDays, setWindowDays] = useState<AiEfficiencyWindowDaysContract>(30);

  const summaryQuery = useQuery(
    orpc.financeIntake.efficiencySummary.queryOptions({
      input: { legalEntityId, windowDays },
    }),
  );

  const formatDuration = (seconds: number | null): string => {
    if (seconds === null) return t('notAvailable');
    if (seconds < 60) return t('secondsValue', { seconds: String(seconds) });
    if (seconds < 3600) {
      const minutes = Math.floor(seconds / 60);
      const remSeconds = seconds % 60;
      if (remSeconds === 0) return t('minutesValue', { minutes: String(minutes) });
      return t('minutesSecondsValue', { minutes: String(minutes), seconds: String(remSeconds) });
    }
    const hours = Math.floor(seconds / 3600);
    const remMinutes = Math.floor((seconds % 3600) / 60);
    return t('hoursMinutesValue', { hours: String(hours), minutes: String(remMinutes) });
  };

  const data = summaryQuery.data;

  return (
    <Card data-testid="ai-efficiency-strip">
      <CardHeader className="flex flex-col gap-3 pb-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <CardTitle className="text-base">{t('title')}</CardTitle>
            {data && data.totalItems > 0 ? (
              <Badge variant="secondary">
                {t('itemsInWindow', { count: String(data.totalItems), days: String(data.windowDays) })}
              </Badge>
            ) : null}
          </div>
          <p className="text-xs text-subtle-foreground">{t('subtitle')}</p>
        </div>

        <div
          role="group"
          aria-label={t('windowSelectorAria')}
          className="flex flex-wrap items-center gap-1.5 sm:shrink-0 sm:flex-nowrap"
        >
          {WINDOW_OPTIONS.map((days) => (
            <Button
              key={days}
              type="button"
              size="sm"
              variant={windowDays === days ? 'default' : 'outline'}
              aria-pressed={windowDays === days}
              data-testid={`ai-efficiency-window-${days}`}
              className="min-h-11 min-w-11 shrink-0 whitespace-nowrap px-3"
              onClick={() => setWindowDays(days)}
            >
              {t('windowOption', { days: String(days) })}
            </Button>
          ))}
        </div>
      </CardHeader>

      <CardContent>
        {summaryQuery.isError ? (
          <LoadError error={summaryQuery.error} refetch={() => void summaryQuery.refetch()} />
        ) : summaryQuery.isLoading ? (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Skeleton className="h-24 w-full rounded-lg" />
            <Skeleton className="h-24 w-full rounded-lg" />
            <Skeleton className="h-24 w-full rounded-lg" />
            <Skeleton className="h-24 w-full rounded-lg" />
          </div>
        ) : !data || data.totalItems === 0 ? (
          <div
            data-testid="ai-efficiency-empty"
            className="flex flex-col gap-1 rounded-lg border border-dashed border-border bg-muted/30 px-4 py-4 sm:flex-row sm:items-center sm:justify-between"
          >
            <div className="space-y-0.5">
              <p className="text-sm font-medium text-foreground">
                {t('emptyTitle', { days: String(windowDays) })}
              </p>
              <p className="text-xs text-subtle-foreground">{t('emptyHint')}</p>
            </div>
            {data && data.learnedRulesCount > 0 ? (
              <Badge variant="outline">
                {t('emptyRulesBadge', { count: String(data.learnedRulesCount) })}
              </Badge>
            ) : null}
          </div>
        ) : (
          <div className="space-y-2">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <div className="rounded-lg border border-border bg-muted/30 p-3.5">
                <p className="text-xs font-medium text-subtle-foreground">{t('straightThroughLabel')}</p>
                <p
                  data-testid="ai-efficiency-straight-through"
                  className="mt-1 text-2xl font-semibold tabular-nums text-foreground"
                >
                  {formatRatePct(data.straightThroughRatePct, t('notAvailable'))}
                </p>
                <p className="mt-1 text-xs text-subtle-foreground">
                  {t('straightThroughSub', {
                    straight: String(data.straightThroughCount),
                    approved: String(data.approvedCount),
                  })}
                </p>
              </div>

              <div className="rounded-lg border border-border bg-muted/30 p-3.5">
                <p className="text-xs font-medium text-subtle-foreground">{t('zeroAiLabel')}</p>
                <p
                  data-testid="ai-efficiency-zero-ai"
                  className="mt-1 text-2xl font-semibold tabular-nums text-foreground"
                >
                  {formatRatePct(data.zeroAiHitRatePct, t('notAvailable'))}
                </p>
                <p className="mt-1 text-xs text-subtle-foreground">
                  {t('zeroAiSub', {
                    zeroAi: String(data.zeroAiCount),
                    ai: String(data.tier2AiCount),
                  })}
                </p>
              </div>

              <div className="rounded-lg border border-border bg-muted/30 p-3.5">
                <p className="text-xs font-medium text-subtle-foreground">{t('triageSpeedLabel')}</p>
                <p
                  data-testid="ai-efficiency-triage-speed"
                  className="mt-1 text-2xl font-semibold tabular-nums text-foreground"
                >
                  {formatDuration(data.medianTriageSeconds)}
                </p>
                <p className="mt-1 text-xs text-subtle-foreground">
                  {t('estimatedSavedSub', { minutes: String(data.estimatedMinutesSaved) })}
                </p>
              </div>

              <div className="rounded-lg border border-border bg-muted/30 p-3.5">
                <p className="text-xs font-medium text-subtle-foreground">{t('learnedRulesLabel')}</p>
                <p
                  data-testid="ai-efficiency-learned-rules"
                  className="mt-1 text-2xl font-semibold tabular-nums text-foreground"
                >
                  {data.learnedRulesCount}
                </p>
                <p className="mt-1 text-xs text-subtle-foreground">{t('learnedRulesSub')}</p>
              </div>
            </div>

            {data.truncated ? (
              <p className="text-xs text-subtle-foreground">{t('truncatedNotice')}</p>
            ) : null}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
