// SPDX-License-Identifier: AGPL-3.0-only
// UI tests for switching GHN off from the order screen (#7293, part of #6823): the button for an owner or admin while
// GHN is on, the "GHN is off" line once it is off, and the confirm step that the server-rendered markup cannot show.
import { QueryClientProvider } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';

const state = vi.hoisted(() => ({ qc: null as unknown as import('@tanstack/react-query').QueryClient, role: 'owner' as string }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.qc = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) });
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { client: node([]), orpc: node([]), queryClient: state.qc, getCurrentOrg: () => 'demo-org', errorMessage: (e: unknown) => String(e) };
});
vi.mock('../src/lib/permissions.ts', () => ({ useOrgPermissions: () => ({ role: state.role }) }));

const { OrderShippingPanel } = await import('../src/components/order-shipping-card.tsx');

function cfg(over: Record<string, unknown> = {}) {
  return { configured: true, enabled: true, carrier: 'ghn', channelConnectionId: null, shopId: '123', ...over };
}

function render(config: unknown, role: string, locale: 'vi' | 'en' = 'vi'): string {
  state.role = role;
  state.qc.setQueryData(['crm', 'salesOrders', 'ghnConfig'], config);
  state.qc.setQueryData(['crm', 'salesOrders', 'shipments'], []);
  return renderToStaticMarkup(
    <QueryClientProvider client={state.qc}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        <OrderShippingPanel orderId="01900000-0000-7000-8000-000000000001" orderNumber="DH-1" canEdit />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('GHN switch-off on the order screen (#7293)', () => {
  beforeEach(() => state.qc.clear());

  it('shows the switch-off button to an owner and an admin while GHN is on, in both languages', () => {
    for (const role of ['owner', 'admin']) {
      expect(render(cfg(), role, 'vi')).toContain(`>${viMessages.quotes.orders.shipping.disable}<`);
      expect(render(cfg(), role, 'en')).toContain(`>${en.quotes.orders.shipping.disable}<`);
    }
    expect(render(cfg(), 'owner')).toContain('data-testid="ghn-disable"');
    expect(render(cfg(), 'owner')).toContain('max-md:min-h-11');
  });

  it('hides it from other roles and when GHN is off or not connected', () => {
    expect(render(cfg(), 'member')).not.toContain('data-testid="ghn-disable"');
    expect(render(cfg({ enabled: false }), 'owner')).not.toContain('data-testid="ghn-disable"');
    expect(render(cfg({ configured: false, enabled: false }), 'owner')).not.toContain('data-testid="ghn-disable"');
  });

  it('says GHN is off for a connection that was switched off, and not before', () => {
    const off = render(cfg({ enabled: false }), 'owner');
    expect(off).toContain('data-testid="ghn-off"');
    expect(off).toContain(viMessages.quotes.orders.shipping.off);
    expect(off).not.toContain('data-testid="ghn-disable-confirm"');
    expect(render(cfg(), 'owner')).not.toContain('data-testid="ghn-off"');
    expect(render(cfg({ configured: false, enabled: false }), 'owner')).not.toContain('data-testid="ghn-off"');
  });

  it('asks before switching off, keeps focus management, and refreshes the config after any answer', () => {
    const src = readFileSync(new URL('../src/components/order-shipping-card.tsx', import.meta.url), 'utf8');
    expect(src).toContain('orpc.crm.salesOrders.disableGhn.mutationOptions');
    expect(src).toMatch(/disableMut\.mutate\(\{\}\)/);
    expect(src).toContain('data-testid="ghn-disable-confirm"');
    expect(src).toContain('offTrigger.current?.focus()');
    expect(src).toMatch(/onSettled: invalidate/);
    expect(viMessages.quotes.orders.shipping.disableConfirm).toContain('Các lô đã tạo vẫn giữ');
    expect(en.quotes.orders.shipping.disableConfirm).toContain('already made are kept');
  });
});
