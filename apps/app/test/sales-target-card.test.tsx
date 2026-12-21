// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR tests for SalesTargetCard (#9551 Slice 2).
import { QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { activeLocale, catalog } from '../src/i18n/runtime.ts';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { formatMoney } from '../src/lib/format.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const client = vi.hoisted(() => ({
  current: null as unknown as import('@tanstack/react-query').QueryClient,
  deletedTargetIds: [] as string[],
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC({ defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (o?: { input?: unknown }) => {
            const queryKey = [...path, o?.input ?? null];
            return {
              queryKey,
              queryFn: async () => {
                const existing = client.current.getQueryData(queryKey);
                if (existing !== undefined) return existing;
                return Promise.reject(new Error('not fetched'));
              },
            };
          };
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {
      crm: {
        targets: {
          delete: async ({ targetId }: { targetId: string }) => {
            client.deletedTargetIds.push(targetId);
            return { ok: true };
          },
        },
      },
    },
    queryClient: client.current,
    errorMessage: (e: unknown) => String(e),
  };
});

const bootstrapHarness = createScopedDomHarness();
bootstrapHarness.installScopedDom();
const { createRoot } = await import('react-dom/client');
const {
  SalesTargetCard,
  currentTargetPeriodStart,
  formatTargetPeriodLabel,
  parseTargetAmountInput,
  progressBarWidthPct,
  shiftTargetPeriodStart,
} = await import('../src/components/sales-target-card.tsx');
await bootstrapHarness.teardownScopedDom();

const domHarness = createScopedDomHarness();

async function flush(ticks = 6) {
  await act(async () => {
    for (let i = 0; i < ticks; i += 1) await Promise.resolve();
    await new Promise<void>((r) => setTimeout(r, 15));
  });
}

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
  beforeEach(() => {
    client.current.clear();
    client.deletedTargetIds = [];
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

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
    expect(ownerHtml).toContain('aria-label="Xóa mục tiêu tổ chức"');
    expect(ownerHtml).toContain('aria-label="Xóa mục tiêu của Nguyễn Minh"');

    client.current.setQueryData(['org', 'get', null], { role: 'viewer' });
    const viewerHtml = renderCard();
    expect(viewerHtml).not.toContain('data-testid="sales-target-edit-button"');
    expect(viewerHtml).not.toContain('data-testid="sales-target-org-delete"');
  });

  it('formats USD Global Mode targets in org base currency and shows non-base currency notice (#11193)', () => {
    const start = currentTargetPeriodStart('month');
    client.current.setQueryData(['org', 'get', null], { role: 'owner', baseCurrency: 'USD' });
    client.current.setQueryData(['crm', 'targets', 'progress', { periodKind: 'month', periodStart: start }], {
      periodKind: 'month',
      periodStart: start,
      periodEnd: start,
      currency: 'USD',
      otherCurrencyCount: 2,
      otherCurrencies: ['EUR', 'VND'],
      org: {
        targetId: '00000000-0000-4000-8000-000000000001',
        scopeKind: 'org',
        userId: null,
        memberName: null,
        targetAmount: '50000',
        actualWonAmount: '25000.5',
        wonCount: 2,
        openPipelineAmount: '10000',
        openCount: 1,
        remainingAmount: '24999.5',
        attainmentPct: '50.0',
        currency: 'USD',
      },
      members: [],
      memberOptions: [],
    });

    const html = renderCard();
    const fmtLocale = activeLocale();
    expect(html).toContain(formatMoney('50000', fmtLocale, 'USD'));
    expect(html).toContain(formatMoney('25000.5', fmtLocale, 'USD'));
    expect(html).not.toContain('₫');
    expect(html).toContain('data-testid="sales-target-other-currency-notice"');
    expect(html).toContain('EUR, VND');
  });

  it('keeps sales target i18n keys synchronized and accurate for MEMBER_REQUIRED (#9657)', () => {
    expect(Object.keys(viMessages.reports.sales.targets).sort()).toEqual(Object.keys(en.reports.sales.targets).sort());
    expect(en.kernelErrors.codes.MEMBER_REQUIRED).toContain('select');
    expect(en.kernelErrors.codes.MEMBER_REQUIRED).not.toContain('not a member');
    expect(viMessages.kernelErrors.codes.MEMBER_REQUIRED).toContain('Cần chọn nhân sự');
    expect(viMessages.kernelErrors.codes.MEMBER_REQUIRED).not.toContain('không thuộc tổ chức');
  });

  it('requires inline destructive confirmation with row-specific aria-labels and 44px touch targets before deleting targets (#9657)', async () => {
    const start = currentTargetPeriodStart('month');
    const orgTargetId = '00000000-0000-4000-8000-000000000001';
    const memberTargetId = '00000000-0000-4000-8000-000000000002';
    const progressData = {
      periodKind: 'month',
      periodStart: start,
      periodEnd: start,
      currency: 'VND',
      org: {
        targetId: orgTargetId,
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
          targetId: memberTargetId,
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

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={client.current}>
          <IntlProvider locale="vi" messages={catalog('vi')}>
            <SalesTargetCard />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
    await flush();

    // 1. Org delete requires confirmation and preserves mobile 44px touch target classes.
    const orgDeleteBtn = container.querySelector('[data-testid="sales-target-org-delete"]')!;
    expect(orgDeleteBtn.getAttribute('aria-label')).toBe('Xóa mục tiêu tổ chức');
    expect(orgDeleteBtn.className).toContain('max-md:min-h-11');

    await act(async () => {
      orgDeleteBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(client.deletedTargetIds).toEqual([]);
    const orgConfirmBtn = container.querySelector('[data-testid="sales-target-org-confirm-delete"]')!;
    expect(orgConfirmBtn.getAttribute('aria-label')).toBe('Xác nhận xóa mục tiêu tổ chức');
    expect(orgConfirmBtn.className).toContain('max-md:min-h-11');

    // Cancel aborts without mutating.
    await act(async () => {
      container.querySelector('[data-testid="sales-target-org-cancel-delete"]')!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(client.deletedTargetIds).toEqual([]);
    expect(container.querySelector('[data-testid="sales-target-org-confirm-delete"]')).toBeNull();

    // Re-open and confirm deletes org target.
    await act(async () => {
      container.querySelector('[data-testid="sales-target-org-delete"]')!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await act(async () => {
      container.querySelector('[data-testid="sales-target-org-confirm-delete"]')!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flush();
    expect(client.deletedTargetIds).toEqual([orgTargetId]);

    // 2. Member delete requires row-specific confirmation naming the member.
    const memberDeleteBtn = container.querySelector('[data-testid="sales-target-member-delete"]')!;
    expect(memberDeleteBtn.getAttribute('aria-label')).toBe('Xóa mục tiêu của Nguyễn Minh');
    expect(memberDeleteBtn.className).toContain('max-md:min-h-11');

    await act(async () => {
      memberDeleteBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(client.deletedTargetIds).toEqual([orgTargetId]);
    const memberConfirmBtn = container.querySelector('[data-testid="sales-target-member-confirm-delete"]')!;
    expect(memberConfirmBtn.getAttribute('aria-label')).toBe('Xác nhận xóa mục tiêu của Nguyễn Minh');
    expect(memberConfirmBtn.className).toContain('max-md:min-h-11');

    await act(async () => {
      memberConfirmBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flush();
    expect(client.deletedTargetIds).toEqual([orgTargetId, memberTargetId]);
  });
});
