// SPDX-License-Identifier: AGPL-3.0-only
// Pure lazy multi-page PDF windowing, responsive fit-to-width scaling, canvas memory release,
// and page dimension caching for mobile and web signing (#8052).
import type { PdfPageSize } from './sign-pdf.ts';

export const DEFAULT_PDF_PAGE_SIZE: PdfPageSize = { width: 595, height: 842 };

/**
 * Computes the prioritized list of 1-based page numbers to keep rendered around `activePage`.
 * The active page is always first so jump-to-page renders the target page immediately,
 * followed by alternating forward/backward neighbors within `[1, pageCount]`.
 */
export function computeLazyPageWindow(activePage: number, pageCount: number, radius = 1): number[] {
  if (!Number.isFinite(pageCount) || pageCount < 1) {
    return [];
  }
  const safeCount = Math.floor(pageCount);
  const rawActive = Number.isFinite(activePage) ? Math.floor(activePage) : 1;
  const clampedActive = Math.min(safeCount, Math.max(1, rawActive));
  const safeRadius = Number.isFinite(radius) ? Math.max(0, Math.floor(radius)) : 1;

  const pages: number[] = [clampedActive];
  for (let offset = 1; offset <= safeRadius; offset += 1) {
    const next = clampedActive + offset;
    if (next <= safeCount) {
      pages.push(next);
    }
    const prev = clampedActive - offset;
    if (prev >= 1) {
      pages.push(prev);
    }
  }
  return pages;
}

/**
 * Computes a responsive fit-to-width PDF render scale that avoids horizontal overflow
 * on narrow mobile viewports (e.g. 375px) while staying clamped within `[minScale, maxScale]`.
 */
export function computeFitToWidthScale(
  containerWidthPx: number,
  pageWidthPt: number,
  minScale = 0.4,
  maxScale = 2.0,
): number {
  const safeMin = Number.isFinite(minScale) && minScale > 0 ? minScale : 0.4;
  const safeMax = Number.isFinite(maxScale) && maxScale >= safeMin ? maxScale : Math.max(safeMin, 2.0);
  if (
    !Number.isFinite(containerWidthPx) ||
    containerWidthPx <= 0 ||
    !Number.isFinite(pageWidthPt) ||
    pageWidthPt <= 0
  ) {
    return Math.min(safeMax, Math.max(safeMin, 1));
  }
  const raw = containerWidthPx / pageWidthPt;
  const floored = Math.floor(raw * 100) / 100;
  return Math.min(safeMax, Math.max(safeMin, floored));
}

/**
 * Releases the backing bitmap memory of an evicted offscreen canvas so mobile browsers
 * keep RAM bounded during continuous multi-page scrolling.
 */
export function releaseCanvasMemory(canvas: { width: number; height: number } | null | undefined): void {
  if (!canvas) return;
  canvas.width = 0;
  canvas.height = 0;
}

/**
 * Caches unscaled PDF page dimensions (at scale = 1) so unloaded lazy pages reserve
 * exact aspect-ratio placeholder height with zero cumulative layout shift (CLS).
 */
export class PageDimensionCache {
  private readonly sizes: Map<number, PdfPageSize> = new Map();

  get(pageNumber: number): PdfPageSize | undefined {
    return this.sizes.get(pageNumber);
  }

  has(pageNumber: number): boolean {
    return this.sizes.has(pageNumber);
  }

  set(pageNumber: number, size: PdfPageSize): void {
    if (
      !Number.isInteger(pageNumber) ||
      pageNumber < 1 ||
      !Number.isFinite(size.width) ||
      size.width <= 0 ||
      !Number.isFinite(size.height) ||
      size.height <= 0
    ) {
      return;
    }
    this.sizes.set(pageNumber, { width: size.width, height: size.height });
  }

  clear(): void {
    this.sizes.clear();
  }

  getScaledSize(pageNumber: number, scale: number, fallback: PdfPageSize = DEFAULT_PDF_PAGE_SIZE): PdfPageSize {
    const base = this.sizes.get(pageNumber) ?? this.sizes.get(1) ?? fallback;
    const safeScale = Number.isFinite(scale) && scale > 0 ? scale : 1;
    return {
      width: Math.max(1, Math.floor(base.width * safeScale)),
      height: Math.max(1, Math.floor(base.height * safeScale)),
    };
  }
}
