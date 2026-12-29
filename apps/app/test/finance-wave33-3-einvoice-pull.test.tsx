// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR tests for Wave 33-3 (Refs #13540):
// - Read-only VN e-invoice pull preview panel (desktop table + mobile cards, unconfigured/unavailable/empty/error states)
// - Actionable 409 EINVOICE_LIFECYCLE_EXPORT_BLOCKED export lifecycle guard banner
// - Supplier MST status badges & e-invoice lifecycle badges (icon + text parity, never color-only)
// - EN/VI copy & placeholder parity, chunk manifest registration, zero "Hoi Ly" chat buttons
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import {
  EINVOICE_PULL_PREVIEW_LIFECYCLE_STATUSES,
  EINVOICE_PULL_PREVIEW_PROVIDER_IDS,
  zEInvoiceLifecycleCheckExportInput,
  zEInvoicePullPreviewInput,
  type EInvoiceLifecycleCheckExportResult,
  type EInvoicePullPreviewResult,
  type EInvoicePullProviderState,
} from '@ludy/kernel-contract';
import { LOCALE_CHUNK_SPECS } from '../src/i18n/chunk-manifest.ts';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { ApiError } from '../src/lib/errors.ts';

vi.mock('../src/lib/api.ts', () => ({
  orpc: {},
  client: {},
  errorMessage: (e: unknown) => String(e),
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    to,
    params,
    children,
    ...rest
  }: {
    to: string;
    params?: Record<string, string>;
    children: React.ReactNode;
    [key: string]: unknown;
  }) => {
    const href = Object.entries(params ?? {}).reduce(
      (acc, [k, v]) => acc.replace(`$${k}`, encodeURIComponent(v)),
      to,
    );
    return (
      <a href={href} {...rest}>
        {children}
      </a>
    );
  },
}));

const { EinvoiceLifecycleBadge } = await import('../src/components/finance/einvoice-lifecycle-badge.tsx');
const { SupplierMstStatusBadge, normalizeSupplierMstBadgeStatus } = await import(
  '../src/components/finance/supplier-mst-status-badge.tsx'
);
const {
  ExportLifecycleGuardBannerView,
  isEinvoiceLifecycleExportBlockedError,
} = await import('../src/components/finance/export-lifecycle-guard-banner.tsx');
const { EinvoicePullPreviewView } = await import('../src/components/finance/einvoice-pull-preview-panel.tsx');

function render(node: React.ReactElement, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)}>
      {node}
    </IntlProvider>,
  );
}

function makeProviders(configuredIds: readonly string[] = []): EInvoicePullProviderState[] {
  return EINVOICE_PULL_PREVIEW_PROVIDER_IDS.map((id) => {
    const active = configuredIds.includes(id);
    return {
      id,
      configured: active,
      connectionStatus: active ? 'active' : 'unconfigured',
      lastTestedAt: active ? '2026-12-20T08:00:00.000Z' : null,
    };
  });
}

function leafEntries(node: unknown, prefix = ''): Array<[string, string]> {
  if (typeof node === 'string') return [[prefix, node]];
  if (!node || typeof node !== 'object') return [];
  return Object.entries(node as Record<string, unknown>).flatMap(([k, v]) =>
    leafEntries(v, prefix ? `${prefix}.${k}` : k),
  );
}

function placeholders(text: string): string[] {
  return [...text.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]!).sort();
}

describe('Wave 33-3 e-invoice lifecycle badges (#13540)', () => {
  it('renders icon and text parity for every lifecycle status in VI and EN', () => {
    for (const status of EINVOICE_PULL_PREVIEW_LIFECYCLE_STATUSES) {
      for (const locale of ['vi', 'en'] as const) {
        const html = render(<EinvoiceLifecycleBadge status={status} />, locale);
        const expectedLabel =
          locale === 'vi' ? viMessages.einvoicePull.lifecycle[status] : en.einvoicePull.lifecycle[status];
        expect(html).toContain(`data-lifecycle-status="${status}"`);
        expect(html).toContain('<svg');
        expect(html).toContain('aria-hidden="true"');
        expect(html).toContain(expectedLabel);
      }
    }
  });
});

