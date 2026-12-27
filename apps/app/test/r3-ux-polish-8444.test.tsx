// SPDX-License-Identifier: AGPL-3.0-only
// Focused unit tests for Round 3 UX/a11y/localization & polling fixes (#8444):
// - localized e-invoice connectFields & writeback errorCode mapping
// - e-invoice stepped polling gated on errorCode === null
// - payment-reminder Batch Review bounded concurrency limiter & AbortSignal handling
// - Voucher Recovery @ludy/ui <Tabs> ARIA roles + DD/MM/YYYY date formatting
// - vi.ts / en.ts key and {placeholder} parity for new message namespaces
import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FinanceRecoveryVoidedListResult } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { connectFieldKey } from '../src/lib/einvoice-connections.ts';
import { createConcurrencyLimiter, PAYMENT_REMINDER_DRAFT_CONCURRENCY } from '../src/lib/payment-reminders.ts';

const cache = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: 'acme' }),
    useNavigate: () => vi.fn(),
    Link: ({ children, to, className, 'data-testid': testId }: { children?: ReactNode; to: string; className?: string; 'data-testid'?: string }) =>
      createElement('a', { href: to, className, 'data-testid': testId }, children),
  };
});

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({ ready: true, legalEntityId: '0190a000-0000-7000-8000-000000000001', entities: [] }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  cache.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')), retryOnMount: false });
        if (prop === 'mutationOptions') return (opts?: object) => ({ mutationFn: () => Promise.reject(new Error('not mutated')), ...opts });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), client: node([]), queryClient: cache.current, errorMessage: String };
});

const { writebackErrorKey } = await import('../src/components/stock-marketplace-writeback.tsx');
const { einvoiceDraftsPollInterval } = await import('../src/routes/sales-invoices.tsx');
const { VoucherRecoveryPage } = await import('../src/routes/voucher-recovery.tsx');

function placeholdersOf(text: string): string[] {
  return [...text.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]!).sort();
}

