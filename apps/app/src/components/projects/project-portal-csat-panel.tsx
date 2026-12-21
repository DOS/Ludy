// SPDX-License-Identifier: AGPL-3.0-only
// Internal Project Client Portal CSAT & Recovery Panel (Wave 35A Slice 2, #10870).
// Displays client-submitted handover/milestone/project CSAT scores with a visible tainted badge,
// summary metrics, recovery filter chips, and 1-click Acknowledge / Resolve actions (with optional
// internal recoveryNote) gated on project manager permission.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  PROJECT_PORTAL_CSAT_RECOVERY_NOTE_MAX,
  vietnamToday,
  type ProjectPortalCsatItem,
  type ProjectPortalCsatListResult,
  type ProjectPortalCsatRecoveryStatus,
  type ProjectPortalCsatResolveStatus,
  type ProjectPortalCsatSummary,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Label } from '@ludy/ui/components/label';
import { Textarea } from '@ludy/ui/components/textarea';
import { ErrorText, ListSkeleton } from '../ui.tsx';
import { useFormat } from '../../i18n/provider.tsx';
import { errorMessage, orpc } from '../../lib/api.ts';
import {
  capturePortalOrgEpochContext,
  invalidateProjectPortalQueries,
  isSamePortalOrgEpochContext,
  type PortalOrgEpochContext,
} from '../../lib/project-portal-admin.ts';
import { toast } from '../../lib/toast.ts';
import { ProjectPortalCashCsatVyDialog } from './project-portal-cash-csat-vy-dialog.tsx';

export type PortalCsatFilter = 'all' | 'needs_recovery' | 'acknowledged' | 'resolved';

const CSAT_FILTERS: readonly PortalCsatFilter[] = [
  'all',
  'needs_recovery',
  'acknowledged',
  'resolved',
];

export interface ProjectPortalCsatPanelProps {
  projectId: string;
  portalLinkId: string;
  slug?: string | undefined;
  canManageLink: boolean;
  isArchived?: boolean | undefined;
  initialData?: ProjectPortalCsatListResult | undefined;
  initialFilter?: PortalCsatFilter | undefined;
}

interface CsatMutationContext extends PortalOrgEpochContext {
  selectionKey: string;
}

function recoveryStatusBadgeVariant(
  status: ProjectPortalCsatRecoveryStatus,
): 'destructive' | 'warning' | 'success' | 'outline' {
  if (status === 'needs_recovery') return 'destructive';
  if (status === 'acknowledged') return 'warning';
  if (status === 'resolved') return 'success';
  return 'outline';
}

function ratingBadgeVariant(rating: number): 'destructive' | 'warning' | 'success' {
  if (rating <= 2) return 'destructive';
  if (rating === 3) return 'warning';
  return 'success';
}

function deriveSummaryFallback(ratings: readonly ProjectPortalCsatItem[]): ProjectPortalCsatSummary {
  let sum = 0;
  let needsRecoveryCount = 0;
  let acknowledgedCount = 0;
  let resolvedCount = 0;
  let testimonialOptInCount = 0;
  for (const item of ratings) {
    sum += item.rating;
    if (item.recoveryStatus === 'needs_recovery') needsRecoveryCount += 1;
    else if (item.recoveryStatus === 'acknowledged') acknowledgedCount += 1;
    else if (item.recoveryStatus === 'resolved') resolvedCount += 1;
    if (item.allowTestimonialUse && item.rating >= 4) testimonialOptInCount += 1;
  }
  return {
    totalCount: ratings.length,
    averageRating: ratings.length > 0 ? (sum / ratings.length).toFixed(2) : null,
    needsRecoveryCount,
    acknowledgedCount,
    resolvedCount,
    testimonialOptInCount,
  };
}

