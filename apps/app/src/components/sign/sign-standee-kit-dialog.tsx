// SPDX-License-Identifier: AGPL-3.0-only
// Offline Counter, Branch & Campaign QR Standee Kit dialog for self-serve signing links.
// Renders an offline SVG QR preview, exports PNG/SVG, and opens a popup-safe printable A5/A4/2-up/4-up standee.
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Textarea } from '@ludy/ui/components/textarea';
import { safeQrSvgPath } from '../../lib/qr-svg.ts';
import {
  STANDEE_MAX_BRANCHES,
  buildStandeePrintHtml,
  buildStandeeQrSvgMarkup,
  buildStandeeTargetUrl,
  parseBranchLabels,
  sanitizeAccentColor,
  sanitizeCampaignSlug,
  sanitizeDisplayUrl,
  type StandeeCardData,
  type StandeeLayout,
} from '../../lib/sign-standee-kit.ts';
import { downloadQrSvgAsPng } from '../../lib/sign-zalo-handoff.ts';
import { toast } from '../../lib/toast.ts';
import { SIGN_QR_QUIET_ZONE } from './sign-qr-modal.tsx';

type StandeeLinkSource = 'direct' | 'public_hub';

export interface SignStandeeKitDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  templateTitle: string;
  orgName?: string | null | undefined;
  accentColor?: string | null | undefined;
  publicHubUrl: string | null;
  freshDirectUrl: string | null;
  defaultSource?: StandeeLinkSource | undefined;
  initialLayout?: StandeeLayout | undefined;
}

function resolveInitialSource(
  freshDirectUrl: string | null,
  publicHubUrl: string | null,
  defaultSource?: StandeeLinkSource,
): StandeeLinkSource {
  if (defaultSource === 'direct' && freshDirectUrl) return 'direct';
  if (defaultSource === 'public_hub' && publicHubUrl) return 'public_hub';
  return freshDirectUrl ? 'direct' : 'public_hub';
}

function isBatchLayout(layout: StandeeLayout): boolean {
  return layout === 'sheet-2up' || layout === 'sheet-4up';
}

