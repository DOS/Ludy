// SPDX-License-Identifier: AGPL-3.0-only
// Verifies saving a custom channel queue on SocialChannelsPage invalidates social.channelSets queries (#9334).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const { C1, SET_A, state } = vi.hoisted(() => {
  const c1 = '10000000-0000-4000-8000-000000000001';
  const setA = '20000000-0000-4000-8000-000000000001';
  return {
    C1: c1,
    SET_A: setA,
    state: {
      qc: null as unknown as QueryClient,
      queueSetCalls: [] as Array<Record<string, unknown>>,
      following: [c1] as string[],
    },
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.qc = new QC({ defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (args?: { input?: unknown }) => ({
            queryKey: args?.input !== undefined && Object.keys(args.input as object).length > 0 ? [...path, args.input] : path,
            queryFn: async () => {
              const key = path.join('.');
              if (key === 'me.get') return { userId: 'u1', orgs: [{ slug: 'hoa-mai', role: 'owner' }] };
              if (key === 'channels.list') {
                return [
                  {
                    id: C1,
                    provider: 'facebook_page',
                    externalAccountId: '101',
                    displayName: 'Page A',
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
                  },
                ];
              }
              if (key === 'social.queues.get') {
                return {
                  queueId: 'q1',
                  timeZone: 'Asia/Ho_Chi_Minh',
                  slots: [],
                  paused: false,
                  lowDays: null,
                  low: false,
                  nextFree: [],
                  followsSet: state.following.includes(C1) ? { id: SET_A, name: 'Brand A' } : null,
                };
              }
              if (key === 'social.channelSets.list') {
                return [
                  {
                    id: SET_A,
                    name: 'Brand A',
                    connectionIds: [C1],
                    updatedAt: '2026-12-16T00:00:00.000Z',
                    queue: { timeZone: 'Asia/Ho_Chi_Minh', slots: [{ weekday: 1, minute: 540 }] },
                    following: state.following,
                  },
                ];
              }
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
      social: {
        queues: {
          set: async (input: Record<string, unknown>) => {
            state.queueSetCalls.push(input);
            state.following = [];
            return { queueId: 'q1', moved: [] };
          },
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

vi.mock('@ludy/ui/components/sheet', () => ({
  Sheet: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? <div data-slot="sheet">{children}</div> : null),
  SheetContent: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => (
    <div data-slot="sheet-content" {...rest}>
      {children}
    </div>
  ),
  SheetHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  SheetTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
  SheetDescription: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
  SheetBody: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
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
vi.mock('../src/components/social-share.tsx', () => ({ ShareCard: stub('share') }));
vi.mock('../src/components/social-occasions-card.tsx', () => ({ OccasionsCard: stub('occasions') }));
vi.mock('../src/components/web-chat-widget-card.tsx', () => ({ WebChatWidgetCard: stub('web-chat-widget') }));
vi.mock('../src/components/social-connect-dialog.tsx', () => ({
  ConnectPlatformGrid: stub('connect-grid'),
  SocialConnectDialog: () => null,
  needsFocusedStep: () => false,
}));
vi.mock('../src/components/social-queue-tools.tsx', () => ({
  QueueCopy: stub('queue-copy'),
  QueueSuggestButton: stub('queue-suggest'),
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { SocialChannelsPage } = await import('../src/routes/social-channels.tsx');

describe('SocialChannelsPage queue save invalidation (#9334)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.qc.clear();
    state.queueSetCalls = [];
    state.following = [C1];
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await domHarness.teardownScopedDom();
  });

  async function waitUntil(predicate: () => boolean, label: string, maxAttempts = 60): Promise<void> {
    for (let i = 0; i < maxAttempts; i += 1) {
      if (predicate()) return;
      await act(async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 2));
      });
    }
    throw new Error(`Timed out waiting for: ${label}`);
  }

  it('invalidates orpc.social.channelSets.key() when saving a custom channel queue', async () => {
    const body = domHarness.installScopedDom();
    state.qc.setQueryData(['me', 'get'], { userId: 'u1', orgs: [{ slug: 'hoa-mai', role: 'owner' }] });
    state.qc.setQueryData(
      ['channels', 'list', { includeMessaging: true }],
      [
        {
          id: C1,
          provider: 'facebook_page',
          externalAccountId: '101',
          displayName: 'Page A',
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
        },
      ],
    );
    state.qc.setQueryData(['social', 'brandVoices', 'list'], []);
    state.qc.setQueryData(['social', 'policies', 'list'], []);
    state.qc.setQueryData(['social', 'channels', 'waiting'], []);
    state.qc.setQueryData(['social', 'channels', 'avatars'], []);
    state.qc.setQueryData(['social', 'labels', 'list'], []);
    state.qc.setQueryData(['social', 'queues', 'get', { connectionId: C1 }], {
      queueId: 'q1',
      timeZone: 'Asia/Ho_Chi_Minh',
      slots: [],
      paused: false,
      lowDays: null,
      low: false,
      nextFree: [],
      followsSet: { id: SET_A, name: 'Brand A' },
    });
    state.qc.setQueryData(['social', 'channelSets', 'list'], [
      {
        id: SET_A,
        name: 'Brand A',
        connectionIds: [C1],
        updatedAt: '2026-12-16T00:00:00.000Z',
        queue: { timeZone: 'Asia/Ho_Chi_Minh', slots: [{ weekday: 1, minute: 540 }] },
        following: [C1],
      },
    ]);

    const invalidateSpy = vi.spyOn(state.qc, 'invalidateQueries');
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.qc}>
          <IntlProvider locale="vi" timeZone="Asia/Ho_Chi_Minh" messages={catalog('vi')}>
            <SocialChannelsPage />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    await waitUntil(() => container.textContent.includes('1/1 kênh đang theo lịch nhóm'), 'channel set follower count rendered');

    const settingsBtn = container
      .querySelectorAll('button')
      .find((b) => b.getAttribute('data-slot') !== 'tabs-trigger' && b.textContent.trim() === viMessages.social.channelSettings);
    expect(settingsBtn).toBeDefined();
    await act(async () => {
      settingsBtn!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    await waitUntil(
      () => container.querySelectorAll('button').some((b) => b.textContent.trim() === viMessages.social.addSlot),
      'queue editor sheet opened',
    );
    const addSlotBtn = container.querySelectorAll('button').find((b) => b.textContent.trim() === viMessages.social.addSlot);
    expect(addSlotBtn).toBeDefined();
    await act(async () => {
      addSlotBtn!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    const saveQueueBtn = container.querySelectorAll('button').find((b) => b.textContent.trim() === viMessages.social.saveQueue);
    expect(saveQueueBtn).toBeDefined();
    expect(saveQueueBtn!.hasAttribute('disabled')).toBe(false);
    await act(async () => {
      saveQueueBtn!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    await waitUntil(() => container.textContent.includes('0/1 kênh đang theo lịch nhóm'), 'channel set follower count refreshed');
    expect(state.queueSetCalls).toHaveLength(1);
    const invalidatedKeys = invalidateSpy.mock.calls.map(([opts]) => opts?.queryKey);
    expect(invalidatedKeys).toContainEqual(['social', 'queues']);
    expect(invalidatedKeys).toContainEqual(['social', 'posts']);
    expect(invalidatedKeys).toContainEqual(['social', 'channelSets']);
  });
});