export function ProjectPortalCsatPanel({
  projectId,
  portalLinkId,
  slug,
  canManageLink,
  isArchived = false,
  initialData,
  initialFilter = 'all',
}: ProjectPortalCsatPanelProps) {
  const t = useTranslations('projects.portal.admin.csatPanel');
  const tv = useTranslations('projects.portal.vyCashCsat');
  const f = useFormat();
  const queryClient = useQueryClient();
  const idPrefix = useId();

  const formatDay = (iso: string) => {
    const parsed = new Date(iso);
    return Number.isNaN(parsed.getTime()) ? '' : f.date(vietnamToday(parsed));
  };
  const selectionKey = `${projectId}:${portalLinkId}`;
  const activeSelectionRef = useRef(selectionKey);
  activeSelectionRef.current = selectionKey;
  const mountedRef = useRef(true);
  const resolvingIdsRef = useRef<Set<string>>(new Set());

  const [filter, setFilter] = useState<PortalCsatFilter>(initialFilter);
  const [noteDrafts, setNoteDrafts] = useState<Record<string, string>>({});
  const [resolvingIds, setResolvingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [lastMutationError, setLastMutationError] = useState<unknown>(null);
  const [vyDraftTarget, setVyDraftTarget] = useState<{
    ratingId: string;
    mode: 'csat_recovery' | 'testimonial_request';
  } | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    resolvingIdsRef.current.clear();
    setFilter(initialFilter);
    setNoteDrafts({});
    setResolvingIds(new Set());
    setLastMutationError(null);
    setVyDraftTarget(null);
  }, [selectionKey, initialFilter]);

  const listQuery = useQuery({
    ...orpc.projects.portal.csat.list.queryOptions({
      input: { projectId, portalLinkId },
    }),
    enabled: initialData === undefined && Boolean(projectId) && Boolean(portalLinkId),
  });

  const effectiveData = initialData ?? listQuery.data;
  const ratings = useMemo(
    () => (Array.isArray(effectiveData?.ratings) ? effectiveData.ratings : []),
    [effectiveData],
  );
  const summary = useMemo(() => {
    const raw = effectiveData?.summary;
    if (raw && typeof raw.totalCount === 'number') {
      return raw;
    }
    return deriveSummaryFallback(ratings);
  }, [effectiveData, ratings]);

  const canManage =
    Boolean(effectiveData && typeof effectiveData.canManage === 'boolean' ? effectiveData.canManage : canManageLink) &&
    canManageLink &&
    !isArchived;

  const filteredRatings = useMemo(() => {
    if (filter === 'all') return ratings;
    return ratings.filter((item) => item.recoveryStatus === filter);
  }, [ratings, filter]);

  const filterCounts = useMemo(
    () => ({
      all: ratings.length,
      needs_recovery: summary.needsRecoveryCount,
      acknowledged: summary.acknowledgedCount,
      resolved: summary.resolvedCount,
    }),
    [ratings.length, summary],
  );

  const captureCtx = (): CsatMutationContext => ({
    ...capturePortalOrgEpochContext(queryClient),
    selectionKey,
  });

  const isContextCurrent = (ctx: CsatMutationContext | undefined): boolean => {
    if (!mountedRef.current) return false;
    if (!ctx) return true;
    return (
      isSamePortalOrgEpochContext(queryClient, ctx) &&
      activeSelectionRef.current === ctx.selectionKey
    );
  };

  const resolveMutation = useMutation(
    orpc.projects.portal.csat.resolve.mutationOptions({
      onMutate: () => {
        setLastMutationError(null);
        return captureCtx();
      },
      onSuccess: (_res, vars, ctx) => {
        if (!isContextCurrent(ctx)) return;
        invalidateProjectPortalQueries(
          queryClient,
          [
            orpc.projects.portal.csat.list.queryOptions({ input: { projectId, portalLinkId } }).queryKey,
            orpc.today.key(),
          ],
          ctx,
        );
        setNoteDrafts((prev) => {
          if (!(vars.ratingId in prev)) return prev;
          const next = { ...prev };
          delete next[vars.ratingId];
          return next;
        });
        toast(vars.status === 'resolved' ? t('resolvedToast') : t('acknowledgedToast'), 'success');
      },
      onError: (err, _vars, ctx) => {
        if (!isContextCurrent(ctx)) return;
        setLastMutationError(err);
      },
      onSettled: (_data, _err, vars) => {
        resolvingIdsRef.current.delete(vars.ratingId);
        if (!mountedRef.current) return;
        setResolvingIds((prev) => {
          if (!prev.has(vars.ratingId)) return prev;
          const next = new Set(prev);
          next.delete(vars.ratingId);
          return next;
        });
      },
    }),
  );

  const handleResolve = (item: ProjectPortalCsatItem, status: ProjectPortalCsatResolveStatus) => {
    if (!canManage || resolvingIdsRef.current.has(item.id)) return;
    const hasDraft = item.id in noteDrafts;
    const rawDraft = hasDraft ? (noteDrafts[item.id] ?? '') : (item.recoveryNote ?? '');
    const trimmedNote = rawDraft.trim();
    const recoveryNotePayload = trimmedNote
      ? { recoveryNote: trimmedNote }
      : hasDraft && item.recoveryNote
        ? { recoveryNote: null }
        : {};
    resolvingIdsRef.current.add(item.id);
    setResolvingIds((prev) => new Set(prev).add(item.id));
    resolveMutation.mutate({
      projectId,
      ratingId: item.id,
      status,
      idempotencyKey: crypto.randomUUID(),
      ...recoveryNotePayload,
    });
  };

  const hasOpenRecoveryItems = ratings.some(
    (item) => item.recoveryStatus === 'needs_recovery' || item.recoveryStatus === 'acknowledged',
  );

  return (
    <Card data-testid="portal-csat-panel">
      <CardHeader className="pb-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="space-y-1">
            <CardTitle className="text-sm">{t('title')}</CardTitle>
            <CardDescription className="text-xs">{t('hint')}</CardDescription>
          </div>
          {summary.needsRecoveryCount > 0 && (
            <Badge variant="destructive" data-testid="portal-csat-needs-recovery-badge" className="tabular-nums">
              {t('statNeedsRecovery')}: {summary.needsRecoveryCount}
            </Badge>
          )}
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        {Boolean(lastMutationError) && <ErrorText>{errorMessage(lastMutationError)}</ErrorText>}

        {initialData === undefined && listQuery.isPending ? (
          <ListSkeleton rows={2} />
        ) : initialData === undefined && listQuery.isError ? (
          <div data-testid="portal-csat-load-error">
            <ErrorText>{errorMessage(listQuery.error)}</ErrorText>
          </div>
        ) : (
          <>
            <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4" data-testid="portal-csat-summary-stats">
              <div className="rounded-lg border border-border bg-muted/25 p-2.5">
                <p className="text-xs text-muted-foreground">{t('statAverage')}</p>
                <p className="text-base font-semibold tabular-nums text-foreground" data-testid="portal-csat-stat-average">
                  {summary.averageRating ? `${summary.averageRating}/5` : '-'}
                </p>
              </div>
              <div className="rounded-lg border border-border bg-muted/25 p-2.5">
                <p className="text-xs text-muted-foreground">{t('statTotal')}</p>
                <p className="text-base font-semibold tabular-nums text-foreground" data-testid="portal-csat-stat-total">
                  {summary.totalCount}
                </p>
              </div>
              <div className="rounded-lg border border-border bg-muted/25 p-2.5">
                <p className="text-xs text-muted-foreground">{t('statNeedsRecovery')}</p>
                <p
                  className={`text-base font-semibold tabular-nums ${
                    summary.needsRecoveryCount > 0 ? 'text-destructive' : 'text-foreground'
                  }`}
                  data-testid="portal-csat-stat-needs-recovery"
                >
                  {summary.needsRecoveryCount}
                </p>
              </div>
              <div className="rounded-lg border border-border bg-muted/25 p-2.5">
                <p className="text-xs text-muted-foreground">{t('statTestimonials')}</p>
                <p
                  className="text-base font-semibold tabular-nums text-foreground"
                  data-testid="portal-csat-stat-testimonials"
                >
                  {summary.testimonialOptInCount}
                </p>
              </div>
            </div>

            {ratings.length > 0 && (
              <div
                role="group"
                aria-label={t('title')}
                className="flex flex-wrap items-center gap-2"
                data-testid="portal-csat-filter-chips"
              >
                {CSAT_FILTERS.map((key) => {
                  const active = filter === key;
                  return (
                    <Button
                      key={key}
                      type="button"
                      size="sm"
                      variant={active ? 'default' : 'outline'}
                      aria-pressed={active}
                      className="min-h-11 gap-1.5"
                      data-testid={`portal-csat-filter-${key}`}
                      onClick={() => setFilter(key)}
                    >
                      <span>{t(`filters.${key}`)}</span>
                      <Badge variant={active ? 'secondary' : 'outline'} className="tabular-nums">
                        {filterCounts[key]}
                      </Badge>
                    </Button>
                  );
                })}
              </div>
            )}

            {!canManage && !isArchived && hasOpenRecoveryItems && (
              <p className="text-xs text-muted-foreground" data-testid="portal-csat-readonly-hint">
                {t('readOnlyHint')}
              </p>
            )}

            {filteredRatings.length === 0 ? (
              <p className="text-xs text-muted-foreground" data-testid="portal-csat-empty">
                {t('empty')}
              </p>
            ) : (
              <div className="space-y-3" data-testid="portal-csat-list">
                {filteredRatings.map((item) => {
                  const isBusy = resolvingIds.has(item.id);
                  const canAction =
                    canManage &&
                    (item.recoveryStatus === 'needs_recovery' || item.recoveryStatus === 'acknowledged');
                  const draftValue = noteDrafts[item.id] ?? item.recoveryNote ?? '';
                  const noteInputId = `${idPrefix}-recovery-note-${item.id}`;
                  return (
                    <div
                      key={item.id}
                      data-testid={`portal-csat-item-${item.id}`}
                      className="space-y-2.5 rounded-lg border border-border bg-card p-3"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <Badge
                            variant={ratingBadgeVariant(item.rating)}
                            className="tabular-nums"
                            data-testid={`portal-csat-item-rating-${item.id}`}
                          >
                            {item.rating}/5
                          </Badge>
                          <span className="text-sm font-medium text-foreground">{item.authorName}</span>
                          <Badge variant="outline">{t(`targetKind.${item.targetKind}`)}</Badge>
                          <Badge
                            variant={recoveryStatusBadgeVariant(item.recoveryStatus)}
                            data-testid={`portal-csat-item-status-${item.id}`}
                          >
                            {t(`recoveryStatus.${item.recoveryStatus}`)}
                          </Badge>
                          {item.tainted && (
                            <Badge variant="outline" data-testid={`portal-csat-tainted-badge-${item.id}`}>
                              {t('taintedBadge')}
                            </Badge>
                          )}
                          {item.allowTestimonialUse && item.rating >= 4 && (
                            <Badge variant="success" data-testid={`portal-csat-testimonial-badge-${item.id}`}>
                              {t('testimonialBadge')}
                            </Badge>
                          )}
                        </div>
                        <span className="text-xs text-muted-foreground tabular-nums">
                          {formatDay(item.createdAt)}
                        </span>
                      </div>

                      {item.note && (
                        <p
                          className="break-words whitespace-pre-line rounded-md border border-border bg-muted/30 px-3 py-2 text-sm text-foreground"
                          data-testid={`portal-csat-item-note-${item.id}`}
                        >
                          {item.note}
                        </p>
                      )}

                      {item.recoveryNote && (item.recoveryStatus === 'resolved' || !canAction) && (
                        <div
                          className="space-y-0.5 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs"
                          data-testid={`portal-csat-saved-recovery-note-${item.id}`}
                        >
                          <p className="font-medium text-muted-foreground">
                            {t('recoveryNoteSavedLabel')}
                            {item.resolvedByName ? ` (${item.resolvedByName})` : ''}
                            {item.resolvedAt ? ` - ${t('resolvedMeta', { date: formatDay(item.resolvedAt) })}` : ''}
                          </p>
                          <p className="break-words whitespace-pre-line text-foreground">{item.recoveryNote}</p>
                        </div>
                      )}

                      {canManage && (
                        <div className="flex flex-wrap items-center gap-2">
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="min-h-11"
                            data-testid={
                              item.rating <= 3
                                ? `portal-csat-vy-recovery-btn-${item.id}`
                                : `portal-csat-vy-testimonial-btn-${item.id}`
                            }
                            onClick={() =>
                              setVyDraftTarget({
                                ratingId: item.id,
                                mode: item.rating <= 3 ? 'csat_recovery' : 'testimonial_request',
                              })
                            }
                          >
                            {item.rating <= 3
                              ? tv('modes.csat_recovery.triggerBtn')
                              : tv('modes.testimonial_request.triggerBtn')}
                          </Button>
                        </div>
                      )}

                      {canAction && (
                        <div className="space-y-2 border-t border-border pt-2.5">
                          <div className="space-y-1">
                            <Label htmlFor={noteInputId} className="text-xs">
                              {t('recoveryNoteLabel')}
                            </Label>
                            <Textarea
                              id={noteInputId}
                              data-testid={`portal-csat-recovery-note-input-${item.id}`}
                              rows={2}
                              maxLength={PROJECT_PORTAL_CSAT_RECOVERY_NOTE_MAX}
                              value={draftValue}
                              placeholder={t('recoveryNotePlaceholder')}
                              disabled={isBusy}
                              onChange={(e) =>
                                setNoteDrafts((prev) => ({ ...prev, [item.id]: e.target.value }))
                              }
                            />
                          </div>
                          <div className="flex flex-wrap items-center gap-2">
                            {item.recoveryStatus === 'needs_recovery' && (
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                className="min-h-11"
                                disabled={isBusy}
                                data-testid={`portal-csat-acknowledge-btn-${item.id}`}
                                onClick={() => handleResolve(item, 'acknowledged')}
                              >
                                {t('acknowledgeBtn')}
                              </Button>
                            )}
                            <Button
                              type="button"
                              size="sm"
                              className="min-h-11"
                              disabled={isBusy}
                              data-testid={`portal-csat-resolve-btn-${item.id}`}
                              onClick={() => handleResolve(item, 'resolved')}
                            >
                              {t('resolveBtn')}
                            </Button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </>
        )}
      </CardContent>

      {vyDraftTarget && (
        <ProjectPortalCashCsatVyDialog
          open
          onOpenChange={(nextOpen) => {
            if (!nextOpen) setVyDraftTarget(null);
          }}
          slug={slug}
          projectId={projectId}
          portalLinkId={portalLinkId}
          mode={vyDraftTarget.mode}
          ratingId={vyDraftTarget.ratingId}
        />
      )}
    </Card>
  );
}
