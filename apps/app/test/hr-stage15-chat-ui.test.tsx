// SPDX-License-Identifier: AGPL-3.0-only
// Stage 15 (S15-1, #7126): UI SSR and i18n parity tests for HR chat settings panel & /hr/my self-service opt-in card.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { HrChatChannelListResult, HrSelfChatLinkState } from '@ludy/kernel-contract';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { en as enMessages } from '../src/i18n/messages/en.ts';

const cache = { current: null as unknown as import('@tanstack/react-query').QueryClient };

vi.mock('@tanstack/react-router', async () => {
  const actual = await vi.importActual<typeof import('@tanstack/react-router')>('@tanstack/react-router');
  return {
    ...actual,
    Link: ({ children }: { children?: React.ReactNode }) => <a>{children}</a>,
    useNavigate: () => () => Promise.resolve(),
    useParams: () => ({ slug: 'demo-org' }),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  cache.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: [...path, opts?.input ?? {}],
            queryFn: () => Promise.reject(new Error('not fetched in SSR')),
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {},
    getCurrentOrg: () => 'demo-org',
    queryClient: cache.current,
    errorMessage: (e: unknown) => String(e),
  };
});

const { HrChatSettingsPanel } = await import('../src/components/hr-chat-settings-panel.tsx');
const { HrSelfChatLinkCard } = await import('../src/components/hr-self-chat-link-card.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

function wrap(node: React.ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={cache.current}>
      <I18nProvider>{node}</I18nProvider>
    </QueryClientProvider>,
  );
}

describe('HR Stage 15 chat notifications UI (#7126)', () => {
  it('maintains vi/en i18n parity for HR chat settings and /hr/my self-service opt-in', () => {
    expect(Object.keys(viMessages.hrAttendance.chatNotifications).sort()).toEqual(
      Object.keys(enMessages.hrAttendance.chatNotifications).sort(),
    );
    expect(Object.keys(viMessages.hrAttendance.chatNotifications.deliveryStatus).sort()).toEqual(
      Object.keys(enMessages.hrAttendance.chatNotifications.deliveryStatus).sort(),
    );
    expect(Object.keys(viMessages.hrMy.chatLink).sort()).toEqual(
      Object.keys(enMessages.hrMy.chatLink).sort(),
    );
  });

  it('renders HrChatSettingsPanel with channels, deliveries, PDPL link-only badge, and 44px mobile touch targets in vi and en', () => {
    const data: HrChatChannelListResult = {
      channels: [
        {
          id: '00000000-0000-0000-0000-000000000001',
          kind: 'telegram',
          label: 'Nhom duyet phep HR',
          enabled: true,
          savedBy: '00000000-0000-0000-0000-000000000002',
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-01T00:00:00.000Z',
        },
        {
          id: '00000000-0000-0000-0000-000000000003',
          kind: 'slack',
          label: 'Slack Quan ly',
          enabled: false,
          savedBy: '00000000-0000-0000-0000-000000000002',
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-01T00:00:00.000Z',
        },
      ],
      deliveries: [
        {
          id: '00000000-0000-0000-0000-000000000004',
          channelId: '00000000-0000-0000-0000-000000000001',
          kind: 'test',
          status: 'sent',
          attempts: 1,
          httpStatus: 200,
          lastErrorCode: null,
          createdAt: '2026-12-01T00:01:00.000Z',
          sentAt: '2026-12-01T00:01:05.000Z',
        },
      ],
    };
    cache.current.setQueryData(['hr', 'chat', 'channels', {}], data);

    const htmlVi = wrap(<HrChatSettingsPanel canManage={true} />, 'vi');
    expect(htmlVi).toContain('Nhom duyet phep HR');
    expect(htmlVi).toContain('Slack Quan ly');
    expect(htmlVi).toContain('Chỉ gửi liên kết (PDPL)');
    expect(htmlVi).toContain('max-md:min-h-11');

    const htmlEn = wrap(<HrChatSettingsPanel canManage={true} />, 'en');
    expect(htmlEn).toContain('HR chat channels (Telegram, Slack &amp; Zalo OA)');
    expect(htmlEn).toContain('Link-only (PDPL)');
    expect(htmlEn).toContain('Send test');

    const hiddenHtml = wrap(<HrChatSettingsPanel canManage={false} />, 'vi');
    expect(hiddenHtml).toBe('');
  });

  it('renders HrSelfChatLinkCard in opt-in and linked states with PDPL consent in vi and en', () => {
    const unlinkedState: HrSelfChatLinkState = {
      linkedEmployee: true,
      channels: [
        { id: '00000000-0000-0000-0000-000000000001', label: 'Bot HR Cong ty', kind: 'telegram' },
      ],
      activeLink: null,
    };
    cache.current.setQueryData(['hr', 'self', 'chatLink', 'get', {}], unlinkedState);

    const formVi = wrap(<HrSelfChatLinkCard />, 'vi');
    expect(formVi).toContain('Bot HR Cong ty');
    expect(formVi).toContain('hr-self-chat-consent');
    expect(formVi).toContain('91/2025/QH15');
    expect(formVi).toContain('max-md:min-h-11');

    const linkedState: HrSelfChatLinkState = {
      linkedEmployee: true,
      channels: [
        { id: '00000000-0000-0000-0000-000000000001', label: 'Bot HR Cong ty', kind: 'telegram' },
      ],
      activeLink: {
        id: '00000000-0000-0000-0000-000000000010',
        channelId: '00000000-0000-0000-0000-000000000001',
        kind: 'telegram',
        externalChatId: '987654321',
        consentGivenAt: '2026-12-01T02:00:00.000Z',
        revokedAt: null,
      },
    };
    cache.current.setQueryData(['hr', 'self', 'chatLink', 'get', {}], linkedState);

    const linkedEn = wrap(<HrSelfChatLinkCard />, 'en');
    expect(linkedEn).toContain('987654321');
    expect(linkedEn).toContain('Unlink Telegram');
  });
});
