// SPDX-License-Identifier: AGPL-3.0-only
// Component tests for Deals CSV import 3-step modal (#10560), Deals page/empty-state entry points,
// EN/VI i18n key parity, WCAG 2.2 AA attributes, and zero coworker chat buttons.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Deal, DealImportCsvInput, DealImportCsvResult, PipelineStage } from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const USER_ID = '01900000-0000-7000-8000-000000000040';
const DEAL_ID = '01900000-0000-7000-8000-000000000001';
const PARTY_ID = '01900000-0000-7000-8000-000000000010';

const state = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  role: 'owner' as 'owner' | 'admin' | 'member' | 'viewer',
  stages: [] as PipelineStage[],
  deals: [] as Deal[],
  importCalls: [] as DealImportCsvInput[],
  importResponse: null as DealImportCsvResult | null,
}));

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ slug: 'acme' }),
  useSearch: () => ({}),
  useNavigate: () => () => Promise.resolve(),
  Link: ({ children, to, ...rest }: { children?: ReactNode; to?: string } & Record<string, unknown>) => (
    <a href={to ?? '#'} {...rest}>
      {children}
    </a>
  ),
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ aiEnabled: false, modules: ['kernel', 'crm'] }),
}));

vi.mock('../src/components/sales-week-card.tsx', () => ({
  SalesWeekCard: () => <div data-testid="stub-sales-week" />,
}));

vi.mock('../src/components/deal-next-steps.tsx', () => ({
  DealNextSteps: () => <div data-testid="stub-next-steps" />,
  useNextStepCount: () => 0,
}));

vi.mock('../src/components/view-tabs.tsx', () => ({
  ViewTabs: () => <div data-testid="stub-view-tabs" />,
}));

vi.mock('@ludy/ui/components/dialog', async () => {
  const { cloneElement, createElement: h, isValidElement } = await import('react');
  const renderAs = (renderProp: unknown, props: Record<string, unknown>, children?: ReactNode) =>
    isValidElement(renderProp)
      ? cloneElement(renderProp as ReactElement<Record<string, unknown>>, props, children)
      : h('button', { type: 'button', ...props }, children);
  return {
    Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? h('div', { 'data-slot': 'dialog' }, children) : null),
    DialogTrigger: ({ render: r, disabled, children }: { render?: unknown; disabled?: boolean; children?: ReactNode }) =>
      renderAs(r, { disabled }, children),
    DialogClose: ({ render: r, onClick, children }: { render?: unknown; onClick?: () => void; children?: ReactNode }) =>
      renderAs(r, { onClick }, children),
    DialogContent: ({ children, closeLabel, ...rest }: { children?: ReactNode; closeLabel?: string; [k: string]: unknown }) =>
      h('section', { role: 'dialog', 'data-close-label': closeLabel, ...rest }, children),
    DialogHeader: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => h('header', rest, children),
    DialogTitle: ({ children }: { children?: ReactNode }) => h('h2', null, children),
    DialogDescription: ({ children }: { children?: ReactNode }) => h('p', null, children),
    DialogFooter: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => h('footer', rest, children),
  };
});

vi.mock('@ludy/ui/components/switch', async () => {
  const { createElement: h } = await import('react');
  return {
    Switch: ({
      checked,
      onCheckedChange,
      ...rest
    }: {
      checked?: boolean;
      onCheckedChange?: (next: boolean) => void;
      [k: string]: unknown;
    }) =>
      h('button', {
        type: 'button',
        role: 'switch',
        'aria-checked': Boolean(checked),
        onClick: () => onCheckedChange?.(!checked),
        ...rest,
      }),
  };
});

