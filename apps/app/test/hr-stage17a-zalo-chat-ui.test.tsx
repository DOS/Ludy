// SPDX-License-Identifier: AGPL-3.0-only
// Stage 17A (#7794, S17-1): UI SSR and i18n parity tests for Zalo OA HR chat notification channel
// settings and /hr/my employee self-service Zalo OA opt-in card.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { HrChatChannelListResult, HrSelfChatLinkState } from '@ludy/kernel-contract';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';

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

describe('HR Stage 17A Zalo OA chat notifications UI (#7794)', () => {
  it('maintains 100% vi/en i18n key parity for chatNotifications, chatLink, and HR_CHAT error codes', () => {
    expect(Object.keys(viMessages.hrAttendance.chatNotifications).sort()).toEqual(
      Object.keys(enMessages.hrAttendance.chatNotifications).sort(),
    );
    expect(Object.keys(viMessages.hrMy.chatLink).sort()).toEqual(
      Object.keys(enMessages.hrMy.chatLink).sort(),
    );
    const viHrChatErrors = Object.keys(viMessages.kernelErrors.codes).filter((k) => k.startsWith('HR_CHAT_')).sort();
    const enHrChatErrors = Object.keys(enMessages.kernelErrors.codes).filter((k) => k.startsWith('HR_CHAT_')).sort();
    expect(viHrChatErrors).toEqual(enHrChatErrors);
    expect(viHrChatErrors).toContain('HR_CHAT_ZALO_TOKEN_INVALID');
    expect(viHrChatErrors).toContain('HR_CHAT_ZALO_TEST_REQUIRES_LINK');
    expect(viHrChatErrors).toContain('HR_CHAT_ID_INVALID');
  });

  it('renders Zalo OA channel badge and option in HrChatSettingsPanel in vi and en', () => {
    const data: HrChatChannelListResult = {
      channels: [
        {
          id: '00000000-0000-0000-0000-000000001701',
          kind: 'zalo_oa',
          label: 'Zalo OA Cong ty',
          enabled: true,
          savedBy: '00000000-0000-0000-0000-000000001702',
          createdAt: '2026-12-09T00:00:00.000Z',
          updatedAt: '2026-12-09T00:00:00.000Z',
        },
      ],
      deliveries: [],
    };
    cache.current.setQueryData(['hr', 'chat', 'channels', {}], data);

    const htmlVi = wrap(<HrChatSettingsPanel canManage={true} />, 'vi');
    expect(htmlVi).toContain('Zalo OA Cong ty');
    expect(htmlVi).toContain('value="zalo_oa"');
    expect(htmlVi).toContain('Kênh thông báo nhân sự (Telegram, Slack &amp; Zalo OA)');
    expect(htmlVi).toContain('max-md:min-h-11');

    const htmlEn = wrap(<HrChatSettingsPanel canManage={true} />, 'en');
    expect(htmlEn).toContain('HR chat channels (Telegram, Slack &amp; Zalo OA)');
    expect(htmlEn).toContain('Zalo OA');
  });

  it('renders Zalo OA opt-in and active linked state in HrSelfChatLinkCard in vi and en', () => {
    const unlinkedZalo: HrSelfChatLinkState = {
      linkedEmployee: true,
      channels: [
        { id: '00000000-0000-0000-0000-000000001701', label: 'Zalo OA Nhan su', kind: 'zalo_oa' },
      ],
      activeLink: null,
    };
    cache.current.setQueryData(['hr', 'self', 'chatLink', 'get', {}], unlinkedZalo);

    const formVi = wrap(<HrSelfChatLinkCard />, 'vi');
    expect(formVi).toContain('Zalo OA Nhan su (Zalo OA)');
    expect(formVi).toContain('hr-self-zalo-id');
    expect(formVi).toContain('hr-self-chat-consent');
    expect(formVi).toContain('91/2025/QH15');

    const linkedZalo: HrSelfChatLinkState = {
      linkedEmployee: true,
      channels: [
        { id: '00000000-0000-0000-0000-000000001701', label: 'Zalo OA Nhan su', kind: 'zalo_oa' },
      ],
      activeLink: {
        id: '00000000-0000-0000-0000-000000001710',
        channelId: '00000000-0000-0000-0000-000000001701',
        kind: 'zalo_oa',
        externalChatId: '1234567890123456789',
        consentGivenAt: '2026-12-09T02:00:00.000Z',
        revokedAt: null,
      },
    };
    cache.current.setQueryData(['hr', 'self', 'chatLink', 'get', {}], linkedZalo);

    const linkedEn = wrap(<HrSelfChatLinkCard />, 'en');
    expect(linkedEn).toContain('1234567890123456789');
    expect(linkedEn).toContain('Unlink Zalo OA');

    const linkedVi = wrap(<HrSelfChatLinkCard />, 'vi');
    expect(linkedVi).toContain('Hủy liên kết Zalo OA');
  });
});
