// SPDX-License-Identifier: AGPL-3.0-only
// Global mode CRM ZNS UI gating tests (#11197):
// - Global orgs without an active Zalo OA channel hide VN-only Zalo ZNS panels, settings, booking consent
//   controls, and public booking form ZNS opt-in.
// - Vietnam orgs (and global orgs that already have an active Zalo OA channel configured) keep all Zalo ZNS
//   controls intact.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createContext, createElement, useContext, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  BookingItem,
  BookingZnsConfigView,
  LocalizationPack,
  OrderZnsPanelView,
  OrderZnsTemplatesConfigView,
} from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import { bookingNeedsReview, EMPTY_BOOKING_FILTER, filterBookings } from '../src/lib/booking-filter.ts';
import { hasActiveZaloOaChannel, isZaloZnsVisible } from '../src/lib/zns-visibility.ts';

const qcState = vi.hoisted(() => ({ current: null as unknown as QueryClient }));
const configState = vi.hoisted(() => ({
  current: {
    aiEnabled: false,
    modules: ['crm'],
    channels: { oauth: [], sandbox: false },
  },
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  qcState.current = new QC({ defaultOptions: { queries: { retry: false, retryOnMount: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return () => ({
            queryKey: path,
            queryFn: () => Promise.reject(new Error('not fetched in unit test')),
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key' || prop === 'queryKey') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    queryClient: qcState.current,
    errorMessage: (e: unknown) => String(e),
    apiFetch: () => Promise.reject(new Error('not fetched')),
  };
});

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => configState.current,
}));

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => ['crm'],
  useModulesVersion: () => 0,
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement: h } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: 'acme' }),
    useSearch: () => ({}),
    Link: ({ children, to, ...rest }: { children?: ReactNode; to: string } & Record<string, unknown>) =>
      h('a', { href: to, ...rest }, children),
  };
});

vi.mock('@ludy/ui/components/sheet', () => {
  const SheetCtx = createContext(false);
  return {
    Sheet: ({ open = false, children }: { open?: boolean; children?: ReactNode }) =>
      createElement(SheetCtx.Provider, { value: open }, children),
    SheetContent: ({ children, closeLabel: _closeLabel, ...rest }: { children?: ReactNode; closeLabel?: string; [k: string]: unknown }) => {
      const open = useContext(SheetCtx);
      return open ? createElement('div', rest, children) : null;
    },
    SheetHeader: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => createElement('div', rest, children),
    SheetTitle: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => createElement('h2', rest, children),
    SheetDescription: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => createElement('p', rest, children),
    SheetBody: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => createElement('div', rest, children),
    SheetFooter: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => createElement('div', rest, children),
  };
});

vi.mock('../src/components/conversation-inbox.tsx', () => ({
  useMe: () => ({ userId: '00000000-0000-4000-8000-000000000001' }),
}));

vi.mock('../src/components/booking-prep.tsx', () => ({
  BookingPrepCard: () => null,
}));

vi.mock('../src/components/pre-meeting-brief-card.tsx', () => ({
  PreMeetingBriefSection: () => null,
}));

vi.mock('../src/components/contact-meeting-facts.tsx', () => ({
  ContactMeetingFacts: () => null,
}));

const { BookingZnsSetting } = await import('../src/components/booking-zns-setting.tsx');
const { OrderZnsSettings, OrderZnsPanel } = await import('../src/components/order-zns-card.tsx');
const { DealOrders } = await import('../src/components/deal-orders.tsx');
const { BookingDetailSheet } = await import('../src/components/booking-detail-sheet.tsx');
const { BookingsPage } = await import('../src/routes/bookings.tsx');
const { isPublicBookingZnsConsentVisible } = await import('../src/routes/booking-page.tsx');

const USER_ID = '00000000-0000-4000-8000-000000000001';
const DEAL_ID = '00000000-0000-4000-8000-000000000010';
const ORDER_ID = '00000000-0000-4000-8000-000000000020';
const BOOKING_ID = '00000000-0000-4000-8000-000000000030';
const PARTY_ID = '00000000-0000-4000-8000-000000000040';
const CHANNEL_ID = '00000000-0000-4000-8000-000000000050';

