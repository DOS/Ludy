// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 44B Slice 2: Safe authenticated preview modal for Drawing Revisions.
// Renders raster images (PNG/JPEG/WebP) via URL.createObjectURL with guaranteed
// URL.revokeObjectURL cleanup on close/revision change/unmount, and renders PDFs
// onto a sandbox-safe <canvas> via Ludy's pure-JS pdf.js helper (sign-pdf.ts),
// fully compliant with CSP object-src 'none' and zero raw HTML / iframe / embed.
import { useEffect, useRef, useState } from 'react';
import type { ProjectDrawingRevisionItem } from '@ludy/kernel-contract';
import { useTranslations } from 'use-intl';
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
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { useFormat } from '../../i18n/provider.tsx';
import { errorMessage } from '../../lib/api.ts';
import {
  drawingMimeShortLabel,
  drawingRevisionStatusBadgeVariant,
  fetchProjectDrawingRevisionBlob,
  isDrawingImageMime,
  isDrawingPdfMime,
  shortSha256,
  type AuthenticatedDrawingApiFetch,
} from '../../lib/project-drawings.ts';
import type { PdfDocumentHandle } from '../../lib/sign-pdf.ts';
import { ErrorText } from '../ui.tsx';

export interface ProjectDrawingPreviewDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  drawingNumber: string;
  drawingTitle: string;
  revision: ProjectDrawingRevisionItem | null;
  orgSlug: string;
  onDownload: (revision: ProjectDrawingRevisionItem, cachedBlob?: Blob | null) => void;
  downloading: boolean;
  doApiFetch?: AuthenticatedDrawingApiFetch | undefined;
}

const PDF_RENDER_SCALE = 1.35;