export function SignStandeeKitDialog({
  open,
  onOpenChange,
  templateTitle,
  orgName,
  accentColor,
  publicHubUrl,
  freshDirectUrl,
  defaultSource,
  initialLayout = 'a5',
}: SignStandeeKitDialogProps) {
  const t = useTranslations('sign.standeeKit');
  const common = useTranslations('common');
  const locale = useLocale();
  const resolvedLocale: 'vi' | 'en' = locale === 'en' ? 'en' : 'vi';

  const sourceSelectId = useId();
  const layoutSelectId = useId();
  const branchInputId = useId();
  const batchTextareaId = useId();
  const ctaInputId = useId();
  const footerInputId = useId();
  const qrSvgRef = useRef<SVGSVGElement | null>(null);

  const hasDirect = Boolean(freshDirectUrl);
  const hasPublicHub = Boolean(publicHubUrl);

  const [linkSource, setLinkSource] = useState<StandeeLinkSource>(() =>
    resolveInitialSource(freshDirectUrl, publicHubUrl, defaultSource),
  );
  const [layout, setLayout] = useState<StandeeLayout>(initialLayout);
  const [branchLabel, setBranchLabel] = useState('');
  const [batchText, setBatchText] = useState('');
  const [ctaLine, setCtaLine] = useState('');
  const [footerNote, setFooterNote] = useState('');
  const [exportingPng, setExportingPng] = useState(false);

  useEffect(() => {
    setLinkSource((prev) => {
      if (prev === 'direct' && !freshDirectUrl && publicHubUrl) return 'public_hub';
      if (prev === 'public_hub' && !publicHubUrl && freshDirectUrl) return 'direct';
      return prev;
    });
  }, [freshDirectUrl, publicHubUrl]);

  const effectiveSource: StandeeLinkSource =
    linkSource === 'direct' && freshDirectUrl
      ? 'direct'
      : linkSource === 'public_hub' && publicHubUrl
        ? 'public_hub'
        : freshDirectUrl
          ? 'direct'
          : 'public_hub';

  const activeBaseUrl = effectiveSource === 'direct' ? (freshDirectUrl ?? '') : (publicHubUrl ?? '');
  const safeAccent = sanitizeAccentColor(accentColor);
  const batchMode = isBatchLayout(layout);

  const batchBranches = useMemo(
    () => parseBranchLabels(batchText, STANDEE_MAX_BRANCHES),
    [batchText],
  );

  const previewBranchLabel = batchMode ? (batchBranches[0] ?? '') : branchLabel.trim();
  const previewSlug = useMemo(() => sanitizeCampaignSlug(previewBranchLabel), [previewBranchLabel]);
  const previewTargetUrl = useMemo(
    () => buildStandeeTargetUrl(activeBaseUrl, previewBranchLabel),
    [activeBaseUrl, previewBranchLabel],
  );
  const previewDisplayUrl = useMemo(() => sanitizeDisplayUrl(previewTargetUrl), [previewTargetUrl]);
  const previewQr = useMemo(
    () => (open && previewTargetUrl ? safeQrSvgPath(previewTargetUrl, SIGN_QR_QUIET_ZONE) : null),
    [open, previewTargetUrl],
  );

  if (!open) return null;

  const fileSlug =
    sanitizeCampaignSlug(previewBranchLabel || templateTitle) || 'ludy-standee';

  const handleDownloadPng = async () => {
    if (!previewQr?.ok || exportingPng) return;
    setExportingPng(true);
    try {
      const viewBox = qrSvgRef.current?.getAttribute('viewBox') || previewQr.viewBox;
      const ok = await downloadQrSvgAsPng({
        viewBox,
        pathD: previewQr.d,
        filename: `ludy-qr-${fileSlug}.png`,
      });
      if (ok) {
        toast(t('downloadPngSuccessToast'), 'success');
      } else {
        toast(t('downloadPngFailedToast'), 'error');
      }
    } finally {
      setExportingPng(false);
    }
  };

  const handleDownloadSvg = () => {
    if (!previewQr?.ok || typeof document === 'undefined' || typeof URL === 'undefined') return;
    const svgMarkup = buildStandeeQrSvgMarkup({
      viewBox: previewQr.viewBox,
      pathD: previewQr.d,
    });
    const blob = new Blob([svgMarkup], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `ludy-qr-${fileSlug}.svg`;
    anchor.style.display = 'none';
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => {
      URL.revokeObjectURL(url);
    }, 1000);
    toast(t('downloadSvgSuccessToast'), 'success');
  };

  const handlePrintStandee = () => {
    if (!activeBaseUrl || typeof window === 'undefined' || typeof URL === 'undefined') return;
    if (batchMode && batchBranches.length === 0) return;
    const labels: string[] = batchMode ? batchBranches : [branchLabel.trim()];

    const cards: StandeeCardData[] = [];
    for (const label of labels) {
      const targetUrl = buildStandeeTargetUrl(activeBaseUrl, label);
      const qr = safeQrSvgPath(targetUrl, SIGN_QR_QUIET_ZONE);
      if (!qr.ok) {
        toast(t('qrTooLongError'), 'error');
        return;
      }
      cards.push({
        branchLabel: label || null,
        headline: templateTitle,
        ctaLine: ctaLine.trim() || t('defaultCta'),
        targetUrl,
        qrSvgPath: qr.d,
        qrViewBoxSize: qr.size,
      });
    }

    const html = buildStandeePrintHtml({
      orgName,
      templateTitle,
      accentColor: safeAccent,
      layout,
      locale: resolvedLocale,
      cards,
      footerNote: footerNote.trim() || null,
    });

    const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const win = window.open('', '_blank');
    if (win) {
      try {
        win.opener = null;
      } catch {
        // Ignore when opener is read-only in restricted environments.
      }
      win.location.replace(url);
      setTimeout(() => {
        URL.revokeObjectURL(url);
      }, 60_000);
      toast(t('printOpenedToast'), 'success');
      return;
    }

    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `ludy-standee-${layout}-${fileSlug}.html`;
    anchor.style.display = 'none';
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => {
      URL.revokeObjectURL(url);
    }, 1000);
    toast(t('printFallbackDownloadedToast'), 'success');
  };

  const batchEmpty = batchMode && batchBranches.length === 0;
  const previewCardCount = batchMode ? batchBranches.length : 1;
  const actionsDisabled = !previewQr?.ok;
  const printDisabled = actionsDisabled || batchEmpty;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl"
        closeLabel={common('close')}
        data-testid="sign-standee-kit-dialog"
      >
        <DialogHeader>
          <DialogTitle>{t('title')}</DialogTitle>
          <DialogDescription>{t('description')}</DialogDescription>
        </DialogHeader>

        <div className="grid gap-4 md:grid-cols-[minmax(0,1fr)_minmax(220px,260px)]">
          <div className="space-y-3">
            {hasDirect && hasPublicHub ? (
              <div className="space-y-1.5">
                <Label htmlFor={sourceSelectId}>{t('linkSourceLabel')}</Label>
                <NativeSelect
                  id={sourceSelectId}
                  className="w-full"
                  value={effectiveSource}
                  onChange={(e) => setLinkSource(e.target.value === 'public_hub' ? 'public_hub' : 'direct')}
                  data-testid="sign-standee-source-select"
                >
                  <NativeSelectOption value="direct">{t('sourceDirectOption')}</NativeSelectOption>
                  <NativeSelectOption value="public_hub">{t('sourcePublicHubOption')}</NativeSelectOption>
                </NativeSelect>
              </div>
            ) : (
              <div className="space-y-1.5">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant="secondary" data-testid="sign-standee-source-badge">
                    {effectiveSource === 'direct' ? t('sourceDirectBadge') : t('sourcePublicHubBadge')}
                  </Badge>
                </div>
                {effectiveSource === 'public_hub' && !hasDirect ? (
                  <Alert data-testid="sign-standee-public-hub-hint">
                    <AlertDescription className="text-xs">{t('publicHubOnlyHint')}</AlertDescription>
                  </Alert>
                ) : null}
              </div>
            )}

            <div className="space-y-1.5">
              <Label htmlFor={layoutSelectId}>{t('layoutLabel')}</Label>
              <NativeSelect
                id={layoutSelectId}
                className="w-full"
                value={layout}
                onChange={(e) => {
                  const val = e.target.value;
                  if (val === 'a5' || val === 'a4' || val === 'sheet-2up' || val === 'sheet-4up') {
                    setLayout(val);
                  }
                }}
                data-testid="sign-standee-layout-select"
              >
                <NativeSelectOption value="a5">{t('layoutA5')}</NativeSelectOption>
                <NativeSelectOption value="a4">{t('layoutA4')}</NativeSelectOption>
                <NativeSelectOption value="sheet-2up">{t('layout2Up')}</NativeSelectOption>
                <NativeSelectOption value="sheet-4up">{t('layout4Up')}</NativeSelectOption>
              </NativeSelect>
            </div>

            {batchMode ? (
              <div className="space-y-1.5">
                <Label htmlFor={batchTextareaId}>{t('batchLabel')}</Label>
                <Textarea
                  id={batchTextareaId}
                  rows={4}
                  value={batchText}
                  onChange={(e) => setBatchText(e.target.value)}
                  placeholder={t('batchPlaceholder')}
                  data-testid="sign-standee-batch-textarea"
                />
                <p className="text-xs text-muted-foreground">
                  {t('batchCount', {
                    count: String(batchBranches.length),
                    max: String(STANDEE_MAX_BRANCHES),
                  })}
                </p>
              </div>
            ) : (
              <div className="space-y-1.5">
                <Label htmlFor={branchInputId}>{t('branchLabel')}</Label>
                <Input
                  id={branchInputId}
                  value={branchLabel}
                  onChange={(e) => setBranchLabel(e.target.value)}
                  placeholder={t('branchPlaceholder')}
                  data-testid="sign-standee-branch-input"
                />
                {previewSlug ? (
                  <p className="text-xs text-muted-foreground" data-testid="sign-standee-campaign-slug">
                    {t('campaignTagPreview', { slug: previewSlug })}
                  </p>
                ) : null}
              </div>
            )}

            <div className="space-y-1.5">
              <Label htmlFor={ctaInputId}>{t('ctaLabel')}</Label>
              <Input
                id={ctaInputId}
                value={ctaLine}
                onChange={(e) => setCtaLine(e.target.value)}
                placeholder={t('ctaPlaceholder')}
                data-testid="sign-standee-cta-input"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={footerInputId}>{t('footerNoteLabel')}</Label>
              <Input
                id={footerInputId}
                value={footerNote}
                onChange={(e) => setFooterNote(e.target.value)}
                placeholder={t('footerNotePlaceholder')}
                data-testid="sign-standee-footer-input"
              />
            </div>
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs font-medium text-foreground">{t('previewHeading')}</p>
              {batchMode ? (
                <Badge variant="outline" data-testid="sign-standee-preview-count">
                  {t('previewCardsBadge', { count: String(previewCardCount) })}
                </Badge>
              ) : null}
            </div>

            <div
              className="overflow-hidden rounded-xl border border-border bg-card text-center shadow-xs"
              data-testid="sign-standee-preview-card"
            >
              <div className="h-2 w-full" style={{ backgroundColor: safeAccent }} aria-hidden="true" />
              <div className="space-y-2.5 p-3.5">
                <div className="space-y-1">
                  <p className="text-xs font-semibold text-foreground">
                    {orgName?.trim() || 'Ludy'}
                  </p>
                  {previewBranchLabel ? (
                    <Badge variant="outline">{previewBranchLabel}</Badge>
                  ) : null}
                </div>

                <p className="line-clamp-2 text-sm font-semibold text-foreground">{templateTitle}</p>
                <p className="text-xs text-muted-foreground">{ctaLine.trim() || t('defaultCta')}</p>

                {previewQr?.ok ? (
                  <div
                    className="mx-auto flex w-fit items-center justify-center rounded-lg border-2 bg-image-surface p-2 text-foreground dark:text-background"
                    style={{ borderColor: safeAccent }}
                  >
                    <svg
                      ref={qrSvgRef}
                      viewBox={previewQr.viewBox}
                      className="h-40 w-40"
                      role="img"
                      aria-label={t('previewQrAria', { title: templateTitle })}
                      shapeRendering="crispEdges"
                      data-testid="sign-standee-preview-svg"
                    >
                      <path d={previewQr.d} fill="currentColor" />
                    </svg>
                  </div>
                ) : (
                  <Alert variant="destructive" data-testid="sign-standee-qr-error">
                    <AlertDescription className="text-xs">{t('qrTooLongError')}</AlertDescription>
                  </Alert>
                )}

                {previewDisplayUrl ? (
                  <p
                    className="break-all text-xs font-medium text-muted-foreground"
                    data-testid="sign-standee-display-url"
                  >
                    {previewDisplayUrl}
                  </p>
                ) : null}
              </div>
            </div>

            <p className="text-xs text-muted-foreground">{t('previewSafeUrlHint')}</p>
          </div>
        </div>

        <DialogFooter className="flex flex-wrap gap-2 sm:justify-end">
          <Button
            type="button"
            variant="outline"
            className="max-md:min-h-11"
            disabled={actionsDisabled || exportingPng}
            loading={exportingPng}
            onClick={() => void handleDownloadPng()}
            data-testid="sign-standee-download-png-btn"
          >
            {t('downloadPngButton')}
          </Button>
          <Button
            type="button"
            variant="outline"
            className="max-md:min-h-11"
            disabled={actionsDisabled}
            onClick={handleDownloadSvg}
            data-testid="sign-standee-download-svg-btn"
          >
            {t('downloadSvgButton')}
          </Button>
          <Button
            type="button"
            className="max-md:min-h-11"
            disabled={printDisabled}
            onClick={handlePrintStandee}
            data-testid="sign-standee-print-btn"
          >
            {t('printButton')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
