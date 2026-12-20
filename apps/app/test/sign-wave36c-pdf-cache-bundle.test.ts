// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Wave 36C (#10563): ref-counted PDF document cache, thumbnail eviction,
// viewer-role helper extraction, and lazy-loaded heavy modals/drawers.
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/lib/api.ts', () => ({
  orpc: {},
}));

import {
  getSharedPdfCacheRefCount,
  loadPdfDocument,
} from '../src/lib/sign-pdf.ts';
import { canManageSignCa } from '../src/lib/sign-viewer-role.ts';

const VECTOR_PDF_SOURCE = [
  '%PDF-1.4',
  '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj',
  '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj',
  '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R >>\nendobj',
  '4 0 obj\n<< /Length 27 >>\nstream\n0 0 0 rg 10 10 100 100 re f\nendstream\nendobj',
  'xref\n0 5\n0000000000 65535 f \n0000000009 00000 n \n0000000058 00000 n \n0000000115 00000 n \n0000000192 00000 n \n',
  'trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n268\n%%EOF\n',
].join('\n');

function makeVectorPdfBytes(): Uint8Array {
  return new TextEncoder().encode(VECTOR_PDF_SOURCE);
}

function makeMockCanvas(): HTMLCanvasElement {
  const ctx2d = new Proxy(
    {
      getTransform: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }),
      createImageData: (w: number, h: number) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
      getImageData: (_x: number, _y: number, w: number, h: number) => ({
        width: w,
        height: h,
        data: new Uint8ClampedArray(w * h * 4),
      }),
    } as Record<string, unknown>,
    {
      get(target, prop: string) {
        return prop in target ? target[prop] : () => undefined;
      },
    },
  );
  return {
    width: 0,
    height: 0,
    style: { width: '', height: '' },
    getContext: () => ctx2d,
  } as unknown as HTMLCanvasElement;
}

describe('sign-pdf shared ref-counted document cache (#10563)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shares one ref-counted PDFDocumentProxy per Uint8Array and cleans up when the last handle destroys', async () => {
    const pdfBytes = makeVectorPdfBytes();
    expect(getSharedPdfCacheRefCount(pdfBytes)).toBe(0);

    const [handleA, handleB] = await Promise.all([
      loadPdfDocument(pdfBytes),
      loadPdfDocument(pdfBytes),
    ]);
    expect(handleA.pageCount).toBe(1);
    expect(handleB.pageCount).toBe(1);
    expect(getSharedPdfCacheRefCount(pdfBytes)).toBe(2);

    // Concurrent getPageSize calls share the underlying document safely.
    const [sizeA, sizeB] = await Promise.all([
      handleA.getPageSize(1),
      handleB.getPageSize(1),
    ]);
    expect(sizeA).toEqual({ width: 200, height: 200 });
    expect(sizeB).toEqual({ width: 200, height: 200 });

    // Destroying handleA is idempotent and keeps handleB alive.
    await handleA.destroy();
    await handleA.destroy();
    expect(getSharedPdfCacheRefCount(pdfBytes)).toBe(1);
    await expect(handleB.getPageSize(1)).resolves.toEqual({ width: 200, height: 200 });

    // Destroying the last handle drops the ref count to 0 and evicts the cache entry.
    await handleB.destroy();
    expect(getSharedPdfCacheRefCount(pdfBytes)).toBe(0);

    // Subsequent loads for the same Uint8Array parse a fresh document cleanly.
    const handleC = await loadPdfDocument(pdfBytes);
    try {
      expect(getSharedPdfCacheRefCount(pdfBytes)).toBe(1);
      await expect(handleC.getPageSize(1)).resolves.toEqual({ width: 200, height: 200 });
    } finally {
      await handleC.destroy();
    }
    expect(getSharedPdfCacheRefCount(pdfBytes)).toBe(0);
  });

  it('supports skipImageCheck option on renderPage for thumbnail renders', async () => {
    vi.stubGlobal(
      'Path2D',
      class {
        addPath() {}
        moveTo() {}
        lineTo() {}
        bezierCurveTo() {}
        closePath() {}
        rect() {}
      },
    );

    const pdfBytes = makeVectorPdfBytes();
    const handle = await loadPdfDocument(pdfBytes);
    try {
      const canvas = makeMockCanvas();
      const size = await handle.renderPage(1, canvas, 0.22, undefined, { skipImageCheck: true });
      expect(size.width).toBeCloseTo(44, 1);
      expect(size.height).toBeCloseTo(44, 1);
    } finally {
      await handle.destroy();
    }
  });

  it('keeps a pending second loadPdfDocument alive when the first handle destroys mid-load', async () => {
    const pdfBytes = makeVectorPdfBytes();
    const handleA = await loadPdfDocument(pdfBytes);
    expect(getSharedPdfCacheRefCount(pdfBytes)).toBe(1);

    // Start a second load while handleA is still live, then destroy handleA immediately before awaiting handleB.
    const handleBPromise = loadPdfDocument(pdfBytes);
    expect(getSharedPdfCacheRefCount(pdfBytes)).toBe(2);
    await handleA.destroy();
    expect(getSharedPdfCacheRefCount(pdfBytes)).toBe(1);

    const handleB = await handleBPromise;
    try {
      await expect(handleB.getPageSize(1)).resolves.toEqual({ width: 200, height: 200 });
    } finally {
      await handleB.destroy();
    }
    expect(getSharedPdfCacheRefCount(pdfBytes)).toBe(0);
  });

  it('keeps an in-flight render on handle A safe when handle B reads page size and destroys', async () => {
    vi.stubGlobal(
      'Path2D',
      class {
        addPath() {}
        moveTo() {}
        lineTo() {}
        bezierCurveTo() {}
        closePath() {}
        rect() {}
      },
    );

    const pdfBytes = makeVectorPdfBytes();
    const [handleA, handleB] = await Promise.all([
      loadPdfDocument(pdfBytes),
      loadPdfDocument(pdfBytes),
    ]);
    try {
      const canvas = makeMockCanvas();
      const renderPromise = handleA.renderPage(1, canvas, 1.0);
      const sizeB = await handleB.getPageSize(1);
      expect(sizeB).toEqual({ width: 200, height: 200 });
      await handleB.destroy();
      expect(getSharedPdfCacheRefCount(pdfBytes)).toBe(1);

      const renderedSize = await renderPromise;
      expect(renderedSize).toEqual({ width: 200, height: 200 });
      await expect(handleB.getPageSize(1)).rejects.toThrow('PDF_DOCUMENT_DESTROYED');
    } finally {
      await handleA.destroy();
    }
    expect(getSharedPdfCacheRefCount(pdfBytes)).toBe(0);
  });
});

