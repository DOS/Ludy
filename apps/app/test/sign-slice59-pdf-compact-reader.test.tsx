// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR component tests for eSign Slice 59 (#8120):
// Mobile Compact Reader Mode with paragraph grouping, Vietnamese-diacritic-aware search,
// safe React highlight splitting, scanned-PDF fallback, toolbar toggle, and VI/EN i18n parity.
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  groupPdfTextItemsToParagraphs,
  normalizeVietnameseForSearch,
  searchReaderPages,
  splitHighlightSegments,
  stepReaderFontSize,
} from '../src/lib/sign-pdf-reader.ts';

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

const { PdfCompactReader } = await import('../src/components/sign/pdf-compact-reader.tsx');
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

describe('sign-pdf-reader pure helpers (#8120)', () => {
  it('groups pdf.js text items into clean paragraphs by Y-delta and hasEOL while dropping empties', () => {
    const items = [
      { type: 'beginMarkedContent' },
      { str: '  ĐIỀU 1.', transform: [1, 0, 0, 12, 50, 760], hasEOL: true },
      { str: 'Hợp đồng', transform: [1, 0, 0, 12, 50, 746], hasEOL: false },
      { str: 'cung cấp dịch vụ', transform: [1, 0, 0, 12, 110, 746], hasEOL: false },
      { str: '.', transform: [1, 0, 0, 12, 200, 746], hasEOL: true },
      { str: '   ', transform: [1, 0, 0, 12, 50, 720], hasEOL: true },
      { str: 'ĐIỀU 2.', transform: [1, 0, 0, 12, 50, 690], hasEOL: false },
      { str: 'Thời hạn thanh toán   30 ngày.', transform: [1, 0, 0, 12, 100, 690], hasEOL: true },
      { str: '', transform: [1, 0, 0, 12, 50, 676], hasEOL: true },
    ];

    expect(groupPdfTextItemsToParagraphs(items)).toEqual([
      'ĐIỀU 1. Hợp đồng cung cấp dịch vụ.',
      'ĐIỀU 2. Thời hạn thanh toán 30 ngày.',
    ]);
    expect(groupPdfTextItemsToParagraphs([])).toEqual([]);
    expect(groupPdfTextItemsToParagraphs([{ str: '   ', hasEOL: true }])).toEqual([]);
  });

  it('performs case-insensitive and Vietnamese-diacritic-aware search across pages (including đ/Đ)', () => {
    expect(normalizeVietnameseForSearch('Hợp đồng ĐẶC BIỆT')).toBe('hop dong dac biet');

    const pages = new Map<number, readonly string[]>([
      [3, ['ĐIỀU 5. Chấm dứt hợp đồng trước hạn.', 'Mọi tranh chấp do hai bên thương lượng.']],
      [1, ['Hợp đồng dịch vụ mẫu số 01.', 'Giá trị hợp đồng được nêu tại Phụ lục A.']],
    ]);

    const result = searchReaderPages(pages, 'hop dong');
    expect(result.totalMatches).toBe(3);
    expect(result.matches).toEqual([
      { page: 1, paragraphIndex: 0, matchCount: 1 },
      { page: 1, paragraphIndex: 1, matchCount: 1 },
      { page: 3, paragraphIndex: 0, matchCount: 1 },
    ]);

    const dResult = searchReaderPages(pages, 'dieu 5');
    expect(dResult.totalMatches).toBe(1);
    expect(dResult.matches).toEqual([{ page: 3, paragraphIndex: 0, matchCount: 1 }]);

    // Regex special characters are treated as plain text.
    expect(searchReaderPages(pages, 'mẫu (01)? [a]').totalMatches).toBe(0);
    expect(searchReaderPages(pages, '   ').matches).toEqual([]);
  });

  it('splits highlight segments safely with exact original Vietnamese diacritics and zero HTML', () => {
    const segments = splitHighlightSegments(
      'Điều 1: Hợp đồng này có hiệu lực kể từ ngày ký Hợp đồng.',
      'hop dong',
    );
    expect(segments).toEqual([
      { text: 'Điều 1: ', highlight: false },
      { text: 'Hợp đồng', highlight: true },
      { text: ' này có hiệu lực kể từ ngày ký ', highlight: false },
      { text: 'Hợp đồng', highlight: true },
      { text: '.', highlight: false },
    ]);

    // Decomposed NFD Vietnamese input preserves combining marks inside highlighted span.
    const decomposed = 'Ho\u031b\u0323p đ\u006f\u0302\u0300ng mẫu';
    expect(splitHighlightSegments(decomposed, 'hop dong')).toEqual([
      { text: 'Ho\u031b\u0323p đ\u006f\u0302\u0300ng', highlight: true },
      { text: ' mẫu', highlight: false },
    ]);

    // Safe with HTML-like characters: stays pure text data.
    expect(splitHighlightSegments('<b>Điều 1</b>', 'dieu 1')).toEqual([
      { text: '<b>', highlight: false },
      { text: 'Điều 1', highlight: true },
      { text: '</b>', highlight: false },
    ]);

    expect(splitHighlightSegments('Không khớp', 'xyz')).toEqual([{ text: 'Không khớp', highlight: false }]);
    expect(splitHighlightSegments('', 'hop')).toEqual([]);
  });

  it('steps reader font size cleanly within sm/base/lg bounds', () => {
    expect(stepReaderFontSize('base', -1)).toBe('sm');
    expect(stepReaderFontSize('sm', -1)).toBe('sm');
    expect(stepReaderFontSize('base', 1)).toBe('lg');
    expect(stepReaderFontSize('lg', 1)).toBe('lg');
  });
});

