// SPDX-License-Identifier: AGPL-3.0-only
// UI tests for Wave 21-2 (#12740): cross-app OrderSettlementChip, fallback payment reminder copy,
// and PartyDetailWorkspace quote rows currency parity across Global (USD, EUR, GBP, JPY) and VN VND orgs.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createContext, cloneElement, isValidElement, useContext, useState, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Contact, QuoteSummary, SalesOrderSettlementItem, SalesOrderSummary } from '@ludy/kernel-contract';
import { I18nProvider, OrgCurrencyProvider } from '../src/i18n/provider.tsx';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { formatMoney } from '../src/lib/format.ts';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';

const DEAL_ID = '00000000-0000-4000-8000-000000000010';
const PARTY_ID = '00000000-0000-4000-8000-000000000020';
const ORDER_1 = '00000000-0000-4000-8000-000000000101';
const ORDER_2 = '00000000-0000-4000-8000-000000000102';
const QUOTE_1 = '00000000-0000-4000-8000-000000000201';
const QUOTE_2 = '00000000-0000-4000-8000-000000000202';

const qcState = vi.hoisted(() => ({ current: null as unknown as QueryClient }));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['kernel', 'crm', 'finance'], aiEnabled: false, channels: { oauth: [], sandbox: false } }),
}));

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => ['kernel', 'crm', 'finance'],
  useModulesVersion: () => 0,
}));

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ slug: 'acme' }),
  Link: ({ children, to, ...rest }: { children?: ReactNode; to: string } & Record<string, unknown>) => {
    const { params: _params, search: _search, ...domRest } = rest;
    return (
      <a href={to} {...domRest}>
        {children}
      </a>
    );
  },
}));

