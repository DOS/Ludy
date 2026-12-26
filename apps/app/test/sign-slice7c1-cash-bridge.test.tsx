// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR tests for Issue #5964 Slice 7c-1 Post-Seal Contract-to-Cash Bridge:
//   - SalesInvoiceHandoffSearch backward-compatible prefill parsing and sanitization
//   - Deterministic pure-JS sales order PDF 1.4 generation with signature anchors and injection guard
//   - SignDepositConfigCard formula % mode UI and null-safe pending deposit amount rendering
//   - PostSealBridgeCard visibility, confidentiality exclusion, module gating, double-VAT guard, and AI-off fallback
//   - OrderSignHandoff gating on org sign enablement, batched envelope prop, and confirmed order status
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Deal, PipelineStage, Quote, SalesOrder, SignEnvelopeDepositRecordContract } from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { activeLocale, catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { formatMoney } from '../src/lib/format.ts';
import {
  buildSalesInvoiceAcceptanceSearch,
  buildSalesInvoiceEnvelopeSearch,
  normalizeSalesInvoiceSearchVatRate,
  parseSalesInvoiceHandoffSearch,
} from '../src/lib/project-acceptance-pdf.ts';
import { buildSalesOrderFilename, buildSalesOrderPdfBytes } from '../src/lib/sales-order-pdf.ts';

const testState = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  modules: ['sign', 'finance', 'crm'] as string[],
  throwOnModules: false,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: testState.modules }),
}));

vi.mock('../src/lib/org-modules.ts', async () => {
  const actual = await vi.importActual<typeof import('../src/lib/org-modules.ts')>('../src/lib/org-modules.ts');
  return {
    ...actual,
    installedModules: () => {
      if (testState.throwOnModules) {
        throw new Error('config not loaded');
      }
      return testState.modules;
    },
  };
});

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ slug: 'acme' }),
  useNavigate: () => vi.fn(),
  Link: ({ children, to, ...rest }: { children?: unknown; to?: string; [k: string]: unknown }) => (
    <a href={typeof to === 'string' ? to : '#'} {...rest}>
      {children as never}
    </a>
  ),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.qc = new QC({ defaultOptions: { queries: { retry: false } } });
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
    queryClient: testState.qc,
    client: {},
    clientForOrg: () => ({}),
    orglessClient: {},
    getCurrentOrg: () => 'acme',
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
    apiFetch: vi.fn(),
    fetchFile: vi.fn(),
    uploadFiles: vi.fn(),
  };
});

const { SignDepositConfigCard } = await import('../src/components/sign/sign-deposit-config-card.tsx');
const {
  PostSealBridgeCard,
  areSameMoneyAmounts,
  canShowPostSealBridge,
  findWonPipelineStage,
  isPositiveMoneyAmount,
  normalizePostSealCurrency,
  resolvePostSealContractAmount,
  resolvePostSealCounterparty,
  resolvePostSealDealAmountSync,
  resolvePostSealInvoiceAmount,
  resolvePostSealInvoiceCurrency,
  resolveSalesInvoicePrefillPricing,
} = await import('../src/components/sign/post-seal-bridge-card.tsx');
const { OrderSignHandoff } = await import('../src/components/order-sign-handoff.tsx');

function seedDefaultPostSealStateIfUnset(node: React.ReactElement) {
  const props = node.props as { envelope?: { id?: string } } | null;
  const envId = props?.envelope?.id;
  if (envId && testState.qc.getQueryData(['sign', 'post-seal-state', envId]) === undefined) {
    testState.qc.setQueryData(['sign', 'post-seal-state', envId], {
      state: {
        envelopeId: envId,
        contractDirection: 'revenue',
        salesInvoiceDraftId: null,
        expenseBillRefId: null,
        projectId: null,
        crmSyncedAt: null,
        opsStatus: 'pending',
        updatedBy: null,
        updatedAt: null,
        persisted: false,
      },
    });
  }
}

function renderWithIntl(
  node: React.ReactElement,
  locale: 'vi' | 'en' = 'vi',
  opts?: { skipPostSealSeed?: boolean },
) {
  if (!opts?.skipPostSealSeed) {
    seedDefaultPostSealStateIfUnset(node);
  }
  const prev = activeLocale();
  setActiveLocale(locale);
  try {
    return renderToStaticMarkup(
      <QueryClientProvider client={testState.qc}>
        <I18nProvider>{node}</I18nProvider>
      </QueryClientProvider>,
    );
  } finally {
    setActiveLocale(prev);
  }
}

beforeEach(() => {
  testState.modules = ['sign', 'finance', 'crm'];
  testState.throwOnModules = false;
  testState.qc.clear();
});

afterEach(() => {
  testState.qc.clear();
  vi.restoreAllMocks();
});

