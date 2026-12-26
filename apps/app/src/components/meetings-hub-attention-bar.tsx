// SPDX-License-Identifier: AGPL-3.0-only
import { Link } from '@tanstack/react-router';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { useFormat } from '../i18n/provider.tsx';
import type { MeetingsHubAttentionSummary } from '../lib/meetings-hub-attention.ts';

export interface MeetingsHubAttentionBarProps {
  slug: string;
  summary: MeetingsHubAttentionSummary;
  /** Optional server-wide open-actions total (e.g. openActionsTotalQuery.data?.totalOpen) so the strip matches the Actions tab badge in orgs with > 200 meetings. */
  serverTotalOpenActions?: number | undefined;
  openActionsFilterActive: boolean;
  onToggleOpenActionsFilter: () => void;
  dismissed: boolean;
  onDismiss: () => void;
}

/**
 * Calm, collapsible 1-line Post-Meeting Attention Strip derived purely from already-loaded meetings.
 * Reuses existing meetings.* i18n keys and issues zero network requests.
 */
export function MeetingsHubAttentionBar({
  slug,
  summary,
  serverTotalOpenActions,
  openActionsFilterActive,
  onToggleOpenActionsFilter,
  dismissed,
  onDismiss,
}: MeetingsHubAttentionBarProps) {
  const t = useTranslations('meetings');
  const f = useFormat();

  if (!summary.hasAttention || dismissed) {
    return null;
  }

  const displayTotalOpenActions =
    typeof serverTotalOpenActions === 'number' &&
    Number.isFinite(serverTotalOpenActions) &&
    serverTotalOpenActions > 0
      ? Math.floor(serverTotalOpenActions)
      : summary.totalOpenActions;
  // Hide the loaded-list meeting count when the server-wide open-action total exceeds the 200-row loaded sum
  // so the strip never pairs a server-wide action count with a partial meeting count.
  const showLoadedMeetingsCount = displayTotalOpenActions <= summary.totalOpenActions;

  return (
    <section
      role="region"
      aria-label={t('openActions.title')}
      data-testid="meetings-hub-attention-bar"
      className="meetings-attention-bar flex flex-wrap items-center gap-x-2.5 gap-y-2 px-3 py-2 text-xs"
    >
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="warning" className="shrink-0 tabular-nums" data-testid="meetings-attention-open-count">
          {t('openActions.totalOpen', { count: displayTotalOpenActions })}
        </Badge>
        {showLoadedMeetingsCount && (
          <span className="shrink-0 text-muted-foreground tabular-nums" data-testid="meetings-attention-meetings-count">
            {t('digest.summaryMeetings', { count: summary.meetingsWithOpenActionsCount })}
          </span>
        )}
      </div>

      <Button
        type="button"
        size="sm"
        variant={openActionsFilterActive ? 'secondary' : 'outline'}
        aria-pressed={openActionsFilterActive}
        onClick={onToggleOpenActionsFilter}
        data-testid="meetings-attention-filter-open"
        className="meetings-attention-pill h-7 shrink-0 rounded-full px-2.5 text-xs max-md:min-h-[44px] pointer-coarse:min-h-[44px]"
      >
        {t('filters.presetOpenActions')}
      </Button>

      {summary.topMeetings.length > 0 && (
        <div className="flex min-w-0 flex-wrap items-center gap-1.5" data-testid="meetings-attention-links">
          {summary.topMeetings.map((item) => {
            const displayTitle = item.title !== '' ? item.title : t('agenda.untitled');
            return (
              <Link
                key={item.id}
                to="/$slug/meetings/$id"
                params={{ slug, id: item.id }}
                data-testid="meetings-attention-jump-link"
                className="meetings-attention-link inline-flex max-w-[14rem] items-center gap-1.5 rounded-full border border-border/80 bg-background/80 px-2.5 py-1 text-xs font-medium text-foreground max-md:min-h-[44px] max-md:min-w-[44px] pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
              >
                <span className="truncate">{displayTitle}</span>
                <span className="shrink-0 tabular-nums text-muted-foreground" aria-hidden="true">
                  {f.number(item.openActionCount)}
                </span>
                <span className="sr-only">
                  {` (${t('table.openActionsCount', { count: item.openActionCount })})`}
                </span>
              </Link>
            );
          })}
        </div>
      )}

      <Button
        type="button"
        size="sm"
        variant="ghost"
        onClick={onDismiss}
        data-testid="meetings-attention-dismiss"
        className="ml-auto h-7 shrink-0 px-2 text-xs text-muted-foreground hover:text-foreground max-md:min-h-[44px] max-md:min-w-[44px] pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px]"
      >
        {t('openFocus.workbench.dismiss')}
      </Button>
    </section>
  );
}
