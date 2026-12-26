// SPDX-License-Identifier: AGPL-3.0-only
// Printable A6 / thermal-friendly QR Warranty Sticker Dialog (Wave 37C Slice 2, #11968).
// Uses pure SVG path QR rendering via safeQrSvgPath (no raw HTML injection, zero external packages).
// Strictly omits internal retention amounts/notes and never logs or exposes raw portal tokens in DOM attributes.
import { useEffect, useId, useMemo, useState } from 'react';
import { useTranslations } from 'use-intl';
import type { ProjectPortalLinkItem, ProjectWarrantyItem } from '@ludy/kernel-contract';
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
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { useFormat } from '../../i18n/provider.tsx';
import { usePrintInLight } from '../../lib/print.ts';
import {
  deriveWarrantyDisplayState,
  normalizeWarrantyStickerPortalUrl,
  plainWarrantyCoveragePreview,
  warrantyStateBadgeVariant,
} from '../../lib/project-snags-warranty.ts';
import { safeQrSvgPath } from '../../lib/qr-svg.ts';

export interface ProjectWarrantyQrStickerDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectName: string;
  warranty: ProjectWarrantyItem;
  portalLinks?: readonly ProjectPortalLinkItem[] | undefined;
  portalLinksLoading?: boolean | undefined;
  portalLinksError?: boolean | undefined;
  initialPortalUrl?: string | undefined;
  onOpenPortalTab?: (() => void) | undefined;
  onPrint?: (() => void) | undefined;
}

