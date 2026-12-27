// SPDX-License-Identifier: AGPL-3.0-only
// Lazy-rendered PDF page thumbnails rail with per-page field count badges and multi-doc switcher (Slice 87, #8763).
import { memo, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { cn } from '@ludy/ui/lib/utils';
import type { SignEnvelopeDocumentSummary } from '../../lib/sign-api.ts';
import type { DraftFieldPlacement } from '../../lib/sign-fields.ts';
import { loadPdfDocument, type PdfDocumentHandle } from '../../lib/sign-pdf.ts';
import { releaseCanvasMemory } from '../../lib/sign-pdf-lazy.ts';
import { countFieldsByPage } from '../../lib/sign-prepare-studio.ts';

export interface PdfPagePrepOp {
  readonly sourcePage: number;
  readonly rotateDeg: 0 | 90 | 180 | 270;
}

export interface PdfPageThumbnailsRailProps {
  pdfBytes: Uint8Array | null;
  pageCount: number;
  activePage: number;
  fieldsOnDoc: readonly DraftFieldPlacement[];
  documents?: readonly SignEnvelopeDocumentSummary[];
  activeDocKey?: string;
  onSelectDocument?: (docId: string | null, docIndex: number) => void;
  onSelectPage: (page: number) => void;
  canPrepPages?: boolean;
  preppingPages?: boolean;
  onApplyPagePrep?: (pages: PdfPagePrepOp[], confirmDropAffectedFields: boolean) => Promise<void> | void;
  className?: string;
}

const THUMB_SCALE = 0.22;
const INITIAL_EAGER_THUMBS = 4;

const ThumbnailCanvas = memo(function ThumbnailCanvas({
  doc,
  pageNumber,
  eager,
  rotateDeg = 0,
}: {
  doc: PdfDocumentHandle | null;
  pageNumber: number;
  eager: boolean;
  rotateDeg?: 0 | 90 | 180 | 270;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [visible, setVisible] = useState(eager);
  const [rendered, setRendered] = useState(false);

  useEffect(() => {
    if (eager) {
      setVisible(true);
    }
  }, [eager]);

  useEffect(() => {
    const node = hostRef.current;
    if (!node || typeof IntersectionObserver === 'undefined') {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        const latest = entries[entries.length - 1];
        if (!latest) return;
        setVisible(latest.isIntersecting);
      },
      { rootMargin: '120px' },
    );
    observer.observe(node);
    return () => {
      observer.disconnect();
    };
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!doc || !visible || !canvas) {
      if (canvas) {
        releaseCanvasMemory(canvas);
      }
      setRendered(false);
      return;
    }
    const controller = new AbortController();
    setRendered(false);
    void doc
      .renderPage(pageNumber, canvas, THUMB_SCALE, controller.signal, { skipImageCheck: true })
      .then(() => {
        if (!controller.signal.aborted) {
          setRendered(true);
        }
      })
      .catch(() => {
        // Non-fatal: page number card stays clickable even if thumbnail bitmap fails.
      });
    return () => {
      controller.abort();
      releaseCanvasMemory(canvas);
    };
  }, [doc, pageNumber, visible]);

  return (
    <div
      ref={hostRef}
      className="relative flex aspect-[210/297] w-full items-center justify-center overflow-hidden rounded border border-border bg-image-surface"
    >
      <canvas
        ref={canvasRef}
        className={cn(
          'block max-h-full max-w-full object-contain transition-transform',
          !rendered && 'opacity-0',
          rotateDeg === 90 && 'rotate-90',
          rotateDeg === 180 && 'rotate-180',
          rotateDeg === 270 && '-rotate-90',
        )}
      />
      {!rendered ? (
        <span className="pointer-events-none absolute text-xs font-medium text-muted-foreground tabular-nums">
          {pageNumber}
        </span>
      ) : null}
    </div>
  );
});

