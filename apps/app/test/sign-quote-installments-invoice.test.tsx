// SPDX-License-Identifier: AGPL-3.0-only
// SSR and unit tests for Wave 7 / Package X / Slice 41 (#7964):
// - QuoteSignHandoff optional installment preset picker (None, 50_50, 30_40_30, 30_70) and URL search handoff
// - InstallmentScheduleCard auto-prefill of totalInput and initialPreset highlight
// - 1-click "Tao hoa don nhap" button gated on installedModules().includes('finance')
// - Strict zEInvoiceDraftSave payload shape (decimal strings, no computed totals, draft-only, never auto-posted)
// - VI/EN i18n parity without em dashes
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi as vitest } from 'vitest';
import { zEInvoiceDraftSave } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  buildInstallmentEInvoiceDraftSaveInput,
  buildInstallmentHandoffSearch,
  formatInstallmentEInvoiceDecimal,
  normalizePositiveWholeVnd,
  parseInstallmentHandoffSearch,
} from '../src/lib/sign-installment-invoice.ts';
import type { SignEnvelopeInstallmentRecordContract } from '../src/lib/sign-api.ts';

const testState = vitest.hoisted(() => ({
  qc: null as unknown as QueryClient,
  modules: ['sign', 'crm', 'finance'] as string[],
  createdEnvelopeId: '01900000-0000-7000-8000-000000000941',
  uploadedFileId: '01900000-0000-7000-8000-000000000942',
  savedDraftPayloads: [] as unknown[],
}));

vitest.mock('@ludy/ui/components/dialog', () => ({
  Dialog: ({ children, open }: { children?: unknown; open?: boolean }) => (open ? <>{children as never}</> : null),
  DialogContent: ({ children }: { children?: unknown }) => <div>{children as never}</div>,
  DialogHeader: ({ children }: { children?: unknown }) => <div>{children as never}</div>,
  DialogTitle: ({ children }: { children?: unknown }) => <h2>{children as never}</h2>,
  DialogDescription: ({ children }: { children?: unknown }) => <p>{children as never}</p>,
  DialogFooter: ({ children }: { children?: unknown }) => <div>{children as never}</div>,
}));

vitest.mock('../src/lib/api-base.ts', () => ({
  apiBaseUrl: () => '',
  apiUrl: (path: string) => path,
}));

vitest.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: testState.modules }),
}));

vitest.mock('../src/lib/org-modules.ts', async () => {
  const actual = await vitest.importActual<typeof import('../src/lib/org-modules.ts')>('../src/lib/org-modules.ts');
  return {
    ...actual,
    installedModules: () => testState.modules,
  };
});

vitest.mock('@tanstack/react-router', () => ({
  useParams: () => ({ slug: 'acme' }),
  useNavigate: () => vitest.fn(),
  Link: ({
    children,
    to,
    params,
    ...rest
  }: {
    children?: unknown;
    to: string;
    params?: Record<string, string>;
    [k: string]: unknown;
  }) => {
    const href = to.replace(/\$(\w+)/g, (_m, k: string) => params?.[k] ?? '');
    return (
      <a href={href} {...rest}>
        {children as never}
      </a>
    );
  },
}));