describe('Wave 33-3 supplier MST status badges (#13540)', () => {
  const allStatuses = [
    'active',
    'inactive',
    'suspended',
    'closed',
    'abandoned',
    'not_found',
    'missing_source',
    'unknown',
  ] as const;

  it('normalizes unknown or empty MST status values safely without fabricating active', () => {
    expect(normalizeSupplierMstBadgeStatus(null)).toBe('unknown');
    expect(normalizeSupplierMstBadgeStatus(undefined)).toBe('unknown');
    expect(normalizeSupplierMstBadgeStatus('')).toBe('unknown');
    expect(normalizeSupplierMstBadgeStatus('mystery_state')).toBe('unknown');
    expect(normalizeSupplierMstBadgeStatus('  CLOSED  ')).toBe('closed');
  });

  it('renders icon and text parity for every MST status in VI and EN', () => {
    for (const status of allStatuses) {
      for (const locale of ['vi', 'en'] as const) {
        const html = render(<SupplierMstStatusBadge status={status} />, locale);
        const expectedLabel =
          locale === 'vi' ? viMessages.supplierRisk.mstStatus[status] : en.supplierRisk.mstStatus[status];
        expect(html).toContain(`data-mst-status="${status}"`);
        expect(html).toContain('<svg');
        expect(html).toContain('aria-hidden="true"');
        expect(html).toContain(expectedLabel);
      }
    }
  });
});

describe('Wave 33-3 export lifecycle guard banner (#13540)', () => {
  it('detects 409 EINVOICE_LIFECYCLE_EXPORT_BLOCKED errors strictly', () => {
    expect(
      isEinvoiceLifecycleExportBlockedError(
        new ApiError('EINVOICE_LIFECYCLE_EXPORT_BLOCKED', 409, 'Blocked'),
      ),
    ).toBe(true);
    expect(
      isEinvoiceLifecycleExportBlockedError({ code: 'EINVOICE_LIFECYCLE_EXPORT_BLOCKED' }),
    ).toBe(true);
    expect(
      isEinvoiceLifecycleExportBlockedError(new ApiError('EXPORT_BUSY', 503, 'Busy')),
    ).toBe(false);
    expect(isEinvoiceLifecycleExportBlockedError(new Error('Network error'))).toBe(false);
    expect(isEinvoiceLifecycleExportBlockedError(null)).toBe(false);
  });

  it('renders blocked invoice series/numbers, lifecycle badges, formatted total, and action links', () => {
    const checkResult: EInvoiceLifecycleCheckExportResult = {
      blocked: true,
      checkedVoucherCount: 5,
      blockedTotalAmount: '16500000',
      code: 'EINVOICE_LIFECYCLE_EXPORT_BLOCKED',
      findingsCount: 2,
      statuses: ['cancelled', 'replaced'],
      documentIds: ['doc-1', 'doc-2'],
      blockedItems: [
        {
          documentId: 'doc-1',
          voucherNo: 'MH001',
          invoiceSeries: 'C26TAA',
          invoiceNumber: '0000042',
          lifecycleStatus: 'cancelled',
          amount: '11000000',
        },
        {
          documentId: 'doc-2',
          voucherNo: 'MH002',
          invoiceSeries: 'C26TBB',
          invoiceNumber: '0000099',
          lifecycleStatus: 'replaced',
          amount: '5500000',
        },
      ],
      truncated: false,
      message: 'Blocked',
    };

    const html = render(
      <ExportLifecycleGuardBannerView slug="acme" checkResult={checkResult} showJournalLink />,
      'vi',
    );
    expect(html).toContain('role="alert"');
    expect(html).toContain('C26TAA · 0000042');
    expect(html).toContain('C26TBB · 0000099');
    expect(html).toContain('data-lifecycle-status="cancelled"');
    expect(html).toContain('data-lifecycle-status="replaced"');
    expect(html).toContain('data-testid="export-lifecycle-guard-total"');
    expect(html).toContain('href="/acme/portal-invoices"');
    expect(html).toContain('href="/acme/journal"');
    expect(html).toContain('min-h-11');
    expect(html).not.toMatch(/Hỏi Ly|Ask Ly|Nhờ Ly/i);
  });

  it('renders actionable generic fallback when checkResult is null and hides decimal zero total', () => {
    const html = render(
      <ExportLifecycleGuardBannerView slug="acme" checkResult={null} showJournalLink={false} />,
      'en',
    );
    expect(html).toContain('data-testid="export-lifecycle-guard-banner"');
    expect(html).toContain(en.exportLifecycleGuard.descriptionGeneric);
    expect(html).toContain('href="/acme/portal-invoices"');
    expect(html).not.toContain('data-testid="export-lifecycle-guard-journal-link"');

    const zeroTotalHtml = render(
      <ExportLifecycleGuardBannerView
        slug="acme"
        checkResult={{
          blocked: true,
          checkedVoucherCount: 1,
          blockedTotalAmount: '0.00',
          code: 'EINVOICE_LIFECYCLE_EXPORT_BLOCKED',
          findingsCount: 1,
          statuses: ['cancelled'],
          documentIds: ['doc-1'],
          blockedItems: [],
          truncated: false,
          message: 'Blocked',
        }}
      />,
      'vi',
    );
    expect(zeroTotalHtml).not.toContain('data-testid="export-lifecycle-guard-total"');
  });

  it('rejects invalid calendar dates and reversed ranges in pull/lifecycle input schemas', () => {
    expect(
      zEInvoicePullPreviewInput.safeParse({
        direction: 'purchase',
        fromDate: '2026-02-31',
        toDate: '2026-03-01',
      }).success,
    ).toBe(false);
    expect(
      zEInvoiceLifecycleCheckExportInput.safeParse({
        direction: 'purchase',
        from: '2026-12-31',
        to: '2026-12-01',
        useRange: true,
      }).success,
    ).toBe(false);
    expect(
      zEInvoiceLifecycleCheckExportInput.safeParse({
        direction: 'sale',
        from: '2026-12-01',
        to: '2026-12-31',
        useRange: true,
      }).success,
    ).toBe(true);
  });
});

