// SPDX-License-Identifier: AGPL-3.0-only
// Render tests for PROBE-2 1-click Test-Before-Save buttons (#8836):
// verifies EInvoiceConnectionsCard, MarketplaceConnectionsCard, and PortalSyncPanel render
// localized vi/en "Test connection" buttons with min-h-11 touch targets and aria-live="polite" regions.
import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { EInvoiceProviderInfo, LegalEntity, MarketplaceProviders } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';

const qcHolder = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  qcHolder.current = new QC();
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
    client: node([]),
    queryClient: qcHolder.current,
    errorMessage: (e: unknown) => String(e),
  };
});

const { EInvoiceConnectionsCard } = await import('../src/routes/einvoice-connections.tsx');
const { MarketplaceConnectionsCard } = await import('../src/routes/marketplace-connections.tsx');
const { PortalSyncPanel } = await import('../src/components/portal-sync.tsx');

const AT = '2026-11-03T00:00:00.000Z';
const ENTITY: LegalEntity = {
  id: 'e1',
  name: 'Công ty TNHH Mẫu',
  kind: 'company',
  taxCode: '0100109100',
  parentId: null,
  isDefault: true,
  createdAt: AT,
  updatedAt: AT,
};

function renderWithProviders(locale: 'vi' | 'en', element: ReactElement): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={qcHolder.current}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        {element}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('PROBE-2 frontend 1-click test buttons (#8836)', () => {
  beforeEach(() => qcHolder.current.clear());

  it('renders 1-click test button with min-h-11 and aria-live="polite" in EInvoiceConnectionsCard (vi & en)', () => {
    const providers: EInvoiceProviderInfo[] = [{ id: 'sandbox', offline: true, connectFields: [] }];
    qcHolder.current.setQueryData(['einvoice', 'providers'], providers);
    qcHolder.current.setQueryData(['einvoice', 'connections', 'list'], []);
    qcHolder.current.setQueryData(['einvoice', 'series', 'list'], []);
    qcHolder.current.setQueryData(['legalEntities', 'list'], [ENTITY]);

    const viHtml = renderWithProviders('vi', <EInvoiceConnectionsCard role="owner" layout="inline" />);
    expect(viHtml).toContain('data-testid="einvoice-test-draft"');
    expect(viHtml).toContain(`>${viMessages.connectorProbe.buttonBeforeSave}<`);
    expect(viHtml).toContain('min-h-11');
    expect(viHtml).toContain('aria-live="polite"');

    const enHtml = renderWithProviders('en', <EInvoiceConnectionsCard role="admin" layout="inline" />);
    expect(enHtml).toContain('data-testid="einvoice-test-draft"');
    expect(enHtml).toContain(`>${en.connectorProbe.buttonBeforeSave}<`);
  });

  it('renders 1-click test button with min-h-11 and aria-live="polite" in MarketplaceConnectionsCard (vi & en)', () => {
    const mpProviders: MarketplaceProviders = {
      adapters: [{ id: 'sandbox', offline: true, push: false, connectFields: [], platforms: ['shopee'] }],
      platforms: [{ platform: 'shopee', adapter: true, adapters: ['sandbox'] }],
    };
    qcHolder.current.setQueryData(['marketplace', 'providers'], mpProviders);
    qcHolder.current.setQueryData(['marketplace', 'connections', 'list'], []);
    qcHolder.current.setQueryData(['legalEntities', 'list'], [ENTITY]);

    const viHtml = renderWithProviders('vi', <MarketplaceConnectionsCard role="owner" orgSlug="acme" layout="inline" />);
    expect(viHtml).toContain('data-testid="marketplace-test-draft"');
    expect(viHtml).toContain(`>${viMessages.connectorProbe.buttonBeforeSave}<`);
    expect(viHtml).toContain('min-h-11');
    expect(viHtml).toContain('aria-live="polite"');

    const enHtml = renderWithProviders('en', <MarketplaceConnectionsCard role="admin" orgSlug="acme" layout="inline" />);
    expect(enHtml).toContain('data-testid="marketplace-test-draft"');
    expect(enHtml).toContain(`>${en.connectorProbe.buttonBeforeSave}<`);
  });

  it('renders 1-click pre-flight test login button with min-h-11 and aria-live="polite" in PortalSyncPanel (vi & en)', () => {
    const viHtml = renderWithProviders(
      'vi',
      <PortalSyncPanel period="2026-11" periodLabel="11/2026" onChanged={() => undefined} onClose={() => undefined} />,
    );
    expect(viHtml).toContain('data-testid="portal-sync-test-login"');
    expect(viHtml).toContain(`>${viMessages.connectorProbe.button}<`);
    expect(viHtml).toContain('min-h-11');
    expect(viHtml).toContain('aria-live="polite"');

    const enHtml = renderWithProviders(
      'en',
      <PortalSyncPanel period="2026-11" periodLabel="11/2026" onChanged={() => undefined} onClose={() => undefined} />,
    );
    expect(enHtml).toContain('data-testid="portal-sync-test-login"');
    expect(enHtml).toContain(`>${en.connectorProbe.button}<`);
  });
});
