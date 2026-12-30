// SPDX-License-Identifier: AGPL-3.0-only
// Focused tests for #13856 CRM core UX:
// 1) Formula-safe Deal CSV export (neutralization + exact decimal money + filtered export + empty handling).
// 2) Inline Quote PDF preview modal (magic-byte rejection, zero iframe/object/embed, pure-JS canvas renderer,
//    multi-page nav, zoom controls, download fallback + blob URL revocation, and handle cleanup on close/unmount).
// 3) Mobile/touch-friendly Kanban stage move control (>= 44px tap target, keyboard/ARIA labels, Lost reason flow,
//    desktop DnD preserved, and viewer read-only safety).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createContext, useContext, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Board, Deal, PipelineStage } from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import {
  DEAL_CSV_FILTERED_MAX,
  DEAL_CSV_UTF8_BOM,
  buildDealsCsv,
  formatDealCsvAmount,
  neutralizeCsvFormula,
} from '../src/lib/deal-csv-export.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  board: null as Board | null,
  stages: [] as PipelineStage[],
  dealsListPages: [] as Array<{ items: Deal[]; next: { id: string; value: string | null } | null }>,
  listCalls: [] as Array<{ slug: string; input: Record<string, unknown> }>,
  moveCalls: [] as Array<Record<string, unknown>>,
  pdfBytes: new Uint8Array(0) as Uint8Array<ArrayBuffer>,
  pdfFetchCalls: [] as Array<{ path: string; orgSlug?: string | null | undefined }>,
  pdfLoadCalls: [] as Uint8Array[],
  pdfPageCount: 2,
  pdfRenderCalls: [] as Array<{ page: number; scale: number }>,
  pdfDestroyCount: 0,
  pdfShouldFailLoad: false,
}));

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ slug: 'acme' }),
  useNavigate: () => () => Promise.resolve(),
  useSearch: () => ({}),
  Link: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => <a {...rest}>{children}</a>,
}));

vi.mock('../src/components/view-tabs.tsx', () => ({
  ViewTabs: () => <div data-testid="stub-view-tabs" />,
}));

vi.mock('../src/components/deal-next-steps.tsx', () => ({
  DealNextSteps: () => <div data-testid="stub-deal-next-steps" />,
  useNextStepCount: () => 0,
}));

vi.mock('@ludy/ui/components/dialog', async () => {
  const { createElement: h } = await import('react');
  return {
    Dialog: ({ open, children }: { open: boolean; children?: ReactNode }) => (open ? h('div', { 'data-dialog-open': 'true' }, children) : null),
    DialogContent: ({ children, className: _c, closeLabel: _cl, ...rest }: { children?: ReactNode; className?: string; closeLabel?: string } & Record<string, unknown>) =>
      h('div', { role: 'dialog', ...rest }, children),
    DialogHeader: ({ children }: { children?: ReactNode }) => h('div', null, children),
    DialogTitle: ({ children }: { children?: ReactNode }) => h('h2', null, children),
    DialogDescription: ({ children }: { children?: ReactNode }) => h('p', null, children),
    DialogFooter: ({ children }: { children?: ReactNode }) => h('div', null, children),
  };
});

