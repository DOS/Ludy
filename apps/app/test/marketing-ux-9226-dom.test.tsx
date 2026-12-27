// SPDX-License-Identifier: AGPL-3.0-only
// Regression & mounted DOM tests for #9226 (Marketing Studio Modern Web UX overhaul):
// 1. SocialBoard per-post optimistic moves, concurrent multi-card moves without board-wide lock, and clean error + four-eyes rollback.
// 2. SocialCalendar SegmentedControl Month/Week switcher, InfoPopover hint collapse, and optimistic PostPlan / Schedule rollback.
// 3. EmailPage zero-duplicate-navigation (single-view vs contextual sub-tabs), TableSkeleton loading, DisclosureCard keepMounted, StatCard metrics, and optimistic guard rollback.
// 4. Ads AccountHeader condensed Badge chips + InfoPopover capability/sync details, and Breakdowns footnote InfoPopover.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, useState, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdAccountView, AdsSummary, EmailCampaign, EmailCampaignDetail, EmailContact } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const harness = vi.hoisted(() => ({
  queryClient: null as unknown as import('@tanstack/react-query').QueryClient,
  search: {} as Record<string, unknown>,
  onQuery: null as ((path: string[], input: unknown) => Promise<unknown>) | null,
  onClientCall: null as ((path: string[], input: unknown) => Promise<unknown>) | null,
  onNavigate: vi.fn(),
}));

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'https://api.example.com',
  apiUrl: (path: string) => path,
  apiFetch: vi.fn(),
  apiErrorFromResponse: vi.fn(),
  retryWhileBusy: vi.fn(),
  getCurrentOrg: () => 'hoa-mai',
}));

vi.mock('../src/lib/auth.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/lib/auth.ts')>();
  return {
    ...original,
    getConfig: () => ({
      authUrl: 'http://localhost:54321',
      authAnonKey: 'test-anon-key',
      aiEnabled: true,
    }),
  };
});

