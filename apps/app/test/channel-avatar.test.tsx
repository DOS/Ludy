// SPDX-License-Identifier: AGPL-3.0-only
// ChannelAvatar photo + initials fallback + corner platform badge, PlatformBrandIcon CSS token
// registration across light/dark themes, and /social/channels integration (#9013).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';
import { catalog } from '../src/i18n/runtime.ts';

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const state = vi.hoisted(() => ({
  qc: null as unknown as import('@tanstack/react-query').QueryClient,
  search: {} as Record<string, unknown>,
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
    useSearch: () => state.search,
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

const { ChannelAvatar } = await import('../src/components/channel-avatar.tsx');
const { PlatformBrandIcon } = await import('../src/components/platform-brand-icon.tsx');
const { SocialChannelsPage } = await import('../src/routes/social-channels.tsx');

const PNG_DATA_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==';
const GLOBALS_CSS_PATH = fileURLToPath(new URL('../../../packages/ui/src/styles/globals.css', import.meta.url));
const APP_STYLES_PATH = join(fileURLToPath(new URL('..', import.meta.url)), 'src/styles.css');

describe('PlatformBrandIcon & --platform-* theme tokens (#9013)', () => {
  it('registers all platform tokens in @theme inline plus :root and .dark inside packages/ui globals.css', () => {
    const css = readFileSync(GLOBALS_CSS_PATH, 'utf8');
    const appStyles = readFileSync(APP_STYLES_PATH, 'utf8');
    expect(appStyles).toContain('@ludy/ui/globals.css');

    for (const token of [
      'platform-facebook',
      'platform-zalo',
      'platform-instagram-a',
      'platform-instagram-b',
      'platform-instagram-c',
      'platform-surface',
      'platform-glyph',
    ]) {
      expect(css).toContain(`--color-${token}: var(--${token});`);
      expect(css.match(new RegExp(`--${token}:`, 'g'))?.length ?? 0).toBeGreaterThanOrEqual(2);
    }

    const fbMarkup = renderToStaticMarkup(<PlatformBrandIcon provider="facebook_page" />);
    expect(fbMarkup).toContain('class="fill-platform-facebook"');
    expect(fbMarkup).toContain('class="fill-platform-glyph"');
    expect(fbMarkup).not.toContain('fill="var(');
  });
});

describe('ChannelAvatar', () => {
  const domHarness = createScopedDomHarness();

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('renders synced raster avatar photo with bottom-right platform corner badge', () => {
    const html = renderToStaticMarkup(
      <ChannelAvatar name="Quán Cà Phê Sài Gòn" provider="facebook_page" avatarDataUrl={PNG_DATA_URL} />,
    );
    expect(html).toContain(`<img src="${PNG_DATA_URL}" alt="" class="size-full rounded-full object-cover"`);
    expect(html).toContain('data-slot="channel-avatar-badge"');
    expect(html).toContain('data-platform="facebook_page"');
    expect(html).toContain('ring-2 ring-card');
  });

  it('falls back to initials when no avatar exists and on <img> load error', async () => {
    const noImg = renderToStaticMarkup(
      <ChannelAvatar name="Tiệm Bánh An Nhiên" provider="instagram" avatarDataUrl={null} />,
    );
    expect(noImg).not.toContain('<img');
    expect(noImg).toContain('>TN<');
    expect(noImg).toContain('data-platform="instagram"');

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(<ChannelAvatar name="Tiệm Bánh An Nhiên" provider="facebook_page" avatarDataUrl={PNG_DATA_URL} />);
    });
    const img = container.querySelector('img');
    expect(img).not.toBeNull();

    await act(async () => {
      img!.dispatchEvent({ type: 'error', bubbles: false });
    });
    expect(container.querySelector('img')).toBeNull();
    expect(container.textContent).toContain('TN');
  });
});

describe('/social/channels avatar wiring & i18n (#9013)', () => {
  const viMsg = catalog('vi');
  const enMsg = catalog('en');

  beforeEach(() => {
    state.qc.clear();
    state.search = {};
  });

  it('renders real channel avatar and admin Sync avatars button on connected channels screen', () => {
    const channelsData = [
      {
        id: '00000000-0000-4000-8000-000000000001',
        provider: 'facebook_page',
        externalAccountId: '111',
        displayName: 'Quán Cà Phê Sài Gòn',
        scopes: ['pages_show_list', 'pages_manage_posts'],
        status: 'active',
        expiresAt: null,
        connectedBy: 'u1',
        connectedAt: '2027-05-01T00:00:00.000Z',
        chatState: 'off',
      },
    ];
    const seedRole = (role: 'owner' | 'member') => {
      state.qc.clear();
      state.qc.setQueryData(['org', 'get'], { role, members: [] });
      state.qc.setQueryData(['me', 'get'], { userId: 'u1', orgs: [{ slug: 'acme', role }] });
      state.qc.setQueryData(['channels', 'list'], channelsData);
      state.qc.setQueryData(['social', 'channels', 'avatars'], [
        {
          connectionId: '00000000-0000-4000-8000-000000000001',
          avatarDataUrl: PNG_DATA_URL,
          avatarSyncedAt: '2027-05-26T10:00:00.000Z',
        },
      ]);
      state.qc.setQueryData(['social', 'policies', 'list'], []);
      state.qc.setQueryData(['social', 'channels', 'waiting'], []);
      state.qc.setQueryData(['social', 'brandVoices', 'list'], []);
    };

    const renderPage = (locale: 'vi' | 'en') =>
      renderToStaticMarkup(
        <QueryClientProvider client={state.qc}>
          <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
            <SocialChannelsPage />
          </IntlProvider>
        </QueryClientProvider>,
      );

    seedRole('owner');
    const ownerVi = renderPage('vi');
    expect(ownerVi).toContain(`<img src="${PNG_DATA_URL}"`);
    expect(ownerVi).toContain('data-platform="facebook_page"');
    expect(ownerVi).toContain('data-testid="sync-channel-avatars-button"');
    expect(ownerVi).toContain(viMsg.social.syncAvatars);

    const ownerEn = renderPage('en');
    expect(ownerEn).toContain(enMsg.social.syncAvatars);

    seedRole('member');
    const memberHtml = renderPage('vi');
    expect(memberHtml).toContain(`<img src="${PNG_DATA_URL}"`);
    expect(memberHtml).not.toContain('data-testid="sync-channel-avatars-button"');
  });
});
