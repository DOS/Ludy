// SPDX-License-Identifier: AGPL-3.0-only
// SSR & i18n tests for 1-click Facebook Page reconnect and add-page via OAuth Hub (#13678).
import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';

const state = vi.hoisted(() => ({
  qc: null as unknown as import('@tanstack/react-query').QueryClient,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.qc = new QC({ defaultOptions: { queries: { retryOnMount: false, retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) });
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {},
    queryClient: state.qc,
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
    fetchConversationImage: () => Promise.reject(new Error('not called')),
  };
});

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({
    aiEnabled: false,
    modules: ['kernel', 'social'],
    channels: { oauth: ['facebook_page', 'instagram'], sandbox: true },
  }),
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: 'acme' }),
    useSearch: () => ({}),
    useNavigate: () => vi.fn(),
    Link: ({ children, to, params, className, ...rest }: { children?: ReactNode; to: string; params?: Record<string, string>; className?: string; [k: string]: unknown }) =>
      createElement('a', { href: to.replace('$slug', params?.slug ?? ''), className, ...rest }, children),
  };
});

const stub = (name: string) => () => <div data-stub={name} />;
vi.mock('../src/components/social-brand-voice.tsx', () => ({ VoiceEditor: stub('voice') }));
vi.mock('../src/components/social-watermark.tsx', () => ({ WatermarkCard: stub('watermark') }));
vi.mock('../src/components/social-report-branding.tsx', () => ({ ReportBrandingCard: stub('report-branding') }));
vi.mock('../src/components/social-publish-hold.tsx', () => ({ PublishHoldCard: stub('publish-hold') }));
vi.mock('../src/components/social-banned-words.tsx', () => ({ BannedWordsCard: stub('banned-words') }));
vi.mock('../src/components/social-review-checklist.tsx', () => ({ ReviewChecklistCard: stub('review-checklist') }));
vi.mock('../src/components/social-channel-access.tsx', () => ({
  ChannelAccessCard: stub('channel-access'),
  useChannelScope: () => ({ loading: false, limited: false, allows: () => true }),
}));
vi.mock('../src/components/social-chat-alert.tsx', () => ({ ChatAlertCard: stub('chat-alert') }));
vi.mock('../src/components/social-plan-review.tsx', () => ({ PlanReviewCard: stub('plan-review') }));
vi.mock('../src/components/social-calendar-feed.tsx', () => ({ CalendarFeedCard: stub('calendar-feed') }));
vi.mock('../src/components/social-share.tsx', () => ({ ShareCard: stub('share') }));
vi.mock('../src/components/social-channel-sets.tsx', () => ({ ChannelSetsCard: stub('channel-sets'), QueueFollow: stub('queue-follow') }));
vi.mock('../src/components/web-chat-widget-card.tsx', () => ({ WebChatWidgetCard: stub('web-chat-widget') }));

const { SocialChannelsPage } = await import('../src/routes/social-channels.tsx');

const SRC_CONN = '00000000-0000-4000-8000-000000000001';
const EXP_CONN = '00000000-0000-4000-8000-000000000002';

function seedBase(role: 'owner' | 'member') {
  state.qc.clear();
  state.qc.setQueryData(['org', 'get'], { role, members: [] });
  state.qc.setQueryData(['me', 'get'], { userId: 'u1', orgs: [{ slug: 'acme', role }] });
  state.qc.setQueryData(['channels', 'list'], [
    {
      id: SRC_CONN,
      provider: 'facebook_page',
      externalAccountId: '10001',
      displayName: 'Page Active',
      scopes: ['pages_show_list', 'pages_manage_posts', 'pages_read_engagement'],
      status: 'active',
      expiresAt: null,
      connectedBy: 'u1',
      connectedAt: '2027-05-01T00:00:00.000Z',
      chatState: 'off',
    },
    {
      id: EXP_CONN,
      provider: 'facebook_page',
      externalAccountId: '10002',
      displayName: 'Page Expired',
      scopes: ['pages_show_list', 'pages_manage_posts', 'pages_read_engagement'],
      status: 'expired',
      expiresAt: null,
      connectedBy: 'u1',
      connectedAt: '2027-05-01T00:00:00.000Z',
      chatState: 'off',
    },
  ]);
  state.qc.setQueryData(['social', 'channels', 'avatars'], []);
  state.qc.setQueryData(['social', 'policies', 'list'], []);
  state.qc.setQueryData(['social', 'channels', 'waiting'], []);
  state.qc.setQueryData(['social', 'brandVoices', 'list'], []);
}