vi.mock('../src/lib/org-modules.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/org-modules.ts')>()),
  installedModules: () => ['social', 'email', 'ads'],
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: 'hoa-mai' }),
    useNavigate: () => harness.onNavigate,
    useSearch: () => harness.search,
    useBlocker: () => ({ status: 'idle', proceed: vi.fn(), reset: vi.fn() }),
    Link: ({
      children,
      to,
      params,
      ...rest
    }: { children?: ReactNode; to: string; params?: Record<string, string> } & Record<string, unknown>) =>
      createElement(
        'a',
        { ...rest, href: to.replace(/\$(\w+)/g, (_m, name: string) => params?.[name] ?? '') },
        children,
      ),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  harness.queryClient = new QC({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_target, prop: string) => {
        if (prop === 'queryOptions') {
          return (options?: { input?: unknown }) => ({
            queryKey: options?.input === undefined ? path : [...path, options.input],
            queryFn: () =>
              harness.onQuery ? harness.onQuery(path, options?.input) : Promise.reject(new Error('not fetched')),
          });
        }
        if (prop === 'mutationOptions') {
          return (options?: Record<string, unknown>) => ({
            ...options,
            mutationFn: (input: unknown) =>
              harness.onClientCall ? harness.onClientCall(path, input) : Promise.resolve({}),
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  const clientProxy = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      apply: (_target, _thisArg, argList: unknown[]) =>
        harness.onClientCall ? harness.onClientCall(path, argList[0]) : Promise.resolve({}),
      get: (_target, prop: string) => clientProxy([...path, prop]),
    });
  return {
    orpc: node([]),
    client: clientProxy([]),
    queryClient: harness.queryClient,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    fetchFile: () => Promise.reject(new Error('not fetched')),
    fetchStreamTicket: () => Promise.reject(new Error('not fetched')),
    fetchConversationImage: () => Promise.reject(new Error('not fetched')),
    uploadFiles: () => Promise.reject(new Error('not uploaded')),
    fetchEmailPreviewTicket: vi.fn(),
    isTrustedEmailPreviewUrl: () => true,
    isStepUpRequired: () => false,
    isUnauthenticated: () => false,
    takeOrgLeftNotice: () => null,
  };
});

vi.mock('../src/lib/toast.ts', () => ({
  toast: vi.fn(),
  dismissToast: vi.fn(),
}));

vi.mock('@ludy/ui/components/checkbox', async () => {
  const { createElement } = await import('react');
  return {
    Checkbox: ({
      checked,
      disabled,
      onCheckedChange,
      ...rest
    }: Record<string, unknown> & {
      checked?: boolean;
      disabled?: boolean;
      onCheckedChange?: (next: boolean) => void;
    }) =>
      createElement('button', {
        type: 'button',
        role: 'checkbox',
        'aria-checked': String(Boolean(checked)),
        disabled: Boolean(disabled),
        onClick: () => {
          if (!disabled) onCheckedChange?.(!checked);
        },
        ...rest,
      }),
  };
});

vi.mock('@ludy/ui/components/popover', async () => {
  const { cloneElement, createContext, isValidElement, useContext, useState } = await import('react');
  const PopoverCtx = createContext<{ open: boolean; setOpen: (v: boolean) => void }>({
    open: false,
    setOpen: () => undefined,
  });
  return {
    Popover: ({
      open,
      onOpenChange,
      children,
    }: {
      open?: boolean;
      onOpenChange?: (v: boolean) => void;
      children?: ReactNode;
    }) => {
      const [internalOpen, setInternalOpen] = useState(false);
      const isOpen = open === undefined ? internalOpen : Boolean(open);
      const setOpen = (next: boolean) => {
        if (open === undefined) setInternalOpen(next);
        onOpenChange?.(next);
      };
      return <PopoverCtx.Provider value={{ open: isOpen, setOpen }}>{children}</PopoverCtx.Provider>;
    },
    PopoverTrigger: ({
      render,
      children,
      ...rest
    }: { render?: ReactNode; children?: ReactNode } & Record<string, unknown>) => {
      const ctx = useContext(PopoverCtx);
      const onClick = () => ctx.setOpen(!ctx.open);
      if (isValidElement(render)) {
        return cloneElement(render as ReactElement<Record<string, unknown>>, { ...rest, onClick }, children);
      }
      return (
        <button type="button" onClick={onClick} {...rest}>
          {children}
        </button>
      );
    },
    PopoverContent: ({
      children,
      align: _align,
      side: _side,
      sideOffset: _sideOffset,
      container: _container,
      ...rest
    }: { children?: ReactNode } & Record<string, unknown>) => {
      const ctx = useContext(PopoverCtx);
      return ctx.open ? <div {...rest}>{children}</div> : null;
    },
    PopoverTitle: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => (
      <div {...rest}>{children}</div>
    ),
  };
});

vi.mock('@ludy/ui/components/tooltip', async () => {
  const { cloneElement, isValidElement } = await import('react');
  return {
    TooltipProvider: ({ children }: { children?: ReactNode }) => <>{children}</>,
    Tooltip: ({ children }: { children?: ReactNode }) => <>{children}</>,
    TooltipTrigger: ({
      render,
      children,
      ...rest
    }: { render?: ReactNode; children?: ReactNode } & Record<string, unknown>) =>
      isValidElement(render)
        ? cloneElement(render as ReactElement<Record<string, unknown>>, rest, children)
        : <span {...rest}>{children}</span>,
    TooltipContent: () => null,
  };
});

vi.mock('@ludy/ui/components/sheet', async () => {
  const { createElement } = await import('react');
  return {
    Sheet: ({ children, open }: { children?: ReactNode; open?: boolean }) =>
      open === false ? null : createElement('div', { 'data-mock-sheet': 'true' }, children),
    SheetContent: ({ children, closeLabel, ...rest }: { children?: ReactNode; closeLabel?: string }) =>
      createElement('section', { 'data-close-label': closeLabel, ...rest }, children),
    SheetHeader: ({ children, ...rest }: { children?: ReactNode }) => createElement('header', rest, children),
    SheetTitle: ({ children, ...rest }: { children?: ReactNode }) => createElement('h2', rest, children),
    SheetDescription: ({ children, ...rest }: { children?: ReactNode }) => createElement('p', rest, children),
    SheetBody: ({ children, ...rest }: { children?: ReactNode }) => createElement('div', rest, children),
    SheetFooter: ({ children, ...rest }: { children?: ReactNode }) => createElement('footer', rest, children),
  };
});

vi.mock('@ludy/ui/components/dialog', () => ({
  Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? <div data-mock-dialog="">{children}</div> : null),
  DialogContent: ({ children, closeLabel, ...rest }: { children?: ReactNode; closeLabel?: string } & Record<string, unknown>) => (
    <div role="dialog" data-close-label={closeLabel} {...rest}>
      {children}
    </div>
  ),
  DialogHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children, className }: { children?: ReactNode; className?: string }) => <h2 className={className}>{children}</h2>,
  DialogDescription: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
  DialogFooter: ({ children, className }: { children?: ReactNode; className?: string }) => <div className={className}>{children}</div>,
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { SocialBoard } = await import('../src/components/social-board.tsx');
const { SocialCalendar } = await import('../src/components/social-calendar.tsx');
const { EmailPage } = await import('../src/routes/email.tsx');
const { EmailCampaignsPanel } = await import('../src/components/email-campaigns-panel.tsx');
const { AccountHeader, Breakdowns } = await import('../src/routes/ads.tsx');

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function clickNode(node: FakeDomNode) {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function makeBoardPost(n: number, body: string, status: string, connectionNum = 1) {
  return {
    id: uuid(n),
    body,
    title: null,
    status,
    scheduledAt: null,
    dueAt: null,
    assigneeUserId: null,
    labelIds: [] as string[],
    openComments: 0,
    archivedAt: null,
    revision: 1,
    recurrence: null,
    recurrenceSourceId: null,
    variants: [
      {
        id: uuid(1000 + n),
        connectionId: uuid(connectionNum),
        provider: 'sandbox',
        status,
        externalPostId: null,
        revision: 1,
        contentHash: `sha256:${'a'.repeat(64)}`,
        scheduledAt: null,
        effectiveAt: null,
        queueSlotAt: null,
        queuePaused: false,
        error: null,
        effective: { body },
      },
    ],
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function renderStatic(locale: 'vi' | 'en', node: ReactNode): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <I18nProvider>
      <QueryClientProvider client={harness.queryClient}>
        <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
          {node}
        </IntlProvider>
      </QueryClientProvider>
    </I18nProvider>,
  );
}

describe('Marketing Studio UX overhaul DOM & optimistic regressions (#9226)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    harness.queryClient.clear();
    harness.search = {};
    harness.onQuery = null;
    harness.onClientCall = null;
    harness.onNavigate.mockReset();
  });

  afterEach(async () => {
    harness.onQuery = null;
    harness.onClientCall = null;
    await domHarness.teardownScopedDom();
    harness.queryClient.clear();
  });

  async function mount(node: ReactNode, locale: 'vi' | 'en' = 'vi') {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    setActiveLocale(locale);
    await act(async () => {
      root.render(
        <I18nProvider>
          <QueryClientProvider client={harness.queryClient}>
            <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
              {node}
            </IntlProvider>
          </QueryClientProvider>
        </I18nProvider>,
      );
      for (let i = 0; i < 4; i += 1) await Promise.resolve();
    });
    return container;
  }

  it('allows concurrent optimistic SocialBoard moves and rolls back only a failed or four-eyes waiting move', async () => {
    const postA = makeBoardPost(1, 'Bài viết A', 'draft');
    const postB = makeBoardPost(2, 'Bài viết B', 'draft');
    const postC = makeBoardPost(3, 'Bài viết C', 'in_review');
    const initial = [postA, postB, postC];

    const draftsKey = ['social', 'posts', 'list', { input: { stage: 'drafts' } }];
    harness.queryClient.setQueryData(['org', 'get'], { role: 'admin', members: [] });
    harness.queryClient.setQueryData(['social', 'posts', 'list'], initial);
    harness.queryClient.setQueryData(draftsKey, [makeBoardPost(1, 'Bài viết A', 'draft')]);

    const reqA = deferred<unknown>();
    const reqB = deferred<unknown>();
    harness.onClientCall = (path, input) => {
      if (path.join('.') === 'social.posts.submit') {
        const postId = (input as { postId: string }).postId;
        return postId === postA.id ? reqA.promise : reqB.promise;
      }
      if (path.join('.') === 'social.variants.decide') {
        return Promise.resolve({ waiting: [uuid(1003)] });
      }
      return Promise.resolve({});
    };

    const names = new Map([[uuid(1), 'Trang 1']]);
    const BoardHost = () => {
      const posts = (harness.queryClient.getQueryData(['social', 'posts', 'list']) as typeof initial) ?? initial;
      return <SocialBoard posts={posts as never} slug="hoa-mai" names={names} labels={[]} canWrite canDecide />;
    };
    const container = await mount(<BoardHost />, 'vi');

    const submitA = container.querySelectorAll('button').find((b) => b.getAttribute('aria-label')?.includes('Bài viết A') && b.textContent.includes('Gửi duyệt'))!;
    expect(submitA).toBeDefined();

    // Move Card A optimistically; before Card A settles, Card B's button remains enabled (no board-wide lock).
    await act(async () => {
      clickNode(submitA);
      for (let i = 0; i < 4; i += 1) await Promise.resolve();
    });

    const cachedDuring = harness.queryClient.getQueryData(['social', 'posts', 'list']) as typeof initial;
    expect(cachedDuring.find((p) => p.id === postA.id)?.variants[0]?.status).toBe('in_review');
    const stageFiltered = harness.queryClient.getQueryData(draftsKey) as typeof initial;
    expect(stageFiltered[0]?.variants[0]?.status).toBe('draft');

    const submitB = container.querySelectorAll('button').find((b) => b.getAttribute('aria-label')?.includes('Bài viết B') && b.textContent.includes('Gửi duyệt'))!;
    expect(submitB).toBeDefined();
    expect(submitB.disabled).toBe(false);

    // Start Card B move concurrently while Card A is still pending.
    await act(async () => {
      clickNode(submitB);
      for (let i = 0; i < 4; i += 1) await Promise.resolve();
    });
    const cachedBoth = harness.queryClient.getQueryData(['social', 'posts', 'list']) as typeof initial;
    expect(cachedBoth.find((p) => p.id === postB.id)?.variants[0]?.status).toBe('in_review');

    // Reject Card A -> only Card A rolls back to draft, Card B keeps its optimistic in_review status.
    await act(async () => {
      reqA.reject(new Error('Network error'));
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });
    const afterRejectA = harness.queryClient.getQueryData(['social', 'posts', 'list']) as typeof initial;
    expect(afterRejectA.find((p) => p.id === postA.id)?.variants[0]?.status).toBe('draft');
    expect(afterRejectA.find((p) => p.id === postB.id)?.variants[0]?.status).toBe('in_review');

    await act(async () => {
      reqB.resolve({});
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });

    // Four-eyes approval (waiting.length > 0) rolls back optimistic approved status back to in_review.
    const approveC = container
      .querySelectorAll('button')
      .find((b) => b.getAttribute('aria-label')?.includes('Bài viết C') && b.textContent.trim().startsWith('Duyệt'))!;
    expect(approveC).toBeDefined();
    let decidedDecision: string | null = null;
    const prevClientCall = harness.onClientCall;
    harness.onClientCall = (path, input) => {
      if (path.join('.') === 'social.variants.decide') {
        decidedDecision = (input as { decision?: string }).decision ?? null;
      }
      return prevClientCall!(path, input);
    };
    await act(async () => {
      clickNode(approveC);
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });
    expect(decidedDecision).toBe('approved');
    const afterApproveC = harness.queryClient.getQueryData(['social', 'posts', 'list']) as typeof initial;
    expect(afterApproveC.find((p) => p.id === postC.id)?.variants[0]?.status).toBe('in_review');
  });

  it('renders SegmentedControl Month/Week and InfoPopover hints cleanly on SocialCalendar', async () => {
    harness.queryClient.setQueryData(['social', 'posts', 'list'], []);
    harness.onQuery = async () => [];
    const onPeriod = vi.fn();
    const container = await mount(
      <SocialCalendar
        slug="hoa-mai"
        names={new Map([[uuid(1), 'Trang 1']])}
        canDecide
        canWrite
        period={{ view: 'month' }}
        onPeriod={onPeriod}
      />,
      'vi',
    );

    const radios = container.querySelectorAll('[role="radio"]');
    expect(radios).toHaveLength(3);
    expect(radios.find((r) => r.textContent.trim() === 'Tháng')?.getAttribute('aria-checked')).toBe('true');

    const weekRadio = radios.find((r) => r.textContent.trim() === 'Tuần')!;
    await act(async () => {
      clickNode(weekRadio);
      await Promise.resolve();
    });
    expect(onPeriod).toHaveBeenCalledWith({ view: 'week', date: undefined });

    const condensedRadio = radios.find((r) => r.textContent.trim() === 'Tuần gọn')!;
    await act(async () => {
      clickNode(condensedRadio);
      await Promise.resolve();
    });
    expect(onPeriod).toHaveBeenCalledWith({ view: 'week-condensed', date: undefined });

    const infoTrigger = container.querySelector('[data-slot="info-popover-trigger"]')!;
    expect(infoTrigger).not.toBeNull();
    expect(container.textContent).not.toContain(viMessages.social.calendar.dragHint);
    await act(async () => {
      clickNode(infoTrigger);
      await Promise.resolve();
    });
    expect(container.textContent).toContain(viMessages.social.calendar.dragHint);
  });

  it('eliminates duplicate 9-tab bar in EmailPage and renders zero tabs on single-view sections vs contextual switcher on multi-view sections', () => {
    harness.queryClient.setQueryData(['me', 'get'], { userId: 'u1', orgs: [{ slug: 'hoa-mai', role: 'owner' }] });
    harness.queryClient.setQueryData(['email', 'topics'], { topics: [] });
    harness.queryClient.setQueryData(['email', 'signupForms'], { forms: [] });
    harness.queryClient.setQueryData(['email', 'campaigns', {}], { campaigns: [] });
    harness.queryClient.setQueryData(['email', 'domains'], { domains: [] });
    harness.queryClient.setQueryData(['email', 'templates'], { templates: [], builtins: [] });
    harness.queryClient.setQueryData(['email', 'messages', { limit: 50, offset: 0 }], { total: 0, messages: [] });
    harness.queryClient.setQueryData(['email', 'audiences', { includeArchived: false }], { audiences: [] });
    harness.queryClient.setQueryData(['email', 'sequences', {}], { sequences: [] });

    for (const singleTab of ['templates', 'topics', 'domains', 'messages'] as const) {
      harness.search = { tab: singleTab };
      const html = renderStatic('vi', <EmailPage />);
      expect(html, singleTab).not.toContain('role="tablist"');
      expect(html, singleTab).not.toContain('data-slot="tabs-list"');
    }

    const stripTopNav = (html: string) =>
      html.replace(/<nav[^>]*data-testid="email-top-tabs"[^>]*>[\s\S]*?<\/nav>/, '');

    harness.search = { tab: 'campaigns' };
    const campaignsHtml = renderStatic('vi', <EmailPage />);
    expect(campaignsHtml).toContain('data-testid="email-top-tabs"');
    expect(campaignsHtml).toContain('data-testid="email-top-tab-campaigns"');
    expect(campaignsHtml).toContain('data-testid="email-top-tab-audiences"');
    const campaignsBody = stripTopNav(campaignsHtml);
    expect(campaignsBody).toContain('role="tablist"');
    expect(campaignsBody).toContain(`>${viMessages.email.tabs.campaigns}<`);
    expect(campaignsBody).toContain(`>${viMessages.email.tabs.sequences}<`);
    expect(campaignsBody).not.toContain(`>${viMessages.email.tabs.templates}<`);
    expect(campaignsBody).not.toContain(`>${viMessages.email.tabs.domains}<`);

    harness.search = { tab: 'audiences' };
    const audiencesHtml = renderStatic('vi', <EmailPage />);
    expect(audiencesHtml).toContain('data-testid="email-top-tabs"');
    const audiencesBody = stripTopNav(audiencesHtml);
    expect(audiencesBody).toContain('role="tablist"');
    expect(audiencesBody).toContain(`>${viMessages.email.tabs.audiences}<`);
    expect(audiencesBody).toContain(`>${viMessages.email.tabs.contacts.replaceAll('&', '&amp;')}<`);
    expect(audiencesBody).toContain(`>${viMessages.email.tabs.import}<`);
    expect(audiencesBody).not.toContain(`>${viMessages.email.tabs.campaigns}<`);
    expect(audiencesBody).not.toContain(`>${viMessages.email.tabs.messages}<`);
  });

  it('renders TableSkeleton on contacts loading, StatCard campaign analytics, and optimistic guard toggle rollback', async () => {
    harness.queryClient.setQueryData(['me', 'get'], { userId: 'u1', orgs: [{ slug: 'hoa-mai', role: 'owner' }] });
    harness.queryClient.setQueryData(['email', 'topics'], { topics: [] });
    harness.queryClient.setQueryData(['email', 'signupForms'], { forms: [] });
    harness.queryClient.setQueryData(['email', 'campaigns', {}], { campaigns: [] });
    harness.queryClient.setQueryData(['email', 'domains'], { domains: [] });
    harness.search = { tab: 'contacts' };
    // Never resolve contacts query so ContactsTab renders its loading TableSkeleton state cleanly in SSR.
    const loadingHtml = renderStatic('vi', <EmailPage />);
    expect(loadingHtml).toContain('aria-busy="true"');
    expect(loadingHtml).toContain('bg-muted px-3');

    // Verify StatCard analytics & optimistic guard toggle rollback in EmailCampaignsPanel.
    const campaign: EmailCampaign = {
      id: uuid(21),
      name: 'Chiến dịch Tết',
      topicId: uuid(22),
      topicName: 'Bản tin',
      audienceId: uuid(23),
      audienceName: 'Khách VIP',
      locale: 'vi',
      fromLocalPart: 'news',
      replyTo: null,
      subject: '[QC] Chúc mừng năm mới',
      preheader: '',
      blocks: [{ type: 'text', text: 'Xin chào' }],
      revision: 3,
      contentHash: 'a'.repeat(64),
      status: 'sent',
      aiDrafted: false,
      scheduledAt: '2026-12-14T08:00:00.000Z',
      startedAt: '2026-12-14T08:00:00.000Z',
      sentAt: '2026-12-14T10:00:00.000Z',
      pausedAt: null,
      pauseReason: null,
      cancelledAt: null,
      totalRecipients: 200,
      queuedCount: 200,
      skippedCount: 0,
      createdBy: uuid(24),
      createdAt: '2026-12-14T07:00:00.000Z',
      updatedAt: '2026-12-14T10:00:00.000Z',
      abEnabled: false,
      abSubjectB: null,
      abPreheaderB: null,
      abSplitPercent: null,
      abWaitHours: null,
      abWinnerMetric: null,
      abTestStartedAt: null,
      abWinner: null,
      abWinnerDecidedAt: null,
      abWinnerReason: null,
      utmEnabled: false,
      utmSource: null,
      utmMedium: null,
      utmCampaign: null,
      utmContent: null,
      lintIssues: [],
    };
    const statusData = {
      setting: {
        qcLabelEnabled: true,
        fourEyesEnabled: true,
        fourEyesAbove: 500,
        clickTrackingEnabled: false,
        openTrackingEnabled: true,
        warmupDailyCap: 200,
        maxDailyCap: 5000,
        monthlySendCap: 2500,
        apiDailySendCap: 1000,
        guardPausedAt: null,
        guardPauseReason: null,
        guardResumedAt: null,
        guardResumeReason: null,
      },
      metrics: {
        windowDays: 7,
        sentCount: 200,
        complaintCount: 0,
        hardBounceCount: 2,
        complaintRate: 0,
        hardBounceRate: 0.01,
        sentToday: 50,
        effectiveDailyCap: 200,
        sentThisMonth: 200,
        effectiveMonthlyCap: 2500,
        apiDailySentToday: 0,
        complaintsSupported: true,
      },
    };
    harness.queryClient.setQueryData(['email', 'marketingStatus'], statusData);
    harness.queryClient.setQueryData(['email', 'audiences', { includeArchived: false }], { audiences: [] });
    harness.queryClient.setQueryData(['email', 'campaigns', {}], { campaigns: [campaign] });
    harness.queryClient.setQueryData(['org', 'get'], { role: 'owner', members: [] });
    harness.queryClient.setQueryData(['email', 'domains'], { domains: [] });
    const campaignDetail: EmailCampaignDetail = {
      campaign,
      estimatedEligibleCount: 200,
      fourEyesRequired: true,
      counts: {
        total: 200,
        pending: 0,
        queued: 200,
        skipped: 0,
        sent: 200,
        delivered: 198,
        bounced: 2,
        complained: 0,
        suppressed: 0,
        failed: 0,
        ambiguous: 0,
      },
      recipients: [],
      approvals: [],
      analytics: {
        sentCount: 200,
        deliveredCount: 198,
        bouncedCount: 2,
        hardBouncedCount: 1,
        softBouncedCount: 1,
        complainedCount: 0,
        unsubscribedCount: 1,
        clickTrackingEnabled: true,
        totalClicks: 45,
        openTrackingEnabled: true,
        openCount: 110,
        ab: null,
        links: [],
        replyCount: 0,
        replies: [],
      },
    };
    harness.queryClient.setQueryData(['email', 'campaign', { id: campaign.id }], campaignDetail);

    const toggleDeferred = deferred<unknown>();
    harness.onClientCall = () => toggleDeferred.promise;

    const container = await mount(<EmailCampaignsPanel topics={[]} role="owner" />, 'vi');
    // Open campaign detail sheet to assert all 7 StatCard analytics tiles (including Replies from #9834).
    const viewBtn = container.querySelectorAll('button').find((b) => b.textContent.trim() === viMessages.email.campaigns.inspectButton)!;
    expect(viewBtn).toBeDefined();
    await act(async () => {
      clickNode(viewBtn);
      for (let i = 0; i < 4; i += 1) await Promise.resolve();
    });
    const analyticsSection = container.querySelector('[data-testid="email-campaign-analytics"]');
    expect(analyticsSection).not.toBeNull();
    expect(analyticsSection?.querySelectorAll('[data-slot="stat-card"]')).toHaveLength(7);

    // Toggle qcLabelEnabled optimistically, then reject and verify clean rollback.
    const guardCard = container.querySelector('[data-testid="email-marketing-guard-card"]')!;
    const qcCheckbox = guardCard.querySelectorAll('[role="checkbox"]')[0]!;
    expect(qcCheckbox).toBeDefined();
    await act(async () => {
      clickNode(qcCheckbox);
      for (let i = 0; i < 4; i += 1) await Promise.resolve();
    });
    expect((harness.queryClient.getQueryData(['email', 'marketingStatus']) as typeof statusData).setting.qcLabelEnabled).toBe(false);

    await act(async () => {
      toggleDeferred.reject(new Error('Guard update failed'));
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });
    expect((harness.queryClient.getQueryData(['email', 'marketingStatus']) as typeof statusData).setting.qcLabelEnabled).toBe(true);
  });

  it('reveals condensed Ads SyncStatus details and Days footnotes when clicking InfoPopover triggers', async () => {
    const acc: AdAccountView = {
      id: 'a1',
      connectionId: 'c1',
      connectionStatus: 'active',
      pausedSince: null,
      pausedReason: null,
      connectionExpiresAt: null,
      writeEnabled: true,
      writeConnectionStatus: 'active',
      canRunAds: true,
      extraScopes: [],
      provider: 'meta_ads',
      name: 'Meta Shop',
      currency: 'VND',
      timeZone: 'Asia/Ho_Chi_Minh',
      legalEntityId: 'e1',
      expenseAccountCode: null,
      resultKind: 'purchase',
      resultKinds: ['purchase'],
      backfillFrom: '2025-10-01',
      settledThrough: '2026-10-31',
      syncedThrough: '2026-11-02',
      lastRunAt: '2026-11-02T08:00:00.000Z',
      lastErrorKind: 'token_expired',
      nextRunAt: null,
    };
    const container = await mount(<AccountHeader account={acc} canRefresh onRequested={() => undefined} />, 'en');
    expect(container.textContent).toContain('Can run ads');
    expect(container.textContent).not.toContain(en.ads.errors.keptFigures);

    const headerPopover = container.querySelector('[data-slot="info-popover-trigger"]')!;
    await act(async () => {
      clickNode(headerPopover);
      await Promise.resolve();
    });
    expect(container.textContent).toContain(en.ads.canRunAds);
    expect(container.textContent).toContain(en.ads.errors.keptFigures);
    await domHarness.teardownScopedDom();

    const adsSummary: AdsSummary = {
      adAccountId: 'a1',
      currency: 'VND',
      timeZone: 'Asia/Ho_Chi_Minh',
      resultKind: 'purchase',
      from: '2026-11-01',
      to: '2026-11-02',
      total: { spend: '1500000', impressions: 12000, clicks: 340, results: '10', costPerResult: '150000' },
      months: [{ month: '2026-11', spend: '1500000', impressions: 12000, clicks: 340, results: '10', costPerResult: '150000' }],
      campaigns: [{ externalObjectId: 'c1', name: 'Promo', spend: '1500000', impressions: 12000, clicks: 340, results: '10', costPerResult: '150000' }],
      days: [{ day: '2026-11-02', spend: '1500000', impressions: 12000, clicks: 340, results: '10', costPerResult: '150000', reach: 9000, settled: false }],
      settledThrough: '2026-10-31',
      syncedThrough: '2026-11-02',
    };
    const daysContainer = await mount(<Breakdowns summary={adsSummary} currency="VND" defaultTab="days" />, 'en');
    expect(daysContainer.textContent).not.toContain(en.ads.notFinalHint);
    const daysPopover = daysContainer.querySelector('[data-slot="info-popover-trigger"]')!;
    await act(async () => {
      clickNode(daysPopover);
      await Promise.resolve();
    });
    expect(daysContainer.textContent).toContain(en.ads.notFinalHint);
    expect(daysContainer.textContent).toContain(en.ads.reachHint);
  });

  it('rolls back and invalidates ContactsTab cache even if user switches tabs before server rejects', async () => {
    const contact: EmailContact = {
      id: uuid(51),
      partyId: uuid(52),
      partyName: 'Lan Nguyễn',
      kind: 'email',
      valueNorm: 'lan@example.com',
      sourceTrust: 'user',
      verifiedAt: '2026-12-01T00:00:00.000Z',
      erasedAt: null,
      suppressed: false,
      suppressionScope: null,
      suppressionReason: null,
      subscriptions: [
        {
          id: uuid(61),
          topicId: uuid(71),
          topicName: 'Bản tin',
          status: 'subscribed',
          latestEventId: uuid(81),
          operatorNote: null,
          updatedAt: '2026-12-01T00:00:00.000Z',
        },
      ],
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    };
    const contactsKey = ['email', 'contacts', { limit: 100 }];
    harness.queryClient.setQueryData(['me', 'get'], { userId: 'u1', orgs: [{ slug: 'hoa-mai', role: 'owner' }] });
    harness.queryClient.setQueryData(['email', 'topics'], { topics: [] });
    harness.queryClient.setQueryData(['email', 'signupForms'], { forms: [] });
    harness.queryClient.setQueryData(['email', 'campaigns', {}], { campaigns: [] });
    harness.queryClient.setQueryData(['email', 'domains'], { domains: [] });
    harness.queryClient.setQueryData(contactsKey, { contacts: [contact] });
    harness.search = { tab: 'contacts' };

    const subDeferred = deferred<unknown>();
    harness.onClientCall = () => subDeferred.promise;

    const container = await mount(<EmailPage />, 'vi');
    const optOutBtn = container
      .querySelectorAll('button')
      .find((b) => b.textContent.trim() === viMessages.email.contacts.optOutAction)!;
    expect(optOutBtn).toBeDefined();

    await act(async () => {
      clickNode(optOutBtn);
      for (let i = 0; i < 4; i += 1) await Promise.resolve();
    });
    const optimistic = harness.queryClient.getQueryData(contactsKey) as { contacts: EmailContact[] };
    expect(optimistic.contacts[0]?.subscriptions[0]?.status).toBe('unsubscribed');

    // Unmount EmailPage (simulating tab/route unmount in the same org) before the mutation settles.
    await domHarness.teardownScopedDom();

    await act(async () => {
      subDeferred.reject(new Error('Subscription change failed'));
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });

    const rolledBack = harness.queryClient.getQueryData(contactsKey) as { contacts: EmailContact[] };
    expect(rolledBack.contacts[0]?.subscriptions[0]?.status).toBe('subscribed');
    expect(harness.queryClient.getQueryState(contactsKey)?.isInvalidated).toBe(true);
  });

  it('keeps EmailCampaignsPanel detail Sheet closed when save settles after switching tabs (keepMounted)', async () => {
    const draftCampaign: EmailCampaign = {
      id: uuid(31),
      name: 'Chiến dịch nháp',
      topicId: uuid(32),
      topicName: 'Bản tin',
      audienceId: uuid(33),
      audienceName: 'Khách VIP',
      locale: 'vi',
      fromLocalPart: 'news',
      replyTo: null,
      subject: '[QC] Tiêu đề thử',
      preheader: '',
      blocks: [{ type: 'text', text: 'Nội dung thử' }],
      revision: 1,
      contentHash: 'b'.repeat(64),
      status: 'draft',
      aiDrafted: false,
      scheduledAt: null,
      startedAt: null,
      sentAt: null,
      pausedAt: null,
      pauseReason: null,
      cancelledAt: null,
      totalRecipients: 0,
      queuedCount: 0,
      skippedCount: 0,
      createdBy: uuid(34),
      createdAt: '2026-12-14T07:00:00.000Z',
      updatedAt: '2026-12-14T07:00:00.000Z',
      abEnabled: false,
      abSubjectB: null,
      abPreheaderB: null,
      abSplitPercent: null,
      abWaitHours: null,
      abWinnerMetric: null,
      abTestStartedAt: null,
      abWinner: null,
      abWinnerDecidedAt: null,
      abWinnerReason: null,
      utmEnabled: false,
      utmSource: null,
      utmMedium: null,
      utmCampaign: null,
      utmContent: null,
      lintIssues: [],
    };
    harness.queryClient.setQueryData(['email', 'marketingStatus'], {
      setting: {
        qcLabelEnabled: true,
        fourEyesEnabled: true,
        fourEyesAbove: 500,
        clickTrackingEnabled: false,
        openTrackingEnabled: true,
        warmupDailyCap: 200,
        maxDailyCap: 5000,
        monthlySendCap: 2500,
        apiDailySendCap: 1000,
        guardPausedAt: null,
        guardPauseReason: null,
        guardResumedAt: null,
        guardResumeReason: null,
      },
      metrics: {
        windowDays: 7,
        sentCount: 0,
        complaintCount: 0,
        hardBounceCount: 0,
        complaintRate: 0,
        hardBounceRate: 0,
        sentToday: 0,
        effectiveDailyCap: 200,
        sentThisMonth: 0,
        effectiveMonthlyCap: 2500,
        apiDailySentToday: 0,
        complaintsSupported: true,
      },
    });
    harness.queryClient.setQueryData(['email', 'audiences', { includeArchived: false }], { audiences: [] });
    harness.queryClient.setQueryData(['email', 'campaigns', {}], { campaigns: [draftCampaign] });
    harness.queryClient.setQueryData(['org', 'get'], { role: 'owner', members: [] });
    harness.queryClient.setQueryData(['email', 'domains'], { domains: [] });

    const saveDeferred = deferred<EmailCampaign>();
    harness.onClientCall = (path) => {
      if (path.join('.') === 'email.updateCampaign') return saveDeferred.promise;
      return Promise.resolve({});
    };

    let setActiveTab!: (v: boolean) => void;
    const Host = () => {
      const [active, setActive] = useState(true);
      setActiveTab = setActive;
      return <EmailCampaignsPanel topics={[]} role="owner" active={active} orgSlug="hoa-mai" />;
    };

    const container = await mount(<Host />, 'vi');
    const editBtn = container
      .querySelectorAll('button')
      .find((b) => b.textContent.trim() === viMessages.email.campaigns.editButton)!;
    expect(editBtn).toBeDefined();

    await act(async () => {
      clickNode(editBtn);
      for (let i = 0; i < 4; i += 1) await Promise.resolve();
    });

    const composerSheet = container.querySelector('[data-testid="email-campaign-composer-sheet"]')!;
    expect(composerSheet).not.toBeNull();
    const form = composerSheet.querySelector('form')!;
    expect(form).not.toBeNull();
    await act(async () => {
      form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      for (let i = 0; i < 4; i += 1) await Promise.resolve();
    });

    // User switches away to Sequences tab while updateCampaign is still pending.
    await act(async () => {
      setActiveTab(false);
      for (let i = 0; i < 4; i += 1) await Promise.resolve();
    });

    await act(async () => {
      saveDeferred.resolve({ ...draftCampaign, revision: 2 });
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });

    expect(container.querySelector('[data-testid="email-campaign-detail"]')).toBeNull();
    await act(async () => {
      setActiveTab(true);
      for (let i = 0; i < 4; i += 1) await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="email-campaign-detail"]')).toBeNull();
  });
});