vi.mock('@ludy/ui/components/tabs', async () => {
  const { createContext, createElement: h, useContext } = await import('react');
  const TabsCtx = createContext<{ value: string; onValueChange?: ((v: string) => void) | undefined }>({ value: '' });
  return {
    Tabs: ({ value, onValueChange, children, ...rest }: { value: string; onValueChange?: ((v: string) => void) | undefined; children?: ReactNode; [k: string]: unknown }) =>
      h(TabsCtx.Provider, { value: { value, onValueChange } }, h('div', rest, children)),
    TabsList: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => h('div', { role: 'tablist', ...rest }, children),
    TabsTrigger: ({ value, children, ...rest }: { value: string; children?: ReactNode; [k: string]: unknown }) => {
      const ctx = useContext(TabsCtx);
      return h(
        'button',
        {
          type: 'button',
          role: 'tab',
          'aria-selected': ctx.value === value,
          onClick: () => ctx.onValueChange?.(value),
          ...rest,
        },
        children,
      );
    },
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const route = path.join('.');
            return {
              queryKey: opts?.input === undefined ? path : [...path, opts.input],
              queryFn: async () => {
                if (route === 'org.get') {
                  return { role: state.role, members: [{ userId: USER_ID, displayName: 'Minh Sales', email: 'minh@example.com' }] };
                }
                if (route === 'crm.pipeline.stages') return state.stages;
                if (route === 'crm.deals.board') {
                  return {
                    columns: state.stages.map((s, idx) => ({
                      stage: s,
                      count: idx === 0 ? state.deals.length : 0,
                      total: idx === 0 && state.deals.length > 0 ? '15000000' : '0',
                      cards: idx === 0 ? state.deals : [],
                      truncated: false,
                    })),
                  };
                }
                if (route === 'crm.contacts.hygieneBatch') return { items: [] };
                return {};
              },
            };
          };
        }
        if (prop === 'infiniteOptions') {
          return (opts?: Record<string, unknown>) => ({
            queryKey: path,
            queryFn: async () => ({ items: state.deals, next: null }),
            ...opts,
          });
        }
        if (prop === 'mutationOptions') {
          return (opts?: Record<string, unknown>) => ({
            mutationFn: async () => ({}),
            ...opts,
          });
        }
        if (prop === 'queryKey' || prop === 'key') {
          return (opts?: { input?: unknown }) => (opts?.input === undefined ? path : [...path, opts.input]);
        }
        return node([...path, prop]);
      },
    });

  return {
    orpc: node([]),
    client: {
      crm: {
        deals: {
          importCsv: async (input: DealImportCsvInput): Promise<DealImportCsvResult> => {
            state.importCalls.push(input);
            return state.importResponse!;
          },
        },
      },
    },
    queryClient: state.client,
    clientForOrg: () => node([]),
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { DealImportDialog } = await import('../src/components/deal-import-dialog.tsx');
const { DealsEmpty } = await import('../src/components/deal-board.tsx');
const { DealsPage } = await import('../src/routes/deals.tsx');

const stages: PipelineStage[] = [
  { id: '01900000-0000-7000-8000-000000000101', name: 'Mới', kind: 'open', position: 1, winProbability: 10 },
  { id: '01900000-0000-7000-8000-000000000102', name: 'Báo giá', kind: 'open', position: 2, winProbability: 50 },
  { id: '01900000-0000-7000-8000-000000000103', name: 'Thắng', kind: 'won', position: 3, winProbability: 100 },
  { id: '01900000-0000-7000-8000-000000000104', name: 'Thua', kind: 'lost', position: 4, winProbability: 0 },
];

const existingDeal: Deal = {
  id: DEAL_ID,
  actorOrigin: 'ui',
  tainted: false,
  partyId: PARTY_ID,
  partyName: 'Công ty ABC',
  title: 'Gói kế toán năm',
  amount: '15000000.00',
  currency: 'VND',
  stageId: stages[0]!.id,
  stageKind: 'open',
  expectedClose: '2026-12-31',
  ownerUserId: USER_ID,
  lostReason: null,
  closedAt: null,
  version: 1,
  canDelete: true,
  followUp: null,
  partyDuplicateOf: null,
  referredByPartyId: null,
  referredByPartyName: null,
  referredByOrigin: 'ui',
  referralWonAt: null,
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-05T00:00:00.000Z',
};

async function flush(ticks = 6) {
  await act(async () => {
    for (let i = 0; i < ticks; i += 1) await Promise.resolve();
    await new Promise<void>((r) => setTimeout(r, 10));
  });
}

function collectKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  const keys: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const next = prefix ? `${prefix}.${k}` : k;
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
      keys.push(...collectKeys(v as Record<string, unknown>, next));
    } else {
      keys.push(next);
    }
  }
  return keys.sort();
}