function ProjectWarrantyQrStickerDialogContent({
  onOpenChange,
  projectName,
  warranty,
  portalLinks = [],
  portalLinksLoading = false,
  portalLinksError = false,
  initialPortalUrl = '',
  onOpenPortalTab,
  onPrint,
}: Omit<ProjectWarrantyQrStickerDialogProps, 'open'>) {
  const t = useTranslations('projects.snagsWarranty');
  const tc = useTranslations('common');
  const f = useFormat();
  usePrintInLight();

  const portalUrlInputId = useId();
  const [portalUrlDraft, setPortalUrlDraft] = useState(initialPortalUrl);

  useEffect(() => {
    setPortalUrlDraft(initialPortalUrl);
  }, [initialPortalUrl, warranty.id]);

  const livePortalLinks = useMemo(
    () => portalLinks.filter((link) => link.state === 'live'),
    [portalLinks],
  );
  const hasLivePortalLink = livePortalLinks.length > 0;
  const hasWarrantyEnabledLink = livePortalLinks.some((link) => Boolean(link.showWarrantyCard));

  const normalizedUrl = useMemo(
    () => normalizeWarrantyStickerPortalUrl(portalUrlDraft),
    [portalUrlDraft],
  );
  const qr = useMemo(() => {
    if (!normalizedUrl) return null;
    const res = safeQrSvgPath(normalizedUrl, 4);
    return res.ok ? res : null;
  }, [normalizedUrl]);
  const urlInvalid = portalUrlDraft.trim().length > 0 && normalizedUrl === null;

  const { state: displayState } = useMemo(
    () => deriveWarrantyDisplayState(warranty),
    [warranty],
  );
  const coverageSummary = useMemo(
    () => plainWarrantyCoveragePreview(warranty.scopeMd, 220),
    [warranty.scopeMd],
  );

  const handlePrint = () => {
    if (!qr) return;
    if (onPrint) {
      onPrint();
      return;
    }
    if (typeof window !== 'undefined' && typeof window.print === 'function') {
      window.print();
    }
  };

  return (
    <Dialog open={true} onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={tc('close')}
        className="max-h-[90dvh] sm:max-w-lg overflow-y-auto print:static print:max-h-none print:max-w-none print:translate-x-0 print:translate-y-0 print:overflow-visible print:border-0 print:p-0 print:shadow-none print:ring-0"
        data-testid="warranty-qr-sticker-dialog"
      >
        <DialogHeader className="print:hidden">
          <DialogTitle>{t('qrSticker.title')}</DialogTitle>
          <DialogDescription>{t('qrSticker.description')}</DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="space-y-2 print:hidden">
            {portalLinksLoading ? null : portalLinksError ? (
              <Alert
                className="border-warning/40 bg-warning/10"
                data-testid="warranty-qr-portal-links-error-alert"
              >
                <AlertDescription className="text-xs">
                  {t('qrSticker.portalLinksLoadError')}
                </AlertDescription>
              </Alert>
            ) : !hasLivePortalLink ? (
              <Alert data-testid="warranty-qr-no-portal-link-alert">
                <AlertDescription className="space-y-2 text-xs">
                  <p>{t('qrSticker.noPortalLinkGuidance')}</p>
                  {onOpenPortalTab && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="min-h-11"
                      data-testid="warranty-qr-open-portal-tab-btn"
                      onClick={() => {
                        onOpenChange(false);
                        onOpenPortalTab();
                      }}
                    >
                      <ProjectIcon name="externalLink" className="mr-1.5 size-4" />
                      {t('qrSticker.openPortalTabBtn')}
                    </Button>
                  )}
                </AlertDescription>
              </Alert>
            ) : !hasWarrantyEnabledLink ? (
              <Alert className="border-warning/40 bg-warning/10" data-testid="warranty-qr-warranty-off-alert">
                <AlertDescription className="space-y-2 text-xs">
                  <p>{t('qrSticker.enableWarrantyCardHint')}</p>
                  {onOpenPortalTab && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="min-h-11"
                      data-testid="warranty-qr-open-portal-tab-btn"
                      onClick={() => {
                        onOpenChange(false);
                        onOpenPortalTab();
                      }}
                    >
                      <ProjectIcon name="externalLink" className="mr-1.5 size-4" />
                      {t('qrSticker.openPortalTabBtn')}
                    </Button>
                  )}
                </AlertDescription>
              </Alert>
            ) : null}

            <div className="space-y-1.5">
              <Label htmlFor={portalUrlInputId}>{t('qrSticker.portalUrlLabel')}</Label>
              <Input
                id={portalUrlInputId}
                type="url"
                autoComplete="off"
                spellCheck={false}
                value={portalUrlDraft}
                onChange={(e) => setPortalUrlDraft(e.target.value)}
                placeholder={t('qrSticker.portalUrlPlaceholder')}
                aria-invalid={urlInvalid ? 'true' : undefined}
                className="min-h-11 font-mono text-xs"
                data-testid="warranty-qr-portal-url-input"
              />
              <p className="text-xs text-muted-foreground">{t('qrSticker.portalUrlHint')}</p>
              {urlInvalid && (
                <p className="text-xs text-destructive" role="alert" data-testid="warranty-qr-url-error">
                  {t('qrSticker.portalUrlInvalid')}
                </p>
              )}
            </div>
          </div>

          {/* Printable A6 / thermal-friendly warranty sticker card */}
          <article
            aria-label={t('qrSticker.cardAria', { code: warranty.code })}
            data-testid="warranty-qr-sticker-card"
            className="warranty-sticker-print-sheet mx-auto w-full max-w-[105mm] rounded-xl border-2 border-border bg-card p-5 text-foreground shadow-xs print:mx-0 print:max-w-[105mm] print:break-inside-avoid print:rounded-none print:border print:border-foreground print:bg-background print:shadow-none"
          >
            <header className="space-y-1 border-b border-border pb-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-mono text-xs font-semibold tracking-wide text-muted-foreground">
                  {warranty.code}
                </span>
                <Badge variant={warrantyStateBadgeVariant(displayState)}>
                  {t(`warranty.displayStatus.${displayState}`)}
                </Badge>
              </div>
              <h3 className="break-words text-base font-bold leading-snug text-foreground">
                {warranty.title}
              </h3>
              <p className="break-words text-xs font-medium text-muted-foreground">{projectName}</p>
            </header>

            <div className="mt-4 flex flex-col items-center gap-4 sm:flex-row sm:items-start print:flex-row print:items-start">
              <div className="flex shrink-0 flex-col items-center gap-1.5">
                {qr ? (
                  <div
                    className="rounded-lg border border-border bg-background p-2 text-foreground"
                    data-testid="warranty-qr-svg-wrap"
                  >
                    <svg
                      role="img"
                      aria-label={t('qrSticker.qrAria', { code: warranty.code })}
                      viewBox={qr.viewBox}
                      className="size-36 print:size-32"
                      shapeRendering="crispEdges"
                      data-testid="warranty-qr-svg"
                    >
                      <path d={qr.d} fill="currentColor" />
                    </svg>
                  </div>
                ) : (
                  <div
                    className="flex size-36 items-center justify-center rounded-lg border border-dashed border-border bg-muted/30 p-3 text-center text-xs text-muted-foreground"
                    data-testid="warranty-qr-placeholder"
                  >
                    {t('qrSticker.qrMissingPlaceholder')}
                  </div>
                )}
                <span className="text-center text-xs font-medium text-muted-foreground">
                  {t('qrSticker.scanHint')}
                </span>
              </div>

              <dl className="min-w-0 flex-1 space-y-2 text-xs">
                <div>
                  <dt className="text-muted-foreground">{t('qrSticker.periodLabel')}</dt>
                  <dd className="font-semibold text-foreground tabular-nums">
                    {f.date(warranty.warrantyStartOn)} - {f.date(warranty.warrantyEndOn)}
                  </dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">{t('qrSticker.slaLabel')}</dt>
                  <dd className="font-medium text-foreground tabular-nums">
                    {t('warranty.slaResponseShort', { hours: String(warranty.slaResponseHours) })}
                    {warranty.slaResolutionHours !== null
                      ? ` · ${t('warranty.slaResolutionShort', { hours: String(warranty.slaResolutionHours) })}`
                      : ''}
                  </dd>
                </div>
                {coverageSummary && (
                  <div>
                    <dt className="text-muted-foreground">{t('qrSticker.coverageLabel')}</dt>
                    <dd className="break-words text-foreground">{coverageSummary}</dd>
                  </div>
                )}
              </dl>
            </div>
          </article>
        </div>

        <DialogFooter className="print:hidden">
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            onClick={() => onOpenChange(false)}
            data-testid="warranty-qr-close-btn"
          >
            {tc('close')}
          </Button>
          <Button
            type="button"
            className="min-h-11"
            disabled={!qr}
            onClick={handlePrint}
            data-testid="warranty-qr-print-btn"
          >
            <ProjectIcon name="file" className="mr-1.5 size-4" />
            {t('qrSticker.printBtn')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Lazy-mounted QR Warranty Sticker dialog: mounts nothing while closed.
 */
export function ProjectWarrantyQrStickerDialog({
  open,
  ...rest
}: ProjectWarrantyQrStickerDialogProps) {
  if (!open) return null;
  return <ProjectWarrantyQrStickerDialogContent {...rest} />;
}
