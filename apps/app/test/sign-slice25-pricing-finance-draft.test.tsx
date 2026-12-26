// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR tests for eSign Slice 25 (#7787):
//   - Pure pricing-table-to-Finance draft line mapping (decimal.js, VAT rate mapping, strict zEInvoiceDraftSave validation)
//   - Pre-Slice-25 backward compatibility when addons were omitted from serialized JSON
//   - PostSealBridgeCard pricing table handoff gating, confidentiality exclusion, and CRM deduplication preservation
//   - VI/EN i18n catalog completeness and zero em/en dashes
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  serializeSignPricingTableComputed,
  zEInvoiceDraftSave,
  type SignPricingTableComputed,
} from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';
import { catalog } from '../src/i18n/runtime.ts';
import {
  buildPricingTableEInvoiceDraftSaveInput,
  buildPricingTableEInvoiceLines,
  computeRemainingReceivable,
  computeSuggestedDueDateIso,
  extractSignedPricingTable,
  formatEInvoiceDecimal,
  mapPricingVatRateToEInvoice,
} from '../src/lib/sign-pricing-invoice.ts';

const testState = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  modules: ['sign', 'finance', 'crm'] as string[],
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: testState.modules }),
}));

vi.mock('../src/lib/org-modules.ts', async () => {
  const actual = await vi.importActual<typeof import('../src/lib/org-modules.ts')>('../src/lib/org-modules.ts');
  return {
    ...actual,
    installedModules: () => testState.modules,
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

const { PostSealBridgeCard } = await import('../src/components/sign/post-seal-bridge-card.tsx');

const SAMPLE_PRICING: SignPricingTableComputed = {
  packageId: 'pro',
  packageName: 'Goi Chuyen nghiep',
  packagePrice: '10000000',
  addons: [
    {
      id: 'addon_training',
      name: 'Dao tao truc tiep',
      qty: 2,
      unitPrice: '1500000',
      lineTotal: '3000000',
    },
    {
      id: 'addon_sla',
      name: 'Ho tro 24/7',
      qty: 1,
      unitPrice: '1000000',
      lineTotal: '1000000',
    },
  ],
  currency: 'VND',
  subtotal: '14000000',
  vatRate: '8',
  vatAmount: '1120000',
  grandTotal: '15120000',
  summaryText: 'Goi Chuyen nghiep: 10,000,000 VND | Total: 15,120,000 VND',
};

function renderWithCatalog(node: React.ReactElement, locale: 'vi' | 'en' = 'vi') {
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
  return renderToStaticMarkup(
    <QueryClientProvider client={testState.qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  testState.modules = ['sign', 'finance', 'crm'];
  testState.qc.clear();
});

afterEach(() => {
  testState.qc.clear();
  vi.restoreAllMocks();
});

describe('sign-pricing-invoice pure helpers (#7787)', () => {
  it('maps pricing table VAT rates and formats clean decimal strings via decimal.js', () => {
    expect(mapPricingVatRateToEInvoice('0')).toBe('0%');
    expect(mapPricingVatRateToEInvoice('5')).toBe('5%');
    expect(mapPricingVatRateToEInvoice('8')).toBe('8%');
    expect(mapPricingVatRateToEInvoice('10')).toBe('10%');
    expect(mapPricingVatRateToEInvoice('8.00')).toBe('8%');
    expect(mapPricingVatRateToEInvoice('7.5')).toBe('KHAC:7.5%');
    expect(mapPricingVatRateToEInvoice('invalid')).toBe('10%');

    expect(formatEInvoiceDecimal('10000000.0000')).toBe('10000000');
    expect(formatEInvoiceDecimal('12500.5000')).toBe('12500.5');
    expect(formatEInvoiceDecimal(2, 0)).toBe('2');
    expect(formatEInvoiceDecimal('-5')).toBe('0');
  });

  it('maps chosen package and every chosen add-on into strict zEInvoiceDraftSave payload without totals', () => {
    const lines = buildPricingTableEInvoiceLines(SAMPLE_PRICING, {
      packageUnit: 'Goi',
      addonUnit: 'Lan',
    });
    expect(lines).toEqual([
      {
        description: 'Goi Chuyen nghiep',
        unit: 'Goi',
        quantity: '1',
        unitPrice: '10000000',
        vatRate: '8%',
      },
      {
        description: 'Dao tao truc tiep',
        unit: 'Lan',
        quantity: '2',
        unitPrice: '1500000',
        vatRate: '8%',
      },
      {
        description: 'Ho tro 24/7',
        unit: 'Lan',
        quantity: '1',
        unitPrice: '1000000',
        vatRate: '8%',
      },
    ]);

    const payload = buildPricingTableEInvoiceDraftSaveInput({
      computed: SAMPLE_PRICING,
      seriesId: '01900000-0000-7000-8000-000000000901',
      legalEntityId: '01900000-0000-7000-8000-000000000902',
      buyerName: 'Cong ty TNHH Minh Anh',
      buyerTaxCode: '0312345678',
      date: '2026-12-09',
    });
    expect(zEInvoiceDraftSave.safeParse(payload).success).toBe(true);
    expect('subtotal' in payload).toBe(false);
    expect('vatAmount' in payload).toBe(false);
    expect('total' in payload).toBe(false);
    expect(payload.buyer.kind).toBe('business');
    expect(payload.lines).toHaveLength(3);
  });

  it('falls back gracefully for pre-Slice-25 envelopes without serialized addons', () => {
    const legacyComputed: SignPricingTableComputed = {
      ...SAMPLE_PRICING,
      addons: [],
      subtotal: '12500000',
      vatRate: '10',
      vatAmount: '1250000',
      grandTotal: '13750000',
    };
    const lines = buildPricingTableEInvoiceLines(legacyComputed, {
      packageUnit: 'Goi',
      preSlice25AddonFallback: 'Tien ich bo sung',
    });
    expect(lines).toEqual([
      {
        description: 'Goi Chuyen nghiep',
        unit: 'Goi',
        quantity: '1',
        unitPrice: '10000000',
        vatRate: '10%',
      },
      {
        description: 'Tien ich bo sung',
        unit: 'Goi',
        quantity: '1',
        unitPrice: '2500000',
        vatRate: '10%',
      },
    ]);
  });

  it('reconciles remainder line when addons are partially truncated at the 1200-char cap so sum(lines) === subtotal', () => {
    const truncatedComputed: SignPricingTableComputed = {
      ...SAMPLE_PRICING,
      packagePrice: '10000000',
      // Only 1 of the original add-ons fit inside the 1200-char storage cap (3,000,000 VND),
      // while subtotal still reflects all selected add-ons (16,500,000 VND -> 3,500,000 VND remainder).
      addons: [
        {
          id: 'addon_training',
          name: 'Dao tao truc tiep',
          qty: 2,
          unitPrice: '1500000',
          lineTotal: '3000000',
        },
      ],
      subtotal: '16500000',
      vatRate: '10',
      vatAmount: '1650000',
      grandTotal: '18150000',
    };

    const lines = buildPricingTableEInvoiceLines(truncatedComputed, {
      packageUnit: 'Goi',
      addonUnit: 'Lan',
      preSlice25AddonFallback: 'Tien ich bo sung con lai',
    });

    expect(lines).toEqual([
      {
        description: 'Goi Chuyen nghiep',
        unit: 'Goi',
        quantity: '1',
        unitPrice: '10000000',
        vatRate: '10%',
      },
      {
        description: 'Dao tao truc tiep',
        unit: 'Lan',
        quantity: '2',
        unitPrice: '1500000',
        vatRate: '10%',
      },
      {
        description: 'Tien ich bo sung con lai',
        unit: 'Goi',
        quantity: '1',
        unitPrice: '3500000',
        vatRate: '10%',
      },
    ]);

    const sumLines = lines.reduce(
      (acc, line) => acc.plus(new Decimal(line.unitPrice).times(line.quantity)),
      new Decimal(0),
    );
    expect(sumLines.toFixed(0)).toBe(truncatedComputed.subtotal);
  });

  it('emits individual multi-select packages and applies discountPercent reconciled to netSubtotal (#10562)', () => {
    const multiDiscounted: SignPricingTableComputed = {
      selectionMode: 'multi',
      packageId: 'core',
      packageName: 'Core Setup + Priority Support',
      packagePrice: '12000000',
      packages: [
        { id: 'core', name: 'Core Setup', unitPrice: '10000000', unitLabel: 'goi', optional: false },
        { id: 'support', name: 'Priority Support', unitPrice: '2000000', unitLabel: 'thang', optional: true },
      ],
      addons: [
        {
          id: 'seats',
          name: 'Extra User',
          unitLabel: 'user',
          qty: 2,
          unitPrice: '1000000',
          lineTotal: '2000000',
        },
      ],
      currency: 'VND',
      subtotal: '14000000',
      discountPercent: '10',
      discountAmount: '1400000',
      netSubtotal: '12600000',
      vatRate: '10',
      vatAmount: '1260000',
      grandTotal: '13860000',
      summaryText: 'Core Setup + Priority Support | Total: 13,860,000 VND',
    };

    const lines = buildPricingTableEInvoiceLines(multiDiscounted);
    expect(lines).toEqual([
      { description: 'Core Setup', unit: 'goi', quantity: '1', unitPrice: '9000000', vatRate: '10%' },
      { description: 'Priority Support', unit: 'thang', quantity: '1', unitPrice: '1800000', vatRate: '10%' },
      { description: 'Extra User', unit: 'user', quantity: '2', unitPrice: '900000', vatRate: '10%' },
    ]);

    const sumLines = lines.reduce(
      (acc, line) => acc.plus(new Decimal(line.unitPrice).times(line.quantity)),
      new Decimal(0),
    );
    expect(sumLines.toFixed(0)).toBe('12600000');
    const vat = sumLines.times('10').div(100).toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
    expect(sumLines.plus(vat).toFixed(0)).toBe(multiDiscounted.grandTotal);

    const payload = buildPricingTableEInvoiceDraftSaveInput({
      computed: multiDiscounted,
      seriesId: '01900000-0000-7000-8000-000000000901',
      legalEntityId: '01900000-0000-7000-8000-000000000902',
      buyerName: 'Cong ty TNHH Minh Anh',
      buyerTaxCode: '0312345678',
      date: '2026-12-20',
    });
    expect(zEInvoiceDraftSave.safeParse(payload).success).toBe(true);
  });

  it('skips spurious 0-VND package line on multi-select 0-package add-on-only selection and reconciles odd rounding (#10562)', () => {
    const addonOnlyMulti: SignPricingTableComputed = {
      selectionMode: 'multi',
      packageId: '',
      packageName: '',
      packagePrice: '0',
      packages: [],
      addons: [
        {
          id: 'audit',
          name: 'SEO Audit',
          unitLabel: 'lan',
          qty: 3,
          unitPrice: '333333',
          lineTotal: '999999',
        },
      ],
      currency: 'VND',
      subtotal: '999999',
      discountPercent: '10',
      discountAmount: '100000',
      netSubtotal: '899999',
      vatRate: '8',
      vatAmount: '72000',
      grandTotal: '971999',
      summaryText: 'SEO Audit | Total: 971,999 VND',
    };

    const lines = buildPricingTableEInvoiceLines(addonOnlyMulti);
    expect(lines.some((line) => line.description === 'Gói dịch vụ')).toBe(false);
    expect(lines.every((line) => new Decimal(line.unitPrice).gte(0))).toBe(true);
    const sumLines = lines.reduce(
      (acc, line) => acc.plus(new Decimal(line.unitPrice).times(line.quantity)),
      new Decimal(0),
    );
    expect(sumLines.toFixed(0)).toBe('899999');
  });

  it('reconciles multi-select discounted envelope with odd VND rounding and high-qty add-on splits via decimal.js (#10562)', () => {
    const oddDiscounted: SignPricingTableComputed = {
      selectionMode: 'multi',
      packageId: 'p1',
      packageName: 'P1 + P2 + P3',
      packagePrice: '300009',
      packages: [
        { id: 'p1', name: 'P1', unitPrice: '100003' },
        { id: 'p2', name: 'P2', unitPrice: '100003' },
        { id: 'p3', name: 'P3', unitPrice: '100003' },
      ],
      addons: [],
      currency: 'VND',
      subtotal: '300009',
      discountPercent: '15',
      discountAmount: '45001',
      netSubtotal: '255008',
      vatRate: '10',
      vatAmount: '25501',
      grandTotal: '280509',
      summaryText: 'P1 + P2 + P3 | Total: 280,509 VND',
    };

    const lines = buildPricingTableEInvoiceLines(oddDiscounted);
    expect(lines).toHaveLength(3);
    const sumLines = lines.reduce(
      (acc, line) => acc.plus(new Decimal(line.unitPrice).times(line.quantity)),
      new Decimal(0),
    );
    expect(sumLines.toFixed(0)).toBe('255008');

    // High-quantity 0-package add-on-only 50% discount: 999 x 101 = 100,899 -> 50% netSubtotal = 50,449
    const highQtyAddon: SignPricingTableComputed = {
      selectionMode: 'multi',
      packageId: '',
      packageName: '',
      packagePrice: '0',
      packages: [],
      addons: [
        {
          id: 'sms',
          name: 'SMS Pack',
          qty: 999,
          unitPrice: '101',
          lineTotal: '100899',
        },
      ],
      currency: 'VND',
      subtotal: '100899',
      discountPercent: '50',
      discountAmount: '50450',
      netSubtotal: '50449',
      vatRate: '10',
      vatAmount: '5045',
      grandTotal: '55494',
      summaryText: 'SMS Pack | Total: 55,494 VND',
    };
    const highQtyLines = buildPricingTableEInvoiceLines(highQtyAddon);
    expect(highQtyLines.every((line) => new Decimal(line.unitPrice).gte(0))).toBe(true);
    const highQtySum = highQtyLines.reduce(
      (acc, line) => acc.plus(new Decimal(line.unitPrice).times(line.quantity)),
      new Decimal(0),
    );
    expect(highQtySum.toFixed(0)).toBe('50449');
  });

  it('computes remaining receivable and suggested due date deterministically', () => {
    expect(computeRemainingReceivable('15120000', '4536000')).toBe('10584000');
    expect(computeRemainingReceivable('5000000', '6000000')).toBe('0');
    expect(computeRemainingReceivable('5000000', null)).toBe('5000000');
    expect(computeSuggestedDueDateIso('2026-12-01T10:00:00Z', 7)).toBe('2026-12-08');
    expect(computeSuggestedDueDateIso('2026-12-01T10:00:00Z', null)).toBeNull();
  });

  it('extracts signed pricing table from envelope fields', () => {
    const serialized = serializeSignPricingTableComputed(SAMPLE_PRICING);
    const extracted = extractSignedPricingTable([
      { fieldType: 'text', valueText: 'hello' },
      { fieldType: 'pricing_table', valueText: serialized },
    ]);
    expect(extracted?.packageId).toBe('pro');
    expect(extracted?.addons).toHaveLength(2);
  });
});

describe('PostSealBridgeCard Slice 25 SSR & i18n (#7787)', () => {
  it('shows 1-click pricing invoice button on sealed non-CRM envelopes, hides confidential kinds, and keeps CRM dedup', () => {
    const serialized = serializeSignPricingTableComputed(SAMPLE_PRICING);
    const fields = [{ fieldType: 'pricing_table', valueText: serialized }];

    const standaloneHtml = renderWithCatalog(
      <PostSealBridgeCard
        slug="acme"
        envelope={{
          id: '01900000-0000-7000-8000-000000000801',
          title: 'Bao gia dich vu Slice 25',
          status: 'completed',
          sealStatus: 'sealed',
          sourceKind: 'standalone',
          sourceId: null,
          createdAt: '2026-12-09T08:00:00Z',
        }}
        deposit={null}
        fields={fields}
        canEdit
      />,
      'vi',
    );
    expect(standaloneHtml).toContain('Xem &amp; tạo nháp hóa đơn từ bảng giá');
    expect(standaloneHtml).toContain('post-seal-contract-total');
    expect(standaloneHtml).toMatch(/15[.,]120[.,]000/);

    const enHtml = renderWithCatalog(
      <PostSealBridgeCard
        slug="acme"
        envelope={{
          id: '01900000-0000-7000-8000-000000000801',
          title: 'Service quote Slice 25',
          status: 'completed',
          sealStatus: 'sealed',
          sourceKind: 'standalone',
          sourceId: null,
          createdAt: '2026-12-09T08:00:00Z',
        }}
        deposit={null}
        fields={fields}
        canEdit
      />,
      'en',
    );
    expect(enHtml).toContain('Review &amp; create draft invoice from pricing');

    // Confidential kinds MUST remain strictly hidden even if pricing_table field is passed.
    for (const sourceKind of ['hr_contract', 'meeting_minutes'] as const) {
      const hiddenHtml = renderWithCatalog(
        <PostSealBridgeCard
          slug="acme"
          envelope={{
            id: '01900000-0000-7000-8000-000000000802',
            title: 'Confidential doc',
            status: 'completed',
            sealStatus: 'sealed',
            sourceKind,
            sourceId: null,
            createdAt: '2026-12-09T08:00:00Z',
          }}
          deposit={null}
          fields={fields}
          canEdit
        />,
        'vi',
      );
      expect(hiddenHtml, sourceKind).toBe('');
    }

    // CRM-linked envelopes MUST keep the existing order deduplication flow (not the standalone pricing dialog).
    const crmHtml = renderWithCatalog(
      <PostSealBridgeCard
        slug="acme"
        envelope={{
          id: '01900000-0000-7000-8000-000000000803',
          title: 'CRM order envelope',
          status: 'completed',
          sealStatus: 'sealed',
          sourceKind: 'crm_order',
          sourceId: '01900000-0000-7000-8000-000000000804',
          createdAt: '2026-12-09T08:00:00Z',
        }}
        deposit={null}
        fields={fields}
        canEdit
      />,
      'vi',
    );
    expect(crmHtml).toContain('Tạo hóa đơn bán nháp');
    expect(crmHtml).not.toContain('Xem &amp; tạo nháp hóa đơn từ bảng giá');
  });

  it('has matching VI/EN postSealBridge Slice 25 keys with zero em/en dashes', () => {
    const viSign = (catalog('vi').sign as unknown as Record<string, Record<string, string>>).postSealBridge!;
    const enSign = (catalog('en').sign as unknown as Record<string, Record<string, string>>).postSealBridge!;
    const keys = [
      'pricingOpenDialogButton',
      'pricingDialogTitle',
      'pricingDialogSubtitle',
      'pricingConfirmSaveButton',
      'pricingDraftCreatedToast',
      'pricingPaymentMemoTitle',
      'pricingVyMemoButton',
      'pricingNoSeriesHint',
    ];
    for (const key of keys) {
      expect(viSign[key], `vi.${key}`).toBeTruthy();
      expect(enSign[key], `en.${key}`).toBeTruthy();
      expect(viSign[key]).not.toMatch(/[\u2013\u2014]/);
      expect(enSign[key]).not.toMatch(/[\u2013\u2014]/);
    }
  });
});
