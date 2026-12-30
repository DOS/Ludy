// SPDX-License-Identifier: AGPL-3.0-only
// Right-side Outputs / Files tab for /$slug/vy (#13588, Refs #13271; docs/plan/vy-workspace-v2.md Slice 4).
// Aggregates caller-owned Vy attachments and RLS-visible proposal drafts/outputs scoped by active channel.
// Works cleanly with AI off for non-AI documents and attachments; people still approve every proposal.
import { useId, type KeyboardEvent } from 'react';
import { Link } from '@tanstack/react-router';
import { useTranslations } from 'use-intl';
import {
  VY_OUTPUT_FILTERS,
  type CoworkerKey,
  type VyOutputFilter,
  type VyOutputItem,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { DocumentIcon } from '@ludy/ui/components/document-icon';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../../i18n/provider.tsx';
import { errorMessage } from '../../lib/api.ts';
import { todayPath } from '../../lib/today.ts';
import { PHONE_TARGET } from '../../lib/touch-target.ts';
import { safeTodayHref } from '../../lib/vy-today.ts';
import { ErrorText } from '../ui.tsx';

export interface VyOutputsTabProps {
  slug: string;
  activeChannelId: string | null;
  activeChannelName?: string | null | undefined;
  onClearChannel?: (() => void) | undefined;
  aiOn: boolean;
  items: readonly VyOutputItem[];
  counts: {
    all: number;
    attachment: number;
    proposal_draft: number;
  };
  kindFilter: VyOutputFilter;
  onKindFilterChange: (kind: VyOutputFilter) => void;
  isPending: boolean;
  isError?: boolean | undefined;
  error?: unknown;
  onRetry?: (() => void) | undefined;
  coworkerNames?: Partial<Record<CoworkerKey, string>> | undefined;
  onOpenProposal?: ((proposalId: string) => void) | undefined;
  onOpenThread?: ((threadId: string) => void) | undefined;
}

function formatByteSize(bytes: number | null): string | null {
  if (bytes === null || !Number.isFinite(bytes) || bytes < 0) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function proposalStatusVariant(status: string): 'proposal' | 'success' | 'destructive' | 'secondary' {
  if (status === 'pending') return 'proposal';
  if (status === 'approved' || status === 'executed') return 'success';
  if (status === 'rejected' || status === 'failed') return 'destructive';
  return 'secondary';
}

function extractionStatusVariant(status: string | null): 'success' | 'warning' | 'destructive' | 'secondary' {
  if (status === 'ready') return 'success';
  if (status === 'pending' || status === 'processing') return 'warning';
  if (status === 'failed') return 'destructive';
  return 'secondary';
}

export function VyOutputsTab({
  slug,
  activeChannelId,
  activeChannelName,
  onClearChannel,
  aiOn,
  items,
  counts,
  kindFilter,
  onKindFilterChange,
  isPending,
  isError = false,
  error,
  onRetry,
  coworkerNames,
  onOpenProposal,
  onOpenThread,
}: VyOutputsTabProps) {
  const t = useTranslations('vyWorkspace.outputs');
  const tc = useTranslations('common');
  const f = useFormat();
  const idBase = useId();

  const handleFilterKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let nextIndex = index;
    if (event.key === 'ArrowRight') {
      nextIndex = (index + 1) % VY_OUTPUT_FILTERS.length;
    } else if (event.key === 'ArrowLeft') {
      nextIndex = (index - 1 + VY_OUTPUT_FILTERS.length) % VY_OUTPUT_FILTERS.length;
    } else if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = VY_OUTPUT_FILTERS.length - 1;
    } else {
      return;
    }
    event.preventDefault();
    const nextFilter = VY_OUTPUT_FILTERS[nextIndex];
    if (!nextFilter) return;
    onKindFilterChange(nextFilter);
    const parent = event.currentTarget.parentElement;
    const buttons = parent?.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    buttons?.[nextIndex]?.focus();
  };

  const resolveStatusLabel = (item: VyOutputItem): string => {
    if (item.kind === 'attachment') {
      const key = item.extractionStatus;
      if (key === 'ready' || key === 'pending' || key === 'processing' || key === 'failed') {
        return t(`extractionStatus.${key}`);
      }
      return t('kinds.attachment');
    }
    const status = item.status;
    if (
      status === 'pending' ||
      status === 'approved' ||
      status === 'executed' ||
      status === 'rejected' ||
      status === 'expired' ||
      status === 'failed'
    ) {
      return t(`proposalStatus.${status}`);
    }
    return t('kinds.proposal_draft');
  };

  const countForFilter = (filter: VyOutputFilter): number => {
    if (filter === 'attachment') return counts.attachment;
    if (filter === 'proposal_draft') return counts.proposal_draft;
    return counts.all;
  };

  return (
    <div data-testid="vy-outputs-tab" className="flex min-h-0 flex-1 flex-col">
      {activeChannelId && activeChannelName ? (
        <div
          data-testid="vy-outputs-channel-banner"
          className="flex items-center justify-between gap-2 border-b border-border/70 bg-muted/30 px-3 py-1.5 text-xs"
        >
          <span className="min-w-0 truncate font-medium text-foreground">
            <span aria-hidden="true" className="mr-1 text-muted-foreground">#</span>
            {activeChannelName}
          </span>
          {onClearChannel ? (
            <button
              type="button"
              onClick={onClearChannel}
              data-testid="vy-outputs-clear-channel"
              className={cn(
                'shrink-0 rounded-md px-2 py-0.5 text-xs font-medium text-primary transition-colors motion-reduce:transition-none hover:bg-primary/10 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
                PHONE_TARGET,
              )}
            >
              {t('viewAll')}
            </button>
          ) : null}
        </div>
      ) : null}

      <div className="border-b border-border px-3 py-2">
        <div
          role="tablist"
          aria-label={t('filterLabel')}
          data-testid="vy-outputs-filter-tabs"
          className="flex flex-wrap items-center gap-1 rounded-lg bg-muted/60 p-1"
        >
          {VY_OUTPUT_FILTERS.map((filter, index) => {
            const selected = kindFilter === filter;
            const filterCount = countForFilter(filter);
            return (
              <button
                key={filter}
                type="button"
                role="tab"
                id={`${idBase}-output-tab-${filter}`}
                aria-selected={selected}
                aria-controls={`${idBase}-output-panel`}
                tabIndex={selected ? 0 : -1}
                data-testid={`vy-outputs-filter-${filter}`}
                onClick={() => onKindFilterChange(filter)}
                onKeyDown={(event) => handleFilterKeyDown(event, index)}
                className={cn(
                  'inline-flex flex-auto items-center justify-center gap-1 whitespace-nowrap rounded-md px-2 py-1 text-xs font-medium transition-colors motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none max-md:min-w-11',
                  PHONE_TARGET,
                  selected
                    ? 'bg-background text-foreground shadow-xs'
                    : 'text-muted-foreground hover:text-foreground',
                )}
              >
                <span>{t(`filters.${filter}`)}</span>
                {filterCount > 0 ? (
                  <span className="font-mono text-xs text-muted-foreground tabular-nums">
                    {filterCount}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
      </div>

      <div
        id={`${idBase}-output-panel`}
        role="tabpanel"
        aria-labelledby={`${idBase}-output-tab-${kindFilter}`}
        className="app-shell-scroll relative flex-1 overflow-y-auto"
      >
        {isPending ? (
          <div aria-busy="true" data-testid="vy-outputs-skeleton" className="divide-y divide-border/60">
            <span className="sr-only">{tc('loading')}</span>
            {[0, 1, 2].map((i) => (
              <div key={i} className="space-y-2 px-4 py-3">
                <Skeleton className="h-4 w-4/5" />
                <Skeleton className="h-3 w-1/2" />
              </div>
            ))}
          </div>
        ) : isError ? (
          <div data-testid="vy-outputs-error" className="space-y-2 p-4">
            <ErrorText>{errorMessage(error)}</ErrorText>
            {onRetry ? (
              <Button type="button" size="sm" variant="outline" onClick={onRetry} className={cn(PHONE_TARGET)}>
                {t('retry')}
              </Button>
            ) : null}
          </div>
        ) : items.length === 0 ? (
          <div data-testid="vy-outputs-empty" className="space-y-1.5 p-6 text-center text-xs text-muted-foreground">
            <p className="font-medium text-foreground">
              {activeChannelId ? t('emptyChannel') : t('empty')}
            </p>
            {!aiOn ? <p data-testid="vy-outputs-ai-off-note">{t('aiOffNote')}</p> : null}
          </div>
        ) : (
          <ul className="divide-y divide-border/60" data-testid="vy-outputs-list">
            {items.map((item) => {
              const safeHref = item.deepLink ? safeTodayHref(item.deepLink) : null;
              const fullHref = safeHref ? todayPath(slug, safeHref) : null;
              const sizeLabel = item.kind === 'attachment' ? formatByteSize(item.sizeBytes) : null;
              const coworkerLabel =
                (item.coworkerKey ? coworkerNames?.[item.coworkerKey] : undefined) ?? item.coworkerName;
              const statusLabel = resolveStatusLabel(item);
              const canOpenDrawer = item.kind === 'proposal_draft' && Boolean(item.proposalId) && Boolean(onOpenProposal);
              const canOpenThread = Boolean(item.threadId) && Boolean(onOpenThread);

              return (
                <li
                  key={item.id}
                  data-testid={`vy-output-item-${item.kind}`}
                  data-output-id={item.id}
                  className="px-4 py-3 transition-colors motion-reduce:transition-none hover:bg-muted/40"
                >
                  <div className="flex items-start gap-2.5">
                    <span className="mt-0.5 shrink-0 text-muted-foreground" aria-hidden="true">
                      {item.kind === 'attachment' ? (
                        <ProjectIcon name="paperclip" className="size-4" />
                      ) : (
                        <DocumentIcon className="size-4" />
                      )}
                    </span>

                    <div className="min-w-0 flex-1 space-y-1">
                      <p className="line-clamp-2 break-words text-sm font-medium text-foreground">
                        {item.title}
                      </p>

                      <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                        <Badge
                          variant={
                            item.kind === 'attachment'
                              ? extractionStatusVariant(item.extractionStatus)
                              : proposalStatusVariant(item.status)
                          }
                          className="px-1.5 text-xs"
                        >
                          {statusLabel}
                        </Badge>
                        {item.kind === 'attachment' && sizeLabel ? (
                          <span className="font-mono tabular-nums">{sizeLabel}</span>
                        ) : null}
                        {coworkerLabel ? (
                          <span data-testid="vy-output-coworker">{coworkerLabel}</span>
                        ) : null}
                        <span className="tabular-nums">{f.dateTime(item.updatedAt)}</span>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5 pt-1">
                        {canOpenDrawer ? (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            onClick={() => onOpenProposal?.(item.proposalId!)}
                            data-testid={`vy-output-inspect-${item.proposalId}`}
                            data-vy-rail-item-id={item.id}
                            className={cn('h-7 px-2 text-xs', PHONE_TARGET)}
                          >
                            {item.status === 'pending' ? t('reviewProposal') : t('inspectProposal')}
                          </Button>
                        ) : null}

                        {fullHref ? (
                          <Link
                            to={fullHref as never}
                            data-testid={`vy-output-link-${item.id}`}
                            className={cn(
                              'inline-flex h-7 items-center gap-1 rounded-md border border-border bg-background px-2 text-xs font-medium text-foreground transition-colors motion-reduce:transition-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
                              PHONE_TARGET,
                            )}
                          >
                            <span>{t('openDetail')}</span>
                            <NavIcon name="chevronRight" className="size-3 text-muted-foreground" />
                          </Link>
                        ) : null}

                        {canOpenThread ? (
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            onClick={() => onOpenThread?.(item.threadId!)}
                            data-testid={`vy-output-open-thread-${item.id}`}
                            className={cn('h-7 px-2 text-xs', PHONE_TARGET)}
                          >
                            {t('openThread')}
                          </Button>
                        ) : null}
                      </div>
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}
