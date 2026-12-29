// SPDX-License-Identifier: AGPL-3.0-only
// Safe inline attachment preview modal for Ludy Mail (#13801):
// - Allows inline preview ONLY for verified PDFs (magic bytes %PDF-) and raster images
//   (JPEG, PNG, WebP, GIF magic bytes).
// - Explicitly blocks HTML, SVG, XML, JS, CSS, and unknown MIME types (forces download only).
// - Renders PDFs with Ludy's pure-JS, zero-WASM unpdf/pdfjs <canvas> helper (lib/sign-pdf.ts)
//   so strict CSP (object-src 'none', frame-src without blob:) and sandboxed viewers never block it.
// - Renders raster images in a zoomable <img>. Caller owns revoking blobUrl on close/unmount.
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Button } from '@ludy/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Skeleton } from '@ludy/ui/components/skeleton';
import type { PdfDocumentHandle } from '../../lib/sign-pdf.ts';
import { MailAlertIcon, MailPaperclipIcon } from './mail-icons.tsx';
import { formatAttachmentSize, sanitizeAttachmentFilename } from './mail-utils.ts';

export type MailAttachmentPreviewKind = 'pdf' | 'image' | 'download_only';

const SAFE_RASTER_IMAGE_MIMES: ReadonlySet<string> = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
]);

const SAFE_RASTER_IMAGE_EXTS: ReadonlySet<string> = new Set([
  'jpg',
  'jpeg',
  'png',
  'webp',
  'gif',
]);

const BLOCKED_INLINE_MIMES: ReadonlySet<string> = new Set([
  'text/html',
  'application/xhtml+xml',
  'image/svg+xml',
  'text/xml',
  'application/xml',
  'text/javascript',
  'application/javascript',
  'application/x-javascript',
  'text/css',
  'message/rfc822',
  'multipart/related',
]);

const BLOCKED_INLINE_EXTS: ReadonlySet<string> = new Set([
  'html',
  'htm',
  'xhtml',
  'shtml',
  'svg',
  'svgz',
  'xml',
  'xsl',
  'xslt',
  'js',
  'mjs',
  'cjs',
  'css',
  'mht',
  'mhtml',
]);

const ZOOM_MIN = 50;
const ZOOM_MAX = 250;
const ZOOM_STEP = 25;
const PDF_BASE_SCALE = 1.25;

function normalizeMime(contentType: string | null | undefined): string {
  if (!contentType) return '';
  const semi = contentType.indexOf(';');
  const bare = semi >= 0 ? contentType.slice(0, semi) : contentType;
  return bare.trim().toLowerCase();
}

function extractExtension(filename: string): string {
  const safe = sanitizeAttachmentFilename(filename);
  const dot = safe.lastIndexOf('.');
  if (dot <= 0 || dot === safe.length - 1) return '';
  return safe.slice(dot + 1).toLowerCase();
}

/**
 * Determines whether an attachment may be previewed inline based on MIME type and filename extension.
 * HTML, SVG, XML, script, and stylesheet types are ALWAYS forced to download_only.
 */
export function classifyAttachmentPreview(
  contentType: string | null | undefined,
  filename: string,
): MailAttachmentPreviewKind {
  const mime = normalizeMime(contentType);
  const ext = extractExtension(filename);

  if (BLOCKED_INLINE_MIMES.has(mime) || BLOCKED_INLINE_EXTS.has(ext)) {
    return 'download_only';
  }
  if (mime === 'application/pdf') {
    return 'pdf';
  }
  if (SAFE_RASTER_IMAGE_MIMES.has(mime)) {
    return 'image';
  }
  if (mime === '' || mime === 'application/octet-stream') {
    if (ext === 'pdf') return 'pdf';
    if (SAFE_RASTER_IMAGE_EXTS.has(ext)) return 'image';
  }
  return 'download_only';
}

