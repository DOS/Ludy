// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR component tests for eSign Slice 50 (#8052):
// fast/lazy multi-page PDF windowing, fit-to-width scaling, canvas memory release,
// dimension caching, SSR/jsdom observer fallback, and toolbar controls.
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  computeFitToWidthScale,
  computeLazyPageWindow,
  DEFAULT_PDF_PAGE_SIZE,
  PageDimensionCache,
  releaseCanvasMemory,
} from '../src/lib/sign-pdf-lazy.ts';

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (options?: { input?: unknown }) => ({
            queryKey: options?.input === undefined ? path : [...path, options.input],
            queryFn: () => Promise.reject(new Error('not fetched')),
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: new QC(),
    client: {},
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
    apiFetch: vi.fn(),
    fetchFile: vi.fn(),
    uploadFiles: vi.fn(),
  };
});

const { isCurrentPdfTargetRendered, PdfCanvasViewer } = await import('../src/components/sign/pdf-canvas-viewer.tsx');

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function renderVi(node: ReactNode): string {
  return renderToStaticMarkup(
    <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
      {node}
    </IntlProvider>,
  );
}

function renderEn(node: ReactNode): string {
  return renderToStaticMarkup(
    <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
      {node}
    </IntlProvider>,
  );
}

describe('sign-pdf-lazy pure helpers (#8052)', () => {
  it('computes prioritized lazy page windows with active page first and clamped bounds', () => {
    expect(computeLazyPageWindow(5, 10, 1)).toEqual([5, 6, 4]);
    expect(computeLazyPageWindow(1, 10, 1)).toEqual([1, 2]);
    expect(computeLazyPageWindow(10, 10, 1)).toEqual([10, 9]);
    expect(computeLazyPageWindow(1, 1, 1)).toEqual([1]);
    expect(computeLazyPageWindow(5, 10, 2)).toEqual([5, 6, 4, 7, 3]);
    expect(computeLazyPageWindow(5, 10, 0)).toEqual([5]);
    expect(computeLazyPageWindow(99, 4, 1)).toEqual([4, 3]);
    expect(computeLazyPageWindow(-2, 4, 1)).toEqual([1, 2]);
    expect(computeLazyPageWindow(1, 0, 1)).toEqual([]);
  });

  it('computes responsive fit-to-width scale for 375px mobile without horizontal overflow', () => {
    // 375px viewport minus 28px padding = 347px available for 595pt A4 page.
    const mobileScale = computeFitToWidthScale(347, 595, 0.4, 2.0);
    expect(mobileScale).toBe(0.58);
    expect(mobileScale * 595).toBeLessThanOrEqual(347);

    // Clamps to maxScale on wide desktop monitors.
    expect(computeFitToWidthScale(1600, 595, 0.4, 2.0)).toBe(2.0);

    // Clamps to minScale on ultra-narrow containers.
    expect(computeFitToWidthScale(120, 595, 0.4, 2.0)).toBe(0.4);

    // Invalid inputs fall back cleanly to 1 (clamped).
    expect(computeFitToWidthScale(0, 595, 0.4, 2.0)).toBe(1);
    expect(computeFitToWidthScale(Number.NaN, 595, 0.4, 2.0)).toBe(1);
    expect(computeFitToWidthScale(347, 0, 0.4, 2.0)).toBe(1);
  });

  it('releases evicted canvas bitmap memory safely', () => {
    const fakeCanvas = { width: 1190, height: 1684 };
    releaseCanvasMemory(fakeCanvas);
    expect(fakeCanvas.width).toBe(0);
    expect(fakeCanvas.height).toBe(0);

    expect(() => releaseCanvasMemory(null)).not.toThrow();
    expect(() => releaseCanvasMemory(undefined)).not.toThrow();
  });

  it('caches page dimensions and returns exact scaled placeholders with fallback', () => {
    const cache = new PageDimensionCache();
    expect(cache.has(1)).toBe(false);
    expect(cache.getScaledSize(1, 1)).toEqual(DEFAULT_PDF_PAGE_SIZE);

    cache.set(1, { width: 612, height: 792 }); // US Letter
    cache.set(2, { width: 842, height: 595 }); // Landscape A4
    cache.set(0, { width: 100, height: 100 }); // Invalid page ignored
    cache.set(3, { width: -10, height: 100 }); // Invalid width ignored

    expect(cache.has(0)).toBe(false);
    expect(cache.has(3)).toBe(false);
    expect(cache.get(2)).toEqual({ width: 842, height: 595 });
    expect(cache.getScaledSize(2, 0.5)).toEqual({ width: 421, height: 297 });
    // Unloaded page 4 falls back to page 1 dimensions for uniform contracts.
    expect(cache.getScaledSize(4, 1)).toEqual({ width: 612, height: 792 });

    cache.clear();
    expect(cache.has(1)).toBe(false);
  });
});