describe('SalesInvoiceHandoffSearch & prefill helpers (#5964)', () => {
  it('keeps backward compatibility with acceptance search and sanitizes envelope prefill params', () => {
    const acc = buildSalesInvoiceAcceptanceSearch({
      projectName: 'Du an Website',
      certificateCode: 'NT-001',
      envelopeId: '01900000-0000-7000-8000-000000000011',
    });
    expect(parseSalesInvoiceHandoffSearch(acc)).toEqual({
      description: 'Nghiệm thu bàn giao dự án: Du an Website',
      reference: 'NT-001',
    });

    const built = buildSalesInvoiceEnvelopeSearch({
      title: 'Hop dong phan mem',
      envelopeId: '01900000-0000-7000-8000-000000000012',
      descriptionOverride: '  Hop dong phan mem \n ABC  ',
      depositMemoToken: 'CK-7C1ABC',
      amount: '55000000.0000',
      vatRate: '10%',
      buyerName: 'Cong ty TNHH An Phat',
      buyerTaxCode: '0312345678',
      sourceKind: 'crm_quote',
    });
    expect(built).toMatchObject({
      description: 'Hop dong phan mem ABC',
      unitPrice: '55000000.0000',
      vatRate: '10%',
      buyerName: 'Cong ty TNHH An Phat',
      buyerTaxCode: '0312345678',
      sourceKind: 'crm_quote',
      envelopeId: '01900000-0000-7000-8000-000000000012',
    });
    expect(built.reference).toContain('CK-7C1ABC');

    const invalid = parseSalesInvoiceHandoffSearch({
      description: 'HD',
      unitPrice: 'not-a-number',
      buyerTaxCode: 'abc!@#',
      vatRate: '99%',
      envelopeId: 'not-a-uuid',
    });
    expect(invalid.description).toBe('HD');
    expect(invalid.unitPrice).toBeUndefined();
    expect(invalid.buyerTaxCode).toBeUndefined();
    expect(invalid.vatRate).toBeUndefined();
    expect(invalid.envelopeId).toBeUndefined();
  });

  it('normalizes and validates custom KHAC:x% VAT rates while rejecting invalid KHAC inputs (#6128)', () => {
    expect(normalizeSalesInvoiceSearchVatRate('KHAC:7.5%')).toBe('KHAC:7.5%');
    expect(normalizeSalesInvoiceSearchVatRate('KHAC:5.26%')).toBe('KHAC:5.26%');
    expect(normalizeSalesInvoiceSearchVatRate('KHAC:100%')).toBe('KHAC:100%');
    expect(normalizeSalesInvoiceSearchVatRate('khac:7.50%')).toBe('KHAC:7.5%');
    expect(normalizeSalesInvoiceSearchVatRate('KHAC:3.5')).toBe('KHAC:3.5%');

    expect(parseSalesInvoiceHandoffSearch({ vatRate: 'KHAC:7.5%' }).vatRate).toBe('KHAC:7.5%');
    expect(parseSalesInvoiceHandoffSearch({ vatRate: 'KHAC:5.26%' }).vatRate).toBe('KHAC:5.26%');
    expect(parseSalesInvoiceHandoffSearch({ vatRate: 'KHAC:100%' }).vatRate).toBe('KHAC:100%');
    expect(parseSalesInvoiceHandoffSearch({ vatRate: 'khac:7.50%' }).vatRate).toBe('KHAC:7.5%');
    expect(parseSalesInvoiceHandoffSearch({ vatRate: 'KHAC:3.5' }).vatRate).toBe('KHAC:3.5%');

    const builtCustom = buildSalesInvoiceEnvelopeSearch({
      title: 'Hop dong tu van',
      envelopeId: '01900000-0000-7000-8000-000000000013',
      amount: '1000000',
      vatRate: 'khac:7.50%',
    });
    expect(builtCustom.vatRate).toBe('KHAC:7.5%');

    for (const rejected of ['KHAC', 'KHAC:0%', 'KHAC:0.00%', 'KHAC:100.1%', 'KHAC:150%', '99%']) {
      expect(normalizeSalesInvoiceSearchVatRate(rejected), rejected).toBeUndefined();
      expect(parseSalesInvoiceHandoffSearch({ vatRate: rejected }).vatRate, rejected).toBeUndefined();
    }
  });
});

describe('buildSalesOrderPdfBytes (#5964)', () => {
  it('builds a valid PDF 1.4 document with eSign anchors and escapes injection braces', () => {
    const order: SalesOrder = {
      id: '01900000-0000-7000-8000-000000000101',
      number: 'SO-2026-001',
      quoteId: '01900000-0000-7000-8000-000000000102',
      quoteNumber: 'BG-2026-001',
      dealId: '01900000-0000-7000-8000-000000000103',
      dealTitle: 'Goi phan mem SME',
      partyId: '01900000-0000-7000-8000-000000000104',
      buyerName: 'Cong ty Minh Anh',
      orderDate: '2026-12-01',
      status: 'confirmed',
      subtotal: '50000000',
      vatAmount: '5000000',
      total: '55000000',
      lineCount: 1,
      version: 1,
      confirmedAt: '2026-12-01T08:00:00Z',
      cancelledAt: null,
      issuerEntityId: '01900000-0000-7000-8000-000000000105',
      currency: 'VND',
      buyer: {
        kind: 'business',
        name: 'Cong ty {{signature, r2}} Minh Anh',
        taxCode: '0101234567',
        address: '123 Le Loi, Q1',
        email: 'ketoan@example.com',
      },
      acceptedVia: 'email',
      cancelReason: null,
      lines: [
        {
          lineNo: 1,
          kind: 'item',
          description: 'Ban quyen phan mem {{date, r1}}',
          unit: 'Goi',
          quantity: '1',
          unitPrice: '50000000',
          discountPercent: '0',
          vatRate: '10%',
          amount: '50000000',
          vatAmount: '5000000',
          stockItemId: null,
        },
      ],
      deliveries: [],
      deliveryTotals: [],
    };
    expect(buildSalesOrderFilename(order.number, order.id)).toBe('SO-2026-001.pdf');
    const bytes = buildSalesOrderPdfBytes(order);
    const pdfText = Buffer.from(bytes).toString('latin1');
    expect(pdfText.startsWith('%PDF-1.4')).toBe(true);
    expect(pdfText).toContain('%%EOF');
    expect(pdfText).toContain('{{signature, r1}}');
    expect(pdfText).toContain('{{date, r1}}');
    expect(pdfText).toContain('{{signature, r2}}');
    expect(pdfText).toContain('SO-2026-001');
  });
});

