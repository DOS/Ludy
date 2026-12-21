// SPDX-License-Identifier: AGPL-3.0-only
// Batch 1-click & scheduled B2B company enrichment UI card + approval preview sheet (#9546):
// - HubSpot Data Enrichment Coverage pattern: "Last scan" timestamp, 1-click scan trigger (<= 100 companies),
//   owner/admin recurring cadence toggle (off / weekly / biweekly), run history, and per-company preview
//   with safe CSP data: raster logo thumbnail, website metadata, MST address diff, and human-verified lock.
// - Strictly works with AI off, uses @ludy/ui primitives & semantic tokens only, 44px mobile touch targets,
//   zero coworker chat buttons, party-grouped chunked apply calls (<= ENRICHMENT_APPLY_MAX_ITEMS = 50 per request).
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  ENRICHMENT_APPLY_MAX_ITEMS,
  ENRICHMENT_BATCH_LOGO_DATA_URI_RE,
  ENRICHMENT_BATCH_MAX_COMPANIES,
  type CrmEnrichmentApplyItem,
  type CrmEnrichmentCandidate,
  type EnrichmentBatchCadence,
  type EnrichmentBatchCompanyResult,
  type EnrichmentBatchRunGetOutput,
  type EnrichmentBatchRunSummary,
  type EnrichmentBatchRunsListOutput,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { SegmentedControl, SegmentedControlItem } from '@ludy/ui/components/segmented-control';
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@ludy/ui/components/sheet';
import { cn } from '@ludy/ui/lib/utils';
import { refreshParties } from './party-edit.tsx';
import { Empty, ErrorText, ListSkeleton, LoadError } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

type BatchApplyErrorWithProgress = Error & {
  appliedCount?: number;
  appliedKeys?: string[];
  originalError?: unknown;
};

