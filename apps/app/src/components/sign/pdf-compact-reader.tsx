// SPDX-License-Identifier: AGPL-3.0-only
// Mobile Compact Reader Mode for long PDFs (#8120):
// lazy text extraction, Vietnamese-diacritic-aware search, font sizing, and 1-tap return to canvas.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import type { PdfDocumentHandle } from '../../lib/sign-pdf.ts';
import {
  searchReaderPages,
  splitHighlightSegments,
  stepReaderFontSize,
  type ReaderFontSize,
} from '../../lib/sign-pdf-reader.ts';
import { ErrorText, RowsSkeleton } from '../ui.tsx';

export interface PdfCompactReaderProps {
  doc: PdfDocumentHandle | null;
  pageNumber: number;
  pageCount: number;
  onPageChange: (nextPage: number) => void;
  onReturnToCanvas: (page: number) => void;
  initialPages?: ReadonlyMap<number, readonly string[]>;
}

const FONT_SIZE_CLASS: Record<ReaderFontSize, string> = {
  sm: 'text-sm leading-6',
  base: 'text-base leading-7',
  lg: 'text-lg leading-8',
};

export function PdfCompactReader({
  doc,
  pageNumber,
  pageCount,
  onPageChange,
  onReturnToCanvas,
  initialPages,
}: PdfCompactReaderProps) {
  const t = useTranslations('sign.compactReader');
  const tFields = useTranslations('sign.fields');

  const effectiveTotal = Math.max(1, doc?.pageCount ?? pageCount);
  const safePage = Math.min(effectiveTotal, Math.max(1, pageNumber));

  const [fontSize, setFontSize] = useState<ReaderFontSize>('base');
  const [searchQuery, setSearchQuery] = useState('');
  const [activeMatchIndex, setActiveMatchIndex] = useState(0);
  const [extractingPage, setExtractingPage] = useState(false);
  const [searchingAllPages, setSearchingAllPages] = useState(false);
  const [extractError, setExtractError] = useState<string | null>(null);

  const [pagesCache, setPagesCache] = useState<Map<number, readonly string[]>>(
    () => new Map(initialPages ?? []),
  );
  const pagesCacheRef = useRef<Map<number, readonly string[]>>(pagesCache);
  pagesCacheRef.current = pagesCache;

  const paragraphRefs = useRef<Map<string, HTMLParagraphElement>>(new Map());
  const lastCompositionEndAtRef = useRef<number | null>(null);
  const onPageChangeRef = useRef(onPageChange);
  onPageChangeRef.current = onPageChange;

  // Reset cached text whenever the underlying PDF document changes.
  useEffect(() => {
    const fresh = new Map(initialPages ?? []);
    pagesCacheRef.current = fresh;
    setPagesCache(fresh);
    setExtractError(null);
    setExtractingPage(false);
    setSearchingAllPages(false);
    setActiveMatchIndex(0);
  }, [doc, initialPages]);

  // Lazily extract the currently viewed page with cancellation on unmount or doc/page change.
  useEffect(() => {
    if (pagesCacheRef.current.has(safePage)) {
      setExtractingPage(false);
      setExtractError(null);
      return;
    }
    if (!doc) {
      setExtractingPage(false);
      return;
    }
    if (!doc.getPageText) {
      setPagesCache((prev) => {
        if (prev.has(safePage)) return prev;
        const next = new Map(prev);
        next.set(safePage, []);
        pagesCacheRef.current = next;
        return next;
      });
      setExtractingPage(false);
      return;
    }

    const controller = new AbortController();
    setExtractingPage(true);
    setExtractError(null);

    doc
      .getPageText(safePage)
      .then((paragraphs) => {
        if (controller.signal.aborted) return;
        setPagesCache((prev) => {
          const next = new Map(prev);
          next.set(safePage, paragraphs);
          pagesCacheRef.current = next;
          return next;
        });
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setExtractError(t('extractFailed'));
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setExtractingPage(false);
        }
      });

    return () => {
      controller.abort();
    };
  }, [doc, safePage, t]);

  const trimmedQuery = searchQuery.trim();

  // On-demand all-page text extraction when the user searches across a multi-page PDF.
  useEffect(() => {
    if (trimmedQuery.length === 0 || !doc || !doc.getPageText) {
      setSearchingAllPages(false);
      return;
    }

    const missingPages: number[] = [];
    for (let page = 1; page <= effectiveTotal; page += 1) {
      if (!pagesCacheRef.current.has(page)) {
        missingPages.push(page);
      }
    }
    if (missingPages.length === 0) {
      setSearchingAllPages(false);
      return;
    }

    const controller = new AbortController();
    const getPageText = doc.getPageText;
    setSearchingAllPages(true);

    void (async () => {
      try {
        for (const page of missingPages) {
          if (controller.signal.aborted) return;
          if (pagesCacheRef.current.has(page)) continue;
          try {
            const paragraphs = await getPageText(page);
            if (controller.signal.aborted) return;
            setPagesCache((prev) => {
              if (prev.has(page)) return prev;
              const next = new Map(prev);
              next.set(page, paragraphs);
              pagesCacheRef.current = next;
              return next;
            });
          } catch {
            // Non-fatal: continue indexing remaining pages.
          }
        }
      } finally {
        if (!controller.signal.aborted) {
          setSearchingAllPages(false);
        }
      }
    })();

    return () => {
      controller.abort();
    };
  }, [doc, effectiveTotal, trimmedQuery]);

  const searchResult = useMemo(
    () => searchReaderPages(pagesCache, trimmedQuery),
    [pagesCache, trimmedQuery],
  );

  useEffect(() => {
    setActiveMatchIndex(0);
  }, [trimmedQuery]);

  const clampedMatchIndex =
    searchResult.matches.length > 0
      ? ((activeMatchIndex % searchResult.matches.length) + searchResult.matches.length) %
        searchResult.matches.length
      : 0;
  const activeMatch = searchResult.matches[clampedMatchIndex] ?? null;

  const jumpToMatch = useCallback(
    (nextIndex: number) => {
      if (searchResult.matches.length === 0) return;
      const wrapped =
        ((nextIndex % searchResult.matches.length) + searchResult.matches.length) %
        searchResult.matches.length;
      setActiveMatchIndex(wrapped);
      const target = searchResult.matches[wrapped];
      if (target && target.page !== safePage) {
        onPageChangeRef.current(target.page);
      }
    },
    [safePage, searchResult.matches],
  );

  // Scroll the active matched paragraph into view when navigating search results.
  useEffect(() => {
    if (!activeMatch || activeMatch.page !== safePage) return;
    const el = paragraphRefs.current.get(`${activeMatch.page}:${activeMatch.paragraphIndex}`);
    el?.scrollIntoView?.({ block: 'center', behavior: 'auto' });
  }, [activeMatch, safePage]);

  const pageNumbers = useMemo(
    () => Array.from({ length: effectiveTotal }, (_, index) => index + 1),
    [effectiveTotal],
  );

  const currentPageLoaded = pagesCache.has(safePage);
  const currentParagraphs = pagesCache.get(safePage) ?? [];
  const hasMatches = searchResult.matches.length > 0;

  return (
    <section
      aria-label={t('regionLabel')}
      data-testid="pdf-compact-reader"
      className="rounded-lg border bg-card"
    >
      <div className="sticky top-0 z-10 flex flex-col gap-2 rounded-t-lg border-b bg-card/95 px-3 py-2.5 backdrop-blur">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <div role="group" aria-label={t('fontSizeGroup')} className="flex items-center gap-1">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-9 max-md:min-h-11 max-md:min-w-11"
                disabled={fontSize === 'sm'}
                onClick={() => setFontSize((prev) => stepReaderFontSize(prev, -1))}
                aria-label={t('fontDecrease')}
                data-testid="pdf-compact-reader-font-decrease"
              >
                A-
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-9 max-md:min-h-11 max-md:min-w-11"
                disabled={fontSize === 'lg'}
                onClick={() => setFontSize((prev) => stepReaderFontSize(prev, 1))}
                aria-label={t('fontIncrease')}
                data-testid="pdf-compact-reader-font-increase"
              >
                A+
              </Button>
            </div>

            <NativeSelect
              size="sm"
              aria-label={t('pageSelectLabel')}
              data-testid="pdf-compact-reader-page-select"
              value={String(safePage)}
              onChange={(event) => {
                const next = Number(event.target.value);
                if (Number.isInteger(next) && next >= 1 && next <= effectiveTotal) {
                  onPageChange(next);
                }
              }}
            >
              {pageNumbers.map((page) => (
                <NativeSelectOption key={page} value={String(page)}>
                  {tFields('pageOption', { page: String(page) })}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>

          <Button
            type="button"
            variant="default"
            size="sm"
            className="min-h-9 max-md:min-h-11"
            onClick={() => onReturnToCanvas(safePage)}
            data-testid="pdf-compact-reader-return-btn"
          >
            {t('returnToCanvas')}
          </Button>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <div className="min-w-[180px] flex-1">
            <Input
              type="search"
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
              onCompositionEnd={(event) => {
                lastCompositionEndAtRef.current = event.timeStamp;
              }}
              onKeyDown={(event) => {
                if (event.key !== 'Enter') return;
                event.preventDefault();
                if (event.nativeEvent.isComposing) return;
                if (
                  lastCompositionEndAtRef.current !== null &&
                  Math.abs(event.timeStamp - lastCompositionEndAtRef.current) < 50
                ) {
                  return;
                }
                if (hasMatches) {
                  jumpToMatch(clampedMatchIndex + (event.shiftKey ? -1 : 1));
                }
              }}
              placeholder={t('searchPlaceholder')}
              aria-label={t('searchLabel')}
              data-testid="pdf-compact-reader-search"
            />
          </div>

          {trimmedQuery.length > 0 ? (
            <div className="flex items-center gap-1.5">
              <span
                aria-live="polite"
                className="min-w-16 text-center text-xs tabular-nums text-muted-foreground"
                data-testid="pdf-compact-reader-match-count"
              >
                {searchingAllPages
                  ? t('searchingPages')
                  : hasMatches
                    ? t('matchProgress', {
                        current: String(clampedMatchIndex + 1),
                        total: String(searchResult.matches.length),
                      })
                    : t('noMatches')}
              </span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-9 max-md:min-h-11"
                disabled={!hasMatches}
                onClick={() => jumpToMatch(clampedMatchIndex - 1)}
                aria-label={t('prevMatch')}
                data-testid="pdf-compact-reader-prev-match"
              >
                {t('prevMatch')}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-9 max-md:min-h-11"
                disabled={!hasMatches}
                onClick={() => jumpToMatch(clampedMatchIndex + 1)}
                aria-label={t('nextMatch')}
                data-testid="pdf-compact-reader-next-match"
              >
                {t('nextMatch')}
              </Button>
            </div>
          ) : null}
        </div>
      </div>

      <div className="p-4 sm:p-5">
        {extractError ? (
          <ErrorText>{extractError}</ErrorText>
        ) : extractingPage && !currentPageLoaded ? (
          <RowsSkeleton rows={5} />
        ) : currentParagraphs.length === 0 ? (
          <div
            data-testid="pdf-compact-reader-empty"
            className="rounded-lg border border-dashed bg-muted/40 p-5 text-center"
          >
            <p className="text-sm font-medium text-foreground">{t('emptyTitle')}</p>
            <p className="mt-1 text-xs text-muted-foreground">{t('emptyDescription')}</p>
          </div>
        ) : (
          <article className={`mx-auto max-w-prose space-y-3 text-foreground ${FONT_SIZE_CLASS[fontSize]}`}>
            <header className="border-b pb-2 text-xs font-medium text-muted-foreground">
              {t('pageHeading', { current: String(safePage), total: String(effectiveTotal) })}
            </header>
            {currentParagraphs.map((paragraph, paragraphIndex) => {
              const isActiveParagraph =
                activeMatch !== null &&
                activeMatch.page === safePage &&
                activeMatch.paragraphIndex === paragraphIndex;
              const segments = splitHighlightSegments(paragraph, trimmedQuery);
              const refKey = `${safePage}:${paragraphIndex}`;

              return (
                <p
                  key={refKey}
                  ref={(el) => {
                    if (el) {
                      paragraphRefs.current.set(refKey, el);
                    } else {
                      paragraphRefs.current.delete(refKey);
                    }
                  }}
                  className="break-words"
                >
                  {segments.map((segment, segIndex) =>
                    segment.highlight ? (
                      <mark
                        key={segIndex}
                        className={
                          isActiveParagraph
                            ? 'rounded bg-warning/50 px-0.5 text-foreground ring-1 ring-warning'
                            : 'rounded bg-warning/25 px-0.5 text-foreground'
                        }
                      >
                        {segment.text}
                      </mark>
                    ) : (
                      <span key={segIndex}>{segment.text}</span>
                    ),
                  )}
                </p>
              );
            })}
          </article>
        )}

        {effectiveTotal > 1 ? (
          <div className="mt-5 flex items-center justify-between gap-2 border-t pt-3">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-9 max-md:min-h-11"
              disabled={safePage <= 1}
              onClick={() => onPageChange(safePage - 1)}
            >
              {tFields('prevPage')}
            </Button>
            <span className="text-xs text-muted-foreground">
              {t('pageHeading', { current: String(safePage), total: String(effectiveTotal) })}
            </span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-9 max-md:min-h-11"
              disabled={safePage >= effectiveTotal}
              onClick={() => onPageChange(safePage + 1)}
            >
              {tFields('nextPage')}
            </Button>
          </div>
        ) : null}
      </div>
    </section>
  );
}
