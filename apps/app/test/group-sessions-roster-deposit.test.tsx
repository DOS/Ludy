// SPDX-License-Identifier: AGPL-3.0-only
// Focused SSR tests for group session roster deposit payment code display (#12799):
// - Active deposit rows (pending, paid, waived) render their LUDYGS... depositPaymentCode.
// - Cancelled deposit rows (expired hold pending, paid awaiting refund) render their LUDYGS... depositPaymentCode.
// - No-deposit rows do not render a deposit payment code element.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { GroupSessionDetailView, GroupSessionRegistrationView } from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts?.input === undefined ? path : [...path, opts.input],
            queryFn: () => Promise.reject(new Error('not fetched')),
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {},
    queryClient: new QC(),
    errorMessage: (e: unknown) => String(e),
    takeOrgLeftNotice: () => null,
  };
});

vi.mock('../src/routes/booking-page.tsx', () => ({
  whenOf: () => '10:00 - 11:30',
}));

vi.mock('../src/lib/toast.ts', () => ({ toast: () => undefined }));
vi.mock('../src/lib/sign-hash.ts', () => ({ copyTextToClipboard: async () => true }));

vi.mock('@ludy/ui/components/sheet', () => ({
  Sheet: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? <div>{children}</div> : null),
  SheetContent: ({ children, closeLabel: _closeLabel, ...rest }: { children?: ReactNode; closeLabel?: string } & Record<string, unknown>) => (
    <div {...rest}>{children}</div>
  ),
  SheetHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  SheetTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
  SheetDescription: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
  SheetBody: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  SheetFooter: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

vi.mock('@ludy/ui/components/dialog', () => ({
  Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? <div>{children}</div> : null),
  DialogContent: ({ children, closeLabel: _closeLabel, ...rest }: { children?: ReactNode; closeLabel?: string } & Record<string, unknown>) => (
    <div role="dialog" {...rest}>{children}</div>
  ),
  DialogHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
  DialogDescription: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
  DialogFooter: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

const { RosterSheet } = await import('../src/components/group-sessions-tab.tsx');

const SESSION_ID = '00000000-0000-4000-8000-000000000001';

function makeReg(overrides: Partial<GroupSessionRegistrationView>): GroupSessionRegistrationView {
  return {
    id: '00000000-0000-4000-8000-000000000100',
    sessionId: SESSION_ID,
    partyId: null,
    visitorName: 'Guest',
    email: 'guest@example.test',
    phone: '0901234567',
    note: null,
    status: 'confirmed',
    source: 'public',
    waitlistPosition: null,
    servicePackId: null,
    creditLedgerId: null,
    eligiblePacks: [],
    depositStatus: 'none',
    depositAmount: null,
    depositCurrency: null,
    depositPaymentCode: null,
    depositPaidAt: null,
    checkedInAt: null,
    promotedAt: null,
    waitlistOfferedAt: null,
    cancelledAt: null,
    createdAt: '2026-12-01T08:00:00.000Z',
    ...overrides,
  };
}

function renderRoster(detail: GroupSessionDetailView, locale: 'vi' | 'en' = 'vi'): string {
  setActiveLocale(locale);
  const qc = new QueryClient();
  qc.setQueryData(['crm', 'groupSessions', 'get', { sessionId: SESSION_ID }], detail);
  return renderToStaticMarkup(
    <I18nProvider>
      <QueryClientProvider client={qc}>
        <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
          <RosterSheet sessionId={SESSION_ID} zone="Asia/Ho_Chi_Minh" editor={true} onClose={() => undefined} />
        </IntlProvider>
      </QueryClientProvider>
    </I18nProvider>,
  );
}

const BASE_DETAIL: GroupSessionDetailView = {
  session: {
    id: SESSION_ID,
    eventTypeId: '00000000-0000-4000-8000-000000000002',
    eventTypeSlug: 'workshop-gom',
    eventTypeTitle: 'Workshop Gom',
    hostUserId: '00000000-0000-4000-8000-000000000003',
    calendarEventId: null,
    title: 'Workshop Gom Thu Cong',
    description: null,
    startsAt: '2026-12-10T03:00:00.000Z',
    endsAt: '2026-12-10T04:30:00.000Z',
    maxAttendees: 5,
    waitlistEnabled: true,
    locationKind: 'in_person',
    locationText: '45 Le Loi',
    status: 'scheduled',
    confirmedCount: 4,
    checkedInCount: 0,
    waitlistCount: 0,
    noShowCount: 0,
    remainingSeats: 1,
    isFull: false,
    underbooked48h: false,
    cancelledAt: null,
    createdAt: '2026-12-01T07:00:00.000Z',
    updatedAt: '2026-12-01T07:00:00.000Z',
  },
  registrations: [
    makeReg({
      id: '00000000-0000-4000-8000-000000000101',
      visitorName: 'Active Pending',
      status: 'confirmed',
      depositStatus: 'pending',
      depositAmount: '200000',
      depositCurrency: 'VND',
      depositPaymentCode: 'LUDYGSAAAA1111',
    }),
    makeReg({
      id: '00000000-0000-4000-8000-000000000102',
      visitorName: 'Active Paid',
      status: 'confirmed',
      depositStatus: 'paid',
      depositAmount: '200000',
      depositCurrency: 'VND',
      depositPaymentCode: 'LUDYGSBBBB2222',
      depositPaidAt: '2026-12-01T09:00:00.000Z',
    }),
    makeReg({
      id: '00000000-0000-4000-8000-000000000106',
      visitorName: 'Active Waived',
      status: 'confirmed',
      depositStatus: 'waived',
      depositAmount: '200000',
      depositCurrency: 'VND',
      depositPaymentCode: 'LUDYGSEEEE5555',
    }),
    makeReg({
      id: '00000000-0000-4000-8000-000000000103',
      visitorName: 'No Deposit Guest',
      status: 'confirmed',
      depositStatus: 'none',
    }),
    makeReg({
      id: '00000000-0000-4000-8000-000000000104',
      visitorName: 'Expired Hold Guest',
      status: 'cancelled',
      depositStatus: 'pending',
      depositAmount: '200000',
      depositCurrency: 'VND',
      depositPaymentCode: 'LUDYGSCCCC3333',
      cancelledAt: '2026-12-01T08:30:00.000Z',
    }),
    makeReg({
      id: '00000000-0000-4000-8000-000000000105',
      visitorName: 'Cancelled Paid Guest',
      status: 'cancelled',
      depositStatus: 'paid',
      depositAmount: '200000',
      depositCurrency: 'VND',
      depositPaymentCode: 'LUDYGSDDDD4444',
      depositPaidAt: '2026-12-01T08:15:00.000Z',
      cancelledAt: '2026-12-01T08:45:00.000Z',
    }),
  ],
};

describe('RosterSheet deposit payment codes (#12799)', () => {
  it('displays LUDYGS references on both active and cancelled deposit rows in Vietnamese', () => {
    const html = renderRoster(BASE_DETAIL, 'vi');
    expect(html).toContain('Mã CK: LUDYGSAAAA1111');
    expect(html).toContain('Mã CK: LUDYGSBBBB2222');
    expect(html).toContain('Mã CK: LUDYGSEEEE5555');
    expect(html).toContain('Mã CK: LUDYGSCCCC3333');
    expect(html).toContain('Mã CK: LUDYGSDDDD4444');
    expect((html.match(/data-testid="group-session-deposit-code"/g) ?? []).length).toBe(3);
    expect((html.match(/data-testid="group-session-cancelled-deposit-code"/g) ?? []).length).toBe(2);
  });

  it('displays LUDYGS references on both active and cancelled deposit rows in English', () => {
    const html = renderRoster(BASE_DETAIL, 'en');
    expect(html).toContain('Code: LUDYGSAAAA1111');
    expect(html).toContain('Code: LUDYGSBBBB2222');
    expect(html).toContain('Code: LUDYGSEEEE5555');
    expect(html).toContain('Code: LUDYGSCCCC3333');
    expect(html).toContain('Code: LUDYGSDDDD4444');
    expect((html.match(/data-testid="group-session-deposit-code"/g) ?? []).length).toBe(3);
    expect((html.match(/data-testid="group-session-cancelled-deposit-code"/g) ?? []).length).toBe(2);
  });
});
