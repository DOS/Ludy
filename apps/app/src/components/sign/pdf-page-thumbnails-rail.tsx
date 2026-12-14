// SPDX-License-Identifier: AGPL-3.0-only
// Lazy-rendered PDF page thumbnails rail with per-page field count badges and multi-doc switcher (Slice 87, #8763).
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { cn } from '@ludy/ui/lib/utils';
import type { SignEnvelopeDocumentSummary } from '../../lib/sign-api.ts';
import type { DraftFieldPlacement } from '../../lib/sign-fields.ts';
import { loadPdfDocument, type PdfDocumentHandle } from '../../lib/sign-pdf.ts';
import { releaseCanvasMemory } from '../../lib/sign-pdf-lazy.ts';
import { countFieldsByPage } from '../../lib/sign-prepare-studio.ts';

export interface PdfPageThumbnailsRailProps {
  pdfBytes: Uint8Array | null;
  pageCount: number;
  activePage: number;
  fieldsOnDoc: readonly DraftFieldPlacement[];
  documents?: readonly SignEnvelopeDocumentSummary[];
  activeDocKey?: string;
  onSelectDocument?: (docId: string | null, docIndex: number) => void;
  onSelectPage: (page: number) => void;
  className?: string;
}

const THUMB_SCALE = 0.22;
const INITIAL_EAGER_THUMBS = 4;

function ThumbnailCanvas({
  doc,
  pageNumber,
  eager,
}: {
  doc: PdfDocumentHandle | null;
  pageNumber: number;
  eager: boolean;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [visible, setVisible] = useState(eager);
  const [rendered, setRendered] = useState(false);

  useEffect(() => {
    if (eager) {
      setVisible(true);
      return;
    }
    const node = hostRef.current;
    if (!node || typeof IntersectionObserver === 'undefined') {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: '120px' },
    );
    observer.observe(node);
    return () => {
      observer.disconnect();
    };
  }, [eager]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!doc || !visible || !canvas) return;
    const controller = new AbortController();
    setRendered(false);
    void doc
      .renderPage(pageNumber, canvas, THUMB_SCALE, controller.signal)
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
        className={cn('block max-h-full max-w-full object-contain', !rendered && 'opacity-0')}
      />
      {!rendered ? (
        <span className="pointer-events-none absolute text-xs font-medium text-muted-foreground tabular-nums">
          {pageNumber}
        </span>
      ) : null}
    </div>
  );
}

function areBytesIdentical(a: Uint8Array | null, b: Uint8Array | null): boolean {
  if (a === b) return true;
  if (!a || !b || a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function PdfPageThumbnailsRail({
  pdfBytes,
  pageCount,
  activePage,
  fieldsOnDoc,
  documents = [],
  activeDocKey,
  onSelectDocument,
  onSelectPage,
  className,
}: PdfPageThumbnailsRailProps) {
  const t = useTranslations('sign.prepareStudio');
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
  const pageNumbers = useMemo(
    () => Array.from({ length: effectiveTotal }, (_, idx) => idx + 1),
    [effectiveTotal],
  );
  const fieldCounts = useMemo(() => countFieldsByPage(fieldsOnDoc), [fieldsOnDoc]);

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

      <ul className="grid grid-cols-2 gap-2.5 lg:grid-cols-1" aria-label={t('pagesListLabel')}>
        {pageNumbers.map((page) => {
          const isCurrent = page === activePage;
          const count = fieldCounts.get(page) ?? 0;
          return (
            <li key={page}>
              <button
                type="button"
                aria-current={isCurrent ? 'page' : undefined}
                aria-label={t('thumbnailPageAria', { page: String(page), count: String(count) })}
                data-testid={`studio-thumb-page-${page}`}
                onClick={() => onSelectPage(page)}
                className={cn(
                  'flex min-h-11 w-full flex-col gap-1.5 rounded-lg border p-2 text-left transition-colors focus-visible:ring-3 focus-visible:ring-ring/60 focus-visible:outline-none',
                  isCurrent
                    ? 'border-primary bg-primary/5 ring-1 ring-primary/40'
                    : 'border-border bg-background hover:bg-muted/50',
                )}
              >
                <ThumbnailCanvas doc={doc} pageNumber={page} eager={page <= INITIAL_EAGER_THUMBS || isCurrent} />
                <div className="flex items-center justify-between gap-1 px-0.5">
                  <span className="text-xs font-medium text-foreground tabular-nums">
                    {t('pageNumberLabel', { page: String(page) })}
                  </span>
                  {count > 0 ? (
                    <Badge variant="secondary" className="px-1.5 py-0 text-xs tabular-nums">
                      {t('fieldCountShort', { count: String(count) })}
                    </Badge>
                  ) : null}
                </div>
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
