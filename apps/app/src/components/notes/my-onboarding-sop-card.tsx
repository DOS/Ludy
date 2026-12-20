// SPDX-License-Identifier: AGPL-3.0-only
// Member Onboarding SOP Checklist card for Work (my-work) and Global Home Today (Wave 34D Slice 2, Refs #10692).
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import type { SopOnboardingItemProgress, SopOnboardingMyPendingPack } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../../i18n/provider.tsx';
import { clientForOrg, errorMessage, orpc } from '../../lib/api.ts';
import { createOrgScopedKeepPreviousData, getCacheEpoch } from '../../lib/cache-epoch.ts';
import { isSameOrgContext } from '../../lib/notes-cache-guard.ts';
import { toast } from '../../lib/toast.ts';
import { PHONE_TARGET } from '../../lib/touch-target.ts';
import { notesInstalled, refreshNotes } from '../notes-panel.tsx';
import { ErrorText } from '../ui.tsx';

export interface MyOnboardingSopCardProps {
  slug: string;
  role: string | undefined;
  variant?: 'full' | 'compact' | undefined;
  /** Optional explicit override for deterministic unit tests and pre-fetched containers. */
  packsOverride?: readonly SopOnboardingMyPendingPack[] | undefined;
  /** Optional override invoked when acknowledging an SOP item (for tests). */
  onAcknowledgeOverride?: ((vars: { noteId: string; revision: number }) => Promise<void> | void) | undefined;
}

export interface PendingOnboardingSopCounts {
  pendingCount: number;
  outdatedCount: number;
  totalCount: number;
}

/** Counts distinct pending and outdated SOP items across a member's assigned onboarding packs. */
export function countPendingOnboardingSopItems(
  packs: readonly SopOnboardingMyPendingPack[],
): PendingOnboardingSopCounts {
  const seenStatus = new Map<string, 'pending' | 'outdated'>();
  for (const pack of packs) {
    for (const item of pack.items) {
      if (item.status === 'acknowledged') continue;
      const existing = seenStatus.get(item.noteId);
      if (!existing || (existing === 'pending' && item.status === 'outdated')) {
        seenStatus.set(item.noteId, item.status);
      }
    }
  }
  let pendingCount = 0;
  let outdatedCount = 0;
  for (const status of seenStatus.values()) {
    if (status === 'outdated') outdatedCount += 1;
    else pendingCount += 1;
  }
  return {
    pendingCount,
    outdatedCount,
    totalCount: pendingCount + outdatedCount,
  };
}

function progressPercent(done: number, total: number): number {
  if (total <= 0) return 100;
  return Math.max(0, Math.min(100, Math.round((done / total) * 100)));
}

interface AckMutationContext {
  originOrg: string;
  originEpoch: number;
}

function buildPendingQueryOptions() {
  const endpoint = (
    orpc.notes as {
      onboardingPacks?: {
        myPending?: {
          queryOptions: (opts: { input: Record<string, never> }) => {
            queryKey: readonly unknown[];
            queryFn?: (...args: never[]) => unknown;
          };
        };
      };
    }
  )?.onboardingPacks?.myPending;
  if (!endpoint) return null;
  return endpoint.queryOptions({ input: {} });
}