function areBytesIdentical(a: Uint8Array | null, b: Uint8Array | null): boolean {
  if (a === b) return true;
  if (!a || !b || a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export const PdfPageThumbnailsRail = memo(function PdfPageThumbnailsRail({
  pdfBytes,
  pageCount,
  activePage,
  fieldsOnDoc,
  documents = [],
  activeDocKey,
  onSelectDocument,
  onSelectPage,
  canPrepPages = false,
  preppingPages = false,
  onApplyPagePrep,
  className,
}: PdfPageThumbnailsRailProps) {
  const t = useTranslations('sign.prepareStudio');
  const confirmDropId = useId();
  const [doc, setDoc] = useState<PdfDocumentHandle | null>(null);
  const activeHandleRef = useRef<PdfDocumentHandle | null>(null);
  const loadedBytesRef = useRef<Uint8Array | null>(null);

  useEffect(() => {
    if (pdfBytes && pdfBytes.byteLength > 0 && areBytesIdentical(loadedBytesRef.current, pdfBytes)) {
      return;
    }
    loadedBytesRef.current = pdfBytes && pdfBytes.byteLength > 0 ? pdfBytes : null;
    if (activeHandleRef.current) {
      void activeHandleRef.current.destroy();
      activeHandleRef.current = null;
    }
    setDoc(null);
    if (!pdfBytes || pdfBytes.byteLength === 0) {
      return;
    }
    let cancelled = false;
    void loadPdfDocument(pdfBytes)
      .then((loaded) => {
        if (cancelled) {
          void loaded.destroy();
          return;
        }
        activeHandleRef.current = loaded;
        setDoc(loaded);
      })
      .catch(() => {
        if (!cancelled) {
          loadedBytesRef.current = null;
          setDoc(null);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [pdfBytes]);

  useEffect(() => {
    return () => {
      if (activeHandleRef.current) {
        void activeHandleRef.current.destroy();
        activeHandleRef.current = null;
      }
      loadedBytesRef.current = null;
    };
  }, []);

  const effectiveTotal = Math.max(1, doc?.pageCount ?? pageCount);
  const buildIdentityOps = (total: number): PdfPagePrepOp[] =>
    Array.from({ length: total }, (_, idx) => ({ sourcePage: idx + 1, rotateDeg: 0 as const }));

  const [pendingOps, setPendingOps] = useState<PdfPagePrepOp[]>(() => buildIdentityOps(effectiveTotal));
  const [confirmDropAffected, setConfirmDropAffected] = useState(false);

  useEffect(() => {
    setPendingOps(buildIdentityOps(effectiveTotal));
    setConfirmDropAffected(false);
  }, [effectiveTotal, activeDocKey, pdfBytes]);

  const fieldCounts = useMemo(() => countFieldsByPage(fieldsOnDoc), [fieldsOnDoc]);

  const isPrepDirty = useMemo(() => {
    if (pendingOps.length !== effectiveTotal) return true;
    for (let i = 0; i < pendingOps.length; i += 1) {
      const op = pendingOps[i];
      if (!op || op.sourcePage !== i + 1 || op.rotateDeg !== 0) return true;
    }
    return false;
  }, [pendingOps, effectiveTotal]);

  const affectedFieldCount = useMemo(() => {
    if (!isPrepDirty) return 0;
    const opBySource = new Map<number, PdfPagePrepOp>();
    for (const op of pendingOps) {
      opBySource.set(op.sourcePage, op);
    }
    let affected = 0;
    for (const field of fieldsOnDoc ?? []) {
      const op = opBySource.get(field.pageNumber);
      if (!op || op.rotateDeg !== 0) {
        affected += 1;
      }
    }
    return affected;
  }, [isPrepDirty, pendingOps, fieldsOnDoc]);

  const handleRotatePage = (index: number) => {
    setPendingOps((prev) =>
      prev.map((op, i) => {
        if (i !== index) return op;
        const nextDeg = ((op.rotateDeg + 90) % 360) as 0 | 90 | 180 | 270;
        return { ...op, rotateDeg: nextDeg };
      }),
    );
  };

  const handleMovePage = (index: number, delta: -1 | 1) => {
    setPendingOps((prev) => {
      const target = index + delta;
      if (target < 0 || target >= prev.length) return prev;
      const next = [...prev];
      const current = next[index]!;
      next[index] = next[target]!;
      next[target] = current;
      return next;
    });
  };

  const handleDeletePage = (index: number) => {
    setPendingOps((prev) => {
      if (prev.length <= 1) return prev;
      return prev.filter((_, i) => i !== index);
    });
  };

  const handleCancelPrep = () => {
    setPendingOps(buildIdentityOps(effectiveTotal));
    setConfirmDropAffected(false);
  };

  const applyDisabled = preppingPages || (affectedFieldCount > 0 && !confirmDropAffected);

  return (
    <div className={cn('space-y-3', className)} data-testid="studio-thumbnails-rail">
      {documents.length > 1 && onSelectDocument ? (
        <div className="space-y-1">
          <NativeSelect
            size="sm"
            aria-label={t('documentSwitcherLabel')}
            data-testid="studio-doc-switcher"
            value={activeDocKey ?? documents[0]?.id ?? 'doc-1'}
            className="min-h-11 w-full text-xs"
            onChange={(event) => {
              const key = event.target.value;
              const match = documents.find((d) => (d.id ?? 'doc-1') === key);
              if (match) {
                onSelectDocument(match.id, match.docIndex);
              }
            }}
          >
            {documents.map((item) => (
              <NativeSelectOption key={item.id ?? `doc-${item.docIndex}`} value={item.id ?? 'doc-1'}>
                {item.docIndex}. {item.title}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
      ) : null}

      {canPrepPages && onApplyPagePrep && isPrepDirty ? (
        <div
          className="space-y-2 rounded-lg border border-primary/30 bg-primary/5 p-2.5"
          data-testid="studio-page-prep-bar"
        >
          <p className="text-xs font-medium text-foreground">
            {t('pagePrep.pendingSummary', { count: String(pendingOps.length) })}
          </p>
          {affectedFieldCount > 0 ? (
            <div
              role="alert"
              className="space-y-2 rounded-md border border-destructive/40 bg-destructive/10 p-2 text-xs text-destructive"
              data-testid="studio-page-prep-warning"
            >
              <p>{t('pagePrep.affectedFieldsWarning', { count: String(affectedFieldCount) })}</p>
              <div className="flex items-start gap-2">
                <Checkbox
                  id={confirmDropId}
                  checked={confirmDropAffected}
                  onCheckedChange={(checked) => setConfirmDropAffected(checked === true)}
                  data-testid="studio-page-prep-confirm-drop"
                />
                <Label htmlFor={confirmDropId} className="cursor-pointer text-xs leading-snug text-foreground">
                  {t('pagePrep.confirmDropCheckbox', { count: String(affectedFieldCount) })}
                </Label>
              </div>
            </div>
          ) : null}
          <div className="flex flex-col gap-1.5">
            <Button
              type="button"
              size="sm"
              className="min-h-11 w-full text-xs"
              disabled={applyDisabled}
              loading={preppingPages}
              onClick={() => {
                if (applyDisabled) return;
                void onApplyPagePrep(pendingOps, affectedFieldCount > 0 && confirmDropAffected);
              }}
              data-testid="studio-page-prep-apply-btn"
            >
              {t('pagePrep.applyButton')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="min-h-11 w-full text-xs"
              disabled={preppingPages}
              onClick={handleCancelPrep}
              data-testid="studio-page-prep-cancel-btn"
            >
              {t('pagePrep.cancelButton')}
            </Button>
          </div>
        </div>
      ) : null}

      <ul className="grid grid-cols-2 gap-2.5 lg:grid-cols-1" aria-label={t('pagesListLabel')}>
        {pendingOps.map((op, index) => {
          const displayPage = index + 1;
          const isCurrent = op.sourcePage === activePage;
          const count = fieldCounts.get(op.sourcePage) ?? 0;
          return (
            <li key={op.sourcePage} className="space-y-1">
              <button
                type="button"
                aria-current={isCurrent ? 'page' : undefined}
                aria-label={t('thumbnailPageAria', { page: String(displayPage), count: String(count) })}
                data-testid={`studio-thumb-page-${displayPage}`}
                onClick={() => onSelectPage(op.sourcePage)}
                className={cn(
                  'flex min-h-11 w-full flex-col gap-1.5 rounded-lg border p-2 text-left transition-colors focus-visible:ring-3 focus-visible:ring-ring/60 focus-visible:outline-none',
                  isCurrent
                    ? 'border-primary bg-primary/5 ring-1 ring-primary/40'
                    : 'border-border bg-background hover:bg-muted/50',
                )}
              >
                <ThumbnailCanvas
                  doc={doc}
                  pageNumber={op.sourcePage}
                  eager={index < INITIAL_EAGER_THUMBS || isCurrent}
                  rotateDeg={op.rotateDeg}
                />
                <div className="flex items-center justify-between gap-1 px-0.5">
                  <span className="text-xs font-medium text-foreground tabular-nums">
                    {t('pageNumberLabel', { page: String(displayPage) })}
                    {op.rotateDeg !== 0 ? ` (${op.rotateDeg}°)` : ''}
                  </span>
                  {count > 0 ? (
                    <Badge variant="secondary" className="px-1.5 py-0 text-xs tabular-nums">
                      {t('fieldCountShort', { count: String(count) })}
                    </Badge>
                  ) : null}
                </div>
              </button>
              {canPrepPages && onApplyPagePrep ? (
                <div
                  role="group"
                  aria-label={t('pagePrep.pageActionsGroupAria', { page: String(displayPage) })}
                  className={cn(pendingOps.length > 1 ? 'grid grid-cols-2 gap-1' : 'flex')}
                  data-testid={`studio-page-prep-controls-${displayPage}`}
                >
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className={cn('min-h-11 px-1.5 text-xs', pendingOps.length <= 1 && 'w-full')}
                    disabled={preppingPages}
                    aria-label={t('pagePrep.rotateAria', { page: String(displayPage) })}
                    onClick={() => handleRotatePage(index)}
                    data-testid={`studio-page-rotate-${displayPage}`}
                  >
                    {t('pagePrep.rotateButton')}
                  </Button>
                  {pendingOps.length > 1 ? (
                    <>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="min-h-11 px-1.5 text-xs"
                        disabled={preppingPages}
                        aria-label={t('pagePrep.deleteAria', { page: String(displayPage) })}
                        onClick={() => handleDeletePage(index)}
                        data-testid={`studio-page-delete-${displayPage}`}
                      >
                        {t('pagePrep.deleteButton')}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="min-h-11 px-1.5 text-xs"
                        disabled={preppingPages || index === 0}
                        aria-label={t('pagePrep.moveUpAria', { page: String(displayPage) })}
                        onClick={() => handleMovePage(index, -1)}
                        data-testid={`studio-page-up-${displayPage}`}
                      >
                        {t('pagePrep.moveUpButton')}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="min-h-11 px-1.5 text-xs"
                        disabled={preppingPages || index === pendingOps.length - 1}
                        aria-label={t('pagePrep.moveDownAria', { page: String(displayPage) })}
                        onClick={() => handleMovePage(index, 1)}
                        data-testid={`studio-page-down-${displayPage}`}
                      >
                        {t('pagePrep.moveDownButton')}
                      </Button>
                    </>
                  ) : null}
                </div>
              ) : null}
            </li>
          );
        })}
      </ul>
    </div>
  );
});
