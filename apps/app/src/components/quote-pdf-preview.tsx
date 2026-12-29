// SPDX-License-Identifier: AGPL-3.0-only
// Inline Quote PDF preview modal for CRM Quotes and Deal Quotes:
// - Verifies %PDF- magic bytes before rendering (blocks spoofed HTML/SVG/JSON/malformed payloads).
// - Renders PDF pages with Ludy's pure-JS, zero-WASM unpdf/pdfjs <canvas> helper (lib/sign-pdf.ts),
//   with zero <iframe>/<object>/<embed> and strict CSP compatibility.
// - Provides multi-page navigation, zoom controls (50%-250%), direct Download PDF fallback,
//   blob URL revocation on download/close/unmount, and org-switch/stale-request abort guards.
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import type { QuoteSummary } from '@ludy/kernel-contract';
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
import { apiFetch, errorMessage } from '../lib/api.ts';
import type { PdfDocumentHandle } from '../lib/sign-pdf.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

export type QuotePdfPreviewTarget = Pick<QuoteSummary, 'id' | 'number'> & {
  label?: string | undefined;
};

const ZOOM_MIN = 50;
const ZOOM_MAX = 250;
const ZOOM_STEP = 25;
const PDF_BASE_SCALE = 1.25;

function FileTextIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
      <path d="M14 2v6h6" />
      <path d="M8 13h8" />
      <path d="M8 17h6" />
    </svg>
  );
}

function AlertCircleIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <circle cx="12" cy="12" r="10" />
      <path d="M12 8v4" />
      <path d="M12 16h.01" />
    </svg>
  );
}

/** Verifies `%PDF-` magic bytes before rendering or trusting a quote PDF payload inline. */
export function verifyQuotePdfMagicBytes(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 5) return false;
  return (
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46 &&
    bytes[4] === 0x2d
  );
}

/** Builds a safe ASCII filename for a downloaded quote PDF. */
export function quotePdfFilename(
  quote: Pick<QuoteSummary, 'number'>,
  isGlobal = false,
): string {
  const prefix = isGlobal ? 'quote' : 'bao-gia';
  const fallbackName = isGlobal ? 'draft' : 'nhap';
  const safeNumber = (quote.number ?? fallbackName).replace(/[^A-Za-z0-9_.-]+/g, '-');
  return `${prefix}-${safeNumber}.pdf`;
}

