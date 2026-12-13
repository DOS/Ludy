// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM tests for custom KHAC:x% VAT rates in SalesInvoicesPage / DraftForm prefill (#6128):
// verifies the line VAT <select> preserves KHAC:7.5%, renders localized "Khac (7.5%)" / "Other (7.5%)" options
// without falling back to 10% or 0%, and forwards the rate to compute accurate VAT (75,000) and total (1,075,000).
import { QueryClientProvider } from '@tanstack/react-query';
import { normalizeVatRate, sumLineTotals, tryComputeLineTotals } from '@ludy/l10n-vn';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EInvoiceDraftCheck, EInvoiceDraftForm } from '@ludy/kernel-contract';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  queryClient: null as unknown as import('@tanstack/react-query').QueryClient,
  checkCalls: [] as EInvoiceDraftForm[],
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['finance', 'sign'] }),
}));

vi.mock('../src/lib/org-modules.ts', async () => {
  const actual = await vi.importActual<typeof import('../src/lib/org-modules.ts')>('../src/lib/org-modules.ts');
  return {
    ...actual,
    installedModules: () => ['finance', 'sign'],
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const { ClientError } = await import('../src/lib/errors.ts');
  testState.queryClient = new QC({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const joined = path.join('.');
            if (joined === 'einvoice.drafts.check') {
              const form = opts?.input as EInvoiceDraftForm;
              return {
                queryKey: [...path, opts?.input],
                queryFn: async (): Promise<EInvoiceDraftCheck> => {
                  testState.checkCalls.push(form);
                  const computed = form.lines.map((line, idx) => {
                    const totals =
                      tryComputeLineTotals({
                        quantity: line.quantity,
                        unitPrice: line.unitPrice,
                        vatRate: line.vatRate,
                      }) ?? { vatRate: normalizeVatRate(line.vatRate) ?? line.vatRate, amount: '0', vatAmount: '0' };
                    return {
                      lineNo: idx + 1,
                      description: line.description,
                      unit: line.unit,
                      quantity: line.quantity,
                      unitPrice: line.unitPrice,
                      amount: totals.amount,
                      vatRate: totals.vatRate,
                      vatAmount: totals.vatAmount,
                    };
                  });
                  const summary = sumLineTotals(computed);
                  return {
                    lines: computed,
                    subtotal: summary.subtotal,
                    vatAmount: summary.vatAmount,
                    total: summary.total,
                    issues: [],
                    lateSale: false,
                  };
                },
              };
            }
            return {
              queryKey: opts?.input !== undefined ? [...path, opts.input] : path,
              queryFn: () => Promise.reject(new Error(`unexpected query ${joined}`)),
            };
          };
        }
        if (prop === 'infiniteOptions') {
          return (opts?: {
            input?: (pageParam: unknown) => unknown;
            initialPageParam?: unknown;
            getNextPageParam?: (lastPage: unknown) => unknown;
          }) => {
            const joined = path.join('.');
            const initialInput = opts?.input ? opts.input(opts.initialPageParam) : undefined;
            return {
              queryKey: initialInput !== undefined ? [...path, initialInput] : path,
              initialPageParam: opts?.initialPageParam,
              getNextPageParam: opts?.getNextPageParam ?? (() => undefined),
              queryFn: () => Promise.reject(new Error(`unexpected infinite query ${joined}`)),
            };
          };
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {},
    queryClient: testState.queryClient,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    ClientError,
    getCurrentOrg: () => 'acme',
    isStepUpRequired: () => false,
    uploadAgreement: async () => 'f',
    takeOrgLeftNotice: () => null,
  };
});

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children }: { children: unknown }) => <a>{children as never}</a>,
  useParams: () => ({ slug: 'acme' }),
}));

// Install a scoped DOM with `oninput` before loading react-dom/client so React 19 enables form control tracking on FakeDomNode.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { SalesInvoicesPage } = await import('../src/routes/sales-invoices.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');
const { formatMoney } = await import('../src/lib/format.ts');
const { parseSalesInvoiceHandoffSearch } = await import('../src/lib/project-acceptance-pdf.ts');