vi.mock('@ludy/ui/components/dropdown-menu', async () => {
  const { cloneElement, createElement: h, isValidElement } = await import('react');
  const RadioCtx = createContext<((value: string) => void) | undefined>(undefined);
  const renderAs = (renderProp: unknown, props: Record<string, unknown>, children?: ReactNode) =>
    isValidElement(renderProp)
      ? cloneElement(renderProp as ReactElement<Record<string, unknown>>, props, children)
      : h('button', { type: 'button', ...props }, children);
  return {
    DropdownMenu: ({ children }: { children?: ReactNode }) => h('div', null, children),
    DropdownMenuTrigger: ({ render: r, children }: { render?: unknown; children?: ReactNode }) => renderAs(r, {}, children),
    DropdownMenuContent: ({ children }: { children?: ReactNode }) => h('div', { role: 'menu' }, children),
    DropdownMenuItem: ({ onClick, children, ...rest }: { onClick?: () => void; children?: ReactNode } & Record<string, unknown>) =>
      h('button', { type: 'button', role: 'menuitem', onClick, ...rest }, children),
    DropdownMenuSeparator: () => h('hr'),
    DropdownMenuRadioGroup: ({
      children,
      onValueChange,
    }: {
      children?: ReactNode;
      onValueChange?: (value: string) => void;
    }) => h(RadioCtx.Provider, { value: onValueChange }, h('div', { role: 'group' }, children)),
    DropdownMenuRadioItem: ({
      value,
      onClick,
      children,
      ...rest
    }: { value?: string; onClick?: () => void; children?: ReactNode } & Record<string, unknown>) => {
      const onValueChange = useContext(RadioCtx);
      return h(
        'button',
        {
          type: 'button',
          role: 'menuitemradio',
          'data-value': value,
          onClick: () => {
            onClick?.();
            if (typeof value === 'string') onValueChange?.(value);
          },
          ...rest,
        },
        children,
      );
    },
  };
});