export function ProjectDrawingPreviewDialog({
  open,
  onOpenChange,
  drawingNumber,
  drawingTitle,
  revision,
  orgSlug,
  onDownload,
  downloading,
  doApiFetch,
}: ProjectDrawingPreviewDialogProps) {
  const t = useTranslations('projects.drawings');
  const f = useFormat();
  const pdfCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const objectUrlRef = useRef<string | null>(null);

  const [blob, setBlob] = useState<Blob | null>(null);
  const [imageUrl, setImageUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [pdfDoc, setPdfDoc] = useState<PdfDocumentHandle | null>(null);
  const [pdfPage, setPdfPage] = useState(1);
  const [pdfDocFailed, setPdfDocFailed] = useState(false);
  const [pdfPageFailed, setPdfPageFailed] = useState(false);
  const [pdfRendering, setPdfRendering] = useState(false);

  const isImage = revision ? isDrawingImageMime(revision.mimeType) : false;
  const isPdf = revision ? isDrawingPdfMime(revision.mimeType) : false;

  const revokeCurrentImageUrl = () => {
    if (objectUrlRef.current) {
      URL.revokeObjectURL(objectUrlRef.current);
      objectUrlRef.current = null;
    }
    setImageUrl(null);
  };

  // Fetch authenticated revision blob when dialog opens for a revision, and clean up strictly on close/unmount.
  useEffect(() => {
    if (!open || !revision) {
      revokeCurrentImageUrl();
      setBlob(null);
      setLoadError(null);
      setLoading(false);
      setPdfPage(1);
      setPdfDocFailed(false);
      setPdfPageFailed(false);
      return;
    }

    const controller = new AbortController();
    let cancelled = false;
    revokeCurrentImageUrl();
    setBlob(null);
    setLoadError(null);
    setLoading(true);
    setPdfPage(1);
    setPdfDocFailed(false);
    setPdfPageFailed(false);

    void fetchProjectDrawingRevisionBlob({
      revisionId: revision.id,
      orgSlug,
      signal: controller.signal,
      doApiFetch,
    })
      .then((fetched) => {
        if (cancelled || controller.signal.aborted) return;
        setBlob(fetched);
        if (isDrawingImageMime(revision.mimeType)) {
          const nextUrl = URL.createObjectURL(fetched);
          objectUrlRef.current = nextUrl;
          setImageUrl(nextUrl);
        }
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (cancelled || controller.signal.aborted) return;
        setLoadError(errorMessage(err) || t('errors.previewLoadFailed'));
        setLoading(false);
      });

    return () => {
      cancelled = true;
      controller.abort();
      if (objectUrlRef.current) {
        URL.revokeObjectURL(objectUrlRef.current);
        objectUrlRef.current = null;
      }
    };
  }, [open, revision, orgSlug, doApiFetch, t]);

  // Load PDF bytes through Ludy's CSP-safe pure-JS pdf.js helper.
  useEffect(() => {
    if (!open || !isPdf || !blob || !revision) {
      setPdfDoc(null);
      setPdfDocFailed(false);
      setPdfPageFailed(false);
      return;
    }

    let cancelled = false;
    let activeHandle: PdfDocumentHandle | null = null;
    setPdfDocFailed(false);
    setPdfPageFailed(false);

    void blob
      .arrayBuffer()
      .then(async (buffer) => {
        if (cancelled) return;
        const { loadPdfDocument } = await import('../../lib/sign-pdf.ts');
        if (cancelled) return;
        const handle = await loadPdfDocument(new Uint8Array(buffer));
        if (cancelled) {
          void handle.destroy();
          return;
        }
        activeHandle = handle;
        setPdfDoc(handle);
      })
      .catch(() => {
        if (cancelled) return;
        setPdfDoc(null);
        setPdfDocFailed(true);
      });

    return () => {
      cancelled = true;
      setPdfDoc(null);
      if (activeHandle) {
        void activeHandle.destroy();
        activeHandle = null;
      }
    };
  }, [open, isPdf, blob, revision]);

  // Render active PDF page onto canvas.
  useEffect(() => {
    if (!open || !isPdf || !pdfDoc) return;
    const canvas = pdfCanvasRef.current;
    if (!canvas) return;
    const totalPages = Math.max(1, pdfDoc.pageCount);
    const clampedPage = Math.min(Math.max(1, pdfPage), totalPages);
    const controller = new AbortController();
    let cancelled = false;
    setPdfPageFailed(false);
    setPdfRendering(true);

    void pdfDoc
      .renderPage(clampedPage, canvas, PDF_RENDER_SCALE, controller.signal)
      .then(() => {
        if (cancelled || controller.signal.aborted) return;
        canvas.style.width = '';
        canvas.style.height = '';
        setPdfRendering(false);
      })
      .catch(() => {
        if (cancelled || controller.signal.aborted) return;
        setPdfRendering(false);
        setPdfPageFailed(true);
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [open, isPdf, pdfDoc, pdfPage]);

  const totalPages = Math.max(1, pdfDoc?.pageCount ?? 1);
  const clampedPage = Math.min(Math.max(1, pdfPage), totalPages);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-h-[90vh] sm:max-w-4xl overflow-y-auto"
        closeLabel={t('actions.close')}
        data-testid="drawing-preview-dialog"
      >
        <DialogHeader>
          <DialogTitle className="flex flex-wrap items-center gap-2 pr-6">
            <Badge variant="outline" className="font-mono text-xs">
              {drawingNumber}
            </Badge>
            {revision && (
              <Badge variant={drawingRevisionStatusBadgeVariant(revision.status)}>
                {revision.revisionCode}
              </Badge>
            )}
            <span className="break-words">{drawingTitle}</span>
          </DialogTitle>
          {revision && (
            <DialogDescription className="flex flex-wrap items-center gap-2 text-xs">
              <span className="break-all font-medium text-foreground">{revision.filename}</span>
              <span>{drawingMimeShortLabel(revision.mimeType)}</span>
              <span className="tabular-nums">{f.fileSize(revision.byteSize)}</span>
              <span className="font-mono">SHA-256: {shortSha256(revision.sha256)}</span>
            </DialogDescription>
          )}
        </DialogHeader>

        <div className="space-y-3">
          {loading && (
            <div
              className="flex min-h-56 items-center justify-center rounded-lg border border-border bg-muted/20 p-6 text-sm text-muted-foreground"
              data-testid="drawing-preview-loading"
            >
              {t('preview.loading')}
            </div>
          )}

          {!loading && loadError && <ErrorText>{loadError}</ErrorText>}

          {!loading && !loadError && isImage && imageUrl && revision && (
            <div className="flex items-center justify-center rounded-lg border border-border bg-muted/20 p-3">
              <img
                src={imageUrl}
                alt={`${drawingNumber} ${revision.revisionCode} - ${revision.filename}`}
                className="max-h-[60vh] w-auto max-w-full rounded object-contain"
                data-testid="drawing-preview-image"
              />
            </div>
          )}

          {!loading && !loadError && isPdf && (
            <div className="space-y-3">
              {pdfDoc && totalPages > 1 && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/20 px-3 py-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11"
                    disabled={clampedPage <= 1 || pdfRendering}
                    onClick={() => setPdfPage((p) => Math.max(1, p - 1))}
                    data-testid="drawing-preview-pdf-prev"
                  >
                    {t('preview.prevPage')}
                  </Button>
                  <span className="text-xs font-medium tabular-nums text-foreground">
                    {t('preview.pageCounter', {
                      page: String(clampedPage),
                      total: String(totalPages),
                    })}
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11"
                    disabled={clampedPage >= totalPages || pdfRendering}
                    onClick={() => setPdfPage((p) => Math.min(totalPages, p + 1))}
                    data-testid="drawing-preview-pdf-next"
                  >
                    {t('preview.nextPage')}
                  </Button>
                </div>
              )}

              {pdfDocFailed ? (
                <div
                  className="space-y-2 rounded-lg border border-border bg-muted/20 p-6 text-center"
                  data-testid="drawing-preview-pdf-fallback"
                >
                  <p className="text-sm font-medium text-foreground">
                    {t('preview.pdfFallbackTitle')}
                  </p>
                  <p className="text-xs text-muted-foreground">{t('preview.pdfFallbackHint')}</p>
                </div>
              ) : (
                <div className="space-y-2">
                  {pdfPageFailed && (
                    <div
                      className="space-y-1 rounded-lg border border-border bg-muted/20 p-4 text-center"
                      data-testid="drawing-preview-pdf-fallback"
                    >
                      <p className="text-sm font-medium text-foreground">
                        {t('preview.pdfFallbackTitle')}
                      </p>
                      <p className="text-xs text-muted-foreground">
                        {t('preview.pdfFallbackHint')}
                      </p>
                    </div>
                  )}
                  <div
                    className={
                      pdfPageFailed
                        ? 'hidden'
                        : 'flex items-center justify-center overflow-auto rounded-lg border border-border bg-muted/20 p-3'
                    }
                  >
                    <canvas
                      ref={pdfCanvasRef}
                      className="h-auto w-auto max-h-[60vh] max-w-full rounded bg-background shadow-xs"
                      aria-label={t('preview.pdfCanvasAria')}
                      data-testid="drawing-preview-pdf-canvas"
                    />
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        <DialogFooter className="gap-2 sm:justify-between">
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            onClick={() => onOpenChange(false)}
          >
            {t('actions.close')}
          </Button>
          {revision && (
            <Button
              type="button"
              className="min-h-11 gap-1.5"
              disabled={downloading}
              onClick={() => onDownload(revision, blob)}
              data-testid="drawing-preview-download-btn"
            >
              <ProjectIcon name="download" className="size-4" />
              <span>{downloading ? t('actions.downloading') : t('actions.download')}</span>
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