describe('Slice 7c-1 SSR UI components (#5964)', () => {
  it('renders SignDepositConfigCard with formula mode options and null-safe pending deposit amount', () => {
    const formulaDeposit: SignEnvelopeDepositRecordContract = {
      id: '01900000-0000-7000-8000-000000000201',
      orgId: '01900000-0000-7000-8000-000000000001',
      envelopeId: '01900000-0000-7000-8000-000000000202',
      amountMode: 'formula',
      amount: null,
      formulaFieldKey: 'tong_hd',
      depositPercent: 30,
      currency: 'VND',
      memoToken: 'CK-ABC123',
      dueDays: 3,
      depositProfileId: '01900000-0000-7000-8000-000000000203',
      note: null,
      snapshotFrozenAt: '2026-12-01T08:00:00Z',
      snapshotBankCode: 'vcb',
      snapshotBankName: 'Vietcombank',
      snapshotAccountNumber: '0123456789',
      snapshotAccountHolder: 'CONG TY DEMO',
      snapshotFinanceBankAccount: '1121',
      snapshotVietqrFileId: null,
      snapshotEmvcoPayload: null,
      signerNoticeAt: null,
      signerNoticeNote: null,
      signerProofFileId: null,
      signerProofFilename: null,
      signerProofSha256: null,
      createdBy: '01900000-0000-7000-8000-000000000010',
      updatedBy: '01900000-0000-7000-8000-000000000010',
      createdAt: '2026-12-01T08:00:00Z',
      updatedAt: '2026-12-01T08:00:00Z',
    };

    const draftHtml = renderWithIntl(
      <SignDepositConfigCard
        slug="acme"
        envelopeId={formulaDeposit.envelopeId}
        envelopeStatus="draft"
        sourceKind="standalone"
        canEditDraft
        deposit={formulaDeposit}
        fields={[{ fieldKey: 'tong_hd', label: 'Tong hop dong', fieldType: 'formula' }]}
      />,
    );
    expect(draftHtml).toContain('sign-deposit-mode-fixed');
    expect(draftHtml).toContain('sign-deposit-mode-formula');
    expect(draftHtml).toContain('sign-deposit-formula-field-select');
    expect(draftHtml).toContain('sign-deposit-percent-input');
    expect(draftHtml).toContain('tong_hd');

    const sentPendingHtml = renderWithIntl(
      <SignDepositConfigCard
        slug="acme"
        envelopeId={formulaDeposit.envelopeId}
        envelopeStatus="sent"
        sourceKind="standalone"
        canEditDraft={false}
        deposit={formulaDeposit}
      />,
    );
    expect(sentPendingHtml).toContain('Chờ tính (30% của tong_hd)');
    expect(sentPendingHtml).not.toContain('NaN');

    const hrHtml = renderWithIntl(
      <SignDepositConfigCard
        slug="acme"
        envelopeId={formulaDeposit.envelopeId}
        envelopeStatus="draft"
        sourceKind="hr_contract"
        canEditDraft
        deposit={null}
      />,
    );
    expect(hrHtml).toBe('');
  });

  it('enforces PostSealBridgeCard visibility, confidentiality exclusion, and module gating', () => {
    expect(
      canShowPostSealBridge({ status: 'completed', sealStatus: 'sealed', sourceKind: 'standalone' }),
    ).toBe(true);
    expect(
      canShowPostSealBridge({ status: 'completed', sealStatus: 'pending', sourceKind: 'standalone' }),
    ).toBe(false);
    expect(
      canShowPostSealBridge({ status: 'completed', sealStatus: 'sealed', sourceKind: 'hr_contract' }),
    ).toBe(false);
    expect(
      canShowPostSealBridge({ status: 'completed', sealStatus: 'sealed', sourceKind: 'meeting_minutes' }),
    ).toBe(false);

    const sealedHtml = renderWithIntl(
      <PostSealBridgeCard
        slug="acme"
        envelope={{
          id: '01900000-0000-7000-8000-000000000301',
          title: 'Hop dong dich vu',
          status: 'completed',
          sealStatus: 'sealed',
          certificateCode: 'CERT-7C1',
          sourceKind: 'crm_quote',
          sourceId: '01900000-0000-7000-8000-000000000302',
          createdAt: '2026-12-01T08:00:00Z',
        }}
        deposit={null}
        canEdit
      />,
    );
    expect(sealedHtml).toContain('sign-post-seal-bridge-card');
    expect(sealedHtml).toContain('post-seal-create-invoice-btn');
    expect(sealedHtml).toContain('post-seal-vy-draft-btn');
    expect(sealedHtml).toContain('post-seal-crm-section');
    expect(sealedHtml).not.toContain('post-seal-crm-disabled-note');

    // #6127: with CRM turned off after sealing (Finance still on), crm_quote and crm_order
    // envelopes both block the invoice action and show the disabled-CRM note, never a free-form prefill.
    testState.modules = ['sign', 'finance'];
    const invoiceButtonTag = (html: string) =>
      html.match(/<button[^>]*data-testid="post-seal-create-invoice-btn"[^>]*>/)?.[0] ?? '';
    for (const sourceKind of ['crm_quote', 'crm_order'] as const) {
      const crmOffHtml = renderWithIntl(
        <PostSealBridgeCard
          slug="acme"
          envelope={{
            id: '01900000-0000-7000-8000-000000000306',
            title: 'Hop dong CRM tat',
            status: 'completed',
            sealStatus: 'sealed',
            certificateCode: 'CERT-7C1',
            sourceKind,
            sourceId: '01900000-0000-7000-8000-000000000307',
            createdAt: '2026-12-01T08:00:00Z',
          }}
          deposit={null}
          canEdit
        />,
      );
      expect(crmOffHtml, sourceKind).toContain('sign-post-seal-bridge-card');
      expect(crmOffHtml, sourceKind).toContain('post-seal-crm-disabled-note');
      expect(crmOffHtml, sourceKind).not.toContain('post-seal-crm-section');
      expect(invoiceButtonTag(crmOffHtml), sourceKind).toMatch(/\sdisabled(=""|\s|>)/);
    }

    const standaloneFinanceHtml = renderWithIntl(
      <PostSealBridgeCard
        slug="acme"
        envelope={{
          id: '01900000-0000-7000-8000-000000000308',
          title: 'HD standalone finance',
          status: 'completed',
          sealStatus: 'sealed',
          sourceKind: 'standalone',
          sourceId: null,
          createdAt: '2026-12-01T08:00:00Z',
        }}
        deposit={null}
        canEdit
      />,
    );
    expect(standaloneFinanceHtml).toContain('post-seal-create-invoice-btn');
    expect(standaloneFinanceHtml).not.toContain('post-seal-crm-disabled-note');
    expect(invoiceButtonTag(standaloneFinanceHtml)).not.toMatch(/\sdisabled(=""|\s|>)/);

    const hrBridgeHtml = renderWithIntl(
      <PostSealBridgeCard
        slug="acme"
        envelope={{
          id: '01900000-0000-7000-8000-000000000303',
          title: 'HD lao dong',
          status: 'completed',
          sealStatus: 'sealed',
          sourceKind: 'hr_contract',
          sourceId: null,
          createdAt: '2026-12-01T08:00:00Z',
        }}
        deposit={null}
        canEdit
      />,
    );
    expect(hrBridgeHtml).toBe('');

    testState.modules = ['sign'];
    const signOnlyHtml = renderWithIntl(
      <PostSealBridgeCard
        slug="acme"
        envelope={{
          id: '01900000-0000-7000-8000-000000000304',
          title: 'HD standalone',
          status: 'completed',
          sealStatus: 'sealed',
          sourceKind: 'standalone',
          sourceId: null,
          createdAt: '2026-12-01T08:00:00Z',
        }}
        deposit={null}
        canEdit
      />,
    );
    expect(signOnlyHtml).toBe('');

    testState.throwOnModules = true;
    const unconfiguredHtml = renderWithIntl(
      <PostSealBridgeCard
        slug="acme"
        envelope={{
          id: '01900000-0000-7000-8000-000000000305',
          title: 'HD standalone unconfigured',
          status: 'completed',
          sealStatus: 'sealed',
          sourceKind: 'standalone',
          sourceId: null,
          createdAt: '2026-12-01T08:00:00Z',
        }}
        deposit={null}
        canEdit
      />,
    );
    expect(unconfiguredHtml).toBe('');
  });

  it('links disabled invoice draft button to rendered warning note IDs via aria-describedby (#6295)', () => {
    const tagByTestId = (html: string, tag: string, testId: string) =>
      html.match(new RegExp(`<${tag}[^>]*data-testid="${testId}"[^>]*>`))?.[0] ?? '';
    const attrOf = (tagHtml: string, name: string) =>
      tagHtml.match(new RegExp(`\\s${name}="([^"]+)"`))?.[1] ?? null;

    const orderId = '01900000-0000-7000-8000-000000000310';
    const cancelledOrder: SalesOrder = {
      id: orderId,
      number: 'SO-2026-310',
      quoteId: '01900000-0000-7000-8000-000000000315',
      quoteNumber: 'BG-2026-310',
      dealId: '01900000-0000-7000-8000-000000000311',
      dealTitle: 'Deal 310',
      partyId: '01900000-0000-7000-8000-000000000312',
      buyerName: 'Cong ty 310',
      orderDate: '2026-12-01',
      status: 'cancelled',
      subtotal: '1000000',
      vatAmount: '100000',
      total: '1100000',
      lineCount: 1,
      version: 1,
      confirmedAt: '2026-12-01T08:00:00Z',
      cancelledAt: '2026-12-02T08:00:00Z',
      issuerEntityId: '01900000-0000-7000-8000-000000000313',
      currency: 'VND',
      buyer: {
        kind: 'business',
        name: 'Cong ty 310',
        taxCode: '0301234567',
        address: null,
        email: null,
      },
      acceptedVia: null,
      cancelReason: 'Khach doi ke hoach',
      lines: [],
      deliveries: [],
      deliveryTotals: [],
    };
    const orderEnvelope = {
      id: '01900000-0000-7000-8000-000000000314',
      title: 'Hop dong don hang da huy',
      status: 'completed',
      sealStatus: 'sealed',
      certificateCode: 'CERT-6295',
      sourceKind: 'crm_order',
      sourceId: orderId,
      createdAt: '2026-12-01T08:00:00Z',
    };

    // Standalone finance-enabled card: invoice button is enabled and has no aria-describedby.
    const enabledHtml = renderWithIntl(
      <PostSealBridgeCard
        slug="acme"
        envelope={{ ...orderEnvelope, sourceKind: 'standalone', sourceId: null }}
        deposit={null}
        canEdit
      />,
    );
    const enabledBtn = tagByTestId(enabledHtml, 'button', 'post-seal-create-invoice-btn');
    expect(enabledBtn).not.toMatch(/\sdisabled(=""|\s|>)/);
    expect(attrOf(enabledBtn, 'aria-describedby')).toBeNull();

    // Pending crm_order query (no cached order yet, CRM on): disabled without dangling aria-describedby.
    const pendingHtml = renderWithIntl(
      <PostSealBridgeCard slug="acme" envelope={orderEnvelope} deposit={null} canEdit />,
    );
    const pendingBtn = tagByTestId(pendingHtml, 'button', 'post-seal-create-invoice-btn');
    expect(pendingBtn).toMatch(/\sdisabled(=""|\s|>)/);
    expect(attrOf(pendingBtn, 'aria-describedby')).toBeNull();

    // CRM disabled with no cached order: aria-describedby points to post-seal-crm-disabled-note ID.
    testState.modules = ['sign', 'finance'];
    const crmDisabledHtml = renderWithIntl(
      <PostSealBridgeCard slug="acme" envelope={orderEnvelope} deposit={null} canEdit />,
    );
    const crmDisabledBtn = tagByTestId(crmDisabledHtml, 'button', 'post-seal-create-invoice-btn');
    const crmNoteId = attrOf(tagByTestId(crmDisabledHtml, 'p', 'post-seal-crm-disabled-note'), 'id');
    expect(crmNoteId).toMatch(/-crm-disabled-note$/);
    expect(attrOf(crmDisabledBtn, 'aria-describedby')).toBe(crmNoteId);
    expect(crmDisabledHtml).not.toContain('post-seal-order-cancelled-note');

    // CRM enabled with cancelled cached order: aria-describedby points to post-seal-order-cancelled-note ID.
    testState.modules = ['sign', 'finance', 'crm'];
    testState.qc.setQueryData(['crm', 'salesOrders', 'get', { orderId }], cancelledOrder);
    const cancelledHtml = renderWithIntl(
      <PostSealBridgeCard slug="acme" envelope={orderEnvelope} deposit={null} canEdit />,
    );
    const cancelledBtn = tagByTestId(cancelledHtml, 'button', 'post-seal-create-invoice-btn');
    const cancelledNoteId = attrOf(tagByTestId(cancelledHtml, 'p', 'post-seal-order-cancelled-note'), 'id');
    expect(cancelledNoteId).toMatch(/-order-cancelled-note$/);
    expect(attrOf(cancelledBtn, 'aria-describedby')).toBe(cancelledNoteId);

    // Both notes rendered at once (cached cancelled order + CRM disabled): combines both IDs in aria-describedby.
    testState.modules = ['sign', 'finance'];
    const bothHtml = renderWithIntl(
      <PostSealBridgeCard slug="acme" envelope={orderEnvelope} deposit={null} canEdit />,
    );
    const bothBtn = tagByTestId(bothHtml, 'button', 'post-seal-create-invoice-btn');
    const bothCrmId = attrOf(tagByTestId(bothHtml, 'p', 'post-seal-crm-disabled-note'), 'id');
    const bothOrderId = attrOf(tagByTestId(bothHtml, 'p', 'post-seal-order-cancelled-note'), 'id');
    expect(bothCrmId).toMatch(/-crm-disabled-note$/);
    expect(bothOrderId).toMatch(/-order-cancelled-note$/);
    expect(attrOf(bothBtn, 'aria-describedby')).toBe(`${bothCrmId} ${bothOrderId}`);
  });

  it('compares decimals exactly, guards VAT double-charging, ignores mismatched KYC, and gates OrderSignHandoff', () => {
    expect(areSameMoneyAmounts('100', '100.0000')).toBe(true);
    expect(areSameMoneyAmounts('100', '100.50')).toBe(false);
    expect(isPositiveMoneyAmount('0.0000')).toBe(false);
    expect(isPositiveMoneyAmount('55000000')).toBe(true);

    expect(
      findWonPipelineStage([
        { id: 's1', name: 'Moi', kind: 'open', position: 0, winProbability: 0 },
        { id: 's2', name: 'Thang 2', kind: 'won', position: 5, winProbability: 100 },
        { id: 's3', name: 'Thang', kind: 'won', position: 4, winProbability: 100 },
      ])?.id,
    ).toBe('s3');

    const quoteUniform: Quote = {
      id: 'q1',
      dealId: 'd1',
      dealTitle: 'Deal',
      partyId: 'p1',
      partyName: 'Cong ty CRM',
      number: 'BG-1',
      revision: 1,
      revisesId: null,
      status: 'sent',
      expired: false,
      validUntil: '2026-12-31',
      subtotal: '100000',
      vatAmount: '10000',
      total: '110000',
      lineCount: 1,
      sentAt: '2026-12-01T00:00:00Z',
      sentVia: 'link',
      firstViewedAt: null,
      version: 1,
      createdBy: '01900000-0000-7000-8000-000000000010',
      createdAt: '2026-12-01T00:00:00Z',
      updatedAt: '2026-12-01T00:00:00Z',
      actorOrigin: 'ui',
      tainted: false,
      notes: null,
      terms: null,
      buyer: { name: 'Cong ty CRM', taxCode: '0301112223', address: null, email: null },
      lines: [
        {
          lineNo: 1,
          kind: 'item',
          description: 'Dich vu',
          unit: 'Goi',
          quantity: '1',
          unitPrice: '100000',
          discountPercent: '0',
          vatRate: '10%',
          amount: '100000',
          vatAmount: '10000',
          stockItemId: null,
        },
      ],
      links: [],
    };
    expect(resolveSalesInvoicePrefillPricing({ quote: quoteUniform })).toEqual({
      amount: '100000',
      vatRate: '10%',
    });
    expect(resolveSalesInvoicePrefillPricing({ quote: null })).toEqual({ amount: null, vatRate: null });

    const cp = resolvePostSealCounterparty({
      obligation: null,
      kycItems: [
        {
          fieldId: 'f0',
          signerId: 's0',
          signerName: 'Mismatch',
          signerEmail: null,
          signerRoleLabel: 'Ben A',
          fieldLabel: 'DKKD',
          fileId: 'file-0',
          filename: 'wrong.pdf',
          contentType: 'application/pdf',
          sizeBytes: 100,
          fileSha256: 'b'.repeat(64),
          filledAt: null,
          obligationCounterpartyName: null,
          check: {
            id: 'chk-0',
            envelopeId: 'env-1',
            fieldId: 'f0',
            fileId: 'file-0',
            fileSha256: 'b'.repeat(64),
            status: 'mismatch',
            mode: 'deterministic',
            checkedBy: null,
            checkedAt: null,
            createdAt: '2026-12-01T00:00:00Z',
            updatedAt: '2026-12-01T00:00:00Z',
            findings: {
              documentKind: 'dkkd',
              mimeType: 'application/pdf',
              sizeBytes: 100,
              sha256Verified: true,
              pageCount: 1,
              inspectState: 'inspected',
              inspectError: null,
              expectedSignerName: null,
              expectedEntityName: 'Cong ty Sai',
              expectedTaxCode: '0300000009',
              extractedTaxCodes: ['0300000009'],
              extractedNationalIds: [],
              extractedTextPreview: null,
              deterministicChecks: [],
              aiProposal: null,
              manualNote: null,
            },
          },
        },
        {
          fieldId: 'f1',
          signerId: 's1',
          signerName: 'Nguyen Van A',
          signerEmail: null,
          signerRoleLabel: 'Ben B',
          fieldLabel: 'DKKD',
          fileId: 'file-1',
          filename: 'dkkd.pdf',
          contentType: 'application/pdf',
          sizeBytes: 100,
          fileSha256: 'a'.repeat(64),
          filledAt: null,
          obligationCounterpartyName: null,
          check: {
            id: 'chk-1',
            envelopeId: 'env-1',
            fieldId: 'f1',
            fileId: 'file-1',
            fileSha256: 'a'.repeat(64),
            status: 'matched',
            mode: 'deterministic',
            checkedBy: null,
            checkedAt: null,
            createdAt: '2026-12-01T00:00:00Z',
            updatedAt: '2026-12-01T00:00:00Z',
            findings: {
              documentKind: 'dkkd',
              mimeType: 'application/pdf',
              sizeBytes: 100,
              sha256Verified: true,
              pageCount: 1,
              inspectState: 'inspected',
              inspectError: null,
              expectedSignerName: null,
              expectedEntityName: 'Cong ty KYC',
              expectedTaxCode: '0309998887',
              extractedTaxCodes: ['0309998887'],
              extractedNationalIds: [],
              extractedTextPreview: null,
              deterministicChecks: [],
              aiProposal: null,
              manualNote: null,
            },
          },
        },
      ],
      quote: null,
      order: null,
    });
    expect(cp).toEqual({ buyerName: 'Cong ty KYC', buyerTaxCode: '0309998887' });
    expect(resolvePostSealInvoiceAmount({ obligation: null, quote: null, order: null })).toBeNull();

    const orderReadyHtml = renderWithIntl(
      <OrderSignHandoff
        order={{
          id: '01900000-0000-7000-8000-000000000400',
          number: 'SO-2026-00',
          dealTitle: 'Deal Ready',
          buyerName: 'Buyer Ready',
          status: 'confirmed',
        }}
        canEdit
        signEnabled
        envelope={null}
        envelopeLoading={false}
      />,
    );
    expect(orderReadyHtml).toContain('order-send-esign');

    const orderOffHtml = renderWithIntl(
      <OrderSignHandoff
        order={{
          id: '01900000-0000-7000-8000-000000000401',
          number: 'SO-2026-01',
          dealTitle: 'Deal A',
          buyerName: 'Buyer A',
          status: 'confirmed',
        }}
        canEdit
        signEnabled={false}
      />,
    );
    expect(orderOffHtml).toBe('');

    const orderCancelledHtml = renderWithIntl(
      <OrderSignHandoff
        order={{
          id: '01900000-0000-7000-8000-000000000402',
          number: 'SO-2026-02',
          dealTitle: 'Deal B',
          buyerName: 'Buyer B',
          status: 'cancelled',
        }}
        canEdit
        signEnabled
      />,
    );
    expect(orderCancelledHtml).toBe('');
  });

  it('guards cross-currency deal amount sync and blocks non-VND quote sales-invoice prefill (#11380)', () => {
    const tagByTestId = (html: string, tag: string, testId: string) =>
      html.match(new RegExp(`<${tag}[^>]*data-testid="${testId}"[^>]*>`))?.[0] ?? '';
    const attrOf = (tagHtml: string, name: string) =>
      tagHtml.match(new RegExp(`\\s${name}="([^"]+)"`))?.[1] ?? null;

    const quoteId = '01900000-0000-7000-8000-000000000501';
    const dealId = '01900000-0000-7000-8000-000000000502';
    const usdQuote: Quote = {
      id: quoteId,
      dealId,
      dealTitle: 'Export Advisory Deal',
      partyId: '01900000-0000-7000-8000-000000000503',
      partyName: 'Northwind Inc.',
      number: 'BG-2026-0500',
      revision: 1,
      revisesId: null,
      status: 'sent',
      expired: false,
      validUntil: '2026-12-31',
      currency: 'USD',
      subtotal: '500.00',
      vatAmount: '0.00',
      total: '500.00',
      lineCount: 1,
      sentAt: '2026-12-01T00:00:00Z',
      sentVia: 'link',
      firstViewedAt: null,
      version: 1,
      createdBy: '01900000-0000-7000-8000-000000000010',
      createdAt: '2026-12-01T00:00:00Z',
      updatedAt: '2026-12-01T00:00:00Z',
      actorOrigin: 'ui',
      tainted: false,
      notes: null,
      terms: null,
      buyer: { name: 'Northwind Inc.', taxCode: null, address: null, email: null },
      lines: [
        {
          lineNo: 1,
          kind: 'item',
          description: 'Advisory retainer',
          unit: 'Month',
          quantity: '1',
          unitPrice: '500.00',
          discountPercent: '0',
          vatRate: '0%',
          amount: '500.00',
          vatAmount: '0.00',
          stockItemId: null,
        },
      ],
      links: [],
    };
    const vndDeal: Deal = {
      id: dealId,
      partyId: '01900000-0000-7000-8000-000000000503',
      partyName: 'Northwind Inc.',
      title: 'Export Advisory Deal',
      amount: '15000000',
      currency: 'VND',
      stageId: '01900000-0000-7000-8000-000000000510',
      stageKind: 'open',
      expectedClose: null,
      ownerUserId: null,
      lostReason: null,
      closedAt: null,
      version: 1,
      canDelete: true,
      followUp: null,
      partyDuplicateOf: null,
      createdAt: '2026-12-01T00:00:00Z',
      updatedAt: '2026-12-01T00:00:00Z',
      actorOrigin: 'ui',
      tainted: false,
      referredByPartyId: null,
      referredByPartyName: null,
      referredByOrigin: 'ui',
      referralWonAt: null,
    };
    const stages: PipelineStage[] = [
      { id: '01900000-0000-7000-8000-000000000510', name: 'Open', kind: 'open', position: 0, winProbability: 20 },
      { id: '01900000-0000-7000-8000-000000000511', name: 'Won', kind: 'won', position: 1, winProbability: 100 },
    ];
    const quoteEnvelope = {
      id: '01900000-0000-7000-8000-000000000520',
      title: 'USD Advisory Agreement',
      status: 'completed',
      sealStatus: 'sealed',
      certificateCode: 'CERT-11380',
      sourceKind: 'crm_quote',
      sourceId: quoteId,
      createdAt: '2026-12-01T08:00:00Z',
    };

    // Pure helpers: refuse cross-currency deal sync and non-VND e-invoice prefill.
    expect(normalizePostSealCurrency(' usd ')).toBe('USD');
    expect(resolvePostSealContractAmount({ obligation: null, quote: usdQuote, order: null })).toEqual({
      amount: '500.00',
      currency: 'USD',
    });
    expect(
      resolvePostSealDealAmountSync({
        deal: vndDeal,
        order: null,
        quote: usdQuote,
        contractAmount: '500.00',
        contractCurrency: 'USD',
      }),
    ).toEqual({
      targetAmount: '500.00',
      targetCurrency: 'USD',
      dealCurrency: 'VND',
      currencyMismatch: true,
      canSync: false,
    });
    expect(
      resolvePostSealDealAmountSync({
        deal: { amount: '300.00', currency: 'USD' },
        order: null,
        quote: usdQuote,
        contractAmount: '500.00',
        contractCurrency: 'USD',
      }),
    ).toEqual({
      targetAmount: '500.00',
      targetCurrency: 'USD',
      dealCurrency: 'USD',
      currencyMismatch: false,
      canSync: true,
    });
    expect(resolveSalesInvoicePrefillPricing({ quote: usdQuote })).toEqual({ amount: null, vatRate: null });
    expect(
      resolvePostSealInvoiceCurrency({
        sourceKind: 'crm_quote',
        order: null,
        quote: usdQuote,
        obligation: null,
      }),
    ).toBe('USD');

    // SSR: sealed sent USD quote on open VND deal blocks invoice prefill and hides deal amount sync checkbox.
    testState.modules = ['sign', 'finance', 'crm'];
    testState.qc.setQueryData(['crm', 'quotes', 'get', { quoteId }], usdQuote);
    testState.qc.setQueryData(['crm', 'deals', 'get', { dealId }], vndDeal);
    testState.qc.setQueryData(['crm', 'pipeline', 'stages', {}], stages);

    const mismatchHtml = renderWithIntl(
      <PostSealBridgeCard slug="acme" envelope={quoteEnvelope} deposit={null} canEdit />,
      'vi',
    );
    const invBtn = tagByTestId(mismatchHtml, 'button', 'post-seal-create-invoice-btn');
    const currencyNoteId = attrOf(tagByTestId(mismatchHtml, 'p', 'post-seal-currency-unsupported-note'), 'id');
    const protoBtn = tagByTestId(mismatchHtml, 'button', 'post-seal-acceptance-protocol-btn');
    const protoNoteId = attrOf(tagByTestId(mismatchHtml, 'p', 'post-seal-protocol-currency-unsupported-note'), 'id');
    expect(invBtn).toMatch(/\sdisabled(=""|\s|>)/);
    expect(currencyNoteId).toMatch(/-currency-unsupported-note$/);
    expect(attrOf(invBtn, 'aria-describedby')).toBe(currencyNoteId);
    expect(protoBtn).toMatch(/\sdisabled(=""|\s|>)/);
    expect(protoNoteId).toMatch(/-protocol-currency-unsupported-note$/);
    expect(attrOf(protoBtn, 'aria-describedby')).toBe(protoNoteId);
    expect(mismatchHtml).toContain('USD');
    expect(mismatchHtml).not.toContain('post-seal-sync-deal-amount-checkbox');
    expect(mismatchHtml).toContain('post-seal-deal-currency-mismatch-note');
    expect(mismatchHtml).toContain('post-seal-win-deal-btn');
    expect(mismatchHtml).not.toContain('500\u00a0₫');
    expect(mismatchHtml).not.toContain('500 ₫');

    // SSR: already-won VND deal with sealed USD quote also refuses retry sync button and shows mismatch note.
    testState.qc.setQueryData(['crm', 'deals', 'get', { dealId }], { ...vndDeal, stageKind: 'won' as const });
    const wonMismatchHtml = renderWithIntl(
      <PostSealBridgeCard slug="acme" envelope={quoteEnvelope} deposit={null} canEdit />,
      'en',
    );
    expect(wonMismatchHtml).toContain('post-seal-deal-already-won');
    expect(wonMismatchHtml).toContain('post-seal-deal-currency-mismatch-note');
    expect(wonMismatchHtml).not.toContain('post-seal-sync-deal-amount-btn');

    // SSR: same-currency USD deal + USD quote still offers amount sync formatted in USD, while invoice remains blocked.
    testState.qc.setQueryData(['crm', 'deals', 'get', { dealId }], {
      ...vndDeal,
      amount: '300.00',
      currency: 'USD',
    });
    const sameUsdHtml = renderWithIntl(
      <PostSealBridgeCard slug="acme" envelope={quoteEnvelope} deposit={null} canEdit />,
      'en',
    );
    expect(sameUsdHtml).toContain('post-seal-sync-deal-amount-checkbox');
    expect(sameUsdHtml).not.toContain('post-seal-deal-currency-mismatch-note');
    expect(sameUsdHtml).toContain(formatMoney('500.00', 'en', 'USD'));
    expect(sameUsdHtml).not.toContain(formatMoney('500.00', 'en', 'VND'));
    expect(tagByTestId(sameUsdHtml, 'button', 'post-seal-create-invoice-btn')).toMatch(/\sdisabled(=""|\s|>)/);

    // SSR: existing sent VND quote on VND deal remains enabled and unchanged.
    const vndQuote: Quote = {
      ...usdQuote,
      currency: 'VND',
      subtotal: '100000',
      vatAmount: '10000',
      total: '110000',
      lines: [{ ...usdQuote.lines[0]!, unitPrice: '100000', vatRate: '10%', amount: '100000', vatAmount: '10000' }],
    };
    testState.qc.setQueryData(['crm', 'quotes', 'get', { quoteId }], vndQuote);
    testState.qc.setQueryData(['crm', 'deals', 'get', { dealId }], vndDeal);
    const vndHtml = renderWithIntl(
      <PostSealBridgeCard slug="acme" envelope={quoteEnvelope} deposit={null} canEdit />,
      'vi',
    );
    expect(tagByTestId(vndHtml, 'button', 'post-seal-create-invoice-btn')).not.toMatch(/\sdisabled(=""|\s|>)/);
    expect(vndHtml).not.toContain('post-seal-currency-unsupported-note');
    expect(tagByTestId(vndHtml, 'button', 'post-seal-acceptance-protocol-btn')).not.toMatch(/\sdisabled(=""|\s|>)/);
    expect(vndHtml).not.toContain('post-seal-protocol-currency-unsupported-note');
    expect(vndHtml).toContain('post-seal-sync-deal-amount-checkbox');
    expect(vndHtml).not.toContain('post-seal-deal-currency-mismatch-note');

    // i18n parity check for new postSealBridge currency keys (zero em/en dashes).
    const viBridge = (catalog('vi').sign as { postSealBridge: Record<string, string> }).postSealBridge;
    const enBridge = (catalog('en').sign as { postSealBridge: Record<string, string> }).postSealBridge;
    for (const key of ['currencyInvoiceUnavailable', 'protocolCurrencyUnavailable', 'dealAmountCurrencyMismatch'] as const) {
      expect(viBridge[key], `vi.${key}`).toBeTruthy();
      expect(enBridge[key], `en.${key}`).toBeTruthy();
      expect(viBridge[key]).not.toMatch(/[\u2013\u2014]/);
      expect(enBridge[key]).not.toMatch(/[\u2013\u2014]/);
    }
  });

  it('guards PostSealBridgeCard against duplicates when state is pending, persisted, expense, or internal (#13039)', () => {
    const tagByTestId = (html: string, tag: string, testId: string) =>
      html.match(new RegExp(`<${tag}[^>]*data-testid="${testId}"[^>]*>`))?.[0] ?? '';
    testState.modules = ['sign', 'finance', 'projects'];
    const standaloneEnv = {
      id: 'env-wave54a',
      title: 'Hợp đồng dịch vụ',
      status: 'completed',
      sealStatus: 'sealed',
      sourceKind: 'standalone',
      sourceId: null,
      createdAt: '2026-12-26T00:00:00.000Z',
    };

    // 1. Fail-closed while post-seal state query is pending (no cached state)
    const pendingHtml = renderWithIntl(
      <PostSealBridgeCard slug="acme" envelope={standaloneEnv} deposit={null} canEdit />,
      'vi',
      { skipPostSealSeed: true },
    );
    expect(tagByTestId(pendingHtml, 'button', 'post-seal-create-invoice-btn')).toMatch(/\sdisabled(=""|\s|>)/);
    expect(tagByTestId(pendingHtml, 'button', 'post-seal-create-project-btn')).toMatch(/\sdisabled(=""|\s|>)/);

    // 2. Persisted salesInvoiceDraftId and projectId disable duplicate creation and render links + reset actions
    testState.qc.setQueryData(['sign', 'post-seal-state', standaloneEnv.id], {
      state: {
        envelopeId: standaloneEnv.id,
        contractDirection: 'revenue',
        salesInvoiceDraftId: 'draft-123',
        expenseBillRefId: null,
        projectId: 'proj-456',
        crmSyncedAt: null,
        opsStatus: 'pending',
        updatedBy: 'user-1',
        updatedAt: '2026-12-26T01:00:00.000Z',
        persisted: true,
      },
    });
    const persistedHtml = renderWithIntl(
      <PostSealBridgeCard slug="acme" envelope={standaloneEnv} deposit={null} canEdit />,
      'vi',
    );
    expect(tagByTestId(persistedHtml, 'button', 'post-seal-create-invoice-btn')).toMatch(/\sdisabled(=""|\s|>)/);
    expect(tagByTestId(persistedHtml, 'button', 'post-seal-create-project-btn')).toMatch(/\sdisabled(=""|\s|>)/);
    expect(persistedHtml).toContain('post-seal-invoice-link-box');
    expect(persistedHtml).toContain('post-seal-reset-invoice-btn');
    expect(persistedHtml).toContain('post-seal-project-link-box');
    expect(persistedHtml).toContain('post-seal-reset-project-btn');

    // 3. Expense switches to AP Payable prefill card (#13040) while internal disables sales e-invoice button with hint
    testState.qc.setQueryData(['sign', 'post-seal-state', standaloneEnv.id], {
      state: {
        envelopeId: standaloneEnv.id,
        contractDirection: 'expense',
        salesInvoiceDraftId: null,
        expenseBillRefId: null,
        projectId: null,
        crmSyncedAt: null,
        opsStatus: 'pending',
        updatedBy: 'user-1',
        updatedAt: '2026-12-26T01:00:00.000Z',
        persisted: true,
      },
    });
    const expenseHtml = renderWithIntl(
      <PostSealBridgeCard slug="acme" envelope={standaloneEnv} deposit={null} canEdit />,
      'vi',
    );
    expect(expenseHtml).not.toContain('post-seal-create-invoice-btn');
    expect(expenseHtml).toContain('post-seal-expense-card');

    testState.qc.setQueryData(['sign', 'post-seal-state', standaloneEnv.id], {
      state: {
        envelopeId: standaloneEnv.id,
        contractDirection: 'internal',
        salesInvoiceDraftId: null,
        expenseBillRefId: null,
        projectId: null,
        crmSyncedAt: null,
        opsStatus: 'pending',
        updatedBy: 'user-1',
        updatedAt: '2026-12-26T01:00:00.000Z',
        persisted: true,
      },
    });
    const internalHtml = renderWithIntl(
      <PostSealBridgeCard slug="acme" envelope={standaloneEnv} deposit={null} canEdit />,
      'vi',
    );
    expect(tagByTestId(internalHtml, 'button', 'post-seal-create-invoice-btn')).toMatch(/\sdisabled(=""|\s|>)/);
    expect(internalHtml).toContain('post-seal-expense-finance-hint');
  });
});
