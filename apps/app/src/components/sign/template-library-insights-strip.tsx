// SPDX-License-Identifier: AGPL-3.0-only
// Compact, collapsible Template Library Usage Insights & Stale-Template Advisor Strip
// for /sign/templates (Wave 51C, Slice 176, #12916).
// 100% deterministic / AI-off, responsive across Desktop 1440px and Mobile 375px.
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { cn } from '@ludy/ui/lib/utils';
import {
  TEMPLATE_INSIGHTS_FILTERS,
  type TemplateInsightsFilter,
  type TemplateLibraryInsightsResult,
} from '../../features/sign/template-library-insights.ts';

export interface TemplateLibraryInsightsStripProps {
  readonly insights: TemplateLibraryInsightsResult;
  readonly activeFilter: TemplateInsightsFilter;
  readonly onFilterChange: (next: TemplateInsightsFilter) => void;
  readonly onSelectTemplate?: ((templateId: string) => void) | undefined;
  readonly defaultExpanded?: boolean | undefined;
}

const FILTER_LABEL_KEYS: Readonly<
  Record<TemplateInsightsFilter, 'pillAll' | 'pillMostUsed' | 'pillNeedsAttention' | 'pillStale'>
> = {
  all: 'pillAll',
  most_used: 'pillMostUsed',
  needs_attention: 'pillNeedsAttention',
  stale: 'pillStale',
};