describe('DealImportDialog & Deals CSV import UI (#10560)', () => {
  const domHarness = createScopedDomHarness();
  let activeRoot: ReturnType<typeof createRoot> | null = null;

  beforeEach(() => {
    setActiveLocale('vi');
    state.role = 'owner';
    state.stages = stages;
    state.deals = [existingDeal];
    state.importCalls = [];
    state.importResponse = {
      totalRows: 2,
      createdDeals: 1,
      createdCompanies: 1,
      createdContacts: 1,
      linkedContacts: 1,
      skippedRows: 1,
      duplicateRows: 1,
      errorRows: 0,
      rows: [
        {
          rowNo: 1,
          status: 'created',
          dealId: '01900000-0000-7000-8000-000000000201',
          partyId: '01900000-0000-7000-8000-000000000301',
          stageId: stages[1]!.id,
          stageFallback: false,
          errorCode: null,
        },
        {
          rowNo: 2,
          status: 'skipped_duplicate',
          dealId: null,
          partyId: PARTY_ID,
          stageId: null,
          stageFallback: false,
          errorCode: 'DUPLICATE_DEAL',
        },
      ],
    };
    state.client.clear();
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

  it('keeps EN and VI i18n keys in exact parity for deals.importCsv', () => {
    expect(collectKeys(viMessages.deals.importCsv as unknown as Record<string, unknown>)).toEqual(
      collectKeys(en.deals.importCsv as unknown as Record<string, unknown>),
    );
    expect(viMessages.deals.importCsv.button).toBe('Nhập CSV');
    expect(en.deals.importCsv.button).toBe('Import CSV');
  });

  it('renders Step 1 upload dropzone, sample template CTA, touch target classes, and zero coworker chat buttons', () => {
    const html = renderToStaticMarkup(
      <QueryClientProvider client={state.client}>
        <I18nProvider>
          <DealImportDialog open onOpenChange={() => undefined} stages={stages} />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(html).toContain('data-testid="deal-import-dropzone"');
    expect(html).toContain('data-testid="deal-import-download-sample"');
    expect(html).toContain('Tải tệp mẫu (.csv)');
    expect(html).toContain('max-md:min-h-11');
    expect(html).not.toContain('Hỏi Dy');
    expect(html).not.toContain('Hỏi Vy');
  });

  it('completes the 3-step Upload -> Map & Validate -> Summary flow and downloads rejects CSV', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    activeRoot = createRoot(container as unknown as Element);

    let closed = false;
    const downloads: { content: string }[] = [];
    const clickedAnchors: { download: string | undefined; href: string | undefined }[] = [];
    const origCreateElement = document.createElement.bind(document);
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    document.createElement = ((tag: string) => {
      const node = origCreateElement(tag) as unknown as {
        click?: () => void;
        download?: string;
        href?: string;
      };
      if (tag.toLowerCase() === 'a') {
        node.click = () => {
          clickedAnchors.push({ download: node.download, href: node.href });
        };
      }
      return node as unknown as HTMLElement;
    }) as typeof document.createElement;
    URL.createObjectURL = ((blob: Blob) => {
      void blob.text().then((content) => {
        downloads.push({ content });
      });
      return 'blob:mock';
    }) as typeof URL.createObjectURL;
    URL.revokeObjectURL = () => undefined;

    try {
      await act(async () => {
        activeRoot!.render(
          <QueryClientProvider client={state.client}>
            <I18nProvider>
              <DealImportDialog
                open
                onOpenChange={(open) => {
                  if (!open) closed = true;
                }}
                stages={stages}
              />
            </I18nProvider>
          </QueryClientProvider>,
        );
      });
      await flush();

      const csvText = [
        'Tên deal,Giai đoạn,Giá trị,Ngày dự kiến chốt,Công ty,Người liên hệ',
        'Gói phần mềm kho,Báo giá,"15.000.000",2026-06-30,Công ty Minh Khang,Nguyễn Tuấn',
        'Deal trùng,Giai đoạn lạ,5000000,2026-07-01,Công ty ABC,',
        '=CMD("bad"),Mới,1000000,2026-07-01,,',
      ].join('\n');

      const fakeFile = {
        name: 'deals.csv',
        size: csvText.length,
        text: async () => csvText,
      };

      // Trigger drop on Step 1 dropzone.
      const dropzone = container.querySelector('[data-testid="deal-import-dropzone"]')!;
      await act(async () => {
        dropzone.dispatchEvent({
          type: 'drop',
          bubbles: true,
          cancelable: true,
          dataTransfer: { files: [fakeFile] },
        } as unknown as Record<string, unknown>);
      });
      await flush();

      // Step 2 assertions: live badges, Decimal total (15M + 5M = 20M), fallback warning, error count.
      expect(container.querySelector('[data-testid="deal-import-valid-count"]')?.textContent).toContain('2 hợp lệ');
      expect(container.querySelector('[data-testid="deal-import-stage-fallback"]')?.textContent).toContain('1 dòng dùng giai đoạn mặc định');
      expect(container.querySelector('[data-testid="deal-import-error-count"]')?.textContent).toContain('1 lỗi');
      expect(container.querySelector('[data-testid="deal-import-total-amount"]')?.textContent).toContain('20.000.000');

      // Toggle createMissingParties OFF then back ON to exercise switch state.
      const toggleParties = container.querySelector('[data-testid="deal-import-toggle-create-parties"]')!;
      expect(toggleParties.getAttribute('aria-checked')).toBe('true');
      await act(async () => {
        toggleParties.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      expect(toggleParties.getAttribute('aria-checked')).toBe('false');
      await act(async () => {
        toggleParties.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      expect(toggleParties.getAttribute('aria-checked')).toBe('true');

      // Submit Step 2 -> sends only the 2 valid rows.
      const submitBtn = container.querySelector('[data-testid="deal-import-submit-btn"]')!;
      expect(submitBtn.textContent).toContain('Nhập 2 deal');
      await act(async () => {
        submitBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      await flush();

      expect(state.importCalls).toHaveLength(1);
      expect(state.importCalls[0]!.rows).toHaveLength(2);
      expect(state.importCalls[0]!.createMissingParties).toBe(true);
      expect(state.importCalls[0]!.skipDuplicates).toBe(true);
      expect(state.importCalls[0]!.rows[0]!.amount).toBe('15000000');

      // Step 3 assertions: stat tiles combine server + client error rows.
      expect(container.querySelector('[data-testid="deal-import-stat-created"]')?.textContent).toBe('1');
      expect(container.querySelector('[data-testid="deal-import-stat-parties"]')?.textContent).toBe('2');
      expect(container.querySelector('[data-testid="deal-import-stat-duplicates"]')?.textContent).toBe('1');
      expect(container.querySelector('[data-testid="deal-import-stat-errors"]')?.textContent).toBe('1');

      // Rejects CSV button is visible and downloads formula-safe CSV.
      const rejectsBtn = container.querySelector('[data-testid="deal-import-download-rejects"]')!;
      expect(rejectsBtn).not.toBeNull();
      await act(async () => {
        rejectsBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      await flush();
      expect(downloads).toHaveLength(1);
      expect(clickedAnchors).toHaveLength(1);
      expect(clickedAnchors[0]!.download).toBe('ludy-deals-import-errors.csv');
      expect(downloads[0]!.content).toContain("'=CMD(\"\"bad\"\")");

      // Done button closes dialog.
      const doneBtn = container.querySelector('[data-testid="deal-import-done-btn"]')!;
      await act(async () => {
        doneBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      expect(closed).toBe(true);
    } finally {
      document.createElement = origCreateElement;
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });

  it('shows Deals CSV import button in DealsPage header for owner/member and hides it for viewer, plus empty state CTA', async () => {
    // Empty state CTA visible for editors, hidden for viewers.
    const emptyEditorHtml = renderToStaticMarkup(
      <QueryClientProvider client={state.client}>
        <I18nProvider>
          <DealsEmpty title="Chưa có deal" canEdit onAdd={() => undefined} onImportCsv={() => undefined} />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(emptyEditorHtml).toContain('data-testid="deals-empty-import-csv-btn"');
    expect(emptyEditorHtml).toContain('Nhập CSV');

    const emptyViewerHtml = renderToStaticMarkup(
      <QueryClientProvider client={state.client}>
        <I18nProvider>
          <DealsEmpty title="Chưa có deal" canEdit={false} onAdd={() => undefined} onImportCsv={() => undefined} />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(emptyViewerHtml).not.toContain('data-testid="deals-empty-import-csv-btn"');

    // DealsPage header button visible for member, hidden for viewer.
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    activeRoot = createRoot(container as unknown as Element);

    state.role = 'member';
    await act(async () => {
      activeRoot!.render(
        <QueryClientProvider client={state.client}>
          <I18nProvider>
            <DealsPage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await flush();
    expect(container.querySelector('[data-testid="deals-import-csv-btn"]')).not.toBeNull();

    state.role = 'viewer';
    state.client.clear();
    await act(async () => {
      activeRoot!.render(
        <QueryClientProvider client={state.client}>
          <I18nProvider>
            <DealsPage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await flush();
    expect(container.querySelector('[data-testid="deals-import-csv-btn"]')).toBeNull();
  });
});
