// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR tests for SalesTargetCard (#9551 Slice 2).
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';

const client = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return (o?: { input?: unknown }) => ({ queryKey: [...path, o?.input ?? null], queryFn: () => Promise.reject(new Error('not fetched')) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), client: node([]), queryClient: client.current, errorMessage: (e: unknown) => String(e) };
});

const {
  SalesTargetCard,
  currentTargetPeriodStart,
  formatTargetPeriodLabel,
  parseTargetAmountInput,
  progressBarWidthPct,
  shiftTargetPeriodStart,
} = await import('../src/components/sales-target-card.tsx');

function renderCard(): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={client.current}>
      <IntlProvider locale="vi" messages={catalog('vi')}>
        <SalesTargetCard />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('SalesTargetCard (#9551 Slice 2)', () => {
  beforeEach(() => client.current.clear());

  it('handles period shifting, formatting, VND amount parsing, and clamped progress width', () => {
    expect(shiftTargetPeriodStart('month', '2026-12-01', 1)).toBe('2027-01-01');
    expect(shiftTargetPeriodStart('month', '2026-01-01', -1)).toBe('2025-12-01');
    expect(shiftTargetPeriodStart('quarter', '2026-10-01', 1)).toBe('2027-01-01');
    expect(formatTargetPeriodLabel('month', '2026-05-01')).toBe('05/2026');
    expect(formatTargetPeriodLabel('quarter', '2026-04-01')).toBe('Q2/2026');
    expect(parseTargetAmountInput('500.000.000')).toBe('500000000');
    expect(parseTargetAmountInput('125000.50')).toBe('125000.50');
    expect(parseTargetAmountInput('125000,50')).toBe('125000.50');
    expect(parseTargetAmountInput('5.000.000,50')).toBe('5000000.50');
    expect(parseTargetAmountInput('1,2,3')).toBeNull();
    expect(parseTargetAmountInput('-100')).toBeNull();
    expect(parseTargetAmountInput('abc')).toBeNull();
    expect(progressBarWidthPct(null)).toBe(0);
    expect(progressBarWidthPct('75.4')).toBe(75);
    expect(progressBarWidthPct('145.2')).toBe(100);
  });

  it('renders org and member target progress for owners and hides management controls for viewers', () => {
    const start = currentTargetPeriodStart('month');
    const progressData = {
      periodKind: 'month',
      periodStart: start,
      periodEnd: start,
      currency: 'VND',
      org: {
        targetId: '00000000-0000-4000-8000-000000000001',
        scopeKind: 'org',
        userId: null,
        memberName: null,
        targetAmount: '500000000',
        actualWonAmount: '250000000',
        wonCount: 2,
        openPipelineAmount: '100000000',
        openCount: 3,
        remainingAmount: '250000000',
        attainmentPct: '50.0',
        currency: 'VND',
      },
      members: [
        {
          targetId: '00000000-0000-4000-8000-000000000002',
          scopeKind: 'member',
          userId: '00000000-0000-4000-8000-000000000010',
          memberName: 'Nguyễn Minh',
          targetAmount: '200000000',
          actualWonAmount: '150000000',
          wonCount: 1,
          openPipelineAmount: '50000000',
          openCount: 1,
          remainingAmount: '50000000',
          attainmentPct: '75.0',
          currency: 'VND',
        },
      ],
      memberOptions: [{ userId: '00000000-0000-4000-8000-000000000010', name: 'Nguyễn Minh', role: 'member' }],
    };

    client.current.setQueryData(['org', 'get', null], { role: 'owner' });
    client.current.setQueryData(['crm', 'targets', 'progress', { periodKind: 'month', periodStart: start }], progressData);
    const ownerHtml = renderCard();
    expect(ownerHtml).toContain(viMessages.reports.sales.targets.title);
    expect(ownerHtml).toContain('Nguyễn Minh');
    expect(ownerHtml).toContain('50.0');
    expect(ownerHtml).toContain('75.0');
    expect(ownerHtml).toContain('data-testid="sales-target-edit-button"');

    client.current.setQueryData(['org', 'get', null], { role: 'viewer' });
    const viewerHtml = renderCard();
    expect(viewerHtml).not.toContain('data-testid="sales-target-edit-button"');
    expect(viewerHtml).not.toContain('data-testid="sales-target-org-delete"');
  });
});
