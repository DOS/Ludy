// SPDX-License-Identifier: AGPL-3.0-only
// SSR and mounted DOM tests for dedicated Companies CSV/XLSX import route (/$slug/companies/import, #10659):
// - Company-specific copy, drag-and-drop dropzone, visible file input label, CSV + XLSX templates, back link to /companies
// - Hides employer 'company' mapping option and stages rows without Loại + blank MST as kind = 'organization'
// - Preserves automatic VN MST tax lookup in preview while hiding employer company column
// - EN/VI i18n parity, zero em/en dashes, zero coworker chat buttons
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ImportPreview, ImportRowInput, ImportTaxLookupResult } from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const state = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  partyTaxLookup: true,
  stageCalls: [] as Array<{ filename: string; rows: ImportRowInput[] }>,
  taxLookupCalls: [] as string[],
  stageResponse: null as ImportPreview | null,
  taxLookupResponse: null as ImportTaxLookupResult | null,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['kernel', 'crm'], partyTaxLookup: state.partyTaxLookup }),
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: 'acme' }),
    useRouter: () => ({ history: { back: () => undefined } }),
    Link: ({
      children,
      to,
      params,
      ...rest
    }: {
      children?: ReactNode;
      to: string;
      params?: { slug?: string };
      [k: string]: unknown;
    }) => {
      const href = to.replace('$slug', params?.slug ?? 'acme');
      return createElement('a', { href, ...rest }, children);
    },
  };
});