describe('Wave 33-3 read-only VN e-invoice pull preview panel (#13540)', () => {
  it('renders unconfigured provider fallback cleanly for owners vs members', () => {
    const result: EInvoicePullPreviewResult = {
      state: 'unconfigured',
      provider: 'viettel_sinvoice',
      providers: makeProviders([]),
      direction: 'purchase',
      fromDate: '2026-12-01',
      toDate: '2026-12-31',
      items: [],
      pagesFetched: 0,
      truncated: false,
      readOnly: true,
      autoWrite: false,
      errorCode: null,
    };

    const ownerHtml = render(
      <EinvoicePullPreviewView
        slug="acme"
        canManage
        provider="viettel_sinvoice"
        direction="purchase"
        fromDate="2026-12-01"
        toDate="2026-12-31"
        result={result}
      />,
      'vi',
    );
    expect(ownerHtml).toContain('data-testid="einvoice-pull-unconfigured"');
    expect(ownerHtml).toContain('href="/acme/settings/integrations"');
    expect(ownerHtml).toContain('data-testid="einvoice-pull-readonly-badge"');
    expect(ownerHtml).toContain('min-h-11');
    expect(ownerHtml).not.toMatch(/Hỏi Ly|Ask Ly|Nhờ Ly/i);

    const memberHtml = render(
      <EinvoicePullPreviewView
        slug="acme"
        canManage={false}
        provider="viettel_sinvoice"
        direction="purchase"
        fromDate="2026-12-01"
        toDate="2026-12-31"
        result={result}
      />,
      'vi',
    );
    expect(memberHtml).not.toContain('data-testid="einvoice-pull-open-integrations"');
    expect(memberHtml).toContain(viMessages.einvoicePull.states.askAdmin);
  });

  it('renders unavailable, error, and empty states safely without fake invoices', () => {
    const base = {
      provider: 'vnpt_invoice' as const,
      providers: makeProviders(['vnpt_invoice']),
      direction: 'purchase' as const,
      fromDate: '2026-12-01',
      toDate: '2026-12-31',
      items: [],
      pagesFetched: 0,
      truncated: false,
      readOnly: true as const,
      autoWrite: false as const,
    };

    const unavailableHtml = render(
      <EinvoicePullPreviewView
        slug="acme"
        canManage
        provider="vnpt_invoice"
        direction="purchase"
        fromDate="2026-12-01"
        toDate="2026-12-31"
        result={{ ...base, state: 'unavailable', errorCode: 'PROVIDER_PULL_NOT_READY' }}
      />,
      'en',
    );
    expect(unavailableHtml).toContain('data-testid="einvoice-pull-unavailable"');
    expect(unavailableHtml).not.toContain('data-testid="einvoice-pull-desktop-table"');

    const errorHtml = render(
      <EinvoicePullPreviewView
        slug="acme"
        canManage
        provider="vnpt_invoice"
        direction="purchase"
        fromDate="2026-12-01"
        toDate="2026-12-31"
        result={{ ...base, state: 'error', errorCode: 'timeout' }}
      />,
      'en',
    );
    expect(errorHtml).toContain('data-testid="einvoice-pull-error"');
    expect(errorHtml).toContain('timeout');

    const emptyHtml = render(
      <EinvoicePullPreviewView
        slug="acme"
        canManage
        provider="vnpt_invoice"
        direction="purchase"
        fromDate="2026-12-01"
        toDate="2026-12-31"
        result={{ ...base, state: 'ok', errorCode: null }}
      />,
      'en',
    );
    expect(emptyHtml).toContain('data-testid="einvoice-pull-empty"');

    const unsafeCodeHtml = render(
      <EinvoicePullPreviewView
        slug="acme"
        canManage
        provider="vnpt_invoice"
        direction="purchase"
        fromDate="2026-12-01"
        toDate="2026-12-31"
        transportErrorCode="secret leaked from https://internal.example"
      />,
      'en',
    );
    expect(unsafeCodeHtml).toContain('data-testid="einvoice-pull-error"');
    expect(unsafeCodeHtml).not.toContain('secret leaked');
    expect(unsafeCodeHtml).toContain('unavailable');

    const preloadedHtml = render(
      <EinvoicePullPreviewView
        slug="acme"
        canManage
        provider="viettel_sinvoice"
        direction="purchase"
        fromDate="2026-12-01"
        toDate="2026-12-31"
        initialProviders={makeProviders(['viettel_sinvoice'])}
      />,
      'en',
    );
    expect(preloadedHtml).toContain(en.einvoicePull.connectionState.active);
  });

  it('renders responsive desktop table and mobile stacked cards with lifecycle badges and truncation note', () => {
    const result: EInvoicePullPreviewResult = {
      state: 'ok',
      provider: 'easyinvoice',
      providers: makeProviders(['easyinvoice']),
      direction: 'purchase',
      fromDate: '2026-12-01',
      toDate: '2026-12-31',
      pagesFetched: 1,
      truncated: true,
      readOnly: true,
      autoWrite: false,
      errorCode: null,
      items: [
        {
          provider: 'easyinvoice',
          providerRef: 'ref-1',
          sellerTaxCode: '0301234567',
          buyerTaxCode: '0109998887',
          templateNo: '1',
          symbol: 'C26TAA',
          number: '0000101',
          issueDate: '2026-12-10',
          currency: 'VND',
          subtotal: '10000000',
          vatAmount: '1000000',
          total: '11000000',
          status: 'active',
          rawStatus: '1',
        },
        {
          provider: 'easyinvoice',
          providerRef: 'ref-2',
          sellerTaxCode: '0307654321',
          buyerTaxCode: '0109998887',
          templateNo: '1',
          symbol: 'C26TBB',
          number: '0000102',
          issueDate: '2026-12-11',
          currency: 'VND',
          subtotal: '5000000',
          vatAmount: '500000',
          total: '5500000',
          status: 'cancelled',
          rawStatus: '5',
        },
      ],
    };

    const html = render(
      <EinvoicePullPreviewView
        slug="acme"
        canManage
        provider="easyinvoice"
        direction="purchase"
        fromDate="2026-12-01"
        toDate="2026-12-31"
        result={result}
      />,
      'vi',
    );
    expect(html).toContain('data-testid="einvoice-pull-desktop-table"');
    expect(html).toContain('role="region"');
    expect(html).toContain('tabindex="0"');
    expect(html).toContain('<caption');
    expect(html).toContain('scope="col"');
    expect(html).toContain('data-testid="einvoice-pull-mobile-cards"');
    expect(html).toContain('data-testid="einvoice-pull-mobile-card"');
    expect(html).toContain('C26TAA · 0000101');
    expect(html).toContain('C26TBB · 0000102');
    expect(html).toContain('data-lifecycle-status="active"');
    expect(html).toContain('data-lifecycle-status="cancelled"');
    expect(html).toContain('data-testid="einvoice-pull-truncated-note"');
    expect(html).not.toMatch(/Hỏi Ly|Ask Ly|Nhờ Ly/i);
  });

  it('stacks header vertically on mobile 375px and keeps status badges single-line (#13621)', () => {
    const html = render(
      <EinvoicePullPreviewView
        slug="acme"
        canManage={false}
        provider="viettel_sinvoice"
        direction="purchase"
        fromDate="2026-12-01"
        toDate="2026-12-31"
        initialProviders={makeProviders(['viettel_sinvoice'])}
      />,
      'en',
    );
    expect(html).toContain('flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between');
    expect(html).toContain('xl:grid-cols-[minmax(12rem,1.6fr)_minmax(9.5rem,1fr)_minmax(8.5rem,1fr)_minmax(8.5rem,1fr)_auto]');
    const readOnlyBadge = /<span[^>]*data-testid="einvoice-pull-readonly-badge"[^>]*>/.exec(html)?.[0] ?? '';
    const statusBadge = /<span[^>]*data-testid="einvoice-pull-selected-provider-status"[^>]*>/.exec(html)?.[0] ?? '';
    for (const [label, tag] of [
      ['readonly badge', readOnlyBadge],
      ['provider status badge', statusBadge],
    ] as const) {
      expect(tag, label).toContain('shrink-0');
      expect(tag, label).toContain('self-start');
      expect(tag, label).toContain('whitespace-nowrap');
      expect(tag, label).not.toContain('whitespace-normal');
    }
  });
});