describe('sign-viewer-role canManageSignCa (#10563)', () => {
  it('allows owner and admin roles and denies all other roles', () => {
    expect(canManageSignCa('owner')).toBe(true);
    expect(canManageSignCa('admin')).toBe(true);
    expect(canManageSignCa('member')).toBe(false);
    expect(canManageSignCa('viewer')).toBe(false);
    expect(canManageSignCa('')).toBe(false);
    expect(canManageSignCa(null)).toBe(false);
    expect(canManageSignCa(undefined)).toBe(false);
  });
});

describe('Wave 36C bundle & memoization guards (#10563)', () => {
  it('breaks sign-envelope-detail -> sign-settings route import leak and lazy-loads heavy modals', () => {
    const detailSrc = readFileSync(new URL('../src/routes/sign-envelope-detail.tsx', import.meta.url), 'utf8');
    expect(detailSrc).not.toContain("from './sign-settings.tsx'");
    expect(detailSrc).toContain("from '../lib/sign-viewer-role.ts'");
    expect(detailSrc).toContain('const SignSignerDryRunDialog = lazy(');
    expect(detailSrc).toContain('const VersionDiffDialog = lazy(');
    expect(detailSrc).toContain('const VyClauseSheet = lazy(');
    expect(detailSrc).toContain('<Suspense fallback={null}>');

    const envelopesSrc = readFileSync(new URL('../src/routes/sign-envelopes.tsx', import.meta.url), 'utf8');
    expect(envelopesSrc).toContain('const SignScheduledQueuePanel = lazy(');
    expect(envelopesSrc).toContain('const SignExpiringLinksPanel = lazy(');
    expect(envelopesSrc).toContain('const SignReceivablesPanel = lazy(');
    expect(envelopesSrc).toContain('const ContractDrafterDialog = lazy(');
    expect(envelopesSrc).toContain('const SignCounterKioskQueueDialog = lazy(');
    expect(envelopesSrc).toContain('const SignFieldResponsesDrawer = lazy(');
    expect(envelopesSrc).toContain('const SignAnalyticsDrawer = lazy(');
    expect(envelopesSrc).toContain('<Suspense');
  });

  it('evicts offscreen thumbnail canvases, skips image checks on thumbnails, and memoizes PDF viewers', () => {
    const railSrc = readFileSync(
      new URL('../src/components/sign/pdf-page-thumbnails-rail.tsx', import.meta.url),
      'utf8',
    );
    expect(railSrc).toContain('skipImageCheck: true');
    expect(railSrc).toContain('setVisible(latest.isIntersecting)');
    expect(railSrc).toContain('releaseCanvasMemory(canvas)');
    expect(railSrc).toContain('export const PdfPageThumbnailsRail = memo(');

    const viewerSrc = readFileSync(
      new URL('../src/components/sign/pdf-canvas-viewer.tsx', import.meta.url),
      'utf8',
    );
    expect(viewerSrc).toContain('export const PdfCanvasViewer = memo(');
  });
});
