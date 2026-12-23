// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 38A Slice 2 (#12187): Shared sandbox-safe visual proofing canvas.
// Renders PNG/JPEG/WebP images and safe PDF page stages with numbered pin overlays,
// exact 4-decimal click-to-pin coordinate capture, and keyboard navigation.
// Never executes scripts or renders SVG/HTML inline.
import {
  useCallback,
  useMemo,
  useRef,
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
  isProofImageMime,
  isProofPdfMime,
  isSafeProofAllowedMime,
  pointerToProofPercentCoords,
} from '../../lib/project-proofs.ts';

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

function pinSnippet(body: string): string {
  const cleaned = body.replace(/\s+/g, ' ').trim();
  return cleaned.length > 60 ? `${cleaned.slice(0, 57)}...` : cleaned;
}

export function ProjectProofCanvas({
  revision,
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
  const safeMime = isSafeProofAllowedMime(revision.contentType);
  const isImage = safeMime && isProofImageMime(revision.contentType);
  const isPdf = safeMime && isProofPdfMime(revision.contentType);
  const totalPages = Math.max(1, revision.pageCount);
  const clampedPage = Math.min(Math.max(1, activePage), totalPages);

  const visiblePins = useMemo(
    () => pins.filter((pin) => pin.pageNo === clampedPage),
    [pins, clampedPage],
  );

  const handleSurfaceClick = useCallback(
    (event: MouseEvent<HTMLDivElement>) => {
      if (!canPlacePin) return;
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
      onPlacePin({ pageNo: clampedPage, xPct: coords.xPct, yPct: coords.yPct });
    },
    [canPlacePin, clampedPage, onPlacePin],
  );

  const handlePinKeyDown = useCallback(
    (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
      if (visiblePins.length === 0) return;
      if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
        event.preventDefault();
        const next = visiblePins[(index + 1) % visiblePins.length];
        if (next) onSelectPin(next.id);
      } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
        event.preventDefault();
        const prev = visiblePins[(index - 1 + visiblePins.length) % visiblePins.length];
        if (prev) onSelectPin(prev.id);
      } else if (event.key === 'Escape') {
        event.preventDefault();
        onSelectPin(null);
      }
    },
    [onSelectPin, visiblePins],
  );

  const showDraftPin = draftPin !== null && draftPin.pageNo === clampedPage;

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
            {canPlacePin ? labels.clickToPinHint : labels.readOnlyHint}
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

          {canPlacePin && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11 md:min-h-8"
              onClick={() => onPlacePin({ pageNo: clampedPage, xPct: '50.0000', yPct: '50.0000' })}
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
        className="relative overflow-hidden rounded-lg border border-border bg-image-surface"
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
        ) : error ? (
          <div
            className="flex min-h-72 flex-col items-center justify-center gap-3 p-6 text-center"
            data-testid={`${testIdPrefix}-error`}
          >
            <ProjectIcon name="alertTriangle" className="size-5 text-destructive" />
            <p className="max-w-md text-xs text-destructive">{error || labels.loadErrorFallback}</p>
            {onRetryLoad && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11 md:min-h-8"
                onClick={onRetryLoad}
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
              'relative mx-auto w-full select-none',
              canPlacePin ? 'cursor-crosshair' : 'cursor-default',
              isPdf && 'aspect-[4/3] min-h-80 bg-card',
            )}
          >
            {isImage && blobUrl ? (
              <img
                src={blobUrl}
                alt={revision.filename}
                draggable={false}
                data-testid={`${testIdPrefix}-image`}
                className="block max-h-[68vh] w-full object-contain"
              />
            ) : isPdf && blobUrl ? (
              <div className="relative h-full w-full" data-testid={`${testIdPrefix}-pdf-stage`}>
                <object
                  data={`${blobUrl}#page=${clampedPage}`}
                  type="application/pdf"
                  aria-label={`${revision.filename} (${labels.pdfPageLabel(clampedPage, totalPages)})`}
                  className="pointer-events-none h-full w-full"
                >
                  <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center text-xs text-muted-foreground">
                    <ProjectIcon name="file" className="size-6" />
                    <p className="font-medium text-foreground">{labels.pdfFallbackTitle}</p>
                    <p className="max-w-md">{labels.pdfFallbackHint}</p>
                    <Badge variant="outline" className="tabular-nums">
                      {labels.pdfPageLabel(clampedPage, totalPages)}
                    </Badge>
                  </div>
                </object>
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
              <div
                aria-label={labels.draftPinAria}
                data-testid={`${testIdPrefix}-draft-pin`}
                style={{ left: `${draftPin.xPct}%`, top: `${draftPin.yPct}%` }}
                className="pointer-events-none absolute z-30 flex size-7 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border-2 border-card bg-destructive text-xs font-bold text-primary-foreground shadow-sm"
              >
                +
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
