// SPDX-License-Identifier: AGPL-3.0-only
// Multi-page pure-JS PDF canvas viewer with an exact normalized [0..1] overlay frame (#3325),
// lazy continuous multi-page rendering, fit-to-width scaling, and page-jump navigation (#8052).
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { cn } from '@ludy/ui/lib/utils';
import { Button } from '@ludy/ui/components/button';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { loadPdfDocument, PDF_UNSUPPORTED_IMAGE_DECODER_ERROR, type PdfDocumentHandle } from '../../lib/sign-pdf.ts';
import {
  computeFitToWidthScale,
  computeLazyPageWindow,
  DEFAULT_PDF_PAGE_SIZE,
  PageDimensionCache,
  releaseCanvasMemory,
} from '../../lib/sign-pdf-lazy.ts';
import { ErrorText, RowsSkeleton } from '../ui.tsx';
import { PdfCompactReader } from './pdf-compact-reader.tsx';
import type { SignFieldType } from '../../lib/sign-fields.ts';
import {
  STUDIO_DRAG_MIME,
  computeDropNormalizedCoords,
  decodeStudioContactPresetDragPayload,
  decodeStudioDragPayload,
  type StudioContactPresetId,
} from '../../lib/sign-prepare-studio.ts';

export interface PdfCanvasViewerProps {
  pdfBytes: Uint8Array | null;
  pageNumber: number;
  pageCount: number;
  scale: number;
  onPageChange: (nextPage: number) => void;
  onScaleChange: (nextScale: number) => void;
  onPageCountDetected?: (count: number) => void;
  onRenderStatusChange?: (status: { rendered: boolean; error: string | null }) => void;
  onSurfaceClick?: (pageNumber: number, xNorm: number, yNorm: number) => void;
  onPaletteDrop?: ((fieldType: SignFieldType, pageNumber: number, xNorm: number, yNorm: number) => void) | undefined;
  onContactPresetDrop?:
    | ((presetId: StudioContactPresetId, pageNumber: number, xNorm: number, yNorm: number) => void)
    | undefined;
  renderOverlay?: (pageNumber: number) => ReactNode;
  className?: string;
  panelId?: string | undefined;
  panelRole?: 'tabpanel' | undefined;
  panelAriaLabelledBy?: string | undefined;
  /** 'top' (default) keeps the card header above the PDF; 'floating-bottom' consolidates all canvas controls into one bottom pill inside Studio. */
  controlsPlacement?: 'top' | 'floating-bottom' | undefined;
  snappingEnabled?: boolean | undefined;
  onToggleSnapping?: (() => void) | undefined;
  /** Optional localized labels supplied by Studio so public signing chunks do not pull in sign.prepareStudio. */
  floatingLabels?: {
    readonly toolbarLabel: string;
    readonly snappingToggle: string;
    readonly compactReaderShortLabel: string;
    readonly compactReaderExitShortLabel: string;
    readonly zoomGroupLabel: string;
  } | undefined;
}

type PdfViewMode = 'single' | 'continuous';

const MIN_SCALE = 0.4;
const MAX_SCALE = 2.0;
const LAZY_WINDOW_RADIUS = 1;
const DIMENSION_PREFETCH_RADIUS = 2;
const CONTAINER_HORIZONTAL_PADDING_PX = 28;

export interface RenderedPdfTarget {
  doc: PdfDocumentHandle;
  page: number;
  scale: number;
}

export function isCurrentPdfTargetRendered(params: {
  pdfBytes: Uint8Array | null;
  doc: PdfDocumentHandle | null;
  pageSize: { width: number; height: number } | null;
  loadingDoc: boolean;
  renderingPage: boolean;
  renderError: string | null;
  renderedTarget: RenderedPdfTarget | null;
  safePage: number;
  scale: number;
}): boolean {
  const { pdfBytes, doc, pageSize, loadingDoc, renderingPage, renderError, renderedTarget, safePage, scale } = params;
  const targetMatches =
    renderedTarget !== null &&
    doc !== null &&
    renderedTarget.doc === doc &&
    renderedTarget.page === safePage &&
    renderedTarget.scale === scale;
  return Boolean(
    pdfBytes &&
      pdfBytes.byteLength > 0 &&
      doc &&
      pageSize &&
      !loadingDoc &&
      !renderingPage &&
      targetMatches &&
      !renderError,
  );
}

