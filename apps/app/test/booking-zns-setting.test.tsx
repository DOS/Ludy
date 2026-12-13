// SPDX-License-Identifier: AGPL-3.0-only
// Verifies BookingZnsSetting renders the monthly unknown ZNS count alongside sent, queued, and failed (#8366).
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BookingZnsConfigView } from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';

const client = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) });
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'queryKey') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), client: node([]), queryClient: client.current, errorMessage: (e: unknown) => String(e) };
});

const { BookingZnsSetting } = await import('../src/components/booking-zns-setting.tsx');

const sampleConfig: BookingZnsConfigView = {
  configured: true,
  enabled: true,
  channelConnectionId: '00000000-0000-4000-8000-000000000001',
  channelName: 'Zalo OA Test',
  channelActive: true,
  templateId: 'zns_tmpl_001',
  templateName: 'Nhac lich',
  templatePreview: 'Xin chao {{customer_name}}',
  unitCostVnd: '350.00',
  monthlyCapVnd: '10000.00',
  monthKey: '2026-12',
  spentVnd: '1400.00',
  remainingVnd: '8600.00',
  sentCount: 2,
  queuedCount: 1,
  failedCount: 3,
  unknownCount: 4,
  approvedAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

function renderIn(locale: 'vi' | 'en'): string {
  client.current.setQueryData(['crm', 'bookings', 'znsConfig'], sampleConfig);
  client.current.setQueryData(['channels', 'list'], [
    { id: '00000000-0000-4000-8000-000000000001', provider: 'zalo_oa', status: 'active', displayName: 'Zalo OA Test' },
  ]);
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={client.current}>
      <I18nProvider>
        <BookingZnsSetting />
      </I18nProvider>
    </QueryClientProvider>,
  );
}

describe('BookingZnsSetting usage summary (#8366)', () => {
  afterEach(() => {
    setActiveLocale('vi');
  });

  it('shows sent, queued, unknown, and failed counts in Vietnamese and English', () => {
    const viHtml = renderIn('vi');
    expect(viHtml).toContain('đã gửi 2');
    expect(viHtml).toContain('đang chờ 1');
    expect(viHtml).toContain('không rõ đã gửi chưa 4');
    expect(viHtml).toContain('lỗi 3');

    const enHtml = renderIn('en');
    expect(enHtml).toContain('sent 2');
    expect(enHtml).toContain('queued 1');
    expect(enHtml).toContain('unknown 4');
    expect(enHtml).toContain('failed 3');
  });
});