const sampleBookingZnsConfig: BookingZnsConfigView = {
  configured: true,
  enabled: true,
  channelConnectionId: CHANNEL_ID,
  channelName: 'Zalo OA Test',
  channelActive: true,
  templateId: 'zns_tmpl_001',
  templateName: 'Booking reminder',
  templatePreview: 'Hello {{customer_name}}',
  unitCostVnd: '350.00',
  monthlyCapVnd: '100000.00',
  monthKey: '2026-12',
  spentVnd: '700.00',
  remainingVnd: '99300.00',
  sentCount: 2,
  queuedCount: 0,
  failedCount: 0,
  unknownCount: 0,
  approvedAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

const sampleOrderZnsTemplates: OrderZnsTemplatesConfigView = {
  sharedCap: sampleBookingZnsConfig,
  templates: [
    {
      noticeType: 'order_confirmed',
      configured: true,
      enabled: true,
      templateId: 'zns_order_001',
      templateName: 'Order confirmed',
      templatePreview: 'Order {{order_code}} confirmed',
      paramMap: { order_code: 'order_number' },
      unitCostVnd: '350.00',
      approvedAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    },
  ],
};

const sampleOrderZnsPanel: OrderZnsPanelView = {
  configured: true,
  channelActive: true,
  canSend: true,
  monthKey: '2026-12',
  monthlyCapVnd: '100000.00',
  spentVnd: '700.00',
  remainingVnd: '99300.00',
  partyId: PARTY_ID,
  consent: { proven: true, validPhone: true, phoneLast3: '567' },
  consentSource: 'manual',
  blockedReason: null,
  templates: sampleOrderZnsTemplates.templates,
  sends: [],
};

const sampleBooking: BookingItem = {
  id: BOOKING_ID,
  eventType: { id: '00000000-0000-4000-8000-000000000060', slug: 'intro', title: 'Intro Call', active: true },
  hostUserId: USER_ID,
  hostUserIds: [USER_ID],
  status: 'confirmed',
  startsAt: '2030-01-10T09:00:00.000Z',
  endsAt: '2030-01-10T09:30:00.000Z',
  timeZone: 'America/New_York',
  visitor: { name: 'Alex Morgan', email: 'alex@example.com', phone: '+14155550100', note: 'Looking forward' },
  partyId: PARTY_ID,
  partyUnverified: true,
  znsConsent: { recorded: true, proven: false, source: 'page_unverified' },
  calendarEventId: '00000000-0000-4000-8000-000000000070',
  meeting: { state: 'none', url: null },
  deal: null,
  dealSuggestions: [],
  noShowAt: null,
  rebookInvitedAt: null,
};

function seedOrg(pack: LocalizationPack, channels: Array<{ id: string; provider: string; status: string; displayName: string }> = []) {
  qcState.current.clear();
  qcState.current.setQueryData(['org', 'get'], {
    orgId: '00000000-0000-4000-8000-000000000099',
    slug: 'acme',
    name: pack === 'global' ? 'Acme Global' : 'Acme VN',
    role: 'owner',
    localizationPack: pack,
    countryCode: pack === 'global' ? 'US' : 'VN',
    baseCurrency: pack === 'global' ? 'USD' : 'VND',
    members: [{ userId: USER_ID, displayName: 'Owner', email: 'owner@acme.test', role: 'owner' }],
  });
  qcState.current.setQueryData(['channels', 'list'], channels);
  qcState.current.setQueryData(['crm', 'bookings', 'znsConfig'], sampleBookingZnsConfig);
  qcState.current.setQueryData(['crm', 'salesOrders', 'znsTemplates'], sampleOrderZnsTemplates);
  qcState.current.setQueryData(['crm', 'salesOrders', 'znsPanel'], sampleOrderZnsPanel);
  qcState.current.setQueryData(['crm', 'salesOrders', 'byDeal'], [
    {
      id: ORDER_ID,
      number: 'SO-2026-0001',
      status: 'confirmed',
      orderDate: '2026-12-10',
      lineCount: 1,
      total: '1200.00',
      quoteNumber: 'QT-2026-0001',
      version: 1,
    },
  ]);
  qcState.current.setQueryData(['crm', 'bookings', 'list'], [sampleBooking]);
  qcState.current.setQueryData(['crm', 'eventTypes', 'list'], []);
}

function render(node: ReactNode, locale: 'en' | 'vi' = 'en'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: qcState.current },
      createElement(I18nProvider, null, node),
    ),
  );
}