/** Downloads verified PDF bytes via a temporary object URL and revokes it immediately. */
export function downloadQuotePdfBytes(filename: string, bytes: Uint8Array<ArrayBuffer>): void {
  const blob = new Blob([bytes], { type: 'application/pdf' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.style.display = 'none';
  try {
    document.body.append(link);
    link.click();
  } finally {
    link.remove();
    URL.revokeObjectURL(url);
  }
}

/** Fetches quote PDF bytes pinned to the caller's org and abort signal. */
export async function fetchQuotePdfBytes(
  quoteId: string,
  options: { orgSlug?: string | null | undefined; signal?: AbortSignal | undefined } = {},
): Promise<Uint8Array<ArrayBuffer>> {
  const response = await apiFetch(`/api/crm/quotes/${encodeURIComponent(quoteId)}/pdf`, {
    ...(options.orgSlug !== undefined ? { orgSlug: options.orgSlug } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  const buffer = await response.arrayBuffer();
  return new Uint8Array(buffer);
}

export interface QuotePdfPreviewDialogProps {
  open: boolean;
  quote: QuotePdfPreviewTarget | null;
  orgSlug?: string | undefined;
  isGlobal?: boolean | undefined;
  onOpenChange: (open: boolean) => void;
}

export function QuotePdfPreviewDialog({
  open,
  quote,
  orgSlug,
  isGlobal = false,
  onOpenChange,
}: QuotePdfPreviewDialogProps) {
  const t = useTranslations('quotes.pdfPreview');
  const [zoomPercent, setZoomPercent] = useState(100);
  const [pdfBytes, setPdfBytes] = useState<Uint8Array<ArrayBuffer> | null>(null);
  const [pdfDoc, setPdfDoc] = useState<PdfDocumentHandle | null>(null);
  const [pdfPage, setPdfPage] = useState(1);
  const [loading, setLoading] = useState(false);
  const [fetchError, setFetchError] = useState<unknown>(null);
  const [invalidPdf, setInvalidPdf] = useState(false);
  const [pdfDocFailed, setPdfDocFailed] = useState(false);
  const [pdfFailedPage, setPdfFailedPage] = useState<number | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const requestSeqRef = useRef(0);
  const quoteId = quote?.id ?? null;
  const activeOrgRef = useRef(orgSlug ?? '');
  const activeQuoteIdRef = useRef(quoteId ?? '');

  useEffect(() => {
    activeOrgRef.current = orgSlug ?? '';
  }, [orgSlug]);

  useEffect(() => {
    activeQuoteIdRef.current = quoteId ?? '';
  }, [quoteId]);

  // Reset UI state and fetch verified quote PDF bytes whenever opened for a quote or org.
  useEffect(() => {
    const seq = requestSeqRef.current + 1;
    requestSeqRef.current = seq;
    setZoomPercent(100);
    setPdfPage(1);
    setPdfBytes(null);
    setPdfDoc(null);
    setFetchError(null);
    setInvalidPdf(false);
    setPdfDocFailed(false);
    setPdfFailedPage(null);

    if (!open || !quoteId) {
      setLoading(false);
      return;
    }

    const reqOrg = orgSlug ?? '';
    const reqQuoteId = quoteId;
    const controller = new AbortController();
    setLoading(true);

    void fetchQuotePdfBytes(reqQuoteId, {
      ...(orgSlug !== undefined ? { orgSlug } : {}),
      signal: controller.signal,
    })
      .then((bytes) => {
        if (
          controller.signal.aborted ||
          requestSeqRef.current !== seq ||
          activeOrgRef.current !== reqOrg ||
          activeQuoteIdRef.current !== reqQuoteId
        ) {
          return;
        }
        if (!verifyQuotePdfMagicBytes(bytes)) {
          setPdfBytes(null);
          setInvalidPdf(true);
          setLoading(false);
          return;
        }
        setPdfBytes(bytes);
        setLoading(false);
      })
      .catch((error: unknown) => {
        if (
          controller.signal.aborted ||
          requestSeqRef.current !== seq ||
          activeOrgRef.current !== reqOrg ||
          activeQuoteIdRef.current !== reqQuoteId
        ) {
          return;
        }
        setPdfBytes(null);
        setFetchError(error);
        setLoading(false);
      });

    return () => {
      controller.abort();
    };
  }, [open, quoteId, orgSlug]);

  // Load PDF bytes via Ludy's CSP-safe, zero-WASM pdf.js helper (lib/sign-pdf.ts).
  useEffect(() => {
    if (!open || !pdfBytes || invalidPdf) {
      setPdfDoc(null);
      return;
    }
    let cancelled = false;
    let activeHandle: PdfDocumentHandle | null = null;
    setPdfDocFailed(false);
    setPdfFailedPage(null);

    void import('../lib/sign-pdf.ts')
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
  }, [open, pdfBytes, invalidPdf]);

  // Render the active PDF page to the canvas whenever document, page, or zoom changes.
  useEffect(() => {
    if (!open || !pdfDoc) return;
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
  }, [open, pdfDoc, pdfPage, zoomPercent]);

  const totalPages = Math.max(1, pdfDoc?.pageCount ?? 1);
  const currentPageFailed = pdfDocFailed || pdfFailedPage === pdfPage;
  const canZoom = !loading && fetchError === null && !invalidPdf && Boolean(pdfBytes) && !currentPageFailed;
  const displayLabel = quote?.label ?? quote?.number ?? '';
  const filename = quote ? quotePdfFilename(quote, isGlobal) : '';

  const handleDownload = () => {
    if (!quote || !pdfBytes || invalidPdf) return;
    downloadQuotePdfBytes(filename, pdfBytes);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={t('close')}
        className="flex max-h-[90dvh] w-full flex-col gap-3 sm:max-w-4xl"
        data-testid="quote-pdf-preview-dialog"
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 pr-8">
            <FileTextIcon className="size-4 shrink-0 text-muted-foreground" />
            <span className="truncate">{displayLabel ? `${t('title')}: ${displayLabel}` : t('title')}</span>
          </DialogTitle>
          <DialogDescription>{filename || t('title')}</DialogDescription>
        </DialogHeader>

        <div className="min-h-48 flex-1 overflow-auto rounded-lg border border-border bg-muted/20 p-2">
          {loading ? (
            <div
              className="flex h-64 flex-col gap-3 p-2"
              role="status"
              aria-busy="true"
              aria-label={t('loading')}
              data-testid="quote-pdf-preview-loading"
            >
              <Skeleton className="h-full w-full" />
            </div>
          ) : fetchError !== null ? (
            <Alert variant="destructive" data-testid="quote-pdf-preview-error">
              <AlertCircleIcon className="size-4" />
              <AlertDescription>{errorMessage(fetchError)}</AlertDescription>
            </Alert>
          ) : invalidPdf ? (
            <div
              role="alert"
              className="flex flex-col items-center justify-center gap-3 px-4 py-12 text-center"
              data-testid="quote-pdf-preview-invalid"
            >
              <AlertCircleIcon className="size-6 text-warning" />
              <p className="max-w-md text-sm text-muted-foreground">{t('invalidPdf')}</p>
            </div>
          ) : pdfBytes ? (
            pdfDocFailed ? (
              <div
                className="flex flex-col items-center justify-center gap-3 px-4 py-12 text-center"
                data-testid="quote-pdf-preview-fallback"
              >
                <AlertCircleIcon className="size-6 text-warning" />
                <p className="max-w-md text-sm text-muted-foreground">{t('renderFallback')}</p>
              </div>
            ) : (
              <div className="flex min-h-64 flex-col items-center gap-2 p-2">
                {pdfFailedPage === pdfPage && (
                  <div
                    className="flex flex-col items-center justify-center gap-2 px-4 py-8 text-center"
                    data-testid="quote-pdf-preview-fallback"
                  >
                    <AlertCircleIcon className="size-6 text-warning" />
                    <p className="max-w-md text-sm text-muted-foreground">{t('renderFallback')}</p>
                  </div>
                )}
                <canvas
                  ref={canvasRef}
                  role="img"
                  aria-label={displayLabel || t('title')}
                  data-testid="quote-pdf-preview-canvas"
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
                      size="sm"
                      variant="outline"
                      disabled={pdfPage <= 1}
                      onClick={() => setPdfPage((p) => Math.max(1, p - 1))}
                      data-testid="quote-pdf-preview-prev"
                      className={PHONE_TARGET}
                    >
                      {t('prevPage')}
                    </Button>
                    <span
                      className="tabular-nums text-muted-foreground"
                      data-testid="quote-pdf-preview-page"
                    >
                      {t('pageIndicator', { page: String(pdfPage), total: String(totalPages) })}
                    </span>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={pdfPage >= totalPages}
                      onClick={() => setPdfPage((p) => Math.min(totalPages, p + 1))}
                      data-testid="quote-pdf-preview-next"
                      className={PHONE_TARGET}
                    >
                      {t('nextPage')}
                    </Button>
                  </div>
                )}
              </div>
            )
          ) : null}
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
                  aria-label={t('zoomOut')}
                  data-testid="quote-pdf-preview-zoom-out"
                  onClick={() => setZoomPercent((prev) => Math.max(ZOOM_MIN, prev - ZOOM_STEP))}
                  className="max-md:min-h-11 max-md:min-w-11"
                >
                  -
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  aria-label={t('zoomReset')}
                  data-testid="quote-pdf-preview-zoom-reset"
                  onClick={() => setZoomPercent(100)}
                  className="tabular-nums max-md:min-h-11 max-md:min-w-11"
                >
                  {zoomPercent}%
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={zoomPercent >= ZOOM_MAX}
                  aria-label={t('zoomIn')}
                  data-testid="quote-pdf-preview-zoom-in"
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
              data-testid="quote-pdf-preview-close-btn"
              className={PHONE_TARGET}
            >
              {t('close')}
            </Button>
            {quote && pdfBytes && !invalidPdf && (
              <Button
                type="button"
                variant="default"
                onClick={handleDownload}
                data-testid="quote-pdf-preview-download-btn"
                className={PHONE_TARGET}
              >
                {t('download')}
              </Button>
            )}
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