describe('Round 3 UX/a11y/localization & polling fixes (#8444)', () => {
  beforeEach(() => cache.current.clear());

  it('maps e-invoice connectFields camelCase keys to localized keys and returns null for unknown keys', () => {
    expect(connectFieldKey('clientId')).toBe('connectFields.clientId');
    expect(connectFieldKey('clientSecret')).toBe('connectFields.clientSecret');
    expect(connectFieldKey('taxCode')).toBe('connectFields.taxCode');
    expect(connectFieldKey('username')).toBe('connectFields.username');
    expect(connectFieldKey('user')).toBe('connectFields.username');
    expect(connectFieldKey('password')).toBe('connectFields.password');
    expect(connectFieldKey('unknownProviderField')).toBeNull();
  });

  it('maps marketplace stock writeback errorCodes to localized keys with safe fallback', () => {
    expect(writebackErrorKey('PROVIDER_TIMEOUT')).toBe('errorCodes.TIMEOUT');
    expect(writebackErrorKey('TIMEOUT')).toBe('errorCodes.TIMEOUT');
    expect(writebackErrorKey('SKU_NOT_FOUND')).toBe('errorCodes.SKU_NOT_FOUND');
    expect(writebackErrorKey('HTTP_401')).toBe('errorCodes.INVALID_CREDENTIALS');
    expect(writebackErrorKey('HTTP_429')).toBe('errorCodes.HTTP_429_EXHAUSTED');
    expect(writebackErrorKey('HTTP_502')).toBe('errorCodes.PROVIDER_SERVER_ERROR');
    expect(writebackErrorKey('TIKTOK_99999')).toBe('errorCodes.UNKNOWN');
    expect(writebackErrorKey('SHOPEE_RAW_CODE')).toBe('errorCodes.UNKNOWN');
  });

  it('gates issued e-invoice polling on errorCode === null and applies stepped backoff', () => {
    const issuedWithoutEvidenceAndNoError = [{ state: 'issued' as const, evidenceStored: false, errorCode: null }];
    expect(einvoiceDraftsPollInterval(issuedWithoutEvidenceAndNoError, 1)).toBe(3000);
    expect(einvoiceDraftsPollInterval(issuedWithoutEvidenceAndNoError, 5)).toBe(3000);
    expect(einvoiceDraftsPollInterval(issuedWithoutEvidenceAndNoError, 6)).toBe(6000);
    expect(einvoiceDraftsPollInterval(issuedWithoutEvidenceAndNoError, 11)).toBe(15000);
    expect(einvoiceDraftsPollInterval(issuedWithoutEvidenceAndNoError, 16)).toBe(30000);
    expect(einvoiceDraftsPollInterval(issuedWithoutEvidenceAndNoError, 21)).toBe(false);

    // Deferred provider fetch that recorded an errorCode must stop polling immediately.
    const issuedWithError = [{ state: 'issued' as const, evidenceStored: false, errorCode: 'FILES_UNAVAILABLE' }];
    expect(einvoiceDraftsPollInterval(issuedWithError, 1)).toBe(false);

    // Settled drafts do not poll.
    const settled = [{ state: 'issued' as const, evidenceStored: true, errorCode: null }];
    expect(einvoiceDraftsPollInterval(settled, 1)).toBe(false);

    // Submitting/pending drafts still poll with backoff.
    const pending = [{ state: 'pending' as const, evidenceStored: false, errorCode: null }];
    expect(einvoiceDraftsPollInterval(pending, 1)).toBe(3000);
  });

  it('bounds concurrent payment-reminder draft fetches and cancels queued work on AbortSignal', async () => {
    expect(PAYMENT_REMINDER_DRAFT_CONCURRENCY).toBe(4);
    const runLimited = createConcurrencyLimiter(4);
    let inFlight = 0;
    let maxInFlight = 0;

    const results = await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        runLimited(async () => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await new Promise((resolve) => setTimeout(resolve, 5));
          inFlight -= 1;
          return index;
        }),
      ),
    );

    expect(results).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    expect(maxInFlight).toBeLessThanOrEqual(4);
    expect(inFlight).toBe(0);

    // Aborted queued task rejects without invoking task body.
    const limiter = createConcurrencyLimiter(1);
    let releaseFirst!: () => void;
    const first = limiter(
      () =>
        new Promise<string>((resolve) => {
          releaseFirst = () => resolve('first');
        }),
    );
    const controller = new AbortController();
    let secondStarted = false;
    const second = limiter(async () => {
      secondStarted = true;
      return 'second';
    }, controller.signal);

    controller.abort();
    await expect(second).rejects.toThrow();
    expect(secondStarted).toBe(false);

    releaseFirst();
    await expect(first).resolves.toBe('first');
  });

  it('renders VoucherRecoveryPage with accessible @ludy/ui Tabs and DD/MM/YYYY dates', () => {
    const seeded: FinanceRecoveryVoidedListResult = {
      legalEntityId: '0190a000-0000-7000-8000-000000000001',
      days: 90,
      kind: 'all',
      counts: { total: 1, document: 0, cashVoucher: 1, journalVoucher: 0 },
      items: [
        {
          id: '0190a000-0000-7000-8000-000000000099',
          kind: 'cash_voucher',
          direction: null,
          voucherType: 'cash_payment',
          cashAccount: '111',
          reference: 'PC-2026-001',
          voucherDate: '2026-11-15',
          reversedDate: '2026-11-20',
          reversedAt: '2026-11-20T08:00:00.000Z',
          reversalEntryId: '0190a000-0000-7000-8000-000000000098',
          originalEntryId: '0190a000-0000-7000-8000-000000000097',
          amount: '1500000',
          currency: 'VND',
          partyId: null,
          partyName: 'Công ty An Khang',
          originalMemo: 'Chi tiền văn phòng phẩm',
          reason: 'Nhập sai số tiền',
          recoveryMemo: 'Lập lại từ PC-2026-001',
        },
      ],
    };
    cache.current.setQueryData(['org', 'get'], { slug: 'acme', localizationPack: 'vn', baseCurrency: 'VND' });
    cache.current.setQueryData(['financeRecovery', 'voidedList'], seeded);

    const html = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <VoucherRecoveryPage />
        </IntlProvider>
      </QueryClientProvider>,
    );

    expect(html).toContain('data-slot="tabs"');
    expect(html).toContain('data-slot="tabs-list"');
    expect(html).toContain('data-slot="tabs-trigger"');
    expect(html).toContain('data-slot="tabs-content"');
    expect(html).toContain('role="tablist"');
    expect(html).toContain('role="tab"');
    expect(html).toContain('role="tabpanel"');
    expect(html).toContain('15/11/2026');
    expect(html).toContain('20/11/2026');
    expect(html).not.toContain('2026-11-15');
    expect(html).not.toContain('2026-11-20');
  });

  it('maintains exact vi/en key and {placeholder} parity for all new i18n entries', () => {
    const groups: Array<[Record<string, string>, Record<string, string>]> = [
      [en.einvoiceConnections.connectFields, viMessages.einvoiceConnections.connectFields],
      [en.stock.marketplaceWriteback.errorCodes, viMessages.stock.marketplaceWriteback.errorCodes],
      [en.salesInvoices.draftErrors, viMessages.salesInvoices.draftErrors],
    ];
    for (const [enGroup, viGroup] of groups) {
      expect(Object.keys(viGroup).sort()).toEqual(Object.keys(enGroup).sort());
      for (const key of Object.keys(enGroup)) {
        expect(placeholdersOf(viGroup[key]!)).toEqual(placeholdersOf(enGroup[key]!));
      }
    }
  });
});
