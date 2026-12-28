// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM + SSR tests for channel search and bulk disconnect on /social/channels (#9012):
// - search input appears only when connectedCount >= 6 and filters by channel name or provider
// - "Chọn nhiều" toggle appears only for owners/admins when connectedCount > 1
// - selection mode renders 44 px checkboxes and a compact toolbar (selected count, select all visible, clear, disconnect)
// - @ludy/ui Dialog confirmation calls client.channels.disconnect with per-channel idempotency keys,
//   preserves conversation history, and clearly reports skipped Telegram channels with CHAT_IS_ON
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

type TestChannel = {
  id: string;
  provider: string;
  externalAccountId: string;
  displayName: string;
  scopes: string[];
  status: 'active' | 'expired' | 'revoked' | 'error';
  statusReason: string | null;
  connectedBy: string;
  expiresAt: string | null;
  connectedAt: string;
  chatState: 'off' | 'enabling' | 'on' | 'disabling';
  chatError: string | null;
  chatChangedAt: string | null;
  chatBusiness: [];
  refreshError: string | null;
  refreshFailures: number;
  refreshNextAt: string | null;
};

const state = vi.hoisted(() => ({
  qc: null as unknown as import('@tanstack/react-query').QueryClient,
  role: 'owner' as 'owner' | 'admin' | 'member' | 'viewer',
  channels: [] as TestChannel[],
  disconnectCalls: [] as Array<{ connectionId: string; idempotencyKey: string }>,
  eraseCalls: [] as Array<Record<string, unknown>>,
  chatIsOnIds: new Set<string>(),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.qc = new QC({ defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return () => ({
            queryKey: path,
            queryFn: async () => {
              const key = path.join('.');
              if (key === 'me.get') return { userId: 'u1', orgs: [{ slug: 'hoa-mai', role: state.role }] };
              if (key === 'channels.list') return state.channels;
              return [];
            },
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: async () => ({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {
      channels: {
        disconnect: async (input: { connectionId: string; idempotencyKey: string }) => {
          state.disconnectCalls.push(input);
          if (state.chatIsOnIds.has(input.connectionId)) {
            throw Object.assign(new Error('Telegram chat is on'), { code: 'CHAT_IS_ON', status: 409 });
          }
          state.channels = state.channels.filter((c) => c.id !== input.connectionId);
          return { connectionId: input.connectionId, status: 'revoked' };
        },
      },
      conversations: {
        eraseChannel: async (input: Record<string, unknown>) => {
          state.eraseCalls.push(input);
          return {};
        },
      },
    },
    queryClient: state.qc,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    isStepUpRequired: () => false,
  };
});

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ aiEnabled: false, modules: ['kernel', 'social'], channels: { oauth: ['facebook_page'], sandbox: true } }),
}));

vi.mock('@tanstack/react-router', async () => {
  const { createElement: h } = await import('react');
  return {
    useParams: () => ({ slug: 'hoa-mai' }),
    Link: ({ children, to, params, className, ...rest }: { children?: ReactNode; to: string; params?: Record<string, string>; className?: string; [k: string]: unknown }) => {
      const href = params?.slug ? to.replace('$slug', params.slug) : to;
      return h('a', { href, className, ...rest }, children);
    },
  };
});

vi.mock('@ludy/ui/components/dialog', () => ({
  Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? <div data-slot="dialog">{children}</div> : null),
  DialogContent: ({
    children,
    closeLabel,
    variant,
    ...rest
  }: { children?: ReactNode; closeLabel?: string; variant?: string } & Record<string, unknown>) => (
    <div role="dialog" aria-modal="true" data-slot="dialog-content" data-variant={variant} data-close-label={closeLabel} {...rest}>
      {children}
    </div>
  ),
  DialogHeader: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => (
    <div data-slot="dialog-header" {...rest}>
      {children}
    </div>
  ),
  DialogTitle: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => (
    <h2 data-slot="dialog-title" {...rest}>
      {children}
    </h2>
  ),
  DialogDescription: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => (
    <p data-slot="dialog-description" {...rest}>
      {children}
    </p>
  ),
  DialogFooter: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => (
    <div data-slot="dialog-footer" {...rest}>
      {children}
    </div>
  ),
}));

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
vi.mock('../src/components/social-api-keys-card.tsx', () => ({ SocialApiKeysCard: stub('api-keys') }));
vi.mock('../src/components/social-share.tsx', () => ({ ShareCard: stub('share') }));
vi.mock('../src/components/social-channel-sets.tsx', () => ({ ChannelSetsCard: stub('channel-sets'), QueueFollow: stub('queue-follow') }));
vi.mock('../src/components/web-chat-widget-card.tsx', () => ({ WebChatWidgetCard: stub('web-chat-widget') }));
vi.mock('../src/components/social-connect-dialog.tsx', () => ({
  ConnectPlatformGrid: stub('connect-grid'),
  PlatformBadge: ({ provider }: { provider: string }) => <span data-platform={provider} />,
  SocialConnectDialog: () => null,
  needsFocusedStep: () => false,
}));