vi.mock('@ludy/ui/components/tabs', async () => {
  const { createContext, createElement: h, useContext } = await import('react');
  const TabsCtx = createContext<{ value: string; onValueChange?: ((v: string) => void) | undefined }>({ value: 'all' });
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
  state.qc = new QC({ defaultOptions: { queries: { retryOnMount: false, retry: false }, mutations: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        const route = path.join('.');
        if (prop === 'queryOptions') {
          return (args?: { input?: unknown }) => ({
            queryKey: [...path, args?.input ?? {}],
            queryFn: () => Promise.reject(new Error('not fetched')),
          });
        }
        if (prop === 'mutationOptions') {
          return (opts?: Record<string, unknown>) => ({
            mutationFn: async (input: unknown) => {
              if (route === 'crm.contactImport.stage') {
                state.stageCalls.push(input as { filename: string; rows: ImportRowInput[] });
                return state.stageResponse!;
              }
              return {};
            },
            ...opts,
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {
      crm: {
        contactImport: {
          taxLookup: async ({ batchId }: { batchId: string }) => {
            state.taxLookupCalls.push(batchId);
            return state.taxLookupResponse!;
          },
          preview: async () => state.stageResponse!,
          fillTaxSuggestions: async () => ({ batch: state.stageResponse!.batch }),
        },
      },
    },
    queryClient: state.qc,
    errorMessage: (e: unknown) => String(e),
    takeOrgLeftNotice: () => null,
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { CompanyImportPage, ContactImportPage, ContactImportPreview } = await import('../src/routes/contact-import.tsx');

const BATCH_ID = '20000000-0000-4000-8000-000000000001';

const sampleCompanyPreview: ImportPreview = {
  batch: {
    id: BATCH_ID,
    filename: 'cong-ty.csv',
    status: 'staged',
    onDuplicate: 'skip',
    totalRows: 2,
    newRows: 2,
    duplicateRows: 0,
    conflictRows: 0,
    invalidRows: 0,
    createdRows: 0,
    updatedRows: 0,
    newCompanies: 0,
    createdCompanies: 0,
    linkedRows: 0,
    createdAt: '2026-12-20T00:00:00.000Z',
    decidedAt: null,
  },
  rows: [
    {
      rowNo: 1,
      kind: 'organization',
      name: 'Công ty Không MST',
      taxCode: null,
      email: 'khongmst@minhkhang.example',
      phone: null,
      address: null,
      outcome: 'new',
      reason: null,
      match: null,
      company: null,
    },
    {
      rowNo: 2,
      kind: 'organization',
      name: 'Công ty Có MST',
      taxCode: '0312345678',
      email: null,
      phone: null,
      address: null,
      outcome: 'new',
      reason: null,
      match: null,
      company: null,
    },
  ],
  more: false,
};

const sampleTaxLookup: ImportTaxLookupResult = {
  expired: false,
  lookedUpRows: 1,
  providerCalls: 1,
  stopReason: null,
  items: [
    {
      rowNo: 2,
      taxCode: '0312345678',
      status: 'suggested',
      suggestedName: 'Công ty TNHH Minh Khang',
      suggestedAddress: '12 Nguyễn Huệ, Quận 1, TP.HCM',
      statusText: 'Đang hoạt động',
      cached: false,
      household: false,
    },
  ],
};

function wrap(node: ReactNode, locale: 'vi' | 'en' = 'vi') {
  setActiveLocale(locale);
  return (
    <I18nProvider>
      <QueryClientProvider client={state.qc}>
        <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
          {node}
        </IntlProvider>
      </QueryClientProvider>
    </I18nProvider>
  );
}

function collectStrings(node: unknown): string[] {
  if (typeof node === 'string') return [node];
  if (node && typeof node === 'object') {
    return Object.values(node as Record<string, unknown>).flatMap(collectStrings);
  }
  return [];
}

async function flush(ticks = 6) {
  await act(async () => {
    for (let i = 0; i < ticks; i += 1) await Promise.resolve();
    await new Promise<void>((r) => setTimeout(r, 10));
  });
}

describe('CompanyImportPage (/$slug/companies/import, #10659)', () => {
  const domHarness = createScopedDomHarness();
  let activeRoot: ReturnType<typeof createRoot> | null = null;

  beforeEach(() => {
    setActiveLocale('vi');
    state.qc.clear();
    state.partyTaxLookup = true;
    state.stageCalls = [];
    state.taxLookupCalls = [];
    state.stageResponse = sampleCompanyPreview;
    state.taxLookupResponse = sampleTaxLookup;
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

  it('keeps vi and en i18n keys in parity for contactImport.companies and contacts import CTAs with zero em/en dashes', () => {
    expect(Object.keys(viMessages.contactImport.companies).sort()).toEqual(
      Object.keys(en.contactImport.companies).sort(),
    );
    expect(viMessages.contactImport.choose.dropPrompt).toBeTruthy();
    expect(en.contactImport.choose.dropPrompt).toBeTruthy();
    expect(viMessages.contacts.addFirstCompany).toBeTruthy();
    expect(en.contacts.addFirstCompany).toBeTruthy();
    expect(viMessages.contacts.addFirstContact).toBeTruthy();
    expect(en.contacts.addFirstContact).toBeTruthy();
    expect(viMessages.contacts.importCompaniesFile).toBeTruthy();
    expect(en.contacts.importCompaniesFile).toBeTruthy();
    expect(viMessages.contacts.importContactsFile).toBeTruthy();
    expect(en.contacts.importContactsFile).toBeTruthy();

    const allStrings = [
      ...collectStrings(viMessages.contactImport.companies),
      ...collectStrings(en.contactImport.companies),
      viMessages.contactImport.choose.dropPrompt,
      en.contactImport.choose.dropPrompt,
      viMessages.contacts.companiesEmptyHint,
      en.contacts.companiesEmptyHint,
      viMessages.contacts.addFirstCompany,
      en.contacts.addFirstCompany,
      viMessages.contacts.addFirstContact,
      en.contacts.addFirstContact,
      viMessages.contacts.importCompaniesFile,
      en.contacts.importCompaniesFile,
      viMessages.contacts.importContactsFile,
      en.contacts.importContactsFile,
    ];
    for (const s of allStrings) {
      expect(s).not.toContain('—');
      expect(s).not.toContain('–');
    }
  });

  it('renders dedicated company import header, dropzone, CSV + XLSX templates, back link to /companies, and zero Hỏi Dy', () => {
    const html = renderToStaticMarkup(wrap(<CompanyImportPage />));
    expect(html).toContain('data-testid="company-import-page"');
    expect(html).toContain('Nhập công ty từ tệp');
    expect(html).toContain('data-testid="contact-import-dropzone"');
    expect(html).toContain('Tệp Excel hoặc CSV');
    expect(html).toContain('data-testid="company-import-sample-csv"');
    expect(html).toContain('Tải tệp CSV mẫu');
    expect(html).toContain('data-testid="company-import-sample-xlsx"');
    expect(html).toContain('Tải tệp Excel mẫu');
    expect(html).toContain('href="/acme/companies"');
    expect(html).toContain('max-md:min-h-11');
    expect(html).not.toContain('Hỏi Dy');

    const enHtml = renderToStaticMarkup(wrap(<CompanyImportPage />, 'en'));
    expect(enHtml).toContain('Import companies from a file');
    expect(enHtml).toContain('Download sample CSV');
    expect(enHtml).toContain('Download sample Excel');

    const peopleHtml = renderToStaticMarkup(wrap(<ContactImportPage />));
    expect(peopleHtml).toContain('data-testid="contact-import-page"');
    expect(peopleHtml).toContain('href="/acme/contacts"');
    expect(peopleHtml).not.toContain('data-testid="company-import-sample-csv"');
  });

  it('renders company preview without employer company column while preserving MST tax-code suggestions', () => {
    const html = renderToStaticMarkup(
      wrap(
        <ContactImportPreview
          mode="companies"
          staged={sampleCompanyPreview}
          rows={sampleCompanyPreview.rows}
          outcome="all"
          onOutcomeChange={() => undefined}
          hasMore={false}
          loadingMore={false}
          onLoadMore={() => undefined}
          onDuplicate="skip"
          onDuplicateChange={() => undefined}
          createCompanies={false}
          onCreateCompaniesChange={() => undefined}
          newCompanyNames={[]}
          onCommit={() => undefined}
          commitPending={false}
          onCancel={() => undefined}
          cancelPending={false}
          actionError={null}
          deploymentTaxLookup
          taxLookupState={{
            isPending: false,
            data: sampleTaxLookup,
            error: null,
            onRetry: () => undefined,
          }}
          acceptedRowNos={new Set()}
          fillPendingRowNo={null}
          fillError={null}
          onAcceptRow={() => undefined}
          onAcceptAll={() => undefined}
        />,
      ),
    );
    expect(html).toContain('Nhập 2 công ty mới');
    expect(html).toContain('Gợi ý từ mã số thuế');
    expect(html).toContain('12 Nguyễn Huệ, Quận 1, TP.HCM');
    expect(html).not.toContain('data-testid="import-company"');
  });

  it('drops a company CSV without Loại and with blank MST, hides employer company field, stages kind = organization, and triggers MST lookup', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    activeRoot = createRoot(container as unknown as Element);

    await act(async () => {
      activeRoot!.render(wrap(<CompanyImportPage />));
    });
    await flush();

    const csvText = [
      'Tên công ty,Mã số thuế,Email',
      'Công ty Không MST,,khongmst@minhkhang.example',
      'Công ty Có MST,0312345678,',
    ].join('\n');
    const bytes = new TextEncoder().encode(csvText);
    const fakeFile = {
      name: 'cong-ty.csv',
      size: bytes.byteLength,
      arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    };

    const dropzone = container.querySelector('[data-testid="contact-import-dropzone"]')!;
    await act(async () => {
      dropzone.dispatchEvent({
        type: 'drop',
        bubbles: true,
        cancelable: true,
        dataTransfer: { files: [fakeFile] },
      } as unknown as Record<string, unknown>);
    });
    await flush();

    // Map step: employer 'company' option must be hidden in companies mode.
    const optionValues = [...container.querySelectorAll('option')].map((o) => o.getAttribute('value'));
    expect(optionValues).toContain('name');
    expect(optionValues).toContain('taxCode');
    expect(optionValues).not.toContain('company');

    // Click "Xem trước" to stage rows.
    const nextBtn = [...container.querySelectorAll('button')].find((b) => b.textContent.includes('Xem trước'))!;
    expect(nextBtn).toBeDefined();
    await act(async () => {
      nextBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flush();

    // Every company row without Loại and with blank MST must be staged with kind: 'organization'.
    expect(state.stageCalls).toHaveLength(1);
    expect(state.stageCalls[0]!.filename).toBe('cong-ty.csv');
    expect(state.stageCalls[0]!.rows).toEqual([
      {
        kind: 'organization',
        name: 'Công ty Không MST',
        taxCode: null,
        email: 'khongmst@minhkhang.example',
        phone: null,
        address: null,
        company: null,
      },
      {
        kind: 'organization',
        name: 'Công ty Có MST',
        taxCode: '0312345678',
        email: null,
        phone: null,
        address: null,
        company: null,
      },
    ]);
    // Automatic VN MST tax lookup runs for the staged batch.
    expect(state.taxLookupCalls).toEqual([BATCH_ID]);
  });
});