vitest.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.qc = new QC({ defaultOptions: { queries: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (args?: { input?: unknown }) => ({
            queryKey: args?.input === undefined ? path : [...path, args.input],
            queryFn: () => Promise.reject(new Error(`unexpected query ${path.join('.')}`)),
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  const makeRpcClient = () => ({
    sign: {
      envelope: {
        create: async () => ({
          envelopeId: testState.createdEnvelopeId,
          status: 'draft',
          inspectStatus: 'pending',
          version: 1,
        }),
      },
      signer: {
        add: async () => ({
          envelopeId: testState.createdEnvelopeId,
          signerId: '01900000-0000-7000-8000-000000000943',
          routingOrder: 1,
          status: 'waiting',
          version: 2,
        }),
      },
    },
    crm: {
      quotes: {
        get: async () => ({
          id: '01900000-0000-7000-8000-000000000944',
          partyId: '01900000-0000-7000-8000-000000000945',
          partyName: 'Cong ty TNHH Minh Anh',
          currency: 'VND',
          total: '25000000',
          buyer: {
            name: 'Cong ty TNHH Minh Anh',
            taxCode: '0312345678',
            address: '123 Le Loi, Quan 1, TP HCM',
            email: 'ketoan@minhanh.example',
          },
        }),
      },
    },
    einvoice: {
      drafts: {
        save: async (payload: unknown) => {
          testState.savedDraftPayloads.push(payload);
          return { id: '01900000-0000-7000-8000-000000000999' };
        },
      },
    },
  });
  return {
    orpc: node([]),
    queryClient: testState.qc,
    client: makeRpcClient(),
    clientForOrg: () => makeRpcClient(),
    getCurrentOrg: () => 'acme',
    errorMessage: (e: unknown) => String(e),
    apiFetch: async () => ({
      blob: async () => new Blob([new Uint8Array([0x25, 0x50, 0x44, 0x46])], { type: 'application/pdf' }),
    }),
  };
});

vitest.mock('../src/lib/sign-api.ts', () => ({
  uploadSignPdf: async () => ({ fileId: testState.uploadedFileId }),
  signApi: {
    listInstallments: async () => ({
      envelopeId: '01900000-0000-7000-8000-000000000941',
      items: [],
      totalAmount: '0',
      paidAmount: '0',
      pendingAmount: '0',
      waivedAmount: '0',
      bank: null,
    }),
    replaceInstallments: vitest.fn(),
    markInstallmentPaid: vitest.fn(),
    waiveInstallment: vitest.fn(),
    setInstallmentAutoRemind: vitest.fn(),
    extractInstallments: vitest.fn(),
  },
}));

const { QuoteSignHandoff, performQuoteSignHandoff } = await import('../src/components/quote-sign-handoff.tsx');
const { InstallmentScheduleCard, installmentsQueryKey } = await import(
  '../src/components/sign/installment-schedule-card.tsx'
);

const ORG_ID = '01900000-0000-7000-8000-000000000900';
const ENVELOPE_ID = '01900000-0000-7000-8000-000000000941';
const QUOTE_ID = '01900000-0000-7000-8000-000000000944';
const SERIES_ID = '01900000-0000-7000-8000-000000000951';
const ENTITY_ID = '01900000-0000-7000-8000-000000000952';
const PARTY_ID = '01900000-0000-7000-8000-000000000945';

const SAMPLE_INSTALLMENTS: SignEnvelopeInstallmentRecordContract[] = [
  {
    id: '01900000-0000-7000-8000-000000000961',
    orgId: ORG_ID,
    envelopeId: ENVELOPE_ID,
    seq: 1,
    label: 'Dot 1 - Dat coc 30%',
    amount: '7500000',
    currency: 'VND',
    percent: '30',
    dueDate: '2026-12-20',
    dueTrigger: 'Khi ky hop dong',
    paymentCode: 'CK-AB12CD34',
    status: 'pending',
    paidAt: null,
    paidBy: null,
    paidNote: null,
    autoRemindEnabled: false,
    preDueRemindedAt: null,
    overdueRemindedAt: null,
    lastRemindedAt: null,
    reminderCount: 0,
    emvcoPayload: null,
    createdBy: null,
    updatedBy: null,
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-10T00:00:00.000Z',
  },
  {
    id: '01900000-0000-7000-8000-000000000962',
    orgId: ORG_ID,
    envelopeId: ENVELOPE_ID,
    seq: 2,
    label: 'Dot 2 - Mien thanh toan',
    amount: '2500000',
    currency: 'VND',
    percent: '10',
    dueDate: null,
    dueTrigger: null,
    paymentCode: 'CK-EF56GH78',
    status: 'waived',
    paidAt: null,
    paidBy: null,
    paidNote: null,
    autoRemindEnabled: false,
    preDueRemindedAt: null,
    overdueRemindedAt: null,
    lastRemindedAt: null,
    reminderCount: 0,
    emvcoPayload: null,
    createdBy: null,
    updatedBy: null,
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-10T00:00:00.000Z',
  },
];

function renderWithIntl(node: React.ReactElement, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={testState.qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  testState.modules = ['sign', 'crm', 'finance'];
  testState.savedDraftPayloads.length = 0;
  testState.qc.clear();
});

afterEach(() => {
  testState.qc.clear();
  vitest.restoreAllMocks();
});

describe('Slice 41 quote-to-installments handoff & 1-click draft invoice (#7964)', () => {
  it('renders optional installment preset picker in QuoteSignHandoff and passes search params when selected', async () => {
    const quote = {
      id: QUOTE_ID,
      number: 'BG-2026-0041',
      revision: 1,
      status: 'sent' as const,
      expired: false,
      dealTitle: 'Goi thiet ke website',
      partyName: 'Cong ty TNHH Minh Anh',
      total: '25000000',
      buyerName: 'Cong ty TNHH Minh Anh',
      buyerEmail: 'ketoan@minhanh.example',
    };

    const htmlVi = renderWithIntl(
      <QuoteSignHandoff quote={quote} canEdit={true} envelope={null} signEnabled={true} />,
      'vi',
    );
    expect(htmlVi).toContain('data-testid="quote-sign-installment-preset"');
    expect(htmlVi).toContain('Không chia đợt');
    expect(htmlVi).toContain('value="50_50"');
    expect(htmlVi).toContain('value="30_40_30"');
    expect(htmlVi).toContain('value="30_70"');

    const viewerHtml = renderWithIntl(
      <QuoteSignHandoff quote={quote} canEdit={false} envelope={null} signEnabled={true} />,
      'vi',
    );
    expect(viewerHtml).not.toContain('quote-sign-installment-preset');

    const navigatedWithPreset: unknown[] = [];
    await performQuoteSignHandoff({
      quote,
      slug: 'acme',
      envelopeTitle: 'Bao gia BG-2026-0041 - Cong ty TNHH Minh Anh',
      signerRoleLabel: 'Khach hang',
      installmentPreset: '30_40_30',
      navigate: (opts) => navigatedWithPreset.push(opts),
    });
    expect(navigatedWithPreset).toEqual([
      {
        to: '/$slug/sign/envelopes/$id',
        params: { slug: 'acme', id: ENVELOPE_ID },
        search: {
          installmentPreset: '30_40_30',
          installmentTotal: '25000000',
        },
      },
    ]);

    const navigatedWithoutPreset: unknown[] = [];
    await performQuoteSignHandoff({
      quote,
      slug: 'acme',
      envelopeTitle: 'Bao gia BG-2026-0041 - Cong ty TNHH Minh Anh',
      signerRoleLabel: 'Khach hang',
      navigate: (opts) => navigatedWithoutPreset.push(opts),
    });
    expect(navigatedWithoutPreset).toEqual([
      {
        to: '/$slug/sign/envelopes/$id',
        params: { slug: 'acme', id: ENVELOPE_ID },
      },
    ]);

    expect(buildInstallmentHandoffSearch({ preset: null, totalAmount: '25000000' })).toBeUndefined();
    expect(parseInstallmentHandoffSearch('?installmentPreset=30_70&installmentTotal=12000000.00')).toEqual({
      preset: '30_70',
      totalAmount: '12000000',
    });
    expect(parseInstallmentHandoffSearch('?installmentPreset=invalid&installmentTotal=-100')).toEqual({
      preset: null,
      totalAmount: null,
    });
  });

  it('auto-prefills totalInput and highlights initialPreset on InstallmentScheduleCard', () => {
    testState.qc.setQueryData(installmentsQueryKey(ENVELOPE_ID), {
      envelopeId: ENVELOPE_ID,
      items: [],
      totalAmount: '0',
      paidAmount: '0',
      pendingAmount: '0',
      bank: null,
    });

    const htmlFromProps = renderWithIntl(
      <InstallmentScheduleCard
        slug="acme"
        envelopeId={ENVELOPE_ID}
        envelopeTitle="Bao gia BG-2026-0041"
        envelopeStatus="draft"
        sourceKind="crm_quote"
        sourceId={QUOTE_ID}
        canEdit={true}
        initialTotalAmount="25000000.00"
        initialPreset="30_40_30"
      />,
      'vi',
    );
    expect(htmlFromProps).toContain('data-testid="sign-installments-total-input"');
    expect(htmlFromProps).toContain('value="25000000"');
    expect(htmlFromProps).toContain('data-testid="sign-installments-handoff-preset-hint"');
    expect(htmlFromProps).toContain('data-selected="true"');
    expect(htmlFromProps).toContain('aria-pressed="true"');

    // Also auto-prefills from cached linked VND CRM quote when initialTotalAmount is omitted.
    testState.qc.setQueryData(['crm', 'quotes', 'get', { quoteId: QUOTE_ID }], {
      id: QUOTE_ID,
      partyId: PARTY_ID,
      partyName: 'Cong ty TNHH Minh Anh',
      currency: 'VND',
      total: '18500000',
      buyer: { name: 'Cong ty TNHH Minh Anh', taxCode: '0312345678', address: null, email: null },
    });
    const htmlFromQuoteCache = renderWithIntl(
      <InstallmentScheduleCard
        slug="acme"
        envelopeId={ENVELOPE_ID}
        envelopeTitle="Bao gia BG-2026-0041"
        envelopeStatus="draft"
        sourceKind="crm_quote"
        sourceId={QUOTE_ID}
        canEdit={true}
      />,
      'vi',
    );
    expect(htmlFromQuoteCache).toContain('value="18500000"');
  });

  it('never auto-fills VND InstallmentScheduleCard total from non-VND CRM quotes while keeping VND quotes and handoff parity (#11656)', async () => {
    testState.qc.setQueryData(installmentsQueryKey(ENVELOPE_ID), {
      envelopeId: ENVELOPE_ID,
      items: [],
      totalAmount: '0',
      paidAmount: '0',
      pendingAmount: '0',
      bank: null,
    });

    // 1. 1,000 USD CRM quote must NOT auto-fill "1000" into the VND installment total input.
    testState.qc.setQueryData(['crm', 'quotes', 'get', { quoteId: QUOTE_ID }], {
      id: QUOTE_ID,
      partyId: PARTY_ID,
      partyName: 'Acme Global LLC',
      currency: 'USD',
      total: '1000.00',
      buyer: { name: 'Acme Global LLC', taxCode: null, address: null, email: null },
    });
    const htmlUsdQuote = renderWithIntl(
      <InstallmentScheduleCard
        slug="acme"
        envelopeId={ENVELOPE_ID}
        envelopeTitle="Quote BG-2026-USD1"
        envelopeStatus="draft"
        sourceKind="crm_quote"
        sourceId={QUOTE_ID}
        canEdit={true}
      />,
      'vi',
    );
    expect(htmlUsdQuote).toContain('data-testid="sign-installments-total-input"');
    expect(htmlUsdQuote).not.toContain('value="1000"');
    expect(htmlUsdQuote).toContain('value=""');

    // 2. EUR and missing-currency quotes also fail closed (no VND prefill).
    for (const currency of ['EUR', '', undefined] as const) {
      testState.qc.setQueryData(['crm', 'quotes', 'get', { quoteId: QUOTE_ID }], {
        id: QUOTE_ID,
        partyId: PARTY_ID,
        partyName: 'Euro Partner GmbH',
        ...(currency !== undefined ? { currency } : {}),
        total: '2500',
        buyer: { name: 'Euro Partner GmbH', taxCode: null, address: null, email: null },
      });
      const htmlNonVnd = renderWithIntl(
        <InstallmentScheduleCard
          slug="acme"
          envelopeId={ENVELOPE_ID}
          envelopeTitle="Quote BG-2026-EUR1"
          envelopeStatus="draft"
          sourceKind="crm_quote"
          sourceId={QUOTE_ID}
          canEdit={true}
        />,
        'vi',
      );
      expect(htmlNonVnd).not.toContain('value="2500"');
      expect(htmlNonVnd).toContain('value=""');
    }

    // 3. 1,000,000 VND CRM quote still auto-fills normally.
    testState.qc.setQueryData(['crm', 'quotes', 'get', { quoteId: QUOTE_ID }], {
      id: QUOTE_ID,
      partyId: PARTY_ID,
      partyName: 'Cong ty TNHH Minh Anh',
      currency: 'VND',
      total: '1000000',
      buyer: { name: 'Cong ty TNHH Minh Anh', taxCode: '0312345678', address: null, email: null },
    });
    const htmlVndQuote = renderWithIntl(
      <InstallmentScheduleCard
        slug="acme"
        envelopeId={ENVELOPE_ID}
        envelopeTitle="Bao gia BG-2026-VND1"
        envelopeStatus="draft"
        sourceKind="crm_quote"
        sourceId={QUOTE_ID}
        canEdit={true}
      />,
      'vi',
    );
    expect(htmlVndQuote).toContain('value="1000000"');

    // 4. QuoteSignHandoff parity: non-VND quote hides preset selector and omits installment search params.
    const usdQuote = {
      id: QUOTE_ID,
      number: 'BG-2026-USD1',
      revision: 1,
      status: 'sent' as const,
      expired: false,
      dealTitle: 'US Retainer',
      partyName: 'Acme Global LLC',
      currency: 'USD',
      total: '1000.00',
      buyerName: 'Acme Global LLC',
      buyerEmail: 'ap@acme.example',
    };
    const usdHandoffHtml = renderWithIntl(
      <QuoteSignHandoff quote={usdQuote} canEdit={true} envelope={null} signEnabled={true} />,
      'vi',
    );
    expect(usdHandoffHtml).not.toContain('quote-sign-installment-preset');

    const navigatedUsd: unknown[] = [];
    await performQuoteSignHandoff({
      quote: usdQuote,
      slug: 'acme',
      envelopeTitle: 'Quote BG-2026-USD1 - Acme Global LLC',
      signerRoleLabel: 'Customer',
      installmentPreset: '50_50',
      navigate: (opts) => navigatedUsd.push(opts),
    });
    expect(navigatedUsd).toEqual([
      {
        to: '/$slug/sign/envelopes/$id',
        params: { slug: 'acme', id: ENVELOPE_ID },
      },
    ]);
  });

  it('shows 1-click draft invoice button when Finance is installed and hides it when Finance is off', () => {
    testState.qc.setQueryData(installmentsQueryKey(ENVELOPE_ID), {
      envelopeId: ENVELOPE_ID,
      items: SAMPLE_INSTALLMENTS,
      totalAmount: '10000000',
      paidAmount: '0',
      pendingAmount: '7500000',
      bank: null,
    });

    testState.modules = ['sign', 'crm', 'finance'];
    const htmlFinanceOn = renderWithIntl(
      <InstallmentScheduleCard
        slug="acme"
        envelopeId={ENVELOPE_ID}
        envelopeTitle="Hop dong thiet ke"
        envelopeStatus="sent"
        sourceKind="crm_quote"
        sourceId={QUOTE_ID}
        canEdit={true}
      />,
      'vi',
    );
    expect(htmlFinanceOn).toContain('data-testid="sign-installment-draft-invoice-1"');
    expect(htmlFinanceOn).toContain('Tạo hóa đơn nháp');
    // Waived installment (#2) must not offer draft invoice creation.
    expect(htmlFinanceOn).not.toContain('data-testid="sign-installment-draft-invoice-2"');
    expect(htmlFinanceOn).not.toContain('sign-installments-finance-hint');

    const htmlFinanceOnEn = renderWithIntl(
      <InstallmentScheduleCard
        slug="acme"
        envelopeId={ENVELOPE_ID}
        envelopeTitle="Website Contract"
        envelopeStatus="sent"
        sourceKind="crm_quote"
        sourceId={QUOTE_ID}
        canEdit={true}
      />,
      'en',
    );
    expect(htmlFinanceOnEn).toContain('Create draft invoice');

    testState.modules = ['sign', 'crm'];
    const htmlFinanceOff = renderWithIntl(
      <InstallmentScheduleCard
        slug="acme"
        envelopeId={ENVELOPE_ID}
        envelopeTitle="Hop dong thiet ke"
        envelopeStatus="sent"
        sourceKind="crm_quote"
        sourceId={QUOTE_ID}
        canEdit={true}
      />,
      'vi',
    );
    expect(htmlFinanceOff).not.toContain('data-testid="sign-installment-draft-invoice-1"');
    expect(htmlFinanceOff).toContain('data-testid="sign-installments-finance-hint"');
  });

  it('builds strict zEInvoiceDraftSave payload with decimal strings, no computed totals, and never auto-posts', () => {
    expect(normalizePositiveWholeVnd('25,000,000.40')).toBe('25000000');
    expect(normalizePositiveWholeVnd('0')).toBeNull();
    expect(normalizePositiveWholeVnd('-5000')).toBeNull();
    expect(formatInstallmentEInvoiceDecimal('7500000.0000')).toBe('7500000');

    const payload = buildInstallmentEInvoiceDraftSaveInput({
      installment: SAMPLE_INSTALLMENTS[0]!,
      envelopeTitle: 'Hop dong dich vu',
      seriesId: SERIES_ID,
      legalEntityId: ENTITY_ID,
      buyerName: 'Cong ty TNHH Minh Anh',
      buyerTaxCode: '0312345678',
      buyerEmail: 'ketoan@minhanh.example',
      buyerAddress: '123 Le Loi, Quan 1, TP HCM',
      buyerPartyId: PARTY_ID,
      date: '2026-12-10',
    });

    expect(zEInvoiceDraftSave.safeParse(payload).success).toBe(true);
    expect('subtotal' in payload).toBe(false);
    expect('vatAmount' in payload).toBe(false);
    expect('total' in payload).toBe(false);
    expect('amount' in payload.lines[0]!).toBe(false);
    expect('vatAmount' in payload.lines[0]!).toBe(false);
    expect(payload.draftId).toBeNull();
    expect(payload.buyer.kind).toBe('business');
    expect(payload.buyer.taxCode).toBe('0312345678');
    expect(payload.lines).toHaveLength(1);
    expect(payload.lines[0]!.quantity).toBe('1');
    expect(payload.lines[0]!.unitPrice).toBe('7500000');
    expect(payload.lines[0]!.vatRate).toBe('10%');
    expect(payload.lines[0]!.description).toContain('#1 Dot 1 - Dat coc 30%');
    expect(payload.lines[0]!.description).toContain('CK-AB12CD34');
  });

  it('maintains VI/EN i18n key parity for quotes.sign and sign.installments with zero em dashes', () => {
    expect(Object.keys(vi.quotes.sign).sort()).toEqual(Object.keys(en.quotes.sign).sort());
    expect(Object.keys(vi.sign.installments).sort()).toEqual(Object.keys(en.sign.installments).sort());
    const combined =
      JSON.stringify(vi.quotes.sign) +
      JSON.stringify(en.quotes.sign) +
      JSON.stringify(vi.sign.installments) +
      JSON.stringify(en.sign.installments);
    expect(combined).not.toMatch(/[\u2014]/);
    expect(JSON.stringify(en.quotes.sign) + JSON.stringify(en.sign.installments)).not.toContain('Insert into');
  });
});
