// SPDX-License-Identifier: AGPL-3.0-only
// Offline-to-Online Campaign QR Studio and Printable Counter/Packaging QR Cards (#12630, Wave H4).
// - Creates and manages short /q/<code> links pointing strictly to verified internal org routes.
// - Renders QR SVG/PNG locally via @ludy/l10n-vn (zero third-party QR services) and printable A6/table-tent cards.
// - Optional Uy print-card copy drafting works with 100% deterministic AI-off fallback (zero coworker chat buttons).
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useMemo, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  CAMPAIGN_QR_MAX_ACTIVE,
  CAMPAIGN_QR_PLACEMENTS,
  buildDeterministicCampaignQrCopy,
  normalizeCampaignQrUtm,
  type CampaignQrAiState,
  type CampaignQrPlacement,
  type CampaignQrStatus,
  type CampaignQrSummary,
  type CampaignQrTargetKind,
  type CampaignQrTargetOption,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { CopyField } from '@ludy/ui/components/copy-field';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@ludy/ui/components/empty';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import { ErrorText, MoneyText, PageHeader, Spinner } from '../components/ui.tsx';
import { brandFileName } from '../i18n/brand.ts';
import { useFormat, useLocaleSetting } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { safeQrSvgPath } from '../lib/qr-svg.ts';
import {
  buildCampaignQrCardPrintHtml,
  buildCampaignQrPngBytes,
  buildCampaignQrSvgMarkup,
  campaignQrPublicUrl,
  openCampaignQrPrintHtml,
  summarizeCampaignQrTotals,
  type CampaignQrPrintFormat,
} from '../lib/social-campaign-qr.ts';

interface QrFormDraft {
  id: string | null;
  name: string;
  placement: CampaignQrPlacement;
  targetKey: string;
  utmCampaign: string;
  originalUtmCampaign: string;
  headline: string;
  ctaText: string;
  offerHint: string;
}

function targetKeyOf(targetKind: CampaignQrTargetKind, slug: string): string {
  return `${targetKind}:${slug}`;
}

function parseTargetKey(key: string): { targetKind: CampaignQrTargetKind; targetSlug: string } | null {
  const idx = key.indexOf(':');
  if (idx <= 0) return null;
  const kind = key.slice(0, idx) as CampaignQrTargetKind;
  const slug = key.slice(idx + 1);
  if (!slug) return null;
  if (kind !== 'landing_page' && kind !== 'bio_page' && kind !== 'booking_page' && kind !== 'feedback') {
    return null;
  }
  return { targetKind: kind, targetSlug: slug };
}

