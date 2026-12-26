// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 38A Slice 2 (#12187): Shared sandbox-safe visual proofing canvas.
// Renders PNG/JPEG/WebP images and pure-JS pdf.js PDF canvases (CSP object-src 'none' safe)
// with shrink-wrapped overlay surfaces, exact 4-decimal click-to-pin coordinate capture,
// numbered pin overlays, and full keyboard focus/arrow navigation.
// Never executes scripts or renders SVG/HTML inline.
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
} from 'react';
import type { ProjectProofAllowedMime } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { cn } from '@ludy/ui/lib/utils';
import {
  clampPercentToDecimalString,
  isProofImageMime,
  isProofPdfMime,
  isSafeProofAllowedMime,
  pointerToProofPercentCoords,
} from '../../lib/project-proofs.ts';
import type { PdfDocumentHandle } from '../../lib/sign-pdf.ts';

export interface CanvasProofRevision {
  id: string;
  revisionNo: number;
  filename: string;
  contentType: ProjectProofAllowedMime;
  sizeBytes: number;
  pageCount: number;
}

export interface CanvasProofPin {
  id: string;
  pinNo: number;
  pageNo: number;
  xPct: string;
  yPct: string;
  body: string;
  authorKind: 'member' | 'client';
  authorName: string;
  status: 'open' | 'resolved';
  tainted: boolean;
}

export interface CanvasDraftPin {
  pageNo: number;
  xPct: string;
  yPct: string;
}

export interface ProjectProofCanvasLabels {
  canvasAria: string;
  clickToPinHint: string;
  readOnlyHint: string;
  loadingPreview: string;
  loadErrorFallback: string;
  retryBtn: string;
  downloadBtn: string;
  unsupportedPreview: string;
  pdfPageLabel: (page: number, total: number) => string;
  pdfPrevPageAria: string;
  pdfNextPageAria: string;
  pdfPageSelectAria: string;
  pdfFallbackTitle: string;
  pdfFallbackHint: string;
  pinMarkerAria: (pinNo: number, authorName: string, bodySnippet: string) => string;
  draftPinAria: string;
  addPinKeyboardBtn: string;
}

export interface ProjectProofCanvasProps {
  revision: CanvasProofRevision;
  blob?: Blob | null | undefined;
  blobUrl: string | null;
  loading: boolean;
  error: string | null;
  pins: readonly CanvasProofPin[];
  activePage: number;
  onPageChange: (pageNo: number) => void;
  selectedPinId: string | null;
  onSelectPin: (pinId: string | null) => void;
  draftPin: CanvasDraftPin | null;
  canPlacePin: boolean;
  onPlacePin: (coords: { pageNo: number; xPct: string; yPct: string }) => void;
  onDownload?: (() => void) | undefined;
  onRetryLoad?: (() => void) | undefined;
  labels: ProjectProofCanvasLabels;
  testIdPrefix?: string | undefined;
}

const PDF_RENDER_SCALE = 1.25;

function pinSnippet(body: string): string {
  const cleaned = body.replace(/\s+/g, ' ').trim();
  return cleaned.length > 60 ? `${cleaned.slice(0, 57)}...` : cleaned;
}