function makeBatchIdempotencyKey(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

function candidateSelectionKey(c: CrmEnrichmentCandidate): string {
  return `${c.id}:${c.partyVersion}:${c.proposedValue}`;
}

function safeLogoDataUrl(raw: string | null | undefined): string | null {
  if (!raw || !ENRICHMENT_BATCH_LOGO_DATA_URI_RE.test(raw)) return null;
  return raw;
}

function groupCandidatesByParty(
  candidates: readonly CrmEnrichmentCandidate[],
  maxPerChunk: number,
): CrmEnrichmentCandidate[][] {
  const byParty = new Map<string, CrmEnrichmentCandidate[]>();
  for (const item of candidates) {
    const existing = byParty.get(item.partyId);
    if (existing) existing.push(item);
    else byParty.set(item.partyId, [item]);
  }
  const chunks: CrmEnrichmentCandidate[][] = [];
  let current: CrmEnrichmentCandidate[] = [];
  for (const group of byParty.values()) {
    if (current.length > 0 && current.length + group.length > maxPerChunk) {
      chunks.push(current);
      current = [];
    }
    if (group.length > maxPerChunk) {
      for (let i = 0; i < group.length; i += maxPerChunk) {
        chunks.push(group.slice(i, i + maxPerChunk));
      }
      continue;
    }
    current.push(...group);
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

function statusBadgeVariant(status: EnrichmentBatchRunSummary['status']): 'default' | 'secondary' | 'destructive' | 'outline' {
  if (status === 'completed') return 'secondary';
  if (status === 'failed' || status === 'cancelled') return 'destructive';
  return 'outline';
}

function BatchRunPreviewSheet({
  runId,
  onOpenChange,
  canEdit,
  onApplied,
}: {
  runId: string | null;
  onOpenChange: (open: boolean) => void;
  canEdit: boolean;
  onApplied: (appliedCount: number) => void;
}) {
  const t = useTranslations('contacts.enrichment');
  const common = useTranslations('common');
  const f = useFormat();
  const [selectedIds, setSelectedIds] = useState<Record<string, boolean>>({});
  const [confirmedVerifiedIds, setConfirmedVerifiedIds] = useState<Record<string, boolean>>({});
  const [failedLogos, setFailedLogos] = useState<Record<string, boolean>>({});
  const [applyError, setApplyError] = useState<string | null>(null);

  const detail = useQuery({
    ...orpc.crm.enrichment.batchRunGet.queryOptions({
      input: { runId: runId ?? '00000000-0000-0000-0000-000000000000' },
    }),
    enabled: runId !== null,
    retry: false,
    refetchOnWindowFocus: false,
    refetchInterval: (query) => {
      const d = query.state.data as EnrichmentBatchRunGetOutput | undefined;
      return d && (d.run.status === 'queued' || d.run.status === 'running') ? 3_000 : false;
    },
  });

  const data: EnrichmentBatchRunGetOutput | undefined = detail.data;
  const companyItems: readonly EnrichmentBatchCompanyResult[] = data?.items ?? [];

  const allCandidates = useMemo(
    () => companyItems.flatMap((company) => company.candidates),
    [companyItems],
  );

  const clearSelection = () => {
    setSelectedIds({});
    setConfirmedVerifiedIds({});
  };

  useEffect(() => {
    clearSelection();
    setApplyError(null);
    setFailedLogos({});
  }, [runId]);

  const closeSheet = () => {
    clearSelection();
    setApplyError(null);
    onOpenChange(false);
  };

  const isSelected = (candidate: CrmEnrichmentCandidate): boolean =>
    selectedIds[candidateSelectionKey(candidate)] === true;

  const isReadyToApply = (candidate: CrmEnrichmentCandidate): boolean => {
    const key = candidateSelectionKey(candidate);
    if (selectedIds[key] !== true) return false;
    if (candidate.isHumanVerified && candidate.currentValue !== null) {
      return confirmedVerifiedIds[key] === true;
    }
    return true;
  };

  const chosenItems = useMemo(
    () => allCandidates.filter(isReadyToApply),
    [allCandidates, selectedIds, confirmedVerifiedIds],
  );

  const safeCandidates = useMemo(
    () => allCandidates.filter((c) => !(c.isHumanVerified && c.currentValue !== null)),
    [allCandidates],
  );

  const selectAllSafe = () => {
    setSelectedIds((prev) => {
      const next: Record<string, boolean> = { ...prev };
      for (const c of safeCandidates) next[candidateSelectionKey(c)] = true;
      return next;
    });
  };

  const applyMutation = useMutation({
    mutationFn: async (selected: readonly CrmEnrichmentCandidate[]) => {
      const chunks = groupCandidatesByParty(selected, ENRICHMENT_APPLY_MAX_ITEMS);
      let appliedCount = 0;
      const appliedKeys: string[] = [];

      for (const candidateGroup of chunks) {
        const chunk: CrmEnrichmentApplyItem[] = candidateGroup.map((item) => {
          const key = candidateSelectionKey(item);
          return {
            partyId: item.partyId,
            expectedVersion: item.partyVersion,
            field: item.field,
            value: item.proposedValue,
            source: item.source,
            ...(item.isHumanVerified && item.currentValue !== null && confirmedVerifiedIds[key]
              ? { confirmOverwriteVerified: true }
              : {}),
          };
        });
        try {
          const res = await orpc.crm.enrichment.apply.call({
            idempotencyKey: makeBatchIdempotencyKey('enrich-batch-apply'),
            items: chunk,
          });
          appliedCount += res.appliedCount;
          for (const candidate of candidateGroup) {
            appliedKeys.push(candidateSelectionKey(candidate));
          }
        } catch (err) {
          const wrapped: BatchApplyErrorWithProgress = new Error(errorMessage(err));
          wrapped.appliedCount = appliedCount;
          wrapped.appliedKeys = appliedKeys;
          wrapped.originalError = err;
          throw wrapped;
        }
      }
      return { appliedCount };
    },
    onMutate: () => {
      setApplyError(null);
    },
    onSuccess: (res) => {
      clearSelection();
      refreshParties();
      onApplied(res.appliedCount);
      onOpenChange(false);
    },
    onError: (err) => {
      const progress = err as BatchApplyErrorWithProgress;
      if (progress.appliedKeys && progress.appliedKeys.length > 0) {
        const done = new Set(progress.appliedKeys);
        setSelectedIds((prev) => {
          const next = { ...prev };
          for (const k of done) delete next[k];
          return next;
        });
        setConfirmedVerifiedIds((prev) => {
          const next = { ...prev };
          for (const k of done) delete next[k];
          return next;
        });
        refreshParties();
        if (progress.appliedCount && progress.appliedCount > 0) {
          onApplied(progress.appliedCount);
        }
      }
      setApplyError(errorMessage(progress.originalError ?? err));
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: orpc.crm.enrichment.coverage.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.crm.enrichment.hygiene.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.crm.enrichment.preview.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.crm.enrichment.batchRuns.key() });
      if (runId) {
        void queryClient.invalidateQueries({
          queryKey: orpc.crm.enrichment.batchRunGet.key({ input: { runId } }),
        });
      }
    },
  });

  return (
    <Sheet
      open={runId !== null}
      onOpenChange={(open) => {
        if (!open) {
          closeSheet();
          return;
        }
        onOpenChange(open);
      }}
    >
      <SheetContent closeLabel={common('close')} className="sm:max-w-2xl" data-testid="enrichment-batch-sheet">
        <SheetHeader>
          <SheetTitle>{t('batch.sheetTitle')}</SheetTitle>
          <SheetDescription>{t('batch.sheetSubtitle')}</SheetDescription>
        </SheetHeader>
        <SheetBody className="space-y-4">
          {detail.isLoading && <ListSkeleton rows={4} />}
          {detail.error && (
            <LoadError error={detail.error} refetch={detail.refetch} isFetching={detail.isFetching} />
          )}

          {data && (
            <>
              <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground tabular-nums">
                <Badge variant={statusBadgeVariant(data.run.status)}>
                  {t(`batch.status.${data.run.status}`)}
                </Badge>
                <span>{t('batch.metricsLine', {
                  scanned: f.number(data.run.scannedCount),
                  mst: f.number(data.run.mstHitCount),
                  websites: f.number(data.run.websiteHitCount),
                  logos: f.number(data.run.logoHitCount),
                })}</span>
              </div>

              {data.run.stopReason && (
                <p className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground" role="status">
                  {t(`preview.mstStop.${data.run.stopReason}`)}
                </p>
              )}

              {canEdit && allCandidates.length > 0 && (
                <div className="flex flex-wrap items-center justify-between gap-2 border-y border-border py-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className={PHONE_TARGET}
                      onClick={selectAllSafe}
                      disabled={safeCandidates.length === 0}
                      data-testid="enrichment-batch-select-all"
                    >
                      {t('preview.selectAllSafe')}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className={PHONE_TARGET}
                      onClick={clearSelection}
                    >
                      {t('preview.clearSelection')}
                    </Button>
                  </div>
                </div>
              )}

              {applyError && <ErrorText>{applyError}</ErrorText>}

              {companyItems.length === 0 ? (
                data.run.status === 'queued' || data.run.status === 'running' ? (
                  <p className="rounded-md border border-border bg-muted/30 px-3 py-4 text-xs text-muted-foreground" role="status">
                    {t('batch.inProgressHint')}
                  </p>
                ) : (
                  <Empty title={t('batch.emptyRunTitle')} hint={t('batch.emptyRunHint')} />
                )
              ) : (
                <ul className="space-y-3" data-testid="enrichment-batch-item-list">
                  {companyItems.map((company) => {
                    const logoSrc = safeLogoDataUrl(company.websiteLogoDataUrl);
                    return (
                      <li
                        key={company.partyId}
                        className="space-y-2.5 rounded-lg border border-border bg-card p-3 text-sm"
                        data-testid="enrichment-batch-company-item"
                      >
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <div className="flex items-center gap-2.5">
                            {logoSrc && !failedLogos[company.partyId] ? (
                              <img
                                src={logoSrc}
                                alt={company.partyName}
                                className="size-8 shrink-0 rounded border border-border bg-background object-contain p-0.5"
                                onError={() =>
                                  setFailedLogos((prev) => ({ ...prev, [company.partyId]: true }))
                                }
                                data-testid="enrichment-batch-logo"
                              />
                            ) : (
                              <div className="flex size-8 shrink-0 items-center justify-center rounded border border-border bg-muted text-muted-foreground">
                                <NavIcon name="companies" className="size-4" />
                              </div>
                            )}
                            <div>
                              <div className="font-medium text-foreground">{company.partyName}</div>
                              <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                                {company.taxCode && <span className="font-mono">{company.taxCode}</span>}
                                {company.websiteUrl && (
                                  <span className="break-all">{company.websiteUrl}</span>
                                )}
                              </div>
                            </div>
                          </div>
                          <div className="flex flex-wrap items-center gap-1.5">
                            {company.mstFound && (
                              <Badge variant="outline">{t('batch.mstHitBadge')}</Badge>
                            )}
                            {company.websiteStatus && (
                              <Badge variant={company.websiteStatus === 'reachable' ? 'secondary' : 'outline'}>
                                {t(`websiteProbe.status.${company.websiteStatus}`)}
                              </Badge>
                            )}
                          </div>
                        </div>

                        {(company.websiteSiteName || company.websiteTitle || company.websiteDescription) && (
                          <div className="space-y-0.5 rounded bg-muted/40 px-2.5 py-2 text-xs text-muted-foreground">
                            {(company.websiteSiteName || company.websiteTitle) && (
                              <p className="font-medium text-foreground">
                                {[company.websiteSiteName, company.websiteTitle].filter(Boolean).join(' · ')}
                              </p>
                            )}
                            {company.websiteDescription && <p>{company.websiteDescription}</p>}
                          </div>
                        )}

                        {company.candidates.length > 0 && (
                          <ul className="space-y-2 pt-1">
                            {company.candidates.map((item) => {
                              const selectionKey = candidateSelectionKey(item);
                              const checked = isSelected(item);
                              const needsVerifyAck = item.isHumanVerified && item.currentValue !== null;
                              const verifiedAck = confirmedVerifiedIds[selectionKey] === true;
                              return (
                                <li
                                  key={selectionKey}
                                  className={cn(
                                    'rounded-md border p-2.5 text-xs motion-safe:transition-[border-color,background-color] motion-safe:duration-150',
                                    checked ? 'border-primary bg-primary/5' : 'border-border bg-background',
                                  )}
                                  data-testid={`enrichment-batch-candidate-${item.field}`}
                                >
                                  <div className="flex items-start gap-2.5">
                                    {canEdit && (
                                      <Checkbox
                                        checked={checked}
                                        onCheckedChange={(val) =>
                                          setSelectedIds((prev) => ({ ...prev, [selectionKey]: val === true }))
                                        }
                                        aria-label={t('preview.selectItemAria', {
                                          field: t(`properties.${item.field}`),
                                          name: item.partyName,
                                        })}
                                        className="mt-0.5"
                                      />
                                    )}
                                    <div className="min-w-0 flex-1 space-y-1">
                                      <div className="flex flex-wrap items-center gap-1.5">
                                        <Badge variant="outline">{t(`properties.${item.field}`)}</Badge>
                                        <span className="text-muted-foreground">{t(`sources.${item.source}`)}</span>
                                        {item.isHumanVerified && (
                                          <Badge variant="warning">{t('preview.verifiedBadge')}</Badge>
                                        )}
                                      </div>
                                      <div className="grid gap-1 sm:grid-cols-2">
                                        <div className="text-muted-foreground">
                                          {t('preview.currentLabel')}:{' '}
                                          <span className="break-all text-foreground">
                                            {item.currentValue ?? t('preview.emptyValue')}
                                          </span>
                                        </div>
                                        <div className="font-medium text-foreground break-all">
                                          -&gt; {item.proposedValue}
                                        </div>
                                      </div>
                                      {canEdit && checked && needsVerifyAck && (
                                        <label
                                          className={cn(
                                            'inline-flex cursor-pointer items-center gap-2 rounded border border-warning/40 bg-warning/10 px-2 py-1.5 text-destructive',
                                            PHONE_TARGET,
                                          )}
                                        >
                                          <Checkbox
                                            checked={verifiedAck}
                                            onCheckedChange={(val) =>
                                              setConfirmedVerifiedIds((prev) => ({
                                                ...prev,
                                                [selectionKey]: val === true,
                                              }))
                                            }
                                            aria-label={t('preview.confirmVerifiedOverwrite')}
                                          />
                                          <span>{t('preview.confirmVerifiedOverwrite')}</span>
                                        </label>
                                      )}
                                    </div>
                                  </div>
                                </li>
                              );
                            })}
                          </ul>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </>
          )}
        </SheetBody>
        <SheetFooter>
          <Button
            type="button"
            variant="outline"
            className={PHONE_TARGET}
            onClick={closeSheet}
          >
            {common('close')}
          </Button>
          {canEdit && (
            <Button
              type="button"
              className={PHONE_TARGET}
              loading={applyMutation.isPending}
              disabled={chosenItems.length === 0 || applyMutation.isPending}
              onClick={() => applyMutation.mutate(chosenItems)}
              data-testid="enrichment-batch-apply-button"
            >
              {applyMutation.isPending
                ? t('preview.applying')
                : t('preview.applySelected', { count: f.number(chosenItems.length) })}
            </Button>
          )}
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}

export function CrmEnrichmentBatchCard({
  canEdit,
  onApplied,
}: {
  canEdit: boolean;
  onApplied: (appliedCount: number) => void;
}) {
  const t = useTranslations('contacts.enrichment');
  const f = useFormat();
  const [includeMst, setIncludeMst] = useState(true);
  const [includeWebsite, setIncludeWebsite] = useState(true);
  const [actionError, setActionError] = useState<string | null>(null);
  const [activeRunId, setActiveRunId] = useState<string | null>(null);

  const runsQuery = useQuery({
    ...orpc.crm.enrichment.batchRuns.queryOptions({ input: { limit: 5 } }),
    retry: false,
    refetchOnWindowFocus: false,
    refetchInterval: (query) => {
      const data = query.state.data as EnrichmentBatchRunsListOutput | undefined;
      return data?.runs.some((r) => r.status === 'queued' || r.status === 'running') ? 3_000 : false;
    },
  });

  const startBatch = useMutation({
    mutationFn: () =>
      orpc.crm.enrichment.batchStart.call({
        idempotencyKey: makeBatchIdempotencyKey('enrich-batch-start'),
        limit: ENRICHMENT_BATCH_MAX_COMPANIES,
        includeMst,
        includeWebsite,
      }),
    onMutate: () => {
      setActionError(null);
    },
    onError: (err) => {
      setActionError(errorMessage(err));
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: orpc.crm.enrichment.batchRuns.key() });
    },
  });

  const scheduleSet = useMutation({
    mutationFn: (cadence: EnrichmentBatchCadence) =>
      orpc.crm.enrichment.batchScheduleSet.call({
        idempotencyKey: makeBatchIdempotencyKey('enrich-schedule'),
        cadence,
      }),
    onMutate: () => {
      setActionError(null);
    },
    onError: (err) => {
      setActionError(errorMessage(err));
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: orpc.crm.enrichment.batchRuns.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.crm.enrichment.batchScheduleGet.key() });
    },
  });

  const data = runsQuery.data;
  const runs = data?.runs ?? [];
  const schedule = data?.schedule;
  const hasRunning = runs.some((r) => r.status === 'queued' || r.status === 'running');

  return (
    <>
      <Card data-testid="enrichment-batch-card">
        <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <CardTitle>{t('batch.title')}</CardTitle>
              <Badge variant="outline" data-testid="enrichment-batch-last-scan">
                {schedule?.lastRunAt
                  ? t('batch.lastScan', { date: f.dateTime(schedule.lastRunAt) })
                  : t('batch.neverScanned')}
              </Badge>
              {schedule?.cadence && schedule.cadence !== 'off' && schedule.nextRunAt && (
                <Badge variant="secondary" data-testid="enrichment-batch-next-scan">
                  {t('batch.nextScan', { date: f.date(schedule.nextRunAt) })}
                </Badge>
              )}
            </div>
            <CardDescription>{t('batch.subtitle')}</CardDescription>
          </div>
          {canEdit && data?.canStart !== false && (
            <Button
              type="button"
              size="sm"
              className={PHONE_TARGET}
              loading={startBatch.isPending}
              disabled={startBatch.isPending || hasRunning || (!includeMst && !includeWebsite)}
              onClick={() => startBatch.mutate()}
              data-testid="enrichment-batch-start"
            >
              <NavIcon name="search" className="size-3.5" />
              {hasRunning
                ? t('batch.scanning')
                : startBatch.isPending
                  ? t('batch.starting')
                  : t('batch.startAction')}
            </Button>
          )}
        </CardHeader>

        <CardContent className="space-y-4">
          {runsQuery.isLoading && <ListSkeleton rows={2} />}
          {runsQuery.error && (
            <LoadError error={runsQuery.error} refetch={runsQuery.refetch} isFetching={runsQuery.isFetching} />
          )}

          {data && (
            <>
              <div className="flex flex-col gap-3 rounded-lg border border-border bg-muted/20 p-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="space-y-0.5">
                  <span className="text-xs font-medium text-foreground">{t('batch.scheduleLabel')}</span>
                  <p className="text-xs text-muted-foreground">
                    {schedule?.canEdit ? t('batch.scheduleHint') : t('batch.scheduleOwnerOnly')}
                  </p>
                </div>
                {schedule?.canEdit ? (
                  <SegmentedControl
                    value={schedule.cadence}
                    onValueChange={(value) => {
                      if (value !== schedule.cadence && !scheduleSet.isPending) {
                        scheduleSet.mutate(value);
                      }
                    }}
                    aria-label={t('batch.scheduleLabel')}
                    size="sm"
                    data-testid="enrichment-batch-schedule"
                  >
                    <SegmentedControlItem value="off" data-testid="enrichment-batch-cadence-off">
                      {t('batch.cadence.off')}
                    </SegmentedControlItem>
                    <SegmentedControlItem value="weekly" data-testid="enrichment-batch-cadence-weekly">
                      {t('batch.cadence.weekly')}
                    </SegmentedControlItem>
                    <SegmentedControlItem value="biweekly" data-testid="enrichment-batch-cadence-biweekly">
                      {t('batch.cadence.biweekly')}
                    </SegmentedControlItem>
                  </SegmentedControl>
                ) : (
                  <Badge variant="outline" data-testid="enrichment-batch-schedule-readonly">
                    {t(`batch.cadence.${schedule?.cadence ?? 'off'}`)}
                  </Badge>
                )}
              </div>

              {canEdit && data.canStart && (
                <div className="flex flex-wrap items-center gap-4 text-xs">
                  <label className={cn('inline-flex cursor-pointer items-center gap-2 text-foreground', PHONE_TARGET)}>
                    <Checkbox
                      checked={includeMst}
                      onCheckedChange={(val) => setIncludeMst(val === true)}
                      aria-label={t('batch.includeMst')}
                    />
                    <span>{t('batch.includeMst')}</span>
                  </label>
                  <label className={cn('inline-flex cursor-pointer items-center gap-2 text-foreground', PHONE_TARGET)}>
                    <Checkbox
                      checked={includeWebsite}
                      onCheckedChange={(val) => setIncludeWebsite(val === true)}
                      aria-label={t('batch.includeWebsite')}
                    />
                    <span>{t('batch.includeWebsite')}</span>
                  </label>
                  {!data.taxLookupEnabled && includeMst && (
                    <span className="text-muted-foreground">{t('batch.mstOffNote')}</span>
                  )}
                </div>
              )}

              {actionError && <ErrorText>{actionError}</ErrorText>}

              {runs.length === 0 ? (
                <Empty title={t('batch.emptyHistoryTitle')} hint={t('batch.emptyHistoryHint')} compact />
              ) : (
                <ul className="space-y-2" data-testid="enrichment-batch-runs">
                  {runs.map((run) => (
                    <li
                      key={run.id}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border px-3 py-2 text-xs"
                      data-testid="enrichment-batch-run-row"
                    >
                      <div className="space-y-0.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge variant={statusBadgeVariant(run.status)}>
                            {t(`batch.status.${run.status}`)}
                          </Badge>
                          <Badge variant="outline">{t(`batch.trigger.${run.triggerKind}`)}</Badge>
                          <span className="text-muted-foreground tabular-nums">
                            {f.dateTime(run.finishedAt ?? run.createdAt)}
                          </span>
                        </div>
                        <p className="text-muted-foreground tabular-nums">
                          {t('batch.runSummaryLine', {
                            scanned: f.number(run.scannedCount),
                            suggestions: f.number(run.suggestionCount),
                            logos: f.number(run.logoHitCount),
                          })}
                        </p>
                      </div>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className={PHONE_TARGET}
                        disabled={run.status === 'queued'}
                        onClick={() => setActiveRunId(run.id)}
                        data-testid="enrichment-batch-open-run"
                      >
                        {t('batch.viewRun')}
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
        </CardContent>
      </Card>

      <BatchRunPreviewSheet
        runId={activeRunId}
        onOpenChange={(open) => {
          if (!open) setActiveRunId(null);
        }}
        canEdit={canEdit}
        onApplied={onApplied}
      />
    </>
  );
}
