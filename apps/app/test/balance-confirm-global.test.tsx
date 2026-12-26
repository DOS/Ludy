// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for Wave 14-2 (#12343): Global pack (1100/2000) Balance Confirmation dialog,
// fail-closed org slug guard, public /-/balance-confirm page, accessibility polish, and en/vi parity.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BalanceConfirmationPublicView, BalanceConfirmationRow } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';

const routeState = vi.hoisted(() => ({ slug: 'acme-global' }));
const cache = vi.hoisted(() => ({ current: null as unknown as QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  cache.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'key') return () => path;
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: [...path, opts?.input ?? null],
            queryFn: () => Promise.resolve(undefined),
          });
        }
        if (prop === 'mutationOptions') {
          return () => ({
            mutationFn: () => Promise.resolve(null),
          });
        }
        return node([...path, prop]);
      },
    });
  const client = new Proxy(
    {},
    { get: () => new Proxy({}, { get: () => () => Promise.resolve({}) }) },
  );
  return { orpc: node([]), client, queryClient: cache.current, errorMessage: (e: unknown) => String(e) };
});

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ slug: routeState.slug }),
  Link: ({
    to,
    params,
    children,
    ...rest
  }: {
    to: string;
    params?: Record<string, string>;
    children: ReactNode;
  } & Record<string, unknown>) => {
    let href = to;
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        href = href.replace(`$${k}`, v);
      }
    }
    return (
      <a href={href} {...rest}>
        {children}
      </a>
    );
  },
}));

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({ legalEntityId: '00000000-0000-4000-8000-0000000000e1' }),
}));

vi.mock('../src/lib/screen-title.ts', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useScreenTitle: () => undefined,
}));