export function MyOnboardingSopCard({
  slug,
  role,
  variant = 'full',
  packsOverride,
  onAcknowledgeOverride,
}: MyOnboardingSopCardProps) {
  const t = useTranslations('notes.onboardingPacks');
  const tHome = useTranslations('overview.blocks.teamwork_my_work');
  const f = useFormat();
  const queryClient = useQueryClient();
  const activeSlugRef = useRef(slug);
  activeSlugRef.current = slug;
  const api = useMemo(() => clientForOrg(slug), [slug]);
  const keepOrgPreviousData = useMemo(
    () => createOrgScopedKeepPreviousData(queryClient, slug),
    [queryClient, slug],
  );

  const [locallyAckedKeys, setLocallyAckedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [ackingKey, setAckingKey] = useState<string | null>(null);

  const canQuery =
    packsOverride === undefined &&
    role !== undefined &&
    role !== 'viewer' &&
    notesInstalled();

  const myPendingOptions = buildPendingQueryOptions();
  const pendingQuery = useQuery({
    ...(myPendingOptions ?? {
      queryKey: ['notes', 'onboardingPacks', 'myPending', slug] as const,
      queryFn: async () => ({ packs: [] as SopOnboardingMyPendingPack[] }),
    }),
    enabled: canQuery && myPendingOptions !== null,
    placeholderData: keepOrgPreviousData,
  });

  const rawPacks: readonly SopOnboardingMyPendingPack[] = useMemo(() => {
    if (packsOverride !== undefined) return packsOverride;
    const data = pendingQuery.data as { packs?: readonly SopOnboardingMyPendingPack[] } | undefined;
    return data?.packs ?? [];
  }, [packsOverride, pendingQuery.data]);

  const effectivePacks = useMemo(() => {
    if (locallyAckedKeys.size === 0) return rawPacks;
    return rawPacks.map((pack) => {
      const items: SopOnboardingItemProgress[] = pack.items.map((item) => {
        const key = `${item.noteId}:${item.currentRevision}`;
        if (!locallyAckedKeys.has(key) || item.status === 'acknowledged') return item;
        return {
          ...item,
          acknowledgedRevision: item.currentRevision,
          status: 'acknowledged' as const,
        };
      });
      const acknowledgedCount = items.filter((i) => i.status === 'acknowledged').length;
      const requiredAcknowledgedCount = items.filter(
        (i) => i.required && i.status === 'acknowledged',
      ).length;
      const outdatedCount = items.filter((i) => i.status === 'outdated').length;
      const pendingCount = items.filter((i) => i.status === 'pending').length;
      const completed = items.every((i) => !i.required || i.status === 'acknowledged');
      return {
        ...pack,
        items,
        acknowledgedCount,
        requiredAcknowledgedCount,
        outdatedCount,
        pendingCount,
        completed,
      };
    });
  }, [rawPacks, locallyAckedKeys]);

  const counts = useMemo(
    () => countPendingOnboardingSopItems(effectivePacks),
    [effectivePacks],
  );

  const packsWithPending = useMemo(
    () =>
      effectivePacks.filter((pack) =>
        pack.items.some((item) => item.status !== 'acknowledged'),
      ),
    [effectivePacks],
  );

  const ackMutation = useMutation({
    mutationFn: async (vars: { noteId: string; revision: number }) => {
      if (onAcknowledgeOverride) {
        await onAcknowledgeOverride(vars);
        return vars;
      }
      await api.notes.sop.acknowledge({
        noteId: vars.noteId,
        revision: vars.revision,
      });
      return vars;
    },
    onMutate: (vars): AckMutationContext => {
      setAckingKey(`${vars.noteId}:${vars.revision}`);
      return {
        originOrg: slug,
        originEpoch: getCacheEpoch(queryClient),
      };
    },
    onSuccess: (vars, _input, ctx) => {
      if (
        !ctx ||
        !isSameOrgContext(ctx.originOrg, activeSlugRef) ||
        getCacheEpoch(queryClient) !== ctx.originEpoch
      ) {
        return;
      }
      const key = `${vars.noteId}:${vars.revision}`;
      setLocallyAckedKeys((prev) => {
        const next = new Set(prev);
        next.add(key);
        return next;
      });
      void queryClient.invalidateQueries({ queryKey: orpc.notes.onboardingPacks.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.notes.sop.key() });
      void refreshNotes();
      toast(t('myCardAckToast'), 'success');
    },
    onSettled: () => {
      setAckingKey(null);
    },
  });

  if (role === 'viewer') return null;
  if (counts.totalCount === 0 || packsWithPending.length === 0) return null;

  const renderAckButton = (item: SopOnboardingItemProgress) => {
    const key = `${item.noteId}:${item.currentRevision}`;
    const isAcking = ackingKey === key;
    return (
      <Button
        type="button"
        size="sm"
        variant={item.status === 'outdated' ? 'default' : 'outline'}
        loading={isAcking}
        disabled={ackingKey !== null}
        onClick={() =>
          ackMutation.mutate({ noteId: item.noteId, revision: item.currentRevision })
        }
        data-testid={`onboarding-sop-ack-${item.noteId}`}
        className={cn('shrink-0', PHONE_TARGET)}
      >
        <ProjectIcon name="check" className="size-3.5" />
        <span>{t('myCardAckButton', { rev: item.currentRevision })}</span>
      </Button>
    );
  };

  if (variant === 'compact') {
    const topItems: Array<{ packTitle: string; item: SopOnboardingItemProgress }> = [];
    const seenNoteIds = new Set<string>();
    for (const pack of packsWithPending) {
      for (const item of pack.items) {
        if (item.status === 'acknowledged' || seenNoteIds.has(item.noteId)) continue;
        seenNoteIds.add(item.noteId);
        topItems.push({ packTitle: pack.title, item });
        if (topItems.length >= 3) break;
      }
      if (topItems.length >= 3) break;
    }

    return (
      <Card
        padding="md"
        className="space-y-3 border-warning/35 bg-card"
        data-testid="my-onboarding-sop-card-compact"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0 space-y-0.5">
            <h3 className="text-sm font-semibold text-foreground">{t('myCardHeading')}</h3>
            <p className="text-xs text-muted-foreground tabular-nums">
              {tHome('onboardingSopPending', { count: counts.totalCount })}
            </p>
          </div>
          <a
            href={`/${encodeURIComponent(slug)}/my-work`}
            className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), PHONE_TARGET)}
            data-testid="onboarding-sop-compact-open-work"
          >
            {tHome('onboardingSopOpenLink')}
          </a>
        </div>

        {ackMutation.error ? <ErrorText>{errorMessage(ackMutation.error)}</ErrorText> : null}

        <ul className="space-y-2">
          {topItems.map(({ packTitle, item }) => (
            <li
              key={item.noteId}
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/20 px-3 py-2"
              data-testid={`onboarding-sop-compact-item-${item.noteId}`}
            >
              <div className="min-w-0 flex-1 space-y-0.5">
                <a
                  href={`/${encodeURIComponent(slug)}/notes?list=shared&note=${encodeURIComponent(item.noteId)}`}
                  className="block truncate text-sm font-medium text-foreground hover:text-link hover:underline focus-visible:rounded-sm focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                >
                  {item.title}
                </a>
                <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                  <span className="truncate">{packTitle}</span>
                  <Badge
                    variant="outline"
                    className={cn(
                      'text-xs',
                      item.status === 'outdated' && 'border-warning/50 text-warning',
                    )}
                  >
                    {item.status === 'outdated'
                      ? t('itemStatusOutdated', { rev: item.currentRevision })
                      : t('itemStatusPending')}
                  </Badge>
                </div>
              </div>
              {renderAckButton(item)}
            </li>
          ))}
        </ul>
      </Card>
    );
  }

  return (
    <section
      aria-label={t('myCardHeading')}
      data-testid="my-onboarding-sop-card"
    >
      <Card padding="md" className="space-y-3 border-warning/35 bg-card">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 space-y-0.5">
            <h2 className="text-sm font-semibold text-foreground">{t('myCardHeading')}</h2>
            <p className="text-xs text-muted-foreground">{t('myCardSubtitle')}</p>
          </div>
          <Badge variant="outline" className="border-warning/50 text-warning tabular-nums">
            {t('myCardPendingSummary', {
              pending: counts.pendingCount,
              outdated: counts.outdatedCount,
            })}
          </Badge>
        </div>

        {ackMutation.error ? <ErrorText>{errorMessage(ackMutation.error)}</ErrorText> : null}

        <div className="space-y-3">
          {packsWithPending.map((pack) => {
            const pct = progressPercent(pack.requiredAcknowledgedCount, pack.requiredItems);
            const pendingItems = pack.items.filter((item) => item.status !== 'acknowledged');
            return (
              <div
                key={pack.assignmentId}
                data-testid={`my-onboarding-pack-${pack.packId}`}
                className="space-y-2.5 rounded-lg border border-border bg-muted/20 p-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-sm font-semibold text-foreground">{pack.title}</span>
                    {pack.roleLabel && <Badge variant="outline">{pack.roleLabel}</Badge>}
                    {pack.dueOn && (
                      <Badge variant="secondary" className="tabular-nums">
                        {t('dueOnBadge', { date: f.date(pack.dueOn) })}
                      </Badge>
                    )}
                  </div>
                  <span className="text-xs text-muted-foreground tabular-nums">
                    {t('progressFraction', {
                      done: pack.requiredAcknowledgedCount,
                      total: pack.requiredItems,
                    })}
                  </span>
                </div>

                <div
                  className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
                  aria-hidden="true"
                >
                  <div
                    className={pack.completed ? 'h-full bg-success' : 'h-full bg-primary'}
                    style={{ width: `${pct}%` }}
                  />
                </div>

                <ul className="space-y-2">
                  {pendingItems.map((item) => (
                    <li
                      key={item.noteId}
                      data-testid={`my-onboarding-item-${item.noteId}`}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/70 bg-card px-3 py-2"
                    >
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-sm font-medium text-foreground">{item.title}</span>
                          <Badge variant={item.required ? 'default' : 'outline'}>
                            {item.required ? t('requiredBadge') : t('optionalBadge')}
                          </Badge>
                          <Badge
                            variant="outline"
                            className={cn(
                              item.status === 'outdated' && 'border-warning/50 text-warning',
                            )}
                          >
                            {item.status === 'outdated'
                              ? t('itemStatusOutdated', { rev: item.currentRevision })
                              : t('itemStatusPending')}
                          </Badge>
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <a
                          href={`/${encodeURIComponent(slug)}/notes?list=shared&note=${encodeURIComponent(item.noteId)}`}
                          className={cn(
                            buttonVariants({ variant: 'ghost', size: 'sm' }),
                            PHONE_TARGET,
                          )}
                          data-testid={`onboarding-sop-open-${item.noteId}`}
                        >
                          {t('myCardOpenSopLink')}
                        </a>
                        {renderAckButton(item)}
                      </div>
                    </li>
                  ))}
                </ul>
              </div>
            );
          })}
        </div>
      </Card>
    </section>
  );
}