describe('CRM global mode Zalo ZNS visibility (#11197)', () => {
  beforeEach(() => {
    qcState.current.clear();
    setActiveLocale('en');
  });

  it('evaluates Zalo ZNS visibility strictly from localization_pack and active zalo_oa channel', () => {
    expect(hasActiveZaloOaChannel(undefined)).toBe(false);
    expect(hasActiveZaloOaChannel([{ provider: 'zalo_oa', status: 'revoked' }])).toBe(false);
    expect(hasActiveZaloOaChannel([{ provider: 'whatsapp', status: 'active' }])).toBe(false);
    expect(hasActiveZaloOaChannel([{ provider: 'zalo_oa', status: 'active' }])).toBe(true);

    expect(isZaloZnsVisible('vn', [])).toBe(true);
    expect(isZaloZnsVisible(undefined, [])).toBe(true);
    expect(isZaloZnsVisible('global', [])).toBe(false);
    expect(isZaloZnsVisible('global', [{ provider: 'zalo_oa', status: 'revoked' }])).toBe(false);
    expect(isZaloZnsVisible('global', [{ provider: 'zalo_oa', status: 'active' }])).toBe(true);
  });

  it('hides OrderZnsSettings, OrderZnsPanel, BookingZnsSetting, and DealOrders ZNS button for global orgs without Zalo OA', () => {
    seedOrg('global', [{ id: CHANNEL_ID, provider: 'whatsapp', status: 'active', displayName: 'WA' }]);

    expect(render(<BookingZnsSetting />)).toBe('');
    expect(render(<OrderZnsSettings />)).toBe('');
    expect(render(<OrderZnsPanel orderId={ORDER_ID} orderNumber="SO-2026-0001" canEdit />)).toBe('');

    const ordersHtml = render(<DealOrders dealId={DEAL_ID} canEdit />);
    expect(ordersHtml).toContain('SO-2026-0001');
    expect(ordersHtml).not.toContain('data-testid="order-zns-open"');
    expect(ordersHtml).not.toContain('Zalo ZNS');
    expect(ordersHtml).not.toContain('VND');
  });

  it('keeps OrderZnsSettings, OrderZnsPanel, BookingZnsSetting, and DealOrders ZNS button for vn orgs and global orgs with active Zalo OA', () => {
    for (const scenario of [
      { pack: 'vn' as const, channels: [] },
      {
        pack: 'global' as const,
        channels: [{ id: CHANNEL_ID, provider: 'zalo_oa', status: 'active', displayName: 'Zalo OA Test' }],
      },
    ]) {
      seedOrg(scenario.pack, scenario.channels);
      expect(render(<BookingZnsSetting />)).toContain('booking-zns-channel');
      expect(render(<OrderZnsSettings />)).toContain('order-zns-order_confirmed-id');
      expect(render(<OrderZnsPanel orderId={ORDER_ID} orderNumber="SO-2026-0001" canEdit />)).toContain('data-testid="order-zns-panel"');
      expect(render(<DealOrders dealId={DEAL_ID} canEdit />)).toContain('data-testid="order-zns-open"');
    }
  });

  it('hides Zalo ZNS badges and confirmation controls on BookingsPage and BookingDetailSheet for global orgs while preserving contact verification', () => {
    seedOrg('global', []);

    const pageHtml = render(<BookingsPage />);
    expect(pageHtml).toContain('Alex Morgan');
    expect(pageHtml).toContain('booking-confirm-contact');
    expect(pageHtml).not.toContain('booking-zns-unproven');
    expect(pageHtml).not.toContain('booking-zns-proven');
    expect(pageHtml).not.toContain('booking-confirm-zns');

    const sheetHiddenHtml = render(
      <BookingDetailSheet
        open
        booking={sampleBooking}
        slug="acme"
        zone="America/New_York"
        userId={USER_ID}
        editor
        znsVisible={false}
        nameOf={() => 'Owner'}
        onClose={() => undefined}
      />,
    );
    expect(sheetHiddenHtml).toContain('booking-detail-confirm-contact');
    expect(sheetHiddenHtml).not.toContain('booking-detail-confirm-zns');

    // VN orgs keep Zalo ZNS booking badges and confirm buttons intact.
    seedOrg('vn', []);
    const vnPageHtml = render(<BookingsPage />);
    expect(vnPageHtml).toContain('booking-zns-unproven');
    expect(vnPageHtml).toContain('booking-confirm-zns');

    const sheetVisibleHtml = render(
      <BookingDetailSheet
        open
        booking={sampleBooking}
        slug="acme"
        zone="Asia/Ho_Chi_Minh"
        userId={USER_ID}
        editor
        znsVisible
        nameOf={() => 'Owner'}
        onClose={() => undefined}
      />,
    );
    expect(sheetVisibleHtml).toContain('booking-detail-confirm-zns');

    // Review filter excludes ZNS-only unproven consent when znsVisible is false, while keeping unverified contacts.
    const znsOnlyBooking: BookingItem = { ...sampleBooking, partyUnverified: false };
    expect(bookingNeedsReview(znsOnlyBooking, { znsVisible: true })).toBe(true);
    expect(bookingNeedsReview(znsOnlyBooking, { znsVisible: false })).toBe(false);
    expect(bookingNeedsReview(sampleBooking, { znsVisible: false })).toBe(true);
    expect(
      filterBookings([znsOnlyBooking], { ...EMPTY_BOOKING_FILTER, review: 'needs_review' }, undefined, { znsVisible: false }),
    ).toEqual([]);
  });

  it('hides public booking form ZNS consent when znsAvailable is false and shows it when true or omitted', () => {
    expect(isPublicBookingZnsConsentVisible({ znsAvailable: false }, '+14155550100')).toBe(false);
    expect(isPublicBookingZnsConsentVisible({ znsAvailable: true }, '0901234567')).toBe(true);
    expect(isPublicBookingZnsConsentVisible({}, '0901234567')).toBe(true);
    expect(isPublicBookingZnsConsentVisible({ znsAvailable: true }, '   ')).toBe(false);
  });
});