// Install scoped DOM before loading react-dom/client so React 19 tracks form input events on FakeDomNode.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { SocialChannelsPage } = await import('../src/routes/social-channels.tsx');
const { executeBulkDisconnect, filterChannels } = await import('../src/components/social-channel-bulk-disconnect.tsx');

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function channel(index: number, over: Partial<TestChannel> = {}): TestChannel {
  const id = `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
  return {
    id,
    provider: 'facebook_page',
    externalAccountId: String(100 + index),
    displayName: `Trang ${index}`,
    scopes: ['pages_show_list', 'pages_manage_posts'],
    status: 'active',
    statusReason: null,
    connectedBy: 'u1',
    expiresAt: null,
    connectedAt: '2026-12-10T09:00:00.000Z',
    chatState: 'off',
    chatError: null,
    chatChangedAt: null,
    chatBusiness: [],
    refreshError: null,
    refreshFailures: 0,
    refreshNextAt: null,
    ...over,
  };
}

function seedQueries(role: 'owner' | 'admin' | 'member' | 'viewer', channels: TestChannel[]) {
  state.qc.clear();
  state.role = role;
  state.channels = channels;
  state.qc.setQueryData(['me', 'get'], { userId: 'u1', orgs: [{ slug: 'hoa-mai', role }] });
  state.qc.setQueryData(['channels', 'list'], channels);
  state.qc.setQueryData(['social', 'brandVoices', 'list'], []);
  state.qc.setQueryData(['social', 'policies', 'list'], []);
  state.qc.setQueryData(['social', 'channels', 'waiting'], []);
}

async function flushAsync() {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
}

function clickNode(node: FakeDomNode) {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function typeSearch(input: FakeDomNode, value: string) {
  if (input.tagName === 'INPUT' && input.type === '') input.type = 'search';
  valueSetter.call(input, value);
  input.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function toggleCheckbox(node: FakeDomNode, checked: boolean) {
  const label = node.parentNode;
  const input = (label ?? node).querySelectorAll('input').find((el) => el.type === 'checkbox');
  if (!input) throw new Error('Checkbox input not found');
  input.checked = checked;
  input.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

describe('Channel search and bulk disconnect (#9012)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.qc.clear();
    state.disconnectCalls = [];
    state.eraseCalls = [];
    state.chatIsOnIds.clear();
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  async function mountChannels(role: 'owner' | 'admin' | 'member' | 'viewer', channels: TestChannel[], locale: 'vi' | 'en' = 'vi') {
    const body = domHarness.installScopedDom();
    seedQueries(role, channels);
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(
        <QueryClientProvider client={state.qc}>
          <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
            <SocialChannelsPage />
          </IntlProvider>
        </QueryClientProvider>,
      );
      await flushAsync();
    });
    return container;
  }

  it('hides search below 6 channels, shows search at >= 6, and restricts bulk toggle to owners/admins with > 1 channel', async () => {
    // 5 channels as owner: no search input, but bulk toggle is shown.
    const five = [1, 2, 3, 4, 5].map((i) => channel(i));
    const c5 = await mountChannels('owner', five);
    expect(c5.querySelector('[data-testid="channels-search-input"]')).toBeNull();
    expect(c5.querySelector('[data-testid="channels-bulk-select-toggle"]')).not.toBeNull();
    await domHarness.teardownScopedDom();

    // 6 channels as member: search input is shown, bulk toggle is hidden.
    const six = [1, 2, 3, 4, 5, 6].map((i) => channel(i));
    const cMember = await mountChannels('member', six);
    expect(cMember.querySelector('[data-testid="channels-search-input"]')).not.toBeNull();
    expect(cMember.querySelector('[data-testid="channels-bulk-select-toggle"]')).toBeNull();
    await domHarness.teardownScopedDom();

    // 1 channel as owner: neither search nor bulk toggle is shown.
    const one = [channel(1)];
    const c1 = await mountChannels('owner', one);
    expect(c1.querySelector('[data-testid="channels-search-input"]')).toBeNull();
    expect(c1.querySelector('[data-testid="channels-bulk-select-toggle"]')).toBeNull();
  });

  it('filters channels, selects multiple via 44 px checkboxes, confirms in Dialog, and reports skipped Telegram CHAT_IS_ON channels', async () => {
    const channels = [
      channel(1, { displayName: 'Quán Cà Phê Sáng' }),
      channel(2, { displayName: 'Tiệm Bánh Hoa Mai' }),
      channel(3, { displayName: 'Bot Telegram Hỗ Trợ', provider: 'telegram', chatState: 'on' }),
      channel(4, { displayName: 'Trang Tin Tức' }),
      channel(5, { displayName: 'Trang Thời Trang' }),
      channel(6, { displayName: 'Trang Nội Thất' }),
    ];
    state.chatIsOnIds.add(channels[2]!.id);

    const container = await mountChannels('admin', channels, 'vi');

    // Search filters visible channel cards.
    const searchInput = container.querySelector('[data-testid="channels-search-input"]')!;
    await act(async () => {
      typeSearch(searchInput, 'cà phê');
    });
    expect(container.textContent).toContain('Quán Cà Phê Sáng');
    expect(container.textContent).not.toContain('Tiệm Bánh Hoa Mai');

    // Clear search to see all 6 channels again.
    await act(async () => {
      typeSearch(searchInput, '');
    });

    // Enable bulk selection mode.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="channels-bulk-select-toggle"]')!);
    });
    expect(container.querySelector('[data-testid="channels-bulk-toolbar"]')).not.toBeNull();
    const cb1 = container.querySelector(`[data-testid="channel-bulk-checkbox-${channels[0]!.id}"]`)!;
    expect(cb1.parentNode?.className).toContain('min-h-11');
    expect(cb1.parentNode?.className).toContain('min-w-11');

    // Select channel 1 (Facebook) and channel 3 (Telegram CHAT_IS_ON).
    await act(async () => {
      toggleCheckbox(cb1, true);
      toggleCheckbox(container.querySelector(`[data-testid="channel-bulk-checkbox-${channels[2]!.id}"]`)!, true);
    });
    expect(container.querySelector('[data-testid="channels-bulk-count"]')?.textContent).toBe('Đã chọn 2 kênh');

    const disconnectTrigger = container.querySelector('[data-testid="channels-bulk-disconnect-button"]')!;
    expect(disconnectTrigger.textContent).toBe('Ngắt kết nối 2 kênh');
    await act(async () => {
      clickNode(disconnectTrigger);
    });

    // Dialog opens with destructive variant and conversation preservation note.
    const dialog = container.querySelector('[data-testid="channels-bulk-disconnect-dialog"]')!;
    expect(dialog).not.toBeNull();
    expect(dialog.getAttribute('data-variant')).toBe('destructive');
    expect(dialog.textContent).toContain('Ngắt kết nối 2 kênh?');
    expect(dialog.textContent).toContain(viMessages.social.bulkDisconnect.dialogHint);

    await act(async () => {
      clickNode(container.querySelector('[data-testid="channels-bulk-disconnect-confirm"]')!);
      await flushAsync();
    });

    // Each channel gets its own UUID idempotency key; conversation erase is never called.
    expect(state.disconnectCalls).toHaveLength(2);
    expect(state.disconnectCalls.map((c) => c.connectionId)).toEqual([channels[0]!.id, channels[2]!.id]);
    expect(new Set(state.disconnectCalls.map((c) => c.idempotencyKey)).size).toBe(2);
    expect(state.eraseCalls).toEqual([]);

    // Result banner reports both 1 disconnected and 1 skipped Telegram CHAT_IS_ON channel.
    const result = container.querySelector('[data-testid="channels-bulk-result"]')!;
    expect(result).not.toBeNull();
    expect(result.textContent).toContain('Đã ngắt kết nối 1 kênh.');
    expect(result.textContent).toContain('Bỏ qua 1 kênh Telegram đang bật nhận tin nhắn (Bot Telegram Hỗ Trợ)');
  });

  it('supports pure filterChannels, executeBulkDisconnect, and English copy', async () => {
    const channels = [
      channel(1, { displayName: 'Coffee Shop', provider: 'facebook_page' }),
      channel(2, { displayName: 'IG Bakery', provider: 'instagram' }),
    ];
    expect(filterChannels(channels, 'instagram').map((c) => c.id)).toEqual([channels[1]!.id]);
    expect(filterChannels(channels, 'coffee').map((c) => c.id)).toEqual([channels[0]!.id]);

    const keys = new Map([
      [channels[0]!.id, 'key-1'],
      [channels[1]!.id, 'key-2'],
    ]);
    const res = await executeBulkDisconnect(
      channels,
      keys,
      async ({ connectionId }) => {
        if (connectionId === channels[1]!.id) throw Object.assign(new Error('chat on'), { code: 'CHAT_IS_ON' });
      },
    );
    expect(res).toEqual({
      disconnected: [{ id: channels[0]!.id, displayName: 'Coffee Shop' }],
      skippedTelegram: [{ id: channels[1]!.id, displayName: 'IG Bakery' }],
      failed: [],
    });

    seedQueries('owner', [1, 2, 3, 4, 5, 6].map((i) => channel(i)));
    const enHtml = renderToStaticMarkup(
      <QueryClientProvider client={state.qc}>
        <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
          <SocialChannelsPage />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(enHtml).toContain(enMessages.social.bulkDisconnect.searchPlaceholder);
    expect(enHtml).toContain(enMessages.social.bulkDisconnect.toggle);
  });
});