describe('Wave 33-3 EN/VI copy parity and chunk manifest (#13540)', () => {
  it('registers einvoicePull and exportLifecycleGuard in lazy finance chunk', () => {
    expect(LOCALE_CHUNK_SPECS.finance.namespaces).toContain('einvoicePull');
    expect(LOCALE_CHUNK_SPECS.finance.namespaces).toContain('exportLifecycleGuard');
  });

  it('keeps identical leaf keys, placeholders, and zero em dashes between EN and VI', () => {
    for (const [label, viNode, enNode] of [
      ['einvoicePull', viMessages.einvoicePull, en.einvoicePull],
      ['exportLifecycleGuard', viMessages.exportLifecycleGuard, en.exportLifecycleGuard],
      ['supplierRisk.mstStatus', viMessages.supplierRisk.mstStatus, en.supplierRisk.mstStatus],
      [
        'supplierRisk.unverifiedMstBanner',
        viMessages.supplierRisk.unverifiedMstBanner,
        en.supplierRisk.unverifiedMstBanner,
      ],
    ] as const) {
      const viMap = new Map(leafEntries(viNode));
      const enMap = new Map(leafEntries(enNode));
      expect([...viMap.keys()].sort(), `${label} keys`).toEqual([...enMap.keys()].sort());
      for (const [key, viText] of viMap) {
        const enText = enMap.get(key) ?? '';
        expect(placeholders(enText), `${label}.${key} placeholders`).toEqual(placeholders(viText));
        expect(viText, `${label}.${key} vi em dash`).not.toContain('—');
        expect(enText, `${label}.${key} en em dash`).not.toContain('—');
      }
    }
  });
});
