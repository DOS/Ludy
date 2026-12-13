// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM tests for Slice 3 (#6466) of Wave 44 (#2510): series kind badges (Co ma CQT / Khong co ma / May tinh tien),
// Circular 94/2026 notice on K series, Circular 91 Art. 10(1)(c) note and replace-only guard on M series,
// "Ban le nhanh (MTT)" quick-draft preset defaults, >= 44 px touch targets, Ly coworker availability, and 100% AI-off save flow.
import { QueryClientProvider } from '@tanstack/react-query';
import { normalizeVatRate, sumLineTotals, tryComputeLineTotals } from '@ludy/l10n-vn';
import { vietnamToday, type EInvoiceDraftCheck, type EInvoiceDraftForm, type EInvoiceDraftSave, type EInvoiceDraftSummary, type EInvoiceSeries, type EInvoiceSuggestInput, type EInvoiceSuggested } from '@ludy/kernel-contract';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  queryClient: null as unknown as import('@tanstack/react-query').QueryClient,
  series: [] as EInvoiceSeries[],
  drafts: [] as EInvoiceDraftSummary[],
  saveCalls: [] as EInvoiceDraftSave[],
  suggestCalls: [] as EInvoiceSuggestInput[],
  suggestImpl: null as null | ((input: EInvoiceSuggestInput) => Promise<EInvoiceSuggested>),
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
            if (joined === 'einvoice.series.list') {
              return { queryKey: path, queryFn: async () => [...testState.series] };
            }
            if (joined === 'einvoice.drafts.list') {
              return { queryKey: [...path, opts?.input], queryFn: async () => [...testState.drafts] };
            }
            if (joined === 'einvoice.drafts.correctionOptions') {
              return { queryKey: [...path, opts?.input], queryFn: async () => ({ reasonCodes: [{ code: '1', label: 'Sai thong tin' }] }) };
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
            if (joined === 'einvoice.drafts.listPage') {
              return {
                queryKey: [...path, initialInput],
                initialPageParam: opts?.initialPageParam,
                getNextPageParam: opts?.getNextPageParam ?? (() => undefined),
                queryFn: async () => ({ items: [...testState.drafts], truncated: false, nextCursor: null }),
              };
            }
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
    client: {
      einvoice: {
        drafts: {
          save: async (input: EInvoiceDraftSave) => {
            testState.saveCalls.push(input);
            return { id: 'draft-saved-1' };
          },
          suggest: async (input: EInvoiceSuggestInput) => {
            testState.suggestCalls.push(input);
            if (!testState.suggestImpl) throw new Error('suggestImpl not set');
            return testState.suggestImpl(input);
          },
        },
      },
    },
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

// Install scoped DOM with `oninput` and `onchange` before loading react-dom/client so React 19 tracks form input and select events on FakeDomNode.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { SalesInvoicesPage } = await import('../src/routes/sales-invoices.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function setInputValue(node: FakeDomNode, nextValue: string): void {
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function setSelectValue(node: FakeDomNode, nextValue: string): void {
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

function clickButton(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function flushAsync(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 15));
}

async function waitUntil(predicate: () => boolean, label: string, maxAttempts = 50): Promise<void> {
  for (let i = 0; i < maxAttempts; i += 1) {
    if (predicate()) return;
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    });
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

const ALL_SERIES: EInvoiceSeries[] = [
  { id: 'ser-c', legalEntityId: 'le-1', provider: 'sandbox', templateNo: '1', symbol: 'C26TSB', description: 'Co ma', isDefault: true },
  { id: 'ser-k', legalEntityId: 'le-1', provider: 'sandbox', templateNo: '1', symbol: 'K26TSB', description: 'Khong ma', isDefault: false },
  { id: 'ser-m-1', legalEntityId: 'le-1', provider: 'sandbox', templateNo: '1', symbol: 'C26MAB', description: 'MTT phu', isDefault: false },
  { id: 'ser-m-default', legalEntityId: 'le-1', provider: 'sandbox', templateNo: '1', symbol: 'C26MSB', description: 'MTT chinh', isDefault: true },
];

const SAMPLE_DRAFTS: EInvoiceDraftSummary[] = [
  {
    id: '00000000-0000-4000-8000-000000000001',
    state: 'issued',
    date: '2026-12-01',
    buyerName: 'Cong ty A',
    buyerIdentity: null,
    total: '110000',
    issueCount: 0,
    issuedNumber: '0000001',
    issuedAt: '2026-12-01T10:00:00.000Z',
    eodTransmissionState: 'not_applicable',
    eodTransmittedAt: null,
    errorCode: null,
    evidenceStored: true,
    updatedAt: '2026-12-01T10:00:00.000Z',
    buyerKind: 'business',
    buyerHasTaxCode: true,
    seriesSymbol: 'C26TSB',
    seriesKind: 'standard_coded',
    correction: null,
    correctedBy: null,
    replaced: false,
  },
  {
    id: '00000000-0000-4000-8000-000000000002',
    state: 'issued',
    date: '2026-12-02',
    buyerName: 'Cong ty B',
    buyerIdentity: null,
    total: '220000',
    issueCount: 0,
    issuedNumber: '0000002',
    issuedAt: '2026-12-02T10:00:00.000Z',
    eodTransmissionState: 'not_applicable',
    eodTransmittedAt: null,
    errorCode: null,
    evidenceStored: true,
    updatedAt: '2026-12-02T10:00:00.000Z',
    buyerKind: 'business',
    buyerHasTaxCode: true,
    seriesSymbol: 'K26TSB',
    seriesKind: 'non_coded',
    correction: null,
    correctedBy: null,
    replaced: false,
  },
  {
    id: '00000000-0000-4000-8000-000000000003',
    state: 'issued',
    date: '2026-12-03',
    buyerName: null,
    buyerIdentity: null,
    total: '60000',
    issueCount: 0,
    issuedNumber: '0000003',
    issuedAt: '2026-12-03T10:00:00.000Z',
    eodTransmissionState: 'pending_eod',
    eodTransmittedAt: null,
    errorCode: null,
    evidenceStored: true,
    updatedAt: '2026-12-03T10:00:00.000Z',
    buyerKind: 'consumer',
    buyerHasTaxCode: false,
    seriesSymbol: 'C26MSB',
    seriesKind: 'cash_register',
    correction: null,
    correctedBy: null,
    replaced: false,
  },
];

function seedQueries(series = ALL_SERIES, drafts = SAMPLE_DRAFTS): void {
  testState.series = series;
  testState.drafts = drafts;
  testState.queryClient.setQueryData(['org', 'get'], { id: 'org-1', name: 'Acme', role: 'owner' });
  testState.queryClient.setQueryData(['bookEntities', 'list'], []);
  testState.queryClient.setQueryData(['einvoice', 'series', 'list'], series);
  testState.queryClient.setQueryData(['einvoice', 'status'], { sandbox: true });
  testState.queryClient.setQueryData(['einvoice', 'providers'], []);
  testState.queryClient.setQueryData(['einvoice', 'drafts', 'listPage', { legalEntityId: undefined }], {
    pages: [{ items: drafts, truncated: false, nextCursor: null }],
    pageParams: [undefined],
  });
  testState.queryClient.setQueryData(['einvoice', 'drafts', 'correctionOptions', {}], { reasonCodes: [{ code: '1', label: 'Sai thong tin' }] });
  testState.queryClient.setQueryData(['parties', 'customers', {}], { items: [] });
}

describe('SalesInvoicesPage Wave 44 Slice 3 (MTT + non-coded UI)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    setActiveLocale('vi');
    testState.queryClient.clear();
    testState.saveCalls = [];
    testState.suggestCalls = [];
    testState.suggestImpl = null;
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  async function mountPage(locale: 'vi' | 'en' = 'vi'): Promise<FakeDomNode> {
    setActiveLocale(locale);
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <SalesInvoicesPage />
          </I18nProvider>
        </QueryClientProvider>,
      );
      await flushAsync();
    });
    return container;
  }

  it('renders series kind badges in the drafts list and hides adjustment on issued cash-register invoices', async () => {
    seedQueries(ALL_SERIES, SAMPLE_DRAFTS);
    const container = await mountPage('vi');

    const rows = container.querySelectorAll('[data-testid="invoice-draft"]');
    expect(rows).toHaveLength(3);

    const row0Badge = rows[0]!.querySelector('[data-testid="einvoice-series-kind-badge"]');
    const row1Badge = rows[1]!.querySelector('[data-testid="einvoice-series-kind-badge"]');
    const row2Badge = rows[2]!.querySelector('[data-testid="einvoice-series-kind-badge"]');
    expect(row0Badge?.textContent).toBe('Có mã CQT');
    expect(row1Badge?.textContent).toBe('Không có mã');
    expect(row2Badge?.textContent).toBe('Máy tính tiền');

    // Standard and non-coded invoices offer both Adjust and Replace; cash-register offers Replace only.
    expect(rows[0]!.querySelector('[data-testid="invoice-correct-adjustment"]')).not.toBeNull();
    expect(rows[0]!.querySelector('[data-testid="invoice-correct-replacement"]')).not.toBeNull();
    expect(rows[2]!.querySelector('[data-testid="invoice-correct-adjustment"]')).toBeNull();
    expect(rows[2]!.querySelector('[data-testid="invoice-correct-replacement"]')).not.toBeNull();
    expect(rows[2]!.querySelector('[data-testid="invoice-correction-cash-register-note"]')?.textContent).toContain('Thông tư 91');
  });

  it('opens Ban le nhanh (MTT) with consumer buyer, today, default M series, >= 44px controls, Ly coworker, and 100% AI-off save', async () => {
    seedQueries(ALL_SERIES, []);
    const container = await mountPage('vi');

    const quickBtn = container.querySelector('[data-testid="invoice-quick-retail"]');
    const newBtn = container.querySelector('[data-testid="invoice-new"]');
    expect(quickBtn).not.toBeNull();
    expect(newBtn).not.toBeNull();
    expect(quickBtn?.textContent).toBe('Bán lẻ nhanh (MTT)');
    expect(quickBtn?.className).toContain('min-h-11');
    expect(quickBtn?.className).toContain('min-w-11');

    await act(async () => {
      clickButton(quickBtn!);
      await flushAsync();
    });

    await waitUntil(() => container.querySelector('[data-testid="invoice-form"]') !== null, 'quick retail form open');

    const kindSelect = container.querySelector('#sales-invoice-kind');
    const dateInput = container.querySelector('#sales-invoice-date');
    const seriesSelect = container.querySelector('#sales-invoice-series');
    expect(kindSelect?.value).toBe('consumer');
    expect(dateInput?.value).toBe(vietnamToday().split('-').reverse().join('/'));
    expect(seriesSelect?.value).toBe('ser-m-default');

    // Badge and Circular 91 Art. 10(1)(c) notice are visible for the selected M series, plus quick-retail banner naming Ly.
    const formBadge = container.querySelector('[data-testid="invoice-form-series-badge"]');
    expect(formBadge?.textContent).toBe('Máy tính tiền');
    expect(container.querySelector('[data-testid="invoice-quick-retail-banner"]')?.textContent).toContain('Ly');
    expect(container.querySelector('[data-testid="invoice-cash-register-notice"]')?.textContent).toContain('Thông tư 91');
    expect(container.querySelector('[data-testid="invoice-non-coded-notice"]')).toBeNull();

    // Quick-retail and mobile controls carry >= 44 px (min-h-11) targets.
    const saveBtn = container.querySelector('[data-testid="invoice-save"]');
    const addLineBtn = container.querySelector('[data-testid="invoice-add-line"]');
    const aiAskBtn = container.querySelector('[data-testid="invoice-ai-ask"]');
    const removeLineBtn = container.querySelector('[aria-label="Xóa dòng 1"]');
    expect(saveBtn?.className).toContain('min-h-11');
    expect(addLineBtn?.className).toContain('min-h-11');
    expect(aiAskBtn?.className).toContain('min-h-11');
    expect(removeLineBtn?.className).toContain('min-h-11');
    expect(removeLineBtn?.className).toContain('min-w-11');
    expect(seriesSelect?.className).toContain('max-md:min-h-11');
    expect(kindSelect?.className).toContain('max-md:min-h-11');

    // CoworkerBox (Ly) is available in quick-retail mode and preserves consumer buyer.
    testState.suggestImpl = async () => ({
      ai: 'used',
      lines: [{ description: 'Ca phe sua da', unit: 'ly', quantity: '2', unitPrice: '35000', vatRate: '8%', vatFrom: 'text' }],
      buyer: { kind: 'business', partyId: 'p1', taxCode: '0100109100', name: 'Should not override consumer', address: null, email: null, identity: null },
    });
    await act(async () => {
      setInputValue(container.querySelector('[data-testid="invoice-ai-text"]')!, '2 ca phe sua da 35k thue 8%');
    });
    await act(async () => {
      clickButton(aiAskBtn!);
      await flushAsync();
    });
    await waitUntil(() => container.querySelector('[data-testid="invoice-ai-state"]')?.getAttribute('data-state') === 'filled', 'Ly proposal applied');
    expect(container.querySelector('#sales-invoice-kind')?.value).toBe('consumer');
    expect(container.querySelector('#sales-invoice-d0')?.value).toBe('Ca phe sua da');

    // Save works with or without AI (also check manual edit + save).
    await act(async () => {
      setInputValue(container.querySelector('#sales-invoice-d0')!, 'Banh mi thit');
      setInputValue(container.querySelector('#sales-invoice-p0')!, '25000');
      await flushAsync();
    });
    // Save waits for the live check, which asks the server after the 300 ms debounce (#8172): allow for it.
    await waitUntil(() => saveBtn?.disabled === false, 'save enabled after check', 400);
    await act(async () => {
      clickButton(saveBtn!);
      await flushAsync();
    });
    await waitUntil(() => testState.saveCalls.length === 1, 'save called');

    expect(testState.saveCalls).toHaveLength(1);
    expect(testState.saveCalls[0]).toMatchObject({
      date: vietnamToday(),
      seriesId: 'ser-m-default',
      buyer: { kind: 'consumer', partyId: null, taxCode: null, name: null },
      lines: [{ description: 'Banh mi thit', quantity: '2', unitPrice: '25000', vatRate: '8%' }],
    });
  });

  it('saves a Ban le nhanh (MTT) draft cleanly with AI completely off (zero suggest calls)', async () => {
    seedQueries(ALL_SERIES, []);
    const container = await mountPage('vi');

    await act(async () => {
      clickButton(container.querySelector('[data-testid="invoice-quick-retail"]')!);
      await flushAsync();
    });
    await waitUntil(() => container.querySelector('[data-testid="invoice-form"]') !== null, 'quick retail form open');

    await act(async () => {
      setInputValue(container.querySelector('#sales-invoice-d0')!, 'Tra dao cam sa');
      setInputValue(container.querySelector('#sales-invoice-p0')!, '45000');
      await flushAsync();
    });

    const saveBtn = container.querySelector('[data-testid="invoice-save"]');
    await waitUntil(() => saveBtn?.disabled === false, 'save enabled with manual entry', 400);
    await act(async () => {
      clickButton(saveBtn!);
      await flushAsync();
    });
    await waitUntil(() => testState.saveCalls.length === 1, 'ai-off save called');

    expect(testState.suggestCalls).toHaveLength(0);
    expect(testState.saveCalls).toHaveLength(1);
    expect(testState.saveCalls[0]?.buyer.kind).toBe('consumer');
    expect(testState.saveCalls[0]?.seriesId).toBe('ser-m-default');
  });

  it('shows Circular 94/2026 reminder when switching to a non_coded (K) series and clears it on standard_coded (C)', async () => {
    seedQueries(ALL_SERIES, []);
    const container = await mountPage('vi');

    await act(async () => {
      clickButton(container.querySelector('[data-testid="invoice-new"]')!);
      await flushAsync();
    });
    await waitUntil(() => container.querySelector('[data-testid="invoice-form"]') !== null, 'draft form open');

    const seriesSelect = container.querySelector('#sales-invoice-series')!;
    expect(seriesSelect.value).toBe('ser-c');
    expect(container.querySelector('[data-testid="invoice-form-series-badge"]')?.textContent).toBe('Có mã CQT');
    expect(container.querySelector('[data-testid="invoice-non-coded-notice"]')).toBeNull();

    await act(async () => {
      setSelectValue(seriesSelect, 'ser-k');
      await flushAsync();
    });
    expect(container.querySelector('[data-testid="invoice-form-series-badge"]')?.textContent).toBe('Không có mã');
    expect(container.querySelector('[data-testid="invoice-non-coded-notice"]')?.textContent).toContain('Thông tư 94/2026/TT-BTC');
    expect(container.querySelector('[data-testid="invoice-cash-register-notice"]')).toBeNull();

    await act(async () => {
      setSelectValue(seriesSelect, 'ser-c');
      await flushAsync();
    });
    expect(container.querySelector('[data-testid="invoice-form-series-badge"]')?.textContent).toBe('Có mã CQT');
    expect(container.querySelector('[data-testid="invoice-non-coded-notice"]')).toBeNull();
  });

  it('falls back gracefully in Ban le nhanh (MTT) when no cash-register series is configured', async () => {
    const noCashSeries: EInvoiceSeries[] = [
      { id: 'ser-c', legalEntityId: 'le-1', provider: 'sandbox', templateNo: '1', symbol: 'C26TSB', description: 'Co ma', isDefault: true },
      { id: 'ser-k', legalEntityId: 'le-1', provider: 'sandbox', templateNo: '1', symbol: 'K26TSB', description: 'Khong ma', isDefault: false },
    ];
    seedQueries(noCashSeries, []);
    const container = await mountPage('vi');

    await act(async () => {
      clickButton(container.querySelector('[data-testid="invoice-quick-retail"]')!);
      await flushAsync();
    });
    await waitUntil(() => container.querySelector('[data-testid="invoice-form"]') !== null, 'quick retail fallback form open');

    expect(container.querySelector('#sales-invoice-kind')?.value).toBe('consumer');
    expect(container.querySelector('#sales-invoice-series')?.value).toBe('ser-c');
    expect(container.querySelector('[data-testid="invoice-quick-retail-no-cash-series"]')).not.toBeNull();
  });

  it('renders EOD transmission badges and overdue/failed reminders for cash-register invoices', async () => {
    const todayVn = vietnamToday();
    const sameDayIssued: EInvoiceDraftSummary = {
      ...SAMPLE_DRAFTS[2]!,
      id: '00000000-0000-4000-8000-000000000011',
      date: todayVn,
      issuedAt: new Date().toISOString(),
      eodTransmissionState: 'pending_eod',
      eodTransmittedAt: null,
    };
    const overduePending: EInvoiceDraftSummary = {
      ...SAMPLE_DRAFTS[2]!,
      id: '00000000-0000-4000-8000-000000000012',
      date: '2026-11-01',
      issuedAt: '2026-11-01T10:00:00.000Z',
      eodTransmissionState: 'pending_eod',
      eodTransmittedAt: null,
    };
    const transmitted: EInvoiceDraftSummary = {
      ...SAMPLE_DRAFTS[2]!,
      id: '00000000-0000-4000-8000-000000000013',
      date: '2026-11-01',
      issuedAt: '2026-11-01T10:00:00.000Z',
      eodTransmissionState: 'transmitted',
      eodTransmittedAt: '2026-11-01T16:30:00.000Z',
    };
    const failed: EInvoiceDraftSummary = {
      ...SAMPLE_DRAFTS[2]!,
      id: '00000000-0000-4000-8000-000000000014',
      date: todayVn,
      issuedAt: new Date().toISOString(),
      eodTransmissionState: 'failed',
      eodTransmittedAt: null,
    };
    const standardCoded = SAMPLE_DRAFTS[0]!;

    seedQueries(ALL_SERIES, [standardCoded, sameDayIssued, overduePending, transmitted, failed]);
    const container = await mountPage('vi');

    const rows = container.querySelectorAll('[data-testid="invoice-draft"]');
    expect(rows).toHaveLength(5);

    // Row 0: standard_coded has no EOD badge or alert.
    expect(rows[0]!.querySelector('[data-testid="invoice-eod-badge"]')).toBeNull();
    expect(rows[0]!.querySelector('[data-testid="invoice-eod-alert"]')).toBeNull();

    // Row 1: pending_eod issued today (Vietnam time) -> badge without overdue alert.
    const row1Badge = rows[1]!.querySelector('[data-testid="invoice-eod-badge"]');
    expect(row1Badge?.textContent).toBe('Chờ truyền CQT cuối ngày');
    expect(row1Badge?.getAttribute('data-eod-state')).toBe('pending_eod');
    expect(row1Badge?.getAttribute('data-eod-overdue')).toBe('false');
    expect(rows[1]!.querySelector('[data-testid="invoice-eod-alert"]')).toBeNull();

    // Row 2: pending_eod issued on an earlier Vietnam day -> badge + overdue alert.
    const row2Badge = rows[2]!.querySelector('[data-testid="invoice-eod-badge"]');
    expect(row2Badge?.textContent).toBe('Chờ truyền CQT cuối ngày');
    expect(row2Badge?.getAttribute('data-eod-overdue')).toBe('true');
    expect(rows[2]!.querySelector('[data-testid="invoice-eod-alert"]')?.textContent).toContain('giờ Việt Nam');

    // Row 3: transmitted -> success badge, no alert.
    const row3Badge = rows[3]!.querySelector('[data-testid="invoice-eod-badge"]');
    expect(row3Badge?.textContent).toBe('Đã truyền CQT');
    expect(row3Badge?.getAttribute('data-eod-state')).toBe('transmitted');
    expect(rows[3]!.querySelector('[data-testid="invoice-eod-alert"]')).toBeNull();

    // Row 4: failed -> failed badge + failed alert.
    const row4Badge = rows[4]!.querySelector('[data-testid="invoice-eod-badge"]');
    expect(row4Badge?.textContent).toBe('Truyền CQT lỗi');
    expect(row4Badge?.getAttribute('data-eod-state')).toBe('failed');
    expect(rows[4]!.querySelector('[data-testid="invoice-eod-alert"]')?.textContent).toContain('lỗi');
  });
});
