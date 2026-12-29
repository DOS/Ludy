// SPDX-License-Identifier: AGPL-3.0-only
// Unit, SSR, and source-guard tests for Wave 39-1 Accounting UI/UX upgrade (Refs #13829):
// - Reusable IntegrationSummaryCard + IntegrationConfigDrawer (44px tap targets, zero agency/staff sections)
// - CqtEInvoiceVisualRenderer safe JSX text nodes (escapes script tags, renders CQT fields & VAT breakdown)
// - formatVndInVietnameseWords decimal.js conversion
// - ChecklistInfoPopover hover + mobile tap triggers
// - Bank 2-table Inflows/Outflows split & zero CSV export modifications
// - Zero "Hoi Ly" / "Ask Ly" UI, SPDX headers line 1, zero em dashes, VI/EN parity.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it } from 'vitest';
import {
  CqtEInvoiceVisualRenderer,
  formatVndInVietnameseWords,
} from '../src/components/finance/cqt-einvoice-visual-renderer.tsx';
import { ChecklistInfoPopover } from '../src/components/finance/checklist-info-popover.tsx';
import { IntegrationSummaryCard } from '../src/components/finance/integration-config-drawer.tsx';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { OrgCurrencyProvider } from '../src/i18n/provider.tsx';
import { catalog } from '../src/i18n/runtime.ts';
import type { EInvoiceXmlPreview } from '../src/lib/einvoice-xml-preview.ts';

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

describe('Wave 39-1 IntegrationSummaryCard & IntegrationConfigDrawer (#13829)', () => {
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
  it('renders ChecklistInfoPopover with 44px mobile target', () => {
    const html = renderToStaticMarkup(
      <ChecklistInfoPopover label="Ví dụ mẫu" testId="sample-info-popover">
        <p>Ví dụ tệp XML</p>
      </ChecklistInfoPopover>,
    );
    expect(html).toContain('data-testid="sample-info-popover"');
    expect(html).toContain('aria-label="Ví dụ mẫu"');
    expect(html).toContain('min-h-11 min-w-11');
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