vi.mock('@ludy/ui/components/dialog', () => ({
  Dialog: ({ open, children }: { open: boolean; children: ReactNode }) => (open ? <div data-testid="dialog">{children}</div> : null),
  DialogClose: ({ children }: { children: ReactNode }) => <>{children}</>,
  DialogContent: ({ children, ...rest }: { children: ReactNode } & Record<string, unknown>) => <div {...rest}>{children}</div>,
  DialogHeader: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
  DialogDescription: ({ children }: { children: ReactNode }) => <p>{children}</p>,
  DialogFooter: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

const {
  BalanceConfirmationLyTriageCard,
  PartyBalanceConfirmationDialog,
} = await import('../src/components/party-balance-confirmation-dialog.tsx');
const {
  BalanceConfirmView,
  isGlobalPublicBalanceConfirmation,
} = await import('../src/routes/balance-confirm.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const PARTY_ID = '00000000-0000-4000-8000-0000000000p1';
const ENTITY_ID = '00000000-0000-4000-8000-0000000000e1';
const TOKEN = 'g'.repeat(43);

const globalPublicView = (over: Partial<BalanceConfirmationPublicView> = {}): BalanceConfirmationPublicView => ({
  orgName: 'Acme Global LLC',
  entityName: 'Acme Global LLC',
  entityTaxCode: 'US-99-1234567',
  partyName: 'Northwind Traders Inc',
  partyTaxCode: 'US-88-7654321',
  direction: '131',
  fromDate: '2026-01-01',
  asOfDate: '2026-12-31',
  currency: 'USD',
  openingBalance: '500.25',
  periodDebit: '1250.75',
  periodCredit: '200.50',
  closingBalance: '1550.50',
  unlinkedBalance: '0',
  openInvoices: [
    {
      series: 'INV',
      number: '2026-0042',
      date: '2026-11-15',
      dueDate: '2026-12-15',
      dueDateEstimated: false,
      currency: 'USD',
      total: '1550.50',
      settled: '0',
      remaining: '1550.50',
    },
  ],
  status: 'viewed',
  note: 'Please confirm before Jan 5.',
  viewedAt: '2026-12-31T08:00:00Z',
  respondedAt: null,
  responderName: null,
  disputeNote: null,
  disputeClaimedAmount: null,
  ...over,
});

const globalDisputedRow: BalanceConfirmationRow = {
  id: '00000000-0000-4000-8000-0000000000r9',
  legalEntityId: ENTITY_ID,
  partyId: PARTY_ID,
  direction: '131',
  fromDate: '2026-01-01',
  asOfDate: '2026-12-31',
  currency: 'USD',
  entityName: 'Acme Global LLC',
  entityTaxCode: 'US-99-1234567',
  partyName: 'Northwind Traders Inc',
  partyTaxCode: 'US-88-7654321',
  openingBalance: '500.25',
  periodDebit: '1250.75',
  periodCredit: '200.50',
  closingBalance: '1550.50',
  unlinkedBalance: '0',
  openInvoices: [],
  status: 'disputed',
  hasActiveLink: false,
  linkExpiresAt: '2027-01-30T00:00:00Z',
  linkRevokedAt: null,
  viewedAt: '2026-12-31T08:00:00Z',
  respondedAt: '2026-12-31T09:00:00Z',
  responderName: 'Jane Doe',
  disputeNote: 'Wired 300.25 on Dec 28',
  disputeClaimedAmount: '1250.25',
  triageStatus: 'pending',
  triageResult: null,
  triagedAt: null,
  note: null,
  createdBy: null,
  createdAt: '2026-12-30T08:00:00Z',
  updatedAt: '2026-12-31T09:00:05Z',
};

describe('Balance Confirmation Global pack UI & accessibility (#12343)', () => {
  beforeEach(() => {
    cache.current.clear();
    routeState.slug = 'acme-global';
  });

  it('displays 1100/2000 account labels, Global share heading, polite live banner, and accounting-panel-reveal when org slug matches Global pack', () => {
    setActiveLocale('en');
    cache.current.setQueryData(['org', 'get', null], {
      slug: 'acme-global',
      localizationPack: 'global',
      baseCurrency: 'USD',
    });

    const html = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <PartyBalanceConfirmationDialog
            open={true}
            onOpenChange={() => {}}
            partyId={PARTY_ID}
            partyName="Northwind Traders Inc"
            legalEntityId={ENTITY_ID}
            defaultAccountCode="131"
            initialActiveLink={{
              requestId: globalDisputedRow.id,
              url: `https://app.ludy.vn/-/balance-confirm#${TOKEN}`,
              expiresAt: '2027-01-30T00:00:00Z',
              fromDate: '2026-01-01',
              asOfDate: '2026-12-31',
              direction: '131',
              isDraft: true,
            }}
          />
        </I18nProvider>
      </QueryClientProvider>,
    );

    expect(html).toContain('1100 - Accounts receivable');
    expect(html).toContain('2000 - Accounts payable');
    expect(html).not.toContain('131 - Accounts receivable');
    expect(html).not.toContain('331 - Accounts payable');
    expect(html).toContain('Email / Message');
    expect(html).not.toContain('Zalo / Email message');
    expect(html).toContain('accounting-panel-reveal');
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain('min-h-11');
    // Strict DESIGN.md 1.1 / #1210: zero coworker chat controls.
    expect(html).not.toContain('Ask Ly');
    expect(html).not.toContain('Hỏi Ly');
  });

  it('fails closed to VN 131/331 labels when cached org.get slug does not match active route slug', () => {
    setActiveLocale('en');
    routeState.slug = 'minh-khang-vn';
    cache.current.setQueryData(['org', 'get', null], {
      slug: 'acme-global',
      localizationPack: 'global',
      baseCurrency: 'USD',
    });

    const html = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <PartyBalanceConfirmationDialog
            open={true}
            onOpenChange={() => {}}
            partyId={PARTY_ID}
            partyName="Minh Khang Co"
            legalEntityId={ENTITY_ID}
            defaultAccountCode="131"
          />
        </I18nProvider>
      </QueryClientProvider>,
    );

    expect(html).toContain('131 - Accounts receivable');
    expect(html).toContain('331 - Accounts payable');
    expect(html).not.toContain('1100 - Accounts receivable');
    expect(html).not.toContain('2000 - Accounts payable');
  });

  it('renders BalanceConfirmationLyTriageCard with accounting-panel-reveal and polite pending status region', () => {
    setActiveLocale('en');
    const html = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <BalanceConfirmationLyTriageCard row={globalDisputedRow} orgSlug="acme-global" />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(html).toContain('accounting-panel-reveal');
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-live="polite"');
    expect(html).not.toContain('Ask Ly');
    expect(html).not.toContain('Hỏi Ly');
  });

  it('renders public /-/balance-confirm page in Global mode with 1100/2000, Tax ID, zero VN motto, and accessibility polish', () => {
    expect(isGlobalPublicBalanceConfirmation({ currency: 'USD' })).toBe(true);
    expect(isGlobalPublicBalanceConfirmation({ currency: 'EUR' })).toBe(true);
    expect(isGlobalPublicBalanceConfirmation({ currency: 'VND' })).toBe(false);
    expect(isGlobalPublicBalanceConfirmation({ currency: 'vnd' })).toBe(false);

    const arHtml = renderToStaticMarkup(
      <IntlProvider locale="en" messages={catalog('en')} timeZone="UTC">
        <BalanceConfirmView
          state={{ kind: 'ok', view: globalPublicView({ direction: '131' }) }}
          initialDecision="disputed"
          submitSuccess="Your balance confirmation has been recorded."
        />
      </IntlProvider>,
    );
    expect(arHtml).toContain('1100 - Accounts receivable');
    expect(arHtml).toContain('ACCOUNTS RECEIVABLE BALANCE CONFIRMATION (1100)');
    expect(arHtml).toContain('Issuing entity');
    expect(arHtml).toContain('Counterparty');
    expect(arHtml).toContain('Tax ID');
    expect(arHtml).toContain('Jane Doe - Accounts Payable');
    expect(arHtml).toContain('1,500.00');
    expect(arHtml).toContain('accounting-panel-reveal');
    expect(arHtml).toContain('role="status"');
    expect(arHtml).toContain('aria-live="polite"');
    expect(arHtml).toContain('min-h-11');
    expect(arHtml).toContain('min-h-24');

    for (const forbidden of [
      'SOCIALIST REPUBLIC OF VIETNAM',
      'Independence - Freedom - Happiness',
      'CỘNG HÒA XÃ HỘI CHỦ NGHĨA VIỆT NAM',
      'ĐẠI DIỆN BÊN A',
      'TK 131',
      'MST',
      'Nguyen Van A',
      '5,000,000 VND',
      'Ask Ly',
      'Hỏi Ly',
    ]) {
      expect(arHtml).not.toContain(forbidden);
    }

    const apHtml = renderToStaticMarkup(
      <IntlProvider locale="en" messages={catalog('en')} timeZone="UTC">
        <BalanceConfirmView
          state={{ kind: 'ok', view: globalPublicView({ direction: '331', currency: 'EUR' }) }}
        />
      </IntlProvider>,
    );
    expect(apHtml).toContain('2000 - Accounts payable');
    expect(apHtml).toContain('ACCOUNTS PAYABLE BALANCE CONFIRMATION (2000)');
    expect(apHtml).not.toContain('SOCIALIST REPUBLIC OF VIETNAM');

    const globalVndOverrideHtml = renderToStaticMarkup(
      <IntlProvider locale="en" messages={catalog('en')} timeZone="UTC">
        <BalanceConfirmView
          state={{ kind: 'ok', view: globalPublicView({ direction: '131', currency: 'VND' }) }}
          isGlobalPack={true}
        />
      </IntlProvider>,
    );
    expect(globalVndOverrideHtml).toContain('1100 - Accounts receivable');
    expect(globalVndOverrideHtml).toContain('ACCOUNTS RECEIVABLE BALANCE CONFIRMATION (1100)');
    expect(globalVndOverrideHtml).not.toContain('SOCIALIST REPUBLIC OF VIETNAM');
  });

  it('maintains 1:1 en.ts/vi.ts key parity and zero em dashes across balanceConfirmation and balanceConfirmPage', () => {
    expect(Object.keys(viMessages.balanceConfirmPage).sort()).toEqual(
      Object.keys(en.balanceConfirmPage).sort(),
    );
    expect(Object.keys(viMessages.balanceConfirmation).sort()).toEqual(
      Object.keys(en.balanceConfirmation).sort(),
    );

    for (const bucket of [
      en.balanceConfirmPage,
      viMessages.balanceConfirmPage,
      en.balanceConfirmation,
      viMessages.balanceConfirmation,
    ]) {
      for (const value of Object.values(bucket)) {
        expect(value).not.toContain('\u2014');
      }
    }
  });
});