function downloadBlob(filename: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

function QrPreviewSvg({ url, label, size = 180 }: { url: string; label: string; size?: number }) {
  const encoded = useMemo(() => safeQrSvgPath(url, 2), [url]);
  if (!encoded.ok) {
    return (
      <div className="flex size-44 items-center justify-center rounded-lg border border-border bg-muted/40 p-3 text-center text-xs text-muted-foreground">
        {label}
      </div>
    );
  }
  return (
    <div className="inline-flex items-center justify-center rounded-xl border border-border bg-image-surface p-3 text-foreground shadow-xs dark:text-background">
      <svg
        xmlns="http://www.w3.org/2000/svg"
        viewBox={encoded.viewBox}
        width={size}
        height={size}
        role="img"
        aria-label={label}
        shapeRendering="crispEdges"
      >
        <path d={encoded.d} fill="currentColor" />
      </svg>
    </div>
  );
}

export function SocialQrStudioPage() {
  const { slug } = useParams({ strict: false }) as { slug: string };
  const t = useTranslations('social.qrStudio');
  const tCommon = useTranslations('common');
  const f = useFormat();
  const { locale } = useLocaleSetting();

  const [statusFilter, setStatusFilter] = useState<'all' | CampaignQrStatus>('active');
  const [placementFilter, setPlacementFilter] = useState<'all' | CampaignQrPlacement>('all');
  const [offset, setOffset] = useState(0);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [printFormat, setPrintFormat] = useState<CampaignQrPrintFormat>('a6');
  const [printPopupBlocked, setPrintPopupBlocked] = useState(false);

  const [dialogOpen, setDialogOpen] = useState(false);
  const [form, setForm] = useState<QrFormDraft>({
    id: null,
    name: '',
    placement: 'counter_standee',
    targetKey: '',
    utmCampaign: '',
    originalUtmCampaign: '',
    headline: '',
    ctaText: '',
    offerHint: '',
  });
  const [formError, setFormError] = useState<string | null>(null);
  const [draftAiState, setDraftAiState] = useState<CampaignQrAiState | null>(null);

  const org = useQuery(orpc.org.get.queryOptions());
  const canEdit = org.data !== undefined && org.data.role !== 'viewer';

  const pageSize = 100;
  const listInput = {
    ...(statusFilter !== 'all' ? { status: statusFilter } : {}),
    ...(placementFilter !== 'all' ? { placement: placementFilter } : {}),
    limit: pageSize,
    offset,
  };
  const listQuery = useQuery(orpc.social.campaignQr.list.queryOptions({ input: listInput }));
  const targetsQuery = useQuery(orpc.social.campaignQr.targets.queryOptions({ input: {} }));

  const items = listQuery.data?.items ?? [];
  const activeCount = listQuery.data?.activeCount ?? 0;
  const hasMore = listQuery.data?.hasMore ?? false;
  const targets = targetsQuery.data?.targets ?? [];

  const selectedItem = useMemo<CampaignQrSummary | null>(() => {
    if (items.length === 0) return null;
    if (selectedId) {
      const found = items.find((item) => item.id === selectedId);
      if (found) return found;
    }
    return items[0] ?? null;
  }, [items, selectedId]);

  const totals = useMemo(() => {
    const serverTotals = listQuery.data?.totals;
    if (serverTotals) {
      return {
        totalScans: serverTotals.totalScans,
        scans30d: serverTotals.scans30d,
        leads: serverTotals.leads,
        wonDeals: serverTotals.wonDeals,
        revenueCurrencies: serverTotals.revenueByCurrency.map((rev) => [rev.currency, rev.revenue] as const),
      };
    }
    return summarizeCampaignQrTotals(items);
  }, [listQuery.data?.totals, items]);

  const invalidateList = () => {
    void queryClient.invalidateQueries({ queryKey: orpc.social.campaignQr.list.key() });
    void queryClient.invalidateQueries({ queryKey: orpc.crm.attribution.report.key() });
  };

  const saveMutation = useMutation({
    mutationFn: async (draft: QrFormDraft) => {
      const parsedTarget = parseTargetKey(draft.targetKey);
      if (!parsedTarget) {
        throw new Error(t('validation.targetRequired'));
      }
      const cleanName = draft.name.trim();
      if (!cleanName) {
        throw new Error(t('validation.nameRequired'));
      }
      const rawUtm = draft.utmCampaign.trim();
      const normalizedUtm = rawUtm ? normalizeCampaignQrUtm(rawUtm) : undefined;
      if (rawUtm && !normalizedUtm) {
        throw new Error(t('validation.utmInvalid'));
      }
      if (draft.id) {
        return client.social.campaignQr.update({
          id: draft.id,
          name: cleanName,
          placement: draft.placement,
          targetKind: parsedTarget.targetKind,
          targetSlug: parsedTarget.targetSlug,
          ...(normalizedUtm ? { utmCampaign: normalizedUtm } : {}),
          headline: draft.headline.trim(),
          ctaText: draft.ctaText.trim(),
        });
      }
      return client.social.campaignQr.create({
        name: cleanName,
        placement: draft.placement,
        targetKind: parsedTarget.targetKind,
        targetSlug: parsedTarget.targetSlug,
        ...(normalizedUtm ? { utmCampaign: normalizedUtm } : {}),
        headline: draft.headline.trim(),
        ctaText: draft.ctaText.trim(),
      });
    },
    onSuccess: (res) => {
      setSelectedId(res.item.id);
      setDialogOpen(false);
      setFormError(null);
      setDraftAiState(null);
      invalidateList();
    },
    onError: (err) => {
      setFormError(errorMessage(err));
    },
  });

  const archiveMutation = useMutation({
    mutationFn: (req: { id: string; archived: boolean }) => client.social.campaignQr.archive(req),
    onSuccess: () => {
      if (items.length <= 1 && offset > 0) {
        setOffset((prev) => Math.max(0, prev - pageSize));
      }
      invalidateList();
    },
  });

  const draftCopyMutation = useMutation({
    mutationFn: async (draft: QrFormDraft) => {
      const parsed = parseTargetKey(draft.targetKey);
      const targetKind: CampaignQrTargetKind = parsed?.targetKind ?? 'landing_page';
      const cleanName = draft.name.trim() || t(`placements.${draft.placement}`);
      return client.social.campaignQr.draftCopy({
        placement: draft.placement,
        targetKind,
        name: cleanName,
        offerHint: draft.offerHint.trim() || null,
        language: locale,
      });
    },
    onSuccess: (res) => {
      setDraftAiState(res.state);
      const copy = res.draft ?? res.fallback;
      setForm((prev) => ({
        ...prev,
        headline: copy.headline,
        ctaText: copy.ctaText,
      }));
    },
    onError: (err) => {
      setFormError(errorMessage(err));
    },
  });

  const openCreateDialog = () => {
    const firstTarget = targets[0];
    const defaultPlacement: CampaignQrPlacement = 'counter_standee';
    const defaultCopy = buildDeterministicCampaignQrCopy({
      placement: defaultPlacement,
      targetKind: firstTarget?.targetKind ?? 'landing_page',
      language: locale,
    });
    setForm({
      id: null,
      name: '',
      placement: defaultPlacement,
      targetKey: firstTarget ? targetKeyOf(firstTarget.targetKind, firstTarget.slug) : '',
      utmCampaign: '',
      originalUtmCampaign: '',
      headline: defaultCopy.headline,
      ctaText: defaultCopy.ctaText,
      offerHint: '',
    });
    setFormError(null);
    setDraftAiState(null);
    setDialogOpen(true);
  };

  const openEditDialog = (item: CampaignQrSummary) => {
    setForm({
      id: item.id,
      name: item.name,
      placement: item.placement,
      targetKey: targetKeyOf(item.targetKind, item.targetSlug),
      utmCampaign: item.utmCampaign,
      originalUtmCampaign: item.utmCampaign,
      headline: item.headline,
      ctaText: item.ctaText,
      offerHint: '',
    });
    setFormError(null);
    setDraftAiState(null);
    setDialogOpen(true);
  };

  const handleDownloadSvg = (item: CampaignQrSummary) => {
    const url = campaignQrPublicUrl(item.code);
    const svg = buildCampaignQrSvgMarkup(url, 512);
    if (!svg) return;
    const filename = brandFileName(`ludy-qr-${item.utmCampaign}-${item.code}.svg`);
    downloadBlob(filename, new Blob([svg], { type: 'image/svg+xml;charset=utf-8' }));
  };

  const handleDownloadPng = (item: CampaignQrSummary) => {
    const url = campaignQrPublicUrl(item.code);
    const bytes = buildCampaignQrPngBytes(url, 8);
    if (!bytes) return;
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const filename = brandFileName(`ludy-qr-${item.utmCampaign}-${item.code}.png`);
    downloadBlob(filename, new Blob([copy], { type: 'image/png' }));
  };

  const handlePrintCard = (item: CampaignQrSummary, format: CampaignQrPrintFormat) => {
    const url = campaignQrPublicUrl(item.code);
    const html = buildCampaignQrCardPrintHtml({
      brandName: org.data?.name ?? slug,
      campaignName: item.name,
      placementLabel: t(`placements.${item.placement}`),
      headline: item.headline,
      ctaText: item.ctaText,
      publicUrl: url,
      format,
      locale,
    });
    const opened = openCampaignQrPrintHtml(html);
    setPrintPopupBlocked(!opened);
  };

  const targetsByKind = useMemo(() => {
    const groups: Record<CampaignQrTargetKind, CampaignQrTargetOption[]> = {
      landing_page: [],
      bio_page: [],
      booking_page: [],
      feedback: [],
    };
    for (const opt of targets) {
      groups[opt.targetKind].push(opt);
    }
    return groups;
  }, [targets]);

  const effectiveUtmPreview = useMemo(() => {
    const typed = form.utmCampaign.trim();
    if (typed) return normalizeCampaignQrUtm(typed) ?? 'campaign';
    if (form.id && form.originalUtmCampaign) return form.originalUtmCampaign;
    return normalizeCampaignQrUtm(form.name.trim()) ?? 'campaign';
  }, [form.utmCampaign, form.id, form.originalUtmCampaign, form.name]);

  return (
    <div className="space-y-6" data-testid="social-qr-studio-page">
      <PageHeader
        title={t('pageTitle')}
        subtitle={t('subtitle')}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="outline" className="tabular-nums">
              {t('activeQuota', { count: f.number(activeCount), limit: f.number(CAMPAIGN_QR_MAX_ACTIVE) })}
            </Badge>
            <Link
              to="/$slug/reports"
              params={{ slug }}
              search={{ area: 'attribution' }}
              className="inline-flex min-h-11 items-center rounded-md border border-border bg-background px-3 text-sm font-medium text-foreground hover:bg-muted md:min-h-9"
              data-testid="qr-studio-attribution-link"
            >
              {t('openAttribution')}
            </Link>
            {canEdit && (
              <Button
                type="button"
                size="sm"
                className="min-h-11 md:min-h-9"
                disabled={activeCount >= CAMPAIGN_QR_MAX_ACTIVE || targets.length === 0}
                onClick={openCreateDialog}
                data-testid="qr-studio-create-button"
              >
                {t('newButton')}
              </Button>
            )}
          </div>
        }
      />

      {!targetsQuery.isPending && targets.length === 0 && (
        <Alert data-testid="qr-studio-no-targets-alert">
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
            <span>{t('noTargetsHint')}</span>
            <Link
              to="/$slug/social/landing-pages"
              params={{ slug }}
              className="inline-flex min-h-11 items-center font-medium text-link hover:underline md:min-h-8"
            >
              {t('openLandingPages')}
            </Link>
          </AlertDescription>
        </Alert>
      )}

      <StatStrip columns={4}>
        <StatCard label={t('stats.activeCodes')} value={f.number(activeCount)} />
        <StatCard
          label={t('stats.totalScans')}
          value={f.number(totals.totalScans)}
          hint={t('stats.scans30dHint', { count: f.number(totals.scans30d) })}
        />
        <StatCard
          label={t('stats.attributedLeads')}
          value={f.number(totals.leads)}
          hint={t('stats.wonDealsHint', { count: f.number(totals.wonDeals) })}
        />
        <StatCard
          label={t('stats.attributedRevenue')}
          value={
            totals.revenueCurrencies.length === 0 ? (
              t('dash')
            ) : (
              <div className="space-y-0.5">
                {totals.revenueCurrencies.map(([currency, amount]) => (
                  <div key={currency}>
                    <MoneyText>{f.money(amount, currency)}</MoneyText>
                  </div>
                ))}
              </div>
            )
          }
        />
      </StatStrip>

      {/* Filters */}
      <div className="flex flex-wrap items-center gap-3" role="toolbar" aria-label={t('filtersLabel')}>
        <div className="inline-flex rounded-lg border border-border bg-card p-0.5" role="group" aria-label={t('statusFilterLabel')}>
          {(['active', 'archived', 'all'] as const).map((status) => (
            <Button
              key={status}
              type="button"
              size="sm"
              variant={statusFilter === status ? 'secondary' : 'ghost'}
              aria-pressed={statusFilter === status}
              className="min-h-11 px-3 md:min-h-8"
              onClick={() => {
                setStatusFilter(status);
                setOffset(0);
              }}
              data-testid={`qr-filter-status-${status}`}
            >
              {t(`statusFilter.${status}`)}
            </Button>
          ))}
        </div>

        <NativeSelect
          aria-label={t('placementFilterLabel')}
          className="min-h-11 w-auto md:min-h-9"
          value={placementFilter}
          onChange={(e) => {
            setPlacementFilter(e.target.value as 'all' | CampaignQrPlacement);
            setOffset(0);
          }}
          data-testid="qr-filter-placement"
        >
          <NativeSelectOption value="all">{t('allPlacements')}</NativeSelectOption>
          {CAMPAIGN_QR_PLACEMENTS.map((p) => (
            <NativeSelectOption key={p} value={p}>
              {t(`placements.${p}`)}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </div>

      {listQuery.error ? (
        <ErrorText>{errorMessage(listQuery.error)}</ErrorText>
      ) : listQuery.isPending ? (
        <div className="flex items-center justify-center py-12">
          <Spinner />
        </div>
      ) : items.length === 0 ? (
        <Empty data-testid="qr-studio-empty">
          <EmptyHeader>
            <EmptyTitle>{t('emptyTitle')}</EmptyTitle>
            <EmptyDescription>{t('emptyDescription')}</EmptyDescription>
          </EmptyHeader>
          <div className="flex flex-wrap items-center justify-center gap-2">
            {offset > 0 && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="min-h-11 md:min-h-9"
                onClick={() => setOffset((prev) => Math.max(0, prev - pageSize))}
                data-testid="qr-studio-empty-prev"
              >
                {t('prevPage')}
              </Button>
            )}
            {canEdit && targets.length > 0 && (
              <Button type="button" size="sm" className="min-h-11 md:min-h-9" onClick={openCreateDialog}>
                {t('newButton')}
              </Button>
            )}
          </div>
        </Empty>
      ) : (
        <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_380px]">
          {/* QR code list */}
          <div className="space-y-3" data-testid="qr-studio-list">
            {items.map((item) => {
              const isSelected = selectedItem?.id === item.id;
              return (
                <Card
                  key={item.id}
                  className={`block p-0 transition-colors ${
                    isSelected ? 'border-primary bg-card ring-1 ring-primary/30' : 'hover:bg-muted/40'
                  }`}
                  data-testid="qr-studio-item"
                  data-code={item.code}
                >
                  <button
                    type="button"
                    aria-pressed={isSelected}
                    className="w-full min-h-11 p-4 text-left focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50 rounded-xl"
                    onClick={() => setSelectedId(item.id)}
                  >
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <h2 className="truncate text-sm font-semibold text-foreground">{item.name}</h2>
                          <Badge variant={item.status === 'active' ? 'success' : 'outline'}>
                            {t(`status.${item.status}`)}
                          </Badge>
                          <Badge variant="secondary">{t(`placements.${item.placement}`)}</Badge>
                        </div>
                        <p className="truncate text-xs text-muted-foreground">
                          {t(`targetKinds.${item.targetKind}`)} · <span className="font-mono">{item.targetPath}</span>
                        </p>
                        <p className="text-xs text-subtle-foreground">
                          <span className="font-mono">{item.publicPath}</span> · utm_campaign=
                          <span className="font-mono">{item.utmCampaign}</span>
                        </p>
                      </div>
                      <div className="flex flex-wrap items-center gap-4 text-right text-xs tabular-nums">
                        <div>
                          <div className="font-semibold text-foreground">{f.number(item.totalScans)}</div>
                          <div className="text-subtle-foreground">{t('itemMetrics.scans')}</div>
                        </div>
                        <div>
                          <div className="font-semibold text-foreground">{f.number(item.leadsCount)}</div>
                          <div className="text-subtle-foreground">{t('itemMetrics.leads')}</div>
                        </div>
                        <div>
                          <div className="font-semibold text-foreground">{f.number(item.wonDealsCount)}</div>
                          <div className="text-subtle-foreground">{t('itemMetrics.won')}</div>
                        </div>
                      </div>
                    </div>
                  </button>
                </Card>
              );
            })}
            {(offset > 0 || hasMore) && (
              <div className="flex items-center justify-end gap-2 pt-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="min-h-11 md:min-h-9"
                  disabled={offset === 0}
                  onClick={() => setOffset((prev) => Math.max(0, prev - pageSize))}
                >
                  {t('prevPage')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="min-h-11 md:min-h-9"
                  disabled={!hasMore}
                  onClick={() => setOffset((prev) => prev + pageSize)}
                >
                  {t('nextPage')}
                </Button>
              </div>
            )}
          </div>

          {/* Selected QR preview, print & download card */}
          {selectedItem && (
            <Card className="block space-y-4 self-start p-5" data-testid="qr-studio-preview-card">
              <div className="space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <Badge variant="secondary">{t(`placements.${selectedItem.placement}`)}</Badge>
                  <Badge variant={selectedItem.status === 'active' ? 'success' : 'outline'}>
                    {t(`status.${selectedItem.status}`)}
                  </Badge>
                </div>
                <h3 className="text-base font-semibold text-foreground">{selectedItem.headline}</h3>
                <p className="text-xs text-muted-foreground">{selectedItem.ctaText}</p>
              </div>

              <div className="flex justify-center py-2">
                <QrPreviewSvg
                  url={campaignQrPublicUrl(selectedItem.code)}
                  label={t('qrAriaLabel', { name: selectedItem.name })}
                />
              </div>

              {selectedItem.status === 'archived' && (
                <Alert>
                  <AlertDescription className="text-xs">{t('archivedWarning')}</AlertDescription>
                </Alert>
              )}

              <CopyField
                value={campaignQrPublicUrl(selectedItem.code)}
                label={t('shortLinkLabel')}
                copyLabel={t('copy')}
                copiedLabel={t('copied')}
                buttonClassName="max-md:min-h-11"
              />

              <div className="rounded-lg border border-border bg-muted/30 p-3 text-xs text-muted-foreground space-y-1">
                <div>
                  <span className="font-medium text-foreground">{t('destinationLabel')}: </span>
                  <span className="font-mono">{selectedItem.targetPath}</span>
                </div>
                <div>
                  <span className="font-medium text-foreground">{t('utmLabel')}: </span>
                  <span className="font-mono">
                    utm_source=qr&amp;utm_medium=offline&amp;utm_campaign={selectedItem.utmCampaign}
                  </span>
                </div>
              </div>

              <div className="space-y-2">
                <Label htmlFor="qr-print-format" className="text-xs text-muted-foreground">
                  {t('printFormatLabel')}
                </Label>
                <NativeSelect
                  id="qr-print-format"
                  className="min-h-11 w-full md:min-h-9"
                  value={printFormat}
                  onChange={(e) => setPrintFormat(e.target.value as CampaignQrPrintFormat)}
                  data-testid="qr-print-format-select"
                >
                  <NativeSelectOption value="a6">{t('printFormats.a6')}</NativeSelectOption>
                  <NativeSelectOption value="table_tent">{t('printFormats.table_tent')}</NativeSelectOption>
                </NativeSelect>
                <Button
                  type="button"
                  variant="default"
                  className="min-h-11 w-full md:min-h-9"
                  onClick={() => handlePrintCard(selectedItem, printFormat)}
                  data-testid="qr-print-card-button"
                >
                  {t('printCardButton')}
                </Button>
                {printPopupBlocked && <ErrorText>{t('printPopupBlocked')}</ErrorText>}
              </div>

              <div className="grid grid-cols-2 gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-h-11 md:min-h-9"
                  onClick={() => handleDownloadSvg(selectedItem)}
                  data-testid="qr-download-svg-button"
                >
                  {t('downloadSvg')}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-h-11 md:min-h-9"
                  onClick={() => handleDownloadPng(selectedItem)}
                  data-testid="qr-download-png-button"
                >
                  {t('downloadPng')}
                </Button>
              </div>

              {canEdit && (
                <div className="flex items-center justify-between gap-2 border-t border-border pt-3">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="min-h-11 flex-1 md:min-h-9"
                    onClick={() => openEditDialog(selectedItem)}
                    data-testid="qr-edit-button"
                  >
                    {t('editButton')}
                  </Button>
                  <Button
                    type="button"
                    variant={selectedItem.status === 'active' ? 'ghost' : 'secondary'}
                    size="sm"
                    className="min-h-11 flex-1 md:min-h-9"
                    disabled={archiveMutation.isPending}
                    onClick={() =>
                      archiveMutation.mutate({
                        id: selectedItem.id,
                        archived: selectedItem.status === 'active',
                      })
                    }
                    data-testid="qr-archive-button"
                  >
                    {selectedItem.status === 'active' ? t('archiveButton') : t('restoreButton')}
                  </Button>
                </div>
              )}

              {archiveMutation.error && <ErrorText>{errorMessage(archiveMutation.error)}</ErrorText>}
            </Card>
          )}
        </div>
      )}

      {/* Create / Edit Dialog */}
      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent
          closeLabel={tCommon('close')}
          className="max-h-[90vh] overflow-y-auto sm:max-w-lg"
          data-testid="qr-studio-dialog"
        >
          <DialogHeader>
            <DialogTitle>{form.id ? t('dialog.editTitle') : t('dialog.createTitle')}</DialogTitle>
            <DialogDescription>{t('dialog.description')}</DialogDescription>
          </DialogHeader>

          <div className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="qr-name">{t('fields.name')}</Label>
              <Input
                id="qr-name"
                value={form.name}
                maxLength={120}
                placeholder={t('fields.namePlaceholder')}
                onChange={(e) => setForm((prev) => ({ ...prev, name: e.target.value }))}
                data-testid="qr-form-name"
              />
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="qr-placement">{t('fields.placement')}</Label>
                <NativeSelect
                  id="qr-placement"
                  className="min-h-11 w-full md:min-h-9"
                  value={form.placement}
                  onChange={(e) => setForm((prev) => ({ ...prev, placement: e.target.value as CampaignQrPlacement }))}
                  data-testid="qr-form-placement"
                >
                  {CAMPAIGN_QR_PLACEMENTS.map((p) => (
                    <NativeSelectOption key={p} value={p}>
                      {t(`placements.${p}`)}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="qr-target">{t('fields.target')}</Label>
                <NativeSelect
                  id="qr-target"
                  className="min-h-11 w-full md:min-h-9"
                  value={form.targetKey}
                  onChange={(e) => setForm((prev) => ({ ...prev, targetKey: e.target.value }))}
                  data-testid="qr-form-target"
                >
                  <NativeSelectOption value="">{t('fields.targetPlaceholder')}</NativeSelectOption>
                  {(['landing_page', 'bio_page', 'booking_page', 'feedback'] as const).map((kind) =>
                    targetsByKind[kind].length > 0 ? (
                      <optgroup key={kind} label={t(`targetKinds.${kind}`)}>
                        {targetsByKind[kind].map((opt) => (
                          <option key={targetKeyOf(opt.targetKind, opt.slug)} value={targetKeyOf(opt.targetKind, opt.slug)}>
                            {opt.title} ({opt.path})
                          </option>
                        ))}
                      </optgroup>
                    ) : null,
                  )}
                </NativeSelect>
              </div>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="qr-utm">{t('fields.utmCampaign')}</Label>
              <Input
                id="qr-utm"
                value={form.utmCampaign}
                maxLength={80}
                placeholder={effectiveUtmPreview}
                onChange={(e) => setForm((prev) => ({ ...prev, utmCampaign: e.target.value }))}
                data-testid="qr-form-utm"
              />
              <p className="text-xs text-subtle-foreground">
                {t('fields.utmHint', { utm: effectiveUtmPreview })}
              </p>
            </div>

            {/* Print card copy with optional Uy draft button (no coworker chat UI) */}
            <div className="space-y-3 rounded-lg border border-border bg-muted/20 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-semibold text-foreground">{t('fields.printCopyHeading')}</span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-h-11 md:min-h-8"
                  loading={draftCopyMutation.isPending}
                  disabled={draftCopyMutation.isPending}
                  onClick={() => draftCopyMutation.mutate(form)}
                  data-testid="qr-form-draft-copy-button"
                >
                  {t('fields.draftCopyButton')}
                </Button>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="qr-offer-hint" className="text-xs">
                  {t('fields.offerHint')}
                </Label>
                <Input
                  id="qr-offer-hint"
                  value={form.offerHint}
                  maxLength={200}
                  placeholder={t('fields.offerHintPlaceholder')}
                  onChange={(e) => setForm((prev) => ({ ...prev, offerHint: e.target.value }))}
                  data-testid="qr-form-offer-hint"
                />
              </div>

              {draftAiState && (
                <p className="text-xs text-subtle-foreground" role="status" data-testid="qr-form-draft-state">
                  {t(`aiState.${draftAiState}`)}
                </p>
              )}

              <div className="space-y-1.5">
                <Label htmlFor="qr-headline">{t('fields.headline')}</Label>
                <Input
                  id="qr-headline"
                  value={form.headline}
                  maxLength={120}
                  placeholder={t('fields.headlinePlaceholder')}
                  onChange={(e) => setForm((prev) => ({ ...prev, headline: e.target.value }))}
                  data-testid="qr-form-headline"
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="qr-cta">{t('fields.ctaText')}</Label>
                <Input
                  id="qr-cta"
                  value={form.ctaText}
                  maxLength={80}
                  placeholder={t('fields.ctaPlaceholder')}
                  onChange={(e) => setForm((prev) => ({ ...prev, ctaText: e.target.value }))}
                  data-testid="qr-form-cta"
                />
              </div>
            </div>

            {formError && <ErrorText>{formError}</ErrorText>}
          </div>

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              className="min-h-11 md:min-h-9"
              onClick={() => setDialogOpen(false)}
            >
              {t('dialog.cancel')}
            </Button>
            <Button
              type="button"
              className="min-h-11 md:min-h-9"
              loading={saveMutation.isPending}
              disabled={saveMutation.isPending}
              onClick={() => saveMutation.mutate(form)}
              data-testid="qr-form-submit"
            >
              {form.id ? t('dialog.save') : t('dialog.create')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