export const PdfCanvasViewer = memo(function PdfCanvasViewer({
  pdfBytes,
  pageNumber,
  pageCount,
  scale,
  onPageChange,
  onScaleChange,
  onPageCountDetected,
  onRenderStatusChange,
  onSurfaceClick,
  onPaletteDrop,
  onContactPresetDrop,
  renderOverlay,
  className,
  panelId,
  panelRole,
  panelAriaLabelledBy,
  controlsPlacement = 'top',
  snappingEnabled,
  onToggleSnapping,
  floatingLabels,
}: PdfCanvasViewerProps) {
  const t = useTranslations('sign.fields');
  const tReader = useTranslations('sign.compactReader');
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const pageCanvasesRef = useRef<Map<number, HTMLCanvasElement>>(new Map());
  const pageSurfacesRef = useRef<Map<number, HTMLDivElement>>(new Map());
  const pageCanvasRefCallbacksRef = useRef<Map<number, (el: HTMLCanvasElement | null) => void>>(new Map());
  const pageSurfaceRefCallbacksRef = useRef<Map<number, (el: HTMLDivElement | null) => void>>(new Map());
  const renderedContinuousRef = useRef<Map<number, { doc: PdfDocumentHandle; scale: number }>>(new Map());
  const dimensionCacheRef = useRef<PageDimensionCache>(new PageDimensionCache());
  const suppressObserverUntilRef = useRef<number>(0);
  const pendingContinuousScrollPageRef = useRef<number | null>(null);
  const onPageChangeRef = useRef(onPageChange);
  const onScaleChangeRef = useRef(onScaleChange);
  onPageChangeRef.current = onPageChange;
  onScaleChangeRef.current = onScaleChange;
  const safePageRef = useRef(1);

  const [doc, setDoc] = useState<PdfDocumentHandle | null>(null);
  const [loadingDoc, setLoadingDoc] = useState(false);
  const [renderingPage, setRenderingPage] = useState(false);
  const [renderError, setRenderError] = useState<string | null>(null);
  const [pageSize, setPageSize] = useState<{ width: number; height: number } | null>(null);
  const [renderedTarget, setRenderedTarget] = useState<RenderedPdfTarget | null>(null);
  const [viewMode, setViewMode] = useState<PdfViewMode>('single');
  const [fitWidth, setFitWidth] = useState(false);
  const [readerMode, setReaderMode] = useState(false);
  const [dimensionsVersion, setDimensionsVersion] = useState(0);
  const [dragOverPage, setDragOverPage] = useState<number | null>(null);

  // Reset bitmap backing stores when switching documents without clearing mounted DOM refs.
  const resetContinuousBitmaps = useCallback(() => {
    for (const canvas of pageCanvasesRef.current.values()) {
      releaseCanvasMemory(canvas);
    }
    renderedContinuousRef.current.clear();
  }, []);

  const setSingleCanvasRef = useCallback((el: HTMLCanvasElement | null) => {
    if (!el && canvasRef.current) {
      releaseCanvasMemory(canvasRef.current);
    }
    canvasRef.current = el;
  }, []);

  const getContinuousCanvasRef = useCallback((page: number) => {
    let callback = pageCanvasRefCallbacksRef.current.get(page);
    if (!callback) {
      callback = (el: HTMLCanvasElement | null) => {
        if (el) {
          pageCanvasesRef.current.set(page, el);
        } else {
          const prev = pageCanvasesRef.current.get(page);
          if (prev) {
            releaseCanvasMemory(prev);
            pageCanvasesRef.current.delete(page);
            renderedContinuousRef.current.delete(page);
          }
        }
      };
      pageCanvasRefCallbacksRef.current.set(page, callback);
    }
    return callback;
  }, []);

  const getContinuousSurfaceRef = useCallback((page: number) => {
    let callback = pageSurfaceRefCallbacksRef.current.get(page);
    if (!callback) {
      callback = (el: HTMLDivElement | null) => {
        if (el) {
          pageSurfacesRef.current.set(page, el);
        } else {
          pageSurfacesRef.current.delete(page);
        }
      };
      pageSurfaceRefCallbacksRef.current.set(page, callback);
    }
    return callback;
  }, []);

  useEffect(() => {
    const pageCanvases = pageCanvasesRef.current;
    const renderedContinuous = renderedContinuousRef.current;
    return () => {
      for (const canvas of pageCanvases.values()) {
        releaseCanvasMemory(canvas);
      }
      pageCanvases.clear();
      renderedContinuous.clear();
    };
  }, []);

  useEffect(() => {
    dimensionCacheRef.current.clear();
    resetContinuousBitmaps();
    setDimensionsVersion((v) => v + 1);

    if (!pdfBytes || pdfBytes.byteLength === 0) {
      setDoc(null);
      setPageSize(null);
      setRenderedTarget(null);
      setRenderError(null);
      setLoadingDoc(false);
      setRenderingPage(false);
      return;
    }
    let cancelled = false;
    let loadedHandle: PdfDocumentHandle | null = null;
    setDoc(null);
    setPageSize(null);
    setRenderedTarget(null);
    setLoadingDoc(true);
    setRenderError(null);

    loadPdfDocument(pdfBytes)
      .then((handle) => {
        if (cancelled) {
          void handle.destroy();
          return;
        }
        loadedHandle = handle;
        setDoc(handle);
        onPageCountDetected?.(handle.pageCount);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setRenderError(error instanceof Error ? error.message : 'PDF_RENDER_FAILED');
      })
      .finally(() => {
        if (!cancelled) setLoadingDoc(false);
      });

    return () => {
      cancelled = true;
      if (loadedHandle) {
        void loadedHandle.destroy();
      }
    };
  }, [pdfBytes, onPageCountDetected, resetContinuousBitmaps]);

  const effectiveTotal = Math.max(1, doc?.pageCount ?? pageCount);
  const safePage = Math.min(effectiveTotal, Math.max(1, pageNumber));
  safePageRef.current = safePage;
  const isMultiPage = effectiveTotal > 1;
  const effectiveViewMode: PdfViewMode = isMultiPage ? viewMode : 'single';

  const lazyWindowPages = useMemo(
    () => computeLazyPageWindow(safePage, effectiveTotal, LAZY_WINDOW_RADIUS),
    [safePage, effectiveTotal],
  );
  const lazyWindowSet = useMemo(() => new Set(lazyWindowPages), [lazyWindowPages]);

  // Prefetch adjacent page dimensions so lazy placeholders keep exact aspect-ratio height (zero CLS).
  useEffect(() => {
    if (!doc) return;
    let cancelled = false;
    const pagesToPrefetch = computeLazyPageWindow(safePage, effectiveTotal, DIMENSION_PREFETCH_RADIUS);

    void (async () => {
      let updated = false;
      for (const page of pagesToPrefetch) {
        if (cancelled) return;
        if (dimensionCacheRef.current.has(page)) continue;
        try {
          const size = await doc.getPageSize(page);
          if (cancelled) return;
          dimensionCacheRef.current.set(page, size);
          updated = true;
        } catch {
          // Non-fatal: fallback dimensions remain in use.
        }
      }
      if (!cancelled && updated) {
        setDimensionsVersion((v) => v + 1);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [doc, safePage, effectiveTotal]);

  // Evict offscreen canvases outside the lazy window to keep mobile RAM bounded.
  useEffect(() => {
    if (effectiveViewMode !== 'continuous') {
      resetContinuousBitmaps();
      return;
    }
    for (const [page, canvas] of pageCanvasesRef.current.entries()) {
      if (!lazyWindowSet.has(page)) {
        releaseCanvasMemory(canvas);
        renderedContinuousRef.current.delete(page);
      }
    }
  }, [effectiveViewMode, lazyWindowSet, resetContinuousBitmaps]);

  // Single-page render effect (default mode and all 1-page documents).
  useEffect(() => {
    if (readerMode) return;
    if (effectiveViewMode !== 'single') return;
    if (!doc || !canvasRef.current) return;
    const controller = new AbortController();
    setRenderingPage(true);
    setRenderedTarget(null);

    doc
      .renderPage(safePage, canvasRef.current, scale, controller.signal)
      .then((size) => {
        if (!controller.signal.aborted) {
          if (scale > 0) {
            dimensionCacheRef.current.set(safePage, { width: size.width / scale, height: size.height / scale });
          }
          setPageSize(size);
          setRenderedTarget({ doc, page: safePage, scale });
          setRenderError(null);
        }
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        if (error instanceof DOMException && error.name === 'AbortError') return;
        setRenderedTarget(null);
        setRenderError(error instanceof Error ? error.message : 'PDF_PAGE_ERROR');
      })
      .finally(() => {
        if (!controller.signal.aborted) setRenderingPage(false);
      });

    return () => {
      controller.abort();
    };
  }, [doc, effectiveViewMode, readerMode, safePage, scale]);

  // Continuous multi-page lazy render effect: active page renders first, then adjacent window pages.
  useEffect(() => {
    if (readerMode) return;
    if (effectiveViewMode !== 'continuous' || !doc) return;
    const controller = new AbortController();
    const activeCanvas = pageCanvasesRef.current.get(safePage);
    const activeRecord = renderedContinuousRef.current.get(safePage);
    const activeAlreadyRendered =
      activeRecord !== undefined &&
      activeRecord.doc === doc &&
      activeRecord.scale === scale &&
      activeCanvas !== undefined &&
      activeCanvas.width > 0 &&
      activeCanvas.height > 0;

    if (!activeAlreadyRendered) {
      setRenderingPage(true);
      setRenderedTarget(null);
    }

    void (async () => {
      for (const page of lazyWindowPages) {
        if (controller.signal.aborted) return;
        const canvas = pageCanvasesRef.current.get(page);
        if (!canvas) continue;
        const prev = renderedContinuousRef.current.get(page);
        const isAlreadyRendered =
          prev !== undefined && prev.doc === doc && prev.scale === scale && canvas.width > 0 && canvas.height > 0;

        if (isAlreadyRendered) {
          if (page === safePage) {
            const scaled = dimensionCacheRef.current.getScaledSize(page, scale, DEFAULT_PDF_PAGE_SIZE);
            setPageSize(scaled);
            setRenderedTarget({ doc, page: safePage, scale });
            setRenderError(null);
            setRenderingPage(false);
          }
          continue;
        }

        try {
          const size = await doc.renderPage(page, canvas, scale, controller.signal);
          if (controller.signal.aborted) return;
          if (scale > 0) {
            dimensionCacheRef.current.set(page, { width: size.width / scale, height: size.height / scale });
            setDimensionsVersion((v) => v + 1);
          }
          renderedContinuousRef.current.set(page, { doc, scale });
          if (page === safePage) {
            setPageSize(size);
            setRenderedTarget({ doc, page: safePage, scale });
            setRenderError(null);
            setRenderingPage(false);
          }
        } catch (error: unknown) {
          if (controller.signal.aborted) return;
          if (error instanceof DOMException && error.name === 'AbortError') return;
          if (page === safePage) {
            setRenderedTarget(null);
            setRenderError(error instanceof Error ? error.message : 'PDF_PAGE_ERROR');
            setRenderingPage(false);
          }
        }
      }
    })();

    return () => {
      controller.abort();
    };
  }, [doc, effectiveViewMode, lazyWindowPages, readerMode, safePage, scale]);

  // Feature-detected ResizeObserver for Fit-to-Width mode.
  const applyFitToWidth = useCallback(() => {
    const container = scrollContainerRef.current;
    if (!container) return;
    const containerWidth = container.clientWidth - CONTAINER_HORIZONTAL_PADDING_PX;
    if (containerWidth <= 0) return;
    const baseWidthPt =
      dimensionCacheRef.current.get(safePage)?.width ??
      dimensionCacheRef.current.get(1)?.width ??
      DEFAULT_PDF_PAGE_SIZE.width;
    const nextScale = computeFitToWidthScale(containerWidth, baseWidthPt, MIN_SCALE, MAX_SCALE);
    if (Math.abs(nextScale - scale) >= 0.01) {
      onScaleChangeRef.current(nextScale);
    }
  }, [safePage, scale]);

  useEffect(() => {
    if (!fitWidth || readerMode) return;
    applyFitToWidth();
    const container = scrollContainerRef.current;
    if (!container || typeof ResizeObserver === 'undefined') return;

    const observer = new ResizeObserver(() => {
      applyFitToWidth();
    });
    observer.observe(container);
    return () => {
      observer.disconnect();
    };
  }, [fitWidth, readerMode, applyFitToWidth, dimensionsVersion]);

  // Feature-detected IntersectionObserver to sync active page while scrolling in continuous mode.
  useEffect(() => {
    if (readerMode || effectiveViewMode !== 'continuous' || typeof IntersectionObserver === 'undefined') return;

    const ratios = new Map<number, number>();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const rawPage = (entry.target as HTMLElement).dataset['pageNumber'];
          const page = rawPage ? Number(rawPage) : Number.NaN;
          if (Number.isInteger(page) && page >= 1) {
            ratios.set(page, entry.isIntersecting ? entry.intersectionRatio : 0);
          }
        }
        if (Date.now() < suppressObserverUntilRef.current) return;
        let bestPage = -1;
        let bestRatio = 0.25;
        for (const [page, ratio] of ratios.entries()) {
          if (ratio > bestRatio) {
            bestRatio = ratio;
            bestPage = page;
          }
        }
        if (bestPage >= 1 && bestPage <= effectiveTotal && bestPage !== safePageRef.current) {
          onPageChangeRef.current(bestPage);
        }
      },
      { root: null, threshold: [0.25, 0.5, 0.75] },
    );

    for (const surface of pageSurfacesRef.current.values()) {
      observer.observe(surface);
    }
    return () => {
      observer.disconnect();
    };
  }, [effectiveViewMode, effectiveTotal, readerMode]);

  // Flush deferred continuous-mode scroll after returning from Compact Reader once page surfaces remount.
  useEffect(() => {
    if (readerMode || effectiveViewMode !== 'continuous') return;
    const target = pendingContinuousScrollPageRef.current;
    if (target === null) return;
    pendingContinuousScrollPageRef.current = null;
    const clamped = Math.min(effectiveTotal, Math.max(1, target));
    suppressObserverUntilRef.current = Date.now() + 300;
    pageSurfacesRef.current.get(clamped)?.scrollIntoView?.({ block: 'start', behavior: 'auto' });
  }, [readerMode, effectiveViewMode, effectiveTotal]);

  const displayRenderError =
    renderError === PDF_UNSUPPORTED_IMAGE_DECODER_ERROR ? t('unsupportedImageDecoder') : renderError;

  useEffect(() => {
    const rendered = isCurrentPdfTargetRendered({
      pdfBytes,
      doc,
      pageSize,
      loadingDoc,
      renderingPage,
      renderError: displayRenderError,
      renderedTarget,
      safePage,
      scale,
    });
    onRenderStatusChange?.({ rendered, error: displayRenderError });
  }, [
    pdfBytes,
    doc,
    pageSize,
    loadingDoc,
    renderingPage,
    renderedTarget,
    safePage,
    scale,
    displayRenderError,
    onRenderStatusChange,
  ]);

  const handleJumpToPage = useCallback(
    (nextPage: number) => {
      const clamped = Math.min(effectiveTotal, Math.max(1, nextPage));
      onPageChange(clamped);
      if (effectiveViewMode === 'continuous') {
        suppressObserverUntilRef.current = Date.now() + 300;
        const targetSurface = pageSurfacesRef.current.get(clamped);
        targetSurface?.scrollIntoView?.({ block: 'start', behavior: 'auto' });
      }
    },
    [effectiveTotal, effectiveViewMode, onPageChange],
  );

  const handleSurfaceClick = (event: React.MouseEvent<HTMLDivElement>) => {
    if (!onSurfaceClick || !surfaceRef.current) return;
    if (event.target !== surfaceRef.current && event.target !== canvasRef.current) return;
    const rect = surfaceRef.current.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const xNorm = (event.clientX - rect.left) / rect.width;
    const yNorm = (event.clientY - rect.top) / rect.height;
    onSurfaceClick(safePage, xNorm, yNorm);
  };

  const hasDropHandler = Boolean(onPaletteDrop || onContactPresetDrop);

  const handleSurfaceDragOver = (page: number, event: React.DragEvent<HTMLDivElement>) => {
    if (!hasDropHandler) return;
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = 'copy';
    }
    if (dragOverPage !== page) {
      setDragOverPage(page);
    }
  };

  const handleSurfaceDragLeave = (page: number, event: React.DragEvent<HTMLDivElement>) => {
    if (!hasDropHandler) return;
    const nextTarget = event.relatedTarget as Node | null;
    if (nextTarget && event.currentTarget.contains(nextTarget)) return;
    if (dragOverPage === page) {
      setDragOverPage(null);
    }
  };

  const handleSurfaceDrop = (page: number, surfaceEl: HTMLDivElement | null, event: React.DragEvent<HTMLDivElement>) => {
    if (!hasDropHandler || !surfaceEl) return;
    event.preventDefault();
    setDragOverPage(null);
    const rawPayload =
      event.dataTransfer?.getData(STUDIO_DRAG_MIME) || event.dataTransfer?.getData('text/plain') || '';
    const rect = surfaceEl.getBoundingClientRect();
    const coords = computeDropNormalizedCoords(event.clientX, event.clientY, rect);
    if (!coords) return;
    const presetId = decodeStudioContactPresetDragPayload(rawPayload);
    if (presetId && onContactPresetDrop) {
      onContactPresetDrop(presetId, page, coords.xNorm, coords.yNorm);
      return;
    }
    const fieldType = decodeStudioDragPayload(rawPayload);
    if (!fieldType || !onPaletteDrop) return;
    onPaletteDrop(fieldType, page, coords.xNorm, coords.yNorm);
  };

  const handleContinuousSurfaceClick = (page: number, event: React.MouseEvent<HTMLDivElement>) => {
    if (!onSurfaceClick) return;
    const surface = pageSurfacesRef.current.get(page);
    const canvas = pageCanvasesRef.current.get(page);
    if (!surface) return;
    if (event.target !== surface && event.target !== canvas) return;
    const rect = surface.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const xNorm = (event.clientX - rect.left) / rect.width;
    const yNorm = (event.clientY - rect.top) / rect.height;
    onSurfaceClick(page, xNorm, yNorm);
  };

  const pageNumbers = useMemo(
    () => Array.from({ length: effectiveTotal }, (_, index) => index + 1),
    [effectiveTotal],
  );

  const fallbackPageSize = useMemo(() => {
    if (pageSize && scale > 0) {
      return { width: pageSize.width / scale, height: pageSize.height / scale };
    }
    return DEFAULT_PDF_PAGE_SIZE;
  }, [pageSize, scale]);

  const isFloatingBottom = controlsPlacement === 'floating-bottom';

  const topToolbarNode = !isFloatingBottom ? (
    <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-card px-3 py-2">
      <div className="flex flex-wrap items-center gap-1.5">
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="min-h-9 max-md:min-h-11"
          disabled={safePage <= 1}
          onClick={() => handleJumpToPage(safePage - 1)}
          aria-label={t('prevPage')}
        >
          {t('prevPage')}
        </Button>
        <span className="px-2 text-xs font-medium text-foreground" data-testid="pdf-page-indicator">
          {t('pageNav', { current: String(safePage), total: String(effectiveTotal) })}
        </span>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="min-h-9 max-md:min-h-11"
          disabled={safePage >= effectiveTotal}
          onClick={() => handleJumpToPage(safePage + 1)}
          aria-label={t('nextPage')}
        >
          {t('nextPage')}
        </Button>
        {isMultiPage ? (
          <NativeSelect
            size="sm"
            aria-label={t('jumpToPage')}
            data-testid="pdf-page-jump"
            value={String(safePage)}
            onChange={(event) => {
              const next = Number(event.target.value);
              if (Number.isInteger(next) && next >= 1 && next <= effectiveTotal) {
                handleJumpToPage(next);
              }
            }}
          >
            {pageNumbers.map((page) => (
              <NativeSelectOption key={page} value={String(page)}>
                {t('pageOption', { page: String(page) })}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        {isMultiPage ? (
          <div role="group" aria-label={t('viewModeGroup')} className="flex items-center gap-1">
            <Button
              type="button"
              variant={effectiveViewMode === 'single' ? 'secondary' : 'outline'}
              size="sm"
              className="min-h-9 max-md:min-h-11"
              aria-pressed={effectiveViewMode === 'single'}
              data-testid="pdf-view-mode-single"
              onClick={() => setViewMode('single')}
            >
              {t('viewSinglePage')}
            </Button>
            <Button
              type="button"
              variant={effectiveViewMode === 'continuous' ? 'secondary' : 'outline'}
              size="sm"
              className="min-h-9 max-md:min-h-11"
              aria-pressed={effectiveViewMode === 'continuous'}
              data-testid="pdf-view-mode-continuous"
              onClick={() => setViewMode('continuous')}
            >
              {t('viewAllPages')}
            </Button>
          </div>
        ) : null}

        <Button
          type="button"
          variant={readerMode ? 'secondary' : 'outline'}
          size="sm"
          className="min-h-9 max-md:min-h-11"
          aria-pressed={readerMode}
          data-testid="pdf-compact-reader-toggle"
          onClick={() => {
            if (readerMode && effectiveViewMode === 'continuous') {
              pendingContinuousScrollPageRef.current = safePage;
            }
            setReaderMode((prev) => !prev);
          }}
        >
          {readerMode ? tReader('exitToggle') : tReader('toggle')}
        </Button>

        <Button
          type="button"
          variant={fitWidth ? 'secondary' : 'outline'}
          size="sm"
          className="min-h-9 max-md:min-h-11"
          aria-pressed={fitWidth}
          data-testid="pdf-fit-width-toggle"
          onClick={() => setFitWidth((prev) => !prev)}
        >
          {t('fitWidth')}
        </Button>

        <Button
          type="button"
          variant="outline"
          size="sm"
          className="min-h-9 max-md:min-h-11 max-md:min-w-11"
          disabled={scale <= MIN_SCALE}
          onClick={() => {
            setFitWidth(false);
            onScaleChange(Math.max(MIN_SCALE, Math.round((scale - 0.15) * 100) / 100));
          }}
          aria-label={t('zoomOut')}
        >
          -
        </Button>
        <span className="min-w-12 text-center text-xs tabular-nums text-muted-foreground">{Math.round(scale * 100)}%</span>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="min-h-9 max-md:min-h-11 max-md:min-w-11"
          disabled={scale >= MAX_SCALE}
          onClick={() => {
            setFitWidth(false);
            onScaleChange(Math.min(MAX_SCALE, Math.round((scale + 0.15) * 100) / 100));
          }}
          aria-label={t('zoomIn')}
        >
          +
        </Button>
      </div>
    </div>
  ) : null;

  const floatingBottomPillNode = isFloatingBottom ? (
    <div className="pointer-events-none sticky bottom-3 z-30 mt-auto flex justify-center px-1 pt-3">
      <div
        role="toolbar"
        aria-orientation="horizontal"
        aria-label={floatingLabels?.toolbarLabel ?? t('paletteTitle')}
        data-testid="pdf-floating-toolbar"
        className="pointer-events-auto flex max-w-full flex-nowrap items-center gap-0.5 overflow-x-auto rounded-full border border-border bg-card/95 px-1.5 py-1 shadow-sm backdrop-blur-md snap-x snap-proximity [scrollbar-width:none] [&::-webkit-scrollbar]:hidden motion-safe:transition-shadow lg:gap-1"
      >
        <div role="group" aria-label={t('pageNav', { current: String(safePage), total: String(effectiveTotal) })} className="flex shrink-0 items-center gap-0.5">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="min-h-11 min-w-11 shrink-0 rounded-full px-2 text-xs lg:min-h-9 lg:min-w-8 lg:px-1.5"
            disabled={safePage <= 1}
            onClick={() => handleJumpToPage(safePage - 1)}
            aria-label={t('prevPage')}
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="size-4">
              <path d="m15 18-6-6 6-6" />
            </svg>
          </Button>
          <span className="shrink-0 whitespace-nowrap px-1 text-xs font-medium tabular-nums text-foreground" data-testid="pdf-page-indicator">
            {t('pageNav', { current: String(safePage), total: String(effectiveTotal) })}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="min-h-11 min-w-11 shrink-0 rounded-full px-2 text-xs lg:min-h-9 lg:min-w-8 lg:px-1.5"
            disabled={safePage >= effectiveTotal}
            onClick={() => handleJumpToPage(safePage + 1)}
            aria-label={t('nextPage')}
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="size-4">
              <path d="m9 18 6-6-6-6" />
            </svg>
          </Button>
          {isMultiPage ? (
            <NativeSelect
              size="sm"
              className="flex w-auto shrink-0 items-center [&>select]:min-h-11 [&>select]:rounded-full [&>select]:pr-7 [&>select]:pl-2.5 [&>select]:text-xs [&>select[data-size=sm]]:rounded-full lg:[&>select]:min-h-9 [&>[data-slot=native-select-icon]]:right-1.5"
              aria-label={t('jumpToPage')}
              data-testid="pdf-page-jump"
              value={String(safePage)}
              onChange={(event) => {
                const next = Number(event.target.value);
                if (Number.isInteger(next) && next >= 1 && next <= effectiveTotal) {
                  handleJumpToPage(next);
                }
              }}
            >
              {pageNumbers.map((page) => (
                <NativeSelectOption key={page} value={String(page)}>
                  {t('pageOption', { page: String(page) })}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          ) : null}
        </div>

        <span role="separator" aria-orientation="vertical" className="h-5 shrink-0 border-l border-border" />

        <div role="group" aria-label={t('viewModeGroup')} className="flex shrink-0 items-center gap-0.5 lg:gap-1">
          {isMultiPage ? (
            <>
              <Button
                type="button"
                variant={effectiveViewMode === 'single' ? 'secondary' : 'ghost'}
                size="sm"
                className="min-h-11 shrink-0 whitespace-nowrap rounded-full px-2.5 text-xs lg:min-h-9 lg:px-2"
                aria-pressed={effectiveViewMode === 'single'}
                data-testid="pdf-view-mode-single"
                onClick={() => setViewMode('single')}
              >
                {t('viewSinglePage')}
              </Button>
              <Button
                type="button"
                variant={effectiveViewMode === 'continuous' ? 'secondary' : 'ghost'}
                size="sm"
                className="min-h-11 shrink-0 whitespace-nowrap rounded-full px-2.5 text-xs lg:min-h-9 lg:px-2"
                aria-pressed={effectiveViewMode === 'continuous'}
                data-testid="pdf-view-mode-continuous"
                onClick={() => setViewMode('continuous')}
              >
                {t('viewAllPages')}
              </Button>
            </>
          ) : null}

          <Button
            type="button"
            variant={fitWidth ? 'secondary' : 'ghost'}
            size="sm"
            className="min-h-11 shrink-0 whitespace-nowrap rounded-full px-2.5 text-xs lg:min-h-9 lg:px-2"
            aria-pressed={fitWidth}
            data-testid="pdf-fit-width-toggle"
            onClick={() => setFitWidth((prev) => !prev)}
          >
            {t('fitWidth')}
          </Button>

          {onToggleSnapping ? (
            <Button
              type="button"
              variant={snappingEnabled ? 'secondary' : 'ghost'}
              size="sm"
              className="min-h-11 shrink-0 whitespace-nowrap rounded-full px-2.5 text-xs lg:min-h-9 lg:px-2"
              aria-pressed={Boolean(snappingEnabled)}
              data-testid="studio-snapping-toggle"
              onClick={onToggleSnapping}
            >
              {floatingLabels?.snappingToggle ?? 'Snap'}
            </Button>
          ) : null}

          <Button
            type="button"
            variant={readerMode ? 'secondary' : 'ghost'}
            size="sm"
            className="min-h-11 shrink-0 whitespace-nowrap rounded-full px-2.5 text-xs lg:min-h-9 lg:px-2"
            aria-pressed={readerMode}
            data-testid="pdf-compact-reader-toggle"
            aria-label={readerMode ? tReader('exitToggle') : tReader('toggle')}
            onClick={() => {
              if (readerMode && effectiveViewMode === 'continuous') {
                pendingContinuousScrollPageRef.current = safePage;
              }
              setReaderMode((prev) => !prev);
            }}
          >
            {readerMode
              ? (floatingLabels?.compactReaderExitShortLabel ?? tReader('exitToggle'))
              : (floatingLabels?.compactReaderShortLabel ?? tReader('toggle'))}
          </Button>
        </div>

        <span role="separator" aria-orientation="vertical" className="h-5 shrink-0 border-l border-border" />

        <div role="group" aria-label={floatingLabels?.zoomGroupLabel ?? t('zoomIn')} className="flex shrink-0 items-center gap-0.5">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="min-h-11 min-w-11 shrink-0 rounded-full px-2 text-xs lg:min-h-9 lg:min-w-8 lg:px-1.5"
            disabled={scale <= MIN_SCALE}
            onClick={() => {
              setFitWidth(false);
              onScaleChange(Math.max(MIN_SCALE, Math.round((scale - 0.15) * 100) / 100));
            }}
            aria-label={t('zoomOut')}
            data-testid="studio-zoom-out-btn"
          >
            -
          </Button>
          <span
            className="min-w-10 shrink-0 text-center text-xs font-medium tabular-nums text-foreground"
            data-testid="studio-zoom-value"
          >
            {Math.round(scale * 100)}%
          </span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="min-h-11 min-w-11 shrink-0 rounded-full px-2 text-xs lg:min-h-9 lg:min-w-8 lg:px-1.5"
            disabled={scale >= MAX_SCALE}
            onClick={() => {
              setFitWidth(false);
              onScaleChange(Math.min(MAX_SCALE, Math.round((scale + 0.15) * 100) / 100));
            }}
            aria-label={t('zoomIn')}
            data-testid="studio-zoom-in-btn"
          >
            +
          </Button>
        </div>
      </div>
    </div>
  ) : null;

  return (
    <div
      id={panelId}
      role={panelRole}
      aria-labelledby={panelAriaLabelledBy}
      className={cn(isFloatingBottom && 'relative flex grow shrink-0 flex-col', className)}
      data-testid="pdf-canvas-viewer"
    >
      {topToolbarNode}

      {displayRenderError ? <ErrorText>{displayRenderError}</ErrorText> : null}

      {readerMode ? (
        <div className={cn(isFloatingBottom && 'pb-20')}>
          <PdfCompactReader
            doc={doc}
            pageNumber={safePage}
            pageCount={effectiveTotal}
            onPageChange={handleJumpToPage}
            onReturnToCanvas={(targetPage) => {
              const clamped = Math.min(effectiveTotal, Math.max(1, targetPage));
              if (effectiveViewMode === 'continuous') {
                pendingContinuousScrollPageRef.current = clamped;
              }
              setReaderMode(false);
              handleJumpToPage(clamped);
            }}
          />
        </div>
      ) : (
        <div
          ref={scrollContainerRef}
          className={cn(
            'rounded-lg border bg-muted/40 p-3 sm:p-4',
            isFloatingBottom ? 'overflow-x-auto pb-20 sm:pb-24' : 'overflow-auto',
          )}
        >
        {effectiveViewMode === 'single' ? (
          <div
            ref={surfaceRef}
            onClick={handleSurfaceClick}
            onDragOver={(event) => handleSurfaceDragOver(safePage, event)}
            onDragLeave={(event) => handleSurfaceDragLeave(safePage, event)}
            onDrop={(event) => handleSurfaceDrop(safePage, surfaceRef.current, event)}
            data-testid="pdf-page-surface"
            data-page-number={String(safePage)}
            style={pageSize ? { width: `${Math.floor(pageSize.width)}px`, height: `${Math.floor(pageSize.height)}px` } : undefined}
            className={
              pageSize
                ? `relative mx-auto overflow-hidden border border-field-border bg-image-surface${dragOverPage === safePage ? ' ring-2 ring-primary/70' : ''}`
                : `relative mx-auto min-h-[420px] w-full max-w-[720px] overflow-hidden border border-field-border bg-image-surface${dragOverPage === safePage ? ' ring-2 ring-primary/70' : ''}`
            }
          >
            {loadingDoc || renderingPage ? (
              <div className="pointer-events-none absolute inset-4 z-20">
                <RowsSkeleton rows={5} />
              </div>
            ) : null}
            <canvas ref={setSingleCanvasRef} className={pageSize ? 'block' : 'block max-w-full'} />
            <div className="pointer-events-none absolute inset-0 z-10">{renderOverlay?.(safePage)}</div>
          </div>
        ) : (
          <div className="flex flex-col items-center gap-4" data-testid="pdf-continuous-stack" data-dimensions-version={String(dimensionsVersion)}>
            {pageNumbers.map((page) => {
              const inWindow = lazyWindowSet.has(page);
              const isActive = page === safePage;
              const scaledSize = dimensionCacheRef.current.getScaledSize(page, scale, fallbackPageSize);
              return (
                <div
                  key={page}
                  ref={getContinuousSurfaceRef(page)}
                  onClick={(event) => handleContinuousSurfaceClick(page, event)}
                  onDragOver={(event) => handleSurfaceDragOver(page, event)}
                  onDragLeave={(event) => handleSurfaceDragLeave(page, event)}
                  onDrop={(event) => handleSurfaceDrop(page, pageSurfacesRef.current.get(page) ?? null, event)}
                  data-testid={isActive ? 'pdf-page-surface' : `pdf-page-surface-${page}`}
                  data-page-number={String(page)}
                  style={{ width: `${scaledSize.width}px`, height: `${scaledSize.height}px` }}
                  className={`relative mx-auto overflow-hidden border border-field-border bg-image-surface${dragOverPage === page ? ' ring-2 ring-primary/70' : ''}`}
                >
                  {isActive && (loadingDoc || renderingPage) ? (
                    <div className="pointer-events-none absolute inset-4 z-20">
                      <RowsSkeleton rows={5} />
                    </div>
                  ) : null}
                  {inWindow ? (
                    <canvas ref={getContinuousCanvasRef(page)} className="block" />
                  ) : (
                    <div className="pointer-events-none flex h-full w-full items-center justify-center text-xs text-muted-foreground">
                      {t('pageOption', { page: String(page) })}
                    </div>
                  )}
                  {inWindow ? <div className="pointer-events-none absolute inset-0 z-10">{renderOverlay?.(page)}</div> : null}
                </div>
              );
            })}
          </div>
        )}
      </div>
      )}
      {floatingBottomPillNode}
    </div>
  );
});