export function ProjectProofCanvas({
  revision,
  blob = null,
  blobUrl,
  loading,
  error,
  pins,
  activePage,
  onPageChange,
  selectedPinId,
  onSelectPin,
  draftPin,
  canPlacePin,
  onPlacePin,
  onDownload,
  onRetryLoad,
  labels,
  testIdPrefix = 'proof-canvas',
}: ProjectProofCanvasProps) {
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const pdfCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const pinButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const draftPinButtonRef = useRef<HTMLButtonElement | null>(null);
  const focusDraftPinRef = useRef(false);

  const safeMime = isSafeProofAllowedMime(revision.contentType);
  const isImage = safeMime && isProofImageMime(revision.contentType);
  const isPdf = safeMime && isProofPdfMime(revision.contentType);

  const [pdfDoc, setPdfDoc] = useState<PdfDocumentHandle | null>(null);
  const [pdfDocLoadFailed, setPdfDocLoadFailed] = useState(false);
  const [pdfFailedPage, setPdfFailedPage] = useState<number | null>(null);
  const [pdfRenderedKey, setPdfRenderedKey] = useState<string | null>(null);
  const [imageLoadedKey, setImageLoadedKey] = useState<string | null>(null);
  const [imageErrorKey, setImageErrorKey] = useState<string | null>(null);

  const totalPages = Math.max(1, pdfDoc?.pageCount ?? revision.pageCount);
  const clampedPage = Math.min(Math.max(1, activePage), totalPages);
  const currentPdfKey = `${revision.id}:${clampedPage}`;
  const currentImageKey = blobUrl ? `${revision.id}:${blobUrl}` : null;

  // Load PDF bytes through Ludy's CSP-safe, zero-WASM pdf.js helper (sign-pdf.ts).
  useEffect(() => {
    if (!isPdf || !blob) {
      setPdfDoc(null);
      setPdfDocLoadFailed(false);
      setPdfFailedPage(null);
      setPdfRenderedKey(null);
      return;
    }

    let cancelled = false;
    let activeHandle: PdfDocumentHandle | null = null;
    setPdfDocLoadFailed(false);
    setPdfFailedPage(null);
    setPdfRenderedKey(null);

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
        setPdfDocLoadFailed(true);
      });

    return () => {
      cancelled = true;
      setPdfDoc(null);
      if (activeHandle) {
        void activeHandle.destroy();
        activeHandle = null;
      }
    };
  }, [isPdf, blob, revision.id]);

  // Render the active PDF page to the always-mounted <canvas> whenever pdfDoc or clampedPage changes.
  useEffect(() => {
    if (!isPdf || !pdfDoc) return;
    setPdfFailedPage((prev) => (prev === clampedPage ? null : prev));
    const canvas = pdfCanvasRef.current;
    if (!canvas) return;

    const controller = new AbortController();
    let cancelled = false;
    const renderKey = `${revision.id}:${clampedPage}`;

    void pdfDoc
      .renderPage(clampedPage, canvas, PDF_RENDER_SCALE, controller.signal)
      .then(() => {
        if (cancelled || controller.signal.aborted) return;
        // Clear inline pixel width/height set by renderPage so CSS max-h/max-w preserve aspect ratio.
        canvas.style.width = '';
        canvas.style.height = '';
        setPdfFailedPage(null);
        setPdfRenderedKey(renderKey);
      })
      .catch(() => {
        if (cancelled || controller.signal.aborted) return;
        setPdfRenderedKey((prev) => (prev === renderKey ? null : prev));
        setPdfFailedPage(clampedPage);
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [isPdf, pdfDoc, clampedPage, revision.id]);

  const showPdfFallback = isPdf && (!blob || pdfDocLoadFailed || pdfFailedPage === clampedPage);
  const imageLoadFailed = isImage && currentImageKey !== null && imageErrorKey === currentImageKey;
  const effectiveError = error || (imageLoadFailed ? labels.loadErrorFallback : null);
  const isVisualReady = isImage
    ? currentImageKey !== null && imageLoadedKey === currentImageKey && !imageLoadFailed
    : isPdf
      ? !showPdfFallback && pdfRenderedKey === currentPdfKey
      : false;
  // Server enforces page_no <= revision.pageCount; prevent placing pins on out-of-range pages.
  const canPlaceOnCurrentPage = canPlacePin && clampedPage <= revision.pageCount;

  const visiblePins = useMemo(
    () => pins.filter((pin) => pin.pageNo === clampedPage),
    [pins, clampedPage],
  );

  const handleSurfaceClick = useCallback(
    (event: MouseEvent<HTMLDivElement>) => {
      if (!canPlaceOnCurrentPage || !isVisualReady) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest('button[data-proof-pin-marker="true"]')) {
        return;
      }
      const el = surfaceRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const coords = pointerToProofPercentCoords(
        { clientX: event.clientX, clientY: event.clientY },
        rect,
      );
      if (!coords) return;
      focusDraftPinRef.current = false;
      onPlacePin({ pageNo: clampedPage, xPct: coords.xPct, yPct: coords.yPct });
    },
    [canPlaceOnCurrentPage, isVisualReady, clampedPage, onPlacePin],
  );

  const handlePinKeyDown = useCallback(
    (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
      if (visiblePins.length === 0) return;
      if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
        event.preventDefault();
        const next = visiblePins[(index + 1) % visiblePins.length];
        if (next) {
          onSelectPin(next.id);
          pinButtonRefs.current.get(next.id)?.focus();
        }
      } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
        event.preventDefault();
        const prev = visiblePins[(index - 1 + visiblePins.length) % visiblePins.length];
        if (prev) {
          onSelectPin(prev.id);
          pinButtonRefs.current.get(prev.id)?.focus();
        }
      } else if (event.key === 'Escape') {
        event.preventDefault();
        onSelectPin(null);
      }
    },
    [onSelectPin, visiblePins],
  );

  const handleDraftPinKeyDown = useCallback(
    (event: KeyboardEvent<HTMLButtonElement>) => {
      if (!draftPin || !canPlaceOnCurrentPage) return;
      const step = event.shiftKey ? 5 : 1;
      let dx = 0;
      let dy = 0;
      if (event.key === 'ArrowLeft') dx = -step;
      else if (event.key === 'ArrowRight') dx = step;
      else if (event.key === 'ArrowUp') dy = -step;
      else if (event.key === 'ArrowDown') dy = step;
      else return;

      event.preventDefault();
      const x = Number.parseFloat(draftPin.xPct);
      const y = Number.parseFloat(draftPin.yPct);
      const nextX = clampPercentToDecimalString((Number.isFinite(x) ? x : 50) + dx);
      const nextY = clampPercentToDecimalString((Number.isFinite(y) ? y : 50) + dy);
      onPlacePin({ pageNo: clampedPage, xPct: nextX, yPct: nextY });
    },
    [draftPin, canPlaceOnCurrentPage, clampedPage, onPlacePin],
  );

  const showDraftPin = draftPin !== null && draftPin.pageNo === clampedPage;

  useEffect(() => {
    if (showDraftPin && focusDraftPinRef.current) {
      focusDraftPinRef.current = false;
      draftPinButtonRef.current?.focus();
    }
  }, [showDraftPin]);

  return (
    <div className="space-y-2.5" data-testid={testIdPrefix}>
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/30 px-3 py-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <Badge variant="outline" className="font-mono text-xs tabular-nums">
            v{revision.revisionNo}
          </Badge>
          <span className="max-w-60 truncate font-medium text-foreground">
            {revision.filename}
          </span>
          <span className="hidden sm:inline">
            {canPlaceOnCurrentPage ? labels.clickToPinHint : labels.readOnlyHint}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {isPdf && totalPages > 1 && (
            <div className="flex items-center gap-1" data-testid={`${testIdPrefix}-pdf-pager`}>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11 min-w-11 px-2 md:min-h-8 md:min-w-8"
                aria-label={labels.pdfPrevPageAria}
                disabled={clampedPage <= 1}
                onClick={() => onPageChange(Math.max(1, clampedPage - 1))}
                data-testid={`${testIdPrefix}-page-prev`}
              >
                <ProjectIcon name="back" className="size-3.5" />
              </Button>
              <NativeSelect
                aria-label={labels.pdfPageSelectAria}
                value={String(clampedPage)}
                onChange={(e) => onPageChange(Number(e.target.value) || 1)}
                className="w-24 [&>select]:min-h-11 md:[&>select]:min-h-8"
                data-testid={`${testIdPrefix}-page-select`}
              >
                {Array.from({ length: totalPages }, (_, idx) => idx + 1).map((page) => (
                  <NativeSelectOption key={page} value={String(page)}>
                    {labels.pdfPageLabel(page, totalPages)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11 min-w-11 px-2 md:min-h-8 md:min-w-8"
                aria-label={labels.pdfNextPageAria}
                disabled={clampedPage >= totalPages}
                onClick={() => onPageChange(Math.min(totalPages, clampedPage + 1))}
                data-testid={`${testIdPrefix}-page-next`}
              >
                <ProjectIcon name="cornerDownRight" className="size-3.5" />
              </Button>
            </div>
          )}

          {canPlaceOnCurrentPage && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11 md:min-h-8"
              disabled={!isVisualReady}
              onClick={() => {
                if (draftPinButtonRef.current) {
                  focusDraftPinRef.current = false;
                  draftPinButtonRef.current.focus();
                } else {
                  focusDraftPinRef.current = true;
                }
                onPlacePin({ pageNo: clampedPage, xPct: '50.0000', yPct: '50.0000' });
              }}
              data-testid={`${testIdPrefix}-keyboard-pin-btn`}
            >
              <ProjectIcon name="plus" className="size-3.5" />
              <span>{labels.addPinKeyboardBtn}</span>
            </Button>
          )}

          {onDownload && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11 md:min-h-8"
              onClick={onDownload}
              data-testid={`${testIdPrefix}-download-btn`}
            >
              <ProjectIcon name="download" className="size-3.5" />
              <span>{labels.downloadBtn}</span>
            </Button>
          )}
        </div>
      </div>

      <div
        className="relative flex items-center justify-center overflow-hidden rounded-lg border border-border bg-image-surface"
        role="region"
        aria-label={labels.canvasAria}
      >
        {!safeMime ? (
          <div className="flex min-h-64 flex-col items-center justify-center gap-2 p-6 text-center text-sm text-muted-foreground">
            <ProjectIcon name="alertTriangle" className="size-5 text-warning" />
            <p>{labels.unsupportedPreview}</p>
          </div>
        ) : loading ? (
          <div
            className="flex min-h-72 flex-col items-center justify-center gap-2 p-6 text-center text-xs text-muted-foreground"
            role="status"
            aria-live="polite"
            data-testid={`${testIdPrefix}-loading`}
          >
            <ProjectIcon name="file" className="size-5 animate-pulse" />
            <p>{labels.loadingPreview}</p>
          </div>
        ) : effectiveError ? (
          <div
            className="flex min-h-72 flex-col items-center justify-center gap-3 p-6 text-center"
            data-testid={`${testIdPrefix}-error`}
          >
            <ProjectIcon name="alertTriangle" className="size-5 text-destructive" />
            <p className="max-w-md text-xs text-destructive">
              {effectiveError || labels.loadErrorFallback}
            </p>
            {onRetryLoad && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11 md:min-h-8"
                onClick={() => {
                  setImageErrorKey(null);
                  onRetryLoad();
                }}
                data-testid={`${testIdPrefix}-retry-btn`}
              >
                {labels.retryBtn}
              </Button>
            )}
          </div>
        ) : (
          <div
            ref={surfaceRef}
            onClick={handleSurfaceClick}
            data-testid={`${testIdPrefix}-surface`}
            data-page-no={String(clampedPage)}
            className={cn(
              'relative mx-auto w-fit max-w-full select-none',
              canPlaceOnCurrentPage && isVisualReady ? 'cursor-crosshair' : 'cursor-default',
              showPdfFallback && 'w-full aspect-[4/3] min-h-80 bg-card',
            )}
          >
            {isImage && blobUrl ? (
              <img
                src={blobUrl}
                alt={revision.filename}
                draggable={false}
                onLoad={() => {
                  if (currentImageKey) {
                    setImageErrorKey((prev) => (prev === currentImageKey ? null : prev));
                    setImageLoadedKey(currentImageKey);
                  }
                }}
                onError={() => {
                  if (currentImageKey) {
                    setImageLoadedKey((prev) => (prev === currentImageKey ? null : prev));
                    setImageErrorKey(currentImageKey);
                  }
                }}
                data-testid={`${testIdPrefix}-image`}
                className="block h-auto max-h-[68vh] w-auto max-w-full"
              />
            ) : isPdf && (blob || blobUrl) ? (
              <div className="relative" data-testid={`${testIdPrefix}-pdf-stage`}>
                <canvas
                  ref={pdfCanvasRef}
                  aria-label={`${revision.filename} (${labels.pdfPageLabel(clampedPage, totalPages)})`}
                  data-testid={`${testIdPrefix}-pdf-canvas`}
                  className={cn(
                    'block !h-auto max-h-[68vh] !w-auto max-w-full bg-card',
                    showPdfFallback && 'hidden',
                  )}
                />
                {showPdfFallback && (
                  <div
                    className="flex min-h-72 flex-col items-center justify-center gap-2 p-6 text-center text-xs text-muted-foreground"
                    data-testid={`${testIdPrefix}-pdf-fallback`}
                  >
                    <ProjectIcon name="file" className="size-6" />
                    <p className="font-medium text-foreground">{labels.pdfFallbackTitle}</p>
                    <p className="max-w-md">{labels.pdfFallbackHint}</p>
                    <Badge variant="outline" className="tabular-nums">
                      {labels.pdfPageLabel(clampedPage, totalPages)}
                    </Badge>
                    {onRetryLoad && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="mt-1 min-h-11 md:min-h-8"
                        onClick={() => {
                          setPdfDocLoadFailed(false);
                          setPdfFailedPage(null);
                          onRetryLoad();
                        }}
                        data-testid={`${testIdPrefix}-pdf-retry-btn`}
                      >
                        {labels.retryBtn}
                      </Button>
                    )}
                  </div>
                )}
              </div>
            ) : (
              <div className="flex min-h-64 flex-col items-center justify-center gap-2 p-6 text-center text-xs text-muted-foreground">
                <ProjectIcon name="file" className="size-6" />
                <p>{revision.filename}</p>
              </div>
            )}

            {visiblePins.map((pin, index) => {
              const isSelected = pin.id === selectedPinId;
              const isResolved = pin.status === 'resolved';
              const isClientPin = pin.tainted || pin.authorKind === 'client';
              return (
                <button
                  key={pin.id}
                  ref={(node) => {
                    if (node) {
                      pinButtonRefs.current.set(pin.id, node);
                    } else {
                      pinButtonRefs.current.delete(pin.id);
                    }
                  }}
                  type="button"
                  data-proof-pin-marker="true"
                  data-testid={`${testIdPrefix}-pin-${pin.pinNo}`}
                  aria-label={labels.pinMarkerAria(pin.pinNo, pin.authorName, pinSnippet(pin.body))}
                  aria-pressed={isSelected}
                  onClick={(e) => {
                    e.stopPropagation();
                    onSelectPin(pin.id);
                  }}
                  onKeyDown={(e) => handlePinKeyDown(e, index)}
                  style={{ left: `${pin.xPct}%`, top: `${pin.yPct}%` }}
                  className={cn(
                    'group absolute z-10 flex size-11 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:size-9',
                    isSelected && 'z-20',
                  )}
                >
                  <span
                    className={cn(
                      'flex size-7 items-center justify-center rounded-full border-2 border-card text-xs font-bold tabular-nums shadow-sm transition-transform',
                      isResolved
                        ? 'bg-success text-primary-foreground'
                        : isClientPin
                          ? 'bg-warning text-foreground'
                          : 'bg-primary text-primary-foreground',
                      isSelected ? 'scale-115 ring-2 ring-ring' : 'group-hover:scale-105',
                    )}
                  >
                    {pin.pinNo}
                  </span>
                </button>
              );
            })}

            {showDraftPin && (
              <button
                ref={draftPinButtonRef}
                type="button"
                data-proof-pin-marker="true"
                aria-label={`${labels.draftPinAria} (${draftPin.xPct}%, ${draftPin.yPct}%)`}
                data-testid={`${testIdPrefix}-draft-pin`}
                onClick={(e) => e.stopPropagation()}
                onKeyDown={handleDraftPinKeyDown}
                style={{ left: `${draftPin.xPct}%`, top: `${draftPin.yPct}%` }}
                className="absolute z-30 flex size-11 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:size-9"
              >
                <span className="flex size-7 items-center justify-center rounded-full border-2 border-card bg-destructive text-xs font-bold text-primary-foreground shadow-sm">
                  +
                </span>
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