vi.mock('../src/lib/sign-pdf.ts', async () => {
  const actual = await vi.importActual<typeof import('../src/lib/sign-pdf.ts')>('../src/lib/sign-pdf.ts');
  return {
    ...actual,
    loadPdfDocument: async (bytes: Uint8Array) => {
      testState.pdfLoadCalls.push(bytes);
      if (testState.pdfShouldFailLoad) throw new Error('LOAD_FAILED');
      return {
        pageCount: testState.pdfPageCount,
        getPageSize: async () => ({ width: 595, height: 842 }),
        renderPage: async (page: number, _canvas: HTMLCanvasElement, scale: number) => {
          testState.pdfRenderCalls.push({ page, scale });
          return { width: 595 * scale, height: 842 * scale };
        },
        destroy: async () => {
          testState.pdfDestroyCount += 1;
        },
      };
    },
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.client = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });
  const node = (path: string[], orgSlug = 'acme'): unknown =>
    new Proxy(
      async (input?: Record<string, unknown>) => {
        const route = path.join('.');
        if (route === 'crm.deals.list') {
          testState.listCalls.push({ slug: orgSlug, input: input ?? {} });
          const cursorId = (input?.cursor as { id?: string } | undefined)?.id ?? (input?.after as { id?: string } | undefined)?.id;
          const idx = cursorId ? 1 : 0;
          return testState.dealsListPages[idx] ?? { items: [], next: null };
        }
        if (route === 'crm.crmCustomFields.valuesBatch') {
          return { definitions: [], byEntityId: {} };
        }
        return {};
      },
      {
        get: (_t, prop: string) => {
          if (prop === 'queryOptions') {
            return (opts?: { input?: unknown }) => {
              const route = path.join('.');
              return {
                queryKey: opts?.input === undefined ? path : [...path, opts.input],
                queryFn: async () => {
                  if (route === 'org.get') return { role: 'owner', baseCurrency: 'VND', members: [] };
                  if (route === 'crm.deals.board') return testState.board;
                  if (route === 'crm.pipeline.stages') return testState.stages;
                  if (route === 'crm.pipeline.list') return [];
                  if (route === 'crm.nextSteps.list') return { items: [], counts: { mine: 0, all: 0 } };
                  if (route === 'crm.crmCustomFields.list') return [];
                  if (route === 'crm.contacts.hygieneBatch') return { items: [] };
                  return {};
                },
              };
            };
          }
          if (prop === 'infiniteOptions') {
            return (opts?: Record<string, unknown>) => ({
              queryKey: path,
              queryFn: async () => testState.dealsListPages[0] ?? { items: [], next: null },
              ...opts,
            });
          }
          if (prop === 'mutationOptions') {
            return (opts?: Record<string, unknown>) => {
              const route = path.join('.');
              return {
                mutationFn: async (input: Record<string, unknown>) => {
                  if (route === 'crm.deals.move') {
                    testState.moveCalls.push(input);
                    return {};
                  }
                  return {};
                },
                ...opts,
              };
            };
          }
          if (prop === 'queryKey' || prop === 'key') {
            return (opts?: { input?: unknown }) => (opts?.input === undefined ? path : [...path, opts.input]);
          }
          return node([...path, prop], orgSlug);
        },
      },
    );
  return {
    orpc: node([]),
    client: node([]),
    clientForOrg: (slug: string) => node([], slug),
    queryClient: testState.client,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    apiFetch: async (path: string, init?: RequestInit & { orgSlug?: string | null }) => {
      testState.pdfFetchCalls.push({ path, orgSlug: init?.orgSlug });
      return {
        ok: true,
        arrayBuffer: async () => testState.pdfBytes.slice().buffer,
        blob: async () => new Blob([testState.pdfBytes], { type: 'application/pdf' }),
      } as unknown as Response;
    },
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const {
  QuotePdfPreviewDialog,
  downloadQuotePdfBytes,
  quotePdfFilename,
  verifyQuotePdfMagicBytes,
} = await import('../src/components/quote-pdf-preview.tsx');
const { DealBoard } = await import('../src/components/deal-board.tsx');
const { DealsPage } = await import('../src/routes/deals.tsx');

const VALID_PDF_BYTES = new TextEncoder().encode('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF') as Uint8Array<ArrayBuffer>;
const SPOOFED_HTML_BYTES = new TextEncoder().encode('<!DOCTYPE html><html><script>alert(1)</script></html>') as Uint8Array<ArrayBuffer>;

const stages: PipelineStage[] = [
  { id: 'stage-open', name: 'Đang tư vấn', kind: 'open', position: 1, winProbability: 20 },
  { id: 'stage-quote', name: 'Báo giá', kind: 'open', position: 2, winProbability: 60 },
  { id: 'stage-lost', name: 'Thua', kind: 'lost', position: 3, winProbability: 0 },
];

const sampleDeal: Deal = {
  id: '01900000-0000-7000-8000-000000000001',
  partyId: '01900000-0000-7000-8000-000000000010',
  partyName: 'Công ty TNHH Ánh Dương',
  title: 'Gói kế toán năm',
  amount: '900719925474099312.75',
  currency: 'VND',
  stageId: 'stage-open',
  stageKind: 'open',
  expectedClose: '2026-12-31',
  ownerUserId: null,
  lostReason: null,
  closedAt: null,
  version: 2,
  canDelete: true,
  followUp: null,
  partyDuplicateOf: null,
  createdAt: '2026-12-01T09:30:00.000Z',
  updatedAt: '2026-12-05T09:30:00.000Z',
  actorOrigin: 'ui',
  tainted: false,
  referredByPartyId: null,
  referredByPartyName: null,
  referredByOrigin: 'ui',
  referralWonAt: null,
};

const sampleBoard: Board = {
  columns: [
    { stage: stages[0]!, count: 1, total: '900719925474099312.75', truncated: false, cards: [sampleDeal] },
    { stage: stages[1]!, count: 0, total: '0', truncated: false, cards: [] },
    { stage: stages[2]!, count: 0, total: '0', truncated: false, cards: [] },
  ],
};

async function waitUntil(predicate: () => boolean, label: string, timeoutMs = 1500): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

describe('CRM core UX (#13856)', () => {
  const domHarness = createScopedDomHarness();
  let activeRoot: ReturnType<typeof createRoot> | null = null;

  beforeEach(() => {
    setActiveLocale('vi');
    testState.client.clear();
    testState.board = sampleBoard;
    testState.stages = stages;
    testState.dealsListPages = [{ items: [sampleDeal], next: null }];
    testState.listCalls = [];
    testState.moveCalls = [];
    testState.pdfBytes = VALID_PDF_BYTES;
    testState.pdfFetchCalls = [];
    testState.pdfLoadCalls = [];
    testState.pdfPageCount = 2;
    testState.pdfRenderCalls = [];
    testState.pdfDestroyCount = 0;
    testState.pdfShouldFailLoad = false;
  });

  afterEach(async () => {
    if (activeRoot) {
      const root = activeRoot;
      activeRoot = null;
      await act(async () => {
        root.unmount();
      });
    }
    await domHarness.teardownScopedDom();
    setActiveLocale('vi');
  });

  it('neutralizes CSV formulas including leading whitespace/newlines and preserves exact decimal money strings', () => {
    expect(DEAL_CSV_FILTERED_MAX).toBe(5000);
    expect(neutralizeCsvFormula('=CMD("calc")')).toBe("'=CMD(\"calc\")");
    expect(neutralizeCsvFormula('   +1+1')).toBe("'   +1+1");
    expect(neutralizeCsvFormula('\t-5')).toBe("'\t-5");
    expect(neutralizeCsvFormula('\r@SUM(A1)')).toBe("'\r@SUM(A1)");
    expect(neutralizeCsvFormula('\n=1+1')).toBe("'\n=1+1");
    expect(formatDealCsvAmount('900719925474099312.75')).toBe('900719925474099312.75');
    expect(formatDealCsvAmount('0.1234')).toBe('0.1234');

    const csv = buildDealsCsv(
      [{ ...sampleDeal, title: '  =HYPERLINK("https://evil.example")', amount: '900719925474099312.75' }],
      stages,
      [],
      {
        headers: {
          title: 'Title',
          party: 'Customer',
          stage: 'Stage',
          status: 'Status',
          amount: 'Amount',
          currency: 'Currency',
          expectedClose: 'Expected close',
          owner: 'Owner',
          lostReason: 'Lost reason',
          closedAt: 'Closed date',
          createdAt: 'Created date',
        },
        statusLabels: { open: 'Open', won: 'Won', lost: 'Lost' },
      },
    );
    expect(csv.startsWith(DEAL_CSV_UTF8_BOM)).toBe(true);
    expect(csv).toContain('"\'  =HYPERLINK(""https://evil.example"")"');
    expect(csv).toContain('"900719925474099312.75"');
  });

  it('verifies %PDF- magic bytes, sanitizes quote PDF filenames, and revokes blob URLs on download', () => {
    expect(verifyQuotePdfMagicBytes(VALID_PDF_BYTES)).toBe(true);
    expect(verifyQuotePdfMagicBytes(SPOOFED_HTML_BYTES)).toBe(false);
    expect(verifyQuotePdfMagicBytes(new TextEncoder().encode('<svg onload="alert(1)"/>'))).toBe(false);
    expect(verifyQuotePdfMagicBytes(new Uint8Array([0x25, 0x50]))).toBe(false);
    expect(verifyQuotePdfMagicBytes(new Uint8Array(0))).toBe(false);

    expect(quotePdfFilename({ number: 'BG/2026:0001' }, false)).toBe('bao-gia-BG-2026-0001.pdf');
    expect(quotePdfFilename({ number: null }, false)).toBe('bao-gia-nhap.pdf');
    expect(quotePdfFilename({ number: 'Q-2026-0009' }, true)).toBe('quote-Q-2026-0009.pdf');
    expect(quotePdfFilename({ number: null }, true)).toBe('quote-draft.pdf');

    const createObjectURL = vi.fn(() => 'blob:quote-pdf');
    const revokeObjectURL = vi.fn();
    const click = vi.fn();
    const remove = vi.fn();
    const append = vi.fn();
    const fakeLink = { href: '', download: '', style: { display: '' }, click, remove };

    const prevDoc = globalThis.document;
    const prevCreate = URL.createObjectURL;
    const prevRevoke = URL.revokeObjectURL;
    try {
      (globalThis as unknown as { document: unknown }).document = {
        createElement: () => fakeLink,
        body: { append },
      };
      URL.createObjectURL = createObjectURL;
      URL.revokeObjectURL = revokeObjectURL;

      downloadQuotePdfBytes('bao-gia-BG-2026-0001.pdf', VALID_PDF_BYTES);
      expect(createObjectURL).toHaveBeenCalledTimes(1);
      expect(fakeLink.download).toBe('bao-gia-BG-2026-0001.pdf');
      expect(click).toHaveBeenCalledTimes(1);
      expect(remove).toHaveBeenCalledTimes(1);
      expect(revokeObjectURL).toHaveBeenCalledWith('blob:quote-pdf');
    } finally {
      (globalThis as unknown as { document: unknown }).document = prevDoc;
      URL.createObjectURL = prevCreate;
      URL.revokeObjectURL = prevRevoke;
    }
  });

  it('blocks spoofed HTML quote PDF payloads and never renders iframe/object/embed', async () => {
    testState.pdfBytes = SPOOFED_HTML_BYTES;
    domHarness.installScopedDom();
    const container = document.createElement('div');
    document.body.appendChild(container);
    activeRoot = createRoot(container);

    await act(async () => {
      activeRoot!.render(
        <I18nProvider>
          <QuotePdfPreviewDialog
            open
            quote={{ id: 'q-spoof', number: 'BG-2026-0001', label: 'BG-2026-0001' }}
            orgSlug="acme"
            onOpenChange={() => undefined}
          />
        </I18nProvider>,
      );
    });

    const root = container as unknown as FakeDomNode;
    await waitUntil(() => Boolean(root.querySelector('[data-testid="quote-pdf-preview-invalid"]')), 'invalid PDF alert');
    expect(testState.pdfLoadCalls).toHaveLength(0);
    expect(root.querySelector('[data-testid="quote-pdf-preview-canvas"]')).toBeNull();
    expect(root.querySelector('[data-testid="quote-pdf-preview-download-btn"]')).toBeNull();
    expect(root.querySelector('iframe')).toBeNull();
    expect(root.querySelector('object')).toBeNull();
    expect(root.querySelector('embed')).toBeNull();
  });

  it('renders valid multi-page quote PDF via pure-JS canvas, supports page nav, zoom, download fallback, and destroys handle on unmount', async () => {
    domHarness.installScopedDom();
    const container = document.createElement('div');
    document.body.appendChild(container);
    activeRoot = createRoot(container);

    await act(async () => {
      activeRoot!.render(
        <I18nProvider>
          <QuotePdfPreviewDialog
            open
            quote={{ id: 'q-ok', number: 'BG-2026-0002', label: 'BG-2026-0002' }}
            orgSlug="acme"
            onOpenChange={() => undefined}
          />
        </I18nProvider>,
      );
    });

    const root = container as unknown as FakeDomNode;
    await waitUntil(() => testState.pdfRenderCalls.length >= 1, 'initial PDF canvas render');
    expect(testState.pdfFetchCalls[0]).toEqual({ path: '/api/crm/quotes/q-ok/pdf', orgSlug: 'acme' });
    expect(root.querySelector('[data-testid="quote-pdf-preview-canvas"]')).not.toBeNull();
    expect(root.querySelector('[data-testid="quote-pdf-preview-download-btn"]')).not.toBeNull();
    expect(root.querySelector('[data-testid="quote-pdf-preview-page"]')?.textContent).toContain('1 / 2');

    // Navigate to page 2.
    const nextBtn = root.querySelector('[data-testid="quote-pdf-preview-next"]') as FakeDomNode;
    await act(async () => {
      clickNode(nextBtn);
    });
    await waitUntil(() => testState.pdfRenderCalls.some((c) => c.page === 2), 'page 2 render');

    // Zoom in updates scale passed to pdf.js renderer.
    const zoomInBtn = root.querySelector('[data-testid="quote-pdf-preview-zoom-in"]') as FakeDomNode;
    await act(async () => {
      clickNode(zoomInBtn);
    });
    await waitUntil(() => testState.pdfRenderCalls.some((c) => c.scale > 1.3), 'zoomed render');
    expect(root.querySelector('[data-testid="quote-pdf-preview-zoom-reset"]')?.textContent).toContain('125%');

    // Unmount cleans up the PDF document handle.
    await act(async () => {
      activeRoot!.unmount();
      activeRoot = null;
    });
    expect(testState.pdfDestroyCount).toBeGreaterThanOrEqual(1);
  });

  it('keeps Download PDF fallback available when canvas rendering fails on a valid %PDF- file', async () => {
    testState.pdfShouldFailLoad = true;
    domHarness.installScopedDom();
    const container = document.createElement('div');
    document.body.appendChild(container);
    activeRoot = createRoot(container);

    await act(async () => {
      activeRoot!.render(
        <I18nProvider>
          <QuotePdfPreviewDialog
            open
            quote={{ id: 'q-fallback', number: 'BG-2026-0003', label: 'BG-2026-0003' }}
            orgSlug="acme"
            onOpenChange={() => undefined}
          />
        </I18nProvider>,
      );
    });

    const root = container as unknown as FakeDomNode;
    await waitUntil(() => Boolean(root.querySelector('[data-testid="quote-pdf-preview-fallback"]')), 'PDF render fallback');
    expect(root.querySelector('[data-testid="quote-pdf-preview-download-btn"]')).not.toBeNull();
    expect(root.querySelector('[data-testid="quote-pdf-preview-zoom-in"]')).toBeNull();
  });

  it('exports paginated filtered deals via clientForOrg and shows an empty notice without downloading when 0 deals match', async () => {
    const dealPage2: Deal = {
      ...sampleDeal,
      id: '01900000-0000-7000-8000-000000000002',
      title: '=SUM(A1:A5)',
      amount: '5000000.25',
    };
    testState.dealsListPages = [
      { items: [sampleDeal], next: { id: sampleDeal.id, value: null } },
      { items: [dealPage2], next: null },
    ];
    domHarness.installScopedDom();
    const container = document.createElement('div');
    document.body.appendChild(container);
    activeRoot = createRoot(container);
    testState.client.setQueryData(['org', 'get'], { role: 'owner', baseCurrency: 'VND', members: [] });
    testState.client.setQueryData(['crm', 'pipeline', 'stages', {}], stages);
    testState.client.setQueryData(['crm', 'deals', 'board', {}], sampleBoard);

    let capturedCsv = '';
    const prevBlob = globalThis.Blob;
    const prevCreate = URL.createObjectURL;
    const prevRevoke = URL.revokeObjectURL;
    const clickSpy = vi.fn();
    const removeSpy = vi.fn();
    const appendSpy = vi.fn();
    const origCreateElement = document.createElement.bind(document);
    const bodyObj = document.body as unknown as { append?: (n: unknown) => void };
    const origAppend = bodyObj.append;
    try {
      (globalThis as unknown as { Blob: unknown }).Blob = class FakeBlob {
        constructor(parts: BlobPart[]) {
          capturedCsv = parts.map((p) => String(p)).join('');
        }
      };
      URL.createObjectURL = vi.fn(() => 'blob:deals-export');
      URL.revokeObjectURL = vi.fn();
      bodyObj.append = appendSpy;
      document.createElement = ((tag: string) => {
        const el = origCreateElement(tag);
        if (tag === 'a') {
          (el as unknown as { click: () => void; remove: () => void }).click = clickSpy;
          (el as unknown as { remove: () => void }).remove = removeSpy;
        }
        return el;
      }) as typeof document.createElement;

      await act(async () => {
        activeRoot!.render(
          <QueryClientProvider client={testState.client}>
            <I18nProvider>
              <DealsPage />
            </I18nProvider>
          </QueryClientProvider>,
        );
      });

      const root = container as unknown as FakeDomNode;
      await waitUntil(() => Boolean(root.querySelector('[data-testid="deals-export-filtered-csv-btn"]')), 'export button ready');
      const exportBtn = root.querySelector('[data-testid="deals-export-filtered-csv-btn"]') as FakeDomNode;
      await act(async () => {
        clickNode(exportBtn);
      });
      await waitUntil(() => Boolean(root.querySelector('[data-testid="deals-export-notice"]')), 'export notice shown');

      expect(testState.listCalls).toHaveLength(2);
      expect(testState.listCalls[0]?.slug).toBe('acme');
      expect(capturedCsv.startsWith(DEAL_CSV_UTF8_BOM)).toBe(true);
      expect(capturedCsv).toContain('"900719925474099312.75"');
      expect(capturedCsv).toContain('"\'=SUM(A1:A5)"');
      expect(clickSpy).toHaveBeenCalledTimes(1);

      // Empty export result shows notice and does not trigger another download.
      testState.dealsListPages = [{ items: [], next: null }];
      await act(async () => {
        clickNode(exportBtn);
      });
      await waitUntil(
        () =>
          testState.listCalls.length === 3 &&
          Boolean(root.querySelector('[data-testid="deals-export-notice"]')?.textContent?.includes('Không có deal phù hợp để xuất.')),
        'empty export notice shown',
      );
      expect(clickSpy).toHaveBeenCalledTimes(1);
    } finally {
      (globalThis as unknown as { Blob: unknown }).Blob = prevBlob;
      URL.createObjectURL = prevCreate;
      URL.revokeObjectURL = prevRevoke;
      document.createElement = origCreateElement;
      if (origAppend) bodyObj.append = origAppend;
      else delete bodyObj.append;
    }
  });

  it('renders mobile/touch Move stage button (>= 44px) with ARIA label on DealBoard, moves stages on click, keeps desktop DnD intact, and hides controls for viewers', async () => {
    domHarness.installScopedDom();
    const container = document.createElement('div');
    document.body.appendChild(container);
    activeRoot = createRoot(container);
    testState.client.setQueryData(['crm', 'deals', 'board', {}], sampleBoard);

    await act(async () => {
      activeRoot!.render(
        <QueryClientProvider client={testState.client}>
          <I18nProvider>
            <DealBoard members={[]} canEdit orgSlug="acme" onAdd={() => undefined} onOpen={() => undefined} />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    const root = container as unknown as FakeDomNode;
    await waitUntil(() => Boolean(root.querySelector('[data-testid="deal-card"]')), 'board card loaded');
    const card = root.querySelector('[data-testid="deal-card"]') as FakeDomNode;
    expect(card.getAttribute('draggable')).toBe('true');

    const moveBtn = root.querySelector('[data-testid="deal-card-move-stage"]') as FakeDomNode;
    expect(moveBtn).not.toBeNull();
    expect(moveBtn.getAttribute('class')).toContain('min-h-11');
    expect(moveBtn.getAttribute('aria-label')).toBe('Chuyển giai đoạn cho Gói kế toán năm');
    expect(moveBtn.getAttribute('title')).toBeNull();

    const openMoveOption = root.querySelector('[data-testid="deal-card-move-stage-option"][data-stage-id="stage-quote"]') as FakeDomNode;
    expect(openMoveOption).not.toBeNull();
    await act(async () => {
      clickNode(openMoveOption);
    });
    await waitUntil(() => testState.moveCalls.length === 1, 'touch stage move submitted');
    expect(testState.moveCalls[0]).toEqual({
      dealId: sampleDeal.id,
      version: sampleDeal.version,
      stageId: 'stage-quote',
    });

    // Moving to a Lost stage via the mobile menu opens the Lost reason dialog before sending any move.
    const lostMoveOption = root.querySelector('[data-testid="deal-card-move-stage-option"][data-stage-id="stage-lost"]') as FakeDomNode;
    expect(lostMoveOption).not.toBeNull();
    await act(async () => {
      clickNode(lostMoveOption);
    });
    const lostDialog = root.querySelector('[data-testid="deal-lost-dialog"]') as FakeDomNode;
    expect(lostDialog).not.toBeNull();
    expect(testState.moveCalls).toHaveLength(1);
    const lostForm = lostDialog.querySelector('form') as FakeDomNode;
    await act(async () => {
      lostForm.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await waitUntil(() => testState.moveCalls.length === 2, 'lost stage move submitted');
    expect(testState.moveCalls[1]).toEqual({
      dealId: sampleDeal.id,
      version: sampleDeal.version,
      stageId: 'stage-lost',
    });

    // Viewer cannot drag or move stages.
    await act(async () => {
      activeRoot!.render(
        <QueryClientProvider client={testState.client}>
          <I18nProvider>
            <DealBoard members={[]} canEdit={false} orgSlug="acme" onAdd={() => undefined} onOpen={() => undefined} />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    expect(root.querySelector('[data-testid="deal-card"]')?.getAttribute('draggable')).toBe('false');
    expect(root.querySelector('[data-testid="deal-card-move-stage"]')).toBeNull();
    expect(root.querySelector('[data-testid="deal-card-actions"]')).toBeNull();
  });
});
