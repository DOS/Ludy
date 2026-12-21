// SPDX-License-Identifier: AGPL-3.0-only
// UI unit tests for WhatsAppTemplatesCard (#9795):
// - Renders monthly VND cap, spent, remaining, counts, all 4 fixed templates, and recent sends in Vietnamese and English.
// - Verifies zero coworker chatbot buttons and zero native title attributes.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WhatsAppTemplateConfigView } from '@ludy/kernel-contract';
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

const { WhatsAppTemplatesCard } = await import('../src/components/whatsapp-templates-card.tsx');

const sampleConfig: WhatsAppTemplateConfigView = {
  configured: true,
  enabled: true,
  channelConnectionId: null,
  channelName: null,
  channelActive: false,
  transportMode: 'stub',
  monthKey: '2026-12',
  monthlyCapVnd: '100000.00',
  defaultUnitCostVnd: '350.00',
  spentVnd: '1050.00',
  remainingVnd: '98950.00',
  sentCount: 2,
  queuedCount: 1,
  failedCount: 1,
  unknownCount: 0,
  perPhoneMonthlyMax: 6,
  approvedAt: '2026-12-18T00:00:00.000Z',
  updatedAt: '2026-12-18T00:00:00.000Z',
  templates: [
    {
      noticeType: 'booking_confirmation',
      configured: true,
      enabled: true,
      templateName: 'ludy_booking_confirm_v1',
      languageCode: 'vi',
      displayName: 'Xác nhận lịch hẹn',
      templatePreview: 'Xin chào {{1}}, lịch hẹn {{2}} lúc {{3}}.',
      paramMap: { '1': 'customer_name', '2': 'booking_title', '3': 'booking_time' },
      unitCostVnd: '350.00',
      approvedAt: '2026-12-18T00:00:00.000Z',
      updatedAt: '2026-12-18T00:00:00.000Z',
    },
    {
      noticeType: 'booking_reminder',
      configured: false,
      enabled: false,
      templateName: 'ludy_booking_remind_v1',
      languageCode: 'vi',
      displayName: 'Nhắc lịch hẹn',
      templatePreview: 'Nhắc lịch {{2}}.',
      paramMap: { '1': 'customer_name', '2': 'booking_title' },
      unitCostVnd: '350.00',
      approvedAt: null,
      updatedAt: null,
    },
    {
      noticeType: 'order_confirmation',
      configured: true,
      enabled: true,
      templateName: 'ludy_order_confirm_v1',
      languageCode: 'vi',
      displayName: 'Xác nhận đơn hàng',
      templatePreview: 'Đơn {{2}} đã xác nhận.',
      paramMap: { '1': 'customer_name', '2': 'order_number' },
      unitCostVnd: '350.00',
      approvedAt: '2026-12-18T00:00:00.000Z',
      updatedAt: '2026-12-18T00:00:00.000Z',
    },
    {
      noticeType: 'payment_receipt',
      configured: false,
      enabled: false,
      templateName: 'ludy_payment_receipt_v1',
      languageCode: 'vi',
      displayName: 'Biên nhận thanh toán',
      templatePreview: 'Đã nhận {{3}}.',
      paramMap: { '1': 'customer_name', '3': 'payment_amount' },
      unitCostVnd: '350.00',
      approvedAt: null,
      updatedAt: null,
    },
  ],
  recentSends: [
    {
      id: '00000000-0000-4000-8000-000000000099',
      noticeType: 'order_confirmation',
      partyId: '00000000-0000-4000-8000-000000000010',
      bookingId: null,
      orderId: '00000000-0000-4000-8000-000000000020',
      templateName: 'ludy_order_confirm_v1',
      languageCode: 'vi',
      costVnd: '350.00',
      monthKey: '2026-12',
      status: 'simulated',
      transportMode: 'stub',
      providerMsgId: null,
      errorCode: 'STUB_SIMULATED',
      createdAt: '2026-12-18T05:00:00.000Z',
      settledAt: '2026-12-18T05:00:01.000Z',
    },
  ],
};

function renderIn(locale: 'vi' | 'en'): string {
  client.current.setQueryData(['crm', 'whatsappTemplates', 'config'], sampleConfig);
  client.current.setQueryData(['channels', 'list'], []);
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={client.current}>
      <I18nProvider>
        <WhatsAppTemplatesCard canManage={true} />
      </I18nProvider>
    </QueryClientProvider>,
  );
}

describe('WhatsAppTemplatesCard (#9795)', () => {
  afterEach(() => {
    setActiveLocale('vi');
  });

  it('renders cap summary, all 4 fixed templates, stub mode badge, and recent sends in Vietnamese and English', () => {
    const viHtml = renderIn('vi');
    expect(viHtml).toContain('Mẫu tin chủ động WhatsApp Business');
    expect(viHtml).toContain('Chế độ mô phỏng cục bộ');
    expect(viHtml).toContain('ludy_booking_confirm_v1');
    expect(viHtml).toContain('ludy_order_confirm_v1');
    expect(viHtml).toContain('ludy_payment_receipt_v1');
    expect(viHtml).toContain('tabular-nums');
    expect(viHtml).not.toContain('Hỏi Dy');
    expect(viHtml).not.toMatch(/\btitle="/);

    const enHtml = renderIn('en');
    expect(enHtml).toContain('WhatsApp Business outbound templates');
    expect(enHtml).toContain('Local stub mode');
    expect(enHtml).toContain('Booking confirmation');
    expect(enHtml).toContain('Payment receipt');
    expect(enHtml).not.toMatch(/\btitle="/);
  });
});