export function TemplateLibraryInsightsStrip({
  insights,
  activeFilter,
  onFilterChange,
  onSelectTemplate,
  defaultExpanded = true,
}: TemplateLibraryInsightsStripProps) {
  const t = useTranslations('sign.templateInsights');
  const [expanded, setExpanded] = useState(defaultExpanded);

  if (insights.totalTemplates === 0) {
    return null;
  }

  const advisorHint =
    insights.needsAttentionCount > 0 && insights.staleCount > 0
      ? t('advisorSummary', {
          attention: String(insights.needsAttentionCount),
          stale: String(insights.staleCount),
        })
      : insights.needsAttentionCount > 0
        ? t('advisorAttentionOnly', { attention: String(insights.needsAttentionCount) })
        : insights.staleCount > 0
          ? t('advisorStaleOnly', { stale: String(insights.staleCount) })
          : t('advisorTidy');

  return (
    <section
      aria-label={t('sectionAria')}
      data-testid="sign-tpl-insights-strip"
      className="min-w-0 space-y-2.5 rounded-xl border border-border bg-card px-3.5 py-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h2 className="text-sm font-semibold text-foreground [overflow-wrap:anywhere]">
            {t('heading')}
          </h2>
          <Badge variant="outline" className="shrink-0 tabular-nums" data-testid="sign-tpl-insights-total-badge">
            {t('totalBadge', { count: String(insights.totalTemplates) })}
          </Badge>
          {!expanded && insights.needsAttentionCount > 0 ? (
            <Badge variant="warning" className="shrink-0 tabular-nums">
              {t('pillNeedsAttention')}: {insights.needsAttentionCount}
            </Badge>
          ) : null}
          {!expanded && insights.staleCount > 0 ? (
            <Badge variant="secondary" className="shrink-0 tabular-nums">
              {t('pillStale')}: {insights.staleCount}
            </Badge>
          ) : null}
        </div>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-expanded={expanded}
          onClick={() => setExpanded((prev) => !prev)}
          data-testid="sign-tpl-insights-toggle"
          className="min-h-11 shrink-0 text-xs"
        >
          {expanded ? t('collapseButton') : t('expandButton')}
        </Button>
      </div>

      {expanded ? (
        <div data-testid="sign-tpl-insights-body" className="space-y-2.5 border-t border-border pt-2.5">
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            <div
              data-testid="sign-tpl-insights-metric-total"
              className="min-w-0 rounded-lg border border-border bg-muted/30 px-3 py-2"
            >
              <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                {t('metricTotal')}
              </p>
              <p className="mt-0.5 text-base font-semibold tabular-nums text-foreground">
                {insights.totalTemplates}
              </p>
            </div>

            <div
              data-testid="sign-tpl-insights-metric-most-used"
              className="min-w-0 rounded-lg border border-border bg-muted/30 px-3 py-2"
            >
              <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                {t('metricMostUsed')}
              </p>
              <div className="mt-0.5 flex flex-wrap items-baseline gap-1.5">
                <span className="text-base font-semibold tabular-nums text-foreground">
                  {insights.usedTemplateCount}
                </span>
                {insights.totalDirectLinkUses > 0 ? (
                  <span className="text-xs tabular-nums text-muted-foreground [overflow-wrap:anywhere]">
                    {t('totalUsesHint', { count: String(insights.totalDirectLinkUses) })}
                  </span>
                ) : null}
              </div>
            </div>

            <div
              data-testid="sign-tpl-insights-metric-needs-attention"
              className={cn(
                'min-w-0 rounded-lg border px-3 py-2',
                insights.needsAttentionCount > 0
                  ? 'border-warning/50 bg-warning/10'
                  : 'border-border bg-muted/30',
              )}
            >
              <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                {t('metricNeedsAttention')}
              </p>
              <p className="mt-0.5 text-base font-semibold tabular-nums text-foreground">
                {insights.needsAttentionCount}
              </p>
            </div>

            <div
              data-testid="sign-tpl-insights-metric-stale"
              className={cn(
                'min-w-0 rounded-lg border px-3 py-2',
                insights.staleCount > 0
                  ? 'border-warning/50 bg-warning/10'
                  : 'border-border bg-muted/30',
              )}
            >
              <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                {t('metricStale')}
              </p>
              <p className="mt-0.5 text-base font-semibold tabular-nums text-foreground">
                {insights.staleCount}
              </p>
            </div>
          </div>

          <div
            role="group"
            aria-label={t('filterGroupAria')}
            className="flex flex-wrap items-center gap-1.5"
          >
            {TEMPLATE_INSIGHTS_FILTERS.map((filterKey) => {
              const isActive = activeFilter === filterKey;
              const count = insights.filterCounts[filterKey];
              const warnPill =
                !isActive &&
                count > 0 &&
                (filterKey === 'needs_attention' || filterKey === 'stale');
              return (
                <button
                  key={filterKey}
                  type="button"
                  aria-pressed={isActive}
                  onClick={() => onFilterChange(filterKey)}
                  data-testid={`sign-tpl-insights-pill-${filterKey}`}
                  className={cn(
                    'inline-flex min-h-11 max-w-full items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors [overflow-wrap:anywhere] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1',
                    isActive
                      ? 'border-primary/60 bg-primary/10 text-primary'
                      : warnPill
                        ? 'border-warning/50 bg-warning/10 text-foreground hover:bg-warning/15'
                        : 'border-border bg-background text-foreground hover:bg-muted/50',
                  )}
                >
                  <span className="[overflow-wrap:anywhere]">{t(FILTER_LABEL_KEYS[filterKey])}</span>
                  <Badge
                    variant={isActive ? 'default' : warnPill ? 'warning' : 'secondary'}
                    className="shrink-0 tabular-nums"
                  >
                    {count}
                  </Badge>
                </button>
              );
            })}
          </div>

          {insights.topUsedTemplates.length > 0 ? (
            <div className="space-y-1.5" data-testid="sign-tpl-insights-top-used">
              <p className="text-xs font-medium text-muted-foreground [overflow-wrap:anywhere]">
                {t('topUsedHeading')}
              </p>
              <div className="flex flex-wrap gap-1.5">
                {insights.topUsedTemplates.map((item) =>
                  onSelectTemplate ? (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => onSelectTemplate(item.id)}
                      data-testid={`sign-tpl-insights-top-item-${item.id}`}
                      className="inline-flex min-h-11 max-w-full items-center gap-1.5 rounded-md border border-border bg-muted/20 px-2.5 py-1.5 text-left text-xs font-medium text-foreground transition-colors [overflow-wrap:anywhere] hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1"
                    >
                      <span className="min-w-0 [overflow-wrap:anywhere]">{item.title}</span>
                      <Badge variant="outline" className="shrink-0 tabular-nums">
                        {t('usesCount', { count: String(item.usesCount) })}
                      </Badge>
                    </button>
                  ) : (
                    <span
                      key={item.id}
                      data-testid={`sign-tpl-insights-top-item-${item.id}`}
                      className="inline-flex min-h-11 max-w-full items-center gap-1.5 rounded-md border border-border bg-muted/20 px-2.5 py-1.5 text-left text-xs font-medium text-foreground [overflow-wrap:anywhere]"
                    >
                      <span className="min-w-0 [overflow-wrap:anywhere]">{item.title}</span>
                      <Badge variant="outline" className="shrink-0 tabular-nums">
                        {t('usesCount', { count: String(item.usesCount) })}
                      </Badge>
                    </span>
                  ),
                )}
              </div>
            </div>
          ) : null}

          <p
            data-testid="sign-tpl-insights-advisor-hint"
            className="text-xs text-muted-foreground [overflow-wrap:anywhere]"
          >
            {advisorHint}
          </p>
        </div>
      ) : null}
    </section>
  );
}