describe('PdfCompactReader and PdfCanvasViewer Slice 59 integration (#8120)', () => {
  it('renders PdfCompactReader controls, paragraphs, 44px mobile targets, and 1-tap return CTA (VI + EN)', () => {
    const initialPages = new Map<number, readonly string[]>([
      [2, ['ĐIỀU 3. Phạm vi công việc mẫu.', 'Hai bên thống nhất lịch bàn giao theo từng đợt.']],
    ]);

    const node = (
      <PdfCompactReader
        doc={null}
        pageNumber={2}
        pageCount={5}
        onPageChange={vi.fn()}
        onReturnToCanvas={vi.fn()}
        initialPages={initialPages}
      />
    );

    const viHtml = renderVi(node);
    expect(viHtml).toContain('data-testid="pdf-compact-reader"');
    expect(viHtml).toContain('data-testid="pdf-compact-reader-font-decrease"');
    expect(viHtml).toContain('data-testid="pdf-compact-reader-font-increase"');
    expect(viHtml).toContain('data-testid="pdf-compact-reader-search"');
    expect(viHtml).toContain('data-testid="pdf-compact-reader-page-select"');
    expect(viHtml).toContain('data-testid="pdf-compact-reader-return-btn"');
    expect(viHtml).toContain('Quay lại trang PDF để ký');
    expect(viHtml).toContain('ĐIỀU 3. Phạm vi công việc mẫu.');
    expect(viHtml).toContain('max-md:min-h-11');
    expect(viHtml).toContain('data-slot="native-select"');
    expect(viHtml).not.toContain('data-testid="pdf-compact-reader-empty"');

    const enHtml = renderEn(node);
    expect(enHtml).toContain('Back to PDF page to sign');
    expect(enHtml).toContain('Page 2 / 5');
  });

  it('renders clean scanned-PDF fallback notice when a page has zero extractable paragraphs', () => {
    const emptyPages = new Map<number, readonly string[]>([[1, []]]);

    const html = renderVi(
      <PdfCompactReader
        doc={null}
        pageNumber={1}
        pageCount={2}
        onPageChange={vi.fn()}
        onReturnToCanvas={vi.fn()}
        initialPages={emptyPages}
      />,
    );

    expect(html).toContain('data-testid="pdf-compact-reader-empty"');
    expect(html).toContain('Trang này chưa có văn bản có thể trích xuất');
    expect(html).toContain('data-testid="pdf-compact-reader-return-btn"');
  });

  it('renders compact reader toggle in PdfCanvasViewer while keeping default canvas mode and contract intact', () => {
    const html = renderVi(
      <PdfCanvasViewer
        pdfBytes={null}
        pageNumber={1}
        pageCount={4}
        scale={1}
        onPageChange={vi.fn()}
        onScaleChange={vi.fn()}
      />,
    );

    expect(html).toContain('data-testid="pdf-compact-reader-toggle"');
    expect(html).toContain('aria-pressed="false"');
    expect(html).toContain('Chế độ đọc gọn');
    expect(html).toContain('data-testid="pdf-page-surface"');
    expect(html).toContain('<canvas');
    expect(html).not.toContain('data-testid="pdf-compact-reader"');

    // Legacy PdfDocumentHandle mocks without optional getPageText remain 100% compatible.
    const legacyDoc = {
      pageCount: 2,
      getPageSize: vi.fn(),
      renderPage: vi.fn(),
      destroy: vi.fn(),
    };
    const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46]);
    expect(
      isCurrentPdfTargetRendered({
        pdfBytes: bytes,
        doc: legacyDoc,
        pageSize: { width: 595, height: 842 },
        loadingDoc: false,
        renderingPage: false,
        renderError: null,
        renderedTarget: { doc: legacyDoc, page: 1, scale: 1 },
        safePage: 1,
        scale: 1,
      }),
    ).toBe(true);
  });

  it('maintains strict VI/EN i18n parity for sign.compactReader without em or en dashes', () => {
    const viKeys = Object.keys(viCatalog.sign.compactReader).sort();
    const enKeys = Object.keys(en.sign.compactReader).sort();
    expect(viKeys).toEqual(enKeys);
    expect(viKeys.length).toBeGreaterThanOrEqual(15);

    for (const key of viKeys) {
      const viVal = viCatalog.sign.compactReader[key as keyof typeof viCatalog.sign.compactReader];
      const enVal = en.sign.compactReader[key as keyof typeof en.sign.compactReader];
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
