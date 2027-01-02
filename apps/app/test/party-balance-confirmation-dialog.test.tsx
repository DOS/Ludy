// SPDX-License-Identifier: AGPL-3.0-only
// Accountant PartyBalanceConfirmationDialog & Ly Discrepancy Triage UI tests (#9889, Wave 5B-2):
// verifies online link creation button, copy-once link & Zalo/email message banner, lifecycle status
// badges, rotate/revoke/cancel controls, and domain-only Ly CoworkerAttribution card (zero "Hỏi Ly" / chat UI per #1210).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BalanceConfirmationRow } from '@ludy/kernel-contract';

const cache = vi.hoisted(() => ({ current: null as unknown as QueryClient }));
const listKey = ['financeBalanceConfirmations', 'list'];

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  cache.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'key') return () => path;
        if (prop === 'queryOptions') {
          return (opts: { input?: unknown }) => ({
            queryKey: [...path, opts?.input ?? null],
            queryFn: () => Promise.resolve([]),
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
  useParams: () => ({ slug: 'minh-khang' }),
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
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const PARTY_ID = '00000000-0000-4000-8000-0000000000p1';
const ENTITY_ID = '00000000-0000-4000-8000-0000000000e1';
const TOKEN = 'c'.repeat(43);

const disputedRow: BalanceConfirmationRow = {
  id: '00000000-0000-4000-8000-0000000000r1',
  legalEntityId: ENTITY_ID,
  partyId: PARTY_ID,
  direction: '131',
  fromDate: '2026-01-01',
  asOfDate: '2026-12-31',
  currency: 'VND',
  entityName: 'Công ty TNHH Minh Khang',
  entityTaxCode: '0312345678',
  partyName: 'Công ty CP An Phát',
  partyTaxCode: '0109876543',
  openingBalance: '10000000',
  periodDebit: '25000000',
  periodCredit: '15000000',
  closingBalance: '20000000',
  unlinkedBalance: '0',
  openInvoices: [],
  status: 'disputed',
  hasActiveLink: false,
  linkExpiresAt: '2027-01-15T00:00:00Z',
  linkRevokedAt: null,
  viewedAt: '2026-12-31T08:00:00Z',
  respondedAt: '2026-12-31T09:00:00Z',
  responderName: 'Nguyễn Văn B',
  disputeNote: 'Đã chuyển 5.000.000 đ ngày 28/12',
  disputeClaimedAmount: '15000000',
  triageStatus: 'completed',
  triageResult: {
    bookClosingBalance: '20000000',
    claimedAmount: '15000000',
    delta: '5000000',
    matches: [
      {
        source: 'bank_line',
        id: '00000000-0000-4000-8000-0000000000b1',
        matchReason: 'exact_delta',
        date: '2026-12-28',
        amount: '5000000',
        label: 'CTY AN PHAT CHUYEN KHOAN HD 0000123',
      },
      {
        source: 'intake_item',
        id: '00000000-0000-4000-8000-0000000000i1',
        matchReason: 'invoice_number',
        date: '2026-12-28',
        amount: '5000000',
        label: 'UNC-2026-12-28.pdf',
      },
      {
        source: 'proposal',
        id: '00000000-0000-4000-8000-0000000000d1',
        matchReason: 'party_name',
        date: '2026-12-29',
        amount: '5000000',
        label: 'Thu tiền Công ty CP An Phát',
      },
    ],
    deterministicSummary: 'Tìm thấy 3 chứng từ/giao dịch khớp khoản chênh lệch 5.000.000 VND.',
    aiSummary: null,
    aiUsed: false,
    triagedAt: '2026-12-31T09:00:05Z',
  },
  triagedAt: '2026-12-31T09:00:05Z',
  note: null,
  createdBy: null,
  createdAt: '2026-12-30T08:00:00Z',
  updatedAt: '2026-12-31T09:00:05Z',
};

const sentRow: BalanceConfirmationRow = {
  ...disputedRow,
  id: '00000000-0000-4000-8000-0000000000r2',
  status: 'sent',
  hasActiveLink: true,
  respondedAt: null,
  responderName: null,
  disputeNote: null,
  disputeClaimedAmount: null,
  triageStatus: 'none',
  triageResult: null,
  triagedAt: null,
};

describe('PartyBalanceConfirmationDialog & Ly Discrepancy Triage (#9889)', () => {
  beforeEach(() => {
    cache.current.clear();
  });

  it('renders online link creation button, copy-once link banner, lifecycle statuses, rotate/revoke controls, and Ly triage card without any chat UI', () => {
    setActiveLocale('vi');
    // The dialog lists online requests only once org.get has answered for the route's org.
    cache.current.setQueryData(['org', 'get', null], { slug: 'minh-khang', localizationPack: 'vn' });
    cache.current.setQueryData(
      [...listKey, { partyId: PARTY_ID, direction: '131', legalEntityId: ENTITY_ID, limit: 20 }],
      [disputedRow, sentRow],
    );

    const html = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <PartyBalanceConfirmationDialog
            open={true}
            onOpenChange={() => {}}
            partyId={PARTY_ID}
            partyName="Công ty CP An Phát"
            legalEntityId={ENTITY_ID}
            defaultAccountCode="131"
            initialActiveLink={{
              requestId: sentRow.id,
              url: `https://app.ludy.vn/-/balance-confirm#${TOKEN}`,
              expiresAt: '2027-01-15T00:00:00Z',
              fromDate: '2026-01-01',
              asOfDate: '2026-12-31',
              direction: '131',
              isDraft: true,
            }}
          />
        </I18nProvider>
      </QueryClientProvider>,
    );

    expect(html).toContain('Tạo liên kết đối chiếu online');
    expect(html).toContain('data-testid="balance-confirmation-link-banner"');
    expect(html).toContain(`https://app.ludy.vn/-/balance-confirm#${TOKEN}`);
    expect(html).toContain('Sao chép liên kết');
    expect(html).toContain('Sao chép tin nhắn');
    expect(html).toContain('Đánh dấu đã gửi');
    expect(html).toContain('Có chênh lệch');
    expect(html).toContain('Đã gửi');
    expect(html).toContain('Đổi liên kết');
    expect(html).toContain('Thu hồi liên kết');
    expect(html).toContain('Hủy yêu cầu');
    expect(html).toContain('data-testid="balance-confirmation-ly-triage"');
    expect(html).toContain('href="/minh-khang/bank"');
    expect(html).toContain('href="/minh-khang/intake"');
    expect(html).toContain('href="/minh-khang/inbox/00000000-0000-4000-8000-0000000000d1"');
    expect(html).toContain('min-h-11');
    // Strict #1210 / DESIGN.md 1.1 invariant: ZERO "Hỏi Ly" / "Ask Ly" chat buttons.
    expect(html).not.toContain('Hỏi Ly');
    expect(html).not.toContain('Ask Ly');
  });

  it('renders BalanceConfirmationLyTriageCard in English with claimed amount, delta, and deep links', () => {
    setActiveLocale('en');
    const html = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <BalanceConfirmationLyTriageCard row={disputedRow} orgSlug="minh-khang" />
        </I18nProvider>
      </QueryClientProvider>,
    );

    expect(html).toContain('discrepancy triage');
    expect(html).toContain('Book balance');
    expect(html).toContain('Claimed balance');
    expect(html).toContain('Delta');
    expect(html).toContain('Bank line');
    expect(html).toContain('Pending intake doc');
    expect(html).toContain('Pending proposal');
    expect(html).toContain('Open bank');
    expect(html).toContain('Open intake');
    expect(html).toContain('Open proposal');
    expect(html).not.toContain('Ask Ly');
    expect(html).not.toContain('Hỏi Ly');
  });

  it('renders triage.delta as a signed +/- variance instead of Debit/Credit balance labels (#9986)', () => {
    setActiveLocale('vi');
    const positiveHtml = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <BalanceConfirmationLyTriageCard row={disputedRow} orgSlug="minh-khang" />
        </I18nProvider>
      </QueryClientProvider>,
    );
    const positiveDelta = /data-testid="balance-confirmation-triage-delta">([^<]+)</.exec(positiveHtml)?.[1] ?? '';
    expect(positiveDelta).toMatch(/^\+5[.,]000[.,]000/);
    expect(positiveDelta).not.toContain('Dư Nợ');
    expect(positiveDelta).not.toContain('Dư Có');

    const negativeRow: BalanceConfirmationRow = {
      ...disputedRow,
      direction: '331',
      closingBalance: '-20000000',
      disputeClaimedAmount: '-15000000',
      triageResult: {
        ...disputedRow.triageResult!,
        bookClosingBalance: '-20000000',
        claimedAmount: '-15000000',
        delta: '-5000000',
      },
    };
    const negativeHtml = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <BalanceConfirmationLyTriageCard row={negativeRow} orgSlug="minh-khang" />
        </I18nProvider>
      </QueryClientProvider>,
    );
    const negativeDelta = /data-testid="balance-confirmation-triage-delta">([^<]+)</.exec(negativeHtml)?.[1] ?? '';
    expect(negativeDelta).toMatch(/^-5[.,]000[.,]000/);
    expect(negativeDelta).not.toContain('Dư Nợ');
    expect(negativeDelta).not.toContain('Dư Có');

    setActiveLocale('en');
    const negativeEnHtml = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <BalanceConfirmationLyTriageCard row={negativeRow} orgSlug="minh-khang" />
        </I18nProvider>
      </QueryClientProvider>,
    );
    const negativeEnDelta = /data-testid="balance-confirmation-triage-delta">([^<]+)</.exec(negativeEnHtml)?.[1] ?? '';
    expect(negativeEnDelta).toMatch(/^-₫?5,000,000/);
    expect(negativeEnDelta).not.toContain('Debit');
    expect(negativeEnDelta).not.toContain('Credit');
  });
});
