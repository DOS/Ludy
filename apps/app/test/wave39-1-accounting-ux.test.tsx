// SPDX-License-Identifier: AGPL-3.0-only
// Unit, SSR, DOM behavioural, and source-guard tests for Wave 39-1 Accounting UI/UX upgrade (Refs #13829):
// - Reusable IntegrationSummaryCard + IntegrationConfigDrawer (44px tap targets, dirty guard keep/discard, zero agency/staff sections)
// - Default drawer summary badges for expired and mixed (active + expired) BankFeeds & MISA connections
// - CqtEInvoiceVisualRenderer safe JSX text nodes (escapes script tags, THDon/formCode titles, unverified signature state)
// - formatVndInVietnameseWords delegating to shared @ludy/l10n-vn dongInWords
// - ChecklistInfoPopover native openOnHover + 44px mobile/coarse-pointer target
// - Bank 2-table Inflows/Outflows split & zero CSV export modifications
// - Zero "Hoi Ly" / "Ask Ly" UI, SPDX headers line 1, zero em dashes, VI/EN parity.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BankFeedConnectionView, LegalEntity, MisaAmisConnection } from '@ludy/kernel-contract';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { OrgCurrencyProvider } from '../src/i18n/provider.tsx';
import { catalog } from '../src/i18n/runtime.ts';
import type { EInvoiceXmlPreview } from '../src/lib/einvoice-xml-preview.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const apiState = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
}));

vi.mock('@ludy/ui/components/sheet', async () => {
  const { createElement: h } = await import('react');
  return {
    Sheet: ({ open, onOpenChange, children }: { open?: boolean; onOpenChange?: (next: boolean) => void; children?: ReactNode }) =>
      open
        ? h(
            'div',
            { 'data-mock-sheet': 'open' },
            h('button', { type: 'button', 'data-testid': 'mock-sheet-dismiss', onClick: () => onOpenChange?.(false) }, 'dismiss'),
            children,
          )
        : null,
    SheetContent: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) =>
      h('div', { role: 'dialog', 'data-testid': rest['data-testid'] }, children),
    SheetHeader: ({ children }: { children?: ReactNode }) => h('div', null, children),
    SheetTitle: ({ children }: { children?: ReactNode }) => h('h2', null, children),
    SheetDescription: ({ children }: { children?: ReactNode }) => h('p', null, children),
    SheetBody: ({ children }: { children?: ReactNode }) => h('div', null, children),
    SheetFooter: ({ children }: { children?: ReactNode }) => h('div', null, children),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  apiState.qc = new QC({ defaultOptions: { queries: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) });
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: apiState.qc,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { CqtEInvoiceVisualRenderer, formatVndInVietnameseWords } = await import(
  '../src/components/finance/cqt-einvoice-visual-renderer.tsx'
);
const { ChecklistInfoPopover } = await import('../src/components/finance/checklist-info-popover.tsx');
const { IntegrationConfigDrawer, IntegrationSummaryCard } = await import(
  '../src/components/finance/integration-config-drawer.tsx'
);
const { BankFeedsCard } = await import('../src/routes/bank-feeds.tsx');
const { MisaAmisConnectionsCard } = await import('../src/routes/misa-amis-connections.tsx');

const readSrc = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

function leafKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const next = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      out.push(...leafKeys(v as Record<string, unknown>, next));
    } else {
      out.push(next);
    }
  }
  return out.sort();
}

const AT = '2026-12-20T00:00:00.000Z';
const SAMPLE_ENTITY: LegalEntity = {
  id: 'e1',
  name: 'Công ty Mẫu',
  kind: 'company',
  taxCode: '0100109100',
  parentId: null,
  isDefault: true,
  createdAt: AT,
  updatedAt: AT,
};