export function base64ToBytes(contentBase64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(contentBase64);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function startsWithAscii(bytes: Uint8Array, text: string): boolean {
  if (bytes.length < text.length) return false;
  for (let i = 0; i < text.length; i += 1) {
    if (bytes[i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

/**
 * Verifies attachment payload magic bytes so a spoofed MIME header (e.g. HTML or SVG labeled as image/png
 * or application/pdf) can never be rendered inline. Returns the canonical safe MIME type or null.
 */
export function verifyAttachmentMagicBytes(
  expectedKind: 'pdf' | 'image',
  bytes: Uint8Array,
): string | null {
  if (expectedKind === 'pdf') {
    return startsWithAscii(bytes, '%PDF-') ? 'application/pdf' : null;
  }
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (startsWithAscii(bytes, 'GIF87a') || startsWithAscii(bytes, 'GIF89a')) {
    return 'image/gif';
  }
  if (
    bytes.length >= 12 &&
    startsWithAscii(bytes, 'RIFF') &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  return null;
}

export interface MailAttachmentPreviewItem {
  id: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
}

export interface MailAttachmentPreviewDialogProps {
  open: boolean;
  attachment: MailAttachmentPreviewItem | null;
  previewKind: MailAttachmentPreviewKind;
  blobUrl: string | null;
  pdfBytes?: Uint8Array<ArrayBuffer> | null | undefined;
  loading?: boolean | undefined;
  error?: string | null | undefined;
  onOpenChange: (open: boolean) => void;
  onDownload: (attachment: MailAttachmentPreviewItem) => void;
}

export function MailAttachmentPreviewDialog({
  open,
  attachment,
  previewKind,
  blobUrl,
  pdfBytes = null,
  loading = false,
  error = null,
  onOpenChange,
  onDownload,
}: MailAttachmentPreviewDialogProps) {
  const t = useTranslations('ludyMail');
  const [zoomPercent, setZoomPercent] = useState(100);
  const [pdfDoc, setPdfDoc] = useState<PdfDocumentHandle | null>(null);
  const [pdfPage, setPdfPage] = useState(1);
  const [pdfDocFailed, setPdfDocFailed] = useState(false);
  const [pdfFailedPage, setPdfFailedPage] = useState<number | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const safeName = attachment ? sanitizeAttachmentFilename(attachment.filename) : '';
  const sizeText = attachment ? formatAttachmentSize(attachment.sizeBytes) : '';
  const effectiveKind = attachment
    ? previewKind === 'download_only'
      ? 'download_only'
      : classifyAttachmentPreview(attachment.contentType, attachment.filename) === 'download_only'
        ? 'download_only'
        : previewKind
    : 'download_only';

  useEffect(() => {
    setZoomPercent(100);
    setPdfPage(1);
    setPdfDocFailed(false);
    setPdfFailedPage(null);
  }, [attachment?.id, open]);

  // Load PDF bytes via Ludy's CSP-safe, zero-WASM pdf.js helper (lib/sign-pdf.ts).
  useEffect(() => {
    if (!open || effectiveKind !== 'pdf' || !pdfBytes) {
      setPdfDoc(null);
      return;
    }
    let cancelled = false;
    let activeHandle: PdfDocumentHandle | null = null;
    setPdfDocFailed(false);
    setPdfFailedPage(null);

    void import('../../lib/sign-pdf.ts')
      .then(({ loadPdfDocument }) => loadPdfDocument(pdfBytes))
      .then((handle) => {
        if (cancelled) {
          void handle.destroy();
          return;
        }
        activeHandle = handle;
        setPdfDoc(handle);
      })
      .catch(() => {
        if (!cancelled) {
          setPdfDoc(null);
          setPdfDocFailed(true);
        }
      });

    return () => {
      cancelled = true;
      setPdfDoc(null);
      if (activeHandle) {
        void activeHandle.destroy();
        activeHandle = null;
      }
    };
  }, [open, effectiveKind, pdfBytes, attachment?.id]);

  // Render the active PDF page to the canvas whenever document, page, or zoom changes.
  useEffect(() => {
    if (!open || effectiveKind !== 'pdf' || !pdfDoc) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const controller = new AbortController();
    let cancelled = false;
    const scale = PDF_BASE_SCALE * (zoomPercent / 100);

    void pdfDoc
      .renderPage(pdfPage, canvas, scale, controller.signal)
      .then(() => {
        if (cancelled || controller.signal.aborted) return;
        setPdfFailedPage((prev) => (prev === pdfPage ? null : prev));
      })
      .catch(() => {
        if (cancelled || controller.signal.aborted) return;
        setPdfFailedPage(pdfPage);
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [open, effectiveKind, pdfDoc, pdfPage, zoomPercent]);

  const totalPages = Math.max(1, pdfDoc?.pageCount ?? 1);
  const currentPageFailed = pdfDocFailed || pdfFailedPage === pdfPage;
  const canZoom =
    !loading &&
    !error &&
    ((effectiveKind === 'image' && Boolean(blobUrl)) ||
      (effectiveKind === 'pdf' && Boolean(pdfBytes) && !currentPageFailed));

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={t('previewClose')}
        className="flex max-h-[90dvh] w-full flex-col gap-3 sm:max-w-4xl"
        data-testid="mail-attachment-preview-dialog"
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 pr-8">
            <MailPaperclipIcon className="size-4 shrink-0 text-muted-foreground" />
            <span className="truncate">{safeName || t('previewTitle')}</span>
          </DialogTitle>
          <DialogDescription>
            {sizeText ? `${t('previewTitle')} - ${sizeText}` : t('previewTitle')}
          </DialogDescription>
        </DialogHeader>

        <div className="min-h-48 flex-1 overflow-auto rounded-lg border border-border bg-muted/20 p-2">
          {loading ? (
            <div className="flex h-64 flex-col gap-3 p-2" data-testid="mail-attachment-preview-loading">
              <Skeleton className="h-full w-full" />
            </div>
          ) : error ? (
            <Alert variant="destructive" data-testid="mail-attachment-preview-error">
              <MailAlertIcon />
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          ) : effectiveKind === 'download_only' ? (
            <div
              className="flex flex-col items-center justify-center gap-3 px-4 py-12 text-center"
              data-testid="mail-attachment-preview-blocked"
            >
              <MailAlertIcon className="size-6 text-warning" />
              <p className="max-w-md text-sm text-muted-foreground">{t('previewBlockedNotice')}</p>
            </div>
          ) : effectiveKind === 'pdf' && pdfBytes ? (
            pdfDocFailed ? (
              <div
                className="flex flex-col items-center justify-center gap-3 px-4 py-12 text-center"
                data-testid="mail-attachment-preview-pdf-fallback"
              >
                <MailAlertIcon className="size-6 text-warning" />
                <p className="max-w-md text-sm text-muted-foreground">{t('previewPdfFallbackHint')}</p>
              </div>
            ) : (
              <div className="flex min-h-64 flex-col items-center gap-2 overflow-auto p-2">
                {pdfFailedPage === pdfPage && (
                  <div
                    className="flex flex-col items-center justify-center gap-2 px-4 py-8 text-center"
                    data-testid="mail-attachment-preview-pdf-fallback"
                  >
                    <MailAlertIcon className="size-6 text-warning" />
                    <p className="max-w-md text-sm text-muted-foreground">{t('previewPdfFallbackHint')}</p>
                  </div>
                )}
                <canvas
                  ref={canvasRef}
                  aria-label={safeName}
                  data-testid="mail-attachment-preview-pdf"
                  className={
                    pdfFailedPage === pdfPage
                      ? 'hidden'
                      : 'max-w-none rounded-md border border-border bg-image-surface shadow-xs'
                  }
                />
                {totalPages > 1 && (
                  <div className="flex items-center gap-2 pt-1 text-xs">
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={pdfPage <= 1}
                      onClick={() => setPdfPage((p) => Math.max(1, p - 1))}
                      data-testid="mail-attachment-preview-pdf-prev"
                      className="max-md:min-h-11"
                    >
                      {t('previewPdfPrevPage')}
                    </Button>
                    <span className="tabular-nums text-muted-foreground" data-testid="mail-attachment-preview-pdf-page">
                      {t('previewPdfPageIndicator', { page: pdfPage, total: totalPages })}
                    </span>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={pdfPage >= totalPages}
                      onClick={() => setPdfPage((p) => Math.min(totalPages, p + 1))}
                      data-testid="mail-attachment-preview-pdf-next"
                      className="max-md:min-h-11"
                    >
                      {t('previewPdfNextPage')}
                    </Button>
                  </div>
                )}
              </div>
            )
          ) : effectiveKind === 'image' && blobUrl ? (
            <div className="flex min-h-64 items-center justify-center overflow-auto p-2">
              <img
                src={blobUrl}
                alt={safeName}
                data-testid="mail-attachment-preview-image"
                style={{ width: `${zoomPercent}%`, maxWidth: 'none' }}
                className="h-auto rounded-md border border-border bg-image-surface object-contain transition-[width] duration-150"
              />
            </div>
          ) : (
            <div
              className="flex flex-col items-center justify-center gap-2 px-4 py-12 text-center text-sm text-muted-foreground"
              data-testid="mail-attachment-preview-empty"
            >
              <p>{t('previewBlockedNotice')}</p>
            </div>
          )}
        </div>

        <DialogFooter className="flex flex-wrap items-center justify-between gap-2 sm:justify-between">
          <div className="flex items-center gap-1">
            {canZoom && (
              <>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={zoomPercent <= ZOOM_MIN}
                  aria-label={t('previewZoomOut')}
                  data-testid="mail-attachment-preview-zoom-out"
                  onClick={() => setZoomPercent((prev) => Math.max(ZOOM_MIN, prev - ZOOM_STEP))}
                  className="max-md:min-h-11 max-md:min-w-11"
                >
                  -
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  aria-label={t('previewZoomReset')}
                  data-testid="mail-attachment-preview-zoom-reset"
                  onClick={() => setZoomPercent(100)}
                  className="tabular-nums max-md:min-h-11"
                >
                  {zoomPercent}%
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={zoomPercent >= ZOOM_MAX}
                  aria-label={t('previewZoomIn')}
                  data-testid="mail-attachment-preview-zoom-in"
                  onClick={() => setZoomPercent((prev) => Math.min(ZOOM_MAX, prev + ZOOM_STEP))}
                  className="max-md:min-h-11 max-md:min-w-11"
                >
                  +
                </Button>
              </>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="ghost"
              onClick={() => onOpenChange(false)}
              data-testid="mail-attachment-preview-close-btn"
              className="max-md:min-h-11"
            >
              {t('previewClose')}
            </Button>
            {attachment && (
              <Button
                type="button"
                variant="default"
                onClick={() => onDownload(attachment)}
                data-testid="mail-attachment-preview-download-btn"
                className="max-md:min-h-11"
              >
                {t('attachmentsDownload')}
              </Button>
            )}
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