vi.mock('@ludy/ui/components/popover', () => {
  const PopoverCtx = createContext<{ open: boolean; setOpen: (v: boolean) => void }>({
    open: true,
    setOpen: () => undefined,
  });
  return {
    Popover: ({ children }: { children?: ReactNode }) => {
      const [open, setOpen] = useState(true);
      return <PopoverCtx.Provider value={{ open, setOpen }}>{children}</PopoverCtx.Provider>;
    },
    PopoverTrigger: ({ render, children, ...rest }: { render?: ReactNode; children?: ReactNode } & Record<string, unknown>) => {
      const ctx = useContext(PopoverCtx);
      const onClick = () => ctx.setOpen(!ctx.open);
      if (isValidElement(render)) {
        return cloneElement(render as React.ReactElement<Record<string, unknown>>, { ...rest, onClick }, children);
      }
      return (
        <button type="button" onClick={onClick} {...rest}>
          {children}
        </button>
      );
    },
    PopoverContent: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => {
      const ctx = useContext(PopoverCtx);
      return ctx.open ? <div data-testid="popover-content" {...rest}>{children}</div> : null;
    },
    PopoverTitle: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => <div {...rest}>{children}</div>,
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  qcState.current = new QC({ defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (args?: { input?: unknown }) => ({
            queryKey: args?.input !== undefined ? [...path, args.input] : path,
            queryFn: () => Promise.resolve({}),
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    queryClient: qcState.current,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

vi.mock('../src/components/contact-deals.tsx', () => ({
  ContactDeals: () => <div data-testid="contact-deals-stub" />,
}));
vi.mock('../src/components/deal-activity-timeline.tsx', () => ({
  DealActivityTimeline: () => <div data-testid="deal-activity-stub" />,
}));
vi.mock('../src/components/linked-meetings.tsx', () => ({
  LinkedMeetings: () => null,
  meetingsInstalled: () => false,
}));
vi.mock('../src/components/notes-panel.tsx', () => ({
  RecordNotesPanel: () => null,
  notesInstalled: () => false,
}));
vi.mock('../src/components/projects/contact-projects-strip.tsx', () => ({
  ContactProjectsStrip: () => null,
}));

const { OrderSettlementChip, formatChipFallbackReminderText } = await import('../src/components/order-settlement-chip.tsx');
const { PartyDetailWorkspace } = await import('../src/components/party-detail-workspace.tsx');

const normalize = (value: string) => value.replace(/\u00a0/g, ' ');

function renderWithOrgCurrency(ui: ReactNode, opts: { locale?: 'en' | 'vi'; currency?: string } = {}): string {
  const locale = opts.locale ?? 'en';
  setActiveLocale(locale);
  const content = opts.currency ? <OrgCurrencyProvider currency={opts.currency}>{ui}</OrgCurrencyProvider> : ui;
  return normalize(
    renderToStaticMarkup(
      <I18nProvider>
        <QueryClientProvider client={qcState.current}>
          <IntlProvider locale={locale} timeZone="UTC" messages={catalog(locale)}>
            {content}
          </IntlProvider>
        </QueryClientProvider>
      </I18nProvider>,
    ),
  );
}

function makeSettlement(over: Partial<SalesOrderSettlementItem> = {}): SalesOrderSettlementItem {
  return {
    orderId: ORDER_1,
    invoiced: 'issued',
    issuedTotal: '1250.50',
    openAmount: '450.25',
    state: 'partly_paid',
    dueDate: '2026-12-30',
    ...over,
  };
}

function makeOrder(id: string, number: string, currency?: string): SalesOrderSummary {
  return {
    id,
    number,
    quoteId: QUOTE_1,
    quoteNumber: 'Q-2026-0001',
    dealId: DEAL_ID,
    dealTitle: 'Annual Plan',
    partyId: PARTY_ID,
    buyerName: 'Northwind Inc',
    orderDate: '2026-12-01',
    status: 'confirmed',
    ...(currency !== undefined ? { currency } : {}),
    subtotal: '1000',
    vatAmount: '0',
    total: '1000',
    lineCount: 1,
    version: 1,
    confirmedAt: '2026-12-01T09:00:00.000Z',
    cancelledAt: null,
  };
}

function makeQuote(id: string, total: string, currency?: string): QuoteSummary {
  return {
    id,
    dealId: DEAL_ID,
    dealTitle: 'Global Retainer',
    partyId: PARTY_ID,
    partyName: 'Northwind Inc',
    number: 'Q-2026-01',
    revision: 1,
    revisesId: null,
    status: 'sent',
    expired: false,
    validUntil: '2026-12-31',
    ...(currency !== undefined ? { currency } : {}),
    subtotal: total,
    vatAmount: '0',
    total,
    lineCount: 1,
    sentAt: '2026-12-01T09:00:00.000Z',
    sentVia: 'email',
    firstViewedAt: null,
    version: 1,
    createdBy: '00000000-0000-4000-8000-000000000099',
    createdAt: '2026-12-01T08:00:00.000Z',
    updatedAt: '2026-12-01T09:00:00.000Z',
    actorOrigin: 'ui',
    tainted: false,
  };
}

function makeContact(): Contact {
  return {
    id: PARTY_ID,
    kind: 'organization',
    name: 'Northwind Inc',
    taxCode: 'US-12-3456789',
    address: '100 Main St',
    email: 'billing@northwind.example',
    phone: null,
    jobTitle: null,
    website: null,
    version: 1,
    createdAt: '2026-12-01T08:00:00.000Z',
    company: null,
    peopleCount: 1,
    openDeals: 1,
    referrals: { customers: 0, won: 0 },
    actorOrigin: 'ui',
    tainted: false,
  };
}

type SettlementTranslatorArg = Parameters<typeof formatChipFallbackReminderText>[2];

function makeTranslator(locale: 'en' | 'vi'): SettlementTranslatorArg {
  return ((key: string, values?: Record<string, unknown>) => {
    const entry = (catalog(locale).quotes.orders.settlement as Record<string, unknown>)[key] as string;
    return Object.entries(values ?? {}).reduce((acc, [k, v]) => acc.replaceAll(`{${k}}`, String(v)), entry);
  }) as unknown as SettlementTranslatorArg;
}

beforeEach(() => {
  qcState.current.clear();
});

describe('OrderSettlementChip global currency formatting (#12740)', () => {
  it.each([
    { currency: 'USD', issuedTotal: '1250.50', openAmount: '450.25', undatedAmount: '120.00' },
    { currency: 'EUR', issuedTotal: '980.40', openAmount: '310.15', undatedAmount: '50.00' },
    { currency: 'GBP', issuedTotal: '2400.00', openAmount: '600.75', undatedAmount: '99.50' },
    { currency: 'JPY', issuedTotal: '150000', openAmount: '45000', undatedAmount: '10000' },
  ])('formats badge, issuedTotal, openAmount, and undatedAmount in $currency from OrgCurrencyProvider without VND leaks', ({
    currency,
    issuedTotal,
    openAmount,
    undatedAmount,
  }) => {
    const html = renderWithOrgCurrency(
      <OrderSettlementChip
        settlement={makeSettlement({ issuedTotal, openAmount })}
        undatedAmount={undatedAmount}
      />,
      { locale: 'en', currency },
    );

    expect(html).toContain(normalize(formatMoney(openAmount, 'en', currency)));
    expect(html).toContain(normalize(formatMoney(issuedTotal, 'en', currency)));
    expect(html).toContain(normalize(formatMoney(undatedAmount, 'en', currency)));
    expect(html).not.toContain('₫');
    expect(html).not.toContain('VND');
  });

  it('prefers explicit currency prop over org fallback and preserves VN VND formatting', () => {
    const explicitHtml = renderWithOrgCurrency(
      <OrderSettlementChip settlement={makeSettlement({ issuedTotal: '500.00', openAmount: '250.00' })} currency="GBP" />,
      { locale: 'en', currency: 'USD' },
    );
    expect(explicitHtml).toContain(normalize(formatMoney('250.00', 'en', 'GBP')));
    expect(explicitHtml).not.toContain('$');

    const vndHtml = renderWithOrgCurrency(
      <OrderSettlementChip settlement={makeSettlement({ issuedTotal: '12000000', openAmount: '4500000' })} />,
      { locale: 'vi', currency: 'VND' },
    );
    expect(vndHtml).toContain(normalize(formatMoney('4500000', 'vi', 'VND')));
    expect(vndHtml).toContain(normalize(formatMoney('12000000', 'vi', 'VND')));
  });
});

describe('formatChipFallbackReminderText global currency parity (#12740)', () => {
  it('formats per-order amounts and total/truncated subtotal in explicit Global org book currency even when orders omit currency', () => {
    const tEn = makeTranslator('en');
    const orders = [makeOrder(ORDER_1, 'SO-2026-0001'), makeOrder(ORDER_2, 'SO-2026-0002')];
    const settlements = new Map<string, SalesOrderSettlementItem>([
      [ORDER_1, makeSettlement({ orderId: ORDER_1, openAmount: '450.25', dueDate: '2026-12-30' })],
      [ORDER_2, makeSettlement({ orderId: ORDER_2, openAmount: '199.75', dueDate: null })],
    ]);

    const usdText = normalize(
      formatChipFallbackReminderText(
        {
          partyName: 'Northwind Inc',
          orders,
          settlementsByOrderId: settlements,
          totalOpenAmount: '650.00',
          currency: 'USD',
        },
        'en',
        tEn,
      ),
    );
    expect(usdText).toContain(normalize(formatMoney('450.25', 'en', 'USD')));
    expect(usdText).toContain(normalize(formatMoney('199.75', 'en', 'USD')));
    expect(usdText).toContain(normalize(formatMoney('650.00', 'en', 'USD')));
    expect(usdText).not.toContain('₫');
    expect(usdText).not.toContain('VND');

    const gbpTruncated = normalize(
      formatChipFallbackReminderText(
        {
          partyName: 'Northwind UK',
          orders: [orders[0]!],
          settlementsByOrderId: settlements,
          totalOpenAmount: '450.25',
          currency: 'GBP',
          truncated: true,
          listedOrderCount: 100,
        },
        'en',
        tEn,
      ),
    );
    expect(gbpTruncated).toContain(`Subtotal (latest 100 orders): ${normalize(formatMoney('450.25', 'en', 'GBP'))}`);
    expect(gbpTruncated).not.toContain('₫');
  });

  it('infers currency from uniform order records when explicit currency is omitted and retains VND fallback when both are omitted', () => {
    const tEn = makeTranslator('en');
    const tVi = makeTranslator('vi');

    const eurOrder = makeOrder(ORDER_1, 'SO-EU-1', 'EUR');
    const eurText = normalize(
      formatChipFallbackReminderText(
        {
          partyName: 'Berlin GmbH',
          orders: [eurOrder],
          settlementsByOrderId: new Map([[ORDER_1, makeSettlement({ openAmount: '890.50' })]]),
          totalOpenAmount: '890.50',
        },
        'en',
        tEn,
      ),
    );
    expect(eurText).toContain(normalize(formatMoney('890.50', 'en', 'EUR')));
    expect(eurText).not.toContain('₫');

    const legacyVndOrder = makeOrder(ORDER_1, 'DH-2026-0001');
    const vndText = normalize(
      formatChipFallbackReminderText(
        {
          partyName: 'Công ty Minh Khang',
          orders: [legacyVndOrder],
          settlementsByOrderId: new Map([[ORDER_1, makeSettlement({ openAmount: '5000000' })]]),
          totalOpenAmount: '5000000',
        },
        'vi',
        tVi,
      ),
    );
    expect(vndText).toContain(normalize(formatMoney('5000000', 'vi', 'VND')));
  });
});

describe('PartyDetailWorkspace ContactQuotes global currency parity (#12740)', () => {
  it('renders explicit quote currency and falls back to active Global org book currency when quote currency is omitted', () => {
    const contact = makeContact();
    qcState.current.setQueryData(['crm', 'quotes', 'list', { partyId: PARTY_ID, limit: 50 }], {
      items: [
        makeQuote(QUOTE_1, '1999.95', 'EUR'),
        makeQuote(QUOTE_2, '450.50', undefined),
      ],
      next: null,
    });

    const html = renderWithOrgCurrency(
      <PartyDetailWorkspace
        contact={contact}
        slug="acme"
        canEdit
        tab="deals"
        onTabChange={() => undefined}
      />,
      { locale: 'en', currency: 'GBP' },
    );

    expect(html).toContain('data-testid="contact-quotes"');
    // Quote 1 keeps its explicit EUR currency even inside a GBP org.
    expect(html).toContain(normalize(formatMoney('1999.95', 'en', 'EUR')));
    // Quote 2 omits currency and falls back to the org's GBP book currency, never VND.
    expect(html).toContain(normalize(formatMoney('450.50', 'en', 'GBP')));
    expect(html).not.toContain('₫');
    expect(html).not.toContain('VND');
  });

  it('keeps VN VND quote formatting unchanged for Vietnam orgs', () => {
    const contact = makeContact();
    qcState.current.setQueryData(['crm', 'quotes', 'list', { partyId: PARTY_ID, limit: 50 }], {
      items: [makeQuote(QUOTE_1, '45000000', undefined)],
      next: null,
    });

    const html = renderWithOrgCurrency(
      <PartyDetailWorkspace
        contact={contact}
        slug="acme"
        canEdit
        tab="deals"
        onTabChange={() => undefined}
      />,
      { locale: 'vi', currency: 'VND' },
    );

    expect(html).toContain(normalize(formatMoney('45000000', 'vi', 'VND')));
  });

  it('keeps currency-neutral EINVOICE_CURRENCY_UNSUPPORTED error copy in both en and vi catalogs', () => {
    expect(en.kernelErrors.codes.EINVOICE_CURRENCY_UNSUPPORTED).not.toContain('Vietnamese');
    expect(en.kernelErrors.codes.EINVOICE_CURRENCY_UNSUPPORTED).not.toContain('VND');
    expect(viMessages.kernelErrors.codes.EINVOICE_CURRENCY_UNSUPPORTED).not.toContain('Việt Nam');
    expect(viMessages.kernelErrors.codes.EINVOICE_CURRENCY_UNSUPPORTED).not.toContain('VND');
  });
});