describe('PdfCanvasViewer SSR fallback and Slice 50 toolbar controls (#8052)', () => {
  it('renders cleanly without IntersectionObserver or ResizeObserver and hides multi-page controls on 1-page PDFs', () => {
    vi.stubGlobal('IntersectionObserver', undefined);
    vi.stubGlobal('ResizeObserver', undefined);

    const html = renderVi(
      <PdfCanvasViewer
        pdfBytes={null}
        pageNumber={1}
        pageCount={1}
        scale={1}
        onPageChange={vi.fn()}
        onScaleChange={vi.fn()}
        panelId="doc-panel-1"
        panelRole="tabpanel"
        panelAriaLabelledBy="doc-tab-1"
        renderOverlay={(page) => <span data-testid={`overlay-${page}`}>Overlay {page}</span>}
      />,
    );

    expect(html).toContain('data-testid="pdf-canvas-viewer"');
    expect(html).toContain('id="doc-panel-1"');
    expect(html).toContain('role="tabpanel"');
    expect(html).toContain('aria-labelledby="doc-tab-1"');
    expect(html).toContain('data-testid="pdf-page-surface"');
    expect(html).toContain('data-testid="pdf-page-indicator"');
    expect(html).toContain('<canvas');
    expect(html).toContain('data-testid="overlay-1"');
    expect(html).toContain('data-testid="pdf-fit-width-toggle"');
    expect(html).toContain('max-md:min-h-11');

    // Single-page document must not clutter toolbar with multi-page jump or mode toggle.
    expect(html).not.toContain('data-testid="pdf-page-jump"');
    expect(html).not.toContain('data-testid="pdf-view-mode-single"');
    expect(html).not.toContain('data-testid="pdf-view-mode-continuous"');
  });

  it('renders Single page / All pages toggle, Fit width, and NativeSelect page-jump on multi-page PDFs (VI + EN)', () => {
    const node = (
      <PdfCanvasViewer
        pdfBytes={null}
        pageNumber={3}
        pageCount={6}
        scale={1}
        onPageChange={vi.fn()}
        onScaleChange={vi.fn()}
        renderOverlay={(page) => <span data-testid={`overlay-${page}`}>Overlay {page}</span>}
      />
    );

    const viHtml = renderVi(node);
    expect(viHtml).toContain('data-testid="pdf-view-mode-single"');
    expect(viHtml).toContain('data-testid="pdf-view-mode-continuous"');
    expect(viHtml).toContain('Từng trang');
    expect(viHtml).toContain('Tất cả trang');
    expect(viHtml).toContain('Vừa chiều rộng');
    expect(viHtml).toContain('data-testid="pdf-page-jump"');
    expect(viHtml).toContain('data-slot="native-select"');
    expect(viHtml).toContain('Trang 3 / 6');
    expect(viHtml).toContain('Trang 6');
    expect(viHtml).toContain('data-testid="overlay-3"');

    const enHtml = renderEn(node);
    expect(enHtml).toContain('Single page');
    expect(enHtml).toContain('All pages');
    expect(enHtml).toContain('Fit width');
    expect(enHtml).toContain('Jump to page');
    expect(enHtml).toContain('Page 3 / 6');
    expect(enHtml).toContain('Page 6');
  });

  it('preserves isCurrentPdfTargetRendered contract and VI/EN i18n parity', () => {
    const doc = {
      pageCount: 3,
      getPageSize: vi.fn(),
      renderPage: vi.fn(),
      destroy: vi.fn(),
    };
    const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46]);
    expect(
      isCurrentPdfTargetRendered({
        pdfBytes: bytes,
        doc,
        pageSize: { width: 595, height: 842 },
        loadingDoc: false,
        renderingPage: false,
        renderError: null,
        renderedTarget: { doc, page: 2, scale: 1 },
        safePage: 2,
        scale: 1,
      }),
    ).toBe(true);

    const newKeys = [
      'viewSinglePage',
      'viewAllPages',
      'viewModeGroup',
      'fitWidth',
      'jumpToPage',
      'pageOption',
    ] as const;

    for (const key of newKeys) {
      const viVal = viCatalog.sign.fields[key];
      const enVal = en.sign.fields[key];
      expect(typeof viVal).toBe('string');
      expect(typeof enVal).toBe('string');
      expect(viVal.length).toBeGreaterThan(0);
      expect(viVal.length).toBeLessThanOrEqual(140);
      expect(enVal.length).toBeGreaterThan(0);
      expect(enVal.length).toBeLessThanOrEqual(140);
      expect(viVal).not.toMatch(/[—–]/);
      expect(enVal).not.toMatch(/[—–]/);
    }
  });
});