function renderChannels(locale: 'vi' | 'en') {
  return renderToStaticMarkup(
    <QueryClientProvider client={state.qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        <SocialChannelsPage />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('Facebook OAuth Hub 1-click reconnect & add-page UI (#13678)', () => {
  const viMsg = catalog('vi');
  const enMsg = catalog('en');

  beforeEach(() => {
    state.qc.clear();
  });

  it('shows discoverable add-page card and reconnect button for admins, hides from members', () => {
    seedBase('owner');
    state.qc.setQueryData(['channels', 'facebookHubPages'], {
      available: true,
      reason: 'ok',
      pages: [
        {
          externalAccountId: '10001',
          displayName: 'Page Active',
          status: 'connected',
          connectionId: SRC_CONN,
          sourceConnectionId: SRC_CONN,
          hasCommentsScope: false,
        },
        {
          externalAccountId: '10002',
          displayName: 'Page Expired',
          status: 'expired',
          connectionId: EXP_CONN,
          sourceConnectionId: EXP_CONN,
          hasCommentsScope: false,
        },
        {
          externalAccountId: '10003',
          displayName: 'Shop Moi',
          status: 'not_connected',
          connectionId: null,
          sourceConnectionId: SRC_CONN,
          hasCommentsScope: true,
        },
      ],
    });

    const viHtml = renderChannels('vi');
    expect(viHtml).toContain('data-testid="fb-hub-discover-section"');
    expect(viHtml).toContain('data-testid="fb-hub-connect-10003"');
    expect(viHtml).toContain('Shop Moi');
    expect(viHtml).toContain(`data-testid="channel-reconnect-${EXP_CONN}"`);
    expect(viHtml).toContain(viMsg.social.fbHub.discoverTitle);
    expect(viHtml).toContain('max-md:min-h-11');

    const enHtml = renderChannels('en');
    expect(enHtml).toContain(enMsg.social.fbHub.discoverTitle);

    seedBase('member');
    state.qc.setQueryData(['channels', 'facebookHubPages'], {
      available: true,
      reason: 'ok',
      pages: [
        {
          externalAccountId: '10003',
          displayName: 'Shop Moi',
          status: 'not_connected',
          connectionId: null,
          sourceConnectionId: SRC_CONN,
          hasCommentsScope: true,
        },
      ],
    });
    const memberHtml = renderChannels('vi');
    expect(memberHtml).not.toContain('data-testid="fb-hub-discover-section"');
    expect(memberHtml).not.toContain(`data-testid="channel-reconnect-${EXP_CONN}"`);
  });

  it('shows reauth fallback banner with OAuth button when Hub grant expired', () => {
    seedBase('owner');
    state.qc.setQueryData(['channels', 'facebookHubPages'], {
      available: false,
      reason: 'reauth_required',
      pages: [],
    });

    const html = renderChannels('vi');
    expect(html).toContain('data-testid="fb-hub-reauth-banner"');
    expect(html).toContain('data-testid="fb-hub-reauth-button"');
    expect(html).toContain(viMsg.social.fbHub.reauthBanner);
    expect(html).toContain(viMsg.social.fbHub.reauthAction);
  });

  it('uses plain Vietnamese copy with zero em dashes in fbHub strings', () => {
    const values = Object.values(viMsg.social.fbHub);
    expect(values.length).toBeGreaterThan(10);
    for (const v of values) {
      expect(v).not.toContain('\u2014');
      expect(v).not.toContain('\u2013');
    }
  });

  it('checks i18n key parity between vi and en for social.fbHub', () => {
    expect(Object.keys(viMsg.social.fbHub).sort()).toEqual(Object.keys(enMsg.social.fbHub).sort());
  });
});