async function waitUntil(predicate: () => boolean, label: string, maxAttempts = 50): Promise<void> {
  for (let i = 0; i < maxAttempts; i += 1) {
    if (predicate()) return;
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    });
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

function seedQueries(): void {
  testState.queryClient.setQueryData(['org', 'get'], { id: 'org-1', name: 'Acme', role: 'owner' });
  testState.queryClient.setQueryData(['bookEntities', 'list'], []);
  testState.queryClient.setQueryData(['einvoice', 'series', 'list'], [
    { id: 'ser-1', legalEntityId: 'le-1', provider: 'sandbox', templateNo: '1', symbol: 'C26TAA', description: 'Mac dinh', isDefault: true },
  ]);
  testState.queryClient.setQueryData(['einvoice', 'status'], { sandbox: true });
  testState.queryClient.setQueryData(['einvoice', 'providers'], []);
  testState.queryClient.setQueryData(['einvoice', 'drafts', 'listPage', { legalEntityId: undefined }], {
    pages: [{ items: [], truncated: false, nextCursor: null }],
    pageParams: [undefined],
  });
  testState.queryClient.setQueryData(['parties', 'customers', {}], { items: [] });
}

describe('SalesInvoicesPage custom KHAC VAT prefill (#6128)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    setActiveLocale('vi');
    testState.queryClient.clear();
    testState.checkCalls = [];
    seedQueries();
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  async function mountPrefill(locale: 'vi' | 'en', vatRate = 'KHAC:7.5%') {
    setActiveLocale(locale);
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const prefill = parseSalesInvoiceHandoffSearch({
      vatRate,
      unitPrice: '1000000',
      description: 'Dich vu tu van',
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <SalesInvoicesPage prefill={prefill} />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    await waitUntil(() => {
      const totalNode = container.querySelector('[data-testid="invoice-total"]');
      return totalNode !== null && totalNode.textContent.trim() !== '';
    }, 'computed invoice totals');

    return container;
  }

  it('preserves KHAC:7.5% in the line VAT select, renders Khac (7.5%), and computes 75,000 VAT in vi', async () => {
    const container = await mountPrefill('vi');
    const select = container.querySelector('select#sales-invoice-v0');
    expect(select).not.toBeNull();
    expect(select?.value).toBe('KHAC:7.5%');
    expect(select?.value).not.toBe('10%');
    expect(select?.value).not.toBe('0%');

    const khacOption = select?.options.find((opt) => opt.value === 'KHAC:7.5%');
    expect(khacOption).toBeDefined();
    expect(khacOption?.textContent).toBe('Khác (7.5%)');

    expect(testState.checkCalls.at(-1)?.lines[0]?.vatRate).toBe('KHAC:7.5%');

    const totalsText = container.querySelector('[data-testid="invoice-totals"]')?.textContent ?? '';
    const totalText = container.querySelector('[data-testid="invoice-total"]')?.textContent ?? '';
    expect(totalsText).toContain(formatMoney('75000', 'vi', 'VND'));
    expect(totalText).toBe(formatMoney('1075000', 'vi', 'VND'));
  });

  it('renders Other (7.5%) and computes 75,000 VAT from normalized khac:7.50% prefill in en', async () => {
    const container = await mountPrefill('en', 'khac:7.50%');
    const select = container.querySelector('select#sales-invoice-v0');
    expect(select).not.toBeNull();
    expect(select?.value).toBe('KHAC:7.5%');

    const khacOption = select?.options.find((opt) => opt.value === 'KHAC:7.5%');
    expect(khacOption).toBeDefined();
    expect(khacOption?.textContent).toBe('Other (7.5%)');

    const totalsText = container.querySelector('[data-testid="invoice-totals"]')?.textContent ?? '';
    const totalText = container.querySelector('[data-testid="invoice-total"]')?.textContent ?? '';
    expect(totalsText).toContain(formatMoney('75000', 'en', 'VND'));
    expect(totalText).toBe(formatMoney('1075000', 'en', 'VND'));
  });
});