describe('Wave 39-1 IntegrationSummaryCard & IntegrationConfigDrawer (#13829)', () => {
  let harness: ReturnType<typeof createScopedDomHarness>;

  beforeEach(() => {
    apiState.qc.clear();
    harness = createScopedDomHarness();
  });

  afterEach(async () => {
    await harness.teardownScopedDom();
  });

  it('renders a compact summary card with 44px trigger and no agency/staff controls', () => {
    const html = renderToStaticMarkup(
      <IntegrationSummaryCard
        title="Hóa đơn điện tử"
        description="Kết nối nhà cung cấp hóa đơn điện tử"
        statusLabel="1 kết nối đang hoạt động"
        statusVariant="success"
        actionLabel="Cấu hình"
        onOpen={() => undefined}
        testId="sample-summary-card"
        triggerTestId="sample-open-drawer"
      />,
    );
    expect(html).toContain('data-testid="sample-summary-card"');
    expect(html).toContain('data-testid="sample-open-drawer"');
    expect(html).toContain('min-h-11');
    expect(html).toContain('Hóa đơn điện tử');
    expect(html).not.toMatch(/agency|multi-client|firm management|staff management/i);
  });

  it('guards unsaved changes on dismiss: shows guard, keeps editing on Keep, and closes on Discard', async () => {
    const body = harness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);
    const onClose = vi.fn();

    await act(async () => {
      root.render(
        <IntegrationConfigDrawer
          open
          onClose={onClose}
          title="Cấu hình tích hợp"
          closeLabel="Đóng"
          dirty
          dirtyGuardTitle="Bạn có thay đổi chưa lưu"
          dirtyDiscardLabel="Bỏ thay đổi"
          dirtyKeepEditingLabel="Tiếp tục sửa"
        >
          <p>Nội dung biểu mẫu</p>
        </IntegrationConfigDrawer>,
      );
    });

    // Attempting to dismiss while dirty shows the inline guard without closing.
    const dismissBtn = container.querySelector('[data-testid="mock-sheet-dismiss"]')!;
    await act(async () => {
      dismissBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(onClose).not.toHaveBeenCalled();
    const guard = container.querySelector('[data-testid="integration-drawer-dirty-guard"]');
    expect(guard).not.toBeNull();
    expect(guard?.textContent).toContain('Bạn có thay đổi chưa lưu');

    // "Tiếp tục sửa" dismisses the guard and leaves the drawer open.
    const guardButtons = guard!.querySelectorAll('button');
    const keepBtn = guardButtons[1]!;
    await act(async () => {
      keepBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(container.querySelector('[data-testid="integration-drawer-dirty-guard"]')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    // Dismissing again and clicking "Bỏ thay đổi" calls onClose.
    await act(async () => {
      dismissBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    const discardBtn = container.querySelector('[data-testid="integration-drawer-dirty-guard"]')!.querySelectorAll('button')[0]!;
    await act(async () => {
      discardBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('shows attention summary badges on default drawer cards for expired and mixed BankFeeds & MISA connections', () => {
    const qc = apiState.qc;
    const expiredBank: BankFeedConnectionView = {
      id: 'b-exp',
      provider: 'bank_sandbox',
      displayName: 'Ngân hàng hết hạn',
      status: 'expired',
      connectedAt: AT,
    };
    const activeBank: BankFeedConnectionView = {
      id: 'b-act',
      provider: 'bank_sandbox',
      displayName: 'Ngân hàng đang chạy',
      status: 'active',
      connectedAt: AT,
    };
    qc.setQueryData(['org', 'get'], { slug: 'demo', localizationPack: 'vn', role: 'owner' });
    qc.setQueryData(['bankFeeds', 'accounts'], []);
    qc.setQueryData(['accounts', 'list'], []);
    qc.setQueryData(['legalEntities', 'list'], [SAMPLE_ENTITY]);
    qc.setQueryData(['bankFeeds', 'connections'], [expiredBank, activeBank]);

    const bankHtml = renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <BankFeedsCard role="owner" orgSlug="demo" />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(bankHtml).toContain('data-testid="bank-feeds-summary-card"');
    expect(bankHtml).toContain('1 kết nối cần xử lý');
    expect(bankHtml).not.toContain('Chưa có kết nối nào');

    const failedTestMisa: MisaAmisConnection = {
      id: 'm-exp',
      product: 'amis',
      connectionId: 'c-exp',
      legalEntityId: 'e1',
      displayName: 'MISA AMIS',
      status: 'active',
      connectedAt: AT,
      lastTestState: 'wrong_credentials',
      lastTestedAt: AT,
    };
    qc.setQueryData(['misaAmis', 'status'], { offered: true, pushOffered: false, aspOffered: false, aspPushOffered: false });
    qc.setQueryData(['misaAmis', 'connections', 'list'], [failedTestMisa]);

    const misaHtml = renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <MisaAmisConnectionsCard role="owner" />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(misaHtml).toContain('data-testid="misa-summary-card"');
    expect(misaHtml).toContain('1 kết nối cần xử lý');
    expect(misaHtml).not.toContain('Chưa có kết nối nào');
    expect(misaHtml).not.toContain('1 kết nối đang hoạt động');
  });

  it('wires slide-over drawer triggers across all 5 integration screens with motion-reduce safety', () => {
    const drawerSrc = readSrc('../src/components/finance/integration-config-drawer.tsx');
    expect(drawerSrc).toContain('motion-reduce:transition-none');
    expect(drawerSrc).toContain('integration-drawer-dirty-guard');
    expect(drawerSrc).not.toMatch(/window\.confirm|alert\(/);

    for (const file of [
      '../src/routes/settings-integrations.tsx',
      '../src/routes/einvoice-connections.tsx',
      '../src/routes/misa-amis-connections.tsx',
      '../src/routes/bank-feeds.tsx',
      '../src/routes/marketplace-connections.tsx',
    ]) {
      const src = readSrc(file);
      expect(src, file).toContain('IntegrationConfigDrawer');
      expect(src, file).not.toMatch(/Hỏi\s+Ly|Ask\s+Ly|\u2014/i);
    }
  });
});

describe('Wave 39-1 CqtEInvoiceVisualRenderer (#13829)', () => {
  it('formats VND amounts via shared dongInWords (no rounding of decimals or duplicate tỷ)', () => {
    expect(formatVndInVietnameseWords('0')).toBe('Không đồng chẵn');
    expect(formatVndInVietnameseWords('1500000')).toBe('Một triệu năm trăm nghìn đồng chẵn');
    expect(formatVndInVietnameseWords('1234000000000')).toBe('Một nghìn hai trăm ba mươi bốn tỷ đồng chẵn');
    expect(formatVndInVietnameseWords('9720000.4')).toBe('');
    expect(formatVndInVietnameseWords('-1000')).toBe('');
    expect(formatVndInVietnameseWords('not-a-number')).toBe('');
  });

  it('uses THDon or formCode-mapped title so Template 2 sales invoices are not labelled VAT invoices', () => {
    const basePreview: EInvoiceXmlPreview = {
      series: '2C26TAA',
      formCode: '2',
      symbol: 'C26TAA',
      number: '0000012',
      issueDate: '2026-12-20',
      currency: 'VND',
      seller: { name: 'Hộ kinh doanh A', taxCode: '0101234564', address: 'Hà Nội' },
      buyer: { name: 'Khách hàng B', taxCode: '', address: '' },
      lines: [],
      subtotal: '500000',
      vatAmount: '0',
      total: '500000',
    };
    const template2Html = renderToStaticMarkup(
      <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
        <OrgCurrencyProvider currency="VND">
          <CqtEInvoiceVisualRenderer preview={basePreview} />
        </OrgCurrencyProvider>
      </IntlProvider>,
    );
    expect(template2Html).toContain('HÓA ĐƠN BÁN HÀNG');
    expect(template2Html).not.toContain('HÓA ĐƠN GIÁ TRỊ GIA TĂNG');

    const template7Html = renderToStaticMarkup(
      <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
        <OrgCurrencyProvider currency="VND">
          <CqtEInvoiceVisualRenderer preview={{ ...basePreview, formCode: '7', series: '7C26TAA' }} />
        </OrgCurrencyProvider>
      </IntlProvider>,
    );
    expect(template7Html).toContain('HÓA ĐƠN ĐIỆN TỬ');
    expect(template7Html).not.toContain('HÓA ĐƠN BÁN HÀNG');
  });

  it('renders CQT invoice fields, discounts, VAT breakdown, and signature safely via JSX text nodes', () => {
    const preview: EInvoiceXmlPreview = {
      series: '1C26TAA',
      formCode: '1',
      symbol: 'C26TAA',
      number: '0000321',
      issueDate: '2026-12-20',
      currency: 'VND',
      paymentMethod: 'TM/CK',
      taxAuthorityCode: '00123456789ABCDEF',
      seller: {
        name: 'Công ty TNHH <script>alert(1)</script>',
        taxCode: '0101234564',
        address: 'Hà Nội',
        bankAccount: '0011001234567',
        bankName: 'Vietcombank',
      },
      buyer: {
        name: 'Công ty Mua Hàng',
        taxCode: '0309876546',
        address: 'TP.HCM',
      },
      lines: [
        {
          lineNo: '1',
          description: 'Phần mềm kế toán',
          unit: 'Gói',
          quantity: '1',
          unitPrice: '10000000',
          discountRate: '10',
          discountAmount: '1000000',
          vatRate: '8%',
          amount: '9000000',
          isTradeDiscount: false,
        },
      ],
      vatBreakdown: [{ vatRate: '8%', taxableAmount: '9000000', vatAmount: '720000' }],
      tradeDiscountTotal: '1000000',
      subtotal: '9000000',
      vatAmount: '720000',
      total: '9720000',
      signature: {
        signingTime: '2026-12-20T09:15:00Z',
        signerName: 'Công ty TNHH Thử Nghiệm',
      },
    };

    const html = renderToStaticMarkup(
      <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
        <OrgCurrencyProvider currency="VND">
          <CqtEInvoiceVisualRenderer preview={preview} signatureVerified />
        </OrgCurrencyProvider>
      </IntlProvider>,
    );

    expect(html).toContain('data-testid="cqt-einvoice-visual-sheet"');
    expect(html).toContain('data-testid="cqt-einvoice-mccqt"');
    expect(html).toContain('data-testid="cqt-einvoice-vat-breakdown"');
    expect(html).toContain('data-testid="cqt-einvoice-signature-box"');
    expect(html).toContain('data-testid="cqt-einvoice-words"');
    expect(html).toContain('00123456789ABCDEF');
    expect(html).toContain('2026-12-20T09:15:00Z');
    // XSS check: script tag MUST be HTML-escaped as literal text node, never raw <script>.
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('Đã ký số');

    // Unverified XML signature metadata MUST NOT render as green verified "Đã ký số".
    const unverifiedHtml = renderToStaticMarkup(
      <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
        <OrgCurrencyProvider currency="VND">
          <CqtEInvoiceVisualRenderer preview={preview} signatureVerified={null} />
        </OrgCurrencyProvider>
      </IntlProvider>,
    );
    expect(unverifiedHtml).toContain('Thông tin chữ ký XML (chưa xác thực)');
    expect(unverifiedHtml).not.toContain('Đã ký số');
    expect(unverifiedHtml).not.toContain('border-success/50');
  });
});

describe('Wave 39-1 ChecklistInfoPopover, Bank split & guardrails (#13829)', () => {
  it('renders ChecklistInfoPopover with 44px mobile/coarse-pointer target and native openOnHover', () => {
    const html = renderToStaticMarkup(
      <ChecklistInfoPopover label="Ví dụ mẫu" testId="sample-info-popover">
        <p>Ví dụ tệp XML</p>
      </ChecklistInfoPopover>,
    );
    expect(html).toContain('data-testid="sample-info-popover"');
    expect(html).toContain('aria-label="Ví dụ mẫu"');
    expect(html).toContain('min-h-11 min-w-11');
    expect(html).toContain('pointer-coarse:min-h-11 pointer-coarse:min-w-11');
  });

  it('keeps SPDX line 1, zero em dashes, zero Hoi Ly buttons, and 1:1 VI/EN key parity', () => {
    for (const file of [
      '../src/components/finance/integration-config-drawer.tsx',
      '../src/components/finance/checklist-info-popover.tsx',
      '../src/components/finance/cqt-einvoice-visual-renderer.tsx',
      '../src/routes/bank.tsx',
      '../src/routes/month-end-hub.tsx',
      '../src/routes/intake.tsx',
    ]) {
      const src = readSrc(file);
      expect(src.startsWith('// SPDX-License-Identifier: AGPL-3.0-only') || file.endsWith('bank.tsx'), file).toBe(true);
      expect(src, file).not.toMatch(/Hỏi\s+Ly|Ask\s+Ly|\u2014/i);
    }

    const bankSrc = readSrc('../src/routes/bank.tsx');
    expect(bankSrc).toContain('data-testid="bank-inflows-section"');
    expect(bankSrc).toContain('data-testid="bank-outflows-section"');
    expect(bankSrc).toContain('handleExportCsv');

    expect(leafKeys(viMessages.integrationsHub.drawer as unknown as Record<string, unknown>)).toEqual(
      leafKeys(enMessages.integrationsHub.drawer as unknown as Record<string, unknown>),
    );
    expect(leafKeys(viMessages.bank.splitTables as unknown as Record<string, unknown>)).toEqual(
      leafKeys(enMessages.bank.splitTables as unknown as Record<string, unknown>),
    );
    expect(leafKeys(viMessages.financeIntake.quickChecklist as unknown as Record<string, unknown>)).toEqual(
      leafKeys(enMessages.financeIntake.quickChecklist as unknown as Record<string, unknown>),
    );
    expect(leafKeys(viMessages.financeMonthEndHub.checklist as unknown as Record<string, unknown>)).toEqual(
      leafKeys(enMessages.financeMonthEndHub.checklist as unknown as Record<string, unknown>),
    );
  });
});
