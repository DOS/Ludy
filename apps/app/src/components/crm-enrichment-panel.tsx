// SPDX-License-Identifier: AGPL-3.0-only
// CRM Data Enrichment Coverage dashboard & PDPL-compliant enricher UI (#8943):
// - HubSpot Data Enrichment Coverage inspired layout: attribution KPI StatStrip, Contacts & Companies
//   coverage summary cards, interactive SegmentedControl for per-property progress bars, Preview & Batch Enrich
//   Sheet with human-verified protection, Public B2B Website Probe Dialog, and optional Dy prioritization draft.
// - Compact InfoPopover for PDPL Law 91/2025/QH15 disclosures (zero walls of prose), @ludy/ui primitives only,
//   semantic color tokens only, 44px mobile touch targets, VI/EN i18n parity with {sales} interpolation.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useId, useMemo, useState } from 'react';
import { useTranslations } from 'use-intl';
import type {
  CrmEnrichmentApplyItem,
  CrmEnrichmentCandidate,
  CrmEnrichmentCoverageOutput,
  CrmEnrichmentDyHintOutput,
  CrmEnrichmentPreviewOutput,
  CrmEnrichmentWebsiteProbeOutput,
  CrmHygieneSummaryOutput,
  EnrichmentField,
  EnrichmentPropertyCoverage,
  MstRiskWarning,
} from '@ludy/kernel-contract';
import { isMstRiskStatus } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { InfoPopover } from '@ludy/ui/components/info-popover';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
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
import { Skeleton } from '@ludy/ui/components/skeleton';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import { cn } from '@ludy/ui/lib/utils';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { CrmEnrichmentConnectorsPanel } from './crm-enrichment-connectors-panel.tsx';
import { CrmEnrichmentBatchCard } from './crm-enrichment-batch-card.tsx';
import { isCrmAiEnabled } from './crm-hygiene-badge.tsx';
import { FollowupDraftAction } from './followup-draft.tsx';
import { CoworkerAttribution, ProposalSurface } from './proposal-surface.tsx';
import { CardSkeleton, Empty, ErrorText, ListSkeleton, LoadError, Notice } from './ui.tsx';
import { refreshParties } from './party-edit.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

function clampPct(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, value));
}

function makeIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `enrich-${crypto.randomUUID()}`;
  }
  return `enrich-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

function ProgressMeter({
  value,
  label,
}: {
  value: number;
  label: string;
}) {
  const safe = clampPct(value);
  return (
    <div
      role="progressbar"
      aria-valuenow={Math.round(safe)}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-label={label}
      className="h-2 w-full overflow-hidden rounded-full bg-muted"
    >
      <div
        className="h-full rounded-full bg-primary motion-safe:transition-[width] duration-200"
        style={{ width: `${safe}%` }}
      />
    </div>
  );
}

function PropertyCoverageList({
  properties,
}: {
  properties: readonly EnrichmentPropertyCoverage[];
}) {
  const t = useTranslations('contacts.enrichment');
  const f = useFormat();

  return (
    <ul className="space-y-3" data-testid="enrichment-property-list">
      {properties.map((row) => {
        const label = t(`properties.${row.property}`);
        const pctText = `${f.number(row.fillRatePct)}%`;
        return (
          <li key={row.property} className="space-y-1.5" data-testid={`enrichment-prop-${row.property}`}>
            <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
              <div className="flex items-center gap-2">
                <span className="font-medium text-foreground">{label}</span>
                {row.enrichable > 0 && (
                  <Badge variant="secondary" className="tabular-nums">
                    {t('enrichableCount', { count: f.number(row.enrichable) })}
                  </Badge>
                )}
              </div>
              <span className="text-xs text-muted-foreground tabular-nums">
                {t('filledFraction', {
                  filled: f.number(row.filled),
                  total: f.number(row.total),
                  pct: pctText,
                })}
              </span>
            </div>
            <ProgressMeter value={row.fillRatePct} label={`${label}: ${pctText}`} />
          </li>
        );
      })}
    </ul>
  );
}

function PreviewEnrichSheet({
  open,
  onOpenChange,
  canEdit,
  taxLookupEnabled,
  onApplied,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  canEdit: boolean;
  taxLookupEnabled: boolean;
  onApplied: (appliedCount: number) => void;
}) {
  const t = useTranslations('contacts.enrichment');
  const common = useTranslations('common');
  const f = useFormat();
  const [kind, setKind] = useState<'all' | 'person' | 'organization'>('all');
  const [includeTaxLookup, setIncludeTaxLookup] = useState(false);
  const [includeAiSignature, setIncludeAiSignature] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Record<string, boolean>>({});
  const [confirmedVerifiedIds, setConfirmedVerifiedIds] = useState<Record<string, boolean>>({});
  const [applyError, setApplyError] = useState<string | null>(null);
  const aiEnabled = isCrmAiEnabled();

  const preview = useQuery({
    ...orpc.crm.enrichment.preview.queryOptions({
      input: { kind, limit: 25, includeTaxLookup, includeAiSignature },
    }),
    enabled: open && canEdit,
    retry: false,
    refetchOnWindowFocus: false,
  });

  const items = preview.data?.items ?? [];

  const isSelected = (item: CrmEnrichmentCandidate): boolean => {
    const explicit = selectedIds[item.id];
    if (explicit !== undefined) return explicit;
    // Human-verified records with existing values are NEVER pre-selected.
    if (item.isHumanVerified && item.currentValue !== null) return false;
    return false;
  };

  const toggleItem = (item: CrmEnrichmentCandidate, checked: boolean) => {
    setSelectedIds((prev) => ({ ...prev, [item.id]: checked }));
    if (!checked) {
      setConfirmedVerifiedIds((prev) => {
        if (!prev[item.id]) return prev;
        const next = { ...prev };
        delete next[item.id];
        return next;
      });
    }
  };

  const selectableItems = useMemo(
    () => items.filter((item) => !(item.isHumanVerified && item.currentValue !== null)),
    [items],
  );

  const chosenItems = useMemo(
    () =>
      items.filter((item) => {
        if (!isSelected(item)) return false;
        if (item.isHumanVerified && item.currentValue !== null) {
          return confirmedVerifiedIds[item.id] === true;
        }
        return true;
      }),
    [items, selectedIds, confirmedVerifiedIds],
  );

  const selectAllSafe = () => {
    const next: Record<string, boolean> = {};
    for (const item of selectableItems) {
      next[item.id] = true;
    }
    setSelectedIds(next);
  };

  const clearSelection = () => {
    setSelectedIds({});
    setConfirmedVerifiedIds({});
  };

  const applyMutation = useMutation({
    mutationFn: async (selected: readonly CrmEnrichmentCandidate[]) => {
      const payloadItems: CrmEnrichmentApplyItem[] = selected.map((item) => ({
        partyId: item.partyId,
        expectedVersion: item.partyVersion,
        field: item.field,
        value: item.proposedValue,
        source: item.source,
        ...(item.createCompany === true ? { createCompany: true } : {}),
        ...(item.isHumanVerified && item.currentValue !== null && confirmedVerifiedIds[item.id]
          ? { confirmOverwriteVerified: true }
          : {}),
      }));
      return orpc.crm.enrichment.apply.call({
        idempotencyKey: makeIdempotencyKey(),
        items: payloadItems,
      });
    },
    onMutate: () => {
      setApplyError(null);
    },
    onSuccess: (res, selected) => {
      const selectedIdSet = new Set(selected.map((s) => s.id));
      const previewSnapshots = queryClient.getQueriesData<CrmEnrichmentPreviewOutput>({
        queryKey: orpc.crm.enrichment.preview.key(),
      });
      for (const [key, snapshot] of previewSnapshots) {
        if (!snapshot || !Array.isArray(snapshot.items)) continue;
        queryClient.setQueryData<CrmEnrichmentPreviewOutput>(key, {
          ...snapshot,
          items: snapshot.items.filter((item) => !selectedIdSet.has(item.id)),
        });
      }
      clearSelection();
      refreshParties();
      onApplied(res.appliedCount);
      onOpenChange(false);
    },
    onError: (err) => {
      setApplyError(errorMessage(err));
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: orpc.crm.enrichment.coverage.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.crm.enrichment.hygiene.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.crm.enrichment.preview.key() });
    },
  });

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent closeLabel={common('close')} className="sm:max-w-2xl" data-testid="enrichment-preview-sheet">
        <SheetHeader>
          <SheetTitle>{t('preview.title')}</SheetTitle>
          <SheetDescription>{t('preview.subtitle')}</SheetDescription>
        </SheetHeader>
        <SheetBody className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <SegmentedControl
              value={kind}
              onValueChange={(next) => {
                setKind(next);
                clearSelection();
              }}
              aria-label={t('preview.filterLabel')}
              size="sm"
            >
              <SegmentedControlItem value="all">{t('preview.filterAll')}</SegmentedControlItem>
              <SegmentedControlItem value="person">{t('scope.contacts')}</SegmentedControlItem>
              <SegmentedControlItem value="organization">{t('scope.companies')}</SegmentedControlItem>
            </SegmentedControl>
            <div className="flex flex-wrap items-center gap-2">
              {taxLookupEnabled && (
                <label className={`inline-flex cursor-pointer items-center gap-2 text-xs text-muted-foreground ${PHONE_TARGET}`}>
                  <Checkbox
                    checked={includeTaxLookup}
                    onCheckedChange={(checked) => setIncludeTaxLookup(Boolean(checked))}
                    aria-label={t('preview.includeMst')}
                  />
                  <span>{t('preview.includeMst')}</span>
                </label>
              )}
              {aiEnabled && (
                <label className={`inline-flex cursor-pointer items-center gap-2 text-xs text-muted-foreground ${PHONE_TARGET}`}>
                  <Checkbox
                    checked={includeAiSignature}
                    onCheckedChange={(checked) => setIncludeAiSignature(Boolean(checked))}
                    aria-label={t('preview.includeAiSignature')}
                    data-testid="enrichment-include-ai-signature"
                  />
                  <span>{t('preview.includeAiSignature')}</span>
                </label>
              )}
              {selectableItems.length > 0 && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className={PHONE_TARGET}
                  onClick={chosenItems.length > 0 ? clearSelection : selectAllSafe}
                >
                  {chosenItems.length > 0 ? t('preview.clearSelection') : t('preview.selectAllSafe')}
                </Button>
              )}
            </div>
          </div>

          {applyError && <ErrorText>{applyError}</ErrorText>}
          {preview.data?.taxLookupStopReason && (
            <p className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground" role="status">
              {t(`preview.mstStop.${preview.data.taxLookupStopReason}`)}
            </p>
          )}
          {preview.data?.aiSignatureState && preview.data.aiSignatureState !== 'ok' && (
            <p
              className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
              role="status"
              data-testid="enrichment-ai-signature-status"
            >
              {t(`preview.aiSignatureState.${preview.data.aiSignatureState}`)}
            </p>
          )}

          {preview.isLoading ? (
            <ListSkeleton rows={3} />
          ) : preview.error ? (
            <LoadError error={preview.error} refetch={preview.refetch} isFetching={preview.isFetching} />
          ) : items.length === 0 ? (
            <Empty title={t('preview.emptyTitle')} hint={t('preview.emptyHint')} />
          ) : (
            <ul className="space-y-2.5" data-testid="enrichment-candidate-list">
              {items.map((item) => {
                const checked = isSelected(item);
                const needsVerifiedAck = item.isHumanVerified && item.currentValue !== null;
                const verifiedAck = confirmedVerifiedIds[item.id] === true;
                const proposedDisplay = item.proposedLabel ?? item.proposedValue;
                return (
                  <li
                    key={item.id}
                    className="rounded-lg border border-border bg-card p-3 text-sm"
                    data-testid={`enrichment-candidate-${item.field}`}
                  >
                    <div className="flex items-start gap-3">
                      <div className="pt-0.5">
                        <Checkbox
                          checked={checked}
                          onCheckedChange={(next) => toggleItem(item, Boolean(next))}
                          aria-label={t('preview.selectItemAria', {
                            name: item.partyName,
                            field: t(`properties.${item.field}`),
                          })}
                        />
                      </div>
                      <div className="min-w-0 flex-1 space-y-1.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-medium text-foreground">{item.partyName}</span>
                          <Badge variant="outline">
                            {item.partyKind === 'person' ? t('scope.contactSingle') : t('scope.companySingle')}
                          </Badge>
                          <Badge variant="secondary">{t(`properties.${item.field}`)}</Badge>
                          <Badge variant="outline" data-testid={`enrichment-source-${item.source}`}>
                            {t(`sources.${item.source}`)}
                          </Badge>
                          {item.createCompany === true && (
                            <Badge variant="secondary" data-testid="enrichment-new-company-badge">
                              {t('preview.newCompanyBadge')}
                            </Badge>
                          )}
                          {item.refinedByAi === true && (
                            <Badge variant="outline" data-testid="enrichment-ai-badge">
                              {t('preview.aiBadge')}
                            </Badge>
                          )}
                          {item.isHumanVerified && (
                            <Badge variant="secondary" className="gap-1">
                              <NavIcon name="signVerify" className="size-3" />
                              {t('preview.verifiedBadge')}
                            </Badge>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                          <span>
                            {t('preview.currentLabel')}: {item.currentValue ?? t('preview.emptyValue')}
                          </span>
                          <span aria-hidden="true">-&gt;</span>
                          <span className="font-medium text-foreground break-all">{proposedDisplay}</span>
                        </div>
                        {item.sourceLabel && (
                          <p className="text-xs text-muted-foreground">{item.sourceLabel}</p>
                        )}
                        {needsVerifiedAck && checked && (
                          <label className={`mt-1 inline-flex cursor-pointer items-center gap-2 text-xs text-destructive ${PHONE_TARGET}`}>
                            <Checkbox
                              checked={verifiedAck}
                              onCheckedChange={(next) =>
                                setConfirmedVerifiedIds((prev) => ({ ...prev, [item.id]: Boolean(next) }))
                              }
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
        </SheetBody>
        <SheetFooter>
          <Button
            type="button"
            variant="outline"
            className={PHONE_TARGET}
            onClick={() => onOpenChange(false)}
          >
            {common('close')}
          </Button>
          <Button
            type="button"
            className={PHONE_TARGET}
            loading={applyMutation.isPending}
            disabled={chosenItems.length === 0 || applyMutation.isPending}
            onClick={() => applyMutation.mutate(chosenItems)}
            data-testid="enrichment-apply-button"
          >
            {applyMutation.isPending
              ? t('preview.applying')
              : t('preview.applySelected', { count: f.number(chosenItems.length) })}
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}

function WebsiteProbeDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useTranslations('contacts.enrichment');
  const common = useTranslations('common');
  const inputId = useId();
  const [url, setUrl] = useState('');
  const [result, setResult] = useState<CrmEnrichmentWebsiteProbeOutput | null>(null);
  const [probeError, setProbeError] = useState<string | null>(null);

  const probeMutation = useMutation({
    mutationFn: (rawUrl: string) => orpc.crm.enrichment.websiteProbe.call({ url: rawUrl.trim() }),
    onMutate: () => {
      setProbeError(null);
      setResult(null);
    },
    onSuccess: (res) => {
      setResult(res);
    },
    onError: (err) => {
      setProbeError(errorMessage(err));
    },
  });

  const handleSubmit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!url.trim()) return;
    probeMutation.mutate(url);
  };

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      setResult(null);
      setProbeError(null);
    }
    onOpenChange(nextOpen);
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent closeLabel={common('close')} className="sm:max-w-lg" data-testid="enrichment-website-dialog">
        <DialogHeader>
          <DialogTitle>{t('websiteProbe.title')}</DialogTitle>
          <DialogDescription>{t('websiteProbe.subtitle')}</DialogDescription>
        </DialogHeader>
        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor={inputId}>{t('websiteProbe.urlLabel')}</Label>
            <Input
              id={inputId}
              type="url"
              placeholder="https://example.com.vn"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              maxLength={500}
              required
            />
          </div>
          {probeError && <ErrorText>{probeError}</ErrorText>}
          {result && (
            <div className="space-y-2 rounded-lg border border-border bg-muted/40 p-3 text-sm" data-testid="enrichment-website-result">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium text-foreground">{result.domain || url.trim()}</span>
                <Badge variant={result.domainStatus === 'reachable' ? 'secondary' : 'outline'}>
                  {t(`websiteProbe.status.${result.domainStatus}`)}
                </Badge>
              </div>
              {result.siteName && (
                <p className="text-xs text-muted-foreground">
                  <span className="font-medium text-foreground">{t('websiteProbe.siteName')}:</span> {result.siteName}
                </p>
              )}
              {result.title && (
                <p className="text-xs text-muted-foreground">
                  <span className="font-medium text-foreground">{t('websiteProbe.pageTitle')}:</span> {result.title}
                </p>
              )}
              {result.description && (
                <p className="text-xs text-muted-foreground">{result.description}</p>
              )}
              {result.logoUrl && (
                <p className="truncate text-xs text-muted-foreground">
                  <span className="font-medium text-foreground">{t('websiteProbe.logoUrl')}:</span> {result.logoUrl}
                </p>
              )}
            </div>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" className={PHONE_TARGET} onClick={() => onOpenChange(false)}>
              {common('close')}
            </Button>
            <Button
              type="submit"
              className={PHONE_TARGET}
              disabled={!url.trim() || probeMutation.isPending}
              data-testid="enrichment-website-submit"
            >
              {probeMutation.isPending ? t('websiteProbe.checking') : t('websiteProbe.check')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function HygieneShieldCard({
  canEdit,
  taxLookupEnabled,
  onApplied,
}: {
  canEdit: boolean;
  taxLookupEnabled: boolean;
  onApplied: (appliedCount: number) => void;
}) {
  const t = useTranslations('contacts.enrichment');
  const f = useFormat();
  const aiEnabled = isCrmAiEnabled();
  const [includeTaxLookup, setIncludeTaxLookup] = useState(false);
  const [confirmVerifiedMst, setConfirmVerifiedMst] = useState<MstRiskWarning | null>(null);
  const [shieldError, setShieldError] = useState<string | null>(null);

  const hygiene = useQuery({
    ...orpc.crm.enrichment.hygiene.queryOptions({
      input: { includeTaxLookup, limit: 25 },
    }),
    retry: false,
    refetchOnWindowFocus: false,
  });

  const applyAddress = useMutation({
    mutationFn: async ({
      risk,
      confirmOverwriteVerified = false,
    }: {
      risk: MstRiskWarning;
      confirmOverwriteVerified?: boolean;
    }) => {
      if (!risk.registeredAddress) return null;
      return orpc.crm.enrichment.apply.call({
        idempotencyKey: makeIdempotencyKey(),
        items: [
          {
            partyId: risk.partyId,
            expectedVersion: risk.partyVersion,
            field: 'address',
            value: risk.registeredAddress,
            source: 'vietnam_mst_lookup',
            ...(confirmOverwriteVerified ? { confirmOverwriteVerified: true } : {}),
          },
        ],
      });
    },
    onMutate: () => {
      setShieldError(null);
    },
    onSuccess: (res, { risk }) => {
      if (!res) return;
      if (risk.registeredAddress) {
        const hygieneSnapshots = queryClient.getQueriesData<CrmHygieneSummaryOutput>({
          queryKey: orpc.crm.enrichment.hygiene.key(),
        });
        for (const [key, snapshot] of hygieneSnapshots) {
          if (!snapshot || !Array.isArray(snapshot.mstRisks)) continue;
          let decremented = false;
          const nextRisks = snapshot.mstRisks.map((item) => {
            if (item.partyId !== risk.partyId || item.cacheId !== risk.cacheId) return item;
            if (item.addressDrifted) decremented = true;
            return {
              ...item,
              storedAddress: risk.registeredAddress,
              addressDrifted: false,
            };
          });
          queryClient.setQueryData<CrmHygieneSummaryOutput>(key, {
            ...snapshot,
            mstRisks: nextRisks,
            summary: {
              ...snapshot.summary,
              mstAddressDriftCount: decremented
                ? Math.max(0, snapshot.summary.mstAddressDriftCount - 1)
                : snapshot.summary.mstAddressDriftCount,
            },
          });
        }
      }
      setConfirmVerifiedMst(null);
      onApplied(res.appliedCount);
      refreshParties();
    },
    onError: (err, vars) => {
      const code = (err as { code?: unknown } | null)?.code;
      if (code === 'VERIFIED_VALUE_PROTECTED' && !vars.confirmOverwriteVerified) {
        setConfirmVerifiedMst(vars.risk);
        return;
      }
      setShieldError(errorMessage(err));
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: orpc.crm.enrichment.coverage.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.crm.enrichment.hygiene.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.crm.enrichment.preview.key() });
    },
  });

  const raw = hygiene.data as Partial<CrmHygieneSummaryOutput> | undefined;
  const data = raw && 'summary' in raw ? (raw as CrmHygieneSummaryOutput) : undefined;
  const bouncedEmails = data?.bouncedEmails ?? [];
  const mstRisks = data?.mstRisks ?? [];
  const summary = data?.summary;
  const effectiveTaxEnabled = data?.taxLookupEnabled ?? taxLookupEnabled;

  return (
    <Card data-testid="enrichment-shield-card">
      <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="space-y-1">
          <CardTitle className="flex items-center gap-2">
            <NavIcon name="signVerify" className="size-4 text-primary" />
            <span>{t('shield.title')}</span>
          </CardTitle>
          <CardDescription>{t('shield.subtitle')}</CardDescription>
        </div>
        {canEdit && effectiveTaxEnabled && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={PHONE_TARGET}
            disabled={hygiene.isFetching}
            onClick={() => {
              if (includeTaxLookup) {
                void hygiene.refetch();
              } else {
                setIncludeTaxLookup(true);
              }
            }}
            data-testid="shield-refresh-mst"
          >
            {hygiene.isFetching ? t('shield.refreshingMst') : t('shield.refreshMst')}
          </Button>
        )}
      </CardHeader>
      <CardContent className="space-y-4">
        {shieldError && <ErrorText>{shieldError}</ErrorText>}
        {hygiene.isLoading ? (
          <ListSkeleton rows={2} />
        ) : hygiene.error ? (
          <LoadError error={hygiene.error} refetch={hygiene.refetch} isFetching={hygiene.isFetching} />
        ) : !data ? (
          <Empty title={t('shield.emptyTitle')} hint={t('shield.emptyHint')} compact />
        ) : (
          <>
            <div className="flex flex-wrap gap-2" data-testid="shield-summary-badges">
              <Badge variant={summary && summary.bouncedCount > 0 ? 'destructive' : 'secondary'} className="tabular-nums">
                {t('shield.bouncedMetric', { count: f.number(summary?.bouncedCount ?? 0) })}
              </Badge>
              <Badge variant={summary && summary.mstRiskCount > 0 ? 'destructive' : 'secondary'} className="tabular-nums">
                {t('shield.mstMetric', { count: f.number(summary?.mstRiskCount ?? 0) })}
              </Badge>
              <Badge variant={summary && summary.mstAddressDriftCount > 0 ? 'warning' : 'secondary'} className="tabular-nums">
                {t('shield.driftMetric', { count: f.number(summary?.mstAddressDriftCount ?? 0) })}
              </Badge>
              <Badge variant={summary && summary.impactedOpenDeals > 0 ? 'warning' : 'outline'} className="tabular-nums">
                {t('shield.openDealsMetric', { count: f.number(summary?.impactedOpenDeals ?? 0) })}
              </Badge>
            </div>

            {!data.taxLookupEnabled && (
              <p className="text-xs text-muted-foreground" data-testid="shield-mst-off-note">
                {t('shield.mstOffNote')}
              </p>
            )}

            {data.taxLookupStopReason && (
              <p className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground" role="status">
                {t(`preview.mstStop.${data.taxLookupStopReason}`)}
              </p>
            )}

            {bouncedEmails.length === 0 && mstRisks.length === 0 ? (
              <Empty title={t('shield.emptyTitle')} hint={t('shield.emptyHint')} compact />
            ) : (
              <div className="space-y-4">
                {bouncedEmails.length > 0 && (
                  <div className="space-y-2" data-testid="shield-bounced-section">
                    <h3 className="text-xs font-semibold text-muted-foreground">
                      {t('shield.bouncedSection')}
                    </h3>
                    <ul className="space-y-2">
                      {bouncedEmails.map((item) => (
                        <li
                          key={`${item.partyId}:${item.email}`}
                          className="space-y-2 rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-sm"
                          data-testid="shield-bounced-item"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="font-medium text-foreground">{item.partyName}</span>
                              <span className="text-xs text-muted-foreground break-all">{item.email}</span>
                            </div>
                            <div className="flex flex-wrap items-center gap-1.5">
                              <Badge variant="destructive">
                                {t(`shield.bouncedReason.${item.suppressionReason ?? 'unknown'}`)}
                              </Badge>
                              {item.hasOpenDeal && <Badge variant="outline">{t('shield.openDealBadge')}</Badge>}
                              {item.hasSentQuote && <Badge variant="warning">{t('shield.sentQuoteBadge')}</Badge>}
                            </div>
                          </div>
                          {canEdit && aiEnabled && (
                            <FollowupDraftAction
                              input={{
                                reason: 'customer_bounced',
                                partyId: item.partyId,
                                ...(item.latestDealId ? { dealId: item.latestDealId } : {}),
                              }}
                              label={item.partyName}
                              buttonLabel={t('shield.askMessage')}
                              buttonAriaLabel={t('shield.askMessageOf', { name: item.partyName })}
                            />
                          )}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {mstRisks.length > 0 && (
                  <div className="space-y-2" data-testid="shield-mst-section">
                    <h3 className="text-xs font-semibold text-muted-foreground">
                      {t('shield.mstSection')}
                    </h3>
                    <ul className="space-y-2">
                      {mstRisks.map((risk) => {
                        const statusRisk = isMstRiskStatus(risk.mstStatus);
                        const isApplyingThis =
                          applyAddress.isPending && applyAddress.variables?.risk.partyId === risk.partyId;
                        return (
                          <li
                            key={`${risk.partyId}:${risk.cacheId}`}
                            className={cn(
                              'space-y-2 rounded-lg border p-3 text-sm motion-safe:transition-[opacity,background-color] motion-safe:duration-150',
                              statusRisk
                                ? 'border-destructive/40 bg-destructive/10'
                                : 'border-warning/40 bg-warning/10',
                              isApplyingThis && 'opacity-70',
                            )}
                            data-testid="shield-mst-item"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="font-medium text-foreground">{risk.partyName}</span>
                                <Badge variant="outline" className="font-mono">
                                  {risk.taxCode}
                                </Badge>
                              </div>
                              <div className="flex flex-wrap items-center gap-1.5">
                                <Badge variant={statusRisk ? 'destructive' : 'secondary'}>
                                  {t(`shield.mstStatus.${risk.mstStatus}`)}
                                </Badge>
                                {risk.addressDrifted && (
                                  <Badge variant="warning">{t('shield.addressDriftBadge')}</Badge>
                                )}
                                {risk.hasOpenDeal && <Badge variant="outline">{t('shield.openDealBadge')}</Badge>}
                                {risk.hasSentQuote && <Badge variant="warning">{t('shield.sentQuoteBadge')}</Badge>}
                              </div>
                            </div>
                            {risk.addressDrifted && (
                              <div className="space-y-0.5 text-xs text-muted-foreground">
                                {risk.storedAddress && (
                                  <p>{t('shield.storedAddress', { value: risk.storedAddress })}</p>
                                )}
                                {risk.registeredAddress && (
                                  <p className="font-medium text-foreground">
                                    {t('shield.registeredAddress', { value: risk.registeredAddress })}
                                  </p>
                                )}
                              </div>
                            )}
                            <div className="flex flex-wrap items-center gap-2">
                              {canEdit && risk.addressDrifted && risk.registeredAddress && (
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  className={PHONE_TARGET}
                                  disabled={applyAddress.isPending}
                                  loading={
                                    applyAddress.isPending && applyAddress.variables?.risk.partyId === risk.partyId
                                  }
                                  onClick={() => applyAddress.mutate({ risk })}
                                  data-testid="shield-apply-address"
                                >
                                  {applyAddress.isPending && applyAddress.variables?.risk.partyId === risk.partyId
                                    ? t('shield.applyingAddress')
                                    : t('shield.applyTaxAddress')}
                                </Button>
                              )}
                              {canEdit && aiEnabled && (
                                <FollowupDraftAction
                                  input={{
                                    reason: 'mst_status_changed',
                                    partyId: risk.partyId,
                                    ...(risk.latestDealId ? { dealId: risk.latestDealId } : {}),
                                  }}
                                  label={risk.partyName}
                                  buttonLabel={t('shield.askMessage')}
                                  buttonAriaLabel={t('shield.askMessageOf', { name: risk.partyName })}
                                />
                              )}
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </CardContent>
      <ConfirmDialog
        open={confirmVerifiedMst !== null}
        onOpenChange={(open) => {
          if (!open) setConfirmVerifiedMst(null);
        }}
        title={t('shield.confirmVerifiedTitle')}
        description={
          confirmVerifiedMst
            ? t('shield.confirmVerifiedDescription', {
                name: confirmVerifiedMst.partyName,
                current: confirmVerifiedMst.storedAddress ?? t('preview.emptyValue'),
                next: confirmVerifiedMst.registeredAddress ?? '',
              })
            : ''
        }
        confirm={t('shield.confirmVerifiedAction')}
        destructive
        onConfirm={() => {
          if (confirmVerifiedMst) {
            applyAddress.mutate({ risk: confirmVerifiedMst, confirmOverwriteVerified: true });
          }
        }}
      />
    </Card>
  );
}

export function CrmEnrichmentPanel({
  canEdit,
  canManageConnectors = canEdit,
  defaultScope = 'contacts',
}: {
  canEdit: boolean;
  canManageConnectors?: boolean;
  defaultScope?: 'contacts' | 'companies';
}) {
  const t = useTranslations('contacts.enrichment');
  const f = useFormat();
  const [scope, setScope] = useState<'contacts' | 'companies'>(defaultScope);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [websiteOpen, setWebsiteOpen] = useState(false);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [dyHint, setDyHint] = useState<CrmEnrichmentDyHintOutput | null>(null);
  const [dyError, setDyError] = useState<string | null>(null);

  const coverage = useQuery({
    ...orpc.crm.enrichment.coverage.queryOptions({ input: {} }),
    retry: false,
    refetchOnWindowFocus: false,
  });

  const askDy = useMutation({
    mutationFn: () => orpc.crm.enrichment.dyHint.call({}),
    onMutate: () => {
      setDyError(null);
    },
    onSuccess: (res) => {
      setDyHint(res);
    },
    onError: (err) => {
      setDyError(errorMessage(err));
    },
  });

  if (coverage.isLoading) {
    return (
      <div className="space-y-4" data-testid="enrichment-loading" aria-busy="true">
        <span className="sr-only">{t('loading')}</span>
        <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
          {[0, 1, 2, 3].map((i) => (
            <Skeleton key={i} className="h-20 rounded-xl" />
          ))}
        </div>
        <div className="grid gap-4 md:grid-cols-2">
          <CardSkeleton />
          <CardSkeleton />
        </div>
        <CardSkeleton />
      </div>
    );
  }

  if (coverage.error) {
    return <LoadError error={coverage.error} refetch={coverage.refetch} isFetching={coverage.isFetching} />;
  }

  const data: CrmEnrichmentCoverageOutput | undefined = coverage.data;
  if (!data) {
    return <Empty title={t('emptyTitle')} hint={t('emptyHint')} />;
  }

  const activeProperties: readonly EnrichmentPropertyCoverage[] =
    scope === 'contacts' ? data.contacts.properties : data.companies.properties;

  const totalAnalyzed = data.contacts.analyzed + data.companies.analyzed;

  return (
    <div className="space-y-4" data-testid="crm-enrichment-panel">
      {/* Compact top action bar with PDPL disclosure InfoPopover */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-1.5">
          <h2 className="text-base font-semibold text-foreground">{t('title')}</h2>
          <InfoPopover label={t('pdplLabel')} title={t('pdplTitle')}>
            <p>{t('pdplInfo')}</p>
          </InfoPopover>
        </div>
        {canEdit && (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={PHONE_TARGET}
              loading={askDy.isPending}
              onClick={() => askDy.mutate()}
              disabled={askDy.isPending || totalAnalyzed === 0}
              data-testid="enrichment-ask-dy"
            >
              <NavIcon name="appAi" className="size-3.5" />
              {askDy.isPending ? t('dy.asking') : t('dy.ask')}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={PHONE_TARGET}
              onClick={() => setWebsiteOpen(true)}
              data-testid="enrichment-open-website"
            >
              <NavIcon name="search" className="size-3.5" />
              {t('actions.websiteProbe')}
            </Button>
            <Button
              type="button"
              size="sm"
              className={PHONE_TARGET}
              onClick={() => setPreviewOpen(true)}
              data-testid="enrichment-open-preview"
            >
              {t('actions.previewEnrich')}
            </Button>
          </div>
        )}
      </div>

      {statusNotice && (
        <Notice>
          <span className="motion-safe:animate-in motion-safe:fade-in-0 duration-150">{statusNotice}</span>
        </Notice>
      )}

      {dyError && <ErrorText>{dyError}</ErrorText>}

      {dyHint && (
        <ProposalSurface
          proposed={dyHint.ai === 'ok'}
          className="space-y-2.5"
          data-testid="enrichment-dy-card"
        >
          <CoworkerAttribution
            coworker="sales"
            title={t('dy.title')}
            badgeLabel={t('dy.draftBadge')}
            badgeVariant="outline"
            tag={dyHint.ai === 'ok' ? 'ai' : null}
          />
          {dyHint.ai !== 'ok' ? (
            <p className="text-xs text-muted-foreground" role="status">
              {t(`dy.states.${dyHint.ai}`)}
            </p>
          ) : dyHint.summary ? (
            <div className="space-y-2">
              <p className="text-sm text-foreground">{dyHint.summary}</p>
              {dyHint.priorities.length > 0 && (
                <ul className="space-y-1 text-xs text-muted-foreground">
                  {dyHint.priorities.map((p: { property: EnrichmentField; reason: string }) => (
                    <li key={p.property} className="flex flex-wrap items-baseline gap-1.5">
                      <Badge variant="secondary">{t(`properties.${p.property}`)}</Badge>
                      <span>{p.reason}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">{t('dy.empty')}</p>
          )}
        </ProposalSurface>
      )}

      {/* Attribution KPI Strip */}
      <StatStrip columns={4} data-testid="enrichment-attribution-strip">
        <StatCard
          density="compact"
          data-testid="enrichment-stat-deals"
          label={t('kpi.withDeals')}
          value={f.number(data.attribution.enrichedTotalWithDeals)}
          hint={t('kpi.withDealsHint', {
            contacts: f.number(data.attribution.enrichedContactsWithOpenDeals),
            companies: f.number(data.attribution.enrichedCompaniesWithOpenDeals),
          })}
        />
        <StatCard
          density="compact"
          data-testid="enrichment-stat-won"
          label={t('kpi.withWonDeals')}
          value={f.number(data.attribution.enrichedTotalWithWonDeals)}
          hint={t('kpi.withWonHint', {
            contacts: f.number(data.attribution.enrichedContactsWithWonDeals),
            companies: f.number(data.attribution.enrichedCompaniesWithWonDeals),
          })}
        />
        <StatCard
          density="compact"
          data-testid="enrichment-stat-qualified"
          label={t('kpi.qualifiedLeads')}
          value={f.number(data.attribution.enrichedContactsWithQualifiedLeads)}
        />
        <StatCard
          density="compact"
          data-testid="enrichment-stat-available"
          label={t('kpi.readyToEnrich')}
          value={f.number(data.contacts.withAvailableEnrichment + data.companies.withAvailableEnrichment)}
        />
      </StatStrip>

      {/* Coverage summary cards: Contacts & Companies */}
      <div className="grid gap-4 md:grid-cols-2" data-testid="enrichment-summary-cards">
        <Card size="sm" data-testid="enrichment-contacts-card">
          <CardHeader>
            <CardTitle className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-2">
                <NavIcon name="customers" className="size-4 text-muted-foreground" />
                {t('summary.contactsTitle')}
              </span>
              <Badge variant="secondary" className="tabular-nums">
                {f.number(data.contacts.matchRatePct)}%
              </Badge>
            </CardTitle>
            <CardDescription className="tabular-nums">
              {t('summary.analyzedLine', {
                analyzed: f.number(data.contacts.analyzed),
                available: f.number(data.contacts.withAvailableEnrichment),
              })}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <ProgressMeter
              value={data.contacts.matchRatePct}
              label={`${t('summary.contactsTitle')}: ${data.contacts.matchRatePct}%`}
            />
          </CardContent>
        </Card>

        <Card size="sm" data-testid="enrichment-companies-card">
          <CardHeader>
            <CardTitle className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-2">
                <NavIcon name="companies" className="size-4 text-muted-foreground" />
                {t('summary.companiesTitle')}
              </span>
              <Badge variant="secondary" className="tabular-nums">
                {f.number(data.companies.matchRatePct)}%
              </Badge>
            </CardTitle>
            <CardDescription className="tabular-nums">
              {t('summary.analyzedLine', {
                analyzed: f.number(data.companies.analyzed),
                available: f.number(data.companies.withAvailableEnrichment),
              })}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <ProgressMeter
              value={data.companies.matchRatePct}
              label={`${t('summary.companiesTitle')}: ${data.companies.matchRatePct}%`}
            />
          </CardContent>
        </Card>
      </div>

      {/* Per-property coverage with interactive SegmentedControl */}
      <Card data-testid="enrichment-properties-card">
        <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <CardTitle>{t('propertyCoverageTitle')}</CardTitle>
            <CardDescription>{t('propertyCoverageSubtitle')}</CardDescription>
          </div>
          <SegmentedControl
            value={scope}
            onValueChange={setScope}
            aria-label={t('scope.label')}
            size="sm"
            data-testid="enrichment-scope-toggle"
          >
            <SegmentedControlItem value="contacts" data-testid="enrichment-scope-contacts">
              {t('scope.contacts')}
            </SegmentedControlItem>
            <SegmentedControlItem value="companies" data-testid="enrichment-scope-companies">
              {t('scope.companies')}
            </SegmentedControlItem>
          </SegmentedControl>
        </CardHeader>
        <CardContent>
          {totalAnalyzed === 0 ? (
            <Empty title={t('emptyTitle')} hint={t('emptyHint')} />
          ) : (
            <PropertyCoverageList properties={activeProperties} />
          )}
        </CardContent>
      </Card>

      <CrmEnrichmentBatchCard
        canEdit={canEdit}
        onApplied={(count) => setStatusNotice(t('appliedNotice', { count: f.number(count) }))}
      />

      <HygieneShieldCard
        canEdit={canEdit}
        taxLookupEnabled={data.taxLookupEnabled}
        onApplied={(count) => setStatusNotice(t('appliedNotice', { count: f.number(count) }))}
      />

      <CrmEnrichmentConnectorsPanel
        canEdit={canEdit}
        canManageConnectors={canManageConnectors}
        onApplied={(message) => setStatusNotice(message)}
      />

      {canEdit && (
        <PreviewEnrichSheet
          open={previewOpen}
          onOpenChange={setPreviewOpen}
          canEdit={canEdit}
          taxLookupEnabled={data.taxLookupEnabled}
          onApplied={(count) => setStatusNotice(t('appliedNotice', { count: f.number(count) }))}
        />
      )}

      {canEdit && <WebsiteProbeDialog open={websiteOpen} onOpenChange={setWebsiteOpen} />}
    </div>
  );
}
